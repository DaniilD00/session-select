// deno-lint-ignore-file no-explicit-any
/* eslint-disable @typescript-eslint/no-explicit-any */
// Staff tool for gift cards (Ronneby). POST { adminAccessCode, action, ... }:
//   list    { query?, filter, page }  -> { cards, total, page, pageSize }   (page is 0-based)
//   get     { id }                    -> { card, transactions }
//   adjust  { id, amount, note, bookingId? } -> { balance }
//   resend  { id }                    -> { outcome }
//   errors  {}                        -> { errors }               (latest 20 trigger failures)
// Auth via requireAdminCode (like admin-update-booking); failures come back as
// { error }. Pending cards (unpaid checkouts, no code yet) are never returned.
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { getLocation } from "../_shared/locations.ts";
import { getClientIp, requireAdminCode } from "../_shared/security.ts";
import { claimAndSendGiftCardEmail } from "../_shared/giftcardEmail.ts";
import { adjustErrorMessage, applyListFilters, isGiftCardFilter, PAGE_SIZE } from "./query.ts";
import type { GiftCardFilter } from "./query.ts";

const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGIN") || "https://www.readypixelgo.se").split(",").map((o) => o.trim());

function getCorsHeaders(req: Request) {
  const origin = req.headers.get("origin") || "";
  const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  };
}

