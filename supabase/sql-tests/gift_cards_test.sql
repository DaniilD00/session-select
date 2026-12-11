-- Gift card SQL tests. Run by run-gift-card-sql-tests.sh after the stub schema
-- and the migration. Each test is a DO block: RAISE EXCEPTION 'FAIL <name>: ...'
-- on mismatch, RAISE NOTICE 'PASS <name>' otherwise. psql runs the file with
-- ON_ERROR_STOP, so the first failure stops the run.

DO $guard$
BEGIN
  IF coalesce(current_setting('giftcard.tests', true), '') <> 'on' THEN
    RAISE EXCEPTION 'REFUSING TO RUN: this file is a destructive test-only script (it truncates gift card tables, deletes bookings and replaces functions). Run it only through supabase/sql-tests/run-gift-card-sql-tests.sh against a throwaway Postgres container. Never run it against a real database.';
  END IF;
END
$guard$;

-- ---------------------------------------------------------------------------
-- Helpers (session-local, live in pg_temp)
-- ---------------------------------------------------------------------------

-- Empty all gift card + booking data so every test starts clean.
CREATE FUNCTION pg_temp.reset() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  TRUNCATE public.gift_card_transactions, public.gift_card_errors, public.gift_cards CASCADE;
  DELETE FROM public.bookings_ronneby;
  DELETE FROM public.bookings;
END;
$$;

-- Active card AAAABBBBCCCCDDDD, 500 kr, valid for another day.
CREATE FUNCTION pg_temp.mk_card(
  p_balance integer DEFAULT 500,
  p_status text DEFAULT 'active',
  p_expires timestamptz DEFAULT now() + interval '1 day'
) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO public.gift_cards
    (code, status, initial_amount, balance, buyer_email, stripe_session_id, activated_at, expires_at)
  VALUES
    ('AAAABBBBCCCCDDDD', p_status, 500, p_balance, 'buyer@example.se',
     'cs_test_' || gen_random_uuid(), now(), p_expires)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE FUNCTION pg_temp.mk_booking(p_status text DEFAULT 'pending') RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO public.bookings_ronneby
    (email, phone, booking_date, time_slot, adults, total_price, payment_method, payment_status)
  VALUES
    ('guest@example.se', '0701234567', current_date, '10:00', 2, 400, 'card', p_status)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE FUNCTION pg_temp.balance(p_card uuid) RETURNS integer LANGUAGE sql AS $$
  SELECT balance FROM public.gift_cards WHERE id = p_card;
$$;

CREATE FUNCTION pg_temp.tx_count(p_card uuid, p_kind text) RETURNS integer LANGUAGE sql AS $$
  SELECT count(*)::integer FROM public.gift_card_transactions WHERE gift_card_id = p_card AND kind = p_kind;
$$;

-- Run p_sql and require it to fail with message (or SQLSTATE) = p_expected.
CREATE FUNCTION pg_temp.expect_err(p_test text, p_sql text, p_expected text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN others THEN
    IF SQLERRM = p_expected OR SQLSTATE = p_expected THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'FAIL %: expected error %, got % (SQLSTATE %)', p_test, p_expected, SQLERRM, SQLSTATE;
  END;
  RAISE EXCEPTION 'FAIL %: expected error %, but statement succeeded: %', p_test, p_expected, p_sql;
END;
$$;

-- ---------------------------------------------------------------------------
-- redeem_gift_card
-- ---------------------------------------------------------------------------

DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 350, b);
  IF r <> 350 THEN RAISE EXCEPTION 'FAIL redeem_partial: returned % expected 350', r; END IF;
  IF pg_temp.balance(c) <> 150 THEN RAISE EXCEPTION 'FAIL redeem_partial: balance % expected 150', pg_temp.balance(c); END IF;
  IF (SELECT count(*) FROM public.gift_card_transactions
        WHERE gift_card_id = c AND kind = 'redeem' AND amount = -350 AND booking_id = b) <> 1 THEN
    RAISE EXCEPTION 'FAIL redeem_partial: expected one redeem row of -350 for the booking';
  END IF;
  RAISE NOTICE 'PASS redeem_partial';
