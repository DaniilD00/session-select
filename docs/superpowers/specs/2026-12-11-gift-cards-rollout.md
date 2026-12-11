# Gift cards (presentkort) - rollout checklist

Date: 2026-12-11
For: the site owner. No coding knowledge needed, but you do need to be able to open a terminal in the project folder and log in to the Supabase and Stripe dashboards.

Design spec: `docs/superpowers/specs/2026-12-11-gift-cards-design.md`

## Before you start

- Work from the project folder: `C:\Users\Daniil\Documents\Readypixelgo webbsida\session-select`.
- Make sure the Supabase command line tool is logged in and pointed at the right project. You only do this once:
  ```
  supabase login
  supabase link --project-ref klpkxpzvwwdpnalegpre
  ```
- The code lives on the branch `feature/gift-cards`. The website itself only goes live when this branch is merged into `main` (step 6). Steps 1 to 5 can be done first and do not change anything visible to guests, because nothing links to the new page until the frontend is live.
- Do the steps in this order. The order matters (the reasons are given in each step).

## The steps

### 1. Run the database migration (first, always)

The new functions and the changed ones all expect the new tables and the new column `gift_card_amount`. If you deploy the functions first, booking pages that read that column will break.

1. Open the Supabase dashboard, then SQL Editor, then New query.
2. Open the file `supabase/migrations/20261211120000_add_gift_cards.sql` in a text editor. Select all, copy.
3. Paste it into the SQL editor and press Run.
4. It must finish with "Success". It is safe to run twice (it checks whether things already exist).

This creates the gift card tables, the safe "spend / give back" database functions, the automatic refund-on-abandoned-checkout logic, and adds the `giftcard` payment method to the booking tables.

### 2. Deploy the edge functions

Run these from the project folder, one line at a time. The 5 new functions:

```
supabase functions deploy create-giftcard-payment
supabase functions deploy verify-giftcard-payment
supabase functions deploy send-giftcard-email
supabase functions deploy check-gift-card
supabase functions deploy admin-gift-cards
```

The 7 functions that already existed and were changed:

```
supabase functions deploy create-payment
supabase functions deploy stripe-webhook
supabase functions deploy verify-payment
supabase functions deploy send-booking-confirmation
supabase functions deploy admin-update-booking
supabase functions deploy get-admin-schedule
supabase functions deploy get-upcoming-bookings
```

Notes:

- `release-stale-bookings` was NOT changed. You do not need to redeploy it.
- Run the commands from the project folder so the tool reads `supabase/config.toml`. That file marks the 5 new functions as public (`verify_jwt = false`), which they must be, because guests call them from the website. After deploying, you can check this in the dashboard under Edge Functions: each of the 5 new functions should show "Verify JWT" as off.
- If a deploy command complains about Docker, add `--use-api` to the end of that command.
- Each command prints "Deployed Function ..." when it works. If one fails, fix it before continuing.

### 3. Turn on the background jobs (only after step 2 is done)

Do this only after `send-giftcard-email` is deployed (step 2). The job calls that function every 10 minutes.

1. Supabase dashboard, SQL Editor, New query.
2. Open `supabase/migrations/20261211120100_schedule_giftcard_jobs.sql`, copy everything, paste, Run.
3. Check that it worked. Run this in the SQL editor:
   ```
   select jobname, schedule, active from cron.job where jobname in ('release-stale-bookings-ronneby', 'send-giftcard-emails');
   ```
   You must see 2 rows, both with schedule `*/10 * * * *` and active `true`.

What the two jobs do, every 10 minutes:

- Release unpaid bookings that were abandoned in Stripe, on every date (not just the date someone is viewing). This is what gives gift card money back when a guest walks away from checkout.
- Re-send any gift card email that failed the first time.

It is safe to run this file again later. It replaces the two jobs instead of adding duplicates.

### 4. Stripe dashboard: add 3 webhook events

