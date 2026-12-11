# Gift cards (presentkort) — design

Date: 2026-12-11
Status: draft, owner questions answered, awaiting owner approval

## Intent

Customers keep asking to buy ReadyPixelGo gift cards and there is no way to sell them. This adds:

1. A page where anyone can buy a gift card worth 100–2000 SEK, paid through Stripe.
2. A secure code, stored in the database with a balance, emailed to the buyer as a PDF gift card.
3. A way to spend the card when booking a session: the card balance is deducted from the booking price, and the same amount is deducted from the card. A card can be spent across several bookings until it is empty.

Gift cards are valid for **2 years from purchase** and only at **Ronneby** (Solna is closed).

## Goals

- Sell gift cards online without staff involvement.
- Redeem them in the existing booking flow with no manual steps.
- Money on a card is never lost or double-spent: abandoned checkouts and cancelled bookings put the amount back on the card.
- If a card covers the full booking price, the booking is confirmed without Stripe.

## Non-goals (this version)

- Automatic return of card money when a **paid** booking is cancelled (staff do it by hand, §8).
- Refunding a gift card purchase through Stripe from the admin page (done in the Stripe dashboard, as booking refunds are today; the webhook then voids the card).
- Redeeming a card *inside* the admin booking form. Staff lower the balance on the gift card admin panel instead (§8).
- Using more than one gift card on one booking.
- Buying several cards in one checkout (quantity is always 1).
- Emailing the card directly to the recipient. It goes to the buyer, who passes it on.
- Gift cards for Solna.
- Physical / printed cards sold on site.

## Anti-goals (would make this a failure even if it "works")

- A code that can be guessed or brute-forced.
- Two simultaneous bookings spending the same balance.
- Card money stuck as "deducted" after a guest abandons the Stripe checkout.
- A buyer who paid but never receives the code, with no way to recover it.
- Changing behaviour for bookings that use no gift card.

## Constraints from the current system

- Frontend: React + Vite, i18n in `src/i18n/locales/{sv,en}.json` (sv default). Hosted on GitHub Pages; every public page needs an entry in `scripts/prerender-routes.ts` `SUB_PAGES` or it returns 404.
- Backend: Supabase edge functions (Deno, `esm.sh` / `npm:` imports, no import map). All DB writes use the service-role key; anon has no write access to booking tables. New public functions need a `verify_jwt = false` entry in `supabase/config.toml`.
- Migrations have been applied by hand in the SQL editor (a fresh replay fails on an old migration). New migrations must be idempotent, in the 14-digit `YYYYMMDD120000_snake.sql` style.
- `create-payment` recalculates price server-side: tier price × slots, then (multi-slot 10% + promo %) summed, rounded to whole SEK. `total_price` is whole SEK; Stripe gets `× 100`.
- Stripe's minimum charge in SEK is 3.00 kr.
- `bookings_ronneby` CHECK constraints are still named `bookings_payment_method_check` / `bookings_payment_status_check` (cloned from Solna). Changing them follows the DROP + re-ADD pattern on both tables (`20260813120000_add_duration_and_group_bookings.sql`).
- `release-stale-bookings` is only called from the browser for the date being viewed, so pending rows on unviewed dates may never be released today.
- Turnstile tokens are single-use. The booking form's token is consumed by `create-payment`, so the gift card preview check cannot use it.
- `_shared/security.ts` already has `allowRateLimited`, `getClientIp`, `verifyTurnstile`, `constantTimeEqual`.
- Resend attachments already work (the ICS in `send-booking-confirmation`).

## Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| **Own `gift_cards` table + ledger, balance changed only through a locking Postgres function; Stripe Checkout (hosted) for the purchase; PDF built in the edge function with `pdf-lib`** | New tables and SQL functions, but fits the existing Supabase + Stripe Checkout + Resend stack and gives exact control over partial balances | **Chosen** |
| Stripe promotion codes / customer balance as the card | No partial balance spendable across bookings; couples the card to a Stripe customer | Rejected |
| Embedded Stripe Payment Element for the purchase | New integration style when hosted Checkout already works | Rejected |
| PDF generated in the browser | Server never has the file to attach to the email | Rejected |

