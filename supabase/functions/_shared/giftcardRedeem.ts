// deno-lint-ignore-file no-explicit-any
// Gift card redemption in the booking checkout (spec §6, "create-payment
// changes"). Used by create-payment for Ronneby bookings that carry a code.
//
// The database does the money work: redeem_gift_card locks the card and
// deducts, and the trigger on bookings_ronneby gives the money back whenever a
// pending booking turns cancelled/failed. So every failure path in here ends by
// cancelling the still-pending booking rows; there is no refund code in here.
import { isWellFormedGiftCardCode, normalizeGiftCardCode } from "./giftcards.ts";
import { getTables } from "./locations.ts";

export type GiftCardFailReason = "not_found" | "inactive" | "expired" | "empty" | "remainder_too_small" | "unknown";

// Gift cards are Ronneby only.
const BOOKINGS = getTables("ronneby").bookings;

const BOOKING_FAILED = "Failed to create booking. Please try again.";

const logStep = (step: string, details?: Record<string, unknown>) =>
  console.log(`[GIFTCARD-REDEEM] ${step}${details ? ` - ${JSON.stringify(details)}` : ""}`);

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

// Exception messages raised by redeem_gift_card. Anything else (including
// GIFT_CARD_INVALID_PRICE) is "unknown".
const RPC_ERRORS: [string, GiftCardFailReason][] = [
  ["GIFT_CARD_NOT_FOUND", "not_found"],
  ["GIFT_CARD_INACTIVE", "inactive"],
  ["GIFT_CARD_EXPIRED", "expired"],
  ["GIFT_CARD_EMPTY", "empty"],
  ["GIFT_CARD_REMAINDER_TOO_SMALL", "remainder_too_small"],
];

export function mapGiftCardRpcError(message: string | undefined): GiftCardFailReason {
  if (!message) return "unknown";
  return RPC_ERRORS.find(([code]) => message.includes(code))?.[1] ?? "unknown";
}

// Bookings still waiting for payment that took money from this card: a redeem
// row without a refund row, and the booking (primary row) still 'pending'.
export async function findOpenHoldsForCard(
  supabase: any,
  cardId: string,
): Promise<{ bookingId: string; stripeSessionId: string | null }[]> {
  const { data: txs, error } = await supabase
    .from("gift_card_transactions")
    .select("booking_id, kind")
    .eq("gift_card_id", cardId)
    .in("kind", ["redeem", "refund"]);
  if (error) throw new Error(`Reading gift card transactions failed: ${error.message}`);

  const redeemed = new Set<string>();
  const refunded = new Set<string>();
  for (const t of txs ?? []) {
    if (!t.booking_id) continue;
    (t.kind === "redeem" ? redeemed : refunded).add(t.booking_id);
  }
  const candidates = [...redeemed].filter((id) => !refunded.has(id));
  if (candidates.length === 0) return [];

  const { data: rows, error: rowsError } = await supabase
    .from(BOOKINGS)
    .select("id, stripe_session_id")
    .in("id", candidates)
    .eq("payment_status", "pending");
  if (rowsError) throw new Error(`Reading held bookings failed: ${rowsError.message}`);

  return (rows ?? []).map((r: any) => ({ bookingId: r.id, stripeSessionId: r.stripe_session_id ?? null }));
}

// Cancels one hold. Returns true when rows were cancelled (the trigger then
// refunds the card). Throws when the checkout cannot be expired, which is what
// happens for a session that was already paid: that hold is left alone.
async function releaseHold(
  supabase: any,
  stripe: any,
  hold: { bookingId: string; stripeSessionId: string | null },
): Promise<boolean> {
  let match: (q: any) => any;
  if (hold.stripeSessionId) {
    const sessionId = hold.stripeSessionId;
    // Stripe only expires an open session, so after this nobody can pay it.
    const session = await stripe.checkout.sessions.expire(sessionId);
    if (session?.payment_status === "paid") return false;
    match = (q) => q.eq("stripe_session_id", sessionId);
  } else {
    // No session stored yet (another checkout for this card still running, or
    // one that crashed). Only touch rows that still have no session: once a
    // session is stored, the guest may be paying it.
    const { data: row, error } = await supabase
      .from(BOOKINGS)
      .select("booking_group_id")
      .eq("id", hold.bookingId)
      .maybeSingle();
    if (error) throw new Error(`Reading held booking failed: ${error.message}`);
    if (!row) return false;
    match = (q) =>
      (row.booking_group_id ? q.eq("booking_group_id", row.booking_group_id) : q.eq("id", hold.bookingId))
        .is("stripe_session_id", null);
  }

  const { data, error } = await match(
    supabase.from(BOOKINGS).update({ payment_status: "cancelled" }).eq("payment_status", "pending"),
  ).select("id");
  if (error) throw new Error(`Cancelling held booking failed: ${error.message}`);
  return (data ?? []).length > 0;
}

