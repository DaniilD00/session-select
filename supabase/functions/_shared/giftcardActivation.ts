// Gift card activation and voiding (spec §4). Shared by stripe-webhook and
// verify-giftcard-payment, so both can run in any order and any number of times:
// activation is one conditional UPDATE on status = 'pending'.
//
// DB errors are thrown, not swallowed: the webhook turns them into HTTP 500 so
// Stripe retries the event.
import { type GiftCardRow, computeGiftCardExpiry, generateGiftCardCode } from "./giftcards.ts";

const MAX_CODE_ATTEMPTS = 5;
const PG_UNIQUE_VIOLATION = "23505";

const logStep = (step: string, details?: Record<string, unknown>) =>
  console.log(`[GIFTCARD-ACTIVATION] ${step}${details ? ` - ${JSON.stringify(details)}` : ""}`);

// Resolves a Stripe id that may be expanded into an object or missing.
export function stripeId(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id ?? null;
}

// Activates the pending card that belongs to a paid Checkout session. Returns the
// activated row, or null when the session is not paid or there is no pending card
// for it (already active, void, or unknown). Callers that get null for a paid
// session load the card by stripe_session_id.
export async function activateGiftCardFromSession(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  session: { id: string; payment_status: string; payment_intent: string | { id: string } | null },
): Promise<GiftCardRow | null> {
  if (session.payment_status !== "paid") return null;

  const { data: pending, error: readError } = await supabase
    .from("gift_cards")
    .select("id, initial_amount")
    .eq("stripe_session_id", session.id)
    .eq("status", "pending")
    .maybeSingle();
  if (readError) throw new Error(`Reading pending gift card failed: ${readError.message}`);
  if (!pending) return null;

  const paymentIntentId = stripeId(session.payment_intent);

  for (let attempt = 1; attempt <= MAX_CODE_ATTEMPTS; attempt++) {
    const now = new Date();
    // A row that is no longer pending (activated by the other caller) matches
    // nothing, so running this twice is harmless.
    const { data: activated, error } = await supabase
      .from("gift_cards")
      .update({
        status: "active",
        code: generateGiftCardCode(),
        balance: pending.initial_amount,
        activated_at: now.toISOString(),
        expires_at: computeGiftCardExpiry(now),
        stripe_payment_intent_id: paymentIntentId,
      })
      .eq("stripe_session_id", session.id)
      .eq("status", "pending")
      .select()
      .maybeSingle();

    if (!error) {
      if (activated) logStep("Activated", { cardId: activated.id, sessionId: session.id });
      return (activated as GiftCardRow | null) ?? null;
    }
    // Only the code column can collide here: draw a new code and try again.
    if (error.code !== PG_UNIQUE_VIOLATION) {
      throw new Error(`Activating gift card failed: ${error.message}`);
    }
    logStep("Code collision, retrying", { sessionId: session.id, attempt });
  }
  throw new Error(`No unique gift card code after ${MAX_CODE_ATTEMPTS} attempts`);
}

// Dispute or refund of the purchase: the card stops being redeemable (redeem
// rejects non-active cards). Bookings already paid with it stay as they are.
// Returns whether a card was voided; false when no card has that payment intent
// (e.g. the charge was a booking) or it was already void.
export async function voidGiftCardByPaymentIntent(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  paymentIntentId: string,
  reason: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from("gift_cards")
    .update({ status: "void" })
    .eq("stripe_payment_intent_id", paymentIntentId)
    .neq("status", "void")
    .select("id");
  if (error) throw new Error(`Voiding gift card failed: ${error.message}`);

  const voided = Array.isArray(data) && data.length > 0;
  if (voided) logStep("Voided", { cardIds: data.map((r: { id: string }) => r.id), paymentIntentId, reason });
  return voided;
}
