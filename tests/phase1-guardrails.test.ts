import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PaymentStatus, UserRole } from "@prisma/client";
import { startOfServiceDay, validateNextCheckAction, validateSelectedChildren } from "../src/lib/attendance-state";
import {
  activeStripeAccountCreditReservationCents,
  activeStripeCheckoutPaymentMessage,
  activeStripeCheckoutPaymentSummary,
  checkoutApplicationGuard,
  isActiveStripeAutopayPayment,
  isActiveStripeCheckoutPayment,
  isActiveStripeFamilyBalancePayment,
  isActiveStripeTerminalPayment,
  isStripeSubmissionUnknownPayment,
} from "../src/lib/billing-guardrails";
import {
  stripeCheckoutDraftClearReason,
  stripeCheckoutDraftConnectedAccountId,
  stripeCheckoutDraftReplacementReason,
} from "../src/lib/stripe-checkout-drafts";
import {
  isAmbiguousStripeSubmissionResult,
  reconcileIdempotentStripeSubmission,
  stripePaymentClaimConflict,
} from "../src/lib/stripe-payment-claims";
import { demoAccountEmails, resolveLoginIdentifier } from "../src/lib/demo-accounts";
import { hashGuardianPin, verifyGuardianPin } from "../src/lib/kiosk";
import { centerScopedAccessGuard, classroomFamilyGuard, scopedUpdateGuard, staffTenantGuard } from "../src/lib/operations-guardrails";
import {
  canAccessFamilyRecord,
  parentPortalFamilyScopeWhere,
  canAcknowledgeIncident,
  canCreateFamilyMessage,
  canMessageClassroomFamily,
  canRequestAccountDeletion,
  canInviteGuardianToPortal,
  canSubmitDocumentForReview,
  normalizeParentNotificationPreferences,
  validateDailyReportMediaLink,
  validateMediaUploadInput,
} from "../src/lib/portal-guardrails";
import { checkRateLimit } from "../src/lib/rate-limit";
import { isSameAccessGrantTarget } from "../src/lib/access-grant-guardrails";
import { resolveSignatureRecipient, validateSignatureChildTarget } from "../src/lib/document-guardrails";
import {
  getDatabaseUrl,
  getRuntimeDatabaseUrl,
  hasDatabaseConfig,
  hasSupabaseAuthConfig,
} from "../src/lib/readiness-guardrails";
import { parseCalendarDateOrTimestamp, parseOperationalDate } from "../src/lib/date-guardrails";
import {
  buildParentPortalInvitationHtml,
  buildParentPortalInvitationText,
  buildParentPortalUrl,
  PARENT_PORTAL_PATH,
} from "../src/lib/parent-portal-invitations";
import { buildParentDocumentRequestEmailText, parentDocumentRequestRecipientOptions } from "../src/lib/parent-document-requests";
import { deriveDirectorLaunchAutoCompletedIds, mergeSetupChecklistCompletedIds } from "../src/lib/setup-checklist-auto";
import {
  calculateFteCount,
  defaultFteWeekEnd,
  normalizeFteStatus,
  resolveFteCenterId,
  validateFtePeriod,
} from "../src/lib/fte-report-guardrails";
import { notificationTargetGuard } from "../src/lib/notification-guardrails";
import { activeNotificationWhere, notificationDedupeKey, notificationExpiresAt, visibleNotificationWhere } from "../src/lib/notification-policy";
import {
  buildPasswordResetRedirectUrl,
  buildPasswordResetTokenUrl,
  buildPublicAppBaseUrl,
  canonicalizePublicUrl,
  CANONICAL_APP_BASE_URL,
  cleanSupabaseUrl,
  safePasswordResetNextPath,
} from "../src/lib/supabase-auth";
import { canAccessModule } from "../src/lib/rbac";
import { canManageChildInClassroom, canManageStaffCompensation, canViewDemoFallbackData, readSessionVersion, requiresPasswordResetGate, sessionMatchesCurrentVersion } from "../src/lib/auth";
import { appModeFromPath, buildDeviceSessionLabel, inferDeviceType, normalizeDeviceAppMode } from "../src/lib/device-sessions";
import { loginHrefForNextPath, pathWithSearchParams, resolvePortalPostLoginPath, resolvePostLoginPath, safeLoginNextPath } from "../src/lib/login-routing";
import { buildStoreAppManifest, storeApps } from "../src/lib/app-store-apps";
import { buildVisibleMessageWhere } from "../src/lib/message-visibility";

test("password reset gate remains mandatory for staff roles but optional for parents and teachers", () => {
  assert.equal(requiresPasswordResetGate({ role: UserRole.TEACHER, mustResetPassword: true }), false);
  assert.equal(requiresPasswordResetGate({ role: UserRole.PARENT_GUARDIAN, mustResetPassword: true }), false);
  assert.equal(requiresPasswordResetGate({ role: UserRole.CENTER_DIRECTOR, mustResetPassword: true }), true);
  assert.equal(requiresPasswordResetGate({ role: UserRole.TEACHER, mustResetPassword: false }), false);
});

test("calendar dates remain on the selected day while exact timestamps are preserved", () => {
  assert.equal(parseCalendarDateOrTimestamp("2026-08-24")?.toISOString(), "2026-08-24T12:00:00.000Z");
  assert.equal(parseCalendarDateOrTimestamp("2026-08-24T14:30:00-04:00")?.toISOString(), "2026-08-24T18:30:00.000Z");
  assert.equal(parseCalendarDateOrTimestamp("not-a-date"), null);

  const operationalDate = parseOperationalDate("2026-08-24", "Start date");
  assert.equal(operationalDate.ok, true);
  if (operationalDate.ok) assert.equal(operationalDate.date.toISOString(), "2026-08-24T12:00:00.000Z");
});

test("web app login routes parent accounts into the parent portal", () => {
  assert.equal(safeLoginNextPath("/parent-portal#billing"), "/parent-portal#billing");
  assert.equal(safeLoginNextPath("/login?next=/parent-portal"), "/dashboard");
  assert.equal(safeLoginNextPath("/parents"), "/dashboard");
  assert.equal(safeLoginNextPath("/parents/setup", "/parent-portal"), "/parent-portal");
  assert.equal(loginHrefForNextPath("/parent-portal#billing"), "/parents?next=%2Fparent-portal%23billing");
  assert.equal(loginHrefForNextPath("/parent-portal/setup"), "/parents?next=%2Fparent-portal%2Fsetup");
  assert.equal(
    loginHrefForNextPath("/parent-portal?view=messages&replyToMessageId=message-1"),
    "/parents?next=%2Fparent-portal%3Fview%3Dmessages%26replyToMessageId%3Dmessage-1",
  );
  assert.equal(resolvePostLoginPath({ role: UserRole.PARENT_GUARDIAN, requestedNext: "/dashboard" }), "/parent-portal");
  assert.equal(resolvePostLoginPath({ role: UserRole.PARENT_GUARDIAN, requestedNext: "/parent-portal#billing" }), "/parent-portal#billing");
  assert.equal(
    resolvePostLoginPath({ role: UserRole.PARENT_GUARDIAN, requestedNext: "/parent-portal?view=messages&familyId=family-1" }),
    "/parent-portal?view=messages&familyId=family-1",
  );
  assert.equal(resolvePostLoginPath({ role: UserRole.AUTHORIZED_PICKUP, requestedNext: "/billing-invoices" }), "/parent-portal");
  assert.equal(resolvePostLoginPath({ role: UserRole.CENTER_DIRECTOR, requestedNext: "/dashboard" }), "/dashboard");
  assert.equal(resolvePortalPostLoginPath({ portal: "parents", role: UserRole.PARENT_GUARDIAN, requestedNext: "/parent-portal" }), "/parent-portal");
  assert.equal(resolvePortalPostLoginPath({ portal: "parents", role: UserRole.CENTER_DIRECTOR, requestedNext: "/parent-portal" }), "/dashboard");
});

test("authenticated module login returns preserve deep-link query context", () => {
  assert.equal(
    pathWithSearchParams("/messages", {
      replyToMessageId: "message-1",
      subject: "Pickup update",
      familyId: ["family-1", "family-2"],
      empty: undefined,
    }),
    "/messages?replyToMessageId=message-1&subject=Pickup+update&familyId=family-1&familyId=family-2",
  );
  assert.equal(pathWithSearchParams("/dashboard", {}), "/dashboard");
});

test("parent app store metadata starts at the parent-only login entry", () => {
  const manifest = buildStoreAppManifest(storeApps.parent);
  assert.equal(storeApps.parent.bundleId, "com.brunerdigital.thebeesuite.parent");
  assert.equal(storeApps.parent.sku, "BEE-SUITE-PARENT-IOS");
  assert.equal(manifest.name, "BEE Suite Parent Portal");
  assert.equal(manifest.start_url, "/parents");
  assert.equal(manifest.shortcuts?.[0]?.url, "/parent-portal");
});

test("web app login routes teacher accounts into teacher-safe workflows", () => {
  assert.equal(loginHrefForNextPath("/teacher-portal"), "/teachers?next=%2Fteacher-portal");
  assert.equal(loginHrefForNextPath("/dashboard"), "/directors?next=%2Fdashboard");
  assert.equal(resolvePostLoginPath({ role: UserRole.TEACHER, requestedNext: "/dashboard" }), "/teacher-portal#teacher-roster");
  assert.equal(resolvePostLoginPath({ role: UserRole.TEACHER, requestedNext: "/teacher-portal#teacher-attendance" }), "/teacher-portal#teacher-attendance");
  assert.equal(resolvePostLoginPath({ role: UserRole.TEACHER, requestedNext: "/daily-reports" }), "/daily-reports");
  assert.equal(resolvePostLoginPath({ role: UserRole.TEACHER, requestedNext: "/school-setup" }), "/teacher-portal#teacher-roster");
  assert.equal(resolvePostLoginPath({ role: UserRole.CENTER_DIRECTOR, requestedNext: "/teacher-portal" }), "/classroom-dashboard");
  assert.equal(resolvePostLoginPath({ role: UserRole.BILLING_ADMIN, requestedNext: "/teacher-portal" }), "/dashboard");
  assert.equal(resolvePortalPostLoginPath({ portal: "teachers", role: UserRole.TEACHER, requestedNext: "/dashboard" }), "/teacher-portal#teacher-roster");
  assert.equal(resolvePortalPostLoginPath({ portal: "executives", role: UserRole.CENTER_DIRECTOR, requestedNext: "/dashboard" }), "/dashboard");
});

