-- Schedule the gift card background jobs (spec §7 and §5).
--
-- Two pg_cron jobs, every 10 minutes, same pattern as
-- 20260614_schedule_review_emails.sql:
--   1. release-stale-bookings-ronneby: calls release-stale-bookings for Ronneby
--      with no date, so pending checkouts on dates nobody views are released and
--      any gift card money deducted on them goes back to the card (trigger from
--      20261211120000_add_gift_cards.sql).
--   2. send-giftcard-emails: calls send-giftcard-email (batch, body ignored),
--      which sends the email for active gift cards that were never marked sent.
--
-- Needs the function send-giftcard-email deployed. Re-runnable: each job is
-- unscheduled before it is scheduled.

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
begin
  perform cron.unschedule('release-stale-bookings-ronneby');
exception
  when others then null;
end;
$$;

select cron.schedule(
  'release-stale-bookings-ronneby',
  '*/10 * * * *',
  $$
  select net.http_post(
    url := 'https://klpkxpzvwwdpnalegpre.supabase.co/functions/v1/release-stale-bookings',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      -- Public Supabase publishable key (the same key shipped in the frontend
      -- bundle and used by the admin UI; it is NOT a secret).
      'apikey', 'sb_publishable_Df5wKWDsSgfCV9YEgAcqRg_Z7byIEWk',
      'Authorization', 'Bearer sb_publishable_Df5wKWDsSgfCV9YEgAcqRg_Z7byIEWk'
    ),
    body := '{"location":"ronneby"}'::jsonb
  );
  $$
);

do $$
begin
  perform cron.unschedule('send-giftcard-emails');
exception
  when others then null;
end;
$$;

select cron.schedule(
  'send-giftcard-emails',
  '*/10 * * * *',
  $$
  select net.http_post(
    url := 'https://klpkxpzvwwdpnalegpre.supabase.co/functions/v1/send-giftcard-email',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'apikey', 'sb_publishable_Df5wKWDsSgfCV9YEgAcqRg_Z7byIEWk',
      'Authorization', 'Bearer sb_publishable_Df5wKWDsSgfCV9YEgAcqRg_Z7byIEWk'
    ),
    body := '{}'::jsonb
  );
  $$
);
