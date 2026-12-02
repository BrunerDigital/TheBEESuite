/** Stripe still authenticates the user and decides their access to this account. */
export function stripeFullDashboardUrl(
  accountId: unknown,
  page: "home" | "payouts" = "home",
): string | null {
  const id = typeof accountId === "string" ? accountId.trim() : "";
  if (!/^acct_[A-Za-z0-9]+$/.test(id)) return null;
  const path = page === "payouts" ? "settings/payouts" : "dashboard";
  return `https://dashboard.stripe.com/${id}/${path}`;
}
