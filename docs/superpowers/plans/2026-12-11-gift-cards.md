# Gift Cards (Presentkort) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Sell 100–2000 SEK Ronneby gift cards via Stripe, email them as a PDF, let guests spend the balance in the booking form, and let staff search and adjust cards on the admin page.

**Architecture:** Two new Postgres tables (`gift_cards`, append-only `gift_card_transactions`) whose balance only changes through locking SQL functions, plus a trigger on `bookings_ronneby` that returns money on abandoned checkouts. Edge functions (Deno) handle purchase, activation, email/PDF, redemption and admin. Pure logic lives in one shared module imported by both edge functions and the React frontend.

**Tech Stack:** React 18 + Vite + i18next + shadcn/ui; Supabase Postgres + edge functions (Deno, `esm.sh`/`npm:` imports); Stripe Checkout (`esm.sh/stripe@14.21.0`, apiVersion `2023-10-16`); Resend (`npm:resend@2.0.0`); `npm:pdf-lib@1.17.1`.

**Spec:** `docs/superpowers/specs/2026-12-11-gift-cards-design.md` — read it before any task. Section refs (§N) below point into it.

## Global Constraints

- Gift cards are Ronneby only. Every new edge function resolves `getLocation("ronneby")`/`getTables("ronneby")`; never rely on `getLocation()` defaults (they fall back to Solna).
- Amounts are whole SEK integers. Min 100, max 2000. Presets `[100, 250, 500, 1000, 2000]`. Stripe gets `amount * 100`.
- Stripe minimum charge: `3` SEK. A booking remainder is either 0 or ≥ 3.
- Code: 16 chars from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, stored normalized (upper-case, no dashes), displayed `XXXX-XXXX-XXXX-XXXX`.
- Validity: until end of the Stockholm calendar day 2 years after activation (§1). Printed as "Giltigt t.o.m. YYYY-MM-DD".
- Moms: 25% inclusive on the gift card purchase (reuse create-payment's find-or-create SE tax rate).
- Text limits: `recipient_name` ≤ 40, `sender_name` ≤ 40, `message` ≤ 200, buyer email ≤ 255.
- All user-supplied text in HTML goes through `escapeHtml` from `_shared/html.ts`.
- New tables: RLS on + `REVOKE ALL ... FROM anon, authenticated`. New SQL functions: `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated; GRANT EXECUTE ... TO service_role`.
- Migrations idempotent (`IF NOT EXISTS`, `DROP ... IF EXISTS`, `CREATE OR REPLACE`), 14-digit names.
- Every new public edge function gets `[functions.<name>] verify_jwt = false` in `supabase/config.toml`.
- Bookings without a gift card must behave exactly as today.
- All new UI strings in both `src/i18n/locales/sv.json` and `en.json` (same keys, sv default).
- Do not deploy anything to the live Supabase project, Stripe or GitHub Pages. Deployment is the owner's step (§Rollout).
- Shared pure module is imported by the frontend via relative path; it must not import anything (no Deno APIs, no URL imports).

## Review Focus

1. **Code typed loosely** (`k7qm 3xpd-9fht w2nc`, lower-case, spaces, dashes) — must be accepted everywhere. Test: Task 2 `normalizeGiftCardCode` cases; Task 5 `check-gift-card` and `redeemGiftCard` use it.
2. **Remainder of 1–2 kr after the card** (e.g. price 302, balance 300) — must leave 3 kr to pay, card keeps 1 kr. Tests: Task 1 SQL `remainder_below_stripe_min`, Task 2 `previewGiftCardDeduction`.
3. **Card used on the printed last day at 23:59 vs next day 00:00** — first accepted, second rejected. Tests: Task 2 `computeGiftCardExpiry` + `printedExpiryDate` (cutoff is Stockholm midnight after the printed day), Task 1 SQL `redeem_expired` (cutoff enforced by `expires_at <= now()`).
4. **Names/greeting with emoji, `<script>`, å/ä/ö** — PDF builds without throwing and keeps å/ä/ö; email HTML escaped. Tests: Task 3 `pdf_handles_emoji_and_swedish`, `email_escapes_html`.
5. **Guest backs out of Stripe and re-applies the same card immediately** — the earlier hold is freed, full balance usable. Test: Task 5 `findOpenHoldsForCard` unit test; manual check in the Task 9 rollout E2E list.

---

## File Structure

**Database**
- Create `supabase/migrations/20261211120000_add_gift_cards.sql` — tables, booking columns, CHECK update, SQL functions, trigger, grants.
- Create `supabase/migrations/20261211120100_schedule_giftcard_jobs.sql` — pg_cron jobs.
- Create `supabase/tests/gift_cards_stub_schema.sql` — minimal stand-in for existing schema (roles, booking tables, `update_updated_at_column`, `security_events`) so the new migration can be tested on plain Postgres.
- Create `supabase/tests/gift_cards_test.sql` — assertions.
- Create `supabase/tests/run-gift-card-sql-tests.sh` — throwaway Postgres in Docker, applies stub + migration + tests, runs the concurrency check.

**Shared edge modules** (`supabase/functions/_shared/`)
- `giftcards.ts` — pure constants and helpers (also imported by frontend). Test: `giftcards.test.ts`.
- `giftcardLogo.ts` — generated base64 PNG of the logo.
- `giftcardPdf.ts` — `buildGiftCardPdf`. Test: `giftcardPdf.test.ts`.
- `giftcardEmail.ts` — email HTML/subject + claim-and-send. Test: `giftcardEmail.test.ts`.
- `giftcardActivation.ts` — activate from Stripe session, void by payment intent.
- `giftcardRedeem.ts` — free earlier holds, redeem via RPC, map RPC errors. Test: `giftcardRedeem.test.ts`.

**Edge functions**
- Create: `create-giftcard-payment/`, `verify-giftcard-payment/`, `send-giftcard-email/`, `check-gift-card/`, `admin-gift-cards/` (each `index.ts`).
- Modify: `stripe-webhook/index.ts`, `create-payment/index.ts`, `verify-payment/index.ts`, `send-booking-confirmation/template.ts`, `admin-update-booking/index.ts`, `get-admin-schedule/index.ts`, `supabase/config.toml`.

**Frontend**
- Create: `src/lib/giftCard.ts` (re-exports shared helpers + `readFunctionError`), `src/pages/GiftCard.tsx`, `src/pages/GiftCardThanks.tsx`, `src/components/giftcard/GiftCardPreview.tsx`, `src/components/booking/GiftCardField.tsx`, `src/components/admin/GiftCardAdmin.tsx`.
- Modify: `src/App.tsx`, `src/components/Navbar.tsx`, `src/components/booking/TurnstileWidget.tsx`, `src/components/booking/BookingForm.tsx`, `src/pages/BookingSuccess.tsx`, `src/pages/AdminSchedule.tsx`, `src/pages/BookingPolicy.tsx`, `src/pages/TermsOfService.tsx`, `scripts/prerender-routes.ts`, `scripts/prerender-content.tsx` (only if the policy pages' static copy lives there), `public/sitemap.xml`, `src/i18n/locales/sv.json`, `src/i18n/locales/en.json`.

---

### Task 0: Branch

- [ ] **Step 1:** `git checkout -b feature/gift-cards` (working tree must be clean except the spec/plan docs).
- [ ] **Step 2:** `git add docs/superpowers && git commit -m "docs: gift card design and plan"`

---

### Task 1: Database migration + SQL tests

**Files:**
- Create: `supabase/migrations/20261211120000_add_gift_cards.sql`
- Create: `supabase/tests/gift_cards_stub_schema.sql`, `supabase/tests/gift_cards_test.sql`, `supabase/tests/run-gift-card-sql-tests.sh`

**Interfaces:**
- Produces tables `public.gift_cards`, `public.gift_card_transactions`, `public.gift_card_errors` (columns exactly as spec §1; `gift_card_errors(id uuid pk, booking_id uuid, context text not null, error text not null, created_at timestamptz default now())`).
- Produces column `gift_card_amount integer not null default 0` on `public.bookings` and `public.bookings_ronneby`; `payment_method` CHECK gains `'giftcard'` (constraint names `bookings_payment_method_check` on both tables).
- Produces SQL functions (all `LANGUAGE plpgsql SECURITY INVOKER SET search_path = public`):
  - `redeem_gift_card(p_code text, p_price integer, p_booking_id uuid) RETURNS integer` — raises `GIFT_CARD_NOT_FOUND`, `GIFT_CARD_INACTIVE`, `GIFT_CARD_EXPIRED`, `GIFT_CARD_EMPTY`, `GIFT_CARD_REMAINDER_TOO_SMALL` (use `RAISE EXCEPTION '<CODE>'`; edge code matches on the message).
  - `refund_gift_card_for_booking(p_booking_id uuid) RETURNS integer` (0 when nothing to refund).
  - `adjust_gift_card(p_card_id uuid, p_amount integer, p_note text, p_booking_id uuid DEFAULT NULL) RETURNS integer` (new balance) — raises `GIFT_CARD_NOT_FOUND`, `GIFT_CARD_INACTIVE` (for `pending`/`void`), `GIFT_CARD_NOTE_REQUIRED`, `GIFT_CARD_NEGATIVE_BALANCE`, `GIFT_CARD_ZERO_AMOUNT`.
  - Trigger function `gift_card_booking_status_change()` + `AFTER UPDATE OF payment_status ON public.bookings_ronneby FOR EACH ROW` trigger `gift_card_booking_status_change_trg`.

- [ ] **Step 1: Write the stub schema** — `gift_cards_stub_schema.sql` creates roles `anon`, `authenticated`, `service_role` (if missing), `update_updated_at_column()`, `security_events(id uuid pk default gen_random_uuid(), scope text, key text, created_at timestamptz default now())`, and `bookings` + `bookings_ronneby` with: `id uuid pk default gen_random_uuid(), email varchar(255) not null, phone varchar(50) not null, booking_date date not null, time_slot varchar(10) not null, adults int not null, children int not null default 0, total_price integer not null, payment_method varchar(20) not null, payment_status varchar(20) not null default 'pending', stripe_session_id varchar(255), created_at timestamptz not null default now(), booking_group_id uuid, is_group_primary boolean not null default true`, and the current CHECKs named `bookings_payment_method_check` (`card, swish, klarna, admin, cash, invoice, other, on-site`) and `bookings_payment_status_check` (`pending, paid, failed, cancelled, other, on-site`) on both tables.

- [ ] **Step 2: Write the failing tests** — `gift_cards_test.sql`, each test a `DO $$ ... $$` block that `RAISE EXCEPTION 'FAIL <name>: ...'` on mismatch and `RAISE NOTICE 'PASS <name>'` otherwise. Helper: insert an active card `code='AAAABBBBCCCCDDDD'`, `initial_amount=500`, `balance=500`, `expires_at=now()+interval '1 day'`, and a pending `bookings_ronneby` row. Tests:
  - `redeem_partial`: price 350 → returns 350, balance 150, one `redeem` row amount −350.
  - `redeem_full_balance`: balance 150, price 400 → returns 150, balance 0.
  - `remainder_below_stripe_min`: balance 300, price 302 → returns 299, balance 1.
  - `redeem_twice_same_booking_rejected`: second redeem for same booking id raises (unique index).
  - `redeem_expired`: `expires_at = now() - interval '1 second'` → raises `GIFT_CARD_EXPIRED`; `expires_at = now() + interval '1 second'` → succeeds.
  - `redeem_inactive`: `status='pending'` and `'void'` → `GIFT_CARD_INACTIVE`; unknown code → `GIFT_CARD_NOT_FOUND`; balance 0 → `GIFT_CARD_EMPTY`.
  - `trigger_pending_to_cancelled_refunds`: redeem 200 on booking B, `UPDATE bookings_ronneby SET payment_status='cancelled' WHERE id=B` → balance restored, one `refund` row +200; a second identical update cycle (`pending`→`cancelled` again after manually resetting to pending) adds no second refund.
  - `trigger_pending_to_failed_refunds`: same with `failed`.
  - `trigger_paid_to_cancelled_noop`: booking paid then cancelled → balance unchanged, no refund row.
  - `trigger_cancelled_to_paid_rededucts`: redeem 200, cancel (refund), set `paid` → balance back to −200 via one `adjust` row −200; if balance < 200, adjust is capped at balance and a `gift_card_errors` row records the shortfall.
  - `trigger_failure_does_not_block_update`: `ALTER TABLE gift_card_transactions ADD CONSTRAINT t_block CHECK (false) NOT VALID;` then cancel a pending redeemed booking → the booking UPDATE succeeds, a `gift_card_errors` row exists, balance unchanged; drop `t_block` afterwards.
  - `adjust_positive_negative`: +100 note "x" → balance +100; −9999 → `GIFT_CARD_NEGATIVE_BALANCE`; note `''` → `GIFT_CARD_NOTE_REQUIRED`; 0 → `GIFT_CARD_ZERO_AMOUNT`; expired active card adjustable.
  - `grants_locked_down`: `has_table_privilege('anon','public.gift_cards','SELECT')` is false; `has_function_privilege('anon','public.redeem_gift_card(text,integer,uuid)','EXECUTE')` is false; same for `authenticated`; true for `service_role`.
  - `payment_method_giftcard_allowed`: insert a booking with `payment_method='giftcard'` succeeds on both tables.

- [ ] **Step 3: Write the runner** — `run-gift-card-sql-tests.sh`: `docker run -d --rm --name rpg-giftcard-pg -e POSTGRES_PASSWORD=pg -p 55432:5432 postgres:15-alpine`; wait for `pg_isready`; `psql -v ON_ERROR_STOP=1` (via `docker exec`) applying stub → `20261211120000_add_gift_cards.sql` (twice, to prove idempotency) → `gift_cards_test.sql`; then the concurrency check: two parallel `docker exec ... psql` sessions each run `BEGIN; SELECT redeem_gift_card('CONCURRENT0000000', 400, gen_random_uuid()); SELECT pg_sleep(2); COMMIT;` against a 500 kr card — assert final balance is 100 and exactly one session succeeded with 400 and the other got 100 (or `GIFT_CARD_EMPTY` if implemented as all-or-nothing — it must not be 400+400). Always `docker stop` in a trap. Print `ALL GIFT CARD SQL TESTS PASSED` at the end.

- [ ] **Step 4: Run to verify it fails** — Docker Desktop must be running (start it if `docker ps` fails). Run: `bash supabase/tests/run-gift-card-sql-tests.sh`. Expected: fails applying the migration (file missing).

- [ ] **Step 5: Write the migration** per spec §1–§2. Notes the tests don't pin:
  - Unique partial indexes: `gift_card_transactions(booking_id) WHERE kind='redeem'` and `... WHERE kind='refund'`. `gift_cards(code)` unique (nulls allowed). Index `gift_cards(buyer_email)`, `gift_cards(status, created_at desc)`.
  - `gift_cards` CHECKs: `status IN ('pending','active','void')`, `initial_amount BETWEEN 100 AND 2000`, `balance >= 0`, `location = 'ronneby'`, `language IN ('sv','en')`, `char_length(code) = 16 OR code IS NULL`.
  - `gift_card_transactions.kind IN ('redeem','refund','adjust')`.
  - Redeem locks with `SELECT ... FOR UPDATE`; Stripe-minimum rule exactly as spec §2 with constant 3.
  - Trigger body: `BEGIN ... EXCEPTION WHEN others THEN INSERT INTO gift_card_errors(...); END;` and always `RETURN NEW`. Only acts when `OLD.payment_status IS DISTINCT FROM NEW.payment_status`.
  - `updated_at` trigger on `gift_cards` using `update_updated_at_column()`.
  - RLS + revokes + grants per Global Constraints, for all three tables and three functions.

- [ ] **Step 6: Run tests to verify they pass** — `bash supabase/tests/run-gift-card-sql-tests.sh`. Expected: every `PASS` notice and `ALL GIFT CARD SQL TESTS PASSED`.

- [ ] **Step 7: Commit** — `git add supabase/migrations/20261211120000_add_gift_cards.sql supabase/tests && git commit -m "feat(db): gift card tables, ledger, locking functions and refund trigger"`

---

### Task 2: Shared pure helpers

**Files:**
- Create: `supabase/functions/_shared/giftcards.ts`, `supabase/functions/_shared/giftcards.test.ts`
- Create: `src/lib/giftCard.ts`

**Interfaces — Produces (`_shared/giftcards.ts`, zero imports):**
```ts
export const GIFT_CARD_MIN_AMOUNT = 100;
export const GIFT_CARD_MAX_AMOUNT = 2000;
export const GIFT_CARD_PRESETS = [100, 250, 500, 1000, 2000] as const;
export const STRIPE_MIN_CHARGE_SEK = 3;
export const GIFT_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const GIFT_CODE_LENGTH = 16;
export const GIFT_TEXT_LIMITS = { recipientName: 40, senderName: 40, message: 200 } as const;
export function generateGiftCardCode(randomBytes?: (n: number) => Uint8Array): string; // normalized, 16 chars
export function normalizeGiftCardCode(input: unknown): string;   // upper-case, keep [A-Z0-9] only
export function formatGiftCardCode(code: string): string;        // "XXXX-XXXX-XXXX-XXXX"
export function isWellFormedGiftCardCode(code: string): boolean; // normalized, 16, all chars in alphabet
export function isValidGiftCardAmount(n: unknown): n is number;  // integer 100..2000
export function previewGiftCardDeduction(balance: number, price: number): { deducted: number; remaining: number };
export function cleanGiftText(input: unknown, maxLen: number): string | null; // trim, strip \p{Cc}, cap, ""→null
export function computeGiftCardExpiry(activatedAt: Date): string; // ISO instant: 00:00 Europe/Stockholm on (Stockholm date of activatedAt + 1 day + 2 years)
export function printedExpiryDate(expiresAtIso: string): string; // Stockholm date of (expiresAt − 1 ms), "YYYY-MM-DD"
export function sanitizeAdminSearch(q: unknown): string;          // keep letters (incl. åäö), digits, @ . _ - space; max 80
export interface GiftCardRow { id: string; code: string | null; status: "pending" | "active" | "void"; initial_amount: number; balance: number; buyer_email: string; recipient_name: string | null; sender_name: string | null; message: string | null; language: "sv" | "en"; stripe_session_id: string; stripe_payment_intent_id: string | null; activated_at: string | null; expires_at: string | null; email_claimed_at: string | null; email_sent_at: string | null; created_at: string; }
```
`src/lib/giftCard.ts` re-exports everything above from `../../supabase/functions/_shared/giftcards.ts` and adds `readFunctionError(error: unknown): Promise<{ error?: string; code?: string; reason?: string }>` (reads `error.context.json()` from a supabase-js `FunctionsHttpError`, returns `{}` on anything else).

- [ ] **Step 1: Write the failing tests** (`giftcards.test.ts`, `import { assertEquals, assert, assertMatch } from "jsr:@std/assert@1";`):
```ts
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
```
- [ ] **Step 2: Run to verify it fails** — `deno test --node-modules-dir=none supabase/functions/_shared/giftcards.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `giftcards.ts`. Generation: draw bytes, accept only `b < 248` (= 31 × 8), char = `ALPHABET[b % 31]`, default source `crypto.getRandomValues`. `printedExpiryDate` uses `Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Stockholm" })`. Then create `src/lib/giftCard.ts`.
- [ ] **Step 4: Run to verify it passes** — same command. Expected: all PASS. Also `npx tsc -p tsconfig.app.json --noEmit` shows no new errors from `src/lib/giftCard.ts` (compare against `git stash` baseline if the project already has errors).
- [ ] **Step 5: Commit** — `git commit -m "feat: shared gift card helpers"`

---

### Task 3: Gift card PDF and email

**Files:**
- Create: `supabase/functions/_shared/giftcardLogo.ts` (generated), `giftcardPdf.ts`, `giftcardPdf.test.ts`, `giftcardEmail.ts`, `giftcardEmail.test.ts`

**Interfaces:**
- Consumes: Task 2 `GiftCardRow`, `formatGiftCardCode`, `printedExpiryDate`.
- Produces:
```ts
// giftcardLogo.ts
export const GIFT_CARD_LOGO_PNG_BASE64: string;
// giftcardPdf.ts
export interface GiftCardPrintData { code: string; amount: number; expiresAt: string; recipientName: string | null; senderName: string | null; message: string | null; language: "sv" | "en"; venueName: string; venueAddress: string; siteUrl: string; }
export function buildGiftCardPdf(data: GiftCardPrintData): Promise<Uint8Array>;
// giftcardEmail.ts
export function buildGiftCardEmail(data: GiftCardPrintData & { bookUrl: string }): { subject: string; html: string };
export function giftCardPrintDataFromRow(row: GiftCardRow, siteUrl: string): GiftCardPrintData; // uses getLocation("ronneby") name/address
export type SendOutcome = "sent" | "skipped" | "failed";
export function claimAndSendGiftCardEmail(supabase: any, cardId: string, opts?: { force?: boolean }): Promise<SendOutcome>;
```

- [ ] **Step 1: Generate the logo module** — one-off: `deno eval` (or node) reading `public/Kopia av Logotyp_transparent.png` and writing `export const GIFT_CARD_LOGO_PNG_BASE64 = "<base64>";` with a header comment naming the source file and how to regenerate.
- [ ] **Step 2: Write the failing tests**
  - `giftcardPdf.test.ts`:
    - `pdf_basic`: bytes start with `%PDF-`, length > 2000.
    - `pdf_handles_emoji_and_swedish`: recipient `"Åsa 🎉"`, sender `"Mormor"`, message `"Grattis på 10-årsdagen! 🎂"` → resolves (no throw). Load result with `PDFDocument.load` and assert `getPageCount() === 1`.
    - `pdf_without_optional_text`: all three null → resolves.
  - `giftcardEmail.test.ts`:
    - `email_escapes_html`: recipient `"<script>x</script>"` → `html` contains `&lt;script&gt;` and not `<script>`.
    - `email_contains_code_amount_expiry`: html contains `"K7QM-3XPD-9FHT-W2NC"`, `"500 kr"`, the `printedExpiryDate`, and `bookUrl`.
    - `email_subject_sv_en`: sv subject `"Ditt presentkort från ReadyPixelGo – 500 kr"`, en subject `"Your ReadyPixelGo gift card – 500 SEK"`.
- [ ] **Step 3: Run to verify they fail** — `deno test --node-modules-dir=none --allow-env supabase/functions/_shared/giftcardPdf.test.ts supabase/functions/_shared/giftcardEmail.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement `buildGiftCardPdf`** with `npm:pdf-lib@1.17.1`: one A5 landscape page (`[595.28, 419.53]`), background `#050816`, header band gradient approximated by two rects `#0ea5e9`/`#8b5cf6`, embedded logo, "PRESENTKORT"/"GIFT CARD", amount, Till/Från/greeting when present (greeting wrapped to ≤ 3 lines), code in `Courier-Bold` large with dashes, "Giltigt t.o.m. <date>"/"Valid until <date>", how-to-use line ("Boka på readypixelgo.se/ronneby och ange koden under 'Har du ett presentkort?'" / English equivalent), venue name + address + site URL. Before drawing user text, drop every char `StandardFonts.Helvetica` cannot encode (try `font.encodeText` per char inside try/catch, or filter to WinAnsi range) so emoji are removed and å/ä/ö kept.
- [ ] **Step 5: Implement `giftcardEmail.ts`** — HTML in the confirmation/waitlist style (spec §5), code box modelled on `send-waitlist-email/template.ts` "Din Rabattkod". `claimAndSendGiftCardEmail`:
  - `force`: first `UPDATE gift_cards SET email_sent_at = null, email_claimed_at = null WHERE id = $1 AND status = 'active'`.
  - Claim with the exact conditional update from spec §5 (`.update({ email_claimed_at: nowIso }).eq("id", id).eq("status","active").is("email_sent_at", null).or(\`email_claimed_at.is.null,email_claimed_at.lt.${fiveMinAgoIso}\`).select().maybeSingle()`); no row → `"skipped"`.
  - Send via Resend with `attachments: [{ filename: "ReadyPixelGo-presentkort.pdf", content: base64(pdf), contentType: "application/pdf" }]`, from-address fallback identical to `send-booking-confirmation/index.ts:252-256`, `to: row.buyer_email`. Site URL from `PUBLIC_SITE_URL` (default `https://readypixelgo.se`), bookUrl `${siteUrl}/ronneby/?action=book`.
  - On success set `email_sent_at = now()` → `"sent"`; on Resend error leave `email_sent_at` null, clear `email_claimed_at` → `"failed"`.
- [ ] **Step 6: Run to verify they pass** — same command. Expected: PASS.
- [ ] **Step 7: Commit** — `git commit -m "feat: gift card PDF and email"`

---

### Task 4: Purchase backend (checkout, activation, webhook, thank-you, sweep, cron)

**Files:**
- Create: `supabase/functions/_shared/giftcardActivation.ts`, `supabase/functions/create-giftcard-payment/index.ts`, `supabase/functions/verify-giftcard-payment/index.ts`, `supabase/functions/send-giftcard-email/index.ts`, `supabase/migrations/20261211120100_schedule_giftcard_jobs.sql`
- Create test: `supabase/functions/create-giftcard-payment/validate.ts` + `validate.test.ts`
- Modify: `supabase/functions/stripe-webhook/index.ts`, `supabase/config.toml`

**Interfaces:**
- Consumes: Task 2 helpers, Task 3 `claimAndSendGiftCardEmail`.
- Produces:
```ts
// giftcardActivation.ts
export function activateGiftCardFromSession(supabase: any, session: { id: string; payment_status: string; payment_intent: string | { id: string } | null }): Promise<GiftCardRow | null>; // null if not paid or not pending
export function voidGiftCardByPaymentIntent(supabase: any, paymentIntentId: string, reason: string): Promise<boolean>;
// create-giftcard-payment/validate.ts
export interface GiftCardPurchaseInput { amount: number; email: string; recipientName: string | null; senderName: string | null; message: string | null; language: "sv" | "en"; captchaToken: string | null; }
export function parseGiftCardPurchase(body: unknown): { ok: true; value: GiftCardPurchaseInput } | { ok: false; error: string };
```
- HTTP contracts:
  - `create-giftcard-payment` POST `{ amount, email, recipientName?, senderName?, message?, language, captchaToken, termsAccepted }` → 200 `{ url }` | 400 `{ error }` | 429 `{ error }`.
  - `verify-giftcard-payment` POST `{ sessionId }` → 200 `{ status: "active", amount, code, expiresAt, buyerEmail }` | 200 `{ status: "pending" }` | 400/404 `{ error }`.
  - `send-giftcard-email` POST `{}` → 200 `{ processed, sent, failed }` (batch only; ignores body).

- [ ] **Step 1: Write the failing test** `validate.test.ts`:
```ts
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
```
- [ ] **Step 2: Run to verify it fails** — `deno test --node-modules-dir=none supabase/functions/create-giftcard-payment/validate.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `parseGiftCardPurchase`**, then `create-giftcard-payment/index.ts` following spec §4 steps 1–7 (CORS helper copied from `create-payment`; Turnstile action `"giftcard"`; `allowRateLimited(supabase, "giftcard-purchase", ip, 10, 60)`; session line name `Presentkort ReadyPixelGo – ${amount} kr`; `invoice_creation` with footer `"Moms 25% ingår i priset."`; metadata `{ kind: "giftcard", gift_card_id, location: "ronneby" }`; success/cancel URLs from spec §4 using `ALLOWED_ORIGINS` the same way create-payment does).
- [ ] **Step 4: Run test to verify it passes.** Expected: PASS.
- [ ] **Step 5: Implement `giftcardActivation.ts`** — `activateGiftCardFromSession` returns null unless `payment_status === "paid"`; generates a code with `generateGiftCardCode`; `expires_at = computeGiftCardExpiry(new Date())`, `activated_at = now ISO`; conditional update spec §4; on Postgres unique violation (`error.code === "23505"`) retry with a new code up to 5 times. `voidGiftCardByPaymentIntent` sets `status='void'` where `stripe_payment_intent_id = $1 AND status <> 'void'` and logs.
- [ ] **Step 6: Webhook** — in `stripe-webhook/index.ts`, before the existing `checkout.session.completed` block:
  - `checkout.session.completed` or `checkout.session.async_payment_succeeded` with `metadata.kind === "giftcard"`: `activateGiftCardFromSession` (activation may return null if already active — then load the card by session id), then `claimAndSendGiftCardEmail`; if outcome is `"failed"` return HTTP 500 so Stripe retries; else 200. Do not fall through into the booking branch.
  - `charge.dispute.created` (`event.data.object.payment_intent`) and `charge.refunded` (`event.data.object.payment_intent`): `voidGiftCardByPaymentIntent`; return 200 even if no card matched (booking charges also refund).
  - Existing booking handling unchanged.
- [ ] **Step 7: `verify-giftcard-payment`** — validate `^cs_[A-Za-z0-9_]+$`, retrieve session, require `metadata.kind === "giftcard"`, try activation, then if card active: `claimAndSendGiftCardEmail` (normal claim rules handle the retry; do not await failure into an error), return the active payload; otherwise `{ status: "pending" }`.
- [ ] **Step 8: `send-giftcard-email`** — batch: select ids of `status='active' AND email_sent_at IS NULL AND activated_at < now() - interval '2 minutes'` (limit 20), call `claimAndSendGiftCardEmail` for each, return counts.
- [ ] **Step 9: Cron migration** `20261211120100_schedule_giftcard_jobs.sql` — same pattern and URL/key as `20260614_schedule_review_emails.sql`: job `release-stale-bookings-ronneby` every 10 min posting `{"location":"ronneby"}` to `release-stale-bookings`; job `send-giftcard-emails` every 10 min posting `{}` to `send-giftcard-email`. Each unschedule-then-schedule.
- [ ] **Step 10: `config.toml`** — add `verify_jwt = false` blocks for `create-giftcard-payment`, `verify-giftcard-payment`, `send-giftcard-email`, `check-gift-card`, `admin-gift-cards`.
- [ ] **Step 11: Type-check** — `deno check --node-modules-dir=none supabase/functions/create-giftcard-payment/index.ts supabase/functions/verify-giftcard-payment/index.ts supabase/functions/send-giftcard-email/index.ts supabase/functions/_shared/giftcardActivation.ts`. Expected: no errors (add `// @ts-nocheck` only if the failure is in a remote dependency's types, matching existing functions). For `stripe-webhook/index.ts` run the same and confirm no *new* errors vs `git stash` baseline.
- [ ] **Step 12: Commit** — `git commit -m "feat: gift card purchase, activation, webhook and email sweep"`

---

### Task 5: Redemption backend (check, create-payment, verify-payment, admin release)

**Files:**
- Create: `supabase/functions/_shared/giftcardRedeem.ts`, `giftcardRedeem.test.ts`, `supabase/functions/check-gift-card/index.ts`
- Modify: `supabase/functions/create-payment/index.ts`, `supabase/functions/verify-payment/index.ts`, `supabase/functions/admin-update-booking/index.ts`, `supabase/functions/get-admin-schedule/index.ts`

**Interfaces:**
- Consumes: Task 1 RPCs and error codes; Task 2 helpers.
- Produces:
```ts
// giftcardRedeem.ts
export type GiftCardFailReason = "not_found" | "inactive" | "expired" | "empty" | "remainder_too_small" | "unknown";
export function mapGiftCardRpcError(message: string | undefined): GiftCardFailReason; // GIFT_CARD_EXPIRED → "expired", etc.
export function findOpenHoldsForCard(supabase: any, cardId: string): Promise<{ bookingId: string; stripeSessionId: string | null }[]>; // redeem rows without refund whose booking is still 'pending'
export function releaseOpenHoldsForCard(supabase: any, stripe: any, cardId: string): Promise<number>; // expire session → cancel rows (by stripe_session_id, or by id when null); skips holds whose expire throws or whose session is already paid
export function redeemGiftCard(supabase: any, code: string, price: number, bookingId: string): Promise<{ ok: true; deducted: number } | { ok: false; reason: GiftCardFailReason }>;
```
- HTTP contracts:
  - `check-gift-card` POST `{ code }` → `{ valid: true, balance, expiresAt }` | `{ valid: false, reason: "not_found" | "expired" | "empty" | "rate_limited" }`. Rate limit `allowRateLimited(supabase, "giftcard-check", ip, 10, 15)`. A `void` or `pending` card answers `not_found`.
  - `create-payment` `bookingData.giftCardCode?: string`. Responses: unchanged for no card; `{ confirmed: true, bookingId }` when fully covered; `{ url, bookingId, sessionId }` otherwise; card failure → HTTP 400 `{ error: "gift_card_invalid", reason: GiftCardFailReason }`.
  - `verify-payment` POST `{ bookingId, location }` (UUID) as an alternative to `sessionId`.

- [ ] **Step 1: Write the failing test** `giftcardRedeem.test.ts`:
  - `mapGiftCardRpcError`: each of the five codes maps; `"boom"` → `"unknown"`; `undefined` → `"unknown"`.
  - `findOpenHoldsForCard` with a hand-written fake supabase object (chained `.from().select().eq()...` returning canned rows): redeem rows for bookings A (pending), B (paid), C (pending, has refund) → returns only A with its session id.
- [ ] **Step 2: Run to verify it fails** — `deno test --node-modules-dir=none supabase/functions/_shared/giftcardRedeem.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `giftcardRedeem.ts`.** `redeemGiftCard` calls `supabase.rpc("redeem_gift_card", { p_code: normalizeGiftCardCode(code), p_price: price, p_booking_id: bookingId })`.
- [ ] **Step 4: Run to verify it passes.** Expected: PASS.
- [ ] **Step 5: `check-gift-card/index.ts`** per contract. Reject non-well-formed codes as `not_found` without a DB query (still counts toward the rate limit).
- [ ] **Step 6: `create-payment`** — implement spec §6 "create-payment changes" steps 1–7 exactly, only when `loc.id === "ronneby"` and `normalizeGiftCardCode(bookingData.giftCardCode)` is non-empty (non-Ronneby with a code → 400 `gift_card_invalid`/`inactive`). Keep the existing no-card path byte-for-byte in behaviour (Stripe session first, then insert). For the card path: rows inserted with `stripe_session_id: null`; Stripe line item uses `remaining`; description appends ` (presentkort −${deducted} kr)`; metadata adds `gift_card_amount`. Fully covered: update rows `{ payment_status: "paid", payment_method: "giftcard" }`, call `send-booking-confirmation` exactly like `stripe-webhook/index.ts:108-125`.
- [ ] **Step 7: `verify-payment`** — add `"gift_card_amount"` to `PUBLIC_BOOKING_FIELDS`. New branch at the top: if body has `bookingId` matching a UUID regex and no `sessionId`, load that row from `bookings_ronneby`; return `{ success: true, paymentStatus: "paid", booking }` only if `payment_method === "giftcard"` and `payment_status === "paid"`, else 404 `{ error: "Could not verify payment" }`. No Stripe call, no email.
- [ ] **Step 8: `admin-update-booking` release** — add `import Stripe from "https://esm.sh/stripe@14.21.0";`. Before the release update: select `payment_status, stripe_session_id` for the row(s); if `pending` and `stripe_session_id` set: `stripe.checkout.sessions.retrieve`; if `payment_status === "paid"` → respond `{ error: "Den här bokningen har precis betalats. Ladda om schemat." }`; else if `status === "open"` → `sessions.expire`. Then release as today.
- [ ] **Step 9: `get-admin-schedule`** — add `gift_card_amount` to the select list.
- [ ] **Step 10: Type-check changed/new functions** with `deno check --node-modules-dir=none ...` — no new errors vs baseline.
- [ ] **Step 11: Commit** — `git commit -m "feat: redeem gift cards in booking checkout"`

---

### Task 6: Confirmation email lines + booking form + success page

**Files:**
- Modify: `supabase/functions/send-booking-confirmation/template.ts`
- Create: `src/components/booking/GiftCardField.tsx`
- Modify: `src/components/booking/BookingForm.tsx`, `src/pages/BookingSuccess.tsx`, `src/pages/AdminSchedule.tsx` (display only), `src/i18n/locales/sv.json`, `src/i18n/locales/en.json`
- Create test: `supabase/functions/send-booking-confirmation/template.test.ts`

**Interfaces:**
- Consumes: `create-payment`/`verify-payment`/`check-gift-card` contracts (Task 5); `src/lib/giftCard.ts` (Task 2).
- Produces:
```ts
// GiftCardField.tsx
export interface AppliedGiftCard { code: string; balance: number; expiresAt: string; }
export const GiftCardField: (props: { price: number; applied: AppliedGiftCard | null; onApply: (card: AppliedGiftCard) => void; onRemove: () => void }) => JSX.Element;
```
- i18n keys (sv / en): `booking.giftCard.toggle` "Har du ett presentkort?" / "Have a gift card?"; `booking.giftCard.placeholder` "XXXX-XXXX-XXXX-XXXX"; `booking.giftCard.apply` "Använd" / "Apply"; `booking.giftCard.remove` "Ta bort" / "Remove"; `booking.giftCard.summary` "Saldo {{balance}} kr · {{deducted}} kr dras av · {{left}} kr kvar på kortet" / "Balance {{balance}} SEK · {{deducted}} SEK applied · {{left}} SEK left on card"; `booking.giftCard.line` "Presentkort" / "Gift card"; `booking.giftCard.toPay` "Att betala" / "To pay"; `booking.giftCard.confirm` "Bekräfta bokning" / "Confirm booking"; `booking.giftCard.errors.{not_found,expired,empty,rate_limited,remainder_too_small,inactive,unknown}`; `success.paidWithGiftCard` "Betalt med presentkort" / "Paid with gift card"; `success.giftCardAmount` "Presentkort" / "Gift card".

- [ ] **Step 1: Write the failing template test** — `template.test.ts`: `buildBookingConfirmationHtml({ ...minimalBooking, total_price: 450, gift_card_amount: 300, payment_method: "card" }, "https://x", {}, venue)` contains `"Presentkort"`, `"−300"` and `"150"`; with `gift_card_amount: 450, payment_method: "giftcard"` contains `"Betalt med presentkort"`; with `gift_card_amount: 0` contains neither.
- [ ] **Step 2: Run to verify it fails** — `deno test --node-modules-dir=none supabase/functions/send-booking-confirmation/template.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** — add `gift_card_amount?: number | null` to the template's booking type; under the price render "Presentkort −X SEK" and "Betalt med kort Y SEK" (Y = total − X) when `0 < X < total`, or "Betalt med presentkort" when `X >= total`. Leave `customTotalPrice` admin override behaviour untouched.
- [ ] **Step 4: Run to verify it passes.** Expected: PASS.
- [ ] **Step 5: `GiftCardField`** — collapsed clickable text (🎁 + `booking.giftCard.toggle`, a `<button type="button">` styled as a link); expanded: input + Apply → `supabase.functions.invoke("check-gift-card", { body: { code } })`; on valid call `onApply`; on invalid show `booking.giftCard.errors.<reason>` inline; when applied show summary from `previewGiftCardDeduction(balance, price)` and a remove link. Only rendered when `config.id === "ronneby"`.
- [ ] **Step 6: `BookingForm`** — place `GiftCardField` directly after the promo collapsible (after current line ~521). Compute `const { deducted, remaining } = appliedGiftCard ? previewGiftCardDeduction(appliedGiftCard.balance, discountedTotal) : { deducted: 0, remaining: discountedTotal };`. Summary: after the promo line add `booking.giftCard.line −{deducted} SEK` and `booking.giftCard.toPay {remaining} SEK`; VAT row uses `remaining`. Submit button: `remaining === 0` → `booking.giftCard.confirm`, else existing label with `remaining`. Payload adds `giftCardCode: appliedGiftCard?.code ?? null`. Response handling: `data.confirmed` → `navigate(\`${lp("/booking-success")}?booking_id=${data.bookingId}\`)`; error → `readFunctionError(error)`; if `code === "gift_card_invalid"` show the reason toast, clear the applied card, reset CAPTCHA as today. Update the hardcoded terms dialog section 2 to add: "Betalning kan även ske helt eller delvis med presentkort från Ready Pixel Go."
- [ ] **Step 7: `BookingSuccess`** — read `booking_id` when `session_id` is absent; call `verify-payment` with `{ bookingId, location: config.id }`; show a "Presentkort −X SEK" row when `gift_card_amount > 0`; show `success.paidWithGiftCard` instead of raw `payment_method` when it is `"giftcard"`.
- [ ] **Step 8: `AdminSchedule` display** — map `gift_card_amount` into `bookingDetails.giftCardAmount`; where the price shows (`~1508`, `~1702`, `~1382`) append ` · Presentkort −X SEK` when > 0.
- [ ] **Step 9: Build + lint** — `npm run build` and `npm run lint`. Expected: build succeeds; lint shows no new errors in touched files.
- [ ] **Step 10: Commit** — `git commit -m "feat: gift card field in booking form and confirmations"`

---

### Task 7: Purchase page, thank-you page, navigation, SEO, policy text

**Files:**
- Create: `src/pages/GiftCard.tsx`, `src/pages/GiftCardThanks.tsx`, `src/components/giftcard/GiftCardPreview.tsx`
- Modify: `src/App.tsx`, `src/components/Navbar.tsx`, `src/components/booking/TurnstileWidget.tsx`, `scripts/prerender-routes.ts`, `public/sitemap.xml`, `src/pages/BookingPolicy.tsx`, `src/pages/TermsOfService.tsx` (+ `scripts/prerender-content.tsx` if those pages' static copy is duplicated there), i18n files

**Interfaces:**
- Consumes: `create-giftcard-payment`, `verify-giftcard-payment` contracts (Task 4); `src/lib/giftCard.ts`.
- Produces routes `/ronneby/presentkort/` and `/ronneby/presentkort/tack/`; `TurnstileWidget` `action` type `"booking" | "waitlist" | "giftcard"`; i18n `landing.nav.giftCard` "Presentkort" / "Gift card" and a `giftCard.*` section for page copy.

- [ ] **Step 1: Routes** — add `{ path: "/presentkort", element: s(<GiftCard />) }` and `{ path: "/presentkort/tack", element: s(<GiftCardThanks />) }` to `publicRoutes` (lazy imports like the other pages); add both to `SOLNA_REDIRECTS` → `/ronneby/presentkort/` and `/ronneby/presentkort/tack/`. On the Solna root they must redirect, never render.
- [ ] **Step 2: `GiftCard.tsx`** per spec §4 "Page": `theme-venue min-h-screen bg-background font-sans text-foreground pt-24`, Navbar spacing like other sub-pages, `Footer` from `components/landing`. Form state: preset/custom amount, email, Till/Från/Hälsning with live counters, terms checkbox, Turnstile (`action="giftcard"`). Submit → invoke `create-giftcard-payment` with `language: i18n.language === "en" ? "en" : "sv"` → `window.location.href = data.url`; on error `readFunctionError` → toast. Info block (spec §4). `GiftCardPreview` renders the card mock (amount, Till/Från/greeting, placeholder `XXXX-XXXX-XXXX-XXXX`, expiry = today + 2 years formatted) and works in light and dark theme.
- [ ] **Step 3: `GiftCardThanks.tsx`** — read `session_id`; call `verify-giftcard-payment`; while `status === "pending"` poll every 2 s up to 10 times, then show "Betalningen behandlas – du får ett mejl när den är klar". When active: amount, code (`formatGiftCardCode`) with a copy button, expiry (`printedExpiryDate`), "Skickat till {{email}}", button to `${lp("/")}?action=book`.
- [ ] **Step 4: Navbar** — when `config.id === "ronneby"`: desktop link `<Link to={lp("/presentkort")}>` with `landing.nav.giftCard`, in the right-hand cluster before `ThemeToggle`, classes matching the language button, `hidden md:inline-flex`, visible on every page; mobile menu entry before the "Villkor" collapsible.
- [ ] **Step 5: Turnstile** — extend the `action` union.
- [ ] **Step 6: Prerender + sitemap** — `SUB_PAGES` entries `{ segment: "presentkort", title: (c) => \`Presentkort – Ready Pixel Go ${c.city}\`, description: (c) => \`Ge bort en upplevelse på Ready Pixel Go i ${c.city}. Välj belopp från 100 till 2000 kr – giltigt i 2 år.\` }` and `{ segment: "presentkort/tack", title: ..., description: () => "Tack för ditt köp.", noindex: true }`. Verify the nested segment writes `dist/ronneby/presentkort/tack/index.html` (adjust the writer to `mkdir -p` if needed). Add `https://readypixelgo.se/ronneby/presentkort/` to `public/sitemap.xml` (priority 0.7).
- [ ] **Step 7: Policy text** — gift card section in `BookingPolicy.tsx` and `TermsOfService.tsx` with the wording from spec §9.
- [ ] **Step 8: Build + lint + preview check** — `npm run build` (prerender must pass its head-tag check) and `npm run lint`; then `npm run preview` and load `/ronneby/presentkort/`, `/ronneby/presentkort/tack/?session_id=cs_test_x` (shows error state, no crash), `/presentkort/` (redirects), in both themes and at 375 px width.
- [ ] **Step 9: Commit** — `git commit -m "feat: gift card purchase page and navigation"`

---

### Task 8: Admin gift card panel

**Files:**
- Create: `supabase/functions/admin-gift-cards/index.ts`, `supabase/functions/admin-gift-cards/query.ts`, `supabase/functions/admin-gift-cards/query.test.ts`, `src/components/admin/GiftCardAdmin.tsx`
- Modify: `src/pages/AdminSchedule.tsx` (mount only)

**Interfaces:**
- Consumes: Task 1 `adjust_gift_card`; Task 2 `sanitizeAdminSearch`, `normalizeGiftCardCode`; Task 3 `claimAndSendGiftCardEmail(…, { force: true })`.
- Produces:
```ts
// query.ts
export type GiftCardFilter = "active" | "expired" | "empty" | "all";
export function buildSearchOr(query: string): string | null; // PostgREST .or() string; null when query empty
export const PAGE_SIZE = 25;
```
- HTTP contract `admin-gift-cards` POST `{ adminAccessCode, action, ... }` (auth `requireAdminCode`; errors returned as `{ error }` like `admin-update-booking`):
  - `list` `{ query?, filter: GiftCardFilter, page: number }` → `{ cards: GiftCardRow[], total }` (never `pending`; `void` only for `all`; `active` = status active and not expired and balance > 0; `expired` = active and `expires_at <= now()`; `empty` = active and balance 0).
  - `get` `{ id }` → `{ card, transactions: { id, kind, amount, created_at, note, booking: { booking_date, time_slot } | null }[] }`.
  - `adjust` `{ id, amount, note, bookingId? }` → `{ balance }`; maps RPC errors to Swedish messages; inserts `security_events` row `{ scope: "giftcard-adjust", key: ip }`.
  - `resend` `{ id }` → `{ outcome: SendOutcome }`.

- [ ] **Step 1: Write the failing test** `query.test.ts`:
```ts
Deno.test("empty → null", () => assertEquals(buildSearchOr("  "), null));
Deno.test("email/name search", () =>
  assertEquals(buildSearchOr("anna@x.se"), "buyer_email.ilike.*anna@x.se*,recipient_name.ilike.*anna@x.se*,sender_name.ilike.*anna@x.se*"));
Deno.test("code-like search adds code match on normalized value", () =>
  assertEquals(buildSearchOr("w2nc"), "buyer_email.ilike.*w2nc*,recipient_name.ilike.*w2nc*,sender_name.ilike.*w2nc*,code.ilike.*W2NC*"));
Deno.test("full dashed code", () =>
  assert(buildSearchOr("K7QM-3XPD-9FHT-W2NC")!.endsWith("code.ilike.*K7QM3XPD9FHTW2NC*")));
Deno.test("injection chars stripped", () => assertEquals(buildSearchOr("a,b(c)").includes(","+"b("), false));
```
(Code match is added when the normalized query is 4–16 chars of `[A-Z0-9]`.)
- [ ] **Step 2: Run to verify it fails** — `deno test --node-modules-dir=none supabase/functions/admin-gift-cards/query.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `query.ts` and `index.ts`** per contract.
- [ ] **Step 4: Run to verify it passes.** Expected: PASS. `deno check` index — no errors.
- [ ] **Step 5: `GiftCardAdmin.tsx`** per spec §8: `Card` titled "Presentkort" (same structure as "Latest Reviews" in `AdminSchedule.tsx:1555`), search input (debounced 300 ms), filter `Select` (Aktiva/Utgångna/Tomma/Alla), table rows, pagination, detail `Dialog` with ledger and "Ändra saldo" (amount input, "Dra av"/"Lägg till" toggle, required note textarea, "Nytt saldo: X kr" preview, confirm) and "Skicka mejlet igen". Props: `{ adminCode: string }`. Ledger kind labels: Köp (synthesized first row from `activated_at` + `initial_amount`), Inlöst, Återförd, Manuell ändring.
- [ ] **Step 6: Mount** in `AdminSchedule.tsx` next to the reviews card, only when `locationId === "ronneby"`.
- [ ] **Step 7: Build + lint** — `npm run build`, `npm run lint`. Expected: pass, no new lint errors.
- [ ] **Step 8: Commit** — `git commit -m "feat: admin gift card panel"`

---

### Task 9: Final verification

- [ ] **Step 1:** `deno test --node-modules-dir=none --allow-env supabase/functions/` — all PASS.
- [ ] **Step 2:** `bash supabase/tests/run-gift-card-sql-tests.sh` — `ALL GIFT CARD SQL TESTS PASSED`.
- [ ] **Step 3:** `npm run build && npm run lint` — pass.
- [ ] **Step 4:** Write `docs/superpowers/specs/2026-12-11-gift-cards-rollout.md`: the owner's deploy checklist from spec §Rollout, with exact commands (`supabase db` SQL to paste for both migrations, `supabase functions deploy <name>` for each new/changed function, Stripe dashboard webhook events to add, the Stripe test-mode E2E list from spec §Testing including the manual "back out of Stripe and re-apply the card" check).
- [ ] **Step 5: Commit** — `git commit -m "docs: gift card rollout checklist"`
