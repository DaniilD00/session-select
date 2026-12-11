# Gift cards (presentkort) - rollout checklist

Date: 2026-12-11
For: the site owner. No coding knowledge needed, but you do need to be able to open a terminal in the project folder and log in to the Supabase and Stripe dashboards.

Design spec: `docs/superpowers/specs/2026-12-11-gift-cards-design.md`

## Before you start

- Work from the project folder: `C:\Users\Daniil\Documents\Readypixelgo webbsida\session-select`.
- Be on the right branch for steps 1 and 2. The migration file and the new functions only exist on the branch `feature/gift-cards` until it is merged. Either run `git checkout feature/gift-cards` first, or, if you have already merged it, switch to `main` and run `git pull`.
- Install the Supabase command line tool and log in. There is nothing to install by hand: the commands below start with `npx supabase`, and the first time `npx` asks "Ok to proceed?" you type `y`. Then, once:
  ```
  npx supabase login
  npx supabase link --project-ref klpkxpzvwwdpnalegpre
  ```
  `klpkxpzvwwdpnalegpre` is the `project_id` on the first line of `supabase/config.toml`. `login` opens a browser window; press the confirm button there.
- Warning: never run `npx supabase test db` in this project. Once the project is linked, it would run against your real database.
- The code lives on the branch `feature/gift-cards`. The website itself only goes live when this branch is merged into `main` (step 6). Steps 1 to 5 can be done first and add nothing new that guests can see, because nothing links to the new page until the frontend is live. (The changed functions are live as soon as they are deployed, but for a guest without a gift card they behave as before.)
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
npx supabase functions deploy create-giftcard-payment
npx supabase functions deploy verify-giftcard-payment
npx supabase functions deploy send-giftcard-email
npx supabase functions deploy check-gift-card
npx supabase functions deploy admin-gift-cards
```

The 7 functions that already existed and were changed:

```
npx supabase functions deploy create-payment
npx supabase functions deploy stripe-webhook
npx supabase functions deploy verify-payment
npx supabase functions deploy send-booking-confirmation
npx supabase functions deploy admin-update-booking
npx supabase functions deploy get-admin-schedule
npx supabase functions deploy get-upcoming-bookings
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

This is the live endpoint, which is the one the test checklist below uses. (Stripe test mode has its own separate webhook list; you only need it for the "not recommended" test-mode route at the end of the checklist.)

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

Only now do guests see gift cards. From this moment "Presentkort" is in the menu for everyone, so run the test checklist below straight after deploying, while few people are on the site.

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

## Test checklist (live site, real payment card)

The default way to test is on the live site, in Stripe live mode, with a real payment card of your own. You do not need to change any keys. Real money moves, but you get all of it back by refunding in Stripe at the end (see "After the tests"). Never use the Stripe test card number `4242 4242 4242 4242` on the live site.

Run this right after step 6. From the moment the website is live, guests can see "Presentkort", so do not leave it for later.

Before you start:

1. Open the booking page `https://readypixelgo.se/ronneby/` and find the price of the cheapest full booking you could make (the cheapest time slot, the smallest group, no promo code). Write it down. Call it P.
2. You will buy two gift cards:
   - **Card A: 100 kr.** Used for the purchase, the abandoned checkout, the admin release, the partial booking and, last of all, the refund test.
   - **Card B: any amount from the list (100, 250, 500, 1000, 2000 kr) that is at least P.** Used for the booking that is fully covered by the card and for the admin panel checks. If P is 220 kr, buy the 250 kr card.
3. Keep a note of both codes and of every payment you make. You refund them all at the end.
4. Use a different day or time slot for each test booking, and pick slots far enough ahead that no real guest wants them.

The checklist. Do it in this order and tick each one:

