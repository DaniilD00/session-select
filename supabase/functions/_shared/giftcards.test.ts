import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  cleanGiftText,
  computeGiftCardExpiry,
  formatGiftCardCode,
  formatGiftCardCodeInput,
  generateGiftCardCode,
  giftCardInputCaret,
  isValidGiftCardAmount,
  isWellFormedGiftCardCode,
  normalizeGiftCardCode,
  previewGiftCardDeduction,
  printedExpiryDate,
  sanitizeAdminSearch,
} from "./giftcards.ts";

Deno.test("generate: 16 chars from alphabet, unbiased source", () => {
  for (let i = 0; i < 200; i++) {
    const c = generateGiftCardCode();
    assertEquals(c.length, 16);
    assert(isWellFormedGiftCardCode(c));
  }
});
Deno.test("generate: rejection sampling skips bytes >= 248", () => {
  const bytes = [255, 248, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
  let i = 0;
  const code = generateGiftCardCode((n) => Uint8Array.from({ length: n }, () => bytes[i++ % bytes.length]));
  assertEquals(code, "23456789ABCDEFGH");
});
Deno.test("normalize", () => {
  assertEquals(normalizeGiftCardCode(" k7qm 3xpd-9fht w2nc "), "K7QM3XPD9FHTW2NC");
  assertEquals(normalizeGiftCardCode(null), "");
});
Deno.test("format", () => assertEquals(formatGiftCardCode("K7QM3XPD9FHTW2NC"), "K7QM-3XPD-9FHT-W2NC"));
Deno.test("input format: pasted plain code gets dashes", () =>
  assertEquals(formatGiftCardCodeInput("RBWQCBSNPHQGXP63"), "RBWQ-CBSN-PHQG-XP63"));
Deno.test("input format: dash appears only once the next group starts", () => {
  assertEquals(formatGiftCardCodeInput("RBW"), "RBW");
  assertEquals(formatGiftCardCodeInput("RBWQ"), "RBWQ");
  assertEquals(formatGiftCardCodeInput("RBWQC"), "RBWQ-C");
  assertEquals(formatGiftCardCodeInput("RBWQ-"), "RBWQ");
  assertEquals(formatGiftCardCodeInput(""), "");
});
Deno.test("input format: lower case, spaces, extra dashes and overflow", () => {
  assertEquals(formatGiftCardCodeInput(" rbwq cbsn-phqg--xp63 "), "RBWQ-CBSN-PHQG-XP63");
  assertEquals(formatGiftCardCodeInput("RBWQ-CBSN-PHQG-XP63"), "RBWQ-CBSN-PHQG-XP63");
  assertEquals(formatGiftCardCodeInput("RBWQCBSNPHQGXP63EXTRA"), "RBWQ-CBSN-PHQG-XP63");
});
Deno.test("input caret: stays after the same code character", () => {
  // typed 5th char at the end: "RBWQC" caret 5 -> "RBWQ-C" caret 6
  assertEquals(giftCardInputCaret("RBWQC", 5), 6);
  // caret right after 4th char stays before the dash
  assertEquals(giftCardInputCaret("RBWQCB", 4), 4);
  // edit in the middle of a formatted value: "RBWXQ-CBSN" caret 4 (after X)
  assertEquals(giftCardInputCaret("RBWXQ-CBSN", 4), 4);
  // caret after "RBWQ-CB" (7 raw incl. dash) -> 6 code chars -> index 7
  assertEquals(giftCardInputCaret("RBWQ-CBSN", 7), 7);
  assertEquals(giftCardInputCaret("", 0), 0);
  // more than 16 code chars before the caret is capped at the end
  assertEquals(giftCardInputCaret("RBWQCBSNPHQGXP63EXTRA", 21), 19);
});
Deno.test("wellFormed rejects ambiguous chars", () => assertEquals(isWellFormedGiftCardCode("K7QM3XPD9FHTW2N0"), false));
Deno.test("amount", () => {
  assert(isValidGiftCardAmount(100)); assert(isValidGiftCardAmount(2000));
  assertEquals(isValidGiftCardAmount(99), false); assertEquals(isValidGiftCardAmount(2001), false);
  assertEquals(isValidGiftCardAmount(150.5), false); assertEquals(isValidGiftCardAmount("500"), false);
});
Deno.test("previewGiftCardDeduction", () => {
  assertEquals(previewGiftCardDeduction(500, 350), { deducted: 350, remaining: 0 });
  assertEquals(previewGiftCardDeduction(150, 400), { deducted: 150, remaining: 250 });
  assertEquals(previewGiftCardDeduction(300, 302), { deducted: 299, remaining: 3 });
  assertEquals(previewGiftCardDeduction(0, 300), { deducted: 0, remaining: 300 });
});
Deno.test("cleanGiftText", () => {
  assertEquals(cleanGiftText("  Alva\u0007 ", 40), "Alva");
  assertEquals(cleanGiftText("   ", 40), null);
  assertEquals(cleanGiftText("x".repeat(50), 40)?.length, 40);
  assertEquals(cleanGiftText(42, 40), null);
});
Deno.test("computeGiftCardExpiry: end of the printed day, 2 years on, DST-aware", () => {
  assertEquals(computeGiftCardExpiry(new Date("2026-12-11T09:00:00Z")), "2028-12-11T23:00:00.000Z");
  assertEquals(computeGiftCardExpiry(new Date("2026-06-11T10:00:00Z")), "2028-06-11T22:00:00.000Z");
  assertEquals(computeGiftCardExpiry(new Date("2026-12-11T23:30:00Z")), "2028-12-12T23:00:00.000Z"); // already the 12th in Stockholm
  assertEquals(printedExpiryDate(computeGiftCardExpiry(new Date("2026-12-11T09:00:00Z"))), "2028-12-11");
});
Deno.test("printedExpiryDate is the Stockholm day before the cutoff", () => {
  assertEquals(printedExpiryDate("2028-12-11T23:00:00Z"), "2028-12-11"); // 00:00 CET on the 12th
  assertEquals(printedExpiryDate("2028-06-11T22:00:00Z"), "2028-06-11"); // 00:00 CEST on the 12th
});
Deno.test("sanitizeAdminSearch strips PostgREST syntax", () => {
  assertEquals(sanitizeAdminSearch("anna,(or).x"), "annaor.x");
  assertEquals(sanitizeAdminSearch("Åsa Öberg"), "Åsa Öberg");
});
Deno.test("computeGiftCardExpiry: DST change days keep midnight Stockholm", () => {
  // 2028-03-26 is the spring-forward Sunday: 00:00 that day is still CET.
  assertEquals(computeGiftCardExpiry(new Date("2026-03-25T12:00:00Z")), "2028-03-25T23:00:00.000Z");
  assertEquals(computeGiftCardExpiry(new Date("2026-03-26T12:00:00Z")), "2028-03-26T22:00:00.000Z");
  // 2028-10-29 is the fall-back Sunday: 00:00 that day is still CEST.
  assertEquals(computeGiftCardExpiry(new Date("2026-10-28T12:00:00Z")), "2028-10-28T22:00:00.000Z");
  assertEquals(computeGiftCardExpiry(new Date("2026-10-29T12:00:00Z")), "2028-10-29T23:00:00.000Z");
});
Deno.test("computeGiftCardExpiry: Feb 29 rolls over to Mar 1 (+1 day = Mar 2)", () => {
  assertEquals(computeGiftCardExpiry(new Date("2028-02-29T12:00:00Z")), "2030-03-01T23:00:00.000Z");
});
Deno.test("previewGiftCardDeduction: leave-3-SEK edge cases", () => {
  assertEquals(previewGiftCardDeduction(297, 300), { deducted: 297, remaining: 3 });
  assertEquals(previewGiftCardDeduction(298, 300), { deducted: 297, remaining: 3 });
  assertEquals(previewGiftCardDeduction(1, 2), { deducted: 0, remaining: 2 }); // price - 3 <= 0
  assertEquals(previewGiftCardDeduction(100, 100), { deducted: 100, remaining: 0 });
});
Deno.test("cleanGiftText: line breaks and tabs become single spaces", () => {
  assertEquals(cleanGiftText("Grattis!\nKram Olle", 200), "Grattis! Kram Olle");
  assertEquals(cleanGiftText("a\r\n\r\nb\tc", 200), "a b c");
  assertEquals(cleanGiftText("a   b", 200), "a b");
});
