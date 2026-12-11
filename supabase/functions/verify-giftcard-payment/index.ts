// deno-lint-ignore-file no-explicit-any
// Called by the gift card thank-you page with the Checkout session id. Retrieves
// the session from Stripe; if it is a paid gift card purchase, activates the
// card (the webhook may not have arrived yet), makes sure the email goes out and
// returns what the page shows. Only ever returns a code for a paid session whose
// metadata.kind is "giftcard": a booking session id gets a 404. A card that was
// voided (purchase refunded or disputed) gets { status: "void" } and no code.
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import Stripe from "https://esm.sh/stripe@14.21.0";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { activateGiftCardFromSession } from "../_shared/giftcardActivation.ts";
import { claimAndSendGiftCardEmail } from "../_shared/giftcardEmail.ts";

const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGIN") || "https://www.readypixelgo.se").split(",").map((o) => o.trim());

function getCorsHeaders(req: Request) {
  const origin = req.headers.get("origin") || "";
  const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  };
}

const logStep = (step: string, details?: any) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[VERIFY-GIFTCARD-PAYMENT] ${step}${detailsStr}`);
};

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

  try {
    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    if (!stripeKey) throw new Error("STRIPE_SECRET_KEY is not set");

    const body = await req.json().catch(() => null);
    const sessionId = body?.sessionId;
    if (typeof sessionId !== "string" || !/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
      return json({ error: "Session ID is required" }, 400);
    }

    const stripe = new Stripe(stripeKey, { apiVersion: "2023-10-16" });
    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId);
    } catch (err) {
      if ((err as { code?: string })?.code === "resource_missing") {
        return json({ error: "Session not found" }, 404);
      }
      throw err;
    }

    // Same answer as for an unknown id, so this cannot be used to probe booking sessions.
    if (session.metadata?.kind !== "giftcard") {
      logStep("Rejected: not a gift card session", { sessionId });
      return json({ error: "Session not found" }, 404);
    }

    if (session.payment_status !== "paid") {
      logStep("Not paid yet", { sessionId, paymentStatus: session.payment_status });
      return json({ status: "pending" });
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      { auth: { persistSession: false } },
    );

    let card = await activateGiftCardFromSession(supabase, {
      id: session.id,
      payment_status: session.payment_status,
      payment_intent: session.payment_intent as string | { id: string } | null,
    });
    if (!card) {
      // Already activated by the webhook (or void / unknown).
      const { data, error } = await supabase
        .from("gift_cards")
        .select("*")
        .eq("stripe_session_id", session.id)
        .maybeSingle();
      if (error) throw new Error(`Loading gift card failed: ${error.message}`);
      card = data;
    }

    // Refunded / disputed purchase: the card is not valid. Never return its code.
    if (card?.status === "void") {
      logStep("Card is void", { sessionId, cardId: card.id });
      return json({ status: "void" });
    }

    if (!card || card.status !== "active" || !card.code || !card.expires_at) {
      logStep("Card not active yet", { sessionId, status: card?.status ?? "missing" });
      return json({ status: "pending" });
    }

    // A failed send must not hide the code from the buyer: the claim is released
    // on failure and the webhook / cron sweep retry it.
    try {
      const outcome = await claimAndSendGiftCardEmail(supabase, card.id);
      logStep("Email outcome", { cardId: card.id, outcome });
    } catch (err) {
      logStep("ERROR sending email (non-fatal)", { cardId: card.id, error: err instanceof Error ? err.message : String(err) });
    }

    return json({
      status: "active",
      amount: card.initial_amount,
      code: card.code,
      expiresAt: card.expires_at,
      buyerEmail: card.buyer_email,
    });
  } catch (error) {
    logStep("ERROR in verify-giftcard-payment", { message: error instanceof Error ? error.message : String(error) });
    return json({ error: "Could not verify the payment. Please try again." }, 500);
  }
});
