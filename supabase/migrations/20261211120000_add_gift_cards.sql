-- =====================================================================
-- Gift cards (presentkort), Ronneby only. See
-- docs/superpowers/specs/2026-12-11-gift-cards-design.md (§1 data model,
-- §2 balance changes).
--
--   1. gift_cards, gift_card_transactions (append-only ledger) and
--      gift_card_errors (trigger failure log). RLS on, no policies, no
--      anon/authenticated access: only the service role (edge functions).
--   2. bookings / bookings_ronneby: gift_card_amount column and 'giftcard'
--      as a payment_method.
--   3. redeem_gift_card, refund_gift_card_for_booking, adjust_gift_card:
--      the only code that changes a balance. They lock the card row, so
--      concurrent redemptions cannot overspend it.
--   4. Trigger on bookings_ronneby.payment_status that gives the card money
--      back when an unpaid (pending) checkout is cancelled or fails.
--
-- Idempotent: safe to run more than once. Does not need pg_cron.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.gift_cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- normalized: 16 chars, upper-case, no dashes. Null until paid.
  code varchar(16) UNIQUE
    CHECK (code IS NULL OR char_length(code) = 16),
  status varchar(10) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'void')),
  initial_amount integer NOT NULL
    CHECK (initial_amount BETWEEN 100 AND 2000),
  -- No upper bound on purpose: manual adjustments plus a later refund can
  -- legitimately exceed initial_amount, and a CHECK failure in the refund
  -- trigger would abort unrelated bulk releases.
  balance integer NOT NULL DEFAULT 0
    CHECK (balance >= 0),
  location varchar(20) NOT NULL DEFAULT 'ronneby'
    CHECK (location = 'ronneby'),
  buyer_email varchar(255) NOT NULL,
  recipient_name varchar(40),
  sender_name varchar(40),
  message varchar(200),
  language varchar(2) NOT NULL DEFAULT 'sv'
    CHECK (language IN ('sv', 'en')),
  stripe_session_id varchar(255) NOT NULL UNIQUE,
  stripe_payment_intent_id varchar(255),
  activated_at timestamptz,
  expires_at timestamptz,
  email_claimed_at timestamptz,
  email_sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gift_cards_buyer_email ON public.gift_cards (buyer_email);
CREATE INDEX IF NOT EXISTS idx_gift_cards_status_created ON public.gift_cards (status, created_at DESC);

DROP TRIGGER IF EXISTS update_gift_cards_updated_at ON public.gift_cards;
CREATE TRIGGER update_gift_cards_updated_at
  BEFORE UPDATE ON public.gift_cards
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TABLE IF NOT EXISTS public.gift_card_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gift_card_id uuid NOT NULL REFERENCES public.gift_cards(id),
  kind varchar(10) NOT NULL
    CHECK (kind IN ('redeem', 'refund', 'adjust')),
  -- negative for redeem, positive for refund, either sign for adjust
  amount integer NOT NULL,
  -- primary row of the booking in bookings_ronneby (no FK: the ledger outlives bookings)
  booking_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  note text
);

CREATE INDEX IF NOT EXISTS idx_gift_card_transactions_card
  ON public.gift_card_transactions (gift_card_id, created_at DESC);

-- One redeem and one refund per booking: makes both idempotent.
CREATE UNIQUE INDEX IF NOT EXISTS gift_card_tx_one_redeem_per_booking
  ON public.gift_card_transactions (booking_id) WHERE kind = 'redeem';
CREATE UNIQUE INDEX IF NOT EXISTS gift_card_tx_one_refund_per_booking
  ON public.gift_card_transactions (booking_id) WHERE kind = 'refund';

-- Failures swallowed by the booking status trigger, for staff to look at.
CREATE TABLE IF NOT EXISTS public.gift_card_errors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id uuid,
  context text NOT NULL,
  error text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Lock the tables down: service role only. Codes are stored in plain text
-- (staff must be able to look them up and resend them), so nothing here may
-- be readable with the anon key.
ALTER TABLE public.gift_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gift_card_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gift_card_errors ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.gift_cards FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.gift_card_transactions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.gift_card_errors FROM PUBLIC, anon, authenticated;

GRANT ALL ON public.gift_cards TO service_role;
GRANT ALL ON public.gift_card_transactions TO service_role;
GRANT ALL ON public.gift_card_errors TO service_role;

-- ---------------------------------------------------------------------
-- 2. Booking tables
-- ---------------------------------------------------------------------
-- total_price keeps meaning "what the session costs after promo"; the Stripe
-- charge is total_price - gift_card_amount.

ALTER TABLE public.bookings ADD COLUMN IF NOT EXISTS gift_card_amount integer NOT NULL DEFAULT 0;
ALTER TABLE public.bookings_ronneby ADD COLUMN IF NOT EXISTS gift_card_amount integer NOT NULL DEFAULT 0;

