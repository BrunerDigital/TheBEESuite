import { createHash, randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { PaymentStatus, Prisma, UserRole } from "@prisma/client";
import { writeAuditLog } from "@/lib/audit";
import { canAccessAllCenters, canAccessCenter, canManageBilling, getCurrentUser } from "@/lib/auth";
import { createBillingInvoiceForFamily, lockBatchInvoiceAccounts } from "@/lib/billing-invoices";
import {
  billingDedupeKey,
  normalizeBatchTarget,
  normalizeBillingPeriod,
  normalizeRecurringBillingPeriod,
  parseCurrencyCents,
  isVoucherFundedTuitionAmount,
} from "@/lib/billing-workflows";
import { productInvoiceFieldsForProduct, productPurchaseTotals } from "@/lib/product-billing";
import { prisma } from "@/lib/prisma";
import { tuitionPlanIsArchived } from "@/lib/tuition-plan-archive";
import { issueFamilyRefund, validateFamilyRefundAvailability } from "@/lib/family-refunds";
import { refundSubmissionMode } from "@/lib/refund-approval";
import { normalizeTuitionAdditionalCharges, normalizeTuitionCredits, totalTuitionAdditionalChargesCents, totalTuitionCreditsCents, tuitionInvoiceItems } from "@/lib/tuition-credits";
import {
  oneTimeBillingAdjustmentDescription,
  oneTimeBillingAdjustmentNeedsNote,
  oneTimeBillingAdjustmentOption,
  normalizeOneTimeBillingAdjustmentEffectiveDate,
} from "@/lib/one-time-billing-adjustments";
import { invoiceLedgerBalanceCents, invoiceVoidBlocker } from "@/lib/invoice-void";
import {
  invoiceResponsibilityReviewExempt,
  invoiceResponsibilitySeparation,
  responsibilitySeparationError,
} from "@/lib/invoice-responsibility-separation";
import {
  AGENCY_LEDGER_ENTRY_TYPES,
  AGENCY_LEDGER_SOURCE_SYSTEM,
  hasSubsidyResponsibilityEvidence,
  parentVisibleBillingBalanceCents,
} from "@/lib/parent-billing-visibility";
import { applyAccountCreditToInvoice, applyFamilyBalancePaymentToOpenInvoices } from "@/lib/stripe-payment-application";
import { currentlyEnrolledChildWhere, isCurrentlyEnrolledStatus } from "@/lib/enrollment-status";
import { payAheadDescription, payAheadMonthCount, payAheadTotalCents } from "@/lib/pay-ahead";
import {
  billingFamilyAccountCategory,
  childTuitionEligibilityError,
  singleInvoiceFamilyEligibilityError,
} from "@/lib/prospective-family-billing";

import { offlinePaymentExternalId, offlinePaymentPaidAt, offlinePaymentRequestId, offlinePaymentRequestIdentity } from "@/lib/offline-payment-request";

import { withApiLogging } from "@/lib/request-response-logging";
import { authorizeBillingActorForTarget } from "@/lib/billing-actor-authorization";
import { retrySerialization } from "@/lib/retry-serialization";
import { invoiceCreditReviewKey } from "@/lib/invoice-credit-review";
export const runtime = "nodejs";

type CurrentBillingUser = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;

type ChargeResolution = {
  chargeSource: "tuitionPlan" | "product" | "custom";
  sourceId: string;
  description: string;
  amountCents: number;
  productId?: string | null;
  ageGroup?: string | null;
  cadence?: string | null;
  customFields?: Record<string, unknown>;
};

function clean(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function parseDate(value: unknown) {
  const text = clean(value);
  if (!text) return new Date();
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function isAll(value: string) {
  return !value || value.toLowerCase() === "all";
}

function amountCentsFromBody(body: Record<string, unknown>) {
  if (clean(body.amountDollars)) return parseCurrencyCents(body.amountDollars);
  if (typeof body.amountCents === "number" && Number.isFinite(body.amountCents)) return Math.round(body.amountCents);
  const amountCents = Number.parseInt(clean(body.amountCents), 10);
  return Number.isFinite(amountCents) ? amountCents : 0;
}

async function assertCenterAccess(user: CurrentBillingUser, centerId: string) {
  if (!centerId) return { ok: false as const, status: 400, error: "Center is required." };
  if (!canAccessCenter(user, centerId)) {
    return { ok: false as const, status: 403, error: "You do not have access to this school." };
  }
  const center = await prisma.center.findUnique({
    where: { id: centerId },
    select: { id: true, name: true, crmLocationId: true },
  });
  if (!center) return { ok: false as const, status: 404, error: "School not found." };
  return { ok: true as const, center };
}

async function assertFamilyAccess(user: CurrentBillingUser, familyId: string) {
  if (!familyId) return { ok: false as const, status: 400, error: "Family is required." };
  const family = await prisma.family.findUnique({
    where: { id: familyId },
    select: {
      id: true,
      centerId: true,
      name: true,
      children: { select: { id: true, fullName: true, ageGroup: true, enrollmentStatus: true, classroomId: true, customFields: true } },
    },
  });
  if (!family) return { ok: false as const, status: 404, error: "Family not found." };
  if (!family.centerId || !canAccessCenter(user, family.centerId)) {
    return { ok: false as const, status: 403, error: "You do not have access to this family." };
  }
  return { ok: true as const, family, centerId: family.centerId };
}

async function resolveCharge(body: Record<string, unknown>, centerId: string): Promise<
  | { ok: true; charge: ChargeResolution }
  | { ok: false; status: number; error: string }
> {
  const chargeSource = clean(body.chargeSource);
  const productId = clean(body.productId);
  const tuitionPlanId = clean(body.tuitionPlanId);

  if (chargeSource === "product" || productId) {
    if (!productId) return { ok: false, status: 400, error: "Product or fee is required." };
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product) return { ok: false, status: 404, error: "Product or fee not found." };
    return {
      ok: true,
      charge: {
        chargeSource: "product",
        sourceId: product.id,
        description: clean(body.description) || product.name,
        amountCents: productPurchaseTotals(product, clean(body.quantity) || undefined).totalCents,
        productId: product.id,
        customFields: productInvoiceFieldsForProduct(product, clean(body.quantity) || undefined),
      },
    };
  }

  if (chargeSource === "tuitionPlan" || tuitionPlanId) {
    if (!tuitionPlanId) return { ok: false, status: 400, error: "Tuition plan is required." };
    const plan = await prisma.tuitionPlan.findFirst({ where: { id: tuitionPlanId, centerId } });
    if (!plan) return { ok: false, status: 404, error: "Tuition plan not found." };
    const planCenter = await prisma.center.findUnique({ where: { id: centerId }, select: { customFields: true } });
    if (tuitionPlanIsArchived(planCenter?.customFields, plan.id)) {
      const assignedChild = clean(body.childId) ? await prisma.child.findFirst({ where: { id: clean(body.childId), family: { centerId }, customFields: { path: ["tuitionPlanId"], equals: plan.id } }, select: { id: true } }) : null;
      if (!assignedChild) return { ok: false, status: 409, error: "This rate is archived. Restore it or choose an active tuition rate." };
    }
    if (isVoucherFundedTuitionAmount(plan.amountCents)) {
      return { ok: false, status: 400, error: "$0 CCDF or voucher tuition is saved for tracking and cannot create a family charge." };
    }
    return {
      ok: true,
      charge: {
        chargeSource: "tuitionPlan",
        sourceId: plan.id,
        description: clean(body.description) || plan.name,
        amountCents: plan.amountCents,
        ageGroup: plan.ageGroup,
        cadence: plan.cadence,
        customFields: { tuitionPlanName: plan.name },
      },
    };
  }

  const amountCents = amountCentsFromBody(body);
  const description = clean(body.description);
  if (amountCents <= 0 || !description) {
    return { ok: false, status: 400, error: "Custom charges require a description and amount." };
  }
  return {
    ok: true,
    charge: {
      chargeSource: "custom",
      sourceId: `custom:${description.toLowerCase().replace(/\s+/g, "-").slice(0, 80)}`,
      description,
      amountCents,
    },
  };
}

async function createSingleInvoice(user: CurrentBillingUser, body: Record<string, unknown>) {
  const familyAccess = await assertFamilyAccess(user, clean(body.familyId));
  if (!familyAccess.ok) return NextResponse.json({ ok: false, error: familyAccess.error }, { status: familyAccess.status });

  const chargeResult = await resolveCharge(body, familyAccess.centerId);
  if (!chargeResult.ok) return NextResponse.json({ ok: false, error: chargeResult.error }, { status: chargeResult.status });

  const dueDate = parseDate(body.dueDate);
  const billingPeriod = chargeResult.ok && chargeResult.charge.chargeSource === "tuitionPlan"
    ? normalizeRecurringBillingPeriod(body.billingPeriod, dueDate, chargeResult.charge.cadence)
    : normalizeBillingPeriod(body.billingPeriod, dueDate);
  const childId = clean(body.childId);
  const child = childId ? familyAccess.family.children.find((item) => item.id === childId) : null;
  if (childId && !child) {
    return NextResponse.json({ ok: false, error: "Child is not linked to this family." }, { status: 403 });
  }

  const charge = chargeResult.charge;
  const accountCategory = billingFamilyAccountCategory(familyAccess.family.children);
  const familyEligibilityError = singleInvoiceFamilyEligibilityError(accountCategory, charge.chargeSource);
  if (familyEligibilityError) {
    return NextResponse.json({ ok: false, error: familyEligibilityError }, { status: 409 });
  }
  if (charge.chargeSource === "tuitionPlan" && child) {
    const childEligibilityError = childTuitionEligibilityError(child);
    if (childEligibilityError) {
      return NextResponse.json({ ok: false, error: childEligibilityError }, { status: 409 });
    }
  }
  const dedupeKey = billingDedupeKey({
    familyId: familyAccess.family.id,
    chargeSource: charge.chargeSource,
    sourceId: charge.sourceId,
    billingPeriod,
    childIds: child ? [child.id] : undefined,
  });
  const itemDescription = child ? `${charge.description} - ${child.fullName}` : charge.description;
  const tuitionCredits = charge.chargeSource === "tuitionPlan" && child
    ? normalizeTuitionCredits(jsonObject(child.customFields).tuitionCredits)
    : [];
  const tuitionAdditionalCharges = charge.chargeSource === "tuitionPlan" && child
    ? normalizeTuitionAdditionalCharges(jsonObject(child.customFields).tuitionAdditionalCharges)
    : [];
  const tuitionCreditsTotalCents = totalTuitionCreditsCents(tuitionCredits);
  const tuitionAdditionalChargesTotalCents = totalTuitionAdditionalChargesCents(tuitionAdditionalCharges);
  if (tuitionCreditsTotalCents >= charge.amountCents + tuitionAdditionalChargesTotalCents) {
    return NextResponse.json({ ok: false, error: "Weekly credits must be less than the gross weekly tuition rate." }, { status: 400 });
  }
  const invoiceItems = charge.chargeSource === "tuitionPlan" && child
    ? tuitionInvoiceItems({ description: itemDescription, grossAmountCents: charge.amountCents, additionalCharges: tuitionAdditionalCharges, credits: tuitionCredits })
    : [{ description: itemDescription, amountCents: charge.amountCents, productId: charge.productId }];

  const result = await prisma.$transaction((tx) =>
    createBillingInvoiceForFamily(tx, {
      familyId: familyAccess.family.id,
      dueDate,
      description: itemDescription,
      items: invoiceItems,
      customFields: {
        mode: "single",
        chargeSource: charge.chargeSource,
        sourceId: charge.sourceId,
        ...(charge.customFields ?? {}),
        ...(charge.chargeSource === "product" ? { itemSummary: itemDescription } : {}),
        billingPeriod,
        centerId: familyAccess.centerId,
        childId: child?.id ?? null,
        ...(charge.chargeSource === "tuitionPlan" && child ? {
          grossTuitionCents: charge.amountCents + tuitionAdditionalChargesTotalCents,
          baseTuitionCents: charge.amountCents,
          tuitionAdditionalCharges,
          tuitionAdditionalChargesTotalCents,
          tuitionChargeLines: invoiceItems.filter((item) => "ledgerType" in item && item.ledgerType === "tuition_charge").map((item) => ({
            description: item.description,
            amountCents: item.amountCents,
          })),
          tuitionCredits,
          tuitionCreditsTotalCents,
          netTuitionCents: charge.amountCents + tuitionAdditionalChargesTotalCents - tuitionCreditsTotalCents,
        } : {}),
        ...(charge.chargeSource === "tuitionPlan" && !child ? {
          grossTuitionCents: charge.amountCents,
          baseTuitionCents: charge.amountCents,
          tuitionAdditionalCharges: [],
          tuitionAdditionalChargesTotalCents: 0,
          tuitionCredits: [],
          tuitionCreditsTotalCents: 0,
          netTuitionCents: charge.amountCents,
        } : {}),
        dedupeKey,
      },
    }),
  );

  await writeAuditLog(user, {
    centerId: familyAccess.centerId,
    action: result.created ? "billing.invoice.created" : "billing.invoice.skipped_duplicate",
    resource: "Invoice",
    resourceId: result.invoice.id,
    metadata: {
      familyId: familyAccess.family.id,
      amountCents: result.invoice.totalCents,
      billingPeriod,
      chargeSource: charge.chargeSource,
      sourceId: charge.sourceId,
      accountCategory,
    },
  });

  return NextResponse.json({
    ok: true,
    created: result.created ? 1 : 0,
    skipped: result.created ? 0 : 1,
    invoice: result.invoice,
  });
}

async function createPayAheadInvoice(user: CurrentBillingUser, body: Record<string, unknown>) {
  const familyAccess = await assertFamilyAccess(user, clean(body.familyId));
  if (!familyAccess.ok) return NextResponse.json({ ok: false, error: familyAccess.error }, { status: familyAccess.status });
  const childId = clean(body.childId);
  const child = familyAccess.family.children.find((item) => item.id === childId);
  if (!child) return NextResponse.json({ ok: false, error: "Choose a child linked to this family." }, { status: 400 });
  const childEligibilityError = childTuitionEligibilityError(child);
  if (childEligibilityError) return NextResponse.json({ ok: false, error: childEligibilityError }, { status: 409 });
  const tuitionPlanId = clean(body.tuitionPlanId);
  const plan = tuitionPlanId
    ? await prisma.tuitionPlan.findFirst({ where: { id: tuitionPlanId, centerId: familyAccess.centerId } })
    : null;
  if (!plan) return NextResponse.json({ ok: false, error: "Choose a monthly tuition plan for this school." }, { status: 404 });
  if (plan.cadence !== "monthly") return NextResponse.json({ ok: false, error: "Pay ahead uses a monthly tuition plan so it never estimates a month as four weekly charges." }, { status: 400 });
  if (isVoucherFundedTuitionAmount(plan.amountCents)) return NextResponse.json({ ok: false, error: "$0 CCDF or voucher tuition does not create a family invoice." }, { status: 400 });
  const childFields = jsonObject(child.customFields);
  if (clean(childFields.tuitionPlanId) !== plan.id || childFields.tuitionBillingEnabled !== true || clean(childFields.tuitionBillingCadence ?? childFields.tuitionPlanCadence) !== "monthly") {
    return NextResponse.json({ ok: false, error: "The selected child does not have this monthly plan saved as its active tuition assignment. Refresh and choose the current assignment." }, { status: 409 });
  }
  const monthCount = payAheadMonthCount(body.monthCount);
  if (!monthCount) return NextResponse.json({ ok: false, error: "Choose between 1 and 12 months." }, { status: 400 });
  const dueDate = parseDate(body.dueDate);
  const startPeriod = normalizeRecurringBillingPeriod(body.startPeriod, dueDate, "monthly");
  const description = payAheadDescription(plan.name, monthCount);
  const amountCents = payAheadTotalCents(plan.amountCents, monthCount);
  const dedupeKey = billingDedupeKey({ familyId: familyAccess.family.id, chargeSource: "tuitionPlan", sourceId: `pay-ahead:${plan.id}:${startPeriod}:${monthCount}`, billingPeriod: startPeriod, childIds: [child.id] });
  const result = await prisma.$transaction((tx) => createBillingInvoiceForFamily(tx, {
    familyId: familyAccess.family.id,
    dueDate,
    description: `${description} - ${child.fullName}`,
    items: [{ description: `${description} - ${child.fullName}`, amountCents }],
    customFields: {
      mode: "pay_ahead", chargeSource: "tuitionPlan", sourceId: `pay-ahead:${plan.id}:${startPeriod}:${monthCount}`,
      tuitionPlanId: plan.id, tuitionPlanName: plan.name, cadence: "monthly", startPeriod, monthCount,
      monthlyRateCents: plan.amountCents, grossTuitionCents: amountCents, netTuitionCents: amountCents,
      tuitionCredits: [], tuitionCreditsTotalCents: 0, tuitionAdditionalCharges: [], tuitionAdditionalChargesTotalCents: 0,
      centerId: familyAccess.centerId, childId: child.id, dedupeKey,
    },
  }));
  await writeAuditLog(user, {
    centerId: familyAccess.centerId,
    action: result.created ? "billing.pay_ahead_invoice.created" : "billing.pay_ahead_invoice.skipped_duplicate",
    resource: "Invoice", resourceId: result.invoice.id,
    metadata: { familyId: familyAccess.family.id, childId: child.id, tuitionPlanId: plan.id, monthCount, startPeriod, amountCents },
  });
  return NextResponse.json({ ok: true, created: result.created ? 1 : 0, skipped: result.created ? 0 : 1, totalCents: result.invoice.totalCents, invoice: result.invoice });
}

async function createBatchInvoices(user: CurrentBillingUser, body: Record<string, unknown>) {
  const centerAccess = await assertCenterAccess(user, clean(body.centerId));
  if (!centerAccess.ok) return NextResponse.json({ ok: false, error: centerAccess.error }, { status: centerAccess.status });

  const chargeResult = await resolveCharge(body, centerAccess.center.id);
  if (!chargeResult.ok) return NextResponse.json({ ok: false, error: chargeResult.error }, { status: chargeResult.status });

  const charge = chargeResult.charge;
  const dueDate = parseDate(body.dueDate);
  const billingPeriod = charge.chargeSource === "tuitionPlan"
    ? normalizeRecurringBillingPeriod(body.billingPeriod, dueDate, charge.cadence)
    : normalizeBillingPeriod(body.billingPeriod, dueDate);
  const batchTarget = normalizeBatchTarget(body.batchTarget);
  const enrollmentStatus = clean(body.enrollmentStatus) || "enrolled";
  const ageGroup = clean(body.ageGroup) || charge.ageGroup || "";
  if (charge.chargeSource === "tuitionPlan" && !isAll(enrollmentStatus) && !isCurrentlyEnrolledStatus(enrollmentStatus)) {
    return NextResponse.json(
      { ok: false, error: "Tuition batches are limited to current enrollments with assigned classrooms. Use a product or custom charge for prospective-family fees." },
      { status: 409 },
    );
  }
  const childWhere: Prisma.ChildWhereInput = {
    family: { is: { centerId: centerAccess.center.id } },
    ...(charge.chargeSource === "tuitionPlan"
      ? currentlyEnrolledChildWhere()
      : isAll(enrollmentStatus) ? {} : { enrollmentStatus }),
    ...(charge.chargeSource === "tuitionPlan" && !isAll(enrollmentStatus) ? { enrollmentStatus } : {}),
    ...(isAll(ageGroup) ? {} : { ageGroup }),
  };

  const groups = new Map<string, { familyId: string; familyName: string; children: Array<{ id: string; fullName: string }> }>();

  if (batchTarget === "family") {
    const families = await prisma.family.findMany({
      where: {
        centerId: centerAccess.center.id,
        children: { some: childWhere },
      },
      orderBy: { name: "asc" },
      take: 500,
      select: { id: true, name: true },
    });
    for (const family of families) {
      groups.set(family.id, { familyId: family.id, familyName: family.name, children: [] });
    }
  } else {
    const children = await prisma.child.findMany({
      where: childWhere,
      orderBy: [{ family: { name: "asc" } }, { fullName: "asc" }],
      take: 1000,
      select: {
        id: true,
        fullName: true,
        familyId: true,
        family: { select: { name: true } },
      },
    });
    for (const child of children) {
      const group = groups.get(child.familyId) ?? {
        familyId: child.familyId,
        familyName: child.family.name,
        children: [],
      };
      group.children.push({ id: child.id, fullName: child.fullName });
      groups.set(child.familyId, group);
    }
  }

  const invoiceGroups = Array.from(groups.values());
  if (!invoiceGroups.length) {
    return NextResponse.json({ ok: false, error: "No families or children matched this billing run." }, { status: 400 });
  }

  const result = await prisma.$transaction(async (tx) => {
    let created = 0;
    let skipped = 0;
    let totalCents = 0;
    const invoices: Array<{ id: string; number: string; totalCents: number }> = [];

    await lockBatchInvoiceAccounts(tx, invoiceGroups.map((group) => group.familyId), centerAccess.center.id);

    for (const group of invoiceGroups) {
      const childIds = group.children.map((child) => child.id);
      const items = batchTarget === "family"
        ? [{ description: charge.description, amountCents: charge.amountCents, productId: charge.productId }]
        : group.children.map((child) => ({
            description: `${charge.description} - ${child.fullName}`,
            amountCents: charge.amountCents,
            productId: charge.productId,
          }));
      const dedupeKey = billingDedupeKey({
        familyId: group.familyId,
        chargeSource: charge.chargeSource,
        sourceId: charge.sourceId,
        billingPeriod,
        batchTarget,
        childIds,
      });
      const createdInvoice = await createBillingInvoiceForFamily(tx, {
        familyId: group.familyId,
        dueDate,
        description: charge.description,
        items,
        customFields: {
          mode: "batch",
          batchTarget,
          chargeSource: charge.chargeSource,
          sourceId: charge.sourceId,
          ...(charge.customFields ?? {}),
          billingPeriod,
          centerId: centerAccess.center.id,
          ageGroup: isAll(ageGroup) ? null : ageGroup,
          enrollmentStatus: isAll(enrollmentStatus) ? null : enrollmentStatus,
          childIds,
          ...(charge.chargeSource === "tuitionPlan" ? {
            grossTuitionCents: items.reduce((total, item) => total + item.amountCents, 0),
            netTuitionCents: items.reduce((total, item) => total + item.amountCents, 0),
            tuitionCredits: [],
            tuitionCreditsTotalCents: 0,
          } : {}),
          dedupeKey,
        },
      });
      if (createdInvoice.created) {
        created += 1;
        totalCents += createdInvoice.totalCents;
      } else {
        skipped += 1;
      }
      invoices.push(createdInvoice.invoice);
    }

    return { created, skipped, totalCents, invoices };
  });

  await writeAuditLog(user, {
    centerId: centerAccess.center.id,
    action: "billing.invoice_batch.completed",
    resource: "Invoice",
    metadata: {
      centerId: centerAccess.center.id,
      billingPeriod,
      batchTarget,
      chargeSource: charge.chargeSource,
      sourceId: charge.sourceId,
      created: result.created,
      skipped: result.skipped,
      totalCents: result.totalCents,
    },
  });

  return NextResponse.json({ ok: true, ...result });
}

async function createLedgerAdjustment(user: CurrentBillingUser, body: Record<string, unknown>) {
  const familyAccess = await assertFamilyAccess(user, clean(body.familyId));
  if (!familyAccess.ok) return NextResponse.json({ ok: false, error: familyAccess.error }, { status: familyAccess.status });

  const amountCents = amountCentsFromBody(body);
  if (amountCents <= 0) return NextResponse.json({ ok: false, error: "Adjustment amount is required." }, { status: 400 });

  const requestedAdjustmentReason = clean(body.adjustmentReason);
  const adjustmentOption = requestedAdjustmentReason ? oneTimeBillingAdjustmentOption(requestedAdjustmentReason) : null;
  if (requestedAdjustmentReason && !adjustmentOption) {
    return NextResponse.json({ ok: false, error: "Choose a supported one-time fee or credit." }, { status: 400 });
  }
  const adjustmentNote = clean(body.adjustmentNote);
  if (adjustmentOption && oneTimeBillingAdjustmentNeedsNote(adjustmentOption.id) && !adjustmentNote) {
    return NextResponse.json({ ok: false, error: "A statement note is required for an other fee or credit." }, { status: 400 });
  }
  const adjustmentType = adjustmentOption?.adjustmentType
    ?? (clean(body.adjustmentType).toLowerCase() === "debit" ? "debit" : "credit");
  const adjustmentEffectiveDate = normalizeOneTimeBillingAdjustmentEffectiveDate(body.adjustmentEffectiveDate);
  if (adjustmentOption && !adjustmentEffectiveDate) {
    return NextResponse.json({ ok: false, error: "Choose a valid date for this one-time fee or credit." }, { status: 400 });
  }
  const ledgerAmountCents = adjustmentType === "credit" ? -amountCents : amountCents;
  const description = adjustmentOption
    ? oneTimeBillingAdjustmentDescription(adjustmentOption.id, adjustmentEffectiveDate, adjustmentNote)
    : clean(body.description) || (adjustmentType === "credit" ? "Account credit" : "Manual billing adjustment");
  const adjustmentReason = adjustmentOption?.id ?? "manual";

  const entry = await prisma.$transaction(async (tx) => {
    const account = await tx.billingAccount.upsert({
      where: { familyId: familyAccess.family.id },
      update: {},
      create: { familyId: familyAccess.family.id, balanceCents: 0 },
    });
    const updatedAccount = await tx.billingAccount.update({
      where: { id: account.id },
      data: { balanceCents: { increment: ledgerAmountCents } },
    });
    return tx.ledgerEntry.create({
      data: {
        billingAccountId: account.id,
        type: adjustmentType,
        description,
        amountCents: ledgerAmountCents,
        balanceAfterCents: updatedAccount.balanceCents,
        effectiveAt: new Date(),
        sourceSystem: "bee_suite_manual",
        externalId: `manual:${randomUUID()}`,
        metadata: {
          enteredBy: user.email,
          adjustmentType,
          adjustmentReason,
          adjustmentEffectiveDate,
          adjustmentNote: adjustmentNote || null,
          familyId: familyAccess.family.id,
        },
      },
    });
  });

  await writeAuditLog(user, {
    centerId: familyAccess.centerId,
    action: "billing.ledger_adjustment.created",
    resource: "LedgerEntry",
    resourceId: entry.id,
    metadata: {
      familyId: familyAccess.family.id,
      amountCents: ledgerAmountCents,
      adjustmentType,
      adjustmentReason,
      adjustmentEffectiveDate,
    },
  });

  return NextResponse.json({
    ok: true,
    entry,
    adjustmentType,
    adjustmentReason,
    adjustmentDescription: description,
    balanceAfterCents: entry.balanceAfterCents,
  });
}

async function createAgencyPayment(user: CurrentBillingUser, body: Record<string, unknown>) {
  const familyAccess = await assertFamilyAccess(user, clean(body.familyId));
  if (!familyAccess.ok) return NextResponse.json({ ok: false, error: familyAccess.error }, { status: familyAccess.status });
  return NextResponse.json(
    {
      ok: false,
      error: "Direct agency credits to family ledgers are retired. Create the agency claim and record its remittance in the Agency Claim Queue; that workflow does not change the family balance.",
    },
    { status: 409 },
  );
}

async function manualFamilyPaymentExceedsVisibleBalance(
  familyId: string,
  amountCents: number,
  client: Pick<Prisma.TransactionClient, "billingAccount"> = prisma,
) {
  const account = await client.billingAccount.findUnique({
    where: { familyId },
    select: {
      balanceCents: true,
      ledgerEntries: {
        where: { OR: [{ type: { in: [...AGENCY_LEDGER_ENTRY_TYPES] } }, { sourceSystem: AGENCY_LEDGER_SOURCE_SYSTEM }] },
        select: { type: true, sourceSystem: true, amountCents: true },
      },
    },
  });
  if (!account?.ledgerEntries.length) return false;
  return amountCents > parentVisibleBillingBalanceCents({
    accountBalanceCents: account.balanceCents,
    agencyLedgerEntries: account.ledgerEntries,
  });
}

async function settleOpenInvoicesForOfflinePayment(
  tx: Prisma.TransactionClient,
  input: {
    paymentId: string;
    billingAccountId: string;
    amountCents: number;
    paidAt: Date;
    accountBalanceAfterCents: number;
  },
) {
  const appliedInvoiceIds = await applyFamilyBalancePaymentToOpenInvoices(tx, input);
  if (!appliedInvoiceIds.length) return appliedInvoiceIds;

  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: input.paymentId },
    select: { customFields: true },
  });
  await tx.payment.update({
    where: { id: input.paymentId },
    data: {
      customFields: {
        ...jsonObject(payment.customFields),
        appliedInvoiceIds,
        appliedInvoiceCount: appliedInvoiceIds.length,
        invoiceApplicationStatus: "applied_to_open_invoices",
        status: "paid",
      },
    },
  });
  return appliedInvoiceIds;
}

