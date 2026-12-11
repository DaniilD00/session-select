// @ts-nocheck
// Minimal typing shim so local TypeScript tooling doesn't complain; Supabase provides Deno at runtime
// eslint-disable-next-line @typescript-eslint/no-unused-vars
declare const Deno: { env: { get: (name: string) => string | undefined } };
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import Stripe from "https://esm.sh/stripe@14.21.0";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { defaultSlotsForDate, fromMinutes, getLocation, getPricing, getTables, stockholmInstant, toMinutes } from "../_shared/locations.ts";
import { checkPromoCode } from "../_shared/promos.ts";
import { getClientIp, verifyTurnstile } from "../_shared/security.ts";
import { normalizeGiftCardCode } from "../_shared/giftcards.ts";
import { checkoutWithGiftCard, releaseHoldsForCode } from "../_shared/giftcardRedeem.ts";

const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGIN") || "https://www.readypixelgo.se").split(",").map(o => o.trim());

function getCorsHeaders(req: Request) {
  const origin = req.headers.get("origin") || "";
  const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  };
}

// Keep below the hold in release-stale-bookings (MIN_HOLD_MINUTES).
const CHECKOUT_EXPIRY_MINUTES = 30;

const logStep = (step: string, details?: any) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : '';
  console.log(`[CREATE-PAYMENT] ${step}${detailsStr}`);
};