test("billing guard applies a checkout payment only once per invoice", () => {
  assert.deepEqual(checkoutApplicationGuard({
    invoiceStatus: PaymentStatus.OPEN,
    invoiceBillingAccountId: "acct_1",
    invoiceTotalCents: 12500,
    paymentStatus: PaymentStatus.DRAFT,
    paymentBillingAccountId: "acct_1",
    paymentAmountCents: 12500,
  }), { ok: true });

  assert.deepEqual(checkoutApplicationGuard({
    invoiceStatus: PaymentStatus.OPEN,
    invoiceBillingAccountId: "acct_1",
    invoiceTotalCents: 12500,
    paymentStatus: PaymentStatus.DRAFT,
    paymentBillingAccountId: "acct_1",
    paymentAmountCents: 7500,
    accountCreditAppliedCents: 5000,
  }), { ok: true });

  assert.deepEqual(checkoutApplicationGuard({
    invoiceStatus: PaymentStatus.OPEN,
    invoiceBillingAccountId: "acct_1",
    invoiceTotalCents: 12500,
    paymentStatus: PaymentStatus.DRAFT,
    paymentBillingAccountId: "acct_1",
    paymentAmountCents: 7500,
    accountCreditAppliedCents: 4000,
  }), { ok: false, reason: "amount_mismatch" });

  assert.deepEqual(checkoutApplicationGuard({
    invoiceStatus: PaymentStatus.PAID,
    invoiceBillingAccountId: "acct_1",
    invoiceTotalCents: 12500,
    paymentStatus: PaymentStatus.DRAFT,
    paymentBillingAccountId: "acct_1",
    paymentAmountCents: 12500,
  }), { ok: false, reason: "invoice_not_open" });
  assert.deepEqual(checkoutApplicationGuard({
    invoiceStatus: PaymentStatus.VOID,
    invoiceBillingAccountId: "account-1",
    invoiceTotalCents: 100,
    paymentStatus: PaymentStatus.DRAFT,
    paymentBillingAccountId: "account-1",
    paymentAmountCents: 100,
  }), { ok: false, reason: "invoice_not_open" });

  assert.deepEqual(checkoutApplicationGuard({
    invoiceStatus: PaymentStatus.OPEN,
    invoiceBillingAccountId: "acct_1",
    invoiceTotalCents: 12500,
    paymentStatus: PaymentStatus.DRAFT,
    paymentBillingAccountId: "acct_2",
    paymentAmountCents: 12500,
  }), { ok: false, reason: "billing_account_mismatch" });
});

test("active Stripe checkout detection only blocks draft checkout sessions", () => {
  const expired = Math.floor(Date.now() / 1000) - 60;
  const future = Math.floor(Date.now() / 1000) + 60;

  assert.equal(isActiveStripeCheckoutPayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "checkout_created" },
  }), true);

  assert.equal(isActiveStripeCheckoutPayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "checkout_created", stripeCheckoutSessionExpiresAt: future },
  }), true);

  assert.equal(isActiveStripeCheckoutPayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "checkout_created", stripeCheckoutSessionExpiresAt: expired },
  }), true);

  assert.equal(isActiveStripeCheckoutPayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "checkout_pending", stripeCheckoutSessionExpiresAt: expired },
  }), true);

  assert.equal(isActiveStripeCheckoutPayment({
    status: PaymentStatus.FAILED,
    provider: "stripe",
    customFields: { status: "checkout_created" },
  }), false);

  assert.equal(isActiveStripeCheckoutPayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe_mock",
    customFields: { status: "checkout_created" },
  }), false);
});

test("active family balance payments block overlapping invoice autopay", () => {
  assert.equal(isActiveStripeTerminalPayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe_terminal",
    customFields: { status: "terminal_reader_submission_unknown", paymentScope: "invoice" },
  }), true);
  assert.equal(activeStripeAccountCreditReservationCents({
    status: PaymentStatus.DRAFT,
    provider: "stripe_terminal",
    customFields: { status: "terminal_reader_submission_unknown", accountCreditAppliedCents: "1250" },
  }), 1250);
  assert.equal(activeStripeAccountCreditReservationCents({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "autopay_submission_unknown", accountCreditAppliedCents: 800 },
  }), 800);
  assert.equal(activeStripeAccountCreditReservationCents({
    status: PaymentStatus.FAILED,
    provider: "stripe_terminal",
    customFields: { status: "terminal_failed", accountCreditAppliedCents: 1250 },
  }), 0);

  assert.equal(isActiveStripeFamilyBalancePayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "checkout_pending", paymentScope: "family_balance" },
  }), true);

  assert.equal(isActiveStripeFamilyBalancePayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe_terminal",
    customFields: { status: "terminal_reader_submission_unknown", paymentScope: "family_balance" },
  }), true);

  assert.equal(isActiveStripeFamilyBalancePayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "director_saved_method_processing", paymentScope: "family_balance" },
  }), true);

  assert.equal(isActiveStripeFamilyBalancePayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "paid_processing", paymentScope: "family_balance" },
  }), true);

  assert.equal(isActiveStripeFamilyBalancePayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe_terminal",
    customFields: { status: "terminal_processing", paymentScope: "family_balance" },
  }), true);

  assert.equal(isActiveStripeFamilyBalancePayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "checkout_submission_unknown", paymentScope: "family_balance" },
  }), true);

  assert.equal(isActiveStripeFamilyBalancePayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "checkout_pending", paymentScope: "invoice" },
  }), false);

  assert.equal(isActiveStripeFamilyBalancePayment({
    status: PaymentStatus.PAID,
    provider: "stripe",
    customFields: { status: "paid", paymentScope: "family_balance" },
  }), false);
});

test("Stripe payment claims mutually exclude family balance and invoice collection", () => {
  assert.equal(stripePaymentClaimConflict({
    scope: "invoice_collection",
    invoiceId: "invoice_1",
    payment: {
      id: "family_payment",
      status: PaymentStatus.DRAFT,
      provider: "stripe",
      customFields: { status: "director_saved_method_processing", paymentScope: "family_balance" },
    },
  }), "active_family_balance");

  assert.equal(stripePaymentClaimConflict({
    scope: "family_balance",
    payment: {
      id: "autopay_payment",
      status: PaymentStatus.DRAFT,
      provider: "stripe",
      customFields: { status: "autopay_pending", invoiceId: "invoice_1" },
    },
  }), "active_invoice_collection");

  assert.equal(stripePaymentClaimConflict({
    scope: "family_balance",
    payment: {
      id: "terminal_payment",
      status: PaymentStatus.DRAFT,
      provider: "stripe_terminal",
      customFields: { status: "terminal_processing", invoiceId: "invoice_1", paymentScope: "invoice" },
    },
  }), "active_invoice_collection");
});

test("unknown Stripe submissions stay active and retry the same idempotent request", async () => {
  assert.equal(isStripeSubmissionUnknownPayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "autopay_submission_unknown" },
  }), true);
  assert.equal(isStripeSubmissionUnknownPayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe_terminal",
    customFields: { status: "terminal_reader_submission_unknown" },
  }), true);
  assert.equal(isActiveStripeAutopayPayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "autopay_submission_unknown" },
  }), true);

  let calls = 0;
  const recovered = await reconcileIdempotentStripeSubmission(async () => {
    calls += 1;
    if (calls === 1) throw new Error("response lost");
    return { ok: true, id: "pi_original" };
  });
  assert.deepEqual(recovered, { resolved: true, value: { ok: true, id: "pi_original" }, retried: true });
  assert.equal(calls, 2);

  const unresolved = await reconcileIdempotentStripeSubmission(async () => {
    throw new Error("still unavailable");
  });
  assert.deepEqual(unresolved, { resolved: false, value: null, retried: true });

  assert.equal(isAmbiguousStripeSubmissionResult({ ok: false, providerStatus: 500 }), true);
  assert.equal(isAmbiguousStripeSubmissionResult({ ok: false, providerStatus: 402 }), false);
  let httpCalls = 0;
  const recoveredHttpFailure = await reconcileIdempotentStripeSubmission(async () => {
    httpCalls += 1;
    return httpCalls === 1
      ? { ok: false, providerStatus: 500, acceptanceUnknown: true }
      : { ok: true, id: "pi_from_idempotency_key" };
  });
  assert.deepEqual(recoveredHttpFailure, {
    resolved: true,
    value: { ok: true, id: "pi_from_idempotency_key" },
    retried: true,
  });

  const unresolvedHttpFailure = await reconcileIdempotentStripeSubmission(async () => ({
    ok: false,
    providerStatus: 503,
    acceptanceUnknown: true,
  }));
  assert.deepEqual(unresolvedHttpFailure, { resolved: false, value: null, retried: true });

  let definitiveFailureCalls = 0;
  const definitiveFailure = await reconcileIdempotentStripeSubmission(async () => {
    definitiveFailureCalls += 1;
    return { ok: false, providerStatus: 402 };
  });
  assert.deepEqual(definitiveFailure, {
    resolved: true,
    value: { ok: false, providerStatus: 402 },
    retried: false,
  });
  assert.equal(definitiveFailureCalls, 1);
});

test("checkout draft resolution stays on the account where the session was created", () => {
  assert.equal(
    stripeCheckoutDraftConnectedAccountId(
      { customFields: { stripeConnectedAccountId: "acct_source" } },
      "acct_current",
    ),
    "acct_source",
  );
  assert.equal(
    stripeCheckoutDraftConnectedAccountId({ customFields: {} }, "acct_current"),
    "acct_current",
  );
  assert.equal(
    stripeCheckoutDraftConnectedAccountId(
      { customFields: { stripeConnectedAccountId: null } },
      "acct_current",
    ),
    null,
  );
  assert.equal(
    stripeCheckoutDraftConnectedAccountId(
      { customFields: { stripeConnectedAccountId: "  " } },
      "acct_current",
    ),
    null,
  );
});

test("active Stripe checkout summary identifies ACH processing state", () => {
  const payment = {
    id: "pay_1",
    amountCents: 25500,
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    externalIdPlaceholder: "cs_live_123",
    customFields: {
      status: "checkout_created",
      paymentMethodCategory: "ach",
      stripePaymentIntentId: "pi_123",
      stripePaymentIntentStatus: "processing",
    },
  };

  assert.deepEqual(activeStripeCheckoutPaymentSummary(payment), {
    id: "pay_1",
    amountCents: 25500,
    status: "checkout_created",
    paymentMethodCategory: "ach",
    requestedPaymentMethodCategory: null,
    bankAccountVerificationMethod: null,
    stripeCheckoutSessionId: "cs_live_123",
    stripePaymentIntentId: "pi_123",
    stripePaymentIntentStatus: "processing",
    stripePaymentStatus: null,
    checkoutTotalCents: null,
    feeDisclosureVersion: null,
  });
  assert.match(activeStripeCheckoutPaymentMessage(payment), /bank payment is already processing/i);
});

test("unsubmitted bank Checkout uses pending wording until Stripe confirms processing", () => {
  const message = activeStripeCheckoutPaymentMessage({
    id: "pay_unsubmitted_ach",
    amountCents: 25500,
    externalIdPlaceholder: "cs_live_unsubmitted",
    customFields: {
      status: "checkout_created",
      paymentMethodCategory: "ach",
    },
  });

  assert.match(message, /checkout session is already pending/i);
  assert.doesNotMatch(message, /Paid — processing/i);
});

test("Stripe checkout refresh preserves a confirmed paid-processing lifecycle", () => {
  const source = readFileSync("src/lib/stripe-checkout-drafts.ts", "utf8");
  assert.match(source, /fields\.status === "paid_processing" \? "paid_processing" : "checkout_pending"/);
});