class OfflinePaymentRequestConflictError extends Error {}

async function findOfflinePaymentReceipt(
  tx: Prisma.TransactionClient,
  input: { billingAccountId: string; externalId: string },
) {
  const entry = await tx.ledgerEntry.findFirst({
    where: { billingAccountId: input.billingAccountId, externalId: input.externalId,
      sourceSystem: { in: ["bee_suite_manual_cash", "bee_suite_manual_check"] } },
    include: { payment: true },
  });
  if (!entry) return null;
  if (!entry.payment || entry.payment.billingAccountId !== input.billingAccountId) throw new Error("Offline payment receipt is incomplete.");
  const fields = jsonObject(entry.payment.customFields);
  const appliedInvoiceIds = Array.isArray(fields.appliedInvoiceIds)
    ? fields.appliedInvoiceIds.filter((value): value is string => typeof value === "string")
    : [];
  return { ok: true, totalCents: entry.payment.amountCents, payment: entry.payment, entry, appliedInvoiceIds, alreadyRecorded: true };
}

class OfflinePaymentReceiptConflictError extends Error {
  readonly receipt: NonNullable<Awaited<ReturnType<typeof findOfflinePaymentReceipt>>>;
  constructor(receipt: NonNullable<Awaited<ReturnType<typeof findOfflinePaymentReceipt>>>) {
    super("This request already recorded a payment with different details. Review that receipt before starting another payment.");
    this.receipt = receipt;
  }
}