END $$;

DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(150); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 400, b);
  IF r <> 150 THEN RAISE EXCEPTION 'FAIL redeem_full_balance: returned % expected 150', r; END IF;
  IF pg_temp.balance(c) <> 0 THEN RAISE EXCEPTION 'FAIL redeem_full_balance: balance % expected 0', pg_temp.balance(c); END IF;
  RAISE NOTICE 'PASS redeem_full_balance';
END $$;

DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(300); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 302, b);
  IF r <> 299 THEN RAISE EXCEPTION 'FAIL remainder_below_stripe_min: returned % expected 299', r; END IF;
  IF pg_temp.balance(c) <> 1 THEN RAISE EXCEPTION 'FAIL remainder_below_stripe_min: balance % expected 1', pg_temp.balance(c); END IF;

  -- remainder of exactly 3 is fine, 1 is not
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(300); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 303, b);
  IF r <> 300 THEN RAISE EXCEPTION 'FAIL remainder_below_stripe_min: price 303 returned % expected 300', r; END IF;

  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(301); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 302, b);
  IF r <> 299 THEN RAISE EXCEPTION 'FAIL remainder_below_stripe_min: balance 301 price 302 returned % expected 299', r; END IF;
  IF pg_temp.balance(c) <> 2 THEN RAISE EXCEPTION 'FAIL remainder_below_stripe_min: balance % expected 2', pg_temp.balance(c); END IF;

  -- tiny price: nothing sensible to deduct, must reject and leave the card alone
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(2); b := pg_temp.mk_booking();
  PERFORM pg_temp.expect_err('remainder_below_stripe_min',
    format('SELECT public.redeem_gift_card(''AAAABBBBCCCCDDDD'', 3, %L)', b), 'GIFT_CARD_REMAINDER_TOO_SMALL');
  IF pg_temp.balance(c) <> 2 THEN RAISE EXCEPTION 'FAIL remainder_below_stripe_min: rejected redeem changed balance'; END IF;
  RAISE NOTICE 'PASS remainder_below_stripe_min';
END $$;

DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 100, b);
  PERFORM pg_temp.expect_err('redeem_twice_same_booking_rejected',
    format('SELECT public.redeem_gift_card(''AAAABBBBCCCCDDDD'', 100, %L)', b), '23505');
  IF pg_temp.balance(c) <> 400 THEN RAISE EXCEPTION 'FAIL redeem_twice_same_booking_rejected: balance % expected 400', pg_temp.balance(c); END IF;
  IF pg_temp.tx_count(c, 'redeem') <> 1 THEN RAISE EXCEPTION 'FAIL redeem_twice_same_booking_rejected: expected one redeem row'; END IF;
  RAISE NOTICE 'PASS redeem_twice_same_booking_rejected';
END $$;

DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500, 'active', now() - interval '1 second'); b := pg_temp.mk_booking();
  PERFORM pg_temp.expect_err('redeem_expired',
    format('SELECT public.redeem_gift_card(''AAAABBBBCCCCDDDD'', 100, %L)', b), 'GIFT_CARD_EXPIRED');

  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500, 'active', now() + interval '1 second'); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 100, b);
  IF r <> 100 THEN RAISE EXCEPTION 'FAIL redeem_expired: card expiring in 1s should still work, returned %', r; END IF;
  RAISE NOTICE 'PASS redeem_expired';
END $$;