**Fully covered bookings (total 0 kr)** — owner chose: **skip Stripe**. The server deducts the card and confirms the booking in the same request. Alternatives rejected: a 0 kr Stripe Checkout via a one-off coupon (pointless payment page, one coupon per booking, webhook changes) and forcing a minimum card payment (bad experience for gift card holders).

## Decisions (owner)

- Amount 100–2000 SEK, Stripe payment.
- Valid 2 years from purchase.
- Ronneby only.
- PDF gift card containing the code, emailed to the buyer.
- New "Presentkort" item in the navbar opens the purchase page.
- In the booking form, a clickable text "Har du ett presentkort?" reveals a separate gift card field, under the existing promo code ("kampanjkod") section. Promo and gift card can be combined.
- When the card covers the whole price, Stripe is skipped.
- Buyer can add an optional recipient name, sender name and greeting, printed on the PDF.
- **Cancelling a paid booking:** the guest contacts ReadyPixelGo; staff decide per the booking policy and add the amount back to the card by hand. Nothing is returned automatically.
- **Admin gift card panel** on the Ronneby admin page: list active cards, search by name, code or email, and change a card's balance by hand (§8). Used both for refunds and for phone / on-site / large-group bookings paid with a card.
- **Moms:** 25%, same as the other products, charged when the card is sold.

## Decisions (made by Claude during design — owner may override)

- Promo percent is applied first, then the gift card is deducted from what is left.
- Code format, storage and rate limits as below.
- A card is valid if the booking is **made** before the card expires; the session date may be later.
- An abandoned checkout (stale release, Stripe expiry, admin release of a pending hold, or the same card being used again) returns the deducted amount to the card automatically. Cancelling a **paid** booking is an owner decision (§2).
- VAT handling follows from the owner's "25% at sale": the purchase checkout carries the 25% inclusive tax rate; a booking's Stripe invoice covers only the remaining card payment, and a fully covered booking gets no Stripe invoice.
- Amount presets: 100 / 250 / 500 / 1000 / 2000 plus a custom whole-SEK amount 100–2000.
- Email and PDF are in the language the buyer used on the page (sv or en).

## Design

### 1. Data model (one new migration, e.g. `20261211120000_add_gift_cards.sql`)

**`public.gift_cards`**

| column | notes |
|---|---|
| `id uuid pk default gen_random_uuid()` | |
| `code varchar(16) unique null` | normalized: 16 chars, upper-case, no dashes. Null until paid. |
| `status varchar(10) not null default 'pending'` | `pending` (checkout started), `active` (paid), `void` (manually voided) |
| `initial_amount integer not null` | whole SEK, CHECK 100–2000 |
| `balance integer not null default 0` | CHECK `balance >= 0` only. No upper bound: manual `adjust` rows plus a later refund could legitimately exceed `initial_amount`, and a CHECK failure inside the refund trigger would abort unrelated bulk releases. |
| `location varchar(20) not null default 'ronneby'` | CHECK `= 'ronneby'` for now |
| `buyer_email varchar(255) not null` | |
| `recipient_name varchar(40)`, `sender_name varchar(40)`, `message varchar(200)` | optional, printed on PDF |
| `language varchar(2) not null default 'sv'` | `sv` / `en` |
| `stripe_session_id varchar(255) unique not null` | id is generated with `crypto.randomUUID()` first, put in the Stripe metadata, then the row is inserted with the session id |
| `stripe_payment_intent_id varchar(255)` | set on activation; used to void the card on dispute/refund |
| `activated_at timestamptz`, `expires_at timestamptz` | set on activation. `expires_at` is the **end of the printed day** in Stockholm: `((((activated_at AT TIME ZONE 'Europe/Stockholm')::date + 1) + interval '2 years') AT TIME ZONE 'Europe/Stockholm')`. The PDF prints the day before that instant as "Giltigt t.o.m." |
| `email_claimed_at timestamptz`, `email_sent_at timestamptz` | send claim + completion, see §5 |
| `created_at`, `updated_at` | `updated_at` via existing `update_updated_at_column()` trigger |

**`public.gift_card_transactions`** (append-only ledger)