async function offlinePaymentReplay(
  tx: Prisma.TransactionClient,
  input: { billingAccountId: string; externalId: string; fingerprint: string },
) {
  const receipt = await findOfflinePaymentReceipt(tx, input);
  if (receipt && jsonObject(receipt.entry.metadata).requestFingerprint !== input.fingerprint) {
    throw new OfflinePaymentReceiptConflictError(receipt);
  }
  return receipt;
}

async function recoverOfflinePaymentReceipt(user: CurrentBillingUser, body: Record<string, unknown>) {
  const access = await assertFamilyAccess(user, clean(body.familyId));
  if (!access.ok) return NextResponse.json({ ok: false, error: access.error }, { status: access.status });
  const requestId = offlinePaymentRequestId(body.requestId);
  if (!requestId) return NextResponse.json({ ok: false, error: "A valid payment request identity is required." }, { status: 400 });
  const account = await prisma.billingAccount.findUnique({ where: { familyId: access.family.id }, select: { id: true } });
  if (!account) return NextResponse.json({ ok: true, found: false });
  const receipt = await findOfflinePaymentReceipt(prisma, { billingAccountId: account.id, externalId: offlinePaymentExternalId(account.id, requestId) });
  // Absence is not proof that a delayed request cannot still commit. The client retains the identity.
  return NextResponse.json({ ok: true, found: Boolean(receipt), receipt });
}

