import assert from "node:assert/strict";
import test from "node:test";
import { createStripeCheckoutSession, createStripeCustomer, externalProviderEmail } from "@/lib/integrations";

test("provider email rejects malformed imported addresses without rewriting their identity", () => {
  for (const email of [
    "payer@example.com,", "payer@example.com;", "payer@example.com.",
    "payer@example.com,second@example.com", "Payer <payer@example.com>",
    "payer,second@example.com", ".payer@example.com", "payer.@example.com", "pay..er@example.com",
    "payer@-example.com", "payer@example-.com", "payer@exam_ple.com", "payer@example..com",
    "payer\u0000@example.com", `${"x".repeat(65)}@example.com`,
    `payer@${"x".repeat(64)}.com`,
  ]) assert.equal(externalProviderEmail(email), null, email);
});

test("provider email preserves valid single addresses including common local-part punctuation", () => {
  for (const email of ["payer@example.com", "Payer+tuition@Sub.Example.com", "o'brien@example.com", "payer@xn--exmple-cua.com"]) {
    assert.equal(externalProviderEmail(`  ${email}  `), email);
  }
  assert.equal(externalProviderEmail(null), null);
  assert.equal(externalProviderEmail(""), null);
});

for (const email of ["payer@example.com,", "payer@example.com"]) test(`Stripe customer and Checkout can start with ${email.endsWith(",") ? "malformed optional" : "valid"} billing email`, async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; body: URLSearchParams; account: string | null }> = [];
  globalThis.fetch = (async (url, init) => {
    const body = new URLSearchParams(String(init?.body));
    calls.push({ url: String(url), body, account: new Headers(init?.headers).get("Stripe-Account") });
    const providerEmail = body.get("email") ?? body.get("customer_email");
    if (providerEmail?.endsWith(",")) return new Response(JSON.stringify({ error: { code: "email_invalid", param: "email" } }), { status: 400 });
    return new Response(JSON.stringify(String(url).endsWith("/customers")
      ? { id: "cus_fake" } : { id: "cs_fake", url: "https://checkout.stripe.com/c/pay_fake" }), { status: 200 });
  }) as typeof fetch;
  const credentials = { STRIPE_SECRET_KEY: "sk_test_fake_provider_email" };
  try {
    const customer = await createStripeCustomer({ email, name: "Fake Family", connectedAccountId: "acct_fake", credentials,
      idempotencyKey: "fake-customer-claim", metadata: { familyId: "fake-family" } });
    assert.equal(customer.ok, true);
    const checkout = await createStripeCheckoutSession({ amountCents: 10000, applicationFeeAmountCents: 100, invoiceNumber: "FAKE-1", customerEmail: email,
      connectedAccountId: "acct_fake", credentials, idempotencyKey: "fake-checkout-claim", paymentMethodCategory: "card",
      successUrl: "https://thebeesuite.io/parents?payment=success", cancelUrl: "https://thebeesuite.io/parents?payment=cancelled",
      metadata: { invoiceId: "fake-invoice" } });
    assert.equal(checkout.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.get("email"), email.endsWith(",") ? null : email);
    assert.equal(calls[1].body.get("customer_email"), email.endsWith(",") ? null : email);
    assert.equal(calls[0].body.get("name"), "Fake Family");
    assert.equal(calls[0].body.get("metadata[familyId]"), "fake-family");
    assert.equal(calls[1].body.get("line_items[0][price_data][unit_amount]"), "10000");
    assert.ok(calls.every(call => call.account === "acct_fake"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