test("Stripe checkout draft clear rules preserve real processing payments", () => {
  const now = new Date("2026-07-02T21:00:00.000Z");

  assert.equal(stripeCheckoutDraftClearReason({
    id: "cs_expired",
    status: "expired",
    paymentStatus: "unpaid",
  }, now), "expired");

  assert.equal(stripeCheckoutDraftClearReason({
    id: "cs_open_old",
    status: "open",
    paymentStatus: "unpaid",
    createdAt: "2026-07-02T20:00:00.000Z",
    paymentIntentId: null,
  }, now), "stale_open");

  assert.equal(stripeCheckoutDraftClearReason({
    id: "cs_open_retryable_old",
    status: "open",
    paymentStatus: "unpaid",
    createdAt: "2026-07-02T20:00:00.000Z",
    paymentIntentId: "pi_requires_method",
    paymentIntentStatus: "requires_payment_method",
  }, now), "stale_open");

  assert.equal(stripeCheckoutDraftClearReason({
    id: "cs_open_processing_old",
    status: "open",
    paymentStatus: "unpaid",
    createdAt: "2026-07-02T20:00:00.000Z",
    paymentIntentId: "pi_processing",
    paymentIntentStatus: "processing",
  }, now), null);

  assert.equal(stripeCheckoutDraftClearReason({
    id: "cs_open_recent",
    status: "open",
    paymentStatus: "unpaid",
    createdAt: "2026-07-02T20:45:00.000Z",
    paymentIntentId: null,
  }, now), null);

  assert.equal(stripeCheckoutDraftClearReason({
    id: "cs_processing",
    status: "complete",
    paymentStatus: "unpaid",
    paymentIntentId: "pi_processing",
    paymentIntentStatus: "processing",
  }, now), null);

  assert.equal(stripeCheckoutDraftClearReason({
    id: "cs_failed",
    status: "complete",
    paymentStatus: "unpaid",
    paymentIntentId: "pi_failed",
    paymentIntentStatus: "requires_payment_method",
  }, now), "failed_intent");
});

test("active Stripe autopay detection blocks draft off-session attempts", () => {
  assert.equal(isActiveStripeAutopayPayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "autopay_processing" },
  }), true);

  assert.equal(isActiveStripeAutopayPayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "autopay_succeeded_pending_webhook" },
  }), true);

  assert.equal(isActiveStripeAutopayPayment({
    status: PaymentStatus.DRAFT,
    provider: "stripe",
    customFields: { status: "stored_method_processing" },
  }), true);

  assert.equal(isActiveStripeAutopayPayment({
    status: PaymentStatus.FAILED,
    provider: "stripe",
    customFields: { status: "autopay_processing" },
  }), false);
});

test("record mutation guard blocks cross-scope updates", () => {
  assert.deepEqual(scopedUpdateGuard({
    entity: "Family",
    expectedScopeId: "center_a",
    actualScopeId: "center_a",
    scopeLabel: "center",
  }), { ok: true });

  assert.deepEqual(scopedUpdateGuard({
    entity: "Family",
    expectedScopeId: "center_a",
    actualScopeId: "center_b",
    scopeLabel: "center",
  }), {
    ok: false,
    status: 403,
    error: "Family is not linked to the requested center.",
  });

  assert.deepEqual(staffTenantGuard("tenant_a", "tenant_b"), {
    ok: false,
    status: 409,
    error: "That email belongs to a different tenant.",
  });

  assert.deepEqual(classroomFamilyGuard("center_a", "center_b"), {
    ok: false,
    status: 403,
    error: "Classroom is not linked to this family center.",
  });

  assert.deepEqual(centerScopedAccessGuard({
    centerId: null,
    hasTenantWideAccess: false,
    hasCenterAccess: false,
    resourceLabel: "Child",
  }), {
    ok: false,
    status: 403,
    error: "Child is not linked to an accessible center.",
  });
});

test("attendance guard blocks duplicate check-ins and checkout-before-checkin", () => {
  assert.deepEqual(validateNextCheckAction("check_in", null), { ok: true });
  assert.deepEqual(validateNextCheckAction("check_in", "check_in"), {
    ok: false,
    error: "Child is already checked in for today.",
  });
  assert.deepEqual(validateNextCheckAction("check_out", "check_in"), { ok: true });
  assert.deepEqual(validateNextCheckAction("check_out", "check_out"), {
    ok: false,
    error: "Child must be checked in before check-out.",
  });
  assert.deepEqual(validateSelectedChildren({
    requestedChildIds: ["child_a", "child_b"],
    allowedChildIds: ["child_a"],
  }), {
    ok: false,
    status: 403,
    error: "One or more selected children are not linked to this guardian at this school.",
    unauthorizedChildIds: ["child_b"],
  });
});

test("service day uses the center time zone rather than server-local midnight", () => {
  assert.equal(
    startOfServiceDay(new Date("2026-05-27T15:00:00.000Z"), "America/New_York").toISOString(),
    "2026-05-27T04:00:00.000Z",
  );
  assert.equal(
    startOfServiceDay(new Date("2026-01-27T15:00:00.000Z"), "America/New_York").toISOString(),
    "2026-01-27T05:00:00.000Z",
  );
});

test("kiosk PIN hashing fails closed in production without a PIN secret", () => {
  const mutableEnv = process.env as Record<string, string | undefined>;
  const originalNodeEnv = mutableEnv.NODE_ENV;
  const originalPinSecret = mutableEnv.PIN_HASH_SECRET;
  const originalAuthSecret = mutableEnv.AUTH_SECRET;
  try {
    mutableEnv.NODE_ENV = "production";
    delete mutableEnv.PIN_HASH_SECRET;
    delete mutableEnv.AUTH_SECRET;
    assert.throws(() => hashGuardianPin("guardian_1", "1234"), /PIN_HASH_SECRET is required/);

    mutableEnv.PIN_HASH_SECRET = "test-pin-secret";
    const hash = hashGuardianPin("guardian_1", "1234");
    assert.equal(verifyGuardianPin("guardian_1", "1234", hash), true);
    assert.equal(verifyGuardianPin("guardian_1", "4321", hash), false);
  } finally {
    if (originalNodeEnv === undefined) delete mutableEnv.NODE_ENV;
    else mutableEnv.NODE_ENV = originalNodeEnv;
    if (originalPinSecret === undefined) delete mutableEnv.PIN_HASH_SECRET;
    else mutableEnv.PIN_HASH_SECRET = originalPinSecret;
    if (originalAuthSecret === undefined) delete mutableEnv.AUTH_SECRET;
    else mutableEnv.AUTH_SECRET = originalAuthSecret;
  }
});

test("Supabase auth URL has no hardcoded project fallback", () => {
  assert.equal(cleanSupabaseUrl("https://example.supabase.co/"), "https://example.supabase.co");
  assert.equal(cleanSupabaseUrl(""), "");
  assert.equal(cleanSupabaseUrl(undefined), "");
});

test("password reset redirects can safely return invited parents to the portal", () => {
  assert.equal(
    buildPasswordResetRedirectUrl({
      appBaseUrl: "https://app.example.com",
      requestUrl: "https://app.example.com/api/parent/invitations",
      nextPath: PARENT_PORTAL_PATH,
    }),
    "https://app.example.com/reset-password?next=%2Fparent-portal",
  );

  assert.equal(
    buildPasswordResetRedirectUrl({
      configuredRedirectUrl: "https://thebeesuite.io/reset-password",
      requestUrl: "https://ignored.example.com/api/auth/forgot-password",
      nextPath: PARENT_PORTAL_PATH,
    }),
    "https://thebeesuite.io/reset-password?next=%2Fparent-portal",
  );

  assert.equal(safePasswordResetNextPath("//evil.example.com"), "");
  assert.equal(safePasswordResetNextPath("/login?next=/parent-portal"), "");
});

test("password reset links stay HTTPS on every public host", () => {
  assert.equal(
    buildPasswordResetRedirectUrl({
      configuredRedirectUrl: "http://auth.example.com/reset-password",
      nextPath: PARENT_PORTAL_PATH,
    }),
    "https://auth.example.com/reset-password?next=%2Fparent-portal",
  );

  assert.equal(
    buildPasswordResetTokenUrl({
      appBaseUrl: "http://pilot.example.com",
      tokenHash: "hash_123",
    }),
    "https://pilot.example.com/reset-password#token_hash=hash_123&type=recovery",
  );

  assert.equal(
    buildPasswordResetTokenUrl({
      redirectUrl: "http://auth.example.com/custom-reset?source=email",
      tokenHash: "hash_123",
      nextPath: PARENT_PORTAL_PATH,
    }),
    "https://auth.example.com/custom-reset?source=email&next=%2Fparent-portal#token_hash=hash_123&type=recovery",
  );

  const mutableEnv = process.env as Record<string, string | undefined>;
  const originalNodeEnv = mutableEnv.NODE_ENV;
  try {
    mutableEnv.NODE_ENV = "test";
    assert.equal(
      buildPasswordResetRedirectUrl({ appBaseUrl: "http://localhost:3000" }),
      "http://localhost:3000/reset-password",
    );

    mutableEnv.NODE_ENV = "production";
    assert.equal(
      buildPasswordResetRedirectUrl({ appBaseUrl: "http://localhost:3000" }),
      "https://thebeesuite.io/reset-password",
    );
  } finally {
    if (originalNodeEnv === undefined) delete mutableEnv.NODE_ENV;
    else mutableEnv.NODE_ENV = originalNodeEnv;
  }
});

test("public parent links never expose Vercel deployment hosts", () => {
  assert.equal(
    buildPublicAppBaseUrl({
      requestUrl: "https://the-bee-suite-preview-brunerdigitals-projects.vercel.app/api/parent/invitations",
      vercelUrl: "the-bee-suite-preview-brunerdigitals-projects.vercel.app",
    }),
    CANONICAL_APP_BASE_URL,
  );

  assert.equal(
    canonicalizePublicUrl("https://the-bee-suite-beta.vercel.app/parent-portal"),
    "https://thebeesuite.io/parent-portal",
  );
  assert.equal(
    canonicalizePublicUrl("http://thebeesuite.io/parents"),
    "https://thebeesuite.io/parents",
  );
  assert.equal(
    canonicalizePublicUrl("https://www.thebeesuite.io/parents"),
    "https://thebeesuite.io/parents",
  );
  assert.equal(
    buildPublicAppBaseUrl({
      configuredAppUrl: "http://www.thebeesuite.io",
      requestUrl: "http://www.thebeesuite.io/api/parent/invitations",
    }),
    CANONICAL_APP_BASE_URL,
  );

  assert.equal(
    buildPasswordResetRedirectUrl({
      configuredRedirectUrl: "https://the-bee-suite-beta.vercel.app/reset-password",
      nextPath: PARENT_PORTAL_PATH,
    }),
    "https://thebeesuite.io/reset-password?next=%2Fparent-portal",
  );

  assert.equal(
    buildPasswordResetTokenUrl({
      appBaseUrl: "https://the-bee-suite-beta.vercel.app",
      tokenHash: "hash_123",
      nextPath: PARENT_PORTAL_PATH,
    }),
    "https://thebeesuite.io/reset-password?next=%2Fparent-portal#token_hash=hash_123&type=recovery",
  );
});