async function createManualCheckPayment(user: CurrentBillingUser, body: Record<string, unknown>) {
  const familyAccess = await assertFamilyAccess(user, clean(body.familyId));
  if (!familyAccess.ok) return NextResponse.json({ ok: false, error: familyAccess.error }, { status: familyAccess.status });
  const amountCents = amountCentsFromBody(body);
  if (amountCents <= 0) return NextResponse.json({ ok: false, error: "Check payment amount is required." }, { status: 400 });
  const requestId = offlinePaymentRequestId(body.requestId);
  if (!requestId) return NextResponse.json({ ok: false, error: "Refresh this billing page before recording the payment." }, { status: 400 });
  const checkNumber = clean(body.checkNumber);
  if (!checkNumber) return NextResponse.json({ ok: false, error: "Check number or reference is required." }, { status: 400 });
  const paidAt = offlinePaymentPaidAt(body.paidAt);
  if (!paidAt) return NextResponse.json({ ok: false, error: "A valid check received date and time is required." }, { status: 400 });
  const description = clean(body.description) || `Check payment #${checkNumber}`;
  const notes = clean(body.notes);

  const result = await prisma.$transaction(async (tx) => {
    const account = await tx.billingAccount.upsert({
      where: { familyId: familyAccess.family.id },
      update: {},
      create: { familyId: familyAccess.family.id, balanceCents: 0 },
    });
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "BillingAccount" WHERE "id" = ${account.id} FOR UPDATE`);
    const identity = offlinePaymentRequestIdentity({
      billingAccountId: account.id, requestId, method: "check", amountCents, paidAt,
      reference: checkNumber, description, notes,
    });
    const replay = await offlinePaymentReplay(tx, { billingAccountId: account.id, ...identity });
    if (replay) return replay;
    if (await manualFamilyPaymentExceedsVisibleBalance(familyAccess.family.id, amountCents, tx)) {
      throw new OfflinePaymentRequestConflictError("Check payment cannot exceed the family-responsibility balance.");
    }
    const payment = await tx.payment.create({
      data: {
        billingAccountId: account.id,
        amountCents,
        status: PaymentStatus.PAID,
        provider: "manual_check",
        externalIdPlaceholder: identity.externalId,
        paidAt,
        customFields: {
          paymentType: "manual_check",
          requestId,
          checkNumber,
          notes: notes || null,
          enteredBy: user.email,
          familyId: familyAccess.family.id,
          centerId: familyAccess.centerId,
        },
      },
    });
    const updatedAccount = await tx.billingAccount.update({
      where: { id: account.id },
      data: { balanceCents: { decrement: amountCents } },
    });
    const entry = await tx.ledgerEntry.create({
      data: {
        billingAccountId: account.id,
        paymentId: payment.id,
        type: "check_payment",
        description,
        amountCents: -amountCents,
        balanceAfterCents: updatedAccount.balanceCents,
        effectiveAt: paidAt,
        sourceSystem: "bee_suite_manual_check",
        externalId: identity.externalId,
        metadata: { checkNumber, notes: notes || null, enteredBy: user.email, requestId, requestFingerprint: identity.fingerprint },
      },
    });
    const appliedInvoiceIds = await settleOpenInvoicesForOfflinePayment(tx, {
      paymentId: payment.id,
      billingAccountId: account.id,
      amountCents,
      paidAt,
      accountBalanceAfterCents: updatedAccount.balanceCents,
    });
    await writeAuditLog(user, {
      centerId: familyAccess.centerId,
      action: "billing.check_payment.created",
      resource: "Payment",
      resourceId: payment.id,
      metadata: { familyId: familyAccess.family.id, amountCents, checkNumber },
    }, tx);
    return { payment, entry, appliedInvoiceIds, alreadyRecorded: false };
  }).catch((error: unknown) => {
    if (error instanceof OfflinePaymentReceiptConflictError) return { error: error.message, receipt: error.receipt } as const;
    if (error instanceof OfflinePaymentRequestConflictError) return { error: error.message, receipt: null } as const;
    throw error;
  });
  if ("error" in result) return NextResponse.json({ ok: false, error: result.error, receipt: result.receipt }, { status: 409 });
  return NextResponse.json({
    ok: true,
    totalCents: amountCents,
    payment: result.payment,
    entry: result.entry,
    appliedInvoiceIds: result.appliedInvoiceIds,
    alreadyRecorded: result.alreadyRecorded,
  });
}

async function createManualCashPayment(user: CurrentBillingUser, body: Record<string, unknown>) {
  const familyAccess = await assertFamilyAccess(user, clean(body.familyId));
  if (!familyAccess.ok) return NextResponse.json({ ok: false, error: familyAccess.error }, { status: familyAccess.status });
  const amountCents = amountCentsFromBody(body);
  if (amountCents <= 0) return NextResponse.json({ ok: false, error: "Cash payment amount is required." }, { status: 400 });
  const requestId = offlinePaymentRequestId(body.requestId);
  if (!requestId) return NextResponse.json({ ok: false, error: "Refresh this billing page before recording the payment." }, { status: 400 });
  const paidAt = offlinePaymentPaidAt(body.paidAt);
  if (!paidAt) return NextResponse.json({ ok: false, error: "A valid cash received date and time is required." }, { status: 400 });
  const reference = clean(body.reference);
  const notes = clean(body.notes);
  const description = clean(body.description) || "Cash payment";

  const result = await prisma.$transaction(async (tx) => {
    const account = await tx.billingAccount.upsert({
      where: { familyId: familyAccess.family.id },
      update: {},
      create: { familyId: familyAccess.family.id, balanceCents: 0 },
    });
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "BillingAccount" WHERE "id" = ${account.id} FOR UPDATE`);
    const identity = offlinePaymentRequestIdentity({
      billingAccountId: account.id, requestId, method: "cash", amountCents, paidAt,
      reference: reference, description, notes,
    });
    const replay = await offlinePaymentReplay(tx, { billingAccountId: account.id, ...identity });
    if (replay) return replay;
    // Record the full cash receipt, including advance payments. Any excess stays
    // on the family ledger as credit; agency ledger entries remain unchanged.
    const payment = await tx.payment.create({
      data: {
        billingAccountId: account.id,
        amountCents,
        status: PaymentStatus.PAID,
        provider: "manual_cash",
        externalIdPlaceholder: identity.externalId,
        paidAt,
        customFields: {
          paymentType: "manual_cash",
          requestId,
          reference: reference || null,
          notes: notes || null,
          enteredBy: user.email,
          familyId: familyAccess.family.id,
          centerId: familyAccess.centerId,
        },
      },
    });
    const updatedAccount = await tx.billingAccount.update({
      where: { id: account.id },
      data: { balanceCents: { decrement: amountCents } },
    });
    const entry = await tx.ledgerEntry.create({
      data: {
        billingAccountId: account.id,
        paymentId: payment.id,
        type: "cash_payment",
        description,
        amountCents: -amountCents,
        balanceAfterCents: updatedAccount.balanceCents,
        effectiveAt: paidAt,
        sourceSystem: "bee_suite_manual_cash",
        externalId: identity.externalId,
        metadata: {
          requestId,
          requestFingerprint: identity.fingerprint,
          reference: reference || null,
          notes: notes || null,
          enteredBy: user.email,
        },
      },
    });
    const appliedInvoiceIds = await settleOpenInvoicesForOfflinePayment(tx, {
      paymentId: payment.id,
      billingAccountId: account.id,
      amountCents,
      paidAt,
      accountBalanceAfterCents: updatedAccount.balanceCents,
    });
    await writeAuditLog(user, {
      centerId: familyAccess.centerId,
      action: "billing.cash_payment.created",
      resource: "Payment",
      resourceId: payment.id,
      metadata: {
        familyId: familyAccess.family.id,
        amountCents,
        reference: reference || null,
      },
    }, tx);
    return { payment, entry, appliedInvoiceIds, alreadyRecorded: false };
  }).catch((error: unknown) => {
    if (error instanceof OfflinePaymentReceiptConflictError) return { error: error.message, receipt: error.receipt } as const;
    if (error instanceof OfflinePaymentRequestConflictError) return { error: error.message, receipt: null } as const;
    throw error;
  });
  if ("error" in result) return NextResponse.json({ ok: false, error: result.error, receipt: result.receipt }, { status: 409 });
  return NextResponse.json({
    ok: true,
    totalCents: amountCents,
    payment: result.payment,
    entry: result.entry,
    appliedInvoiceIds: result.appliedInvoiceIds,
    alreadyRecorded: result.alreadyRecorded,
  });
}

class PayrollReferenceConflictError extends Error {}

async function createPayrollDeductionPayment(user: CurrentBillingUser, body: Record<string, unknown>) {
  const familyAccess = await assertFamilyAccess(user, clean(body.familyId));
  if (!familyAccess.ok) return NextResponse.json({ ok: false, error: familyAccess.error }, { status: familyAccess.status });
  const amountCents = amountCentsFromBody(body);
  if (amountCents <= 0) return NextResponse.json({ ok: false, error: "Payroll deduction amount is required." }, { status: 400 });
  if (await manualFamilyPaymentExceedsVisibleBalance(familyAccess.family.id, amountCents)) {
    return NextResponse.json({ ok: false, error: "Payroll deduction cannot exceed the family-responsibility balance." }, { status: 409 });
  }
  const payrollReference = clean(body.payrollReference);
  if (!payrollReference) return NextResponse.json({ ok: false, error: "Payroll run or pay-period reference is required." }, { status: 400 });
  const paidAt = parseDate(body.paidAt);
  const notes = clean(body.notes);
  const normalizedReference = payrollReference.toLowerCase().replace(/\s+/g, " ");

  let result: { payment: { id: string }; entry: { id: string }; alreadyRecorded: boolean; appliedInvoiceIds: string[] };
  try {
    result = await prisma.$transaction(async (tx) => {
      const account = await tx.billingAccount.upsert({
        where: { familyId: familyAccess.family.id },
        update: {},
        create: { familyId: familyAccess.family.id, balanceCents: 0 },
      });
      const referenceHash = createHash("sha256").update(`${account.id}:${normalizedReference}`).digest("hex").slice(0, 32);
      const externalId = `payroll-deduction:${referenceHash}`;
      const existingEntry = await tx.ledgerEntry.findUnique({
        where: { sourceSystem_externalId: { sourceSystem: "bee_suite_payroll_deduction", externalId } },
        select: { id: true, amountCents: true, payment: { select: { id: true, amountCents: true } } },
      });
      if (existingEntry) {
        if (!existingEntry.payment || existingEntry.amountCents !== -amountCents || existingEntry.payment.amountCents !== amountCents) {
          throw new PayrollReferenceConflictError("That payroll reference is already used for a different amount on this family account.");
        }
        return { payment: existingEntry.payment, entry: existingEntry, alreadyRecorded: true, appliedInvoiceIds: [] };
      }
      const payment = await tx.payment.create({
        data: {
          billingAccountId: account.id,
          amountCents,
          status: PaymentStatus.PAID,
          provider: "manual_payroll_deduction",
          externalIdPlaceholder: externalId,
          paidAt,
          customFields: {
            paymentType: "manual_payroll_deduction",
            payrollReference,
            notes: notes || null,
            enteredBy: user.email,
            familyId: familyAccess.family.id,
            centerId: familyAccess.centerId,
          },
        },
      });
      const updatedAccount = await tx.billingAccount.update({
        where: { id: account.id },
        data: { balanceCents: { decrement: amountCents } },
      });
      const entry = await tx.ledgerEntry.create({
        data: {
          billingAccountId: account.id,
          paymentId: payment.id,
          type: "payroll_deduction_payment",
          description: `Payroll deduction payment: ${payrollReference}`,
          amountCents: -amountCents,
          balanceAfterCents: updatedAccount.balanceCents,
          effectiveAt: new Date(),
          sourceSystem: "bee_suite_payroll_deduction",
          externalId,
          metadata: { payrollReference, notes: notes || null, enteredBy: user.email },
        },
      });
      const appliedInvoiceIds = await settleOpenInvoicesForOfflinePayment(tx, {
        paymentId: payment.id,
        billingAccountId: account.id,
        amountCents,
        paidAt,
        accountBalanceAfterCents: updatedAccount.balanceCents,
      });
      await tx.auditLog.create({
        data: {
          tenantId: user.tenantId,
          centerId: familyAccess.centerId,
          userId: user.id,
          action: "billing.payroll_deduction_payment.created",
          resource: "Payment",
          resourceId: payment.id,
          metadata: { familyId: familyAccess.family.id, amountCents, payrollReference, payrollWithheldAt: paidAt.toISOString() },
        },
      });
      return { payment, entry, alreadyRecorded: false, appliedInvoiceIds };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof PayrollReferenceConflictError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: 409 });
    }
    throw error;
  }

  return NextResponse.json({
    ok: true,
    totalCents: amountCents,
    payment: result.payment,
    entry: result.entry,
    alreadyRecorded: result.alreadyRecorded,
    appliedInvoiceIds: result.appliedInvoiceIds,
  });
}

