// Gift card (presentkort) email: HTML builder plus the claim-and-send flow.
// Styled after send-booking-confirmation / send-waitlist-email (dark #050816,
// header gradient #0ea5e9 -> #8b5cf6, accent #22d3ee). All guest text goes
// through escapeHtml.
import { Resend } from "npm:resend@2.0.0";
import { buildGiftCardPdf, type GiftCardPrintData } from "./giftcardPdf.ts";
import { type GiftCardRow, formatGiftCardCode, printedExpiryDate } from "./giftcards.ts";
import { escapeHtml } from "./html.ts";
import { getLocation } from "./locations.ts";

// getLocation has no display-name field, so the venue name lives here.
const RONNEBY_VENUE_NAME = "Ready Pixel Go Ronneby";
const PDF_FILENAME = "ReadyPixelGo-presentkort.pdf";
const CLAIM_STALE_MS = 5 * 60 * 1000;

export type SendOutcome = "sent" | "skipped" | "failed";

const COPY = {
  sv: {
    htmlLang: "sv",
    subject: (amount: number) => `Ditt presentkort från ReadyPixelGo – ${amount} kr`,
    amount: (amount: number) => `${amount} kr`,
    heading: "Ditt presentkort 🎁",
    intro: "Tack för ditt köp! Här är presentkortet. PDF:en i bilagan går att skriva ut eller skicka vidare.",
    to: "Till",
    from: "Från",
    codeLabel: "Din presentkortskod",
    validUntil: "Giltigt t.o.m.",
    howToTitle: "Så använder du presentkortet",
    howTo: (site: string) =>
      `Boka på <strong style="color:#22d3ee;">${site}/ronneby</strong> och ange koden under <strong>”Har du ett presentkort?”</strong>. Beloppet dras av från priset, och eventuellt saldo ligger kvar på kortet.`,
    cta: "Boka nu",
    where: "Hitta hit",
    reminder: "Ta med innerskor och sportkläder till LED-golvet.",
  },
  en: {
    htmlLang: "en",
    subject: (amount: number) => `Your ReadyPixelGo gift card – ${amount} SEK`,
    amount: (amount: number) => `${amount} SEK`,
    heading: "Your gift card 🎁",
    intro: "Thank you for your purchase! Here is your gift card. The attached PDF can be printed or forwarded.",
    to: "To",
    from: "From",
    codeLabel: "Your gift card code",
    validUntil: "Valid until",
    howToTitle: "How to use your gift card",
    howTo: (site: string) =>
      `Book at <strong style="color:#22d3ee;">${site}/ronneby</strong> and enter the code under <strong>“Do you have a gift card?”</strong>. The amount is deducted from the price, and any balance stays on the card.`,
    cta: "Book now",
    where: "Find us",
    reminder: "Bring indoor shoes and sportswear for the LED floor.",
  },
} as const;

