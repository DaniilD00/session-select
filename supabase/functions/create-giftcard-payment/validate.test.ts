import { assertEquals } from "jsr:@std/assert@1";
import { parseGiftCardPurchase } from "./validate.ts";

Deno.test("valid input", () => {
  const r = parseGiftCardPurchase({ amount: 500, email: "a@b.se", recipientName: " Alva ", senderName: "", message: "Hej", language: "sv", captchaToken: "t", termsAccepted: true });
  assertEquals(r, { ok: true, value: { amount: 500, email: "a@b.se", recipientName: "Alva", senderName: null, message: "Hej", language: "sv", captchaToken: "t" } });
});

Deno.test("rejects", () => {
  for (const bad of [{ amount: 50 }, { amount: 2500 }, { amount: 500, email: "nope" }, { amount: 500, email: "a@b.se", termsAccepted: false }]) {
    assertEquals(parseGiftCardPurchase({ language: "sv", termsAccepted: true, email: "a@b.se", ...bad }).ok, false);
  }
});

Deno.test("unknown language falls back to sv", () => {
  const r = parseGiftCardPurchase({ amount: 100, email: "a@b.se", language: "de", termsAccepted: true });
  assertEquals(r.ok && r.value.language, "sv");
});