async function refundStripePayment(user: CurrentBillingUser, body: Record<string, unknown>) {
  const familyId = clean(body.familyId);
  if (!familyId) return NextResponse.json({ ok: false, error: "Choose a family to refund." }, { status: 400 });
  const amountCents = amountCentsFromBody(body);
  if (amountCents <= 0) return NextResponse.json({ ok: false, error: "Refund amount is required." }, { status: 400 });
  const reason = clean(body.reason) || clean(body.description);
  if (!reason) return NextResponse.json({ ok: false, error: "Refund reason is required." }, { status: 400 });

  const preferredIds = Array.isArray(body.paymentIds)
    ? body.paymentIds.map((value) => clean(value)).filter(Boolean)
    : clean(body.paymentId) ? [clean(body.paymentId)] : [];
  const requestedOperationId = clean(body.operationId);
  if ((body.operationId !== undefined && typeof body.operationId !== "string") || (requestedOperationId && !/^[A-Za-z0-9_-]{1,191}$/.test(requestedOperationId))) return NextResponse.json({ ok: false, error: "A valid refund request identity is required." }, { status: 400 });
  const operationId = requestedOperationId || randomUUID();
  const validation = await validateFamilyRefundAvailability(user, {
    familyId,
    amountCents,
    preferredPaymentIds: preferredIds,
    operationId,
    reason,
  });
  if (!validation.ok) {
    return NextResponse.json(
      { ok: false, error: validation.error, availableCents: validation.availableCents },
      { status: validation.status },
    );
  }

  if (refundSubmissionMode(user.role) === "request_approval") {
    const refundRequest = await prisma.refundRequest.create({
      data: {
        tenantId: user.tenantId,
        centerId: validation.centerId,
        familyId,
        requestedById: user.id,
        amountCents,
        reason,
        selectedPaymentIds: preferredIds,
      },
    });
    const executiveUsers = await prisma.user.findMany({
      where: {
        isActive: true,
        OR: [
          { role: UserRole.PLATFORM_OWNER },
          {
            tenantId: user.tenantId,
            role: { in: [UserRole.BRAND_ADMIN, UserRole.REGIONAL_MANAGER] },
          },
        ],
      },
      select: { id: true },
    });
    if (executiveUsers.length) {
      await prisma.notification.createMany({
        data: executiveUsers.map((executive) => ({
          userId: executive.id,
          title: "Refund approval required",
          body: `${user.name || user.email} requested a ${moneyLabel(amountCents)} refund for ${validation.familyName}. Open the executive dashboard to approve or deny it with a reason.`,
          type: "refund_approval",
          priority: "high",
          dedupeKey: `refund-approval:${refundRequest.id}:${executive.id}`,
        })),
        skipDuplicates: true,
      });
    }
    await writeAuditLog(user, {
      centerId: validation.centerId,
      action: "billing.refund.requested",
      resource: "RefundRequest",
      resourceId: refundRequest.id,
      metadata: {
        familyId,
        amountCents,
        reason,
        selectedPaymentIds: preferredIds,
        notifiedExecutiveCount: executiveUsers.length,
      },
    });
    return NextResponse.json({
      ok: true,
      pendingApproval: true,
      requestId: refundRequest.id,
      totalCents: amountCents,
      notifiedExecutiveCount: executiveUsers.length,
    });
  }

  const result = await issueFamilyRefund(user, {
    familyId,
    amountCents,
    reason,
    preferredPaymentIds: preferredIds,
    operationId,
  });
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error, availableCents: result.availableCents },
      { status: result.status },
    );
  }
  return NextResponse.json(result);
}