DO $$
DECLARE c uuid; b uuid;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500, 'pending'); b := pg_temp.mk_booking();
  PERFORM pg_temp.expect_err('redeem_inactive',
    format('SELECT public.redeem_gift_card(''AAAABBBBCCCCDDDD'', 100, %L)', b), 'GIFT_CARD_INACTIVE');

  UPDATE public.gift_cards SET status = 'void' WHERE id = c;
  PERFORM pg_temp.expect_err('redeem_inactive',
    format('SELECT public.redeem_gift_card(''AAAABBBBCCCCDDDD'', 100, %L)', b), 'GIFT_CARD_INACTIVE');

  PERFORM pg_temp.expect_err('redeem_inactive',
    format('SELECT public.redeem_gift_card(''ZZZZZZZZZZZZZZZZ'', 100, %L)', b), 'GIFT_CARD_NOT_FOUND');

  UPDATE public.gift_cards SET status = 'active', balance = 0 WHERE id = c;
  PERFORM pg_temp.expect_err('redeem_inactive',
    format('SELECT public.redeem_gift_card(''AAAABBBBCCCCDDDD'', 100, %L)', b), 'GIFT_CARD_EMPTY');

  IF (SELECT count(*) FROM public.gift_card_transactions) <> 0 THEN
    RAISE EXCEPTION 'FAIL redeem_inactive: rejected redeems must not write ledger rows';
  END IF;
  RAISE NOTICE 'PASS redeem_inactive';
END $$;

-- Not in the brief's list: a zero/negative price would otherwise add money to the card.
DO $$
DECLARE c uuid; b uuid;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500); b := pg_temp.mk_booking();
  PERFORM pg_temp.expect_err('redeem_invalid_price',
    format('SELECT public.redeem_gift_card(''AAAABBBBCCCCDDDD'', -100, %L)', b), 'GIFT_CARD_INVALID_PRICE');
  PERFORM pg_temp.expect_err('redeem_invalid_price',
    format('SELECT public.redeem_gift_card(''AAAABBBBCCCCDDDD'', 0, %L)', b), 'GIFT_CARD_INVALID_PRICE');
  IF pg_temp.balance(c) <> 500 THEN RAISE EXCEPTION 'FAIL redeem_invalid_price: balance changed'; END IF;
  RAISE NOTICE 'PASS redeem_invalid_price';
END $$;

-- ---------------------------------------------------------------------------
-- booking status trigger
-- ---------------------------------------------------------------------------

DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 200, b);
  UPDATE public.bookings_ronneby SET payment_status = 'cancelled' WHERE id = b;
  IF pg_temp.balance(c) <> 500 THEN RAISE EXCEPTION 'FAIL trigger_pending_to_cancelled_refunds: balance % expected 500', pg_temp.balance(c); END IF;
  IF (SELECT count(*) FROM public.gift_card_transactions WHERE kind = 'refund' AND amount = 200 AND booking_id = b) <> 1 THEN
    RAISE EXCEPTION 'FAIL trigger_pending_to_cancelled_refunds: expected one refund row of +200';
  END IF;

  -- second identical cycle must not refund again
  UPDATE public.bookings_ronneby SET payment_status = 'pending' WHERE id = b;
  UPDATE public.bookings_ronneby SET payment_status = 'cancelled' WHERE id = b;
  IF pg_temp.balance(c) <> 500 THEN RAISE EXCEPTION 'FAIL trigger_pending_to_cancelled_refunds: second cycle changed balance to %', pg_temp.balance(c); END IF;
  IF pg_temp.tx_count(c, 'refund') <> 1 THEN RAISE EXCEPTION 'FAIL trigger_pending_to_cancelled_refunds: second cycle added a refund row'; END IF;
  RAISE NOTICE 'PASS trigger_pending_to_cancelled_refunds';
END $$;

DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 200, b);
  UPDATE public.bookings_ronneby SET payment_status = 'failed' WHERE id = b;
  IF pg_temp.balance(c) <> 500 THEN RAISE EXCEPTION 'FAIL trigger_pending_to_failed_refunds: balance % expected 500', pg_temp.balance(c); END IF;
  IF (SELECT count(*) FROM public.gift_card_transactions WHERE kind = 'refund' AND amount = 200 AND booking_id = b) <> 1 THEN
    RAISE EXCEPTION 'FAIL trigger_pending_to_failed_refunds: expected one refund row of +200';
  END IF;

  UPDATE public.bookings_ronneby SET payment_status = 'pending' WHERE id = b;
  UPDATE public.bookings_ronneby SET payment_status = 'failed' WHERE id = b;
  IF pg_temp.balance(c) <> 500 OR pg_temp.tx_count(c, 'refund') <> 1 THEN
    RAISE EXCEPTION 'FAIL trigger_pending_to_failed_refunds: second cycle refunded again';
  END IF;
  RAISE NOTICE 'PASS trigger_pending_to_failed_refunds';
END $$;

DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 200, b);
  UPDATE public.bookings_ronneby SET payment_status = 'paid' WHERE id = b;
  UPDATE public.bookings_ronneby SET payment_status = 'cancelled' WHERE id = b;
  IF pg_temp.balance(c) <> 300 THEN RAISE EXCEPTION 'FAIL trigger_paid_to_cancelled_noop: balance % expected 300', pg_temp.balance(c); END IF;
  IF pg_temp.tx_count(c, 'refund') <> 0 THEN RAISE EXCEPTION 'FAIL trigger_paid_to_cancelled_noop: refund row was written'; END IF;
  RAISE NOTICE 'PASS trigger_paid_to_cancelled_noop';
END $$;

DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  -- enough balance: back to 300 via exactly one adjust row of -200
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 200, b);
  UPDATE public.bookings_ronneby SET payment_status = 'cancelled' WHERE id = b;
  UPDATE public.bookings_ronneby SET payment_status = 'paid' WHERE id = b;
  IF pg_temp.balance(c) <> 300 THEN RAISE EXCEPTION 'FAIL trigger_cancelled_to_paid_rededucts: balance % expected 300', pg_temp.balance(c); END IF;
  IF (SELECT count(*) FROM public.gift_card_transactions WHERE kind = 'adjust' AND amount = -200 AND booking_id = b) <> 1 THEN
    RAISE EXCEPTION 'FAIL trigger_cancelled_to_paid_rededucts: expected one adjust row of -200';
  END IF;
  IF (SELECT count(*) FROM public.gift_card_errors) <> 0 THEN
    RAISE EXCEPTION 'FAIL trigger_cancelled_to_paid_rededucts: unexpected error log row';
  END IF;

  -- balance too low: capped at what is left, shortfall logged, booking still paid
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 200, b);
  UPDATE public.bookings_ronneby SET payment_status = 'cancelled' WHERE id = b;
  UPDATE public.gift_cards SET balance = 50 WHERE id = c;       -- card spent elsewhere meanwhile
  UPDATE public.bookings_ronneby SET payment_status = 'paid' WHERE id = b;
  IF pg_temp.balance(c) <> 0 THEN RAISE EXCEPTION 'FAIL trigger_cancelled_to_paid_rededucts: capped balance % expected 0', pg_temp.balance(c); END IF;
  IF (SELECT count(*) FROM public.gift_card_transactions WHERE kind = 'adjust' AND amount = -50 AND booking_id = b) <> 1 THEN
    RAISE EXCEPTION 'FAIL trigger_cancelled_to_paid_rededucts: expected one adjust row of -50';
  END IF;
  IF (SELECT count(*) FROM public.gift_card_errors WHERE booking_id = b AND error LIKE '%150%') <> 1 THEN
    RAISE EXCEPTION 'FAIL trigger_cancelled_to_paid_rededucts: expected one error row mentioning the 150 shortfall';
  END IF;
  IF (SELECT payment_status FROM public.bookings_ronneby WHERE id = b) <> 'paid' THEN
    RAISE EXCEPTION 'FAIL trigger_cancelled_to_paid_rededucts: booking is not paid';
  END IF;
  RAISE NOTICE 'PASS trigger_cancelled_to_paid_rededucts';
