import assert from "node:assert/strict";
import { test } from "node:test";
import { stripeFullDashboardUrl } from "../src/lib/stripe-dashboard-links";
import { createStripePayoutBankSelectionLink } from "../src/lib/integrations";

test("full Dashboard links retain the exact school account for home and payout settings", () => {
  assert.equal(stripeFullDashboardUrl("acct_SchoolOne"), "https://dashboard.stripe.com/acct_SchoolOne/dashboard");
  assert.equal(stripeFullDashboardUrl("acct_SchoolTwo", "payouts"), "https://dashboard.stripe.com/acct_SchoolTwo/settings/payouts");
  assert.notEqual(stripeFullDashboardUrl("acct_SchoolOne"), stripeFullDashboardUrl("acct_SchoolTwo"));
});

test("malformed account identifiers cannot change the Stripe host or destination path", () => {
  for (const id of [null, "", "acct_", "acct_School/../other", "acct_School?merchant_id=other", "acct_School#other", "acct_School%2fother", "acct_School@evil.invalid", "https://evil.invalid"]) {
    assert.equal(stripeFullDashboardUrl(id, "payouts"), null);
  }
});

test("bank handoff rejects a malformed full Dashboard account without calling a provider", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = (async () => { called = true; throw new Error("Provider must not be called"); }) as typeof fetch;
  try {
    const result = await createStripePayoutBankSelectionLink({
      accountId: "acct_School/../other",
      dashboard: "full",
      payoutBankConfirmed: true,
      refreshUrl: "https://thebeesuite.io/api/billing/connect/refresh?centerId=synthetic",
      returnUrl: "https://thebeesuite.io/billing-settings?center=synthetic",
      credentials: { STRIPE_SECRET_KEY: "sk_synthetic" },
    });
    assert.equal(result.ok, false);
    assert.equal(result.url, undefined);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