export function buildGiftCardEmail(data: GiftCardPrintData & { bookUrl: string }): { subject: string; html: string } {
  const t = COPY[data.language];
  const siteHost = data.siteUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "");

  const extraRow = (label: string, value: string | null) =>
    value
      ? `<p style="margin:0 0 6px; color:#cbd5e1; font-size:15px;"><strong style="color:#22d3ee;">${label}:</strong> ${escapeHtml(value)}</p>`
      : "";
  const messageBlock = data.message
    ? `<p style="margin:8px 0 0; color:#e2e8f0; font-size:15px; line-height:1.6; font-style:italic;">”${escapeHtml(data.message)}”</p>`
    : "";
  const extras = extraRow(t.to, data.recipientName) + extraRow(t.from, data.senderName) + messageBlock;
  const extrasBox = extras
    ? `<div style="margin:0 0 24px; padding:16px 20px; border-radius:14px; background:rgba(30,41,59,0.6); border:1px solid rgba(56,189,248,0.2);">${extras}</div>`
    : "";

  const html = `
    <!DOCTYPE html>
    <html lang="${t.htmlLang}">
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <meta name="color-scheme" content="dark light">
      <meta name="supported-color-schemes" content="dark light">
      <style>
        :root { color-scheme: dark; }
        @media (prefers-color-scheme: dark) {
          body { background:#050816 !important; }
        }
      </style>
    </head>
    <body style="margin:0; padding:0; background:#050816; background-color:#050816 !important;">
      <div style="background:#050816; padding:24px 12px;">
        <div style="max-width:600px; margin:0 auto; background:linear-gradient(135deg, #0f172a 0%, #1e293b 100%); border-radius:20px; padding:0; overflow:hidden; box-shadow:0 20px 60px rgba(0,0,0,0.5);">

          <!-- Header with gradient -->
          <div style="background:linear-gradient(135deg,#0ea5e9,#8b5cf6); background-color:#0ea5e9; padding:32px 28px; text-align:center;">
            <p style="letter-spacing:0.3em; text-transform:uppercase; color:#ffffff; font-size:13px; margin:0 0 12px; font-weight:600; opacity:0.95;">Ready Pixel Go</p>
            <h1 style="font-size:28px; margin:0; color:#ffffff; font-weight:700; line-height:1.3;">${t.heading}</h1>
          </div>

          <!-- Main content -->
          <div style="padding:32px 28px; color:#e2e8f0; font-family:'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;">
            <p style="margin:0 0 24px; color:#cbd5e1; line-height:1.6; font-size:15px;">${t.intro}</p>

            ${extrasBox}

            <!-- Code box -->
            <div style="margin:28px 0; padding:24px; border-radius:16px; background:linear-gradient(135deg,#22d3ee,#0ea5e9); background-color:#0ea5e9; text-align:center; box-shadow:0 8px 24px rgba(34,211,238,0.3);">
              <p style="margin:0 0 4px; font-size:34px; font-weight:800; color:#0c4a6e;">${escapeHtml(t.amount(data.amount))}</p>
              <p style="margin:0 0 8px; text-transform:uppercase; font-size:11px; letter-spacing:0.25em; color:#0c4a6e; font-weight:700;">${t.codeLabel}</p>
              <div style="background:rgba(255,255,255,0.95); border-radius:12px; padding:16px; margin:12px 0;">
                <p style="font-size:22px; font-weight:800; letter-spacing:0.1em; margin:0; color:#0f172a; font-family:'Courier New', monospace;">${escapeHtml(formatGiftCardCode(data.code))}</p>
              </div>
              <p style="margin:8px 0 0; color:#0c4a6e; font-size:13px; font-weight:600;">
                ${t.validUntil} ${escapeHtml(printedExpiryDate(data.expiresAt))}
              </p>
            </div>

            <!-- CTA Button -->
            <div style="text-align:center; margin:28px 0;">
              <a href="${escapeHtml(data.bookUrl)}" style="display:inline-block; padding:16px 32px; border-radius:50px; background:#22d3ee; color:#0f172a; text-decoration:none; font-weight:700; font-size:14px; box-shadow:0 4px 14px rgba(34,211,238,0.4);">
                🎮 ${t.cta}
              </a>
            </div>

            <!-- How to use -->
            <div style="margin-top:32px; padding:20px; border-radius:14px; background:rgba(30,41,59,0.6); border:1px solid rgba(56,189,248,0.2);">
              <p style="margin:0 0 12px; font-weight:700; color:#22d3ee; font-size:16px;">💡 ${t.howToTitle}</p>
              <p style="margin:0; color:#cbd5e1; line-height:1.7; font-size:14px;">${t.howTo(escapeHtml(siteHost))}</p>
            </div>

            <!-- Address and reminder -->
            <div style="margin-top:20px; padding:16px 20px; border-radius:12px; background:rgba(251,191,36,0.15); border-left:4px solid #fbbf24;">
              <p style="margin:0; color:#fbbf24; font-weight:700; font-size:14px;">📍 ${t.where}</p>
              <p style="margin:8px 0 0; color:#fde68a; font-size:13px; line-height:1.6;">
                ${escapeHtml(data.venueName)}, ${escapeHtml(data.venueAddress)}<br>${t.reminder}
              </p>
            </div>

            <!-- Footer -->
            <div style="margin-top:28px; padding-top:20px; border-top:1px solid rgba(226,232,240,0.1); text-align:center;">
              <p style="margin:0; font-size:11px; color:#475569; line-height:1.5;">
                © Ready Pixel Go | ${escapeHtml(data.venueAddress)}
              </p>
            </div>

          </div>
        </div>
      </div>
    </body>
    </html>
  `;

  return { subject: t.subject(data.amount), html };
}

