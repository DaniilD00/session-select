import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  checkoutWithGiftCard,
  findOpenHoldsForCard,
  mapGiftCardRpcError,
  redeemGiftCard,
  releaseOpenHoldsForCard,
} from "./giftcardRedeem.ts";

// The module under test logs each step; keep the test output readable.
console.log = () => {};
console.error = () => {};

type Row = Record<string, unknown>;
type DbError = { message: string };
interface Op { table: string; mode: "select" | "insert" | "update"; payload?: unknown; filters: string[] }
interface RpcResult { data?: unknown; error?: DbError | null }

// In-memory stand-in for the supabase-js query builder. Filters (eq, in, is)
// really filter the rows, insert assigns ids, update patches matching rows, so
// the tests check the resulting table state rather than the exact query shape.
function fakeDb(
  tables: Record<string, Row[]>,
  opts: { rpc?: (name: string, args: Row) => RpcResult | Promise<RpcResult>; failOn?: (op: Op) => DbError | null } = {},
) {
  const ops: Op[] = [];
  const rpcCalls: { name: string; args: Row }[] = [];

  const from = (table: string) => {
    tables[table] ??= [];
    const op: Op = { table, mode: "select", filters: [] };
    const preds: ((r: Row) => boolean)[] = [];
    let returnRows = false;

    const run = (): { data: unknown; error: DbError | null } => {
      ops.push(op);
      const err = opts.failOn?.(op) ?? null;
      if (err) return { data: null, error: err };
      const matches = (r: Row) => preds.every((p) => p(r));
      if (op.mode === "insert") {
        const list = (Array.isArray(op.payload) ? op.payload : [op.payload]) as Row[];
        const inserted = list.map((r) => ({ id: crypto.randomUUID(), ...r }));
        tables[table].push(...inserted);
        return { data: returnRows ? inserted.map((r) => ({ ...r })) : null, error: null };
      }
      if (op.mode === "update") {
        const hit = tables[table].filter(matches);
        for (const r of hit) Object.assign(r, op.payload);
        return { data: returnRows ? hit.map((r) => ({ ...r })) : null, error: null };
      }
      return { data: tables[table].filter(matches).map((r) => ({ ...r })), error: null };
    };

    // deno-lint-ignore no-explicit-any
    const builder: any = {
      select: () => {
        returnRows = true;
        return builder;
      },
      insert: (payload: unknown) => {
        op.mode = "insert";
        op.payload = payload;
        return builder;
      },
      update: (payload: unknown) => {
        op.mode = "update";
        op.payload = payload;
        return builder;
      },
      eq: (col: string, val: unknown) => {
        op.filters.push(`${col}=${val}`);
        preds.push((r) => r[col] === val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        op.filters.push(`${col} in (${vals.join(",")})`);
        preds.push((r) => vals.includes(r[col]));
        return builder;
      },
      is: (col: string, val: null) => {
        op.filters.push(`${col} is ${val}`);
        preds.push((r) => (r[col] ?? null) === val);
        return builder;
      },
      maybeSingle: () => {
        const r = run();
        if (r.error) return Promise.resolve(r);
        const rows = r.data as Row[];
        return Promise.resolve({ data: rows[0] ?? null, error: null });
      },
      then: (resolve: (r: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve().then(run).then(resolve, reject),
    };
    return builder;
  };

  const rpc = async (name: string, args: Row) => {
    rpcCalls.push({ name, args });
    if (!opts.rpc) return { data: null, error: { message: "no rpc scripted" } };
    const r = await opts.rpc(name, args);
    return { data: r.data ?? null, error: r.error ?? null };
  };

  return { client: { from, rpc }, tables, ops, rpcCalls };
}

// Checkout sessions by id. expire() only works on an open session, like Stripe.
function fakeStripe(sessions: Record<string, { status: string; payment_status: string }>) {
  const expired: string[] = [];
  const client = {
    checkout: {
      sessions: {
        expire: (id: string) => {
          const s = sessions[id];
          if (!s || s.status !== "open") return Promise.reject(new Error(`session ${id} is not expirable`));
          s.status = "expired";
          expired.push(id);
          return Promise.resolve({ id, ...s });
        },
      },
    },
  };
  return { client, expired, sessions };
}

const CODE = "K7QM3XPD9FHTW2NC";
const CARD_ID = "card-1";

const tx = (booking_id: string, kind: string, amount: number, gift_card_id = CARD_ID) => ({
  id: crypto.randomUUID(),
  gift_card_id,
  booking_id,
  kind,
  amount,
});

const booking = (id: string, payment_status: string, stripe_session_id: string | null, extra: Row = {}) => ({
  id,
  payment_status,
  stripe_session_id,
  booking_group_id: null,
  is_group_primary: true,
  ...extra,
});

/* ---------------------------- mapGiftCardRpcError ---------------------------- */

Deno.test("mapGiftCardRpcError maps each RPC error code", () => {
  assertEquals(mapGiftCardRpcError("GIFT_CARD_NOT_FOUND"), "not_found");
  assertEquals(mapGiftCardRpcError("GIFT_CARD_INACTIVE"), "inactive");
  assertEquals(mapGiftCardRpcError("GIFT_CARD_EXPIRED"), "expired");
  assertEquals(mapGiftCardRpcError("GIFT_CARD_EMPTY"), "empty");
  assertEquals(mapGiftCardRpcError("GIFT_CARD_REMAINDER_TOO_SMALL"), "remainder_too_small");
});

Deno.test("mapGiftCardRpcError: anything else is unknown", () => {
  assertEquals(mapGiftCardRpcError("boom"), "unknown");
  assertEquals(mapGiftCardRpcError(undefined), "unknown");
  assertEquals(mapGiftCardRpcError(""), "unknown");
  assertEquals(mapGiftCardRpcError("GIFT_CARD_INVALID_PRICE"), "unknown");
});

/* ---------------------------- findOpenHoldsForCard ---------------------------- */

Deno.test("findOpenHoldsForCard: only pending bookings whose redeem was not refunded", async () => {
  const { client } = fakeDb({
    gift_card_transactions: [
      tx("A", "redeem", -300),
      tx("B", "redeem", -300),
      tx("C", "redeem", -300),
      tx("C", "refund", 300),
      tx("D", "redeem", -300, "other-card"),
    ],
    bookings_ronneby: [
      booking("A", "pending", "cs_A"),
      booking("B", "paid", "cs_B"),
      booking("C", "pending", "cs_C"),
      booking("D", "pending", "cs_D"),
    ],
  });
  assertEquals(await findOpenHoldsForCard(client, CARD_ID), [{ bookingId: "A", stripeSessionId: "cs_A" }]);
});

Deno.test("findOpenHoldsForCard: no redeems means no booking query", async () => {
  const { client, ops } = fakeDb({ gift_card_transactions: [tx("X", "redeem", -100, "other-card")] });
  assertEquals(await findOpenHoldsForCard(client, CARD_ID), []);
  assertEquals(ops.filter((o) => o.table === "bookings_ronneby").length, 0);
});

Deno.test("findOpenHoldsForCard: a DB error is thrown", async () => {
  const { client } = fakeDb({}, { failOn: () => ({ message: "db down" }) });
  await assertRejects(() => findOpenHoldsForCard(client, CARD_ID), Error, "db down");
});

/* -------------------------- releaseOpenHoldsForCard -------------------------- */

Deno.test("releaseOpenHoldsForCard: expires open sessions and cancels their rows, skips paid ones", async () => {
  const { client, tables } = fakeDb({
    gift_card_transactions: [tx("A", "redeem", -300), tx("E", "redeem", -300), tx("F", "redeem", -300)],
    bookings_ronneby: [
      // A: two-slot group on one open session
      booking("A", "pending", "cs_A", { booking_group_id: "gA" }),
      booking("A2", "pending", "cs_A", { booking_group_id: "gA", is_group_primary: false }),
      // E: session already completed (paid) -> expire throws -> left alone
      booking("E", "pending", "cs_E"),
      // F: two-slot group whose session was never stored
      booking("F", "pending", null, { booking_group_id: "gF" }),
      booking("F2", "pending", null, { booking_group_id: "gF", is_group_primary: false }),
      // someone else's booking that must not be touched
      booking("Z", "pending", null, { booking_group_id: "gZ" }),
    ],
  });
  const stripe = fakeStripe({
    cs_A: { status: "open", payment_status: "unpaid" },
    cs_E: { status: "complete", payment_status: "paid" },
  });

  const released = await releaseOpenHoldsForCard(client, stripe.client, CARD_ID);

  assertEquals(released, 2);
  assertEquals(stripe.expired, ["cs_A"]);
  const status = Object.fromEntries(tables.bookings_ronneby.map((r) => [r.id, r.payment_status]));
  assertEquals(status, { A: "cancelled", A2: "cancelled", E: "pending", F: "cancelled", F2: "cancelled", Z: "pending" });
});

Deno.test("releaseOpenHoldsForCard: a failing hold does not stop the others", async () => {
  const { client, tables } = fakeDb({
    gift_card_transactions: [tx("A", "redeem", -300), tx("B", "redeem", -300)],
    bookings_ronneby: [booking("A", "pending", "cs_gone"), booking("B", "pending", "cs_B")],
  });
  const stripe = fakeStripe({ cs_B: { status: "open", payment_status: "unpaid" } });
  assertEquals(await releaseOpenHoldsForCard(client, stripe.client, CARD_ID), 1);
  assertEquals(tables.bookings_ronneby.map((r) => r.payment_status), ["pending", "cancelled"]);
});

/* ------------------------------- redeemGiftCard ------------------------------ */

Deno.test("redeemGiftCard: normalizes the code and returns the deducted amount", async () => {
  const { client, rpcCalls } = fakeDb({}, { rpc: () => ({ data: 350 }) });
  const r = await redeemGiftCard(client, "k7qm-3xpd 9fht w2nc", 900, "booking-1");
  assertEquals(r, { ok: true, deducted: 350 });
  assertEquals(rpcCalls, [
    { name: "redeem_gift_card", args: { p_code: CODE, p_price: 900, p_booking_id: "booking-1" } },
  ]);
});

Deno.test("redeemGiftCard: RPC errors map to a reason", async () => {
  const { client } = fakeDb({}, { rpc: () => ({ error: { message: "GIFT_CARD_EXPIRED" } }) });
  assertEquals(await redeemGiftCard(client, CODE, 900, "b"), { ok: false, reason: "expired" });
});

Deno.test("redeemGiftCard: a thrown call or an odd result is unknown", async () => {
  const thrower = fakeDb({}, { rpc: () => Promise.reject(new Error("network")) });
  assertEquals(await redeemGiftCard(thrower.client, CODE, 900, "b"), { ok: false, reason: "unknown" });
  for (const data of [null, 0, -5, "350", 1.5, 901]) {
    const odd = fakeDb({}, { rpc: () => ({ data }) });
    assertEquals(await redeemGiftCard(odd.client, CODE, 900, "b"), { ok: false, reason: "unknown" }, `data=${data}`);
  }
});

/* ---------------------------- checkoutWithGiftCard --------------------------- */

const twoSlotRows = () => [
  { time_slot: "12:00", total_price: 900, payment_method: "card", payment_status: "pending", stripe_session_id: null, booking_group_id: "g1", is_group_primary: true },
  { time_slot: "12:30", total_price: 0, payment_method: "card", payment_status: "pending", stripe_session_id: null, booking_group_id: "g1", is_group_primary: false },
];

function checkoutHarness(opts: {
  deducted?: number;
  rpcError?: string;
  createSession?: (remaining: number, deducted: number) => Promise<{ id: string; url: string | null }>;
  failOn?: (op: Op) => DbError | null;
  rpcSideEffect?: () => void;
  tables?: Record<string, Row[]>;
  sessions?: Record<string, { status: string; payment_status: string }>;
} = {}) {
  const tables: Record<string, Row[]> = opts.tables ?? { gift_cards: [{ id: CARD_ID, code: CODE }] };
  const db = fakeDb(tables, {
    failOn: opts.failOn,
    rpc: () => {
      opts.rpcSideEffect?.();
      return opts.rpcError ? { error: { message: opts.rpcError } } : { data: opts.deducted ?? 900 };
    },
  });
  const stripe = fakeStripe(opts.sessions ?? {});
  const sessionCalls: [number, number][] = [];
  const confirmations: string[] = [];
  const run = () =>
    checkoutWithGiftCard({
      supabase: db.client,
      stripe: stripe.client,
      code: "k7qm-3xpd-9fht-w2nc",
      price: 900,
      rows: twoSlotRows(),
      createSession: (remaining, deducted) => {
        sessionCalls.push([remaining, deducted]);
        if (opts.createSession) return opts.createSession(remaining, deducted);
        stripe.sessions.cs_new = { status: "open", payment_status: "unpaid" };
        return Promise.resolve({ id: "cs_new", url: "https://checkout.stripe.test/cs_new" });
      },
      sendConfirmation: (bookingId) => {
        confirmations.push(bookingId);
        return Promise.resolve();
      },
    });
  const bookings = () => (db.tables.bookings_ronneby ?? []) as Row[];
  return { db, stripe, sessionCalls, confirmations, run, bookings };
}

Deno.test("checkout: fully covered booking is paid by gift card and confirmed without Stripe", async () => {
  const h = checkoutHarness({ deducted: 900 });
  const r = await h.run();
  const [primary, linked] = h.bookings();

  assertEquals(r, { kind: "confirmed", bookingId: primary.id as string });
  assertEquals(h.sessionCalls, []);
  assertEquals(h.confirmations, [primary.id]);
  assertEquals(h.db.rpcCalls[0].args, { p_code: CODE, p_price: 900, p_booking_id: primary.id });
  for (const row of [primary, linked]) {
    assertEquals(row.payment_status, "paid");
    assertEquals(row.payment_method, "giftcard");
    assertEquals(row.stripe_session_id, null);
  }
  assertEquals(primary.gift_card_amount, 900);
  assertEquals(linked.gift_card_amount, undefined);
});

Deno.test("checkout: partial cover creates a session for the rest and stores it on every row", async () => {
  const h = checkoutHarness({ deducted: 500 });
  const r = await h.run();
  const [primary, linked] = h.bookings();

  assertEquals(r, { kind: "checkout", bookingId: primary.id as string, sessionId: "cs_new", url: "https://checkout.stripe.test/cs_new" });
  assertEquals(h.sessionCalls, [[400, 500]]);
  assertEquals(h.confirmations, []);
  assertEquals(primary.gift_card_amount, 500);
  for (const row of [primary, linked]) {
    assertEquals(row.payment_status, "pending");
    assertEquals(row.payment_method, "card");
    assertEquals(row.stripe_session_id, "cs_new");
  }
});

Deno.test("checkout: rows are always inserted without a session id", async () => {
  const h = checkoutHarness({ deducted: 500 });
  await h.run();
  const insert = h.db.ops.find((o) => o.mode === "insert")!;
  for (const row of insert.payload as Row[]) assertEquals(row.stripe_session_id, null);
});

Deno.test("checkout: redeem failure cancels the rows and reports the reason", async () => {
  const h = checkoutHarness({ rpcError: "GIFT_CARD_EMPTY" });
  const r = await h.run();
  assertEquals(r, { kind: "invalid", reason: "empty" });
  assertEquals(h.bookings().map((b) => b.payment_status), ["cancelled", "cancelled"]);
  assertEquals(h.sessionCalls, []);
  assertEquals(h.confirmations, []);
});

Deno.test("checkout: a malformed code is refused before anything is written", async () => {
  const h = checkoutHarness();
  const r = await checkoutWithGiftCard({
    supabase: h.db.client,
    stripe: h.stripe.client,
    code: "ABC",
    price: 900,
    rows: twoSlotRows(),
    createSession: () => Promise.reject(new Error("unexpected")),
    sendConfirmation: () => Promise.reject(new Error("unexpected")),
  });
  assertEquals(r, { kind: "invalid", reason: "not_found" });
  assertEquals(h.db.ops.length, 0);
  assertEquals(h.db.rpcCalls.length, 0);
});

Deno.test("checkout: Stripe session creation failure cancels the rows", async () => {
  const h = checkoutHarness({ deducted: 500, createSession: () => Promise.reject(new Error("stripe down")) });
  await assertRejects(() => h.run(), Error);
  assertEquals(h.bookings().map((b) => b.payment_status), ["cancelled", "cancelled"]);
  assertEquals(h.bookings().map((b) => b.stripe_session_id), [null, null]);
  assertEquals(h.stripe.expired, []);
});

Deno.test("checkout: session update that misses a row expires the session and cancels the rows", async () => {
  const h = checkoutHarness({
    deducted: 500,
    createSession: () => {
      // A concurrent request released this hold while Stripe was busy.
      h.bookings()[1].payment_status = "cancelled";
      h.stripe.sessions.cs_new = { status: "open", payment_status: "unpaid" };
      return Promise.resolve({ id: "cs_new", url: "https://checkout.stripe.test/cs_new" });
    },
  });
  await assertRejects(() => h.run(), Error);
  assertEquals(h.stripe.expired, ["cs_new"]);
  assertEquals(h.bookings().map((b) => b.payment_status), ["cancelled", "cancelled"]);
});

Deno.test("checkout: session update DB error expires the session and cancels the rows", async () => {
  const h = checkoutHarness({
    deducted: 500,
    failOn: (op) =>
      op.mode === "update" && (op.payload as Row).stripe_session_id === "cs_new" ? { message: "db down" } : null,
  });
  await assertRejects(() => h.run(), Error);
  assertEquals(h.stripe.expired, ["cs_new"]);
  assertEquals(h.bookings().map((b) => b.payment_status), ["cancelled", "cancelled"]);
});

Deno.test("checkout: gift_card_amount update failure cancels the rows", async () => {
  const h = checkoutHarness({
    deducted: 500,
    failOn: (op) => (op.mode === "update" && "gift_card_amount" in (op.payload as Row) ? { message: "db down" } : null),
  });
  await assertRejects(() => h.run(), Error);
  assertEquals(h.bookings().map((b) => b.payment_status), ["cancelled", "cancelled"]);
  assertEquals(h.sessionCalls, []);
});

Deno.test("checkout: fully covered rows cancelled concurrently are not confirmed", async () => {
  const h = checkoutHarness({
    deducted: 900,
    rpcSideEffect: () => {
      for (const b of h.bookings()) b.payment_status = "cancelled";
    },
  });
  await assertRejects(() => h.run(), Error);
  assertEquals(h.bookings().map((b) => b.payment_status), ["cancelled", "cancelled"]);
  assertEquals(h.confirmations, []);
});

Deno.test("checkout: a guest's earlier abandoned hold on the card is released first", async () => {
  const h = checkoutHarness({
    deducted: 900,
    tables: {
      gift_cards: [{ id: CARD_ID, code: CODE }],
      gift_card_transactions: [tx("old", "redeem", -900)],
      bookings_ronneby: [booking("old", "pending", "cs_old")],
    },
    sessions: { cs_old: { status: "open", payment_status: "unpaid" } },
  });
  const r = await h.run();
  assertEquals(r.kind, "confirmed");
  assertEquals(h.stripe.expired, ["cs_old"]);
  const old = h.bookings().find((b) => b.id === "old")!;
  assertEquals(old.payment_status, "cancelled");
  // released before the new rows were inserted and redeemed
  const cancelIdx = h.db.ops.findIndex((o) => o.mode === "update" && (o.payload as Row).payment_status === "cancelled");
  const insertIdx = h.db.ops.findIndex((o) => o.mode === "insert");
  assert(cancelIdx >= 0 && cancelIdx < insertIdx);
});

Deno.test("checkout: failing to look up earlier holds does not block the booking", async () => {
  const h = checkoutHarness({
    deducted: 500,
    failOn: (op) => (op.table === "gift_card_transactions" ? { message: "db down" } : null),
  });
  const r = await h.run();
  assertEquals(r.kind, "checkout");
});

Deno.test("checkout: a code with no card skips the release step and lets redeem refuse it", async () => {
  const h = checkoutHarness({ tables: { gift_cards: [] }, rpcError: "GIFT_CARD_NOT_FOUND" });
  const r = await h.run();
  assertEquals(r, { kind: "invalid", reason: "not_found" });
  assertEquals(h.db.ops.filter((o) => o.table === "gift_card_transactions").length, 0);
});