1. [ ] **Buy card A.** Go to `/ronneby/presentkort/`, pick 100 kr, enter your own email, accept the terms, pay with your real card. You land on the thank-you page, which shows the amount, the expiry date and the code. Within a minute an email arrives with the PDF attached. The code in the email and PDF matches the thank-you page. Exactly one email arrives (not two).
2. [ ] **Look at the PDF.** It shows the amount, the code in dashes, "Giltigt t.o.m." two years ahead, and the name and greeting you typed. (The logo shows as a black badge, which is a known cosmetic issue, see Staff notes.)
3. [ ] **Check that the purchase was handled cleanly (logs).** After step 1, open the Supabase dashboard, Edge Functions, `stripe-webhook`, Logs. You must see a line "Gift card email outcome" and you must NOT see "ERROR handling gift card checkout". Then open Stripe, Developers, Webhooks, your endpoint: the `checkout.session.completed` event for your purchase must show a 200 (succeeded), not a red error.
4. [ ] **Only one of the two senders sends the email.** The thank-you page and the Stripe webhook both try to send the email after a purchase. Only one of them sends, the other must quietly do nothing. In the logs of `stripe-webhook` and `verify-giftcard-payment` you must see "Gift card email sent" exactly once across both, and NO line that says "ERROR claiming card". Also check that you received exactly one email.
5. [ ] **Start the abandoned-checkout test (you check the result in step 11).** Make a booking, open "Har du ett presentkort?", enter the code of card A, press "Använd", continue to Stripe, and then close the tab without paying. Do nothing else with card A until step 11. Go on with the steps below while you wait.
6. [ ] **Buy card B.** Same as step 1, with the amount you chose before you started. Check that its email arrives.
7. [ ] **Booking fully covered by card B.** Book the cheapest slot (price P) with card B. There is no Stripe page: the site goes straight to the booking-success page, which shows "Betalt med presentkort". The confirmation email arrives. No payment appears in Stripe. In the admin panel the balance of card B has dropped by P.
8. [ ] **Admin panel (card B).** Open `/admin102` and scroll to the "Presentkort" card:
   - [ ] Search by the full code, by the last 4 characters, by the buyer's email, and by the "Till" and "Från" names. Each finds the card.
   - [ ] Open the card. Change the balance: type an amount, write a note, press "Dra av" or "Lägg till". The dialog shows "Nytt saldo" before you confirm, and the history gets a "Manuell ändring" row with your note. Without a note it must refuse. Put the balance back the same way afterwards.
   - [ ] "Skicka mejlet igen" sends the email and PDF again to the buyer.
   - [ ] The red "Fel" box. It appears at the top of the Presentkort card only when there are logged problems, and stays hidden when all is well. See Staff notes.
9. [ ] **Normal bookings still work.** Make one ordinary booking without a gift card (once with a promo code and once without). Nothing about it should look different, except that a gift card option is available.
10. [ ] **Admin release of an ordinary booking that has an open Stripe page.** Start one more ordinary booking (no gift card) and stop at the Stripe page, but leave that page open in its own tab. In another tab, open `/admin102`, find the pending booking and release it. Go back to the Stripe tab and reload it, or try to pay: Stripe must say that the page has expired, and nothing is charged.
11. [ ] **Abandoned checkout was refunded by the background job (card A).** At least 45 minutes after step 5 (30 minutes for Stripe to expire the page, then up to 10 minutes for the background job), open card A in the admin panel. The balance is back at 100 kr, the history shows "Inlöst" then "Återförd", and the time slot from step 5 is free again.
12. [ ] **Admin release of a pending hold that used a gift card (card A).** Start a booking with card A, continue to Stripe and stop there (do not pay). In `/admin102`, find the pending booking and release it. Then reload the open Stripe page: it must no longer accept payment (Stripe shows that the page has expired). The balance of card A is back at 100 kr.
13. [ ] **Back out of Stripe, re-apply the card, then pay (partial booking, card A). This is the important one.** Pick a booking that costs more than 100 kr. Enter card A, press "Använd": it shows the balance and "X kr dras av". Continue to Stripe, then press the browser Back button (or the back arrow in Stripe) without paying. Straight away, start a booking for the SAME time slot and enter the same card again. The full balance must be usable (not "empty" and not a smaller amount), and the same time slot must be bookable again. No waiting. This time continue to Stripe and pay with your real card: the amount charged is the price minus 100 kr. The booking confirmation email shows "Presentkort −100 SEK" and the card payment. In the admin panel the balance of card A is now 0 and the card shows as "Tomt". (If the site says the card cannot be used for this booking, choose a more expensive booking.)
14. [ ] **Optional: a failed email is retried.** Skip this unless you want the extra check. It breaks every email (booking confirmations too) while the wrong key is set, so only do it when nobody is booking. Temporarily set a wrong `RESEND_API_KEY`, buy a small card, check that the thank-you page still shows the code, put the right key back, and within 10 minutes the email arrives by itself.
15. [ ] **LAST: refund the purchase of card A.** This voids card A, so nothing else may be done with card A afterwards. In the Stripe dashboard, open the payment for the gift card you bought in step 1 and refund it. Within a few seconds the card shows as "Annullerat" in the admin panel (it only shows under the filter "Alla"), and entering its code in a booking says that it cannot be used. If you still have the thank-you page link from step 1, open it again: it now says that the purchase was refunded and does not show the code.

