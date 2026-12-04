import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { NextRequest } from "next/server";

let state, actor, authorized, locks, failSerialization, failCommit, failAudit, gate = Promise.resolve();
function reset() {
  actor = { id: "operator", email: "operator@example.test", role: "BILLING_ADMIN", tenantId: "tenant",
    identityTenantId: "tenant", sessionVersion: 1, centerIds: ["school"], workspace: { mode: "center", activeCenterId: "school" } };
  authorized = true; locks = []; failSerialization = 0; failCommit = 0; failAudit = false;
  state = {
    account: { id: "account", familyId: "family", balanceCents: 4400, autopayPlaceholder: false,
      family: { id: "family", name: "Synthetic household", centerId: "school" } },
    tenantId: "tenant",
    invoices: ["november", "december"].map(id => ({ id, number: `SYNTHETIC-${id}`, billingAccountId: "account",
      totalCents: 4400, status: "OPEN", sourceSystem: "bee_suite", externalId: null, customFields: { chargeSource: "tuitionPlan" },
      dueDate: new Date(id === "november" ? "2026-11-01T12:00:00Z" : "2026-12-01T12:00:00Z"),
      items: [{ id: `item-${id}`, description: `Synthetic ${id} tuition`, amountCents: 4400, productId: null }] })),
    ledger: ["november", "december"].map(id => ({ id: `charge-${id}`, billingAccountId: "account", invoiceId: id,
      paymentId: null, type: "tuition_charge", amountCents: 4400 })).concat([{
      id: "original-november-credit", billingAccountId: "account", invoiceId: null, paymentId: null,
      type: "credit", amountCents: -4400, metadata: { note: "Original October advance payment was for November" },
    }]),
    payments: [{ id: "original-october-payment", status: "PAID", provider: "stripe", amountCents: 4400 }],
    audit: [], centerRefreshes: 0,
  };
}
const snapshot = id => {
  const invoice = state.invoices.find(row => row.id === id);
  return invoice ? structuredClone({ ...invoice, ledgerEntries: state.ledger.filter(row => row.invoiceId === id),
    billingAccount: { ...state.account, payments: state.payments.filter(row => row.status === "DRAFT") } }) : null;
};
const prisma = {
  async $queryRaw(query) { locks.push(query.strings.join("?")); return [{ id: "locked" }]; },
  async $transaction(fn) {
    const previous = gate; let release; gate = new Promise(resolve => { release = resolve; });
    await previous; const before = structuredClone(state);
    try {
      if (failSerialization > 0) { failSerialization--; throw Object.assign(new Error("synthetic conflict"), { code: "P2034" }); }
      const result = await fn(prisma);
      if (failCommit > 0) { failCommit--; throw Object.assign(new Error("synthetic commit conflict"), { code: "P2034" }); }
      return result;
    } catch (error) { state = before; throw error; } finally { release(); }
  },
  invoice: {
    async findFirst({ where }) {
      return state.invoices.some(row => row.id === where.id)
        && where.billingAccount.familyId === state.account.familyId
        && where.billingAccount.family.centerId === state.account.family.centerId
        ? { billingAccountId: state.account.id } : null;
    },
    async findUnique({ where }) { return snapshot(where.id); },
    async updateMany({ where, data }) {
      const invoice = state.invoices.find(row => row.id === where.id && row.status === where.status);
      if (!invoice) return { count: 0 };
      Object.assign(invoice, structuredClone(data)); return { count: 1 };
    },
    async aggregate() { return { _sum: { totalCents: state.invoices.filter(row => row.status === "OPEN").reduce((sum, row) => sum + row.totalCents, 0) } }; },
  },
  billingAccount: {
    async findUnique() { return structuredClone(state.account); },
    async findFirst({ where }) { return where.id === state.account.id && where.familyId === state.account.familyId
      && where.family.id === state.account.familyId && where.family.centerId === state.account.family.centerId ? structuredClone(state.account) : null; },
    async update() { throw new Error("Existing-credit allocation must never rewrite the household balance"); },
  },
  payment: {
    async findMany() { return structuredClone(state.payments.filter(row => row.status === "DRAFT")); },
    async create() { throw new Error("Existing-credit allocation must never create a payment"); },
  },
  ledgerEntry: {
    async findFirst({ where }) {
      if (where.externalId) return structuredClone(state.ledger.find(row => row.sourceSystem === where.sourceSystem && row.externalId === where.externalId) ?? null);
      return structuredClone(state.ledger.find(row => row.billingAccountId === where.billingAccountId && (
        ["agency_payment", "agency_receivable", "agency_voucher_credit", "subsidy_payment", "subsidy_receivable"].includes(row.type)
        || row.sourceSystem === "subsidy_agency" || (row.invoiceId === null && row.type === "refund" && row.amountCents > 0)
      )) ?? null);
    },
    async create({ data }) {
      assert.equal(data.type, "account_credit_application"); assert.equal(data.amountCents, 0); assert.equal(data.paymentId, null);
      assert.ok(!state.ledger.some(row => row.externalId === data.externalId));
      const row = { ...structuredClone(data), id: `allocation-${data.invoiceId}` }; state.ledger.push(row); return row;
    },
  },
  user: { async findFirst() { return authorized ? { id: actor.id } : null; } },
  center: {
    async findFirst({ where }) { return where.id === state.account.family.centerId && where.organization.tenantId === state.tenantId ? { id: where.id } : null; },
    async update() { state.centerRefreshes++; return { id: "school" }; },
  },
  auditLog: { async create({ data }) { if (failAudit) throw new Error("synthetic audit failure"); state.audit.push(structuredClone(data)); return data; } },
  enrollment: { async updateMany() { throw new Error("Existing-credit allocation must not change enrollment"); } },
  formSubmission: { async update() { throw new Error("Existing-credit allocation must not change registration"); } },
};
mock.module("@/lib/prisma", { namedExports: { prisma } });
mock.module("@/lib/auth", { namedExports: {
  async getCurrentUser() { return structuredClone(actor); },
  canAccessCenter(user, id) { return user.centerIds.includes(id); },
  canManageBilling(user) { return ["BRAND_ADMIN", "BILLING_ADMIN", "CENTER_DIRECTOR"].includes(user.role); },
  canAccessAllCenters() { return false; },
} });
mock.module("@/lib/audit", { namedExports: { async writeAuditLog() { throw new Error("Expected atomic transaction audit"); } } });
mock.module("@/lib/request-response-logging", { namedExports: { withApiLogging(_method, handler) { return handler; } } });
globalThis.fetch = async () => { throw new Error("No provider or messaging request is permitted"); };
const { POST } = await import("../../src/app/api/billing/invoices/route.ts");
const { invoiceCreditReviewKey } = await import("../../src/lib/invoice-credit-review.ts");
const request = (fields = {}) => POST(new NextRequest("https://example.test/api/billing/invoices", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ mode: "applyExistingCredit", invoiceId: "november", familyId: "family", centerId: "school",
    expectedInvoiceReviewKey: invoiceCreditReviewKey(state.invoices.find(row => row.id === (fields.invoiceId ?? "november")) ?? state.invoices[0]),
    expectedInvoiceTotalCents: 4400, expectedAccountBalanceCents: 4400, ...fields }),
}));
const allocations = () => state.ledger.filter(row => row.type === "account_credit_application");