| column | notes |
|---|---|
| `id uuid pk` | |
| `gift_card_id uuid not null references gift_cards(id)` | |
| `kind varchar(10) not null` | `redeem`, `refund`, `adjust` |
| `amount integer not null` | negative for redeem, positive for refund |
| `booking_id uuid null` | primary row of the booking in `bookings_ronneby` |
| `created_at timestamptz default now()` | |
| `note text` | free text for manual adjustments |

Unique partial indexes: one `redeem` per `booking_id`, one `refund` per `booking_id`. These make redeem and refund idempotent.

**Booking tables** (`bookings` and `bookings_ronneby`, kept aligned as today):
- Add `gift_card_amount integer not null default 0`. `total_price` keeps meaning "what the session costs after promo"; the Stripe charge is `total_price - gift_card_amount`.
- Add `'giftcard'` to the `payment_method` CHECK (DROP + re-ADD, existing constraint names).

**Security:** both new tables get RLS enabled and `REVOKE ALL ... FROM anon, authenticated` with no policies (same as `security_events`). Codes are stored in plain text because they must be re-sent and looked up by staff; only the service role can read them.

### 2. Balance changes: Postgres functions

The first RPCs in the repo. `SECURITY INVOKER`, `SET search_path = public`, `REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated`, `GRANT EXECUTE ... TO service_role`.

- **`redeem_gift_card(p_code text, p_price integer, p_booking_id uuid) returns integer`**
  - `SELECT ... FOR UPDATE` the card by normalized code.
  - Reject (raise a distinct error per reason) if not found, not `active`, `expires_at <= now()`, or balance 0.
  - `deducted = least(balance, p_price)`. If `0 < p_price - deducted < 3` (below Stripe minimum), use `deducted = p_price - 3` instead; if that is ≤ 0, reject with "remainder below minimum" (only possible for a 1–3 kr booking, which cannot happen with current prices).
  - Decrease balance, insert `redeem` ledger row, return `deducted`.