### After the tests

1. Refund every payment you made for the tests in the Stripe dashboard: the purchase of card B, the card payment of the partial booking, and the ordinary test bookings. (The purchase of card A was refunded in step 15.) Refunding card B voids it, which is what you want.
2. Cancel every test booking in `/admin102` (the partial booking, the fully covered booking, the ordinary bookings). Cancelling a paid booking does not return anything to a gift card, which does not matter here because both cards are void or being refunded.
3. Note that Stripe keeps its small processing fee on each refunded payment, so the tests cost a few kronor in total.
4. Check `/admin102`: card A and card B must show as "Annullerat" under the filter "Alla".

### Test mode instead (not recommended)

You can test with Stripe test keys and the public test card instead, but it is risky and we advise against it. While test keys are set in Supabase, real guests cannot pay at all, and anyone who finds the public test card number `4242 4242 4242 4242` can "pay" with it and get a real, spendable gift card or a real confirmed booking for nothing.

If you do it anyway:

- Only start when `/admin102` shows no pending bookings, keep the window as short as you can, and put the live keys back at once.
- Set the test keys with `npx supabase secrets set STRIPE_SECRET_KEY=sk_test_xxx STRIPE_WEBHOOK_SECRET=whsec_xxx`. You also need a test-mode webhook endpoint with the same URL and the same 4 events as the live one (`checkout.session.completed`, `checkout.session.async_payment_succeeded`, `charge.dispute.created`, `charge.refunded`).
- Put the live values back with the same command and your live `sk_live_...` and live `whsec_...`.
- Then you MUST clean up. Open the Supabase dashboard, SQL Editor, and run these one at a time. Every test payment has a Stripe session id that starts with `cs_test_` (live ones start with `cs_live_`).

  1. Void every gift card that was paid with a test payment:
     ```
     update public.gift_cards
     set status = 'void'
     where starts_with(stripe_session_id, 'cs_test_') and status <> 'void';
     ```
  2. Look at every booking that has a test payment, in both booking tables:
     ```
     select 'ronneby' as site, id, booking_date, time_slot, email, payment_status, total_price, stripe_session_id
     from public.bookings_ronneby where starts_with(stripe_session_id, 'cs_test_')
     union all
     select 'solna', id, booking_date, time_slot, email, payment_status, total_price, stripe_session_id
     from public.bookings where starts_with(stripe_session_id, 'cs_test_');
     ```
     A real guest who started a booking while the test keys were set could not pay. If you see one, contact that guest.
  3. Cancel them:
     ```
     update public.bookings_ronneby set payment_status = 'cancelled'
     where starts_with(stripe_session_id, 'cs_test_') and payment_status in ('pending', 'paid');
     update public.bookings set payment_status = 'cancelled'
     where starts_with(stripe_session_id, 'cs_test_') and payment_status in ('pending', 'paid');
     ```

## Staff notes

These go to whoever handles refunds and the admin page.

