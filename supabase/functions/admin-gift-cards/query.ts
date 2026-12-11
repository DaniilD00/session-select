// Pure helpers for the admin-gift-cards edge function (no Deno or network use,
// so they can be unit tested).
import { sanitizeAdminSearch } from "../_shared/giftcards.ts";

export type GiftCardFilter = "active" | "expired" | "empty" | "all";

export const PAGE_SIZE = 25;

const GIFT_CARD_FILTERS: readonly string[] = ["active", "expired", "empty", "all"];

export function isGiftCardFilter(value: unknown): value is GiftCardFilter {
  return typeof value === "string" && GIFT_CARD_FILTERS.includes(value);
}

// A search that could be (part of) a card code: after dropping spaces and
// dashes, 4-16 plain letters/digits.
const CODE_LIKE = /^[A-Za-z0-9]{4,16}$/;

// Admin search box -> PostgREST `.or()` filter string, or null when there is
// nothing to search for. The query is sanitized first: commas, parentheses,
// quotes, `%`, `*` and `\` are removed, so it cannot add filter clauses or
// wildcards of its own.
export function buildSearchOr(query: string): string | null {
  const q = sanitizeAdminSearch(query).trim();
  if (q === "") return null;

  const clauses = [
    `buyer_email.ilike.*${q}*`,
    `recipient_name.ilike.*${q}*`,
    `sender_name.ilike.*${q}*`,
  ];

  const compact = q.replace(/[\s-]/g, "");
  if (CODE_LIKE.test(compact)) {
    clauses.push(`code.ilike.*${compact.toUpperCase()}*`);
  }
  return clauses.join(",");
}

// adjust_gift_card raises these exact strings (see the gift card migration).
const ADJUST_ERRORS: Record<string, string> = {
  GIFT_CARD_NOT_FOUND: "Presentkortet hittades inte",
  GIFT_CARD_INACTIVE: "Presentkortet är inte aktivt",
  GIFT_CARD_NOTE_REQUIRED: "Ange en anteckning",
  GIFT_CARD_NEGATIVE_BALANCE: "Saldot kan inte bli negativt",
  GIFT_CARD_ZERO_AMOUNT: "Ange ett belopp",
};

// Swedish message for a known adjust_gift_card error, else null.
export function adjustErrorMessage(message: string | null | undefined): string | null {
  if (!message) return null;
  for (const [code, text] of Object.entries(ADJUST_ERRORS)) {
    if (message.includes(code)) return text;
  }
  return null;
}

// Minimal shape of a PostgREST filter builder (what supabase-js returns from
// .select()), so the filter rules can be tested with a recorder.
// deno-lint-ignore no-explicit-any
export type FilterBuilder = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// Every list query goes through here so no filter can leak a pending card:
// "active" / "expired" / "empty" are restricted to status active, and "all"
// excludes only pending (void cards are included).
export function applyListFilters(builder: FilterBuilder, filter: GiftCardFilter, query: string, nowIso: string) {
  let q = builder;
  switch (filter) {
    case "active":
      q = q.eq("status", "active").gt("expires_at", nowIso).gt("balance", 0);
      break;
    case "expired":
      q = q.eq("status", "active").lte("expires_at", nowIso);
      break;
    case "empty":
      q = q.eq("status", "active").eq("balance", 0);
      break;
    default:
      q = q.neq("status", "pending");
  }
  const or = buildSearchOr(query);
  if (or) q = q.or(or);
  return q;
}