async function updateInvoice(user: CurrentBillingUser, body: Record<string, unknown>) {
  const invoiceId = clean(body.invoiceId) || clean(body.id);
  if (!invoiceId) return NextResponse.json({ ok: false, error: "Invoice is required." }, { status: 400 });

  const amountProvided = clean(body.amountDollars) || body.amountCents !== undefined;
  const nextTotalCents = amountProvided ? amountCentsFromBody(body) : null;
  if (amountProvided && (!nextTotalCents || nextTotalCents <= 0)) {
    return NextResponse.json({ ok: false, error: "Invoice amount must be greater than zero." }, { status: 400 });
  }

  const dueDateText = clean(body.dueDate);
  const nextDueDate = dueDateText ? new Date(dueDateText) : null;
  if (nextDueDate && Number.isNaN(nextDueDate.getTime())) {
    return NextResponse.json({ ok: false, error: "Invoice due date is not valid." }, { status: 400 });
  }

  const descriptionProvided = Object.prototype.hasOwnProperty.call(body, "description");
  const requestedDescription = descriptionProvided ? clean(body.description) : "";
  if (descriptionProvided && !requestedDescription) {
    return NextResponse.json({ ok: false, error: "Invoice details are required." }, { status: 400 });
  }

  if (!amountProvided && !nextDueDate && !descriptionProvided) {
    return NextResponse.json({ ok: false, error: "Provide an amount, due date, or invoice details to update." }, { status: 400 });
  }

  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      billingAccount: {
        select: {
          id: true,
          balanceCents: true,
          family: { select: { id: true, name: true, centerId: true } },
        },
      },
      items: { orderBy: { id: "asc" }, select: { id: true, description: true, amountCents: true, productId: true } },
    },
  });
  if (!invoice) return NextResponse.json({ ok: false, error: "Invoice not found." }, { status: 404 });

  const requestedFamilyId = clean(body.familyId);
  if (requestedFamilyId && requestedFamilyId !== invoice.billingAccount.family.id) {
    return NextResponse.json({ ok: false, error: "Invoice does not belong to the selected family." }, { status: 403 });
  }
  const centerId = invoice.billingAccount.family.centerId;
  if (!centerId || !canAccessCenter(user, centerId)) {
    return NextResponse.json({ ok: false, error: "You do not have access to this invoice." }, { status: 403 });
  }
  const targetCenter = await prisma.center.findUnique({
    where: { id: centerId }, select: { organization: { select: { tenantId: true } } },
  });
  if (targetCenter?.organization.tenantId !== user.tenantId) {
    return NextResponse.json({ ok: false, error: "Invoice not found." }, { status: 404 });
  }
  const target = { invoiceId: invoice.id, billingAccountId: invoice.billingAccount.id,
    familyId: invoice.billingAccount.family.id, centerId, tenantId: user.tenantId };

  const result = await retrySerialization(() => prisma.$transaction(async (tx) => {
    // Match payment claims/refund application: lock account before invoice, then
    // recompute from current rows. A stale request must never double its delta.
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "BillingAccount" WHERE "id" = ${target.billingAccountId} FOR UPDATE`);
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Invoice" WHERE "id" = ${target.invoiceId} FOR UPDATE`);
    const invoice = await tx.invoice.findUnique({
      where: { id: target.invoiceId },
      include: {
        billingAccount: { include: { family: true } },
        items: { orderBy: { id: "asc" }, select: { id: true, description: true, amountCents: true, productId: true } },
        ledgerEntries: { select: { amountCents: true, paymentId: true, type: true, externalId: true, sourceSystem: true, metadata: true } },
      },
    });
    if (!invoice || invoice.billingAccountId !== target.billingAccountId
      || invoice.billingAccount.family.id !== target.familyId
      || invoice.billingAccount.family.centerId !== target.centerId) {
      return { error: "Invoice changed. Refresh and review it again.", status: 409 };
    }
    if (!await authorizeBillingActorForTarget(tx, user, target)) {
      return { error: "You no longer have access to this invoice.", status: 403 };
    }
    if ((amountProvided || descriptionProvided) && invoiceResponsibilitySeparation(invoice.customFields)) {
      return { error: "The amount or item description cannot be changed after family and agency responsibility has been separated.", status: 409 };
    }

    const currentDescription = invoice.items[0]?.description || clean((jsonObject(invoice.customFields)).description) || invoice.number;
    const description = descriptionProvided ? requestedDescription : currentDescription;
    const totalCents = nextTotalCents ?? invoice.totalCents;
    const dueDate = nextDueDate ?? invoice.dueDate;
    const amountDeltaCents = totalCents - invoice.totalCents;
    const amountChanged = amountDeltaCents !== 0;
    const dueDateChanged = dueDate.getTime() !== invoice.dueDate.getTime();
    const descriptionChanged = description !== currentDescription;

    const fieldsChanged = amountChanged || dueDateChanged || descriptionChanged;
    if (invoice.status !== PaymentStatus.OPEN && !(invoice.status === PaymentStatus.PAID && !fieldsChanged)) {
      return { error: "Only open invoices can be edited.", status: 400 };
    }
    const ledgerBalanceAfterCents = invoiceLedgerBalanceCents(invoice.ledgerEntries) + amountDeltaCents;
    // Credit-first collection records an invoice-scoped allocation as a zero-
    // dollar marker; its balance effect already occurred in the household pool.
    // Count only that canonical marker, never payment metadata or pool balance.
    const creditMarkers = invoice.ledgerEntries.filter((entry) => entry.type === "account_credit_application" && entry.amountCents === 0);
    let allocatedCreditCents = 0;
    if (creditMarkers.length) {
      const marker = creditMarkers[0];
      const allocation = jsonObject(marker.metadata);
      const credit = allocation.accountCreditAppliedCents;
      const principal = allocation.stripeChargePrincipalCents;
      const originalTotal = allocation.invoiceTotalCents ?? allocation.invoiceAmountCents;
      if ((allocation.invoiceTotalCents !== undefined && allocation.invoiceAmountCents !== undefined
        && allocation.invoiceTotalCents !== allocation.invoiceAmountCents)
        || creditMarkers.length !== 1 || marker.sourceSystem !== "bee_suite"
        || marker.externalId !== `account-credit:invoice:${invoice.id}`
        || typeof credit !== "number" || !Number.isSafeInteger(credit) || credit <= 0
        || typeof principal !== "number" || !Number.isSafeInteger(principal) || principal < 0
        || typeof originalTotal !== "number" || !Number.isSafeInteger(originalTotal) || originalTotal <= 0
        || credit + principal !== originalTotal) {
        return { error: "This invoice's account-credit allocation requires billing review before correction.", status: 409 };
      }
      // Pool refunds are not allocated back to individual credit markers. Do
      // not treat a historical allocation as still funded when that is unknown.
      const poolRefund = await tx.ledgerEntry.findFirst({
        where: { billingAccountId: target.billingAccountId, invoiceId: null, type: "refund", amountCents: { gt: 0 } },
        select: { id: true },
      });
      if (poolRefund) return { error: "Refunded household credit requires invoice-allocation review before correction.", status: 409 };
      allocatedCreditCents = credit;
    } else if (!invoice.ledgerEntries.some((entry) => entry.type === "account_credit_application" && entry.amountCents < 0)
      && (jsonObject(invoice.customFields).paidByBalancePayment === true
        || jsonObject(invoice.customFields).paidByAccountCredit === true
        || jsonObject(invoice.customFields).paidWithAccountCredit === true)) {
      // Flags alone do not prove coverage. A posted negative credit application
      // already affects the invoice ledger sum and must not be deducted again.
      return { error: "This pooled-payment invoice requires allocation review before correction.", status: 409 };
    }
    const invoiceOutstandingAfterCents = ledgerBalanceAfterCents - allocatedCreditCents;
    // A household credit is not proof this invoice was paid. Require its own
    // charge ledger before using its linked payments/refunds to settle it.
    const hasChargeLedger = invoice.ledgerEntries.some((entry) =>
      (entry.type === "invoice" || entry.type === "tuition_charge") && !entry.paymentId && entry.amountCents > 0);
    const status = invoice.status === PaymentStatus.OPEN && hasChargeLedger && invoiceOutstandingAfterCents <= 0
      ? PaymentStatus.PAID : invoice.status;
    if (!fieldsChanged && status === invoice.status) {
      return {
        updated: false,
        invoice: {
          id: invoice.id,
          number: invoice.number,
          status: invoice.status,
          dueDate: invoice.dueDate,
          totalCents: invoice.totalCents,
          items: invoice.items,
        },
        deltaCents: 0,
        balanceAfterCents: invoice.billingAccount.balanceCents,
        ledgerEntryId: null,
      };
    }

    const now = new Date();
    const currentFields = jsonObject(invoice.customFields);
    await tx.invoice.update({
      where: { id: invoice.id },
      data: {
        totalCents,
        dueDate,
        status,
        customFields: {
          ...currentFields,
          lastEditedAt: now.toISOString(),
          lastEditedByUserId: user.id,
          lastEditedByEmail: user.email,
          lastEditReason: clean(body.reason) || "Director invoice edit",
          lastEditPreviousTotalCents: invoice.totalCents,
          lastEditPreviousDueDate: invoice.dueDate.toISOString(),
          lastEditPreviousDescription: currentDescription,
          status: status.toLowerCase(),
        },
      },
    });

    if (amountChanged || descriptionChanged) {
      const primaryItem = invoice.items[0];
      if (primaryItem) {
        await tx.invoiceItem.update({
          where: { id: primaryItem.id },
          data: { description, amountCents: totalCents },
        });
        if (invoice.items.length > 1) {
          await tx.invoiceItem.deleteMany({
            where: { invoiceId: invoice.id, id: { not: primaryItem.id } },
          });
        }
      } else {
        await tx.invoiceItem.create({
          data: {
            invoiceId: invoice.id,
            description,
            amountCents: totalCents,
          },
        });
      }
    }

    let balanceAfterCents = invoice.billingAccount.balanceCents;
    let ledgerEntryId: string | null = null;
    if (amountDeltaCents !== 0) {
      const updatedAccount = await tx.billingAccount.update({
        where: { id: invoice.billingAccount.id },
        data: { balanceCents: { increment: amountDeltaCents } },
        select: { balanceCents: true },
      });
      balanceAfterCents = updatedAccount.balanceCents;
      const ledgerEntry = await tx.ledgerEntry.create({
        data: {
          billingAccountId: invoice.billingAccount.id,
          invoiceId: invoice.id,
          type: "invoice_adjustment",
          description: `Invoice correction for ${invoice.number}: ${moneyLabel(invoice.totalCents)} to ${moneyLabel(totalCents)}`,
          amountCents: amountDeltaCents,
          balanceAfterCents,
          sourceSystem: "bee_suite_manual",
          externalId: `invoice-edit:${invoice.id}:${randomUUID()}`,
          metadata: {
            editedBy: user.email,
            familyId: invoice.billingAccount.family.id,
            centerId,
            previousTotalCents: invoice.totalCents,
            updatedTotalCents: totalCents,
            previousDueDate: invoice.dueDate.toISOString(),
            updatedDueDate: dueDate.toISOString(),
            previousDescription: currentDescription,
            updatedDescription: description,
          },
        },
      });
      ledgerEntryId = ledgerEntry.id;
    }

    const updatedInvoice = await tx.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
      select: {
        id: true,
        number: true,
        status: true,
        dueDate: true,
        totalCents: true,
        items: { orderBy: { id: "asc" }, select: { id: true, description: true, amountCents: true, productId: true } },
      },
    });

    await tx.auditLog.create({ data: {
      tenantId: target.tenantId,
      centerId: target.centerId,
      userId: user.id,
      action: "billing.invoice.updated",
      resource: "Invoice",
      resourceId: invoice.id,
      metadata: {
        familyId: invoice.billingAccount.family.id,
        previousTotalCents: invoice.totalCents,
        updatedTotalCents: totalCents,
        deltaCents: amountDeltaCents,
        previousDueDate: invoice.dueDate.toISOString(),
        updatedDueDate: dueDate.toISOString(),
        previousDescription: currentDescription,
        updatedDescription: description,
        ledgerEntryId,
        previousStatus: invoice.status,
        updatedStatus: status,
        invoiceLedgerBalanceAfterCents: ledgerBalanceAfterCents,
        accountCreditAllocatedCents: allocatedCreditCents,
        invoiceOutstandingAfterCents,
        reason: clean(body.reason) || "Director invoice edit",
      },
    } });
    await tx.center.update({ where: { id: target.centerId }, data: { updatedAt: new Date() } });

    return { updated: true, invoice: updatedInvoice, deltaCents: amountDeltaCents, balanceAfterCents, ledgerEntryId };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })).catch((error: unknown) => {
    if (error && typeof error === "object" && "code" in error && error.code === "P2034") {
      return { error: "Invoice activity changed during the update. Refresh and try again.", status: 409 };
    }
    throw error;
  });

  if ("error" in result) return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, ...result });
}

