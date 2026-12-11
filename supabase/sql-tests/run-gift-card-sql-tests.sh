#!/usr/bin/env bash
# Runs the gift card migration + SQL tests against a throwaway Postgres 15
# container. Needs Docker. No local psql required.
#
#   bash supabase/sql-tests/run-gift-card-sql-tests.sh
#
# These SQL files are DESTRUCTIVE (they truncate gift card tables, delete all
# bookings and replace functions). They live in supabase/sql-tests, outside the
# folder that `supabase test db` reads, so it never picks them up, and each file
# refuses to run unless giftcard.tests=on is set. Only this script sets it,
# and only against the throwaway container. Never point them at a real database.

set -euo pipefail
export MSYS_NO_PATHCONV=1   # keep Git Bash from rewriting /paths passed to docker

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATION="$DIR/../migrations/20261211120000_add_gift_cards.sql"
NAME=rpg-giftcard-pg
TMP="$(mktemp -d)"

cleanup() {
  docker stop "$NAME" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

# Run a SQL file through psql inside the container (stdin, so no path mapping).
# Sets giftcard.tests=on, which the destructive test files require.
psql_file() {
  local file="$1" min_messages="${2:-notice}"
  docker exec -i -e PGOPTIONS="-c client_min_messages=$min_messages -c giftcard.tests=on" "$NAME" \
    psql -U postgres -v ON_ERROR_STOP=1 -q -f - < "$file"
}

# Guard check: running a destructive file WITHOUT giftcard.tests=on must fail
# with the guard's message. Anything else (it ran, or failed differently) is a failure.
expect_guard_refuses() {
  local file="$1" out
  if out="$(docker exec -i -e PGOPTIONS="-c client_min_messages=warning" "$NAME" \
      psql -U postgres -v ON_ERROR_STOP=1 -q -f - < "$file" 2>&1)"; then
    echo "FAIL guard: $(basename "$file") ran without giftcard.tests=on" >&2
    exit 1
  fi
  if ! grep -q "REFUSING TO RUN" <<<"$out"; then
    echo "FAIL guard: $(basename "$file") failed, but not with the guard message:" >&2
    echo "$out" >&2
    exit 1
  fi
  echo "  PASS guard refuses $(basename "$file") without giftcard.tests=on"
}

# Run SQL from stdin, tuples only.
psql_stdin() {
  docker exec -i "$NAME" psql -U postgres -v ON_ERROR_STOP=1 -q -At -f -
}

docker stop "$NAME" >/dev/null 2>&1 || true   # leftover from an aborted run
# No -p mapping: everything goes through docker exec (host port 55432 is in a Windows-reserved range).
docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=pg postgres:15-alpine >/dev/null

# Probe over TCP: during first boot the init server listens on the socket only,
# then restarts. TCP answers only once the real server is up.
echo "Waiting for postgres..."
for i in $(seq 1 60); do
  if docker exec "$NAME" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  if [ "$i" = 60 ]; then echo "postgres did not start" >&2; exit 1; fi
  sleep 1
done

echo "== guard: destructive files refuse to run without giftcard.tests=on"
expect_guard_refuses "$DIR/gift_cards_stub_schema.sql"

echo "== stub schema"
psql_file "$DIR/gift_cards_stub_schema.sql" warning

echo "== migration (run 1)"
psql_file "$MIGRATION" warning
echo "== migration (run 2, idempotency)"
psql_file "$MIGRATION" warning

echo "== guard (test file, schema in place)"
expect_guard_refuses "$DIR/gift_cards_test.sql"

echo "== SQL tests"
# psql prints each RAISE NOTICE as "psql:<stdin>:LINE: NOTICE:  PASS name"; strip the prefix.
strip_prefix() { sed -E 's/^psql:<stdin>:[0-9]+: (NOTICE|ERROR):  /  /'; }
if ! psql_file "$DIR/gift_cards_test.sql" notice >"$TMP/tests.out" 2>&1; then
  strip_prefix <"$TMP/tests.out" >&2
  echo "SQL tests FAILED" >&2
  exit 1
fi
strip_prefix <"$TMP/tests.out"

echo "== concurrency: two sessions redeem 400 from a 500 card"
psql_stdin <<'SQL'
TRUNCATE gift_card_transactions, gift_card_errors, gift_cards CASCADE;
INSERT INTO gift_cards (code, status, initial_amount, balance, buyer_email, stripe_session_id, activated_at, expires_at)
VALUES ('CONCURRENT000000', 'active', 500, 500, 'c@c.se', 'cs_concurrent', now(), now() + interval '1 day');
SQL

session() {
  printf "BEGIN;\nSELECT 'RESULT:' || redeem_gift_card('CONCURRENT000000', 400, gen_random_uuid());\nSELECT pg_sleep(2);\nCOMMIT;\n" \
    | docker exec -i "$NAME" psql -U postgres -v ON_ERROR_STOP=1 -q -At -f - >"$TMP/$1.out" 2>"$TMP/$1.err" || true
}
session s1 &
session s2 &
wait

RESULTS="$(cat "$TMP"/s1.out "$TMP"/s2.out | grep -o 'RESULT:[0-9]*' | sed 's/RESULT://' | sort -n | paste -sd, -)"
FINAL="$(echo "SELECT balance || '/' || (SELECT coalesce(sum(amount),0) FROM gift_card_transactions) FROM gift_cards WHERE code='CONCURRENT000000';" | psql_stdin)"
echo "  amounts returned: $RESULTS   balance/ledger-sum: $FINAL"
if [ "$RESULTS" != "100,400" ] || [ "$FINAL" != "0/-500" ]; then
  echo "FAIL concurrency: expected amounts 100,400 and balance/ledger-sum 0/-500" >&2
  cat "$TMP"/s1.err "$TMP"/s2.err >&2
  exit 1
fi
echo "  PASS concurrency"

echo "ALL GIFT CARD SQL TESTS PASSED"