-- bookings_ronneby has the same constraint names as bookings (it was created
-- with LIKE ... INCLUDING ALL), see 20260813120000_add_duration_and_group_bookings.sql.
ALTER TABLE public.bookings DROP CONSTRAINT IF EXISTS bookings_payment_method_check;
ALTER TABLE public.bookings ADD CONSTRAINT bookings_payment_method_check
  CHECK (payment_method IN ('card', 'swish', 'klarna', 'admin', 'cash', 'invoice', 'other', 'on-site', 'giftcard'));

ALTER TABLE public.bookings_ronneby DROP CONSTRAINT IF EXISTS bookings_payment_method_check;
ALTER TABLE public.bookings_ronneby ADD CONSTRAINT bookings_payment_method_check
  CHECK (payment_method IN ('card', 'swish', 'klarna', 'admin', 'cash', 'invoice', 'other', 'on-site', 'giftcard'));

-- ---------------------------------------------------------------------
-- 3. Balance functions
-- ---------------------------------------------------------------------
-- Callers (edge functions) match on the exception message, so keep the
-- GIFT_CARD_* strings exactly as they are.

-- p_code must already be normalized (upper-case, no dashes).
-- Returns the amount deducted: min(balance, price), except that the card never
-- leaves a remainder of 1-2 kr to pay (Stripe's minimum charge is 3 kr).
CREATE OR REPLACE FUNCTION public.redeem_gift_card(p_code text, p_price integer, p_booking_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_card public.gift_cards%ROWTYPE;
  v_deducted integer;
  v_remainder integer;
BEGIN
  IF p_price IS NULL OR p_price <= 0 THEN
    RAISE EXCEPTION 'GIFT_CARD_INVALID_PRICE';
  END IF;

  SELECT * INTO v_card FROM public.gift_cards WHERE code = p_code FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'GIFT_CARD_NOT_FOUND';
  END IF;
  IF v_card.status <> 'active' THEN
    RAISE EXCEPTION 'GIFT_CARD_INACTIVE';
  END IF;
  IF v_card.expires_at IS NOT NULL AND v_card.expires_at <= now() THEN
    RAISE EXCEPTION 'GIFT_CARD_EXPIRED';
  END IF;
  IF v_card.balance <= 0 THEN
    RAISE EXCEPTION 'GIFT_CARD_EMPTY';
  END IF;

  v_deducted := least(v_card.balance, p_price);
  v_remainder := p_price - v_deducted;
  IF v_remainder > 0 AND v_remainder < 3 THEN
    v_deducted := p_price - 3;
    IF v_deducted <= 0 THEN
      RAISE EXCEPTION 'GIFT_CARD_REMAINDER_TOO_SMALL';
    END IF;
  END IF;

  UPDATE public.gift_cards SET balance = balance - v_deducted WHERE id = v_card.id;
  INSERT INTO public.gift_card_transactions (gift_card_id, kind, amount, booking_id)
    VALUES (v_card.id, 'redeem', -v_deducted, p_booking_id);

  RETURN v_deducted;
END;
$$;

-- Gives back what a booking redeemed. Returns the refunded amount, or 0 when
-- there is nothing to refund (never redeemed, or already refunded).
-- Allowed on expired and void cards: the money returns, it just cannot be spent.
CREATE OR REPLACE FUNCTION public.refund_gift_card_for_booking(p_booking_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_redeem public.gift_card_transactions%ROWTYPE;
  v_amount integer;
BEGIN
  SELECT * INTO v_redeem
    FROM public.gift_card_transactions
    WHERE booking_id = p_booking_id AND kind = 'redeem';
  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  -- Lock the card before looking for an earlier refund, so two concurrent
  -- refunds for the same booking serialize and the second one sees the first.
  PERFORM 1 FROM public.gift_cards WHERE id = v_redeem.gift_card_id FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM public.gift_card_transactions
    WHERE booking_id = p_booking_id AND kind = 'refund'
  ) THEN
    RETURN 0;
  END IF;

  v_amount := -v_redeem.amount;
  UPDATE public.gift_cards SET balance = balance + v_amount WHERE id = v_redeem.gift_card_id;
  INSERT INTO public.gift_card_transactions (gift_card_id, kind, amount, booking_id)
    VALUES (v_redeem.gift_card_id, 'refund', v_amount, p_booking_id);

  RETURN v_amount;
END;
$$;

-- Manual correction by staff (admin panel). Positive adds, negative deducts.
-- Works on active cards including expired ones; rejects pending and void.
-- Returns the new balance.
CREATE OR REPLACE FUNCTION public.adjust_gift_card(
  p_card_id uuid,
  p_amount integer,
  p_note text,
  p_booking_id uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_card public.gift_cards%ROWTYPE;
  v_new_balance integer;
BEGIN
  SELECT * INTO v_card FROM public.gift_cards WHERE id = p_card_id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'GIFT_CARD_NOT_FOUND';
  END IF;
  IF v_card.status <> 'active' THEN
    RAISE EXCEPTION 'GIFT_CARD_INACTIVE';
  END IF;
  IF p_note IS NULL OR btrim(p_note) = '' THEN
    RAISE EXCEPTION 'GIFT_CARD_NOTE_REQUIRED';
  END IF;
  IF p_amount IS NULL OR p_amount = 0 THEN
    RAISE EXCEPTION 'GIFT_CARD_ZERO_AMOUNT';
  END IF;

  v_new_balance := v_card.balance + p_amount;
  IF v_new_balance < 0 THEN
    RAISE EXCEPTION 'GIFT_CARD_NEGATIVE_BALANCE';
  END IF;

  UPDATE public.gift_cards SET balance = v_new_balance WHERE id = v_card.id;
  INSERT INTO public.gift_card_transactions (gift_card_id, kind, amount, booking_id, note)
    VALUES (v_card.id, 'adjust', p_amount, p_booking_id, btrim(p_note));

  RETURN v_new_balance;
END;
$$;

-- ---------------------------------------------------------------------
-- 4. Booking status trigger
-- ---------------------------------------------------------------------
--   pending -> cancelled/failed : abandoned checkout, give the card its money back.
--   paid    -> cancelled        : nothing; staff restore money by hand (adjust).
--   cancelled/failed -> paid    : the guest paid after all. If the card was
--       refunded for this booking, deduct that amount again (capped at the
--       current balance; any shortfall goes to gift_card_errors).
-- Whatever happens in here must never block the booking UPDATE (bulk release
-- of stale bookings), so every failure is logged and swallowed.
CREATE OR REPLACE FUNCTION public.gift_card_booking_status_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_refund public.gift_card_transactions%ROWTYPE;
  v_balance integer;
  v_amount integer;
BEGIN
  IF OLD.payment_status IS NOT DISTINCT FROM NEW.payment_status THEN
    RETURN NEW;
  END IF;

  BEGIN
    IF OLD.payment_status = 'pending' AND NEW.payment_status IN ('cancelled', 'failed') THEN
      PERFORM public.refund_gift_card_for_booking(NEW.id);

    ELSIF OLD.payment_status IN ('cancelled', 'failed') AND NEW.payment_status = 'paid' THEN
      SELECT * INTO v_refund
        FROM public.gift_card_transactions
        WHERE booking_id = NEW.id AND kind = 'refund';

      -- Only once per booking: a later cancelled -> paid flip must not deduct again.
      IF FOUND AND NOT EXISTS (
        SELECT 1 FROM public.gift_card_transactions
        WHERE booking_id = NEW.id AND kind = 'adjust' AND note = 'auto: booking paid after release'
      ) THEN
        SELECT balance INTO v_balance
          FROM public.gift_cards WHERE id = v_refund.gift_card_id FOR UPDATE;
        v_amount := least(v_refund.amount, v_balance);

        IF v_amount > 0 THEN
          UPDATE public.gift_cards SET balance = balance - v_amount WHERE id = v_refund.gift_card_id;
          INSERT INTO public.gift_card_transactions (gift_card_id, kind, amount, booking_id, note)
            VALUES (v_refund.gift_card_id, 'adjust', -v_amount, NEW.id, 'auto: booking paid after release');
        END IF;

        IF v_amount < v_refund.amount THEN
          INSERT INTO public.gift_card_errors (booking_id, context, error)
            VALUES (
              NEW.id,
              'rededuct_shortfall',
              format('Booking paid after its gift card refund, but card %s only had %s kr left of %s kr: shortfall %s kr',
                     v_refund.gift_card_id, v_amount, v_refund.amount, v_refund.amount - v_amount)
            );
        END IF;
      END IF;
    END IF;
  EXCEPTION WHEN others THEN
    BEGIN
      INSERT INTO public.gift_card_errors (booking_id, context, error)
        VALUES (
          NEW.id,
          format('booking_status_change %s -> %s', OLD.payment_status, NEW.payment_status),
          SQLERRM || ' [' || SQLSTATE || ']'
        );
    EXCEPTION WHEN others THEN
      NULL; -- even logging failed: still never block the booking update
    END;
  END;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS gift_card_booking_status_change_trg ON public.bookings_ronneby;
CREATE TRIGGER gift_card_booking_status_change_trg
  AFTER UPDATE OF payment_status ON public.bookings_ronneby
  FOR EACH ROW EXECUTE FUNCTION public.gift_card_booking_status_change();

-- ---------------------------------------------------------------------
-- 5. Function privileges: service role only
-- ---------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION public.redeem_gift_card(text, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.redeem_gift_card(text, integer, uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.refund_gift_card_for_booking(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refund_gift_card_for_booking(uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.adjust_gift_card(uuid, integer, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_gift_card(uuid, integer, text, uuid) TO service_role;

REVOKE EXECUTE ON FUNCTION public.gift_card_booking_status_change() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gift_card_booking_status_change() TO service_role;
