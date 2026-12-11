// deno-lint-ignore-file no-explicit-any
// Batch sweep for gift card emails, called by pg_cron every 10 minutes. Sends
// the email for active cards whose email was never marked sent. The body is
// ignored. It is safe to leave public (verify_jwt = false): it only ever sends a
// card to its own buyer, and the claim in claimAndSendGiftCardEmail stops a
// double send.
import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { claimAndSendGiftCardEmail } from "../_shared/giftcardEmail.ts";

const BATCH_LIMIT = 20;
// The webhook and the thank-you page normally send within seconds; give them
// time before the sweep steps in.
const GRACE_MINUTES = 2;

const logStep = (step: string, details?: any) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[SEND-GIFTCARD-EMAIL] ${step}${detailsStr}`);
};

serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
      { auth: { persistSession: false } },
    );

    const cutoff = new Date(Date.now() - GRACE_MINUTES * 60 * 1000).toISOString();
    const { data: due, error } = await supabase
      .from("gift_cards")
      .select("id")
      .eq("status", "active")
      .is("email_sent_at", null)
      .lt("activated_at", cutoff)
      .order("activated_at", { ascending: true })
      .limit(BATCH_LIMIT);
    if (error) throw new Error(`Selecting due gift cards failed: ${error.message}`);

    let sent = 0;
    let failed = 0;
    for (const { id } of due ?? []) {
      try {
        const outcome = await claimAndSendGiftCardEmail(supabase, id);
        if (outcome === "sent") sent++;
        else if (outcome === "failed") failed++;
      } catch (err) {
        // One bad card must not stop the rest of the batch.
        failed++;
        logStep("ERROR sending card", { cardId: id, error: err instanceof Error ? err.message : String(err) });
      }
    }

    const processed = (due ?? []).length;
    logStep("Sweep done", { processed, sent, failed });
    return new Response(JSON.stringify({ processed, sent, failed }), {
      headers: { "Content-Type": "application/json" },
      status: 200,
    });
  } catch (err) {
    logStep("ERROR in send-giftcard-email", { message: err instanceof Error ? err.message : String(err) });
    return new Response(JSON.stringify({ error: "Sweep failed" }), {
      headers: { "Content-Type": "application/json" },
      status: 500,
    });
  }
});
