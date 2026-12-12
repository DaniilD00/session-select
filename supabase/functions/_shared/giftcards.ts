// Gift card (presentkort) helpers shared by the edge functions (Deno) and the
// React frontend (via src/lib/giftCard.ts).
//
// Keep this file free of imports and use web-standard APIs only
// (crypto.getRandomValues, Intl), so it runs unchanged in both runtimes.

export const GIFT_CARD_MIN_AMOUNT = 100;
export const GIFT_CARD_MAX_AMOUNT = 2000;
export const GIFT_CARD_PRESETS = [100, 250, 500, 1000, 2000] as const;

// Smallest amount Stripe will charge in SEK. A card may not leave a remainder
// below this, because the remainder would have to go through Stripe.
export const STRIPE_MIN_CHARGE_SEK = 3;

// 31 symbols: no 0/1/I/L/O, which are easy to misread when typed from a print.
export const GIFT_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const GIFT_CODE_LENGTH = 16;

export const GIFT_TEXT_LIMITS = { recipientName: 40, senderName: 40, message: 200 } as const;

const WELL_FORMED_CODE = new RegExp(`^[${GIFT_CODE_ALPHABET}]{${GIFT_CODE_LENGTH}}$`);

export interface GiftCardRow {
  id: string;
  code: string | null;
  status: "pending" | "active" | "void";
  initial_amount: number;
  balance: number;
  buyer_email: string;
  recipient_name: string | null;
  sender_name: string | null;
  message: string | null;
  language: "sv" | "en";
  stripe_session_id: string;
  stripe_payment_intent_id: string | null;
  activated_at: string | null;
  expires_at: string | null;
  email_claimed_at: string | null;
  email_sent_at: string | null;
  created_at: string;
}

function secureRandomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

// Returns a normalized code (no dashes). Bytes >= 248 are discarded: 248 is the
// largest multiple of 31 that fits in a byte, so `b % 31` is then unbiased.
export function generateGiftCardCode(randomBytes: (n: number) => Uint8Array = secureRandomBytes): string {
  const limit = 248; // 31 * 8
  let code = "";
  while (code.length < GIFT_CODE_LENGTH) {
    for (const b of randomBytes(32)) {
      if (b >= limit) continue;
      code += GIFT_CODE_ALPHABET[b % GIFT_CODE_ALPHABET.length];
      if (code.length === GIFT_CODE_LENGTH) break;
    }
  }
  return code;
}

