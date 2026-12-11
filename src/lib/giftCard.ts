// Frontend entry point for gift card helpers. The pure logic lives next to the
// edge functions so both sides share one implementation.
export * from "../../supabase/functions/_shared/giftcards.ts";

export interface FunctionErrorInfo {
  error?: string;
  code?: string;
  reason?: string;
}

// supabase-js `functions.invoke` reports a non-2xx response as a
// FunctionsHttpError whose `context` is the fetch Response. Read the JSON body
// the edge function sent ({ error, code, reason }); anything else -> {}.
export async function readFunctionError(error: unknown): Promise<FunctionErrorInfo> {
  try {
    const ctx = (error as { context?: { json?: () => Promise<unknown> } } | null)?.context;
    if (!ctx || typeof ctx.json !== "function") return {};
    const body = await ctx.json();
    if (!body || typeof body !== "object") return {};
    const b = body as Record<string, unknown>;
    const out: FunctionErrorInfo = {};
    if (typeof b.error === "string") out.error = b.error;
    if (typeof b.code === "string") out.code = b.code;
    if (typeof b.reason === "string") out.reason = b.reason;
    return out;
  } catch {
    return {};
  }
}
