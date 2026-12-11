import { assert, assertStringIncludes } from "jsr:@std/assert@1";
import { buildBookingConfirmationHtml } from "./template.ts";

const venue = {
  address: "Karlskronagatan 32, 372 30 Ronneby",
  defaultSessionMinutes: 30,
};

const minimalBooking = {
  id: "b-1",
  booking_date: "2027-01-12",
  time_slot: "14:00",
  adults: 2,
  children: 0,
  total_people: 2,
  total_price: 450,
  payment_method: "card",
  payment_status: "paid",
  email: "guest@example.com",
};

const render = (overrides: Record<string, unknown>, options = {}) =>
  buildBookingConfirmationHtml({ ...minimalBooking, ...overrides }, "https://x", options, venue);

Deno.test("partial gift card shows the card amount and the card remainder", () => {
  const html = render({ total_price: 450, gift_card_amount: 300, payment_method: "card" });
  assertStringIncludes(html, "Presentkort");
  assertStringIncludes(html, "−300");
  assertStringIncludes(html, "Betalt med kort");
  assertStringIncludes(html, "150 SEK");
  assert(!html.includes("Betalt med presentkort"));
});

Deno.test("fully covered booking says paid with gift card", () => {
  const html = render({ total_price: 450, gift_card_amount: 450, payment_method: "giftcard" });
  assertStringIncludes(html, "Betalt med presentkort");
  assert(!html.includes("Betalt med kort"));
});

Deno.test("gift card amount above the total still reads as fully covered", () => {
  const html = render({ total_price: 450, gift_card_amount: 500, payment_method: "giftcard" });
  assertStringIncludes(html, "Betalt med presentkort");
  assert(!html.includes("−500"));
});

Deno.test("zero, null and missing gift card amount add no gift card lines", () => {
  for (const overrides of [{ gift_card_amount: 0 }, { gift_card_amount: null }, {}]) {
    const html = render(overrides);
    assert(!html.includes("Presentkort"), `unexpected Presentkort for ${JSON.stringify(overrides)}`);
    assert(!html.includes("Betalt med presentkort"));
    assert(!html.includes("Betalt med kort"));
  }
});

Deno.test("gift card lines do not change the admin custom total override", () => {
  const html = render(
    { total_price: 450, gift_card_amount: 300 },
    { customTotalPrice: "999" },
  );
  assertStringIncludes(html, "999 SEK");
  assertStringIncludes(html, "−300");
});