// Frees money this card has tied up in abandoned checkouts, e.g. a guest who
// went back from Stripe to change the time. Returns how many holds were released.
export async function releaseOpenHoldsForCard(supabase: any, stripe: any, cardId: string): Promise<number> {
  const holds = await findOpenHoldsForCard(supabase, cardId);
  let released = 0;
  for (const hold of holds) {
    try {
      if (await releaseHold(supabase, stripe, hold)) released++;
    } catch (err) {
      logStep("Hold not released", { bookingId: hold.bookingId, error: errorText(err) });
    }
  }
  return released;
}

export async function redeemGiftCard(
  supabase: any,
  code: string,
  price: number,
  bookingId: string,
): Promise<{ ok: true; deducted: number } | { ok: false; reason: GiftCardFailReason }> {
  try {
    const { data, error } = await supabase.rpc("redeem_gift_card", {
      p_code: normalizeGiftCardCode(code),
      p_price: price,
      p_booking_id: bookingId,
    });
    if (error) return { ok: false, reason: mapGiftCardRpcError(error.message) };
    if (typeof data !== "number" || !Number.isInteger(data) || data <= 0 || data > price) {
      logStep("Unexpected redeem result", { bookingId, data });
      return { ok: false, reason: "unknown" };
    }
    return { ok: true, deducted: data };
  } catch (err) {
    logStep("Redeem call failed", { bookingId, error: errorText(err) });
    return { ok: false, reason: "unknown" };
  }
}

// Best effort: the rows are new and pending, so cancelling them makes the
// trigger refund whatever the card paid. If this fails, release-stale-bookings
// cancels them later with the same effect.
async function cancelBookingRows(supabase: any, ids: string[]): Promise<void> {
  try {
    const { error } = await supabase
      .from(BOOKINGS)
      .update({ payment_status: "cancelled" })
      .in("id", ids)
      .eq("payment_status", "pending");
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error(`[GIFTCARD-REDEEM] ERROR cancelling booking rows`, { ids, error: errorText(err) });
  }
}

export interface GiftCardCheckoutOptions {
  supabase: any;
  stripe: any;
  code: string; // as typed by the guest
  price: number; // booking total after promo, in SEK
  rows: Record<string, unknown>[]; // booking rows to insert, as create-payment builds them
  // Creates the Stripe Checkout session for what the card does not cover.
  createSession: (remaining: number, deducted: number) => Promise<{ id: string; url: string | null }>;
  sendConfirmation: (bookingId: string) => Promise<void>;
}

export type GiftCardCheckoutResult =
  | { kind: "confirmed"; bookingId: string }
  | { kind: "checkout"; bookingId: string; sessionId: string; url: string | null }
  | { kind: "invalid"; reason: GiftCardFailReason };