test("external payment session callbacks use the canonical secure payment URL", () => {
  const externalSessionRoutes = [
    "src/app/api/billing/checkout-session/route.ts",
    "src/app/api/billing/family-payment/route.ts",
    "src/app/api/billing/payment-method-request/checkout/route.ts",
    "src/app/api/billing/payment-method-session/route.ts",
    "src/app/api/billing/payment-method-request/session/route.ts",
    "src/app/api/billing/software-payment-method/route.ts",
    "src/app/api/billing/connect/onboard/route.ts",
    "src/app/api/billing/connect/refresh/route.ts",
    "src/app/api/terminal-store/checkout-session/route.ts",
  ];

  for (const route of externalSessionRoutes) {
    const source = readFileSync(route, "utf8");
    assert.match(source, /getSecurePaymentAppBaseUrl\(request\.url\)/, `${route} must use the canonical secure payment URL helper`);
    assert.doesNotMatch(source, /getAppBaseUrl\(request\.url\)/, `${route} must not trust a configurable or request-derived payment callback host`);
    assert.doesNotMatch(source, /request\.nextUrl\.origin/, `${route} must not leak deployment preview origins to external providers`);
  }
});

test("parent portal invite copy explains the app login, kiosk PIN, ACH, and family tools", () => {
  const loginUrl = "https://thebeesuite.io/parents";
  const text = buildParentPortalInvitationText({
    guardianName: "Taylor Parent",
    centerLabel: "Kid City Kokomo",
    email: "taylor@example.com",
    loginUrl,
  });

  assert.equal(buildParentPortalUrl("https://thebeesuite.io/"), "https://thebeesuite.io/parent-portal");
  assert.match(text, /Email: taylor@example\.com/);
  assert.match(text, /Password from your school invitation: BusyBees/);
  assert.match(text, /can keep this password or choose a private password anytime/);
  assert.match(text, /private 4 digit kiosk PIN/);
  assert.doesNotMatch(text, /last 4 digits of your phone number/);
  assert.match(text, /Complete these steps in order/);
  assert.match(text, /Stop and contact the school before continuing if anything is wrong/);
  assert.match(text, /billing or payment setup only if your school separately tells you/);
  assert.match(text, /reports, incidents, photos/);
  assert.match(text, /use only an address beginning with https:\/\/thebeesuite\.io/);
  assert.match(text, /Safari says Not Secure/);
  assert.doesNotMatch(text, /vercel\.app/i);

  const html = buildParentPortalInvitationHtml({
    guardianName: "Taylor Parent",
    centerLabel: "Kid City Kokomo",
    email: "taylor@example.com",
    loginUrl,
    branding: {
      name: "Kid City USA",
      tagline: "Where Kids Can BEE Kids",
      logoSrc: "/brand/kid-city-usa/logo-horizontal.png",
      logoAlt: "Kid City USA logo",
    },
  });
  assert.match(html, /https:\/\/thebeesuite\.io\/brand\/kid-city-usa\/logo-horizontal\.png/);
  assert.match(html, /Start Parent Setup/);
  assert.match(html, /Complete these steps in order/);
  assert.match(html, /BusyBees/);
  assert.match(html, /can keep this password or choose a private password anytime/);
});