test("November credit settles November only, preserving December $44 and all original history/autopay", async () => {
  reset(); const originalCredit = structuredClone(state.ledger.at(-1)); const originalPayments = structuredClone(state.payments);
  const response = await request(); assert.equal(response.status, 200); const body = await response.json();
  assert.equal(body.noStripePaymentSubmitted, true); assert.equal(state.invoices[0].status, "PAID");
  assert.equal(state.invoices[1].status, "OPEN"); assert.equal(state.invoices[1].totalCents, 4400);
  assert.equal(state.account.balanceCents, 4400); assert.equal(state.account.autopayPlaceholder, false);
  assert.deepEqual(state.payments, originalPayments); assert.deepEqual(state.ledger.find(row => row.id === originalCredit.id), originalCredit);
  assert.equal(allocations().length, 1); assert.equal(allocations()[0].amountCents, 0);
  assert.equal(allocations()[0].metadata.accountCreditAppliedCents, 4400); assert.equal(state.audit.length, 1);
  assert.equal(state.audit[0].action, "billing.invoice.existing_credit_applied"); assert.equal(state.audit[0].metadata.noStripePaymentSubmitted, true);
  assert.match(locks[0], /BillingAccount/); assert.match(locks[1], /Invoice/);
});
test("identical repeated and concurrent requests apply and audit existing credit exactly once", async () => {
  reset(); const responses = await Promise.all([request(), request()]); assert.deepEqual(responses.map(row => row.status), [200, 200]);
  assert.equal((await request()).status, 200); assert.equal(allocations().length, 1); assert.equal(state.audit.length, 1);
  assert.equal(state.centerRefreshes, 1); assert.equal(state.account.balanceCents, 4400);
});
test("concurrent competing invoices cannot consume the same $44 credit twice", async () => {
  reset(); const responses = await Promise.all([request(), request({ invoiceId: "december" })]);
  assert.deepEqual(responses.map(row => row.status), [200, 409]); assert.equal(allocations().length, 1);
  assert.equal(state.invoices[1].status, "OPEN"); assert.equal(state.account.balanceCents, 4400); assert.equal(state.audit.length, 1);
});
test("foreign family, school, tenant, unauthorized role and revoked authority fail closed", async () => {
  for (const fields of [{ familyId: "foreign" }, { centerId: "foreign" }, { invoiceId: "foreign" }]) {
    reset(); assert.ok([403, 404].includes((await request(fields)).status)); assert.equal(allocations().length, 0);
  }
  for (const change of [() => { actor.role = "TEACHER"; }, () => { actor.centerIds = []; },
    () => { state.tenantId = "foreign"; }, () => { authorized = false; }]) {
    reset(); change(); assert.ok([403, 404].includes((await request()).status)); assert.equal(state.audit.length, 0); assert.equal(allocations().length, 0);
  }
});
test("stale or incomplete reviewed targets leave invoices and balances unchanged", async () => {
  for (const fields of [{ expectedInvoiceTotalCents: 4500 }, { expectedAccountBalanceCents: 0 },
    { expectedInvoiceTotalCents: 0 }, { expectedAccountBalanceCents: "4400" }, { familyId: "" }]) {
    reset(); assert.ok([400, 409].includes((await request(fields)).status)); assert.equal(allocations().length, 0);
  }
});
test("a same-amount invoice date or description change requires a fresh review", async () => {
  for (const change of [() => { state.invoices[0].dueDate = new Date("2026-12-01T12:00:00Z"); },
    () => { state.invoices[0].items[0].description = "Changed service period at the same price"; }]) {
    reset(); const reviewed = invoiceCreditReviewKey(state.invoices[0]); change();
    assert.equal((await request({ expectedInvoiceReviewKey: reviewed })).status, 409);
    assert.equal(state.invoices[0].status, "OPEN"); assert.equal(state.audit.length, 0); assert.equal(allocations().length, 0);
  }
});
test("pending checkout, ACH, terminal and unknown submission attempts block credit allocation", async () => {
  for (const [provider, status] of [["stripe", "checkout_pending"], ["stripe", "paid_processing"],
    ["stripe_terminal", "terminal_reader_submission_unknown"], ["stripe", "autopay_submission_unknown"]]) {
    reset(); state.payments.push({ id: "pending", provider, status: "DRAFT", customFields: { status } });
    assert.equal((await request()).status, 409); assert.equal(allocations().length, 0); assert.equal(state.audit.length, 0);
  }
});
test("provider invoices and registration/enrollment invoices use their dedicated workflows", async () => {
  for (const fields of [{ sourceSystem: "stripe" }, { externalId: "in_synthetic" }, { customFields: { stripeInvoiceId: "in_synthetic" } },
    { customFields: { kind: "registration_fee_deposit" } }, { customFields: { checkoutPurpose: "registration_fee_deposit" } },
    { customFields: { enrollmentId: "synthetic-enrollment" } }, { customFields: { registrationSubmissionId: "synthetic-registration" } }]) {
    reset(); Object.assign(state.invoices[0], fields); assert.equal((await request()).status, 409); assert.equal(allocations().length, 0);
  }
});
test("existing payment, credit adjustment, agency activity and pool refunds require review", async () => {
  for (const change of [() => { state.ledger[0].paymentId = "payment"; }, () => { state.ledger[0].amountCents = 4300; },
    () => { state.ledger.push({ billingAccountId: "account", invoiceId: null, type: "agency_receivable", amountCents: 0 }); },
    () => { state.ledger.push({ billingAccountId: "account", invoiceId: null, type: "refund", amountCents: 100 }); },
    () => { state.invoices[0].customFields.responsibilitySeparation = { status: "incomplete" }; },
    () => { state.invoices[0].customFields.tuitionFundingType = "voucher"; },
    () => { state.ledger.push({ billingAccountId: "account", invoiceId: "november", type: "account_credit_application", amountCents: 0 }); }]) {
    reset(); change(); assert.equal((await request()).status, 409); assert.equal(state.audit.length, 0);
  }
});
test("zero and insufficient existing credit never create credit or collect a remainder", async () => {
  for (const balanceCents of [8800, 8801, 4500]) {
    reset(); state.account.balanceCents = balanceCents;
    assert.equal((await request({ expectedAccountBalanceCents: balanceCents })).status, 409);
    assert.equal(state.account.balanceCents, balanceCents); assert.equal(state.invoices[0].status, "OPEN"); assert.equal(allocations().length, 0);
  }
});
test("paid/void/zero invoices cannot claim credit without a canonical prior application", async () => {
  for (const status of ["PAID", "VOID"]) { reset(); state.invoices[0].status = status; assert.equal((await request()).status, 409); }
  reset(); state.invoices[0].totalCents = 0; assert.equal((await request({ expectedInvoiceTotalCents: 0 })).status, 400);
  reset(); state.invoices[0].status = "PAID"; state.invoices[0].customFields.paidByAccountCredit = true;
  assert.equal((await request()).status, 409); assert.equal(allocations().length, 0);
});
test("serialization conflicts retry rolled-back work and audit failure rolls back settlement", async () => {
  for (const atCommit of [false, true]) {
    reset(); if (atCommit) failCommit = 1; else failSerialization = 1;
    assert.equal((await request()).status, 200); assert.equal(allocations().length, 1); assert.equal(state.audit.length, 1);
  }
  reset(); failAudit = true; await assert.rejects(request(), /synthetic audit failure/);
  assert.equal(state.invoices[0].status, "OPEN"); assert.equal(state.account.balanceCents, 4400);
  assert.equal(allocations().length, 0); assert.equal(state.audit.length, 0); assert.equal(state.centerRefreshes, 0);
});