- **A refund of a gift card purchase voids the whole card, even a partial refund.** If you refund any amount of a gift card payment in Stripe (or a customer disputes it), the card becomes void and can no longer be spent. If you only meant to refund part of it, adjust the balance in the admin panel instead of refunding in Stripe.
- **Cancelling a booking that was paid with a gift card.** Nothing is returned automatically for a paid booking. The guest contacts you. Apply the normal policy (149 kr refund fee, no refund for no-shows). Then put the money back on the card by hand: open `/admin102`, Presentkort, open the card, enter the amount, write a note such as "Återbetalning bokning 12/1, minus 149 kr avgift", press "Lägg till". In the schedule the booking shows "Presentkort −X SEK" so you can see how much of it was paid by card. Write that amount down before you cancel: once a booking is cancelled the list no longer shows it (the history of the card still has the "Inlöst" row for that booking). Never also refund that part through Stripe.
- **Check a cancelled paid booking again before you close the case.** There is a known older issue: if staff cancel a PAID booking and the guest later opens their old confirmation link again, the booking can switch back to paid. So after you cancel a paid booking (and return the card money by hand), look at the booking again to see that it is still cancelled before you close the case. If it turned paid, cancel it again and check the balance of the gift card.
- **Booking paid with a card over the phone or on site.** Open the card, enter the amount, press "Dra av", and write a note (date, time, number of people).
- **The "Fel" list.** If a red box titled "Fel" (with a number) shows at the top of the Presentkort card, something went wrong when giving money back to a card (for example a refund that could not be done, or a card that did not have enough money left to deduct again). Read the entries in the box, check the bookings they mention, and correct the card balance by hand with a note. Contact the developer if it keeps happening.
- **Black logo badge on the PDF.** The logo file `public/Kopia av Logotyp_transparent.png` is not truly transparent, so it shows as a black badge on the PDF header. This is only cosmetic. To fix it: replace that file with a truly transparent PNG, then regenerate `supabase/functions/_shared/giftcardLogo.ts` from it. Ask the developer to do the regenerating. Afterwards redeploy the 4 functions that build the PDF: `stripe-webhook`, `send-giftcard-email`, `verify-giftcard-payment` and `admin-gift-cards` (same `npx supabase functions deploy <name>` command as in step 2).
- **A guest lost their gift card email.** Find the card in the admin panel (search by their email) and press "Skicka mejlet igen". The code also stays visible on the thank-you page right after purchase.
- **Cards expire two years after purchase, at the end of that day.** Staff can still honour an expired card by hand: use "Lägg till" or "Dra av" on the card.
- **There is no "void" button in the admin panel.** To take a card out of use without refunding it, open it and press "Dra av" for the whole balance so that it reaches 0, with a note. A card that was voided by a Stripe refund or dispute shows as "Annullerat", and only under the filter "Alla".

## Running the automated tests yourself

You only need this if you change the gift card code. Run from the project folder.

Edge function tests (needs Deno installed). All of them must pass (at the time of writing: 98 passed, 0 failed):

```
deno test --node-modules-dir=none --no-lock --allow-env supabase/functions/
```

Database tests (needs Docker Desktop running). It starts a throwaway Postgres in Docker, applies the migration twice, and runs all the checks. It first proves that the test files refuse to run without the safety switch, and it must end with `ALL GIFT CARD SQL TESTS PASSED`:

```
bash supabase/sql-tests/run-gift-card-sql-tests.sh
```

Warning: these SQL files delete all bookings and empty the gift card tables. Only ever run them through this script, which uses a throwaway container. Do not run them in the Supabase SQL editor, and never run `npx supabase test db` against the linked project. The files live in `supabase/sql-tests`, on purpose outside the folder that `npx supabase test db` reads, and they refuse to run unless the script switches them on.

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
- To undo the visible part of the feature quickly, revert the merge on `main`. The database and the functions can stay deployed; they do nothing without the new pages. But note: gift cards that were already sold cannot be used once the booking form is reverted, because the booking form is where the code is entered (and the admin panel for gift cards goes away with it). Honour those cards by hand: for a guest with a card, take the booking by phone or on site, look the card up in the Supabase dashboard (Table Editor, table `gift_cards`, column `code`), and lower its `balance` by hand by the amount used.