test("parent document request emails use guardian personal emails and private password copy", () => {
    const recipients = parentDocumentRequestRecipientOptions([
      { id: "guardian_1", fullName: "Taylor Parent", email: "Taylor@Example.com", userId: "user_1" },
      { id: "guardian_2", fullName: "Duplicate Parent", email: "taylor@example.com", userId: "user_1" },
      { id: "guardian_3", fullName: "No Email", email: "", userId: null },
    ]);
    assert.equal(recipients.length, 1);
    assert.equal(recipients[0].email, "taylor@example.com");
    assert.deepEqual(recipients[0].guardianIds, ["guardian_1", "guardian_2"]);

    const text = buildParentDocumentRequestEmailText({
      recipientLabel: "Taylor Parent",
      familyName: "Taylor Family",
      childName: "Avery Taylor",
      centerLabel: "Kokomo",
      documentName: "Immunization Record",
      actionLabel: "upload or submit",
      accessUrl: "https://thebeesuite.io/parent-portal#documents",
    });
    assert.match(text, /Kokomo is requesting Immunization Record for Avery Taylor in The BEE Suite\./);
    assert.match(text, /Open the branded parent form: https:\/\/thebeesuite\.io\/parent-portal#documents/);
    assert.match(text, /guardian email where you received this message/);
    assert.match(text, /your private password/);
    assert.doesNotMatch(text, /BusyBees|default password/i);
    assert.doesNotMatch(text, /vercel\.app/i);
});

test("director launch setup checklist auto-completes from app evidence", () => {
  const automatic = deriveDirectorLaunchAutoCompletedIds({
    schoolProfileReady: true,
    classroomsReady: true,
    staffReady: true,
    schoolDataReady: true,
    documentsReady: true,
    tuitionBillingReady: true,
    parentPortalReady: true,
    attendanceReady: true,
    communicationsReady: true,
    calendarFteReady: true,
    complianceReady: true,
    enrollmentReady: true,
    reportsReady: true,
  });

  assert.ok(automatic.includes("login-school-profile"));
  assert.ok(automatic.includes("required-documents"));
  assert.ok(automatic.includes("parent-portal"));
  assert.ok(!automatic.includes("launch-smoke-test"));
  assert.deepEqual(
    mergeSetupChecklistCompletedIds({
      manualCompletedIds: ["launch-smoke-test", "parent-portal"],
      automaticCompletedIds: automatic,
    }).filter((id) => id === "parent-portal"),
    ["parent-portal"],
  );
});

test("director launch checklist does not infer readiness from the existence of partial records", () => {
  const automatic = deriveDirectorLaunchAutoCompletedIds({
    schoolProfileReady: false,
    classroomsReady: false,
    staffReady: false,
    schoolDataReady: false,
    documentsReady: false,
    tuitionBillingReady: false,
    parentPortalReady: false,
    communicationsReady: false,
    calendarFteReady: false,
    complianceReady: false,
    payoutReady: false,
  });
  assert.deepEqual(automatic, []);
});

test("parent portal navigation is limited to the parent portal workspace", () => {
  assert.equal(canAccessModule({ role: UserRole.PARENT_GUARDIAN }, "parent-portal"), true);
  assert.equal(canAccessModule({ role: UserRole.PARENT_GUARDIAN }, "messages"), false);
  assert.equal(canAccessModule({ role: UserRole.PARENT_GUARDIAN }, "notifications"), false);
  assert.equal(canAccessModule({ role: UserRole.PARENT_GUARDIAN }, "dashboard"), false);
  assert.equal(canAccessModule({ role: UserRole.PARENT_GUARDIAN }, "documents"), false);
  assert.equal(canAccessModule({ role: UserRole.PARENT_GUARDIAN }, "help"), false);
  assert.equal(canAccessModule({ role: UserRole.AUTHORIZED_PICKUP }, "parent-portal"), true);
  assert.equal(canAccessModule({ role: UserRole.AUTHORIZED_PICKUP }, "notifications"), false);
  assert.equal(canAccessModule({ role: UserRole.AUTHORIZED_PICKUP }, "help"), false);
});

test("Stripe checkout draft replacement rules supersede recoverable open drafts", () => {
  const openSession = {
    id: "cs_open_recent",
    status: "open",
    paymentStatus: "unpaid",
    createdAt: "2026-07-02T20:45:00.000Z",
    paymentIntentId: null,
  };

  assert.equal(stripeCheckoutDraftReplacementReason({
    session: openSession,
    pendingPayment: { amountCents: 25_000, paymentMethodCategory: "link_bank" },
    requestedPaymentMethodCategory: "card",
    expectedAmountCents: 25_000,
  }), "superseded_payment_method");

  assert.equal(stripeCheckoutDraftReplacementReason({
    session: openSession,
    pendingPayment: { amountCents: 26_000, paymentMethodCategory: "link_bank" },
    requestedPaymentMethodCategory: "link_bank",
    expectedAmountCents: 2_500,
  }), "superseded_amount");

  assert.equal(stripeCheckoutDraftReplacementReason({
    session: openSession,
    pendingPayment: { amountCents: 25_000, paymentMethodCategory: "link_bank" },
    requestedPaymentMethodCategory: "link_bank",
    expectedAmountCents: 25_000,
  }), null);

  assert.equal(stripeCheckoutDraftReplacementReason({
    session: openSession,
    pendingPayment: {
      amountCents: 25_000,
      checkoutTotalCents: 25_725,
      feeDisclosureVersion: "parent-paid-card-processing-legacy",
      paymentMethodCategory: "card",
    },
    requestedPaymentMethodCategory: "card",
    expectedAmountCents: 25_000,
    expectedCheckoutTotalCents: 25_000,
    expectedFeeDisclosureVersion: "school-paid-processing-2026-08-04-v1",
  }), "superseded_fee_policy");

  assert.equal(stripeCheckoutDraftReplacementReason({
    session: openSession,
    pendingPayment: {
      amountCents: 25_000,
      checkoutTotalCents: 25_000,
      feeDisclosureVersion: "school-paid-processing-2026-08-04-v1",
      paymentMethodCategory: "card",
    },
    requestedPaymentMethodCategory: "card",
    expectedAmountCents: 25_000,
    expectedCheckoutTotalCents: 25_000,
    expectedFeeDisclosureVersion: "school-paid-processing-2026-08-04-v1",
  }), null);

  assert.equal(stripeCheckoutDraftReplacementReason({
    session: {
      id: "cs_processing",
      status: "complete",
      paymentStatus: "unpaid",
      paymentIntentId: "pi_processing",
      paymentIntentStatus: "processing",
    },
    pendingPayment: { amountCents: 25_000, paymentMethodCategory: "link_bank" },
    requestedPaymentMethodCategory: "card",
    expectedAmountCents: 25_000,
  }), null);
});

test("login rate limit blocks repeated attempts for the same key", () => {
  const key = `test-login:${Date.now()}:${Math.random()}`;
  assert.equal(checkRateLimit({ key, limit: 2, windowMs: 60_000 }).ok, true);
  assert.equal(checkRateLimit({ key, limit: 2, windowMs: 60_000 }).ok, true);
  assert.equal(checkRateLimit({ key, limit: 2, windowMs: 60_000 }).ok, false);
});

test("session version guard invalidates stale signed cookies", () => {
  assert.equal(readSessionVersion(null), 0);
  assert.equal(readSessionVersion(3), 3);
  assert.equal(readSessionVersion(-1), 0);
  assert.equal(sessionMatchesCurrentVersion({ sessionVersion: 3 }, 3), true);
  assert.equal(sessionMatchesCurrentVersion({ sessionVersion: 2 }, 3), false);
  assert.equal(sessionMatchesCurrentVersion({}, 1), false);
  assert.equal(sessionMatchesCurrentVersion({}, 0), true);
});

test("device sessions classify app modes and tablet devices", () => {
  const fireTabletUa = "Mozilla/5.0 (Linux; Android 9; KFMUWI) AppleWebKit/537.36 Silk/115.4.1 like Chrome/115.0 Safari/537.36";
  const ipadUa = "Mozilla/5.0 (iPad; CPU OS 17_2 like Mac OS X) AppleWebKit/605.1.15 Version/17.2 Mobile/15E148 Safari/604.1";
  assert.equal(appModeFromPath("/check-in/kokomo"), "kiosk");
  assert.equal(appModeFromPath("/parent-portal"), "parent");
  assert.equal(normalizeDeviceAppMode("invalid", "/teacher-portal"), "teacher");
  assert.equal(inferDeviceType(fireTabletUa), "tablet");
  assert.equal(inferDeviceType("Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) Mobile/15E148"), "phone");
  assert.equal(buildDeviceSessionLabel({ appMode: "teacher", deviceType: "tablet", userAgent: ipadUa }), "Teacher app on iPad");
});

test("demo fallback data is limited to seeded demo accounts", () => {
  assert.equal(canViewDemoFallbackData({
    email: demoAccountEmails.executive,
    role: UserRole.BRAND_ADMIN,
  }), true);
  assert.equal(canViewDemoFallbackData({
    email: ` ${demoAccountEmails.school.toUpperCase()} `,
    role: UserRole.CENTER_DIRECTOR,
  }), true);
  assert.equal(canViewDemoFallbackData({
    email: demoAccountEmails.teacher,
    role: UserRole.TEACHER,
  }), true);
  assert.equal(canViewDemoFallbackData({
    email: "brenden@kidcityusa.com",
    role: UserRole.PLATFORM_OWNER,
  }), false);
  assert.equal(canViewDemoFallbackData({
    email: "marie@kidcityusa.com",
    role: UserRole.BRAND_ADMIN,
  }), false);
  assert.equal(canViewDemoFallbackData({ role: UserRole.REGIONAL_MANAGER }), false);
});

test("demo login aliases resolve to the Kid City demo users", () => {
  assert.equal(resolveLoginIdentifier("demoschool"), demoAccountEmails.school);
  assert.equal(resolveLoginIdentifier("demoschool@demo.thebeesuite.io"), demoAccountEmails.school);
  assert.equal(resolveLoginIdentifier("demo teacher@kidcityusa.com"), demoAccountEmails.teacher);
  assert.equal(resolveLoginIdentifier("demoteacher"), demoAccountEmails.teacher);
});

test("parent portal guards require family-scoped messages and guardian acknowledgements", () => {
  assert.deepEqual(parentPortalFamilyScopeWhere({ userId: "parent_1", requestedFamilyId: "family_2" }), {
    id: "family_2",
    guardians: { some: { userId: "parent_1" } },
  });
  assert.deepEqual(parentPortalFamilyScopeWhere({ userId: "parent_1" }), {
    guardians: { some: { userId: "parent_1" } },
  });
  assert.deepEqual(canCreateFamilyMessage({
    isParentGuardian: true,
    canManageOperations: false,
    familyId: null,
  }), {
    ok: false,
    status: 400,
    error: "Parent messages must be linked to a family.",
  });
  assert.deepEqual(canCreateFamilyMessage({
    isParentGuardian: true,
    canManageOperations: false,
    familyId: "family_1",
  }), { ok: true });
  assert.deepEqual(canCreateFamilyMessage({
    isParentGuardian: false,
    canManageOperations: false,
    canManageClassroomTasks: true,
    familyId: "family_1",
  }), { ok: true });
  assert.deepEqual(canCreateFamilyMessage({
    isParentGuardian: false,
    canManageOperations: false,
    canManageClassroomTasks: true,
    familyId: null,
  }), {
    ok: false,
    status: 403,
    error: "Message creation is not allowed for this role.",
  });
  assert.deepEqual(canMessageClassroomFamily({
    assignedClassroomId: "classroom_1",
    familyChildClassroomIds: ["classroom_1", "classroom_2"],
  }), { ok: true });
  assert.deepEqual(canMessageClassroomFamily({
    assignedClassroomId: "classroom_3",
    familyChildClassroomIds: ["classroom_1", "classroom_2"],
  }), {
    ok: false,
    status: 403,
    error: "Family is outside your assigned classroom.",
  });
  assert.deepEqual(canAcknowledgeIncident({ isLinkedGuardian: false }), {
    ok: false,
    status: 403,
    error: "Only a linked parent or guardian can acknowledge this incident.",
  });
  assert.deepEqual(canAccessFamilyRecord({
    isParentGuardian: true,
    isLinkedGuardian: false,
    hasCenterAccess: true,
  }), {
    ok: false,
    status: 403,
    error: "You do not have access to this family.",
  });
  assert.deepEqual(canAccessFamilyRecord({
    isParentGuardian: false,
    isLinkedGuardian: false,
    hasCenterAccess: false,
  }), {
    ok: false,
    status: 403,
    error: "You do not have access to this family.",
  });
  assert.deepEqual(canRequestAccountDeletion({
    isParentGuardian: false,
    isLinkedGuardian: true,
    retentionNoticeAccepted: true,
  }), {
    ok: false,
    status: 403,
    error: "Only linked parent accounts can request parent portal account deletion.",
  });
  assert.deepEqual(canRequestAccountDeletion({
    isParentGuardian: true,
    isLinkedGuardian: false,
    retentionNoticeAccepted: true,
  }), {
    ok: false,
    status: 403,
    error: "You do not have access to this guardian profile.",
  });
  assert.deepEqual(canRequestAccountDeletion({
    isParentGuardian: true,
    isLinkedGuardian: true,
    retentionNoticeAccepted: false,
  }), {
    ok: false,
    status: 400,
    error: "Confirm the childcare record retention notice before submitting the request.",
  });
  assert.deepEqual(canRequestAccountDeletion({
    isParentGuardian: true,
    isLinkedGuardian: true,
    retentionNoticeAccepted: true,
  }), { ok: true });
});

test("message visibility keeps direct staff threads participant-scoped", () => {
  assert.deepEqual(buildVisibleMessageWhere({
    userId: "teacher_1",
    familyScopeWhere: { id: "__no_teacher_classroom__" },
    allCenters: false,
    teacherMessageScope: true,
  }), {
    OR: [
      { family: { is: { id: "__no_teacher_classroom__" } } },
      {
        familyId: null,
        threadKey: { startsWith: "staff:" },
        OR: [{ senderId: "teacher_1" }, { assignedToId: "teacher_1" }],
      },
    ],
  });

  assert.deepEqual(buildVisibleMessageWhere({
    userId: "director_1",
    familyScopeWhere: { centerId: { in: ["center_1"] } },
    allCenters: false,
    teacherMessageScope: false,
  }), {
    OR: [
      { family: { is: { centerId: { in: ["center_1"] } } } },
      {
        familyId: null,
        OR: [
          { threadKey: null },
          { NOT: { threadKey: { startsWith: "staff:" } } },
        ],
      },
      {
        familyId: null,
        threadKey: { startsWith: "staff:" },
        OR: [{ senderId: "director_1" }, { assignedToId: "director_1" }],
      },
    ],
  });
});

test("media guard requires secure upload and matching daily report child", () => {
  assert.deepEqual(validateMediaUploadInput({
    hasUploadedFile: false,
    photoUrl: "https://example.com/photo.jpg",
  }), {
    ok: false,
    status: 400,
    error: "Photo URLs are not accepted for new media. Upload a photo file so it can be stored securely.",
  });
  assert.deepEqual(validateMediaUploadInput({
    hasUploadedFile: true,
    photoUrl: "",
  }), { ok: true });
  assert.deepEqual(validateDailyReportMediaLink({
    dailyReportChildId: "child_a",
    childId: "child_b",
  }), {
    ok: false,
    status: 403,
    error: "Daily report is not linked to this child.",
  });
});

test("parent portal invitation and document guards enforce tenant and family boundaries", () => {
  assert.deepEqual(canInviteGuardianToPortal({
    canManageOperations: false,
    hasCenterAccess: true,
    guardianEmail: "parent@example.com",
    targetTenantId: "tenant_a",
  }), {
    ok: false,
    status: 403,
    error: "Parent portal invitations are not allowed for this role.",
  });

  assert.deepEqual(canInviteGuardianToPortal({
    canManageOperations: true,
    hasCenterAccess: true,
    guardianEmail: "",
    targetTenantId: "tenant_a",
  }), {
    ok: false,
    status: 400,
    error: "Guardian needs an email before parent portal access can be created.",
  });

  assert.deepEqual(canInviteGuardianToPortal({
    canManageOperations: true,
    hasCenterAccess: true,
    guardianEmail: "parent@example.com",
    existingUserTenantId: "tenant_b",
    targetTenantId: "tenant_a",
  }), {
    ok: false,
    status: 409,
    error: "That guardian email already belongs to another tenant.",
  });

  assert.deepEqual(canInviteGuardianToPortal({
    canManageOperations: true,
    hasCenterAccess: true,
    guardianEmail: "parent@example.com",
    existingUserTenantId: "tenant_a",
    existingUserRole: "PARENT_GUARDIAN",
    targetTenantId: "tenant_a",
  }), { ok: true });

  assert.deepEqual(canSubmitDocumentForReview({
    status: "APPROVED",
    isLinkedGuardian: true,
    hasCenterAccess: false,
  }), {
    ok: false,
    status: 400,
    error: "Approved documents cannot be resubmitted from the parent portal.",
  });

  assert.deepEqual(canSubmitDocumentForReview({
    status: "REQUESTED",
    isLinkedGuardian: false,
    hasCenterAccess: false,
  }), {
    ok: false,
    status: 403,
    error: "You do not have access to this document.",
  });

  assert.deepEqual(normalizeParentNotificationPreferences({
    email: "false",
    sms: "true",
    billing: false,
    fteReports: true,
    crmLeads: true,
    enrollment: true,
  }), {
    portal: true,
    email: false,
    sms: true,
    dailyReports: true,
    photos: true,
    billing: false,
    incidents: true,
    announcements: true,
  });
});

test("RBAC permits executive parent portal previews without opening parent portal to directors", () => {
  assert.equal(canAccessModule({
    role: "BRAND_ADMIN",
    accessScope: "tenant",
    centerIds: [],
  }, "parent-portal"), true);
  assert.equal(canAccessModule({
    role: "CENTER_DIRECTOR",
    accessScope: "center",
    centerIds: ["center_1"],
  }, "parent-portal"), false);
  assert.equal(canAccessModule({
    role: "PARENT_GUARDIAN",
    accessScope: "family",
    centerIds: ["center_1"],
  }, "parent-portal"), true);
});

test("RBAC keeps teacher workflows separate from staff management", () => {
  const teacher = {
    role: "TEACHER",
    accessScope: "center",
    centerIds: ["center_1"],
  };
  const director = {
    role: "CENTER_DIRECTOR",
    accessScope: "center",
    centerIds: ["center_1"],
  };

  assert.equal(canAccessModule(teacher, "teacher-portal"), true);
  assert.equal(canAccessModule(teacher, "dashboard"), true);
  assert.equal(canAccessModule(teacher, "classroom-dashboard"), true);
  assert.equal(canAccessModule(teacher, "attendance"), true);
  assert.equal(canAccessModule(teacher, "daily-reports"), true);
  assert.equal(canAccessModule(teacher, "incident-reports"), true);
  assert.equal(canAccessModule(teacher, "documents"), true);
  assert.equal(canAccessModule(teacher, "messages"), true);
  assert.equal(canAccessModule(teacher, "notifications"), true);
  assert.equal(canAccessModule(teacher, "help"), true);
  assert.equal(canAccessModule(teacher, "school-setup"), false);
  assert.equal(canAccessModule(teacher, "staff"), false);
  assert.equal(canAccessModule(teacher, "compliance"), false);
  assert.equal(canAccessModule(director, "school-setup"), true);
  assert.equal(canAccessModule(director, "staff"), true);
  assert.equal(canAccessModule(director, "compliance"), true);
  assert.equal(canAccessModule(director, "calendar"), true);
  assert.equal(canAccessModule(teacher, "calendar"), false);
  assert.equal(canManageStaffCompensation({ role: UserRole.TEACHER }), false);
  assert.equal(canManageStaffCompensation({ role: UserRole.CENTER_DIRECTOR }), true);
});

test("teacher child mutations stay within the assigned classroom", () => {
  const teacher = { role: UserRole.TEACHER, assignedClassroomId: "classroom_1" };

  assert.equal(canManageChildInClassroom(teacher, "classroom_1"), true);
  assert.equal(canManageChildInClassroom(teacher, "classroom_2"), false);
  assert.equal(canManageChildInClassroom(teacher, null), false);
  assert.equal(canManageChildInClassroom({ role: UserRole.CENTER_DIRECTOR }, "classroom_2"), true);
});

test("executive user edits replace stale access grants with the target grant", () => {
  assert.equal(isSameAccessGrantTarget({
    role: "BRAND_ADMIN",
    scopeType: "TENANT",
    brandId: "brand_1",
    organizationId: "org_1",
  }, {
    role: "BRAND_ADMIN",
    scopeType: "TENANT",
    brandId: "brand_1",
    organizationId: "org_1",
  }), true);

  assert.equal(isSameAccessGrantTarget({
    role: "BRAND_ADMIN",
    scopeType: "TENANT",
    brandId: "brand_1",
    organizationId: "org_1",
  }, {
    role: "BRAND_ADMIN",
    scopeType: "CENTER",
    brandId: "brand_1",
    organizationId: "org_1",
    centerId: "center_1",
  }), false);
});

test("readiness guard requires a Supabase URL for Auth readiness", () => {
  assert.equal(hasSupabaseAuthConfig({
    SUPABASE_ANON_KEY: "anon",
    SUPABASE_SERVICE_ROLE_KEY: "service",
  }), false);
  assert.equal(hasSupabaseAuthConfig({
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_ANON_KEY: "anon",
    SUPABASE_SERVICE_ROLE_KEY: "service",
  }), true);
});

test("readiness guard accepts Vercel Postgres aliases and prefers a transaction pooler", () => {
  assert.equal(hasDatabaseConfig({}), false);
  assert.equal(getDatabaseUrl({ POSTGRES_PRISMA_URL: " postgresql://pooled " }), "postgresql://pooled");
  assert.equal(
    getDatabaseUrl({ DATABASE_URL: "postgresql://direct", POSTGRES_PRISMA_URL: "postgresql://pooled" }),
    "postgresql://pooled",
  );
  assert.equal(hasDatabaseConfig({ POSTGRES_URL: "postgresql://direct" }), true);
  assert.equal(getDatabaseUrl({ DATABASE_URL: "postgresql://primary", POSTGRES_URL: "postgresql://direct" }), "postgresql://primary");
  assert.equal(
    getDatabaseUrl({
      POSTGRES_PRISMA_URL: "postgresql://postgres@db.example.supabase.co:5432/postgres",
      DATABASE_URL: "postgresql://postgres@db.example.supabase.co:5432/postgres",
      POSTGRES_URL: "postgresql://postgres@example.pooler.supabase.com:6543/postgres",
    }),
    "postgresql://postgres@example.pooler.supabase.com:6543/postgres",
  );
});

test("runtime database URL configures Prisma for transaction pooling without overriding explicit limits", () => {
  const pooled = getRuntimeDatabaseUrl({
    DATABASE_URL: "postgresql://postgres@example.pooler.supabase.com:6543/postgres?sslmode=require",
  });
  assert.ok(pooled);

  const pooledUrl = new URL(pooled);
  assert.equal(pooledUrl.searchParams.get("pgbouncer"), "true");
  assert.equal(pooledUrl.searchParams.get("connection_limit"), "5");
  assert.equal(pooledUrl.searchParams.get("pool_timeout"), "20");

  const explicitlyTuned = getRuntimeDatabaseUrl({
    DATABASE_URL: "postgresql://postgres@example.pooler.supabase.com:6543/postgres?connection_limit=3&pool_timeout=30",
    PRISMA_CONNECTION_LIMIT: "7",
    PRISMA_POOL_TIMEOUT: "40",
  });
  assert.ok(explicitlyTuned);

  const explicitlyTunedUrl = new URL(explicitlyTuned);
  assert.equal(explicitlyTunedUrl.searchParams.get("pgbouncer"), "true");
  assert.equal(explicitlyTunedUrl.searchParams.get("connection_limit"), "3");
  assert.equal(explicitlyTunedUrl.searchParams.get("pool_timeout"), "30");
});

test("signature requests require valid family child target and recipient", () => {
  assert.deepEqual(validateSignatureChildTarget({
    familyId: "family_a",
    childId: "child_1",
    childFamilyId: "family_b",
  }), {
    ok: false,
    status: 403,
    error: "Selected child is not linked to this family.",
  });

  assert.deepEqual(resolveSignatureRecipient({
    requestedEmail: "not-an-email",
    billingEmail: "billing@example.com",
    guardianEmails: [],
  }), {
    ok: false,
    status: 400,
    error: "Recipient email must be a valid email address.",
  });

  assert.deepEqual(resolveSignatureRecipient({
    requestedEmail: "",
    billingEmail: "",
    guardianEmails: ["guardian@example.com"],
  }), {
    ok: true,
    email: "guardian@example.com",
  });
});

test("operational date guard rejects malformed childcare timestamps", () => {
  const fallback = new Date("2026-05-28T12:00:00.000Z");
  assert.deepEqual(parseOperationalDate("", "Attendance date", fallback), {
    ok: true,
    date: fallback,
    provided: false,
  });

  assert.deepEqual(parseOperationalDate("not-a-date", "Incident time", fallback), {
    ok: false,
    status: 400,
    error: "Incident time must be a valid date or timestamp.",
  });

  const parsed = parseOperationalDate("2026-05-28T09:30:00-04:00", "Daily report date", fallback);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.ok ? parsed.date.toISOString() : "", "2026-05-28T13:30:00.000Z");
});