- **`refund_gift_card_for_booking(p_booking_id uuid) returns integer`**
  - Find the `redeem` row for that booking; if none, or a `refund` already exists, return 0.
  - Lock the card, add the amount back to `balance`, insert `refund` row, return the amount. The refund is allowed even if the card has expired (the money returns; it just can't be spent).
- **Trigger on `bookings_ronneby`**, `AFTER UPDATE OF payment_status`:
  - **`pending` → `cancelled`/`failed`** (abandoned checkout: stale release, `verify-payment` expiry, admin release of a pending hold): `refund_gift_card_for_booking(NEW.id)`. Non-primary rows have no redeem row, so it is a no-op for them.
  - **`paid` → `cancelled`**: nothing happens to the card. Staff restore money by hand on the admin panel (§8) when they approve a refund.
  - **`cancelled`/`failed` → `paid`** (the webhook or `verify-payment` marks a cancelled row paid because the guest finished paying anyway): if a `refund` row exists for the booking, deduct the refunded amount again as an `adjust` row, capped at the current balance; any shortfall is written to the log table for staff. The booking stays paid.
  - The trigger body is wrapped in `EXCEPTION WHEN others`: it writes the failure to a small `gift_card_errors` log table (same RLS lockdown) and **never re-raises**, so a gift card problem can never block the bulk `UPDATE` in `release-stale-bookings` for ordinary bookings.
- The only cancel paths today are `release-stale-bookings`, `verify-payment` (expired → `failed`) and `admin-update-booking` action `release`. The admin `update` action cannot change `payment_status`.
- **Cancelling a paid booking (owner decision):** manual. The guest contacts ReadyPixelGo, staff apply the booking policy (149 kr fee, no refund for no-shows) and add the agreed amount back on the gift card panel (§8). `AdminSchedule` shows `gift_card_amount` on a booking ("Presentkort −X kr"), so staff never refund the gift card part through Stripe as well.
- **`adjust_gift_card(p_card_id uuid, p_amount integer, p_note text, p_booking_id uuid default null) returns integer`** — used only by the admin panel. Locks the card, applies `p_amount` (positive adds, negative deducts), rejects a result below 0, requires a non-empty note, writes an `adjust` ledger row, returns the new balance. Works on active and expired cards (staff may honour an expired card by hand); rejects `pending` and `void`.

### 3. Code generation

- 16 characters from `23456789ABCDEFGHJKMNPQRSTUVWXYZ` (31 symbols, no 0/O/1/I/L) → ~79 bits. Generated with `crypto.getRandomValues` and rejection sampling (no modulo bias).
- Displayed and printed as `XXXX-XXXX-XXXX-XXXX`.
- Input normalization (frontend and server): upper-case, remove everything that is not A–Z / 0–9. Shared helper in `supabase/functions/_shared/giftcards.ts`.
- On the extremely unlikely unique-violation, generate again.

### 4. Purchase flow

**Page** `/ronneby/presentkort/` (`src/pages/GiftCard.tsx`).
- Add to `publicRoutes`; add `/presentkort` → `/ronneby/presentkort/` to `SOLNA_REDIRECTS`; add a `SUB_PAGES` entry in `scripts/prerender-routes.ts`; add to `public/sitemap.xml`.
- Layout: modern themed look (`theme-venue`, as `Index.tsx`), works in light and dark theme.
- Form:
  - Amount: preset buttons 100 / 250 / 500 / 1000 / 2000 + "Annat belopp" whole-SEK input (100–2000).
  - Buyer email (required).
  - Till (≤40), Från (≤40), Hälsning (≤200), all optional, with character counters.
  - Live preview of the card (amount, names, greeting, placeholder code).
  - Terms checkbox linking to Användarvillkor.
  - Turnstile widget with new action `"giftcard"` (extend the `action` union in `TurnstileWidget.tsx`).
  - "Gå till betalning – X kr".
- Short info block: valid 2 years, Ronneby only, can be split over several bookings, not exchangeable for cash.

**Navbar.** New "Presentkort" item, shown only when the active location is Ronneby, both in the desktop cluster (visible on every page, not only home) and in the mobile menu. Labels in `landing.nav.giftCard` (sv/en).

**Edge function `create-giftcard-payment`** (`verify_jwt = false`)
1. Validate: amount integer 100–2000, email regex, name/message lengths, language `sv|en`. Strip control characters.
2. `verifyTurnstile(token, ip, "giftcard")`.
3. `allowRateLimited(... "giftcard-purchase", ip, 10, 60)`.
4. Generate `gift_card_id = crypto.randomUUID()`.
5. Stripe Checkout, `mode: payment`, SEK, one line "Presentkort ReadyPixelGo – X kr", 25% inclusive SE tax rate (reuse create-payment's find-or-create), `invoice_creation` on, `expires_at` 30 min, `customer_email`, metadata `{ kind: "giftcard", gift_card_id, location: "ronneby" }`.
   - `success_url`: `/ronneby/presentkort/tack/?session_id={CHECKOUT_SESSION_ID}`; `cancel_url`: `/ronneby/presentkort/`.
6. Insert the `gift_cards` row (`id = gift_card_id`, `status='pending'`, `stripe_session_id`, buyer data). If the insert fails, `stripe.checkout.sessions.expire` the session and return an error, so no payable session exists without a row.
7. Return `{ url }`.

**Activation (`_shared/giftcards.ts` → `activateGiftCard(sessionId)`)**, called from two places:
- `stripe-webhook`: with `metadata.kind === "giftcard"`, branch before the booking lookup. Activate on `checkout.session.completed` when `payment_status === "paid"`, and on `checkout.session.async_payment_succeeded` (in case a delayed payment method is ever enabled in the Stripe dashboard). The booking branch is unchanged.
- New `verify-giftcard-payment` (`verify_jwt = false`), called by the thank-you page with `session_id` (must match `^cs_`). Retrieves the session from Stripe; if paid, activates.

Activation is a single conditional update: `UPDATE gift_cards SET status='active', code=<new>, balance=initial_amount, activated_at=now(), expires_at=<end of day, see §1>, stripe_payment_intent_id=$2 WHERE stripe_session_id=$1 AND status='pending' RETURNING *`. Running it twice is harmless.

**Sending is separate from activation** so a failed send is always retried and never duplicated:
- Claim: `UPDATE gift_cards SET email_claimed_at=now() WHERE id=$1 AND status='active' AND email_sent_at IS NULL AND (email_claimed_at IS NULL OR email_claimed_at < now() - interval '5 minutes') RETURNING *`. Only a caller that gets a row back sends; on success it sets `email_sent_at`.
- Every caller (webhook, `verify-giftcard-payment`) tries activate-then-claim-then-send.
- The webhook returns 500 if the send fails, so Stripe retries the event.
- The pg_cron job from §7 also calls a sweep that claims and sends any active card with `email_sent_at IS NULL`.

**Disputes and refunds of the purchase.** The webhook handles `charge.dispute.created` and `charge.refunded`: find the card by `stripe_payment_intent_id` and set `status='void'` (redeem already rejects non-active cards). Log it. Bookings already paid with that card are not touched. Manual refunds of a purchase follow the same path automatically. Requires adding those two event types to the Stripe webhook endpoint.

**Thank-you page** `/ronneby/presentkort/tack/` (route + prerender entry, `noindex`). Shows amount, expiry date, the code (so a lost email is not fatal), the email address it was sent to, and a "Boka nu" button to `/ronneby/?action=book`. `verify-giftcard-payment` returns only `{ status, amount, code, expiresAt, buyerEmail }` and only for a paid session.

### 5. Gift card email + PDF

- New function module `send-giftcard-email` logic in `_shared/giftcards.ts` (or its own function called with the service-role bearer like `send-booking-confirmation`; builder's choice).
- Resend, same sender fallback as booking confirmation, subject e.g. "Ditt presentkort från ReadyPixelGo – 500 kr".
- HTML follows the existing confirmation/waitlist email style (dark `#050816`, header gradient `#0ea5e9 → #8b5cf6`, accent `#22d3ee`, code box like the waitlist "Din Rabattkod"). All user text through `escapeHtml`.
- Body: amount, code, expiry, how to use ("Boka på readypixelgo.se/ronneby och ange koden under 'Har du ett presentkort?'"), Ronneby address.
- Attachment `ReadyPixelGo-presentkort.pdf`, built with `npm:pdf-lib` (pin an exact version).
  - One page, A5 landscape, brand colors and logo (`public/Kopia av Logotyp_transparent.png`, bundled with the function as a base64 constant or fetched from the site — builder's choice).
  - Content: "PRESENTKORT", amount, Till / Från / Hälsning when given, code in large monospace with dashes, "Giltigt t.o.m. YYYY-MM-DD" (Europe/Stockholm), how to use, venue name and address, website.
  - Standard PDF fonts cover å/ä/ö (WinAnsi). Strip characters the font can't encode (e.g. emoji) from names/greeting before drawing, rather than failing.

### 6. Redemption in the booking form

**UI (`BookingForm.tsx`)**, directly under the existing promo collapsible:

```
Har du en kampanjkod?        (existing)
🎁 Har du ett presentkort?   ← clickable text, reveals:
   [ XXXX-XXXX-XXXX-XXXX ] [Använd]
   ✓ Saldo 500 kr · 350 kr dras av · 150 kr kvar på kortet
```

- "Använd" calls new `check-gift-card` with `{ code }`. Shows balance, amount that will be deducted, remaining balance; or an error (not found / expired / empty). A "Ta bort" link clears it.
- Price summary: after the promo line add "Presentkort −X kr", then "Att betala Y kr". The moms row is computed on "Att betala".
- Submit button: "Betala Y SEK" when Y > 0, "Bekräfta bokning" when Y = 0.
- The deduction shown is a preview; the server recalculates.
- Update the hardcoded terms dialog section 2 (payment only via Stripe) to mention gift cards.
- Surface server error messages from `create-payment` (currently ignored) at least for gift card errors, so the guest sees "Presentkortet kunde inte användas" instead of a generic failure.

**Edge function `check-gift-card`** (`verify_jwt = false`)
- `allowRateLimited` per IP: 10 checks per 15 minutes. No Turnstile (token is single-use and needed for the booking).
- Returns `{ valid: true, balance, expiresAt }` or `{ valid: false, reason: "not_found" | "expired" | "empty" }`. Read-only.

**`create-payment` changes**
- Accept `giftCardCode` in `bookingData`. Ignored (and rejected if present) unless location is Ronneby.
- New order of operations when a gift card is present:
  1. Existing validation, Turnstile, availability and price calculation (promo applied first).
  2. **Free the card from this guest's earlier abandoned attempt.** Look up pending bookings that have a `redeem` row for this card. For each, call `stripe.checkout.sessions.expire` on its session; only if the expire succeeds (session was still open), set its rows `cancelled` (the trigger refunds the card). If the session was already paid, leave it alone. This fixes "I went back to change the time and the card now looks empty".
  3. Insert booking rows as today (`pending`, `stripe_session_id` null).
  4. `redeem_gift_card(code, calculatedPrice, primaryId)`. On failure: set the rows to `cancelled` and return 400 with a gift-card-specific error.
  5. Update primary row `gift_card_amount = deducted`.
  6. If `remaining = calculatedPrice - deducted` is 0: set all rows `payment_status='paid'`, `payment_method='giftcard'`, call `send-booking-confirmation` as the webhook does, return `{ confirmed: true, bookingId }`.
  7. Otherwise create the Stripe session for `remaining` (metadata adds `gift_card_amount`), then set `stripe_session_id` on the rows. Return the URL **only if that update matched every inserted row**. If Stripe creation fails or the update does not match, expire the session (if created), set rows `cancelled` (the trigger refunds the card) and return an error. Otherwise a guest could pay for a booking the webhook cannot find.
- Bookings without a gift card keep today's order and behaviour unchanged.
- **Admin release of a pending hold** (`admin-update-booking` action `release`): if the row is `pending` and has a `stripe_session_id`, call `stripe.checkout.sessions.expire` first; if the session is already paid, refuse the release with a clear message. This prevents "card refunded, then guest pays anyway". It applies to all bookings, which only removes a pre-existing race.
- If a cancelled row is still marked paid (webhook delayed past the stale release), the trigger re-deducts the card (§2).

**Confirmation for 0 kr bookings**
- Frontend: on `{ confirmed: true }`, navigate to `/ronneby/booking-success/?booking_id=<uuid>`.
- `verify-payment` gets a second branch: given `booking_id` (UUID), return the same public fields only if that booking's `payment_method = 'giftcard'` and status `paid`. No Stripe call. (UUID v4 is as unguessable as a Stripe session id.)
- `BookingSuccess.tsx` accepts either parameter, shows the gift card amount and "Betalt med presentkort" instead of the raw payment method.
- Add `gift_card_amount` to `PUBLIC_BOOKING_FIELDS`.

**Confirmation email**: when `gift_card_amount > 0`, show "Presentkort −X kr" and "Betalt med kort Y kr" (or "Betalt med presentkort"). Applies to both 0 kr and partial bookings.

### 7. Releasing abandoned checkouts reliably

Add a pg_cron job (same pattern as `20260614_schedule_review_emails.sql`) that every 10 minutes calls `release-stale-bookings` with `{ location: "ronneby" }` and no date, and calls the unsent gift card email sweep (§5). Without it, card money on an abandoned checkout for a date nobody views would stay deducted. Optionally also handle `checkout.session.expired` in `stripe-webhook` to cancel immediately; not required.

### 8. Admin gift card panel

A new "Presentkort" card on the Ronneby admin page (`/admin102`, `AdminSchedule.tsx`), in the same style as the existing "Latest Reviews" card. Put it in its own component (e.g. `src/components/admin/GiftCardAdmin.tsx`); `AdminSchedule.tsx` is already 2300 lines. Shown only for `locationId === "ronneby"`.

**List and search**
- Default view: active cards, newest first, paginated (e.g. 25 per page).
- One search box matching any of: code (full code with or without dashes, or its last 4 characters), buyer email, "Till" name, "Från" name. Case-insensitive, partial match on names and email.
- Filter: Aktiva (default) / Utgångna / Tomma / Alla. `void` cards only under Alla.
- Each row: code (`XXXX-XXXX-XXXX-XXXX`), balance / initial amount, buyer email, Till / Från, bought date, expiry date, status badge.

**Card detail (dialog)**
- All fields above plus the greeting.
- Ledger history: date, kind (Köp / Inlöst / Återförd / Manuell ändring), amount, linked booking (date + time when known), note.
- **Change balance:** amount field + "Dra av" / "Lägg till" buttons + required note (e.g. "Telefonbokning 2027-01-12 14:00, 8 pers" or "Återbetalning bokning 12/1, minus 149 kr avgift"). Shows "Nytt saldo: X kr" before confirming. Calls `adjust_gift_card`.
- **Resend email:** re-sends the gift card email + PDF to the buyer email (clears `email_sent_at` and uses the claim flow from §5). Useful when a guest lost the email.

**Edge function `admin-gift-cards`** (`verify_jwt = false`, auth via `requireAdminCode` like `admin-update-booking`; errors returned as today's admin functions do)
- `action: "list"` — `{ query?, filter, page }` → cards + total count. Search runs server-side; never return `pending` cards.
- `action: "get"` — `{ id }` → card + ledger rows (joined with booking date/time from `bookings_ronneby`).
- `action: "adjust"` — `{ id, amount, note, bookingId? }` → calls `adjust_gift_card`, returns the new balance.
- `action: "resend"` — `{ id }`.
- Every adjust is logged with the admin's IP via the existing `security_events` pattern, in addition to the ledger row.

### 9. Text and policy updates

- `Användarvillkor` / `Bokningspolicy`: a short gift card section (valid 2 years from purchase, Ronneby only, can be used over several bookings and for phone / on-site bookings, not exchangeable for cash; to cancel a booking paid with a gift card, contact us — the normal refund rules apply and the approved amount is returned to the gift card).
- All new UI strings in `sv.json` and `en.json`.

## Testing expectations

- The repo has no test runner. Pure logic in `_shared/giftcards.ts` (code generation, normalization, deduction + Stripe-minimum rule, expiry date) should get Deno tests (`deno test`).
- SQL functions and trigger: verify against a Supabase branch or local instance — concurrent redeem of the same card from two sessions, refund idempotency, expiry rejection at end of printed day, trigger on each real cancel path (stale release, `verify-payment` expiry, admin release), cancelled → paid re-deduct, and that a failing refund does not abort a bulk release. These checks live in `supabase/sql-tests/` (run `bash supabase/sql-tests/run-gift-card-sql-tests.sh`, throwaway Postgres in Docker). They are deliberately kept out of Supabase's own test folder, because `supabase test db` runs every `.sql` file there, and with `--linked` that would run these destructive scripts against the live database. Each file also refuses to run unless `giftcard.tests=on` is set.
- End-to-end in Stripe test mode: buy card → email + PDF arrive → partial booking → back out of Stripe and rebook (card freed immediately) → abandoned checkout refunds via cron → full-coverage booking skips Stripe → admin release of a pending hold expires the session → refund of a purchase voids the card → simulated Resend failure is retried.

## Rollout

1. Apply the migration in the SQL editor.
2. Deploy new functions (`create-giftcard-payment`, `verify-giftcard-payment`, `check-gift-card`, `admin-gift-cards`) and changed ones (`create-payment`, `stripe-webhook`, `verify-payment`, `send-booking-confirmation`, `admin-update-booking`, `release-stale-bookings` if touched), with `config.toml` entries.
3. No new secrets needed (existing Stripe, Resend, Turnstile keys). Turnstile: add the `giftcard` action if the Cloudflare widget restricts actions. In the Stripe dashboard, add `checkout.session.async_payment_succeeded`, `charge.dispute.created` and `charge.refunded` to the webhook endpoint's events.
4. Deploy frontend.
5. Smoke-test the admin panel on `/admin102` (search, adjust, resend) against a test-mode card.

## Left to the builder

- File layout inside functions, exact component structure, copy wording beyond what is quoted here.
- Whether the gift card row is inserted before or after the Stripe session is created (as long as no paid session can exist without a row).
- Whether the email is sent from a shared module or a separate function.
- PDF visual details within the brand guidance above.
- Whether to regenerate or hand-edit the stale `src/integrations/supabase/types.ts`.
