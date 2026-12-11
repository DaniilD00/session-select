// @ts-nocheck
// Minimal typing shim so local TypeScript tooling doesn't complain; Supabase provides Deno at runtime
// eslint-disable-next-line @typescript-eslint/no-unused-vars
declare const Deno: { env: { get: (name: string) => string | undefined } };
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import Stripe from "https://esm.sh/stripe@14.21.0";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { getLocation, getTables } from "../_shared/locations.ts";

const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGIN") || "https://www.readypixelgo.se").split(",").map(o => o.trim());

function getCorsHeaders(req: Request) {
  const origin = req.headers.get("origin") || "";
  const allowedOrigin = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  };
}

// What the booking-success page shows. Anyone holding the checkout session id
// can call this function, so internal fields (review token, Stripe ids, admin
// flags) never leave the server.
const PUBLIC_BOOKING_FIELDS = [
  "id", "booking_date", "time_slot", "duration_minutes", "adults", "children",
  "total_price", "email", "phone", "payment_method", "payment_status",
  "gift_card_amount",
] as const;
const toPublicBooking = (row: any) =>
  row ? Object.fromEntries(PUBLIC_BOOKING_FIELDS.map((k) => [k, row[k] ?? null])) : null;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const logStep = (step: string, details?: any) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : '';
  console.log(`[VERIFY-PAYMENT] ${step}${detailsStr}`);
};

serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    logStep("Function started");

    const { sessionId, location, bookingId } = await req.json();

    // ── Booking paid entirely with a gift card: there is no Stripe session, so
    // the success page asks by booking id instead. Read-only, no Stripe call,
    // no email (create-payment already sent it). A random UUID is as hard to
    // guess as a session id, and only such bookings are ever answered.
    if (!sessionId && typeof bookingId === "string" && UUID_PATTERN.test(bookingId)) {
      const supabaseClient = createClient(
        Deno.env.get("SUPABASE_URL") ?? "",
        Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
        { auth: { persistSession: false } }
      );
      const { data: row, error } = await supabaseClient
        .from(getTables("ronneby").bookings)
        .select("*")
        .eq("id", bookingId)
        .maybeSingle();
      if (error || !row || row.payment_method !== "giftcard" || row.payment_status !== "paid") {
        logStep("Gift card booking not verified", { bookingId, error: error?.message });
        return new Response(JSON.stringify({ error: "Could not verify payment" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
          status: 404,
        });
      }
      return new Response(JSON.stringify({
        success: true,
        paymentStatus: "paid",
        booking: toPublicBooking(row)
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });
    }

    if (!sessionId || typeof sessionId !== "string" || !/^cs_[A-Za-z0-9_]+$/.test(sessionId)) {
      throw new Error("Session ID is required");
    }

    const loc = getLocation(location);
    const tables = getTables(loc.id);

    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    if (!stripeKey) throw new Error("STRIPE_SECRET_KEY is not set");

    const stripe = new Stripe(stripeKey, { apiVersion: "2023-10-16" });
    const supabaseClient = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      { auth: { persistSession: false } }
    );

    logStep("Retrieving Stripe session", { sessionId });

    // Get the session from Stripe
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    logStep("Stripe session retrieved", { 
      status: session.payment_status,
      amount: session.amount_total 
    });

    // Fetch booking(s) first to detect already-paid state (prevents duplicate
    // emails). A multi-slot Ronneby booking shares one Stripe session across
    // several rows (one per occupied slot) — the earliest one is primary.
    const { data: existingBookings, error: existingError } = await supabaseClient
      .from(tables.bookings)
      .select("*")
      .eq("stripe_session_id", sessionId);

    if (existingError || !existingBookings || existingBookings.length === 0) {
      logStep("Booking fetch error", { error: existingError });
      throw new Error(`Booking not found for session ${sessionId}`);
    }

    const existingPrimary = existingBookings.find((b: any) => b.is_group_primary) ?? existingBookings[0];

    // If already marked paid, skip re-sending confirmation
    if (session.payment_status === "paid" && existingPrimary.payment_status === "paid") {
      logStep("Booking already paid; skip duplicate confirmation", { bookingId: existingPrimary.id });
      return new Response(JSON.stringify({
        success: true,
        paymentStatus: existingPrimary.payment_status,
        booking: toPublicBooking(existingPrimary)
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });
    }

    // Only settle the booking once Stripe has: paid -> paid, an expired
    // checkout -> failed. Anything else (still open, async payment in flight)
    // stays pending, so an early visit here can't free a slot mid-payment.
    const newStatus =
      session.payment_status === "paid" ? "paid" : session.status === "expired" ? "failed" : null;
    if (!newStatus) {
      return new Response(JSON.stringify({
        success: true,
        paymentStatus: session.payment_status,
        booking: toPublicBooking(existingPrimary)
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        status: 200,
      });
    }

    // Update every row in the group
    const { data: updatedRows, error: updateError } = await supabaseClient
      .from(tables.bookings)
      .update({ payment_status: newStatus })
      .eq("stripe_session_id", sessionId)
      .select();

    if (updateError || !updatedRows || updatedRows.length === 0) {
      logStep("Database update error", { error: updateError });
      throw new Error(`Failed to update booking: ${updateError?.message}`);
    }

    const booking = updatedRows.find((b: any) => b.is_group_primary) ?? updatedRows[0];

    logStep("Booking updated", { bookingId: booking?.id, status: booking?.payment_status, rowCount: updatedRows.length });

    // If payment is successful, send confirmation email
    if (session.payment_status === "paid" && booking) {
      logStep("Triggering confirmation email", { bookingId: booking.id });
      
      // Call the send-confirmation function
      const emailResponse = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/send-booking-confirmation`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
        },
        body: JSON.stringify({ bookingId: booking.id, location: loc.id }),
      });

      const emailResult = await emailResponse.json();
      logStep("Email confirmation result", { emailResult });
    }

    return new Response(JSON.stringify({
      success: true,
      paymentStatus: session.payment_status,
      booking: toPublicBooking(booking)
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 200,
    });

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logStep("ERROR in verify-payment", { message: errorMessage });
    return new Response(JSON.stringify({ error: "Could not verify payment" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }
});