test("notification target guard blocks cross-scope and center-scoped broadcasts", () => {
  assert.deepEqual(notificationTargetGuard({
    targetUserId: null,
    actorUserId: "user_a",
    actorTenantId: "tenant_a",
    actorCenterIds: ["center_a"],
    actorHasTenantWideAccess: false,
    actorCanCreateUntargeted: false,
  }), {
    ok: false,
    status: 403,
    error: "Choose a specific user before queuing a notification from this account.",
  });

  assert.deepEqual(notificationTargetGuard({
    targetUserId: null,
    actorUserId: "regional_a",
    actorTenantId: "tenant_a",
    actorCenterIds: [],
    actorHasTenantWideAccess: true,
    actorCanCreateUntargeted: false,
  }), {
    ok: false,
    status: 403,
    error: "Choose a specific user before queuing a notification from this account.",
  });
  assert.deepEqual(notificationTargetGuard({
    targetUserId: null,
    actorUserId: "platform_owner",
    actorTenantId: "tenant_a",
    actorCenterIds: [],
    actorHasTenantWideAccess: true,
    actorCanCreateUntargeted: true,
  }), {
    ok: true,
  });

  assert.deepEqual(notificationTargetGuard({
    targetUserId: "user_b",
    actorUserId: "user_a",
    actorTenantId: "tenant_a",
    actorCenterIds: ["center_a"],
    actorHasTenantWideAccess: false,
    actorCanCreateUntargeted: false,
    targetTenantId: "tenant_b",
    targetCenterIds: ["center_a"],
  }), {
    ok: false,
    status: 403,
    error: "Notification target is outside your tenant.",
  });

  assert.deepEqual(notificationTargetGuard({
    targetUserId: "user_b",
    actorUserId: "user_a",
    actorTenantId: "tenant_a",
    actorCenterIds: ["center_a"],
    actorHasTenantWideAccess: false,
    actorCanCreateUntargeted: false,
    targetTenantId: "tenant_a",
    targetCenterIds: ["center_a"],
  }), { ok: true });
});

test("notification policy normalizes dedupe keys and active retention filters", () => {
  const createdAt = new Date("2026-06-03T12:00:00.000Z");
  assert.equal(notificationExpiresAt(createdAt, 7).toISOString(), "2026-06-10T12:00:00.000Z");
  assert.equal(
    notificationDedupeKey(["FTE Due", "2026-06-01", "Overdue", "center 1", "USER 1"]),
    "fte-due:2026-06-01:overdue:center-1:user-1",
  );
  assert.equal(notificationDedupeKey(["", null, undefined]), null);
  assert.deepEqual(activeNotificationWhere(createdAt), {
    archivedAt: null,
    OR: [{ expiresAt: null }, { expiresAt: { gt: createdAt } }],
  });
  assert.deepEqual(visibleNotificationWhere({ id: "teacher_1", role: UserRole.TEACHER }, createdAt), {
    AND: [
      activeNotificationWhere(createdAt),
      { userId: "teacher_1" },
    ],
  });
  assert.deepEqual(visibleNotificationWhere({ id: "owner_1", role: UserRole.PLATFORM_OWNER }, createdAt), {
    AND: [
      activeNotificationWhere(createdAt),
      { OR: [{ userId: "owner_1" }, { userId: null }] },
    ],
  });
});

test("teacher web surfaces preserve capabilities while failing closed to assigned-classroom data", () => {
  const dashboard = readFileSync("src/app/dashboard/page.tsx", "utf8");
  const livePage = readFileSync("src/app/[slug]/page.tsx", "utf8");
  const profileRoute = readFileSync("src/app/api/teacher/profile/route.ts", "utf8");
  const notificationsRoute = readFileSync("src/app/api/notifications/summary/route.ts", "utf8");

  assert.match(dashboard, /usesDedicatedTeacherWorkspace\(user\.role\)\) redirect\(homePathForRole\(user\.role\)\)/);
  assert.ok((livePage.match(/__no_assigned_teacher_classroom__/g) ?? []).length >= 2);
  assert.match(livePage, /teacherMessageScope\s*\? \{ id: user\.id, tenantId: user\.tenantId, isActive: true \}/);
  assert.match(profileRoute, /currentProfile\.classroomId !== existingProfile\.classroomId/);
  assert.match(profileRoute, /currentProfile\?\.classroomId && input\.classroomId && currentProfile\.classroomId !== input\.classroomId\) throw new TeacherProfileConflict/);
  assert.match(profileRoute, /input\.classroomId \?\? currentProfile\?\.classroomId \?\? null/);
  assert.match(profileRoute, /activeClassroomWhere\(roomScope\)/);
  assert.match(livePage, /user\.role === UserRole\.TEACHER\s*\? \{ child: \{ classroomId: teacherAssignedClassroomId \} \}/);
  assert.match(livePage, /teacherMessageScope\s*\? \{ id: teacherAssignedClassroomId \?\? "__no_assigned_teacher_classroom__" \}/);
  assert.match(livePage, /visibleNotificationWhere\(user, now\)/);
  assert.match(livePage, /__no_persisted_app_review_notifications__/);
  assert.match(livePage, /appReviewClassroomScopeViolation/);
  assert.match(livePage, /AppReviewScopeBlocked portal="Teacher"/);
  assert.match(notificationsRoute, /visibleNotificationWhere\(user, now\)/);
  assert.doesNotMatch(notificationsRoute, /canAccessAllCenters/);
});