1. Stripe dashboard, Developers, Webhooks.
2. Click your existing endpoint (the one that points to `https://klpkxpzvwwdpnalegpre.supabase.co/functions/v1/stripe-webhook`).
3. Click "Add events" (or "Update details") and add these three:
   - `checkout.session.async_payment_succeeded`
   - `charge.dispute.created`
   - `charge.refunded`
4. `checkout.session.completed` is already there. Leave it.
5. Save.

Without `charge.refunded` and `charge.dispute.created`, a gift card whose purchase was refunded in Stripe would still be spendable.

Important: Stripe test mode and live mode have separate webhook lists. If you also test in test mode (see the checklist below), repeat this in test mode on the test endpoint.

### 5. Cloudflare Turnstile

The gift card purchase form uses the same Turnstile widget as the booking form, with the action name `giftcard`.

- Open the Cloudflare dashboard, Turnstile, your widget.
- If the widget has no action restrictions (the normal case), do nothing.
- If it restricts actions, add `giftcard` to the allowed list.

### 6. Deploy the website

Same as usual. The website is built and published to GitHub Pages by `.github/workflows/deploy.yml` when `main` is updated.

1. Merge `feature/gift-cards` into `main` (pull request on GitHub, or your usual way).
2. Wait for the "Deploy to GitHub Pages" action to finish (green tick under the Actions tab on GitHub).
3. Open `https://readypixelgo.se/ronneby/` and check that "Presentkort" shows in the menu.

Only now do guests see gift cards.

## Settings (secrets) the new functions use

No new secrets are needed. Everything below already exists in Supabase (Project Settings, Edge Functions, Secrets). Check them only if something does not work.

| Setting | Used for |
|---|---|
| `STRIPE_SECRET_KEY` | Create and check Stripe payments; expire abandoned checkouts |
| `STRIPE_WEBHOOK_SECRET` | `stripe-webhook` only: proves a message really came from Stripe |
| `SUPABASE_URL` | Every function (set automatically by Supabase) |
| `SUPABASE_SERVICE_ROLE_KEY` | Every function (set automatically by Supabase) |
| `RESEND_API_KEY` | Sending the gift card email and booking confirmations |
| `RESEND_FROM` | The "from" address of the emails (falls back to the default sender if missing) |
| `PUBLIC_SITE_URL` | Links inside the emails (falls back to `https://readypixelgo.se`) |
| `ALLOWED_ORIGIN` | Which website address may call the functions |
| `TURNSTILE_SECRET_KEY` | Checking the Turnstile robot test on the purchase form |
| `ADMIN_ACCESS_CODE` | The admin code used on `/admin102` (also protects the gift card panel) |

## Test checklist (Stripe test mode)

Do this after steps 1 to 5 and with the new frontend available. Use a test card: number `4242 4242 4242 4242`, any future date, any 3 digits.

How to get into test mode: this test needs Stripe TEST keys in Supabase, and that affects the live site while you test. Pick a quiet time and swap back afterwards.