END $$;

-- Not in the brief's list: a later cancelled -> paid flip must not deduct twice.
DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 200, b);
  UPDATE public.bookings_ronneby SET payment_status = 'cancelled' WHERE id = b;
  UPDATE public.bookings_ronneby SET payment_status = 'paid' WHERE id = b;
  UPDATE public.bookings_ronneby SET payment_status = 'cancelled' WHERE id = b;
  UPDATE public.bookings_ronneby SET payment_status = 'paid' WHERE id = b;
  IF pg_temp.balance(c) <> 300 THEN RAISE EXCEPTION 'FAIL trigger_rededuct_only_once: balance % expected 300', pg_temp.balance(c); END IF;
  IF pg_temp.tx_count(c, 'adjust') <> 1 THEN RAISE EXCEPTION 'FAIL trigger_rededuct_only_once: expected one adjust row'; END IF;
  RAISE NOTICE 'PASS trigger_rededuct_only_once';
END $$;

DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500); b := pg_temp.mk_booking();
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 200, b);
  ALTER TABLE public.gift_card_transactions ADD CONSTRAINT t_block CHECK (false) NOT VALID;

  -- must not raise
  UPDATE public.bookings_ronneby SET payment_status = 'cancelled' WHERE id = b;

  ALTER TABLE public.gift_card_transactions DROP CONSTRAINT t_block;

  IF (SELECT payment_status FROM public.bookings_ronneby WHERE id = b) <> 'cancelled' THEN
    RAISE EXCEPTION 'FAIL trigger_failure_does_not_block_update: booking update did not apply';
  END IF;
  IF (SELECT count(*) FROM public.gift_card_errors WHERE booking_id = b) <> 1 THEN
    RAISE EXCEPTION 'FAIL trigger_failure_does_not_block_update: expected one gift_card_errors row';
  END IF;
  IF pg_temp.balance(c) <> 300 THEN
    RAISE EXCEPTION 'FAIL trigger_failure_does_not_block_update: balance % expected 300 (unchanged)', pg_temp.balance(c);
  END IF;
  IF pg_temp.tx_count(c, 'refund') <> 0 THEN
    RAISE EXCEPTION 'FAIL trigger_failure_does_not_block_update: refund row leaked';
  END IF;
  RAISE NOTICE 'PASS trigger_failure_does_not_block_update';
END $$;

-- ---------------------------------------------------------------------------
-- adjust_gift_card
-- ---------------------------------------------------------------------------