export function giftCardPrintDataFromRow(row: GiftCardRow, siteUrl: string): GiftCardPrintData {
  if (!row.code || !row.expires_at) {
    throw new Error(`Gift card ${row.id} has no code or expiry (not activated)`);
  }
  return {
    code: row.code,
    amount: row.initial_amount,
    expiresAt: row.expires_at,
    recipientName: row.recipient_name,
    senderName: row.sender_name,
    message: row.message,
    language: row.language,
    venueName: RONNEBY_VENUE_NAME,
    venueAddress: getLocation("ronneby").address,
    siteUrl,
  };
}

// Chunked: spreading a whole PDF into String.fromCharCode overflows the stack.
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const logStep = (step: string, details?: Record<string, unknown>) =>
  console.log(`[GIFTCARD-EMAIL] ${step}${details ? ` - ${JSON.stringify(details)}` : ""}`);

// Sends the gift card email + PDF to the buyer, at most once at a time: only the
// caller whose conditional UPDATE returns the row sends (spec §5). `force`
// resets the sent/claimed flags first (admin "resend").
export async function claimAndSendGiftCardEmail(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cardId: string,
  opts: { force?: boolean } = {},
): Promise<SendOutcome> {
  if (opts.force) {
    const { error } = await supabase
      .from("gift_cards")
      .update({ email_sent_at: null, email_claimed_at: null })
      .eq("id", cardId)
      .eq("status", "active");
    if (error) {
      logStep("ERROR resetting email flags", { cardId, error: error.message });
      return "failed";
    }
  }

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const fiveMinAgoIso = new Date(now - CLAIM_STALE_MS).toISOString();
  const { data: row, error: claimError } = await supabase
    .from("gift_cards")
    .update({ email_claimed_at: nowIso })
    .eq("id", cardId)
    .eq("status", "active")
    .is("email_sent_at", null)
    .or(`email_claimed_at.is.null,email_claimed_at.lt.${fiveMinAgoIso}`)
    .select()
    .maybeSingle();
  if (claimError) {
    logStep("ERROR claiming card", { cardId, error: claimError.message });
    return "failed";
  }
  if (!row) return "skipped";

  try {
    const siteUrl = (Deno.env.get("PUBLIC_SITE_URL") ?? "https://readypixelgo.se").replace(/\/$/, "");
    const printData = giftCardPrintDataFromRow(row as GiftCardRow, siteUrl);
    const { subject, html } = buildGiftCardEmail({ ...printData, bookUrl: `${siteUrl}/ronneby/?action=book` });
    const pdf = await buildGiftCardPdf(printData);

    let fromAddress = Deno.env.get("RESEND_FROM");
    // Fallback if not set or if it's the default onboarding address (which causes errors with custom domains)
    if (!fromAddress || fromAddress.includes("onboarding@resend.dev")) {
      fromAddress = "Ready Pixel Go <no-reply@readypixelgo.se>";
    }

    // Same shape as the ICS attachment in send-booking-confirmation; resend@2.0.0's
    // Attachment type predates `contentType`, but the body is posted unchanged.
    const attachment = { filename: PDF_FILENAME, content: toBase64(pdf), contentType: "application/pdf" };
    const resend = new Resend(Deno.env.get("RESEND_API_KEY"));
    const response = await resend.emails.send({
      from: fromAddress,
      to: row.buyer_email,
      subject,
      html,
      attachments: [attachment],
    });
    if (response.error) throw new Error(response.error.message);
  } catch (err) {
    logStep("ERROR sending gift card email", { cardId, error: err instanceof Error ? err.message : String(err) });
    // Release the claim so the next caller does not have to wait out the 5 minutes.
    const { error: releaseError } = await supabase
      .from("gift_cards")
      .update({ email_claimed_at: null })
      .eq("id", cardId)
      .is("email_sent_at", null);
    if (releaseError) logStep("ERROR releasing claim", { cardId, error: releaseError.message });
    return "failed";
  }

  const { error: sentError } = await supabase
    .from("gift_cards")
    .update({ email_sent_at: new Date().toISOString() })
    .eq("id", cardId);
  if (sentError) {
    // The mail is out; reporting failure would make callers send it again.
    logStep("ERROR recording email_sent_at", { cardId, error: sentError.message });
  }
  logStep("Gift card email sent", { cardId });
  return "sent";
}
