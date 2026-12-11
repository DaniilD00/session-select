// deno-lint-ignore-file no-explicit-any
// Starts a gift card (presentkort) purchase: validates the buyer's input, creates
// a Stripe Checkout session and a pending gift_cards row. The card is activated
// later by stripe-webhook / verify-giftcard-payment once the session is paid.
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import Stripe from "https://esm.sh/stripe@14.21.0";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { getLocation } from "../_shared/locations.ts";
import { allowRateLimited, getClientIp, verifyTurnstile } from "../_shared/security.ts";
import { parseGiftCardPurchase } from "./validate.ts";

const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGIN") || "https://www.readypixelgo.se").split(",").map((o) => o.trim());

function getCorsHeaders(req: Request) {
  const origin = req.headers.get("origin") || "";
  const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  };
}

const CHECKOUT_EXPIRY_MINUTES = 30;

const logStep = (step: string, details?: any) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[CREATE-GIFTCARD-PAYMENT] ${step}${detailsStr}`);
};

serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);
  const json = (body: unknown, status: number) =>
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
    logStep("Function started");

    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    if (!stripeKey) throw new Error("STRIPE_SECRET_KEY is not set");

    const body = await req.json().catch(() => null);
    const parsed = parseGiftCardPurchase(body);
    if (!parsed.ok) {
      logStep("Rejected: invalid input", { error: parsed.error });
      return json({ error: parsed.error }, 400);
    }
    const input = parsed.value;

    const ip = getClientIp(req);
    const captcha = await verifyTurnstile(input.captchaToken, ip, "giftcard");
    if (!captcha.ok) {
      logStep("CAPTCHA rejected");
      return json({ error: captcha.error || "CAPTCHA verification failed" }, 400);
    }

    // Service role: gift_cards has no policies for anon/authenticated.
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      { auth: { persistSession: false } },
    );

    // Before anything is created at Stripe.
    if (!(await allowRateLimited(supabase, "giftcard-purchase", ip, 10, 60))) {
      logStep("Rate limited");
      return json({ error: "Too many attempts. Please try again later." }, 429);
    }

    const loc = getLocation("ronneby");
    const giftCardId = crypto.randomUUID();
    logStep("Creating checkout", { giftCardId, amount: input.amount, language: input.language });

    const stripe = new Stripe(stripeKey, { apiVersion: "2023-10-16" });

    // Find or create a 25% inclusive tax rate for Swedish moms
    const existingRates = await stripe.taxRates.list({ limit: 100, active: true });
    let taxRateId = existingRates.data.find(
      (r: Stripe.TaxRate) => r.percentage === 25 && r.inclusive && r.country === "SE",
    )?.id;

    if (!taxRateId) {
      const newRate = await stripe.taxRates.create({
        display_name: "Moms",
        description: "Swedish VAT 25%",
        percentage: 25,
        inclusive: true,
        country: "SE",
      });
      taxRateId = newRate.id;
      logStep("Created tax rate", { taxRateId });
    }

    // Only redirect back to an origin we trust — never a client-supplied one.
    const requestOrigin = req.headers.get("origin") || "";
    const redirectBase = ALLOWED_ORIGINS.includes(requestOrigin) ? requestOrigin : ALLOWED_ORIGINS[0];

    const session = await stripe.checkout.sessions.create({
      customer_email: input.email,
      line_items: [
        {
          price_data: {
            currency: "sek",
            product_data: { name: `Presentkort ReadyPixelGo – ${input.amount} kr` },
            unit_amount: input.amount * 100, // öre
            tax_behavior: "inclusive",
          },
          quantity: 1,
          tax_rates: [taxRateId],
        },
      ],
      mode: "payment",
      expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_EXPIRY_MINUTES * 60,
      invoice_creation: {
        enabled: true,
        invoice_data: {
          description: `ReadyPixelGo presentkort - ${input.amount} kr`,
          footer: "Moms 25% ingår i priset.",
        },
      },
      success_url: `${redirectBase}${loc.basePath}/presentkort/tack/?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${redirectBase}${loc.basePath}/presentkort/`,
      metadata: { kind: "giftcard", gift_card_id: giftCardId, location: "ronneby" },
    });
    logStep("Stripe session created", { sessionId: session.id });

    const { error: insertError } = await supabase.from("gift_cards").insert({
      id: giftCardId,
      status: "pending",
      initial_amount: input.amount,
      location: "ronneby",
      buyer_email: input.email,
      recipient_name: input.recipientName,
      sender_name: input.senderName,
      message: input.message,
      language: input.language,
      stripe_session_id: session.id,
    });

    if (insertError) {
      logStep("Database error", { error: insertError.message });
      // No payable session may exist without a row.
      try {
        await stripe.checkout.sessions.expire(session.id);
      } catch (expireError) {
        logStep("ERROR expiring session after failed insert", {
          sessionId: session.id,
          error: expireError instanceof Error ? expireError.message : String(expireError),
        });
      }
      return json({ error: "Could not start the payment. Please try again." }, 500);
    }

    logStep("Gift card pending", { giftCardId, sessionId: session.id });
    return json({ url: session.url }, 200);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logStep("ERROR in create-giftcard-payment", { message });
    return json({ error: "Could not start the payment. Please try again." }, 500);
  }
});