// Steps 2-7 of spec §6 "create-payment changes". Returns "invalid" when the card
// cannot be used; throws (after cancelling its rows) on any other failure.
export async function checkoutWithGiftCard(opts: GiftCardCheckoutOptions): Promise<GiftCardCheckoutResult> {
  const { supabase, stripe, price } = opts;
  const code = normalizeGiftCardCode(opts.code);
  if (!isWellFormedGiftCardCode(code)) return { kind: "invalid", reason: "not_found" };

  // 2. Free the card from this guest's earlier abandoned attempt. Best effort:
  // redeem below is what decides whether the card can pay.
  try {
    const { data: card, error } = await supabase.from("gift_cards").select("id").eq("code", code).maybeSingle();
    if (error) throw new Error(error.message);
    if (card) {
      const released = await releaseOpenHoldsForCard(supabase, stripe, card.id);
      if (released > 0) logStep("Released earlier holds", { cardId: card.id, released });
    }
  } catch (err) {
    logStep("Could not release earlier holds, continuing", { error: errorText(err) });
  }

  // 3. Insert the booking rows, pending and without a session.
  const rows = opts.rows.map((r) => ({ ...r, stripe_session_id: null }));
  const { data: inserted, error: insertError } = await supabase
    .from(BOOKINGS)
    .insert(rows)
    .select("id, is_group_primary");
  if (insertError || !inserted || inserted.length !== rows.length) {
    logStep("Database error", { error: insertError?.message, inserted: inserted?.length ?? 0 });
    if (inserted?.length) await cancelBookingRows(supabase, inserted.map((r: any) => r.id));
    throw new Error(BOOKING_FAILED);
  }
  const ids: string[] = inserted.map((r: any) => r.id);
  const primary = inserted.find((r: any) => r.is_group_primary) ?? inserted[0];

  // 4. Take the money from the card.
  const redeem = await redeemGiftCard(supabase, code, price, primary.id);
  if (!redeem.ok) {
    logStep("Gift card refused", { bookingId: primary.id, reason: redeem.reason });
    await cancelBookingRows(supabase, ids);
    return { kind: "invalid", reason: redeem.reason };
  }
  const deducted = redeem.deducted;
  logStep("Gift card redeemed", { bookingId: primary.id, deducted });

  // 5. Record it on the booking.
  const { data: amountRows, error: amountError } = await supabase
    .from(BOOKINGS)
    .update({ gift_card_amount: deducted })
    .eq("id", primary.id)
    .select("id");
  if (amountError || amountRows?.length !== 1) {
    logStep("Storing gift card amount failed", { bookingId: primary.id, error: amountError?.message });
    await cancelBookingRows(supabase, ids);
    throw new Error(BOOKING_FAILED);
  }

  const remaining = price - deducted;

  // 6. Fully covered: paid now, no Stripe session at all.
  if (remaining === 0) {
    const { data: paidRows, error: paidError } = await supabase
      .from(BOOKINGS)
      .update({ payment_status: "paid", payment_method: "giftcard" })
      .in("id", ids)
      .eq("payment_status", "pending")
      .select("id");
    if (paidError || paidRows?.length !== ids.length) {
      // Only if a concurrent checkout with the same card released these rows.
      console.error(`[GIFTCARD-REDEEM] ERROR marking gift card booking paid`, {
        ids,
        paid: paidRows?.map((r: any) => r.id) ?? [],
        error: paidError?.message,
      });
      await cancelBookingRows(supabase, ids);
      throw new Error(BOOKING_FAILED);
    }
    try {
      await opts.sendConfirmation(primary.id);
    } catch (err) {
      logStep("Email sending failed (non-fatal)", { error: errorText(err) });
    }
    return { kind: "confirmed", bookingId: primary.id };
  }

  // 7. Partly covered: Stripe charges the rest.
  let session: { id: string; url: string | null };
  try {
    session = await opts.createSession(remaining, deducted);
  } catch (err) {
    logStep("Stripe session creation failed", { bookingId: primary.id, error: errorText(err) });
    await cancelBookingRows(supabase, ids);
    throw new Error("Failed to start payment. Please try again.");
  }

  // The webhook finds the booking by stripe_session_id, so every row must carry
  // it before the guest gets the payment link.
  const { data: linkedRows, error: linkError } = await supabase
    .from(BOOKINGS)
    .update({ stripe_session_id: session.id })
    .in("id", ids)
    .eq("payment_status", "pending")
    .select("id");
  if (linkError || linkedRows?.length !== ids.length) {
    logStep("Storing session id failed", {
      bookingId: primary.id,
      sessionId: session.id,
      linked: linkedRows?.length ?? 0,
      expected: ids.length,
      error: linkError?.message,
    });
    try {
      await stripe.checkout.sessions.expire(session.id);
    } catch (err) {
      // The guest never gets this session's URL, so it cannot be paid anyway.
      console.error(`[GIFTCARD-REDEEM] ERROR expiring unlinked session`, { sessionId: session.id, error: errorText(err) });
    }
    await cancelBookingRows(supabase, ids);
    throw new Error(BOOKING_FAILED);
  }

  logStep("Checkout created", { bookingId: primary.id, sessionId: session.id, deducted, remaining });
  return { kind: "checkout", bookingId: primary.id, sessionId: session.id, url: session.url };
}