async function applyExistingInvoiceCredit(user: CurrentBillingUser, body: Record<string, unknown>) {
  const invoiceId = clean(body.invoiceId);
  const familyId = clean(body.familyId);
  const centerId = clean(body.centerId);
  const expectedTotalCents = body.expectedInvoiceTotalCents;
  const expectedBalanceCents = body.expectedAccountBalanceCents;
  const expectedInvoiceReviewKey = clean(body.expectedInvoiceReviewKey);
  if (!invoiceId || !familyId || !centerId || !Number.isSafeInteger(expectedTotalCents)
    || Number(expectedTotalCents) <= 0 || !Number.isSafeInteger(expectedBalanceCents) || !expectedInvoiceReviewKey) {
    return NextResponse.json({ ok: false, error: "Review the school, family, invoice and account balance before applying existing credit." }, { status: 400 });
  }
  if (!canAccessCenter(user, centerId)) {
    return NextResponse.json({ ok: false, error: "You do not have access to this school." }, { status: 403 });
  }
  const center = await prisma.center.findFirst({
    where: { id: centerId, organization: { tenantId: user.tenantId } }, select: { id: true },
  });
  if (!center) return NextResponse.json({ ok: false, error: "School not found." }, { status: 404 });
  const access = await prisma.invoice.findFirst({
    where: { id: invoiceId, billingAccount: { familyId, family: { centerId } } },
    select: { billingAccountId: true },
  });
  if (!access) return NextResponse.json({ ok: false, error: "Invoice not found for the selected school and family." }, { status: 404 });
  const target = { tenantId: user.tenantId, centerId, familyId, billingAccountId: access.billingAccountId };

  const result = await retrySerialization(() => prisma.$transaction(async (tx) => {
    // Use the same account-before-invoice lock order as payment claims and
    // corrections. Recompute coverage while holding the account lock.
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "BillingAccount" WHERE "id" = ${target.billingAccountId} FOR UPDATE`);
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Invoice" WHERE "id" = ${invoiceId} FOR UPDATE`);
    if (!await authorizeBillingActorForTarget(tx, user, target)) {
      return { error: "You no longer have access to this invoice.", status: 403 };
    }
    const invoice = await tx.invoice.findUnique({
      where: { id: invoiceId },
      include: {
        ledgerEntries: true,
        items: { select: { id: true, description: true, amountCents: true, productId: true } },
        billingAccount: { include: { family: true, payments: { where: { status: PaymentStatus.DRAFT } } } },
      },
    });
    if (!invoice || invoice.billingAccountId !== target.billingAccountId
      || invoice.billingAccount.family.id !== familyId || invoice.billingAccount.family.centerId !== centerId) {
      return { error: "Invoice changed. Refresh and review it again.", status: 409 };
    }
    const marker = invoice.ledgerEntries.find((entry) => entry.sourceSystem === "bee_suite"
      && entry.externalId === `account-credit:invoice:${invoice.id}`);
    const fields = jsonObject(invoice.customFields);
    if (clean(fields.kind) === "registration_fee_deposit" || clean(fields.checkoutPurpose) === "registration_fee_deposit"
      || clean(fields.enrollmentId) || clean(fields.registrationSubmissionId)) {
      return { error: "Registration invoices must be settled through their enrollment billing workflow.", status: 409 };
    }
    const allocation = jsonObject(marker?.metadata);
    if (invoice.status === PaymentStatus.PAID && marker?.type === "account_credit_application"
      && marker.amountCents === 0 && marker.paymentId === null
      && allocation.accountCreditAppliedCents === invoice.totalCents
      && allocation.invoiceTotalCents === invoice.totalCents
      && allocation.stripeChargePrincipalCents === 0 && allocation.fullyCoveredByCredit === true) {
      return { alreadyApplied: true, invoiceNumber: invoice.number, accountCreditAppliedCents: invoice.totalCents,
        balanceCents: invoice.billingAccount.balanceCents };
    }
    if (invoice.totalCents !== expectedTotalCents || invoice.billingAccount.balanceCents !== expectedBalanceCents
      || invoiceCreditReviewKey(invoice) !== expectedInvoiceReviewKey) {
      return { error: "The invoice details or family balance changed. Refresh and review them before applying credit.", status: 409 };
    }
    // A new explicit allocation is restricted to a pristine, unpaid local
    // invoice. Existing adjustments/allocations/provider activity need review.
    if (invoice.status !== PaymentStatus.OPEN || !Number.isSafeInteger(invoice.totalCents) || invoice.totalCents <= 0) {
      return { error: "Choose an open invoice with a positive amount before applying credit.", status: 409 };
    }
    if (invoice.billingAccount.payments.length > 0) {
      return { error: "A payment or checkout is pending for this family. Let it finish or expire before applying credit.", status: 409 };
    }
    if (invoice.ledgerEntries.some((entry) => entry.paymentId)
      || invoiceLedgerBalanceCents(invoice.ledgerEntries) !== invoice.totalCents) {
      return { error: "This invoice has payment or adjustment activity requiring billing review before applying credit.", status: 409 };
    }
    if (invoice.sourceSystem?.toLowerCase().includes("stripe") || invoice.externalId?.startsWith("in_")
      || typeof fields.stripeInvoiceId === "string") {
      return { error: "This invoice is managed by Stripe. Use its provider billing workflow to settle it.", status: 409 };
    }
    if (marker || invoice.ledgerEntries.some((entry) => entry.type === "account_credit_application")) {
      return { error: "This invoice already has credit-allocation activity that requires billing review.", status: 409 };
    }
    if (fields.responsibilitySeparation !== undefined
      || (hasSubsidyResponsibilityEvidence(invoice.customFields)
        && !invoiceResponsibilityReviewExempt(invoice.customFields, invoice.totalCents))) {
      return { error: "Agency responsibility must be reviewed before applying household credit to this invoice.", status: 409 };
    }
    const restrictedActivity = await tx.ledgerEntry.findFirst({
      where: { billingAccountId: target.billingAccountId, OR: [
        { type: { in: [...AGENCY_LEDGER_ENTRY_TYPES] } }, { sourceSystem: AGENCY_LEDGER_SOURCE_SYSTEM },
        { invoiceId: null, type: "refund", amountCents: { gt: 0 } },
      ] },
      select: { id: true },
    });
    if (restrictedActivity) {
      return { error: "Agency activity or refunded household credit requires billing review before applying existing credit.", status: 409 };
    }
    const applied = await applyAccountCreditToInvoice(tx, { invoiceId });
    if (!applied.applied) {
      return { error: applied.reason === "insufficient_account_credit"
        ? "Existing household credit does not fully cover this invoice. No credit or payment was created."
        : "Existing credit could not be applied. Refresh the invoice and review its billing activity.", status: 409 };
    }
    await tx.auditLog.create({ data: {
      tenantId: user.tenantId, centerId, userId: user.id,
      action: "billing.invoice.existing_credit_applied", resource: "Invoice", resourceId: invoiceId,
      metadata: { familyId, invoiceNumber: invoice.number, accountCreditAppliedCents: applied.accountCreditAppliedCents ?? invoice.totalCents,
        previousStatus: PaymentStatus.OPEN, updatedStatus: PaymentStatus.PAID,
        accountBalanceBeforeCents: invoice.billingAccount.balanceCents, accountBalanceAfterCents: invoice.billingAccount.balanceCents,
        stripeChargePrincipalCents: 0, noStripePaymentSubmitted: true },
    } });
    await tx.center.update({ where: { id: centerId }, data: { updatedAt: new Date() } });
    return { alreadyApplied: false, invoiceNumber: invoice.number, accountCreditAppliedCents: applied.accountCreditAppliedCents,
      balanceCents: invoice.billingAccount.balanceCents };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
  if ("error" in result) return NextResponse.json({ ok: false, error: result.error }, { status: result.status });
  return NextResponse.json({ ok: true, ...result, invoiceStatus: PaymentStatus.PAID, noStripePaymentSubmitted: true });
}

async function voidInvoice(user: CurrentBillingUser, body: Record<string, unknown>) {
  const invoiceId = clean(body.invoiceId) || clean(body.id);
  const reason = clean(body.reason).slice(0, 500);
  if (!invoiceId) return NextResponse.json({ ok: false, error: "Invoice is required." }, { status: 400 });
  if (reason.length < 5) {
    return NextResponse.json({ ok: false, error: "Enter a reason for voiding this invoice." }, { status: 400 });
  }

  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      ledgerEntries: { select: { amountCents: true, paymentId: true } },
      billingAccount: {
        select: {
          id: true,
          family: { select: { id: true, name: true, centerId: true } },
          payments: { where: { status: PaymentStatus.DRAFT }, select: { status: true, provider: true, customFields: true } },
        },
      },
    },
  });
  if (!invoice) return NextResponse.json({ ok: false, error: "Invoice not found." }, { status: 404 });

  const requestedFamilyId = clean(body.familyId);
  if (requestedFamilyId && requestedFamilyId !== invoice.billingAccount.family.id) {
    return NextResponse.json({ ok: false, error: "Invoice does not belong to the selected family." }, { status: 403 });
  }
  const centerId = invoice.billingAccount.family.centerId;
  if (!centerId || !canAccessCenter(user, centerId)) {
    return NextResponse.json({ ok: false, error: "You do not have access to this invoice." }, { status: 403 });
  }
  const initialBlocker = invoiceVoidBlocker({ ...invoice, payments: invoice.billingAccount.payments });
  if (initialBlocker) return NextResponse.json({ ok: false, error: initialBlocker }, { status: 409 });
  if (invoiceResponsibilitySeparation(invoice.customFields)) {
    return NextResponse.json(
      { ok: false, error: "A separated invoice cannot be voided because it has a linked agency receivable." },
      { status: 409 },
    );
  }

  const result = await prisma.$transaction(async (tx) => {
    const current = await tx.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
      include: {
        ledgerEntries: { select: { amountCents: true, paymentId: true } },
        billingAccount: {
          select: {
            id: true,
            payments: { where: { status: PaymentStatus.DRAFT }, select: { status: true, provider: true, customFields: true } },
          },
        },
      },
    });
    const blocker = invoiceVoidBlocker({ ...current, payments: current.billingAccount.payments });
    if (blocker) throw new Error(`INVOICE_VOID_BLOCKED:${blocker}`);
    if (invoiceResponsibilitySeparation(current.customFields)) {
      throw new Error("INVOICE_VOID_BLOCKED:A separated invoice cannot be voided because it has a linked agency receivable.");
    }

    const voidedAt = new Date();
    const updated = await tx.invoice.updateMany({
      where: { id: current.id, status: PaymentStatus.OPEN },
      data: {
        status: PaymentStatus.VOID,
        customFields: {
          ...jsonObject(current.customFields),
          voidedAt: voidedAt.toISOString(),
          voidedByUserId: user.id,
          voidedByEmail: user.email,
          voidReason: reason,
        },
      },
    });
    if (updated.count !== 1) throw new Error("INVOICE_VOID_BLOCKED:Invoice changed before it could be voided. Refresh and try again.");

    const reversalCents = invoiceLedgerBalanceCents(current.ledgerEntries);
    const account = await tx.billingAccount.update({
      where: { id: current.billingAccount.id },
      data: { balanceCents: { decrement: reversalCents } },
      select: { balanceCents: true },
    });
    const ledgerEntry = await tx.ledgerEntry.create({
      data: {
        billingAccountId: current.billingAccount.id,
        invoiceId: current.id,
        type: "invoice_void",
        description: `Voided ${current.number}: ${reason}`,
        amountCents: -reversalCents,
        balanceAfterCents: account.balanceCents,
        sourceSystem: "bee_suite_manual",
        externalId: `invoice-void:${current.id}`,
        metadata: {
          voidedBy: user.email,
          reason,
          previousStatus: PaymentStatus.OPEN,
          updatedStatus: PaymentStatus.VOID,
        },
      },
    });
    await tx.auditLog.create({
      data: {
        tenantId: user.tenantId,
        centerId,
        userId: user.id,
        action: "billing.invoice.voided",
        resource: "Invoice",
        resourceId: current.id,
        metadata: {
          familyId: invoice.billingAccount.family.id,
          invoiceNumber: current.number,
          amountCents: reversalCents,
          reason,
          ledgerEntryId: ledgerEntry.id,
        },
      },
    });
    await tx.center.update({ where: { id: centerId }, data: { updatedAt: voidedAt } });
    return {
      invoice: { id: current.id, number: current.number, status: PaymentStatus.VOID, totalCents: current.totalCents },
      reversedCents: reversalCents,
      balanceAfterCents: account.balanceCents,
      ledgerEntryId: ledgerEntry.id,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "";
    if (message.startsWith("INVOICE_VOID_BLOCKED:")) return { error: message.slice("INVOICE_VOID_BLOCKED:".length) } as const;
    throw error;
  });

  if ("error" in result) return NextResponse.json({ ok: false, error: result.error }, { status: 409 });
  return NextResponse.json({ ok: true, voided: true, ...result });
}