// Same call stripe-webhook makes once a booking is paid. Never fails the request.
async function sendBookingConfirmation(bookingId: string, location: string) {
  try {
    const emailResponse = await fetch(
      `${Deno.env.get("SUPABASE_URL")}/functions/v1/send-booking-confirmation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
        },
        body: JSON.stringify({ bookingId, location }),
      }
    );
    const emailResult = await emailResponse.json();
    logStep("Confirmation email result", { emailResult });
  } catch (emailError) {
    // The booking is already marked paid
    logStep("Email sending failed (non-fatal)", { error: String(emailError) });
  }
}

serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    logStep("Function started");

    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    if (!stripeKey) throw new Error("STRIPE_SECRET_KEY is not set");
    logStep("Stripe key verified");

    // Use service role key for database operations
    const supabaseClient = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      { auth: { persistSession: false } }
    );

  const { bookingData } = await req.json();
    // Contact details stay out of the logs.
    logStep("Booking data received", {
      location: bookingData?.location,
      bookingDate: bookingData?.bookingDate,
      timeSlot: bookingData?.timeSlot,
      slotCount: bookingData?.slotCount,
    });

    if (!bookingData || typeof bookingData !== "object") {
      throw new Error("Invalid booking data");
    }

    // ── Server-side input validation (never trust the client) ──
    const email = String(bookingData.email || "").trim().slice(0, 255);
    const phone = String(bookingData.phone || "").trim().slice(0, 40);
    const bookingDate = String(bookingData.bookingDate || "").trim();
    // A single start time, e.g. "19:00" — this is what TimeSlotSelector /
    // BookingForm has always actually sent. (This used to require a
    // "HH:MM - HH:MM" range, which no plain start time could ever match —
    // every booking attempt was rejected here. Fixed as part of adding
    // Ronneby's multi-slot booking below, which needed this validation
    // touched anyway.)
    const timeSlot = String(bookingData.timeSlot || "").trim().slice(0, 5);

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("Invalid email address");
    }
    const phoneDigits = phone.replace(/\D/g, "");
    if (phoneDigits.length < 6 || phoneDigits.length > 15) {
      throw new Error("Invalid phone number");
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(bookingDate) || isNaN(new Date(bookingDate).getTime())) {
      throw new Error("Invalid booking date");
    }
    const todayStr = new Date().toISOString().split("T")[0];
    const maxDate = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
    if (bookingDate < todayStr || bookingDate > maxDate) {
      throw new Error("Booking date is out of range");
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(timeSlot)) {
      throw new Error("Invalid time slot");
    }

    // ── CAPTCHA (Cloudflare Turnstile) — enforced when TURNSTILE_SECRET_KEY is set ──
    const captcha = await verifyTurnstile(bookingData.captchaToken, getClientIp(req), "booking");
    if (!captcha.ok) {
      logStep("CAPTCHA rejected");
      return new Response(JSON.stringify({ error: captcha.error || "CAPTCHA verification failed" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 400,
      });
    }

    // Resolve the location (defaults to Solna for backwards compatibility).
    const loc = getLocation(bookingData.location);
    const tables = getTables(loc.id);
    logStep("Location resolved", { location: loc.id, bookingsTable: tables.bookings });

    // ── Gift card (presentkort), Ronneby only. Without a code everything below
    // runs exactly as before. Only the reason is returned, never which codes exist.
    const giftCardCode = normalizeGiftCardCode(bookingData.giftCardCode);
    const giftCardInvalid = (reason: string) =>
      new Response(JSON.stringify({ error: "gift_card_invalid", code: "gift_card_invalid", reason }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 400,
      });
    if (giftCardCode && loc.id !== "ronneby") {
      logStep("Rejected: gift card outside Ronneby");
      return giftCardInvalid("inactive");
    }

    // ── Closing date: nothing can be booked after the venue's last day ──
    // The UI already hides these dates; this is the check that actually holds,
    // since bookingDate arrives from the client.
    if (loc.lastBookableDate && bookingDate > loc.lastBookableDate) {
      logStep("Rejected: past closing date", { bookingDate, lastBookableDate: loc.lastBookableDate });
      return new Response(
        JSON.stringify({ error: "This location is no longer taking bookings for that date." }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
      );
    }

    // Whole guests only — a fractional count would skew the per-person price.
    const adults = Math.max(0, Math.min(6, Math.floor(Number(bookingData.adults) || 0)));
    const children = Math.max(0, Math.min(6, Math.floor(Number(bookingData.children) || 0)));
    const totalPeople = adults + children;

    if (totalPeople < 1 || totalPeople > 6) {
      throw new Error("Invalid number of guests (1-6 required)");
    }

    // ── Ronneby only: book several consecutive slots in one go ──
    // The slots are taken straight from the location's own schedule, so this
    // stays correct if Ronneby's opening hours or interval ever change.
    const MAX_CONSECUTIVE_SLOTS = 4;

    let slotCount = Math.floor(Number(bookingData.slotCount) || 1);
    slotCount = Math.max(1, Math.min(MAX_CONSECUTIVE_SLOTS, slotCount));
    if (loc.id !== "ronneby") slotCount = 1; // consecutive-slot booking is Ronneby-only

    let slotTimes: string[] = [timeSlot];
    if (slotCount > 1) {
      const daySlots = defaultSlotsForDate(loc.id, bookingDate);
      const startIdx = daySlots.indexOf(timeSlot);
      if (startIdx === -1 || startIdx + slotCount > daySlots.length) {
        throw new Error("Not enough consecutive time slots available at that start time");
      }
      slotTimes = daySlots.slice(startIdx, startIdx + slotCount);
    }

    // ── Slot validity: only times the location actually offers that day ──
    // The availability check below matches start times exactly, so an
    // off-grid time (e.g. 11:15 between two half-hour slots) would otherwise
    // slip past it and overlap real bookings. Admin-added custom times
    // (active overrides) are bookable too, as they are in the calendar.
    const { data: dayOverrides } = await supabaseClient
      .from(tables.overrides)
      .select("time_slot, is_active")
      .eq("slot_date", bookingDate);
    const offeredTimes = new Set(defaultSlotsForDate(loc.id, bookingDate));
    for (const o of dayOverrides ?? []) {
      if (o.is_active) offeredTimes.add(o.time_slot);
    }
    if (!slotTimes.every((slot) => offeredTimes.has(slot))) {
      logStep("Rejected: time not offered", { bookingDate, slotTimes });
      return new Response(
        JSON.stringify({ error: "That time is not available. Please pick another time." }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
      );
    }

    // ── Lead time: the calendar hides slots starting too soon; enforce it here
    // too. A 30-minute grace covers guests who picked a slot right at the edge
    // and then spent a few minutes filling in the form.
    const LEAD_TIME_GRACE_MS = 30 * 60 * 1000;
    const earliestStart = Date.now() + loc.bookingLeadTimeHours * 60 * 60 * 1000 - LEAD_TIME_GRACE_MS;
    if (stockholmInstant(bookingDate, slotTimes[0]).getTime() < earliestStart) {
      logStep("Rejected: inside lead time", { bookingDate, timeSlot: slotTimes[0] });
      return new Response(
        JSON.stringify({ error: "That time is too soon to book online. Please pick a later time." }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
      );
    }

    // Session runs from the first slot to the end of the last one.
    const durationMinutes =
      toMinutes(slotTimes[slotTimes.length - 1]) - toMinutes(slotTimes[0]) + loc.sessionMinutes;

    // ── Gift card: free this card's abandoned checkouts first (spec §6 step 2),
    // before the abuse guard and availability check count them, so a guest who
    // went back from Stripe can re-book the same slot with the card's full balance.
    if (giftCardCode) {
      await releaseHoldsForCode(supabaseClient, new Stripe(stripeKey, { apiVersion: "2023-10-16" }), giftCardCode);
    }

    // ── Abuse guard: cap recent pending bookings per email ──
    const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const { count: recentPending } = await supabaseClient
      .from(tables.bookings)
      .select("id", { count: "exact", head: true })
      .eq("email", email)
      .eq("payment_status", "pending")
      .gte("created_at", thirtyMinAgo);

    if ((recentPending ?? 0) >= 5) {
      throw new Error("Too many booking attempts. Please try again in a few minutes.");
    }

    // ── Availability check: reject if any of the requested slots is already
    // held/paid, or has been manually disabled by an admin override ──
    const { data: conflicts } = await supabaseClient
      .from(tables.bookings)
      .select("id")
      .eq("booking_date", bookingDate)
      .in("time_slot", slotTimes)
      .not("payment_status", "in", "(cancelled,failed)")
      .limit(1);

    if (conflicts && conflicts.length > 0) {
      return new Response(JSON.stringify({ error: "This time slot has just been booked. Please pick another time." }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 409,
      });
    }

    const { data: blockedOverrides } = await supabaseClient
      .from(tables.overrides)
      .select("time_slot")
      .eq("slot_date", bookingDate)
      .in("time_slot", slotTimes)
      .eq("is_active", false)
      .limit(1);

    if (blockedOverrides && blockedOverrides.length > 0) {
      return new Response(JSON.stringify({ error: "One of the selected times is no longer available. Please pick another time." }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 409,
      });
    }

    // ── Server-side price calculation (tiered per-person pricing) ──
    const tier = totalPeople <= 2 ? 0 : totalPeople <= 4 ? 1 : 2;

    const { adultRates, childRates } = getPricing(loc.id);

    const perSlotPrice = (adults * adultRates[tier]) + (children * childRates[tier]);
    let calculatedPrice = perSlotPrice * slotCount;

    // Multi-slot discount: 10% off for booking 2+ consecutive Ronneby slots.
    const MULTI_SLOT_DISCOUNT_PERCENT = 10;
    let discountPercent = slotCount > 1 ? MULTI_SLOT_DISCOUNT_PERCENT : 0;

    // Server-side promo code validation — stacks on top of the multi-slot discount.
    // Checked against this booking's own location, so a Solna-only code can't
    // be applied to a Ronneby booking by editing the request.
    let discountPercentFromPromo = 0;
    const promoCode = (bookingData.discountCode || "").trim().toUpperCase();
    if (promoCode) {
      const promo = checkPromoCode(promoCode, loc.id);
      if (promo.valid) discountPercentFromPromo = promo.percent;
      // Silently ignore invalid codes (don't reveal valid codes via error messages)
    }
    discountPercent += discountPercentFromPromo;

    if (discountPercent > 0) {
      calculatedPrice = Math.round(calculatedPrice * (1 - discountPercent / 100));
    }

    logStep("Server-calculated price", { calculatedPrice, adults, children, slotCount, discountPercent });

    const stripe = new Stripe(stripeKey, { apiVersion: "2023-10-16" });

    // Check if customer exists
    const customers = await stripe.customers.list({
      email,
      limit: 1
    });
    
    let customerId: string | undefined;
    if (customers.data.length > 0) {
      customerId = customers.data[0].id;
      logStep("Existing customer found", { customerId });
    } else {
      logStep("No existing Stripe customer; checkout will create one");
    }

    // Create Stripe checkout session for one-time payment

    // Find or create a 25% inclusive tax rate for Swedish moms
    const existingRates = await stripe.taxRates.list({ limit: 100, active: true });
    let taxRateId = existingRates.data.find(
      (r) => r.percentage === 25 && r.inclusive && r.country === "SE"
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

    // Never trust a client-supplied payment method. Stripe checkouts are "card";
    // a booking fully covered by a gift card is switched to "giftcard" afterwards
    // by checkoutWithGiftCard (_shared/giftcardRedeem.ts).
    const paymentMethod = "card";

    const timeRangeLabel = slotCount > 1
      ? `${slotTimes[0]}-${fromMinutes(toMinutes(slotTimes[0]) + durationMinutes)}`
      : timeSlot;

    // Checkout session for `amountSek`. With a gift card it charges only what the
    // card leaves and records the deduction; without one the session is exactly
    // as before (amountSek = calculatedPrice, no gift card fields).
    const checkoutParams = (amountSek: number, giftCardAmount = 0) => ({
      customer: customerId,
      customer_email: customerId ? undefined : email,
      line_items: [
        {
          price_data: {
            currency: "sek",
            product_data: {
              name: `Event Booking - ${bookingDate}`,
              description: `Time: ${timeRangeLabel}${slotCount > 1 ? ` (${slotCount} slots)` : ""}, People: ${adults} adults + ${children} children${giftCardAmount > 0 ? ` (presentkort −${giftCardAmount} kr)` : ""}`
            },
            unit_amount: amountSek * 100, // Convert to öre (Swedish cents)
            tax_behavior: "inclusive",
          },
          quantity: 1,
          tax_rates: [taxRateId],
        },
      ],
      mode: "payment",
      // Stripe's minimum. release-stale-bookings holds a pending slot a little
      // longer than this, so a guest can never pay for a slot that was already
      // released and handed to someone else.
      expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_EXPIRY_MINUTES * 60,
      invoice_creation: {
        enabled: true,
        invoice_data: {
          description: `ReadyPixelGo Event Booking - ${bookingDate} at ${timeRangeLabel}`,
          footer: "Moms 25% ingår i priset.",
        },
      },
      success_url: `${redirectBase}${loc.basePath}/booking-success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${redirectBase}${loc.basePath}/`,
      metadata: {
        location: loc.id,
        booking_date: bookingDate,
        time_slot: timeSlot,
        slot_count: slotCount.toString(),
        adults: adults.toString(),
        children: children.toString(),
        email,
        phone,
        payment_method: paymentMethod,
        discount_code: discountPercentFromPromo > 0 ? promoCode : "",
        discount_percent: discountPercent.toString(),
        discount_amount: calculatedPrice.toString(),
        ...(giftCardAmount > 0 ? { gift_card_amount: giftCardAmount.toString() } : {}),
      }
    });

    // Create one booking row per occupied slot — this keeps the existing
    // exact-match availability/blocking logic working unchanged for every
    // other part of the app. Rows sharing booking_group_id belong to the
    // same checkout; the earliest slot (is_group_primary) carries the full
    // combined price and party size so nothing is double-counted, and is the
    // row everything else (confirmation email, admin display) treats as "the
    // booking". Single-slot bookings (Solna, or Ronneby with slotCount=1)
    // get exactly one row with booking_group_id = null, unchanged from before.
    const groupId = slotCount > 1 ? crypto.randomUUID() : null;
    const buildBookingRows = (stripeSessionId: string | null) => slotTimes.map((slot, idx) => ({
      booking_date: bookingDate,
      time_slot: slot,
      adults,
      children,
      total_price: idx === 0 ? calculatedPrice : 0,
      email,
      phone,
      payment_method: paymentMethod,
      payment_status: "pending",
      stripe_session_id: stripeSessionId,
      user_id: null,
      // null means "the location's normal session length" — same convention
      // the admin panel uses, so only a genuinely longer session is stored.
      duration_minutes: idx === 0 && durationMinutes !== loc.sessionMinutes ? durationMinutes : null,
      booking_group_id: groupId,
      is_group_primary: idx === 0,
    }));

    // ── With a gift card: insert, redeem, then Stripe only for what is left
    // (spec §6 steps 3-7; step 2 ran before the availability check). ──
    if (giftCardCode) {
      const result = await checkoutWithGiftCard({
        supabase: supabaseClient,
        stripe,
        code: giftCardCode,
        price: calculatedPrice,
        rows: buildBookingRows(null),
        createSession: (remaining: number, deducted: number) =>
          stripe.checkout.sessions.create(checkoutParams(remaining, deducted)),
        sendConfirmation: (bookingId: string) => sendBookingConfirmation(bookingId, loc.id),
      });
      if (result.kind === "invalid") return giftCardInvalid(result.reason);

      const body = result.kind === "confirmed"
        ? { confirmed: true, bookingId: result.bookingId }
        : { url: result.url, bookingId: result.bookingId, sessionId: result.sessionId };
      return new Response(JSON.stringify(body), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });
    }

    const session = await stripe.checkout.sessions.create(checkoutParams(calculatedPrice));

    logStep("Stripe session created", { sessionId: session.id });

    const bookingRows = buildBookingRows(session.id);

    const { data: insertedRows, error: bookingError } = await supabaseClient
      .from(tables.bookings)
      .insert(bookingRows)
      .select();

    if (bookingError || !insertedRows || insertedRows.length === 0) {
      logStep("Database error", { error: bookingError });
      throw new Error("Failed to create booking. Please try again.");
    }

    const primaryBooking = insertedRows.find((b: any) => b.is_group_primary) ?? insertedRows[0];

    logStep("Booking created in database", { bookingId: primaryBooking.id, slotCount, rowCount: insertedRows.length });

    return new Response(JSON.stringify({
      url: session.url,
      bookingId: primaryBooking.id,
      sessionId: session.id
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 200,
    });

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logStep("ERROR in create-payment", { message: errorMessage });
    return new Response(JSON.stringify({ error: errorMessage }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }
});