// What a person might type or paste ("k7qm 3xpd-9fht w2nc") -> the stored form.
// Non-ASCII is dropped before upper-casing so Unicode case mapping (ß -> SS)
// can never turn stray characters into valid ones.
export function normalizeGiftCardCode(input: unknown): string {
  if (typeof input !== "string") return "";
  return input.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

export function formatGiftCardCode(code: string): string {
  return code.match(/.{1,4}/g)?.join("-") ?? "";
}

// Live formatting for the code input: whatever is typed or pasted becomes
// "XXXX-XXXX-XXXX-XXXX", capped at 16 code characters. A dash appears only once
// the next group starts, so backspace never fights a trailing dash.
export function formatGiftCardCodeInput(raw: string): string {
  return formatGiftCardCode(normalizeGiftCardCode(raw).slice(0, GIFT_CODE_LENGTH));
}

// Where the caret belongs after formatGiftCardCodeInput: right after the same
// number of code characters that preceded it in the raw value.
export function giftCardInputCaret(raw: string, caret: number): number {
  const n = Math.min(normalizeGiftCardCode(raw.slice(0, caret)).length, GIFT_CODE_LENGTH);
  return n === 0 ? 0 : n + Math.floor((n - 1) / 4);
}

export function isWellFormedGiftCardCode(code: string): boolean {
  return typeof code === "string" && WELL_FORMED_CODE.test(code);
}

export function isValidGiftCardAmount(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= GIFT_CARD_MIN_AMOUNT && n <= GIFT_CARD_MAX_AMOUNT;
}

// Mirrors the redeem_gift_card SQL function: deduct min(balance, price), but if
// that would leave 0 < remainder < 3 SEK (too little for Stripe to charge),
// deduct less so exactly 3 SEK remains. When that is impossible (price <= 3),
// the server rejects the redemption, so the preview shows no deduction.
export function previewGiftCardDeduction(balance: number, price: number): { deducted: number; remaining: number } {
  let deducted = Math.min(balance, price);
  const remainder = price - deducted;
  if (remainder > 0 && remainder < STRIPE_MIN_CHARGE_SEK) {
    deducted = price - STRIPE_MIN_CHARGE_SEK;
  }
  if (deducted <= 0) return { deducted: 0, remaining: price };
  return { deducted, remaining: price - deducted };
}

// Free-text field from the buyer (the greeting is a textarea): tabs and line
// breaks become a single space so words are not glued together, other control
// characters are dropped, runs of whitespace collapse to one space, then trim
// and cap to maxLen characters (code points, like Postgres char_length).
// Empty -> null.
export function cleanGiftText(input: unknown, maxLen: number): string | null {
  if (typeof input !== "string") return null;
  const cleaned = input
    .replace(/[\t\r\n]+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  const capped = Array.from(cleaned).slice(0, maxLen).join("").trim();
  return capped === "" ? null : capped;
}

const STOCKHOLM = "Europe/Stockholm";

// Stockholm wall-clock fields of an instant.
function stockholmParts(date: Date): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: STOCKHOLM,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return {
    year: p.year,
    month: p.month,
    day: p.day,
    hour: p.hour % 24, // some engines render midnight as 24
    minute: p.minute,
    second: p.second,
  };
}

// Stockholm's offset from UTC at the given instant, in ms (+1h winter, +2h summer).
function stockholmOffsetMs(instantMs: number): number {
  const t = Math.floor(instantMs / 1000) * 1000;
  const s = stockholmParts(new Date(t));
  return Date.UTC(s.year, s.month - 1, s.day, s.hour, s.minute, s.second) - t;
}

// The instant at which the Stockholm wall clock reads 00:00 on the given date.
// DST changes happen at 01:00 UTC, never at local midnight, so the offset found
// at the first guess is either right or off by exactly the DST step; one
// re-check settles it.
function stockholmMidnight(year: number, monthIndex: number, day: number): number {
  const utcMidnight = Date.UTC(year, monthIndex, day);
  const first = utcMidnight - stockholmOffsetMs(utcMidnight);
  const second = utcMidnight - stockholmOffsetMs(first);
  return second;
}

// Expiry instant for a card activated at `activatedAt`: 00:00 Stockholm on the
// day after (Stockholm date of activation + 2 years), so the card is usable
// through the whole printed expiry date (see printedExpiryDate). Feb 29 + 2
// years follows JS Date rollover (-> Mar 1).
export function computeGiftCardExpiry(activatedAt: Date): string {
  const s = stockholmParts(activatedAt);
  const target = new Date(Date.UTC(s.year + 2, s.month - 1, s.day + 1));
  return new Date(
    stockholmMidnight(target.getUTCFullYear(), target.getUTCMonth(), target.getUTCDate()),
  ).toISOString();
}

// The date shown on the card: the Stockholm day the card is last usable, i.e.
// the Stockholm date of (expiresAt - 1 ms). Returns "YYYY-MM-DD".
export function printedExpiryDate(expiresAtIso: string): string {
  const s = stockholmParts(new Date(new Date(expiresAtIso).getTime() - 1));
  const mm = String(s.month).padStart(2, "0");
  const dd = String(s.day).padStart(2, "0");
  return `${s.year}-${mm}-${dd}`;
}

// Admin search box -> safe fragment for a PostgREST .or(...ilike...) filter.
// Anything that carries filter syntax (comma, parentheses, quotes, %, *, \) is
// removed.
export function sanitizeAdminSearch(q: unknown): string {
  if (typeof q !== "string") return "";
  return Array.from(q.replace(/[^\p{L}\p{Nd}@._\- ]/gu, "")).slice(0, 80).join("");
}