DO $$
DECLARE c uuid; n integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500);
  n := public.adjust_gift_card(c, 100, 'x');
  IF n <> 600 OR pg_temp.balance(c) <> 600 THEN RAISE EXCEPTION 'FAIL adjust_positive_negative: +100 gave % expected 600', n; END IF;
  n := public.adjust_gift_card(c, -50, 'y');
  IF n <> 550 THEN RAISE EXCEPTION 'FAIL adjust_positive_negative: -50 gave % expected 550', n; END IF;
  IF (SELECT count(*) FROM public.gift_card_transactions
        WHERE gift_card_id = c AND kind = 'adjust' AND amount = 100 AND note = 'x') <> 1 THEN
    RAISE EXCEPTION 'FAIL adjust_positive_negative: expected adjust row +100 with note x';
  END IF;

  PERFORM pg_temp.expect_err('adjust_positive_negative',
    format('SELECT public.adjust_gift_card(%L, -9999, ''z'')', c), 'GIFT_CARD_NEGATIVE_BALANCE');
  PERFORM pg_temp.expect_err('adjust_positive_negative',
    format('SELECT public.adjust_gift_card(%L, 10, '''')', c), 'GIFT_CARD_NOTE_REQUIRED');
  PERFORM pg_temp.expect_err('adjust_positive_negative',
    format('SELECT public.adjust_gift_card(%L, 10, ''   '')', c), 'GIFT_CARD_NOTE_REQUIRED');
  PERFORM pg_temp.expect_err('adjust_positive_negative',
    format('SELECT public.adjust_gift_card(%L, 0, ''z'')', c), 'GIFT_CARD_ZERO_AMOUNT');
  PERFORM pg_temp.expect_err('adjust_positive_negative',
    'SELECT public.adjust_gift_card(gen_random_uuid(), 10, ''z'')', 'GIFT_CARD_NOT_FOUND');
  IF pg_temp.balance(c) <> 550 THEN RAISE EXCEPTION 'FAIL adjust_positive_negative: rejected adjusts changed balance'; END IF;

  -- exact drain to zero is allowed
  n := public.adjust_gift_card(c, -550, 'drain');
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL adjust_positive_negative: drain gave %', n; END IF;

  -- staff may honour an expired card
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500, 'active', now() - interval '1 day');
  n := public.adjust_gift_card(c, 75, 'goodwill');
  IF n <> 575 THEN RAISE EXCEPTION 'FAIL adjust_positive_negative: expired card adjust gave %', n; END IF;

  -- pending / void cards are not adjustable
  UPDATE public.gift_cards SET status = 'pending' WHERE id = c;
  PERFORM pg_temp.expect_err('adjust_positive_negative',
    format('SELECT public.adjust_gift_card(%L, 10, ''z'')', c), 'GIFT_CARD_INACTIVE');
  UPDATE public.gift_cards SET status = 'void' WHERE id = c;
  PERFORM pg_temp.expect_err('adjust_positive_negative',
    format('SELECT public.adjust_gift_card(%L, 10, ''z'')', c), 'GIFT_CARD_INACTIVE');

  -- optional booking id lands on the ledger row
  UPDATE public.gift_cards SET status = 'active' WHERE id = c;
  PERFORM public.adjust_gift_card(c, 5, 'for booking', '00000000-0000-0000-0000-000000000001');
  IF (SELECT count(*) FROM public.gift_card_transactions
        WHERE kind = 'adjust' AND booking_id = '00000000-0000-0000-0000-000000000001') <> 1 THEN
    RAISE EXCEPTION 'FAIL adjust_positive_negative: booking id not stored';
  END IF;
  RAISE NOTICE 'PASS adjust_positive_negative';
END $$;

-- refund function directly
DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500); b := pg_temp.mk_booking();
  IF public.refund_gift_card_for_booking(b) <> 0 THEN RAISE EXCEPTION 'FAIL refund_function: no redeem should return 0'; END IF;
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 200, b);
  -- refund is allowed on an expired card (money returns, just not spendable)
  UPDATE public.gift_cards SET expires_at = now() - interval '1 day' WHERE id = c;
  IF public.refund_gift_card_for_booking(b) <> 200 THEN RAISE EXCEPTION 'FAIL refund_function: expected 200'; END IF;
  IF public.refund_gift_card_for_booking(b) <> 0 THEN RAISE EXCEPTION 'FAIL refund_function: second refund should return 0'; END IF;
  IF pg_temp.balance(c) <> 500 THEN RAISE EXCEPTION 'FAIL refund_function: balance % expected 500', pg_temp.balance(c); END IF;
  RAISE NOTICE 'PASS refund_function';
END $$;

-- ---------------------------------------------------------------------------
-- grants, RLS, constraints
-- ---------------------------------------------------------------------------

DO $$
DECLARE t text; f text; ro text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.gift_cards', 'public.gift_card_transactions', 'public.gift_card_errors'] LOOP
    FOREACH ro IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF has_table_privilege(ro, t, 'SELECT') OR has_table_privilege(ro, t, 'INSERT')
         OR has_table_privilege(ro, t, 'UPDATE') OR has_table_privilege(ro, t, 'DELETE') THEN
        RAISE EXCEPTION 'FAIL grants_locked_down: % has table privileges on %', ro, t;
      END IF;
    END LOOP;
    IF NOT has_table_privilege('service_role', t, 'SELECT') OR NOT has_table_privilege('service_role', t, 'INSERT')
       OR NOT has_table_privilege('service_role', t, 'UPDATE') THEN
      RAISE EXCEPTION 'FAIL grants_locked_down: service_role lacks table privileges on %', t;
    END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = t::regclass) THEN
      RAISE EXCEPTION 'FAIL grants_locked_down: RLS not enabled on %', t;
    END IF;
  END LOOP;

  FOREACH f IN ARRAY ARRAY[
    'public.redeem_gift_card(text,integer,uuid)',
    'public.refund_gift_card_for_booking(uuid)',
    'public.adjust_gift_card(uuid,integer,text,uuid)',
    'public.gift_card_booking_status_change()'
  ] LOOP
    FOREACH ro IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF has_function_privilege(ro, f, 'EXECUTE') THEN
        RAISE EXCEPTION 'FAIL grants_locked_down: % can execute %', ro, f;
      END IF;
    END LOOP;
    IF NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL grants_locked_down: service_role cannot execute %', f;
    END IF;
  END LOOP;
  RAISE NOTICE 'PASS grants_locked_down';
END $$;

-- service_role (the edge functions' role) can run the whole flow, trigger included.
DO $$
DECLARE c uuid; b uuid; r integer;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500); b := pg_temp.mk_booking();
  SET LOCAL ROLE service_role;
  r := public.redeem_gift_card('AAAABBBBCCCCDDDD', 200, b);
  UPDATE public.bookings_ronneby SET payment_status = 'cancelled' WHERE id = b;
  PERFORM public.adjust_gift_card(c, 10, 'as service_role');
  RESET ROLE;
  IF pg_temp.balance(c) <> 510 THEN RAISE EXCEPTION 'FAIL service_role_end_to_end: balance % expected 510', pg_temp.balance(c); END IF;
  IF (SELECT count(*) FROM public.gift_card_errors) <> 0 THEN
    RAISE EXCEPTION 'FAIL service_role_end_to_end: trigger logged an error as service_role: %',
      (SELECT error FROM public.gift_card_errors LIMIT 1);
  END IF;
  RAISE NOTICE 'PASS service_role_end_to_end';
END $$;

DO $$
BEGIN
  PERFORM pg_temp.reset();
  INSERT INTO public.bookings_ronneby (email, phone, booking_date, time_slot, adults, total_price, payment_method)
    VALUES ('g@example.se', '070', current_date, '10:00', 2, 400, 'giftcard');
  INSERT INTO public.bookings (email, phone, booking_date, time_slot, adults, total_price, payment_method)
    VALUES ('g@example.se', '070', current_date, '10:00', 2, 400, 'giftcard');
  IF (SELECT gift_card_amount FROM public.bookings_ronneby LIMIT 1) <> 0
     OR (SELECT gift_card_amount FROM public.bookings LIMIT 1) <> 0 THEN
    RAISE EXCEPTION 'FAIL payment_method_giftcard_allowed: gift_card_amount should default to 0';
  END IF;
  PERFORM pg_temp.expect_err('payment_method_giftcard_allowed',
    $q$INSERT INTO public.bookings_ronneby (email, phone, booking_date, time_slot, adults, total_price, payment_method)
       VALUES ('g@example.se', '070', current_date, '11:00', 2, 400, 'bogus')$q$, '23514');
  PERFORM pg_temp.expect_err('payment_method_giftcard_allowed',
    $q$INSERT INTO public.bookings (email, phone, booking_date, time_slot, adults, total_price, payment_method)
       VALUES ('g@example.se', '070', current_date, '11:00', 2, 400, 'bogus')$q$, '23514');
  RAISE NOTICE 'PASS payment_method_giftcard_allowed';
END $$;

-- Table-level rules the edge functions rely on.
DO $$
DECLARE c uuid;
BEGIN
  PERFORM pg_temp.reset();
  c := pg_temp.mk_card(500);
  PERFORM pg_temp.expect_err('table_constraints',
    $q$INSERT INTO public.gift_cards (code, status, initial_amount, balance, buyer_email, stripe_session_id)
       VALUES ('AAAABBBBCCCCDDDD', 'pending', 100, 0, 'a@b.se', 'cs_dup_code')$q$, '23505');   -- unique code
  PERFORM pg_temp.expect_err('table_constraints',
    $q$INSERT INTO public.gift_cards (status, initial_amount, balance, buyer_email, stripe_session_id)
       VALUES ('pending', 99, 0, 'a@b.se', 'cs_low')$q$, '23514');                              -- min 100
  PERFORM pg_temp.expect_err('table_constraints',
    $q$INSERT INTO public.gift_cards (status, initial_amount, balance, buyer_email, stripe_session_id)
       VALUES ('pending', 2001, 0, 'a@b.se', 'cs_high')$q$, '23514');                           -- max 2000
  PERFORM pg_temp.expect_err('table_constraints',
    $q$INSERT INTO public.gift_cards (status, initial_amount, balance, buyer_email, stripe_session_id)
       VALUES ('bogus', 100, 0, 'a@b.se', 'cs_status')$q$, '23514');
  PERFORM pg_temp.expect_err('table_constraints',
    $q$INSERT INTO public.gift_cards (status, initial_amount, balance, buyer_email, stripe_session_id, location)
       VALUES ('pending', 100, 0, 'a@b.se', 'cs_loc', 'solna')$q$, '23514');
  PERFORM pg_temp.expect_err('table_constraints',
    $q$INSERT INTO public.gift_cards (status, initial_amount, balance, buyer_email, stripe_session_id, language)
       VALUES ('pending', 100, 0, 'a@b.se', 'cs_lang', 'de')$q$, '23514');
  PERFORM pg_temp.expect_err('table_constraints',
    $q$INSERT INTO public.gift_cards (code, status, initial_amount, balance, buyer_email, stripe_session_id)
       VALUES ('SHORT', 'pending', 100, 0, 'a@b.se', 'cs_short')$q$, '23514');                  -- 16 chars
  PERFORM pg_temp.expect_err('table_constraints',
    $q$INSERT INTO public.gift_cards (status, initial_amount, balance, buyer_email, stripe_session_id)
       VALUES ('pending', 100, -1, 'a@b.se', 'cs_neg')$q$, '23514');
  PERFORM pg_temp.expect_err('table_constraints',
    format($q$INSERT INTO public.gift_card_transactions (gift_card_id, kind, amount) VALUES (%L, 'bogus', 1)$q$, c), '23514');
  -- null code is allowed (pending cards), more than once
  INSERT INTO public.gift_cards (status, initial_amount, balance, buyer_email, stripe_session_id)
    VALUES ('pending', 100, 0, 'a@b.se', 'cs_null1'), ('pending', 100, 0, 'a@b.se', 'cs_null2');
  -- stripe_session_id unique
  PERFORM pg_temp.expect_err('table_constraints',
    $q$INSERT INTO public.gift_cards (status, initial_amount, balance, buyer_email, stripe_session_id)
       VALUES ('pending', 100, 0, 'a@b.se', 'cs_null1')$q$, '23505');
  -- updated_at trigger
  UPDATE public.gift_cards SET updated_at = now() - interval '1 hour' WHERE id = c;   -- trigger must overwrite this
  IF (SELECT updated_at FROM public.gift_cards WHERE id = c) < now() - interval '1 minute' THEN
    RAISE EXCEPTION 'FAIL table_constraints: updated_at trigger did not fire';
  END IF;
  RAISE NOTICE 'PASS table_constraints';
END $$;