1. In the Stripe dashboard switch to "Test mode" and copy the test secret key (`sk_test_...`).
2. In test mode, add a webhook endpoint with the same URL as the live one and the same 4 events (`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `charge.dispute.created`, `charge.refunded`). Copy its signing secret (`whsec_...`).
3. Set both in Supabase:
   ```
   supabase secrets set STRIPE_SECRET_KEY=sk_test_xxx STRIPE_WEBHOOK_SECRET=whsec_xxx
   ```
4. When you are done, put the live values back with the same command and your live `sk_live_...` and live `whsec_...`. Do not forget this.

If you would rather not touch the keys, you can instead do the whole list on the live site with the smallest card (100 kr) and refund the charges afterwards in Stripe. Then step "refund the card purchase" must be the last thing you do, because it voids the card.

The checklist. Tick each one:

1. [ ] **Buy a card.** Go to `/ronneby/presentkort/`, pick 100 kr, enter your own email, accept the terms, pay with the test card. You land on the thank-you page, which shows the amount, the expiry date and the code. Within a minute an email arrives with the PDF attached. The code in the email and PDF matches the thank-you page. Exactly one email arrives (not two).
2. [ ] **Look at the PDF.** It shows the amount, the code in dashes, "Giltigt t.o.m." two years ahead, and the name and greeting you typed. (The logo shows as a black badge, which is a known cosmetic issue, see Staff notes.)
3. [ ] **Partial booking with the card.** Make a booking that costs more than the card. Open "Har du ett presentkort?", enter the code, press "Använd". It shows the balance and "X kr dras av". Continue to Stripe: the amount charged is the price minus the card amount. Pay with the test card. The booking confirmation email shows "Presentkort -X kr" and the card payment. In the admin panel the card balance has dropped by X.
4. [ ] **Back out of Stripe and re-apply the card (the important one).** Start another booking with the card, get to the Stripe page, then press the browser Back button or the back arrow in Stripe without paying. Straight away, start a booking again for the SAME time slot and enter the same card. The full balance must be usable (not "empty" and not a smaller amount), and the same time slot must be bookable again. No waiting.
5. [ ] **Abandoned checkout is refunded by the background job.** Start a booking with the card, reach the Stripe page, then close the tab and do nothing. Within about 45 minutes (30 minutes for Stripe to expire the page, then up to 10 minutes for the background job) the card balance goes back up and the time slot is free again. Check in the admin panel (card dialog, history shows "Inlöst" then "Återförd").
6. [ ] **Booking fully covered by the card.** Use a card whose balance is at least the booking price. There is no Stripe page: the site goes straight to the booking-success page, which shows "Betalt med presentkort". The confirmation email arrives. No payment appears in Stripe.
7. [ ] **Admin release of a pending hold.** Start a booking with the card but stop at the Stripe page (do not pay). In `/admin102`, find the pending booking and release it. Then reload the open Stripe page: it must no longer accept payment (Stripe shows that the session has expired). The card balance is back to what it was.
8. [ ] **Refund the purchase.** In the Stripe dashboard (test mode), open the payment for the gift card you bought in step 1 and refund it. Within a few seconds the card shows as "void" in the admin panel (filter "Alla") and entering its code in a booking says it cannot be used.
9. [ ] **Admin panel.** Open `/admin102` and scroll to the "Presentkort" card:
   - [ ] Search by the full code, by the last 4 characters, by the buyer's email, and by the "Till" and "Från" names. Each finds the card.
   - [ ] Open the card. Change the balance: type an amount, write a note, press "Dra av" or "Lägg till". The dialog shows "Nytt saldo" before you confirm, and the history gets a "Manuell ändring" row with your note. Without a note it must refuse.
   - [ ] "Skicka mejlet igen" sends the email and PDF again to the buyer.
   - [ ] The red "Fel" box. It appears at the top of the Presentkort card only when there are logged problems, and stays hidden when all is well. See Staff notes.
10. [ ] **"Already claimed" is not an error.** The thank-you page and the Stripe webhook both try to send the email after a purchase. Only one of them sends, the other must quietly do nothing. After step 1, open Supabase dashboard, Edge Functions, then the logs of `stripe-webhook` and `verify-giftcard-payment`. You must see "Gift card email sent" once and NO line that says "ERROR claiming card". (The tool version, supabase-js 2.45.0, was a known risk here: an update that matches 0 rows must come back as "nothing to do", not as an error.) Also check that you received exactly one email.
11. [ ] **Simulated email failure is retried (optional).** Temporarily set a wrong `RESEND_API_KEY`, buy a card, check that the thank-you page still shows the code, put the right key back, and within 10 minutes the email arrives by itself.
12. [ ] **Normal bookings still work.** Make one ordinary booking without a gift card (with and without a promo code). Nothing about it should look different, except that a gift card option is available.

After testing: switch the Stripe keys back to live (see above), and void or leave the test cards. Test-mode cards are in the same table as real ones, so refund or void them in the admin panel so no one mistakes a test card for a real one. Use "Dra av" to bring the balance to 0 with the note "test".

## Staff notes

These go to whoever handles refunds and the admin page.

- **A refund of a gift card purchase voids the whole card, even a partial refund.** If you refund any amount of a gift card payment in Stripe (or a customer disputes it), the card becomes void and can no longer be spent. If you only meant to refund part of it, adjust the balance in the admin panel instead of refunding in Stripe.
- **Cancelling a booking that was paid with a gift card.** Nothing is returned automatically for a paid booking. The guest contacts you. Apply the normal policy (149 kr refund fee, no refund for no-shows). Then put the money back on the card by hand: open `/admin102`, Presentkort, open the card, enter the amount, write a note such as "Återbetalning bokning 12/1, minus 149 kr avgift", press "Lägg till". The booking in the schedule shows "Presentkort -X kr" so you can see how much of it was paid by card. Never also refund that part through Stripe.
- **Booking paid with a card over the phone or on site.** Open the card, enter the amount, press "Dra av", and write a note (date, time, number of people).
- **The "Fel" list.** If a red box titled "Fel" (with a number) shows at the top of the Presentkort card, something went wrong when giving money back to a card (for example a refund that could not be done, or a card that did not have enough money left to deduct again). Read the entries in the box, check the bookings they mention, and correct the card balance by hand with a note. Contact the developer if it keeps happening.
- **Black logo badge on the PDF.** The logo file `public/Kopia av Logotyp_transparent.png` is not truly transparent, so it shows as a black badge on the PDF header. This is only cosmetic. To fix it: replace that file with a truly transparent PNG, then regenerate `supabase/functions/_shared/giftcardLogo.ts` from it. Ask the developer to do the regenerating. Afterwards redeploy the 4 functions that build the PDF: `stripe-webhook`, `send-giftcard-email`, `verify-giftcard-payment` and `admin-gift-cards` (same `supabase functions deploy <name>` command as in step 2).
- **A guest lost their gift card email.** Find the card in the admin panel (search by their email) and press "Skicka mejlet igen". The code also stays visible on the thank-you page right after purchase.
- **Cards expire two years after purchase, at the end of that day.** Staff can still honour an expired card by hand: use "Lägg till" or "Dra av" on the card.

## Running the automated tests yourself

You only need this if you change the gift card code. Run from the project folder.

Edge function tests (needs Deno installed). All of them must pass (at the time of writing: 98 passed, 0 failed):

```
deno test --node-modules-dir=none --no-lock --allow-env supabase/functions/
```

Database tests (needs Docker Desktop running). It starts a throwaway Postgres in Docker, applies the migration twice, and runs all the checks. It must end with `ALL GIFT CARD SQL TESTS PASSED`:

```
bash supabase/sql-tests/run-gift-card-sql-tests.sh
```

Website build and code checks:

```
npm run build
npm run lint
```

`npm run build` must succeed. `npm run lint` already reports 120 problems on the main branch before the gift card work; the gift card branch still reports 120, so there are no new ones.

## If something goes wrong

- A gift card payment succeeded but no email arrived: wait 10 minutes (the background job re-sends it). If still nothing, open the card in the admin panel and press "Skicka mejlet igen". The code is also on the thank-you page.
- Booking pages show an error right after deploying: check that step 1 (migration) was run before step 2.
- Money looks "stuck" on a card after a guest abandoned checkout: check step 3 (`select jobname, schedule, active from cron.job;` must show both jobs, active). Wait up to 45 minutes. If it is still stuck, adjust the balance by hand with a note.
- To undo the visible part of the feature quickly, revert the merge on `main`. The database and the functions can stay deployed; they do nothing without the new pages.