test("reserved App Review identities cannot initiate financial provider mutations", () => {
  const parentPortal = readFileSync("src/components/parent-portal-workspace.tsx", "utf8");
  const livePage = readFileSync("src/app/[slug]/page.tsx", "utf8");
  const guardedRoutes = [
    "src/app/api/billing/family-payment/route.ts",
    "src/app/api/billing/checkout-session/route.ts",
    "src/app/api/billing/payment-method-session/route.ts",
    "src/app/api/parent/products/purchase/route.ts",
  ].map((path) => readFileSync(path, "utf8"));
  const tokenGuardedRoutes = [
    "src/app/api/billing/payment-method-request/session/route.ts",
    "src/app/api/billing/payment-method-request/checkout/route.ts",
  ].map((path) => readFileSync(path, "utf8"));
  const paymentMethodRequestsRoute = readFileSync("src/app/api/billing/payment-method-requests/route.ts", "utf8");

  assert.match(livePage, /paymentsReadOnly=\{verifiedAppReviewKind === "parent"\}/);
  assert.match(parentPortal, /const checkoutBlocked = paymentsReadOnly \|\| !checkoutReadiness\.canAcceptParentPayments/);
  assert.match(parentPortal, /Payments and payment-method changes are disabled in the App Review demo workspace/);
  for (const route of guardedRoutes) {
    assert.match(route, /appReviewReservedIdentityKind\(user\.email\)/);
    assert.match(route, /App Review demo workspace/);
  }
  for (const route of tokenGuardedRoutes) {
    const reservedGuard = route.indexOf("appReviewReservedIdentityKind(payload.email)");
    const familyGraphGuard = route.indexOf("appReviewFamilyContainsReservedIdentity(family)");
    const mutationBoundary = route.includes("startInvoiceCheckout({") ? route.indexOf("startInvoiceCheckout({") : route.indexOf("createStripeCustomer({");
    assert.ok(
      reservedGuard >= 0 && reservedGuard < mutationBoundary,
      "signed-link payment routes must reject reserved identities before any Stripe customer mutation",
    );
    assert.ok(
      familyGraphGuard >= 0 && familyGraphGuard < mutationBoundary,
      "signed-link payment routes must revalidate every current family identity before any Stripe customer mutation",
    );
    assert.match(route, /guardians:[\s\S]*user: \{ select: \{ email: true \} \}/);
    assert.match(route, /App Review demo workspace/);
  }
  const paymentMethodRequestGuard = paymentMethodRequestsRoute.indexOf("appReviewReservedIdentityKind");
  assert.ok(
    paymentMethodRequestGuard >= 0
      && paymentMethodRequestGuard < paymentMethodRequestsRoute.indexOf("createPaymentMethodRequestToken({"),
    "operators must not create payment-method request links for reserved review families",
  );
});

test("reserved App Review identities revalidate the complete graph at the shared authentication boundary", () => {
  const auth = readFileSync("src/lib/auth.ts", "utf8");
  const runtimeGuard = readFileSync("src/lib/app-review-runtime.ts", "utf8");
  const livePage = readFileSync("src/app/[slug]/page.tsx", "utf8");

  assert.match(auth, /appReviewRuntimeScopeIsValid/);
  assert.ok(
    auth.indexOf("appReviewRuntimeScopeIsValid({") < auth.indexOf("if (user.role === UserRole.PLATFORM_OWNER)"),
    "reserved identities must fail closed before role-based center expansion",
  );
  assert.match(runtimeGuard, /appReviewReservedIdentityKind\(input\.email\)/);
  assert.match(runtimeGuard, /guardianLinks\.length !== 1/);
  assert.match(runtimeGuard, /appReviewFamilyScopeViolation/);
  assert.match(runtimeGuard, /appReviewClassroomScopeViolation/);
  assert.match(runtimeGuard, /appReviewTeacherStaffMarkerIsValid\(profile\)/);
  assert.match(runtimeGuard, /hasExactReviewGrant/);
  assert.match(livePage, /__no_app_review_announcements__/);
  assert.match(livePage, /__no_app_review_teacher_directory__/);
});