const logStep = (step: string, details?: Record<string, unknown>) => {
  const extra = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[ADMIN-GIFT-CARDS] ${step}${extra}`);
};

// Columns of GiftCardRow (see _shared/giftcards.ts).
const CARD_COLUMNS =
  "id, code, status, initial_amount, balance, buyer_email, recipient_name, sender_name, message, language, " +
  "stripe_session_id, stripe_payment_intent_id, activated_at, expires_at, email_claimed_at, email_sent_at, created_at";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ADJUST_AMOUNT = 100000; // SEK; far above any real card, well below the integer column limit
const MAX_NOTE_LENGTH = 500;
const ERROR_LOG_LIMIT = 20;

function parseId(value: unknown, label = "id"): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) throw new Error(`Ogiltigt ${label}`);
  return value;
}

function fail(message: string): never {
  throw new Error(message);
}

serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  try {
    const adminCode = Deno.env.get("ADMIN_ACCESS_CODE");
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!adminCode || !supabaseUrl || !serviceRoleKey) {
      throw new Error("Missing server configuration");
    }

    const payload = await req.json();
    const { adminAccessCode, action } = payload ?? {};

    const supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false },
    });

    // Auth first: nothing below runs for an unauthenticated caller.
    const auth = await requireAdminCode(req, supabase, adminAccessCode);
    if (!auth.ok) {
      return json({ error: auth.error }, auth.status);
    }

    /* ======================= LIST ======================= */
    if (action === "list") {
      const filter: GiftCardFilter = isGiftCardFilter(payload.filter) ? payload.filter : "active";
      const query = typeof payload.query === "string" ? payload.query : "";
      const requestedPage = Number.isInteger(payload.page) && payload.page > 0 ? payload.page : 0;
      const nowIso = new Date().toISOString();

      const { count, error: countError } = await applyListFilters(
        supabase.from("gift_cards").select("id", { count: "exact", head: true }),
        filter,
        query,
        nowIso,
      );
      if (countError) throw new Error(countError.message);
      const total: number = count ?? 0;

      // Clamp so a page that vanished (e.g. its last card was just emptied)
      // shows the last page instead of an error.
      const lastPage = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
      const page = Math.min(requestedPage, lastPage);
      if (total === 0) return json({ cards: [], total: 0, page: 0, pageSize: PAGE_SIZE });

      const { data, error } = await applyListFilters(
        supabase.from("gift_cards").select(CARD_COLUMNS),
        filter,
        query,
        nowIso,
      )
        .order("activated_at", { ascending: false, nullsFirst: false })
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1);
      if (error) throw new Error(error.message);

      return json({ cards: data ?? [], total, page, pageSize: PAGE_SIZE });
    }

    /* ======================= GET ======================= */
    if (action === "get") {
      const id = parseId(payload.id);

      const { data: card, error: cardError } = await supabase
        .from("gift_cards")
        .select(CARD_COLUMNS)
        .eq("id", id)
        .neq("status", "pending")
        .maybeSingle();
      if (cardError) throw new Error(cardError.message);
      if (!card) fail("Presentkortet hittades inte");

      const { data: txRows, error: txError } = await supabase
        .from("gift_card_transactions")
        .select("id, kind, amount, booking_id, created_at, note")
        .eq("gift_card_id", id)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true });
      if (txError) throw new Error(txError.message);

      const bookingIds = [...new Set((txRows ?? []).map((t: any) => t.booking_id).filter(Boolean))] as string[];
      const bookingById = new Map<string, { booking_date: string; time_slot: string }>();
      if (bookingIds.length > 0) {
        const { data: bookingRows, error: bookingError } = await supabase
          .from(getLocation("ronneby").tables.bookings)
          .select("id, booking_date, time_slot")
          .in("id", bookingIds);
        if (bookingError) throw new Error(bookingError.message);
        for (const b of bookingRows ?? []) {
          bookingById.set(b.id, { booking_date: b.booking_date, time_slot: b.time_slot });
        }
      }

      const transactions = (txRows ?? []).map((t: any) => ({
        id: t.id,
        kind: t.kind,
        amount: t.amount,
        created_at: t.created_at,
        note: t.note,
        booking: t.booking_id ? bookingById.get(t.booking_id) ?? null : null,
      }));

      return json({ card, transactions });
    }

    /* ======================= ADJUST ======================= */
    if (action === "adjust") {
      const id = parseId(payload.id);
      const amount = payload.amount;
      if (typeof amount !== "number" || !Number.isInteger(amount) || amount === 0) fail("Ange ett belopp");
      if (Math.abs(amount) > MAX_ADJUST_AMOUNT) fail("Beloppet är för stort");

      const note = typeof payload.note === "string" ? payload.note.trim() : "";
      if (note === "") fail("Ange en anteckning");
      if (Array.from(note).length > MAX_NOTE_LENGTH) fail(`Anteckningen är för lång (max ${MAX_NOTE_LENGTH} tecken)`);

      const hasBookingId = payload.bookingId !== undefined && payload.bookingId !== null && payload.bookingId !== "";
      const bookingId = hasBookingId ? parseId(payload.bookingId, "boknings-id") : null;

      const { data: balance, error } = await supabase.rpc("adjust_gift_card", {
        p_card_id: id,
        p_amount: amount,
        p_note: note,
        p_booking_id: bookingId,
      });
      if (error) {
        const mapped = adjustErrorMessage(error.message);
        if (mapped) fail(mapped);
        logStep("ERROR adjust_gift_card", { id, error: error.message });
        fail("Kunde inte ändra saldot");
      }

      const ip = getClientIp(req);
      logStep("Balance adjusted", { id, amount, balance, ip });
      // The ledger row is the record; this is the extra "who from where" trail.
      // Best effort: the balance has already changed, so never fail on it.
      const { error: eventError } = await supabase
        .from("security_events")
        .insert({ scope: "giftcard-adjust", key: ip });
      if (eventError) logStep("ERROR logging security event", { error: eventError.message });

      return json({ balance });
    }

    /* ======================= RESEND ======================= */
    if (action === "resend") {
      const id = parseId(payload.id);

      const { data: card, error: cardError } = await supabase
        .from("gift_cards")
        .select("id, status")
        .eq("id", id)
        .maybeSingle();
      if (cardError) throw new Error(cardError.message);
      if (!card || card.status === "pending") fail("Presentkortet hittades inte");
      if (card.status !== "active") fail("Presentkortet är inte aktivt");

      const outcome = await claimAndSendGiftCardEmail(supabase, id, { force: true });
      logStep("Resend", { id, outcome, ip: getClientIp(req) });
      return json({ outcome });
    }

    /* ======================= ERRORS ======================= */
    if (action === "errors") {
      const { data, error } = await supabase
        .from("gift_card_errors")
        .select("id, created_at, context, error, booking_id")
        .order("created_at", { ascending: false })
        .limit(ERROR_LOG_LIMIT);
      if (error) throw new Error(error.message);
      return json({ errors: data ?? [] });
    }

    throw new Error(action ? "Unsupported action" : "action is required");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logStep("ERROR", { message });
    return json({ error: message });
  }
});
