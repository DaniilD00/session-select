import { assert, assertEquals } from "jsr:@std/assert@1";
import { adjustErrorMessage, applyListFilters, buildSearchOr, isGiftCardFilter, PAGE_SIZE } from "./query.ts";
import type { GiftCardFilter } from "./query.ts";

Deno.test("empty → null", () => assertEquals(buildSearchOr("  "), null));

Deno.test("non-string → null", () => assertEquals(buildSearchOr(undefined as unknown as string), null));

Deno.test("only stripped chars → null", () => assertEquals(buildSearchOr(",()%*"), null));

Deno.test("email/name search has no code clause", () =>
  assertEquals(
    buildSearchOr("anna@x.se"),
    "buyer_email.ilike.*anna@x.se*,recipient_name.ilike.*anna@x.se*,sender_name.ilike.*anna@x.se*",
  ));

Deno.test("code-like search adds code match on normalized value", () =>
  assertEquals(
    buildSearchOr("w2nc"),
    "buyer_email.ilike.*w2nc*,recipient_name.ilike.*w2nc*,sender_name.ilike.*w2nc*,code.ilike.*W2NC*",
  ));

Deno.test("full dashed code", () =>
  assert(buildSearchOr("K7QM-3XPD-9FHT-W2NC")!.endsWith("code.ilike.*K7QM3XPD9FHTW2NC*")));

Deno.test("spaced code is also a code match", () =>
  assert(buildSearchOr("k7qm 3xpd")!.endsWith("code.ilike.*K7QM3XPD*")));

Deno.test("3 chars is too short for a code match", () =>
  assertEquals(buildSearchOr("abc")!.includes("code.ilike"), false));

Deno.test("17 chars is too long for a code match", () =>
  assertEquals(buildSearchOr("ABCDEFGHJKMNPQRST")!.includes("code.ilike"), false));

Deno.test("injection chars stripped", () => assertEquals(buildSearchOr("a,b(c)")!.includes("," + "b("), false));

Deno.test("injection: result has exactly the expected clauses", () => {
  const out = buildSearchOr("x),status.eq.void,(y")!;
  assertEquals(out.split(",").length, 3 + (out.includes("code.ilike") ? 1 : 0));
  assertEquals(out.includes("status"), true); // letters survive, syntax does not
  assertEquals(/[()]/.test(out), false);
  assertEquals(out.includes("%"), false);
});

Deno.test("leading/trailing whitespace trimmed", () =>
  assertEquals(
    buildSearchOr("  ann  "),
    "buyer_email.ilike.*ann*,recipient_name.ilike.*ann*,sender_name.ilike.*ann*",
  ));

Deno.test("PAGE_SIZE is 25", () => assertEquals(PAGE_SIZE, 25));

Deno.test("adjust errors map to Swedish", () => {
  assertEquals(adjustErrorMessage("GIFT_CARD_NOT_FOUND"), "Presentkortet hittades inte");
  assertEquals(adjustErrorMessage("GIFT_CARD_INACTIVE"), "Presentkortet är inte aktivt");
  assertEquals(adjustErrorMessage("GIFT_CARD_NOTE_REQUIRED"), "Ange en anteckning");
  assertEquals(adjustErrorMessage("GIFT_CARD_NEGATIVE_BALANCE"), "Saldot kan inte bli negativt");
  assertEquals(adjustErrorMessage("GIFT_CARD_ZERO_AMOUNT"), "Ange ett belopp");
});

Deno.test("unknown adjust error → null", () => {
  assertEquals(adjustErrorMessage("deadlock detected"), null);
  assertEquals(adjustErrorMessage(undefined), null);
  assertEquals(adjustErrorMessage(""), null);
});

Deno.test("isGiftCardFilter", () => {
  for (const f of ["active", "expired", "empty", "all"]) assertEquals(isGiftCardFilter(f), true);
  for (const f of ["pending", "void", "", undefined, 3]) assertEquals(isGiftCardFilter(f), false);
});

// Records the filter calls applyListFilters makes.
function recorder() {
  const calls: string[] = [];
  const b: Record<string, (...a: unknown[]) => unknown> = {};
  for (const m of ["eq", "neq", "gt", "lte", "or"]) {
    b[m] = (...a: unknown[]) => {
      calls.push(`${m}(${a.join(",")})`);
      return b;
    };
  }
  return { b, calls };
}
const NOW = "2027-01-01T00:00:00.000Z";
const run = (f: GiftCardFilter, q = "") => {
  const r = recorder();
  applyListFilters(r.b, f, q, NOW);
  return r.calls;
};

Deno.test("filter active: active status, not expired, balance > 0", () =>
  assertEquals(run("active"), ["eq(status,active)", `gt(expires_at,${NOW})`, "gt(balance,0)"]));

Deno.test("filter expired: active status and expires_at <= now", () =>
  assertEquals(run("expired"), ["eq(status,active)", `lte(expires_at,${NOW})`]));

Deno.test("filter empty: active status and balance 0", () =>
  assertEquals(run("empty"), ["eq(status,active)", "eq(balance,0)"]));

Deno.test("filter all: everything except pending (void included)", () =>
  assertEquals(run("all"), ["neq(status,pending)"]));

Deno.test("an unknown filter value falls back to excluding pending", () =>
  assertEquals(run("pending" as GiftCardFilter), ["neq(status,pending)"]));

Deno.test("every filter excludes pending, with and without search", () => {
  for (const f of ["active", "expired", "empty", "all"] as GiftCardFilter[]) {
    for (const q of ["", "anna", "K7QM-3XPD"]) {
      const calls = run(f, q);
      assert(
        calls.includes("eq(status,active)") || calls.includes("neq(status,pending)"),
        `${f}/${q} must restrict status`,
      );
    }
  }
});

Deno.test("search adds one or() clause", () => {
  const calls = run("all", "anna@x.se");
  assertEquals(calls.length, 2);
  assert(calls[1].startsWith("or(buyer_email.ilike.*anna@x.se*"));
});

Deno.test("blank search adds no or() clause", () => assertEquals(run("all", "  ").length, 1));
