import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { activateGiftCardFromSession, stripeId, voidGiftCardByPaymentIntent } from "./giftcardActivation.ts";

// The module under test logs each step; keep the test output readable.
console.log = () => {};

type Result = { data?: unknown; error?: { code?: string; message: string } | null };
interface Call { mode: "select" | "update"; payload?: Record<string, unknown>; filters: string[] }

// Minimal stand-in for the supabase-js query builder: records each query and
// answers from a script, in order, separately for selects and updates.
function fakeSupabase(script: { selects?: Result[]; updates?: Result[] }) {
  const calls: Call[] = [];
  const selects = [...(script.selects ?? [])];
  const updates = [...(script.updates ?? [])];
  const from = (_table: string) => {
    const call: Call = { mode: "select", filters: [] };
    calls.push(call);
    const next = (): Promise<Result> => {
      const r = (call.mode === "update" ? updates : selects).shift();
      if (!r) throw new Error(`unscripted ${call.mode}`);
      return Promise.resolve({ data: r.data ?? null, error: r.error ?? null });
    };
    const builder = {
      select: (_cols?: string) => builder,
      update: (payload: Record<string, unknown>) => {
        call.mode = "update";
        call.payload = payload;
        return builder;
      },
      eq: (col: string, val: unknown) => {
        call.filters.push(`${col}=${val}`);
        return builder;
      },
      neq: (col: string, val: unknown) => {
        call.filters.push(`${col}<>${val}`);
        return builder;
      },
      maybeSingle: () => next(),
      then: (resolve: (r: Result) => unknown, reject: (e: unknown) => unknown) => next().then(resolve, reject),
    };
    return builder;
  };
  return { client: { from }, calls };
}

const paidSession = { id: "cs_test_1", payment_status: "paid", payment_intent: { id: "pi_1" } };

Deno.test("stripeId handles string, object and null", () => {
  assertEquals(stripeId("pi_1"), "pi_1");
  assertEquals(stripeId({ id: "pi_2" }), "pi_2");
  assertEquals(stripeId(null), null);
});

Deno.test("activate: unpaid session touches nothing", async () => {
  const { client, calls } = fakeSupabase({});
  const r = await activateGiftCardFromSession(client, { ...paidSession, payment_status: "unpaid" });
  assertEquals(r, null);
  assertEquals(calls.length, 0);
});

Deno.test("activate: no pending card for the session returns null", async () => {
  const { client, calls } = fakeSupabase({ selects: [{ data: null }] });
  assertEquals(await activateGiftCardFromSession(client, paidSession), null);
  assertEquals(calls.length, 1); // no update attempted
});

Deno.test("activate: conditional update with code, balance, expiry and payment intent", async () => {
  const row = { id: "card-1", status: "active" };
  const { client, calls } = fakeSupabase({ selects: [{ data: { id: "card-1", initial_amount: 500 } }], updates: [{ data: row }] });
  const r = await activateGiftCardFromSession(client, paidSession);
  assertEquals(r?.id, row.id);

  const update = calls.find((c) => c.mode === "update")!;
  assertEquals(update.filters, ["stripe_session_id=cs_test_1", "status=pending"]);
  assertEquals(update.payload!.status, "active");
  assertEquals(update.payload!.balance, 500);
  assertEquals(update.payload!.stripe_payment_intent_id, "pi_1");
  assert(/^[2-9A-HJKMNP-Z]{16}$/.test(update.payload!.code as string));
  assert(new Date(update.payload!.expires_at as string).getTime() > new Date(update.payload!.activated_at as string).getTime());
});

Deno.test("activate: payment_intent as a plain string", async () => {
  const { client, calls } = fakeSupabase({ selects: [{ data: { id: "c", initial_amount: 100 } }], updates: [{ data: { id: "c" } }] });
  await activateGiftCardFromSession(client, { ...paidSession, payment_intent: "pi_str" });
  assertEquals(calls.find((c) => c.mode === "update")!.payload!.stripe_payment_intent_id, "pi_str");
});

Deno.test("activate: lost the race (row no longer pending) returns null", async () => {
  const { client } = fakeSupabase({ selects: [{ data: { id: "c", initial_amount: 100 } }], updates: [{ data: null }] });
  assertEquals(await activateGiftCardFromSession(client, paidSession), null);
});

Deno.test("activate: code collision retries with a new code", async () => {
  const collision = { error: { code: "23505", message: "duplicate key" } };
  const { client, calls } = fakeSupabase({
    selects: [{ data: { id: "c", initial_amount: 250 } }],
    updates: [collision, collision, { data: { id: "c" } }],
  });
  const r = await activateGiftCardFromSession(client, paidSession);
  assertEquals(r?.id, "c");
  const codes = calls.filter((c) => c.mode === "update").map((c) => c.payload!.code);
  assertEquals(codes.length, 3);
  assertEquals(new Set(codes).size, 3);
});

Deno.test("activate: gives up after 5 collisions", async () => {
  const collision = { error: { code: "23505", message: "duplicate key" } };
  const { client, calls } = fakeSupabase({
    selects: [{ data: { id: "c", initial_amount: 250 } }],
    updates: [collision, collision, collision, collision, collision],
  });
  await assertRejects(() => activateGiftCardFromSession(client, paidSession), Error, "No unique gift card code");
  assertEquals(calls.filter((c) => c.mode === "update").length, 5);
});

Deno.test("activate: other DB errors are thrown, not retried", async () => {
  const { client, calls } = fakeSupabase({
    selects: [{ data: { id: "c", initial_amount: 250 } }],
    updates: [{ error: { code: "08006", message: "connection failure" } }],
  });
  await assertRejects(() => activateGiftCardFromSession(client, paidSession), Error, "connection failure");
  assertEquals(calls.filter((c) => c.mode === "update").length, 1);
});

Deno.test("void: voids the card of the payment intent, never touches already void ones", async () => {
  const { client, calls } = fakeSupabase({ updates: [{ data: [{ id: "c" }] }] });
  assertEquals(await voidGiftCardByPaymentIntent(client, "pi_1", "charge.refunded"), true);
  assertEquals(calls[0].filters, ["stripe_payment_intent_id=pi_1", "status<>void"]);
  assertEquals(calls[0].payload, { status: "void" });
});

Deno.test("void: false when no card matches", async () => {
  const { client } = fakeSupabase({ updates: [{ data: [] }] });
  assertEquals(await voidGiftCardByPaymentIntent(client, "pi_booking", "charge.refunded"), false);
});

Deno.test("void: DB error is thrown", async () => {
  const { client } = fakeSupabase({ updates: [{ error: { message: "boom" } }] });
  await assertRejects(() => voidGiftCardByPaymentIntent(client, "pi_1", "charge.refunded"), Error, "boom");
});
