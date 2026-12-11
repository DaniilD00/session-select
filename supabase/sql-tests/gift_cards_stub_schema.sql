-- Minimal stand-in for the parts of the live Supabase schema that the gift card
-- migration depends on. Only used by run-gift-card-sql-tests.sh against a
-- throwaway postgres container. Never apply this to a real project.

DO $guard$
BEGIN
  IF coalesce(current_setting('giftcard.tests', true), '') <> 'on' THEN
    RAISE EXCEPTION 'REFUSING TO RUN: this file is a destructive test-only script (it truncates gift card tables, deletes bookings and replaces functions). Run it only through supabase/sql-tests/run-gift-card-sql-tests.sh against a throwaway Postgres container. Never run it against a real database.';
  END IF;
END
$guard$;

-- Supabase roles. service_role bypasses RLS like it does on Supabase.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

-- Supabase hands every API role full rights on new public objects by default.
-- Mirror that so the migration's REVOKEs are actually exercised.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

CREATE TABLE IF NOT EXISTS public.security_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL,
  key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.bookings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email varchar(255) NOT NULL,
  phone varchar(50) NOT NULL,
  booking_date date NOT NULL,
  time_slot varchar(10) NOT NULL,
  adults int NOT NULL,
  children int NOT NULL DEFAULT 0,
  total_price integer NOT NULL,
  payment_method varchar(20) NOT NULL,
  payment_status varchar(20) NOT NULL DEFAULT 'pending',
  stripe_session_id varchar(255),
  created_at timestamptz NOT NULL DEFAULT now(),
  booking_group_id uuid,
  is_group_primary boolean NOT NULL DEFAULT true,
  CONSTRAINT bookings_payment_method_check
    CHECK (payment_method IN ('card', 'swish', 'klarna', 'admin', 'cash', 'invoice', 'other', 'on-site')),
  CONSTRAINT bookings_payment_status_check
    CHECK (payment_status IN ('pending', 'paid', 'failed', 'cancelled', 'other', 'on-site'))
);

-- Same shape and constraint names, as LIKE ... INCLUDING ALL produces on the live DB.
CREATE TABLE IF NOT EXISTS public.bookings_ronneby (LIKE public.bookings INCLUDING ALL);
