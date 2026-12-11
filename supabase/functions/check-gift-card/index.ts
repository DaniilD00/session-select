// Gift card balance preview for the booking form (spec §6). Read-only: the
// deduction shown is a preview, create-payment redeems for real.
//
// Answers 200 for every "can't use this card" case so the form can read the
// reason from the body. A void or not yet paid (pending) card is reported as
// not_found, so the answer never reveals that a code exists but is unusable.
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { isWellFormedGiftCardCode, normalizeGiftCardCode } from "../_shared/giftcards.ts";
import { heldOnCard } from "../_shared/giftcardRedeem.ts";
import { allowRateLimited, getClientIp } from "../_shared/security.ts";

const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGIN") || "https://www.readypixelgo.se").split(",").map((o) => o.trim());

function getCorsHeaders(req: Request) {
  const origin = req.headers.get("origin") || "";
  const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  };
}

serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status,
    });

  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  try {
    const body = await req.json().catch(() => null);

    // Service role: gift_cards has no policies for anon/authenticated.
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      { auth: { persistSession: false } },
    );

    // Every check counts, malformed ones included, so codes cannot be guessed.
    if (!(await allowRateLimited(supabase, "giftcard-check", getClientIp(req), 10, 15))) {
      return json({ valid: false, reason: "rate_limited" });
    }

    const code = normalizeGiftCardCode(body?.code);
    if (!isWellFormedGiftCardCode(code)) {
      return json({ valid: false, reason: "not_found" });
    }

    const { data: card, error } = await supabase
      .from("gift_cards")
      .select("id, status, balance, expires_at")
      .eq("code", code)
      .maybeSingle();
    if (error) throw new Error(error.message);

    // Same order as redeem_gift_card: status, expiry, balance.
    if (!card || card.status !== "active") {
      return json({ valid: false, reason: "not_found" });
    }
    if (card.expires_at && new Date(card.expires_at).getTime() <= Date.now()) {
      return json({ valid: false, reason: "expired" });
    }

    // Money tied up in unpaid checkouts with this card (e.g. the guest went back
    // from Stripe). create-payment frees those before it redeems, so the form
    // previews with balance + held.
    const held = await heldOnCard(supabase, card.id);
    if (!(card.balance + held > 0)) {
      return json({ valid: false, reason: "empty" });
    }

    return json({ valid: true, balance: card.balance, held, expiresAt: card.expires_at });
  } catch (error) {
    console.error("[CHECK-GIFT-CARD] Error:", error instanceof Error ? error.message : String(error));
    return json({ error: "Could not check gift card" }, 500);
  }
});