async function separateInvoiceResponsibility(user: CurrentBillingUser, body: Record<string, unknown>) {
  const invoiceId = clean(body.invoiceId);
  const expectedInvoiceTotalCents = Number(body.expectedInvoiceTotalCents);
  const expectedAccountBalanceCents = Number(body.expectedAccountBalanceCents);
  const familyResponsibilityCents = Number(body.familyResponsibilityCents);
  const agencyResponsibilityCents = Number(body.agencyResponsibilityCents);
  const agencyName = clean(body.agencyName).slice(0, 160);
  const authorizationNumber = clean(body.authorizationNumber).slice(0, 160) || null;
  const coverageStart = clean(body.coverageStart).slice(0, 10) || null;
  const coverageEnd = clean(body.coverageEnd).slice(0, 10) || null;

  if (!invoiceId) return NextResponse.json({ ok: false, error: "Invoice is required." }, { status: 400 });
  if (!Number.isInteger(expectedInvoiceTotalCents) || expectedInvoiceTotalCents <= 0) {
    return NextResponse.json({ ok: false, error: "Review the current invoice total before separating responsibility." }, { status: 400 });
  }
  if (!Number.isInteger(expectedAccountBalanceCents)) {
    return NextResponse.json({ ok: false, error: "Review the current family balance before separating responsibility." }, { status: 400 });
  }

  const access = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    select: { billingAccount: { select: { family: { select: { centerId: true } } } } },
  });
  if (!access) return NextResponse.json({ ok: false, error: "Invoice not found." }, { status: 404 });
  const centerId = access.billingAccount.family.centerId;
  if (!centerId || !canAccessCenter(user, centerId)) {
    return NextResponse.json({ ok: false, error: "You do not have access to this invoice." }, { status: 403 });
  }

  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Invoice" WHERE "id" = ${invoiceId} FOR UPDATE`);
    const invoice = await tx.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      select: {
        id: true,
        number: true,
        createdAt: true,
        status: true,
        totalCents: true,
        customFields: true,
        items: { select: { description: true, amountCents: true } },
        ledgerEntries: { select: { paymentId: true } },
        billingAccount: {
          select: {
            id: true,
            balanceCents: true,
            customFields: true,
            family: {
              select: {
                id: true,
                centerId: true,
                customFields: true,
                children: { select: { id: true, customFields: true } },
              },
            },
          },
        },
      },
    });
    if (invoice.billingAccount.family.centerId !== centerId) {
      throw new Error("RESPONSIBILITY_SPLIT_BLOCKED:Invoice school changed. Refresh and try again.");
    }

    const existing = invoiceResponsibilitySeparation(invoice.customFields);
    if (existing) {
      if (
        existing.originalInvoiceTotalCents === expectedInvoiceTotalCents
        && existing.familyResponsibilityCents === familyResponsibilityCents
        && existing.agencyResponsibilityCents === agencyResponsibilityCents
        && existing.agencyName === agencyName
      ) {
        return {
          alreadySeparated: true,
          invoiceId: invoice.id,
          invoiceNumber: invoice.number,
          familyResponsibilityCents: existing.familyResponsibilityCents,
          agencyResponsibilityCents: existing.agencyResponsibilityCents,
          agencyName: existing.agencyName,
          invoiceStatus: invoice.status,
        };
      }
      throw new Error("RESPONSIBILITY_SPLIT_BLOCKED:This invoice responsibility has already been separated.");
    }
    if (invoice.status !== PaymentStatus.OPEN) {
      throw new Error("RESPONSIBILITY_SPLIT_BLOCKED:Only an open invoice can be separated.");
    }
    if (invoice.totalCents !== expectedInvoiceTotalCents || invoice.billingAccount.balanceCents !== expectedAccountBalanceCents) {
      throw new Error("RESPONSIBILITY_SPLIT_BLOCKED:The invoice or account balance changed. Refresh and review the current amounts again.");
    }
    const itemTotalCents = invoice.items.reduce((sum, item) => sum + item.amountCents, 0);
    const validationError = responsibilitySeparationError({
      invoiceTotalCents: invoice.totalCents,
      accountBalanceCents: invoice.billingAccount.balanceCents,
      itemTotalCents,
      familyResponsibilityCents,
      agencyResponsibilityCents,
      agencyName,
    });
    if (validationError) throw new Error(`RESPONSIBILITY_SPLIT_BLOCKED:${validationError}`);
    if (invoiceResponsibilityReviewExempt(
      invoice.customFields,
      invoice.totalCents,
      ...invoice.billingAccount.family.children.map((child) => ({ id: child.id, customFields: child.customFields })),
    )) {
      throw new Error("RESPONSIBILITY_SPLIT_BLOCKED:This invoice is already confirmed as family-only responsibility.");
    }
    if (!hasSubsidyResponsibilityEvidence(
      invoice.customFields,
      invoice.billingAccount.customFields,
      invoice.billingAccount.family.customFields,
      invoice.items.map((item) => item.description),
      invoice.billingAccount.family.children.map((child) => child.customFields),
    )) {
      throw new Error("RESPONSIBILITY_SPLIT_BLOCKED:This invoice does not contain subsidy or agency responsibility evidence.");
    }

    const linkedPaymentCount = await tx.payment.count({
      where: {
        billingAccountId: invoice.billingAccount.id,
        status: { in: [PaymentStatus.DRAFT, PaymentStatus.OPEN, PaymentStatus.PAID, PaymentStatus.REFUNDED] },
        customFields: { path: ["invoiceId"], equals: invoice.id },
      },
    });
    if (linkedPaymentCount > 0 || invoice.ledgerEntries.some((entry) => entry.paymentId)) {
      throw new Error("RESPONSIBILITY_SPLIT_BLOCKED:This invoice has payment activity. Review it before changing responsibility.");
    }
    const recentAccountPayments = await tx.payment.findMany({
      where: {
        billingAccountId: invoice.billingAccount.id,
        status: PaymentStatus.PAID,
        paidAt: { gte: invoice.createdAt },
        provider: { not: AGENCY_LEDGER_SOURCE_SYSTEM },
      },
      select: { customFields: true },
    });
    if (recentAccountPayments.some((payment) => !clean(jsonObject(payment.customFields).invoiceId))) {
      throw new Error("RESPONSIBILITY_SPLIT_BLOCKED:This account has an unallocated family payment. Allocate or review it before separating responsibility.");
    }

    const separatedAt = new Date();
    const separation = {
      status: "separated",
      originalInvoiceTotalCents: invoice.totalCents,
      familyResponsibilityCents,
      agencyResponsibilityCents,
      agencyName,
      authorizationNumber,
      coverageStart,
      coverageEnd,
      separatedAt: separatedAt.toISOString(),
      separatedByUserId: user.id,
    };
    const updatedStatus = familyResponsibilityCents > 0 ? PaymentStatus.OPEN : PaymentStatus.VOID;
    const updated = await tx.invoice.updateMany({
      where: { id: invoice.id, status: PaymentStatus.OPEN, totalCents: expectedInvoiceTotalCents },
      data: {
        status: updatedStatus,
        totalCents: familyResponsibilityCents,
        customFields: {
          ...jsonObject(invoice.customFields),
          responsibilitySeparation: separation,
          status: familyResponsibilityCents > 0 ? "open" : "agency_responsibility_only",
        },
      },
    });
    if (updated.count !== 1) {
      throw new Error("RESPONSIBILITY_SPLIT_BLOCKED:Invoice changed before responsibility could be separated. Refresh and try again.");
    }
    await tx.invoiceItem.create({
      data: {
        invoiceId: invoice.id,
        description: `${agencyName} agency responsibility transferred`,
        amountCents: -agencyResponsibilityCents,
      },
    });

    const familyBalanceAfterCents = invoice.billingAccount.balanceCents - agencyResponsibilityCents;
    const familyAdjustment = await tx.ledgerEntry.create({
      data: {
        billingAccountId: invoice.billingAccount.id,
        invoiceId: invoice.id,
        type: "family_responsibility_adjustment",
        description: `Family responsibility separated for ${invoice.number}`,
        amountCents: -agencyResponsibilityCents,
        balanceAfterCents: familyBalanceAfterCents,
        effectiveAt: separatedAt,
        sourceSystem: "bee_suite_responsibility_split",
        externalId: `responsibility-split:${invoice.id}:family`,
        metadata: separation,
      },
    });
    const agencyEffectiveAt = new Date(separatedAt.getTime() + 1);
    const agencyReceivable = await tx.ledgerEntry.create({
      data: {
        billingAccountId: invoice.billingAccount.id,
        invoiceId: null,
        type: "agency_receivable",
        description: `${agencyName} responsibility for ${invoice.number}`,
        amountCents: agencyResponsibilityCents,
        balanceAfterCents: invoice.billingAccount.balanceCents,
        effectiveAt: agencyEffectiveAt,
        sourceSystem: "subsidy_agency",
        externalId: `responsibility-split:${invoice.id}:agency`,
        metadata: { ...separation, sourceInvoiceId: invoice.id, sourceInvoiceNumber: invoice.number },
      },
    });
    await tx.auditLog.create({
      data: {
        tenantId: user.tenantId,
        centerId,
        userId: user.id,
        action: "billing.invoice.responsibility_separated",
        resource: "Invoice",
        resourceId: invoice.id,
        metadata: {
          familyId: invoice.billingAccount.family.id,
          invoiceNumber: invoice.number,
          ...separation,
          familyAdjustmentLedgerEntryId: familyAdjustment.id,
          agencyReceivableLedgerEntryId: agencyReceivable.id,
          accountBalanceCents: invoice.billingAccount.balanceCents,
        },
      },
    });
    await tx.center.update({ where: { id: centerId }, data: { updatedAt: separatedAt } });

    return {
      alreadySeparated: false,
      invoiceId: invoice.id,
      invoiceNumber: invoice.number,
      familyResponsibilityCents,
      agencyResponsibilityCents,
      agencyName,
      invoiceStatus: updatedStatus,
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "";
    if (message.startsWith("RESPONSIBILITY_SPLIT_BLOCKED:")) {
      return { error: message.slice("RESPONSIBILITY_SPLIT_BLOCKED:".length) } as const;
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") {
      return { error: "Invoice activity changed during the update. Refresh and try again." } as const;
    }
    throw error;
  });

  if ("error" in result) return NextResponse.json({ ok: false, error: result.error }, { status: 409 });
  return NextResponse.json({ ok: true, separated: true, ...result });
}

function moneyLabel(cents: number) {
  return new Intl.NumberFormat("en", { style: "currency", currency: "USD" }).format(cents / 100);
}

async function POSTHandler(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ ok: false, error: "Authentication required." }, { status: 401 });
  if (!canManageBilling(user)) {
    return NextResponse.json({ ok: false, error: "Billing access is not allowed for this role." }, { status: 403 });
  }

  const body = jsonObject(await request.json().catch(() => ({})));
  const mode = clean(body.mode) || "single";
  if (!canAccessAllCenters(user) && !user.centerIds.length) {
    return NextResponse.json({ ok: false, error: "No school access is assigned to this account." }, { status: 403 });
  }

  if (mode === "single") return createSingleInvoice(user, body);
  if (mode === "payAhead") return createPayAheadInvoice(user, body);
  if (mode === "applyExistingCredit") return applyExistingInvoiceCredit(user, body);
  if (mode === "batch") return createBatchInvoices(user, body);
  if (mode === "adjustment") return createLedgerAdjustment(user, body);
  if (mode === "agencyPayment") return createAgencyPayment(user, body);
  if (mode === "offlinePaymentReceipt") return recoverOfflinePaymentReceipt(user, body);
  if (mode === "manualCheckPayment") return createManualCheckPayment(user, body);
  if (mode === "manualCashPayment") return createManualCashPayment(user, body);
  if (mode === "payrollDeductionPayment") return createPayrollDeductionPayment(user, body);
  if (mode === "refundPayment") return refundStripePayment(user, body);
  if (mode === "separateResponsibility") return separateInvoiceResponsibility(user, body);

  return NextResponse.json({ ok: false, error: "Unsupported billing action." }, { status: 400 });
}

async function PATCHHandler(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ ok: false, error: "Authentication required." }, { status: 401 });
  if (!canManageBilling(user)) {
    return NextResponse.json({ ok: false, error: "Billing access is not allowed for this role." }, { status: 403 });
  }
  if (!canAccessAllCenters(user) && !user.centerIds.length) {
    return NextResponse.json({ ok: false, error: "No school access is assigned to this account." }, { status: 403 });
  }

  const body = jsonObject(await request.json().catch(() => ({})));
  if (clean(body.mode) === "void") return voidInvoice(user, body);
  return updateInvoice(user, body);
}

export const POST = withApiLogging("POST", POSTHandler);
export const PATCH = withApiLogging("PATCH", PATCHHandler);

