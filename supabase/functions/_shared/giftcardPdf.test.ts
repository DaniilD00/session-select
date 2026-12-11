import { assert, assertEquals } from "jsr:@std/assert@1";
import { PDFDocument } from "npm:pdf-lib@1.17.1";
import { buildGiftCardPdf, type GiftCardPrintData } from "./giftcardPdf.ts";

function sample(overrides: Partial<GiftCardPrintData> = {}): GiftCardPrintData {
  return {
    code: "K7QM3XPD9FHTW2NC",
    amount: 500,
    expiresAt: "2028-12-12T23:00:00.000Z",
    recipientName: "Kalle",
    senderName: "Mormor",
    message: "Grattis på födelsedagen!",
    language: "sv",
    venueName: "Ready Pixel Go Ronneby",
    venueAddress: "Karlskronagatan 32, 372 30 Ronneby",
    siteUrl: "https://readypixelgo.se",
    ...overrides,
  };
}

Deno.test("pdf_basic: valid PDF bytes", async () => {
  const bytes = await buildGiftCardPdf(sample());
  assertEquals(new TextDecoder().decode(bytes.slice(0, 5)), "%PDF-");
  assert(bytes.length > 2000, `PDF too small: ${bytes.length}`);
});

Deno.test("pdf_handles_emoji_and_swedish: unencodable characters are dropped, not thrown", async () => {
  const bytes = await buildGiftCardPdf(
    sample({ recipientName: "Åsa 🎉", senderName: "Mormor", message: "Grattis på 10-årsdagen! 🎂" }),
  );
  const doc = await PDFDocument.load(bytes);
  assertEquals(doc.getPageCount(), 1);
});

Deno.test("pdf_without_optional_text: all optional fields null", async () => {
  const bytes = await buildGiftCardPdf(sample({ recipientName: null, senderName: null, message: null }));
  const doc = await PDFDocument.load(bytes);
  assertEquals(doc.getPageCount(), 1);
});

Deno.test("pdf_english_and_long_message: still one page", async () => {
  const bytes = await buildGiftCardPdf(
    sample({ language: "en", message: "Happy birthday! ".repeat(12).trim() }),
  );
  const doc = await PDFDocument.load(bytes);
  assertEquals(doc.getPageCount(), 1);
});
