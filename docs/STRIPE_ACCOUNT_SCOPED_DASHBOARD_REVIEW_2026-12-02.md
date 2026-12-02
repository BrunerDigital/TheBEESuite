# Account-specific Stripe Dashboard links

Prepared December 2, 2026 from current origin/main bc13bd536486152f544c46ce864e825f86a0c831 in an isolated worktree. Source review only; no provider request, bank change or permission change is part of this patch. Hosted source verification is tracked in [draft PR #548](https://github.com/BrunerDigital/TheBEESuite/pull/548).

## Problem and change

For Full Dashboard schools, the existing bank-change helper returned https://dashboard.stripe.com/settings/payouts and the payout notification route returned the generic Dashboard root. Neither URL requested the school's verified account, so an existing Stripe session could remain in another account.

Both destinations now include the exact designated account ID after the existing school/tenant/role/provider-binding checks: /acct_EXAMPLE/settings/payouts for bank settings and /acct_EXAMPLE/dashboard for payout details. A shared pure helper rejects malformed IDs, path separators, query strings, fragments and host-injection input. Express hosted login and initial setup flows are unchanged. No Stripe API version or webhook configuration changes are needed.

Stripe's official [deep-link documentation](https://docs.stripe.com/stripe-apps/deep-links) specifies the account-ID segment in Dashboard URLs. That page describes Stripe Apps; this patch uses the documented account path without an app target. Browser acceptance on the intended Full Dashboard school account remains necessary before release. The URL requests the selected account; actual hosted landing remains to be verified. It does not authenticate a user, grant access or replace Stripe's own security checks.

Stripe also now documents [v2 single-use Dashboard Account Links](https://docs.stripe.com/changelog/endive/2026-11-18/dashboard-access-use-case-account-links-v2). Adopting that API/version is a separate integration change requiring sandbox coverage; this patch does not silently change that contract.

## Security and access boundaries

The existing normal BEE sign-in, password-reset gate, permitted billing/operations role, selected-school grant, tenant check and retrieved provider account-ID comparison remain in place. This patch does not change who may request an existing flow. Actual school-owner mapping and any new owner-only/re-authentication policy need a confirmed owner roster and separate access work; matching provider contact email alone does not establish ownership.

The school signs in to Stripe or completes Stripe's additional verification there. BEE must not collect, store or compare the school's Stripe password. No live hosted link was created and no bank/card details were opened or changed during local validation.

## Validation and release acceptance

- Focused helper, integration and payout authorization/source tests: 33 passed, zero failures.
- Full npm run vercel-build result and final commit are recorded in the canonical December 2 closeout evidence when complete.
- Before release: review this patch with the independent owner-payout preservation candidate #537; neither replaces the other. Keep other staged flags, bank settings and access unchanged.
- On an approved sandbox/scoped Full Dashboard school, verify signed-in and signed-out desktop/mobile handoffs request the intended account, Stripe authentication/verification remains enforced, unauthorized Stripe users cannot edit it, and switching BEE schools changes the requested account. Do not alter an actual bank merely to test navigation.

Implementation is available for source review in the draft PR. Actual school-owner acceptance and production release remain separate; this document does not claim either is complete.