test("reserved App Review identities cannot trigger external communications or push registration", () => {
  const messagesRoute = readFileSync("src/app/api/communications/messages/route.ts", "utf8");
  const pushSubscriptionRoute = readFileSync("src/app/api/notifications/push-subscription/route.ts", "utf8");
  const notificationDelivery = readFileSync("src/lib/notification-delivery.ts", "utf8");
  const webPush = readFileSync("src/lib/web-push.ts", "utf8");
  const attendanceRoute = readFileSync("src/app/api/teacher/attendance/route.ts", "utf8");
  const incidentRoute = readFileSync("src/app/api/teacher/incidents/route.ts", "utf8");
  const mediaRoute = readFileSync("src/app/api/teacher/media/route.ts", "utf8");
  const documentRoute = readFileSync("src/app/api/parent/documents/[id]/submit/route.ts", "utf8");
  const contactRoute = readFileSync("src/app/api/parent/contact-requests/route.ts", "utf8");
  const deletionRoute = readFileSync("src/app/api/privacy/deletion-requests/route.ts", "utf8");

  assert.match(messagesRoute, /appReviewKind \? false : input\.sendEmailCopy/);
  assert.match(messagesRoute, /appReviewKind \? false : input\.sendSmsCopy/);
  assert.match(messagesRoute, /appReviewKind \? false : input\.sendPushCopy/);
  assert.match(messagesRoute, /family && !appReviewKind/);
  assert.match(messagesRoute, /demoWorkspace: true/);
  assert.match(messagesRoute, /appReviewDemo: Boolean\(appReviewKind\)/);
  assert.match(pushSubscriptionRoute, /Push notifications are disabled in the App Review demo workspace/);
  assert.match(notificationDelivery, /isReservedAppReviewRecipient/);
  assert.match(webPush, /app_review_delivery_disabled/);
  assert.match(attendanceRoute, /logType === "check_out" && !appReviewKind/);
  assert.match(attendanceRoute, /externalId: `app-review-attendance-/);
  assert.match(mediaRoute, /appReviewDemo: Boolean\(appReviewKind\)/);
  for (const route of [incidentRoute, mediaRoute, documentRoute, contactRoute, deletionRoute]) {
    assert.match(route, /!appReviewKind &&/);
    assert.match(route, /appReviewOutboundSuppressed/);
  }
});

test("reserved App Review account credentials and billing controls remain immutable", () => {
  const parentPortal = readFileSync("src/components/parent-portal-workspace.tsx", "utf8");
  const teacherPortal = readFileSync("src/components/teacher-mobile-workspace.tsx", "utf8");
  const appShell = readFileSync("src/components/app-shell.tsx", "utf8");
  const livePage = readFileSync("src/app/[slug]/page.tsx", "utf8");
  const forgotPasswordRoute = readFileSync("src/app/api/auth/forgot-password/route.ts", "utf8");
  const forcePasswordRoute = readFileSync("src/app/api/auth/force-password-reset/route.ts", "utf8");
  const resetPasswordRoute = readFileSync("src/app/api/auth/reset-password/route.ts", "utf8");
  const supabaseAuth = readFileSync("src/lib/supabase-auth.ts", "utf8");
  const executiveUserRoute = readFileSync("src/app/api/admin/executive/route.ts", "utf8");
  const passwordRoute = readFileSync("src/app/api/profile/password/route.ts", "utf8");
  const kioskRoute = readFileSync("src/app/api/parent/kiosk-credential/route.ts", "utf8");
  const tuitionRoute = readFileSync("src/app/api/parent/tuition-cadence/route.ts", "utf8");
  const parentSetupRoute = readFileSync("src/app/api/parent/setup/route.ts", "utf8");
  const parentSetupPage = readFileSync("src/app/parent-portal/setup/page.tsx", "utf8");
  const teacherProfileRoute = readFileSync("src/app/api/teacher/profile/route.ts", "utf8");
  const profilePhotoRoute = readFileSync("src/app/api/profile/photo/route.ts", "utf8");
  const staffKioskRoute = readFileSync("src/app/api/kiosk/staff/route.ts", "utf8");

  assert.match(livePage, /appReviewMode=\{verifiedAppReviewKind === "parent"\}/);
  assert.match(livePage, /appReviewMode=\{verifiedAppReviewKind === "teacher"\}/);
  assert.match(parentPortal, /Password changes are disabled for the shared App Review account/);
  assert.match(parentPortal, /The shared App Review account cannot create or change a pickup PIN/);
  assert.match(parentPortal, /The App Review workspace shows synthetic tuition and invoice history/);
  assert.match(teacherPortal, /Profile and staff kiosk-code changes are disabled for the shared App Review account/);
  assert.match(teacherPortal, /create a staff kiosk code, or clock time/);
  assert.match(appShell, /Shared App Review profile is read-only/);
  assert.match(parentSetupPage, /appReviewReservedIdentityKind\(user\.email\)[\s\S]*redirect\("\/parents"\)/);
  assert.match(staffKioskRoute, /APP_REVIEW_TEACHER_CONTACT\.email/);
  assert.ok(
    forgotPasswordRoute.indexOf("appReviewReservedIdentityKind(email)")
      < forgotPasswordRoute.indexOf("await generateSupabasePasswordRecoveryLink"),
    "reserved identities must be rejected before recovery-link generation",
  );
  assert.match(resetPasswordRoute, /getSupabaseAuthEmailForAccessToken/);
  assert.ok(
    resetPasswordRoute.indexOf("appReviewReservedIdentityKind(recoveryIdentity.email)")
      < resetPasswordRoute.indexOf("updateSupabasePassword(resetAccessToken, password)"),
    "reserved identities must be rejected before recovery password mutation",
  );
  assert.ok(
    forcePasswordRoute.indexOf("appReviewReservedIdentityKind(user.email)")
      < forcePasswordRoute.indexOf("await updateSupabaseAuthUserPasswordByEmail"),
    "reserved identities must be rejected before forced password mutation",
  );
  assert.match(supabaseAuth, /generateSupabasePasswordRecoveryLink[\s\S]*appReviewReservedIdentityKind\(email\)/);
  assert.match(supabaseAuth, /requestSupabasePasswordReset[\s\S]*appReviewReservedIdentityKind\(email\)/);
  assert.match(supabaseAuth, /updateSupabaseAuthUserPasswordByEmail[\s\S]*appReviewReservedIdentityKind\(normalizedEmail\)/);
  assert.match(supabaseAuth, /upsertSupabaseAuthUserWithPassword[\s\S]*!allowReservedAppReview/);
  assert.ok(
    (executiveUserRoute.match(/appReviewReservedIdentityKind\(email\)/g) ?? []).length >= 4,
    "executive create, password, status, and session mutations must reject reserved review identities",
  );
  for (const route of [passwordRoute, kioskRoute, tuitionRoute, parentSetupRoute, teacherProfileRoute, profilePhotoRoute]) {
    assert.match(route, /appReviewReservedIdentityKind\(user\.email\)/);
    assert.match(route, /App Review/);
  }
});

test("ordinary operations cannot mutate or directly email reserved App Review identities", () => {
  const operationsRoute = readFileSync("src/app/api/operations/records/route.ts", "utf8");
  const parentPortalLogins = readFileSync("src/lib/parent-portal-logins.ts", "utf8");
  const integrations = readFileSync("src/lib/integrations.ts", "utf8");
  const guardianPinRoute = readFileSync("src/app/api/guardians/pin/route.ts", "utf8");
  const kioskCheckRoute = readFileSync("src/app/api/kiosk/check/route.ts", "utf8");
  const kioskLookupRoute = readFileSync("src/app/api/kiosk/lookup/route.ts", "utf8");
  const familyIntakeRoute = readFileSync("src/app/api/families/intake/route.ts", "utf8");
  const registrationReviewRoute = readFileSync("src/app/api/registration/[id]/review/route.ts", "utf8");
  const aiCommandRoute = readFileSync("src/app/api/ai/command/route.ts", "utf8");
  const procareRoute = readFileSync("src/app/api/imports/procare/route.ts", "utf8");
  const deletionReviewRoute = readFileSync("src/app/api/privacy/deletion-requests/[id]/review/route.ts", "utf8");
  const terminalStore = readFileSync("src/lib/terminal-store.ts", "utf8");
  const dailyReportEmail = readFileSync("src/lib/daily-report-email.ts", "utf8");
  const registrationShareRoute = readFileSync("src/app/api/registration/share/route.ts", "utf8");
  const onboardingRoute = readFileSync("src/app/api/onboarding/route.ts", "utf8");
  const inquiryIntegrations = readFileSync("src/lib/inquiry-integrations.ts", "utf8");
  const fteReminderRoute = readFileSync("src/app/api/cron/fte-reminders/route.ts", "utf8");
  const bulkEmailRoutes = [
    "src/app/api/communications/campaigns/[id]/send/route.ts",
    "src/app/api/cron/campaign-scheduler/route.ts",
    "src/app/api/reputation/review-requests/route.ts",
  ].map((path) => readFileSync(path, "utf8"));

  assert.ok(
    (operationsRoute.match(/reservedAppReviewMutationResponse\(\)/g) ?? []).length >= 8,
    "guardian/family merges, guardian saves/deletes, and teacher profile/assignment/time-clock/deactivation paths must reject reserved identities",
  );
  assert.match(parentPortalLogins, /ensureParentPortalLoginForGuardian[\s\S]*appReviewReservedIdentityKind\(email\)/);
  assert.match(parentPortalLogins, /changeParentPortalLoginEmail[\s\S]*appReviewReservedIdentityKind\(normalizedNewEmail\)/);
  assert.match(parentPortalLogins, /disableParentPortalLoginForGuardian[\s\S]*appReviewReservedIdentityKind\(guardian\.email\)/);
  const sharedRecipientFilter = integrations.indexOf("const recipients = externalProviderEmails(requestedRecipients)");
  assert.ok(
    sharedRecipientFilter >= 0
      && sharedRecipientFilter < integrations.indexOf('fetch("https://api.sendgrid.com/v3/mail/send"'),
    "the common SendGrid boundary must suppress reserved recipients before provider access",
  );
  assert.match(integrations, /const providerReplyTo = externalProviderEmail\(replyTo\)/);
  assert.match(integrations, /reply_to: providerReplyTo \? \{ email: providerReplyTo \} : undefined/);
  assert.match(integrations, /skipped: true,[\s\S]*\.\.\.recipientCounts/);
  assert.ok(
    (integrations.match(/stripeOptionalEmail\(customerEmail\)/g) ?? []).length >= 4,
    "Stripe-managed customer and receipt email fields must use the reserved-identity filter",
  );
  assert.match(integrations, /createStripeCustomer[\s\S]*stripeOptionalEmail\(email\)/);
  assert.match(integrations, /function stripeOptionalEmail[\s\S]*externalProviderEmail\(value\)/);
  assert.match(
    integrations,
    /createStripeCustomer[\s\S]*externalProviderMetadata\(metadata\)[\s\S]*fetch\("https:\/\/api\.stripe\.com\/v1\/customers"/,
    "Stripe metadata must drop exact reserved App Review identity values before provider access",
  );
  assert.match(terminalStore, /externalProviderEmail\(purchaserEmail\)/);
  for (const route of bulkEmailRoutes) {
    assert.match(route, /effectiveRecipientCount = email\.effectiveRecipientCount \?\? recipients\.length/);
    assert.match(route, /suppressedRecipientCount = email\.suppressedRecipientCount \?\? 0/);
    assert.match(route, /requestedRecipientCount: recipients\.length/);
  }
  const announcementEmail = readFileSync("src/lib/announcement-email.ts", "utf8");
  assert.match(readFileSync("src/app/api/communications/announcements/[id]/send/route.ts", "utf8"), /sendAnnouncementEmail/);
  assert.ok(announcementEmail.indexOf("externalProviderEmails(requested)") < announcementEmail.indexOf("tx.integrationDelivery.create"));
  assert.match(announcementEmail, /recipientCount: recipients\.length, suppressedRecipientCount: requested\.length - recipients\.length/);
  assert.match(announcementEmail, /suppressedRecipientCount: current\.preview\.suppressedRecipientCount/);
  assert.match(dailyReportEmail, /reason: email\.skipped[\s\S]*recipients: effectiveEmails[\s\S]*requestedRecipients: emails/);
  assert.match(registrationShareRoute, /emailsQueued: effectiveRecipientCount[\s\S]*suppressedEmailCount: suppressedRecipientCount/);
  assert.match(registrationShareRoute, /recipients: effectiveRecipients[\s\S]*requestedRecipients: emails/);
  assert.match(onboardingRoute, /recipients: email\.effectiveRecipientCount[\s\S]*requestedRecipients: recipients\.length[\s\S]*suppressedRecipients/);
  const onboardingGuard = onboardingRoute.indexOf("appReviewReservedIdentityKind(payload.workEmail)");
  assert.ok(
    onboardingGuard >= 0
      && onboardingGuard < onboardingRoute.indexOf("const workspace = await createTrialWorkspace(payload"),
    "public onboarding must reject reserved identities before creating any workspace records",
  );
  const familyGraphGuard = familyIntakeRoute.indexOf("const existingFamilyGuardians = await tx.guardian.findMany(");
  assert.ok(
    familyGraphGuard >= 0 && familyGraphGuard < familyIntakeRoute.indexOf("tx.family.update({"),
    "family intake must inspect the complete current family identity graph before its first family mutation",
  );
  assert.match(familyIntakeRoute, /existingFamilyGuardians[\s\S]*user: \{ select: \{ email: true \} \}/);
  assert.match(familyIntakeRoute, /appReviewFamilyContainsReservedIdentity\([\s\S]*billingEmail: existingFamily\.billingEmail[\s\S]*guardians: existingFamilyGuardians/);
  assert.match(inquiryIntegrations, /recipients: email\.effectiveRecipientCount[\s\S]*requestedRecipients: recipients\.length[\s\S]*suppressedRecipients/);
  assert.match(fteReminderRoute, /emailsAttempted \+= email\.skipped \? 0 : effectiveRecipientCount/);
  assert.match(fteReminderRoute, /emailsSkipped \+= email\.suppressedRecipientCount/);
  assert.ok(
    guardianPinRoute.indexOf("appReviewReservedIdentityKind(guardian.email)")
      < guardianPinRoute.indexOf("await prisma.guardian.update"),
    "ordinary kiosk PIN management must reject a reserved guardian before mutation",
  );
  for (const route of [kioskCheckRoute, kioskLookupRoute]) {
    assert.ok((route.match(/APP_REVIEW_RESERVED_EMAILS/g) ?? []).length >= 3);
    assert.equal((route.match(/OR:\s*\[\s*\{ email: null \},\s*\{ email: \{ notIn:/g) ?? []).length, 2);
    assert.equal((route.match(/NOT:\s*\[\s*\{ user: \{ is: \{ email: \{ in:/g) ?? []).length, 2);
  }
  assert.match(familyIntakeRoute, /ReservedAppReviewIdentityMutationError/);
  assert.match(familyIntakeRoute, /existingGuardian\.user\?\.email/);
  assert.match(registrationReviewRoute, /action === "APPROVED"[\s\S]*targetsReservedAppReviewIdentity\([\s\S]*primaryGuardianEmail[\s\S]*secondaryGuardianEmail[\s\S]*billingContactEmail/);
  assert.match(registrationReviewRoute, /familyMatch\?\.guardians\.some/);
  assert.match(aiCommandRoute, /update_family_profile[\s\S]*current\.guardians\.some[\s\S]*update_guardian_profile[\s\S]*current\.user\?\.email/);
  assert.ok((procareRoute.match(/Reserved App Review (?:staff|families)/g) ?? []).length >= 5);
  assert.ok(
    deletionReviewRoute.indexOf("appReviewReservedIdentityKind(deletionRequest.user.email)")
      < deletionReviewRoute.indexOf("prisma.dataDeletionRequest.updateMany"),
    "reserved review deletion requests must be rejected before execution is claimed",
  );
});

test("FTE report guard scopes directors and permits executive corrections", () => {
  assert.deepEqual(resolveFteCenterId({
    role: "CENTER_DIRECTOR",
    requestedCenterId: "center_b",
    primaryCenterId: "center_a",
  }), {
    ok: false,
    status: 403,
    error: "Directors can submit FTE reports only for their assigned school.",
  });

  assert.deepEqual(resolveFteCenterId({
    role: "CENTER_DIRECTOR",
    requestedCenterId: "center_a",
    primaryCenterId: "center_a",
  }), { ok: true, centerId: "center_a" });

  assert.deepEqual(resolveFteCenterId({
    role: "BRAND_ADMIN",
    requestedCenterId: "center_b",
    primaryCenterId: "center_a",
    existingReportCenterId: "center_a",
  }), { ok: true, centerId: "center_b" });
});

test("FTE report guard normalizes weekly dates and statuses", () => {
  const start = new Date("2026-05-25T00:00:00.000Z");
  assert.equal(defaultFteWeekEnd(start).toISOString(), "2026-05-31T00:00:00.000Z");
  assert.equal(calculateFteCount(12, 5), 14.5);
  assert.equal(normalizeFteStatus({ requestedStatus: "approved", role: "CENTER_DIRECTOR", isCorrection: false }), "submitted");
  assert.equal(normalizeFteStatus({ requestedStatus: "approved", role: "BRAND_ADMIN", isCorrection: false }), "approved");
  assert.deepEqual(validateFtePeriod(start, new Date("2026-06-12T00:00:00.000Z")), {
    ok: false,
    status: 400,
    error: "FTE report periods must be two weeks or shorter.",
  });
});
