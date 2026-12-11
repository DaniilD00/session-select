// Pure input validation for create-giftcard-payment (no Deno / network APIs, so
// it can be unit-tested).
import { GIFT_TEXT_LIMITS, cleanGiftText, isValidGiftCardAmount } from "../_shared/giftcards.ts";

export interface GiftCardPurchaseInput {
  amount: number;
  email: string;
  recipientName: string | null;
  senderName: string | null;
  message: string | null;
  language: "sv" | "en";
  captchaToken: string | null;
}

export type GiftCardPurchaseParse =
  | { ok: true; value: GiftCardPurchaseInput }
  | { ok: false; error: string };

// Same pattern as create-payment.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 255;

export function parseGiftCardPurchase(body: unknown): GiftCardPurchaseParse {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Invalid request" };
  }
  const b = body as Record<string, unknown>;

  if (!isValidGiftCardAmount(b.amount)) {
    return { ok: false, error: "Invalid amount" };
  }

  const email = typeof b.email === "string" ? b.email.trim() : "";
  if (email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
    return { ok: false, error: "Invalid email address" };
  }

  if (b.termsAccepted !== true) {
    return { ok: false, error: "The terms must be accepted" };
  }

  return {
    ok: true,
    value: {
      amount: b.amount,
      email,
      recipientName: cleanGiftText(b.recipientName, GIFT_TEXT_LIMITS.recipientName),
      senderName: cleanGiftText(b.senderName, GIFT_TEXT_LIMITS.senderName),
      message: cleanGiftText(b.message, GIFT_TEXT_LIMITS.message),
      language: b.language === "en" ? "en" : "sv",
      captchaToken: typeof b.captchaToken === "string" ? b.captchaToken : null,
    },
  };
}
