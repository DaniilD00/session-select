import { assert, assertEquals } from "jsr:@std/assert@1";
import { buildGiftCardEmail, giftCardPrintDataFromRow } from "./giftcardEmail.ts";
import type { GiftCardPrintData } from "./giftcardPdf.ts";
import { printedExpiryDate, type GiftCardRow } from "./giftcards.ts";

const EXPIRES_AT = "2028-12-12T23:00:00.000Z";
const BOOK_URL = "https://readypixelgo.se/ronneby/?action=book";

function sample(overrides: Partial<GiftCardPrintData & { bookUrl: string }> = {}) {
  return {
    code: "K7QM3XPD9FHTW2NC",
    amount: 500,
    expiresAt: EXPIRES_AT,
    recipientName: "Kalle",
    senderName: "Mormor",
    message: "Grattis!",
    language: "sv" as const,
    venueName: "Ready Pixel Go Ronneby",
    venueAddress: "Karlskronagatan 32, 372 30 Ronneby",
    siteUrl: "https://readypixelgo.se",
    bookUrl: BOOK_URL,
    ...overrides,
  };
}

Deno.test("email_escapes_html", () => {
  const { html } = buildGiftCardEmail(
    sample({ recipientName: "<script>x</script>", senderName: "<b>S</b>", message: "<img src=x onerror=1>" }),
  );
  assert(html.includes("&lt;script&gt;"));
  assert(!html.includes("<script>"));
  assert(!html.includes("<b>S</b>"));
  assert(!html.includes("<img src=x"));
});

Deno.test("email_contains_code_amount_expiry", () => {
  const { html } = buildGiftCardEmail(sample());
  assert(html.includes("K7QM-3XPD-9FHT-W2NC"));
  assert(html.includes("500 kr"));
  assert(html.includes(printedExpiryDate(EXPIRES_AT)));
  assert(html.includes(BOOK_URL));
});

Deno.test("email_subject_sv_en", () => {
  assertEquals(buildGiftCardEmail(sample()).subject, "Ditt presentkort från ReadyPixelGo – 500 kr");
  assertEquals(
    buildGiftCardEmail(sample({ language: "en" })).subject,
    "Your ReadyPixelGo gift card – 500 SEK",
  );
});

Deno.test("email_english_body", () => {
  const { html } = buildGiftCardEmail(sample({ language: "en" }));
  assert(html.includes('lang="en"'));
  assert(html.includes("500 SEK"));
  assert(html.includes("Valid until"));
});

Deno.test("email_omits_optional_blocks_when_empty", () => {
  const { html } = buildGiftCardEmail(sample({ recipientName: null, senderName: null, message: null }));
  assert(!html.includes("Till:"));
  assert(!html.includes("Från:"));
});

Deno.test("print_data_from_row", () => {
  const row: GiftCardRow = {
    id: "id-1",
    code: "K7QM3XPD9FHTW2NC",
    status: "active",
    initial_amount: 500,
    balance: 500,
    buyer_email: "buyer@example.com",
    recipient_name: "Kalle",
    sender_name: null,
    message: null,
    language: "en",
    stripe_session_id: "cs_test_1",
    stripe_payment_intent_id: null,
    activated_at: "2026-12-12T10:00:00.000Z",
    expires_at: EXPIRES_AT,
    email_claimed_at: null,
    email_sent_at: null,
    created_at: "2026-12-12T09:00:00.000Z",
  };
  const data = giftCardPrintDataFromRow(row, "https://readypixelgo.se");
  assertEquals(data.code, "K7QM3XPD9FHTW2NC");
  assertEquals(data.amount, 500);
  assertEquals(data.expiresAt, EXPIRES_AT);
  assertEquals(data.language, "en");
  assertEquals(data.recipientName, "Kalle");
  assertEquals(data.senderName, null);
  assertEquals(data.venueName, "Ready Pixel Go Ronneby");
  assertEquals(data.venueAddress, "Karlskronagatan 32, 372 30 Ronneby");
  assertEquals(data.siteUrl, "https://readypixelgo.se");
});
