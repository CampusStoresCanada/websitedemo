// QuickBooks worker for approved expense claims: one Bill (a payable) each.
//
// Same shape as the misc receipt worker in ./conference-export: claim rows
// under a lease, stop starting rows when the run budget is spent, adopt a Bill
// QuickBooks already holds instead of posting a second, and fail through the
// shared ladder in ./queue. A row only ever reaches this queue through
// approve_expense_claim(), in the same transaction as the claim's last
// approval.
//
// The Bill pays whoever the claimant declared (the organization, themselves,
// or someone else), every dollar claimed (Ewa, 2026-11-06). Each expense posts
// before tax under the code for the tax its receipt shows, and the Bill states
// the exact tax paid under each code, since a flight or a hotel rarely carries
// a flat rate on its whole amount (Ewa, 2026-12-01). An expense with no tax on
// it (mileage, a flight bought abroad) posts under the Exempt code, so
// QuickBooks can't add tax nobody paid.
// The receipts are attached to the Bill, which is how Ewa gets them (Ewa,
// 2026-12-01). The Bill's id is recorded before the first upload, so a failed
// upload retries the receipts and never posts a second Bill.
// Paying the Bill (cheque or otherwise) happens in QuickBooks.

import { createAdminClient } from "@/lib/supabase/admin";
import { raiseAlertIfNotOpen } from "@/lib/ops/alerts";
import { isFeatureEnabled } from "@/lib/data";
import { loadExpenseProgram, loadClaimRow, loadLinesAndReceipts, payeeFromRow, type ClaimRow } from "@/lib/expenses/claims";
import { TAX_KIND_INFO, claimTotals, lineIsFilled, lineTaxKind, type TaxKind } from "@/lib/expenses/rules";
import {
  attachFileToQBBill,
  createQBBill,
  createQBVendor,
  findQBDocumentByDocNumber,
  findQBVendor,
  fetchQBBillAttachmentNotes,
  fetchQBBookCloseDate,
  fetchQBTaxCodes,
  fetchQBTaxRate,
  qboDocNumber,
  type QBBillLine,
  type QBTxnTaxDetail,
  type QBVendor,
  type QBVendorInput,
} from "./client";
import { receiptFileForQuickBooks } from "./receipt-file";
import { resolveMembershipTaxCode } from "./export";
import { openBooksDay, stripeAccountDay } from "./fiscal";
import { adoptExistingReceipt, failQueueRow, releaseUnprocessedRows, startRunBudget } from "./queue";
import type { QBConferenceExportJobResult } from "./conference-export";

const LEASE_DURATION_MS = 5 * 60 * 1000;
const STALE_LEASE_THRESHOLD_MS = 10 * 60 * 1000;
const TABLE = "qbo_expense_bill_queue" as const;

type Db = ReturnType<typeof createAdminClient>;

type QueueRow = {
  id: string;
  expense_claim_id: string;
  qbo_bill_id: string | null;
  retry_count: number;
  max_retries: number;
};

/**
 * The vendor name for someone QuickBooks doesn't have as a vendor yet.
 * QuickBooks keeps ONE name list across customers and vendors, and every
 * member school is already a customer, so Ewa ends the vendor's name with a
 * period ("Lakeland College."). Named her way, a school she has already paid
 * is the same vendor here.
 */
export function expenseVendorName(name: string): string {
  const trimmed = name.trim().slice(0, 99);
  return trimmed.endsWith(".") ? trimmed : `${trimmed}.`;
}

/** The vendor already in QuickBooks, with the period or without ("Sean Bell"). */
async function findExpenseVendor(name: string): Promise<QBVendor | null> {
  return (await findQBVendor(expenseVendorName(name))) ?? (await findQBVendor(name.trim()));
}

/**
 * The Bill's lines: one per expense, before tax, under the code for the tax it
 * paid (or the exempt code when it paid none). The tax itself goes on the Bill
 * as a whole (expenseBillTax).
 */
export function expenseBillLines(params: {
  categories: Array<{ key: string; label: string; measure: string; rateCentsPerKm: number | null }>;
  lines: Array<{ categoryKey: string; amountCents: number; taxKind: TaxKind | null; distanceKm: number | null; description: string | null }>;
  accountId: string;
  taxCodes: Map<TaxKind | null, string>;
}): QBBillLine[] {
  const out: QBBillLine[] = [];
  for (const category of params.categories) {
    const line = params.lines.find((l) => l.categoryKey === category.key);
    if (!line) continue;
    const taxCode = params.taxCodes.get(line.taxKind);
    if (!taxCode) throw new Error(`No QuickBooks tax code for ${category.label}.`);
    const detail = { AccountRef: { value: params.accountId }, TaxCodeRef: { value: taxCode } };
    const what =
      category.measure === "distance"
        ? `${category.label}: ${line.distanceKm} km at $${((category.rateCentsPerKm ?? 0) / 100).toFixed(2)}/km`
        : category.label;
    const note = line.description ? ` (${line.description})` : "";
    if (line.amountCents > 0) {
      out.push({ DetailType: "AccountBasedExpenseLineDetail", Amount: line.amountCents / 100, Description: `${what}${note}`, AccountBasedExpenseLineDetail: detail });
    }
  }
  return out;
}

/**
 * The Bill's tax, stated as the claimant entered it from the receipts rather
 * than worked out by QuickBooks at the code's rate: one entry per tax, on what
 * the expenses that paid it came to before tax.
 */
export function expenseBillTax(
  lines: Array<{ amountCents: number; taxCents: number; taxKind: TaxKind | null }>,
  rates: Map<TaxKind, { id: string; percent: number }>
): QBTxnTaxDetail | null {
  const byRate = new Map<string, { percent: number; taxCents: number; taxableCents: number }>();
  for (const line of lines) {
    if (line.taxCents === 0) continue;
    const rate = line.taxKind ? rates.get(line.taxKind) : undefined;
    if (!rate) throw new Error("An expense with tax on it has no QuickBooks rate.");
    const sum = byRate.get(rate.id) ?? { percent: rate.percent, taxCents: 0, taxableCents: 0 };
    sum.taxCents += line.taxCents;
    sum.taxableCents += line.amountCents;
    byRate.set(rate.id, sum);
  }
  if (byRate.size === 0) return null;
  return {
    TotalTax: [...byRate.values()].reduce((s, r) => s + r.taxCents, 0) / 100,
    TaxLine: [...byRate].map(([id, r]) => ({
      DetailType: "TaxLineDetail" as const,
      Amount: r.taxCents / 100,
      TaxLineDetail: {
        TaxRateRef: { value: id },
        PercentBased: true,
        TaxPercent: r.percent,
        NetAmountTaxable: r.taxableCents / 100,
      },
    })),
  };
}

/** The tax code for each tax on this claim (null is none paid), and the rate each one states its tax under. */
async function resolveTaxes(
  db: Db,
  lines: Array<{ taxKind: TaxKind | null }>
): Promise<{ codes: Map<TaxKind | null, string>; rates: Map<TaxKind, { id: string; percent: number }> }> {
  const codes = new Map<TaxKind | null, string>();
  const rates = new Map<TaxKind, { id: string; percent: number }>();
  for (const kind of new Set(lines.map((l) => l.taxKind))) {
    if (kind === null) {
      const exempt = (await fetchQBTaxCodes()).find((c) => c.Name.trim().toLowerCase() === "exempt")?.Id;
      if (!exempt) throw new Error("QuickBooks has no active tax code named Exempt for the expenses with no tax.");
      codes.set(null, exempt);
      continue;
    }
    const { label, province } = TAX_KIND_INFO[kind];
    const code = await resolveMembershipTaxCode(db, { name: label, province, country: "Canada" });
    const rate = await fetchQBTaxRate(code, "Purchase");
    if (!rate) {
      throw new Error(`The QuickBooks tax code for ${label} has no single purchase rate. Set it in /admin/settings/quickbooks.`);
    }
    codes.set(kind, code);
    rates.set(kind, rate);
  }
  return { codes, rates };
}

/** The vendor this claim pays, found or created, and remembered. */
async function resolveVendor(db: Db, claim: ClaimRow): Promise<string> {
  if (claim.qbo_vendor_id) return claim.qbo_vendor_id;
  const payee = payeeFromRow(claim);
  if (!payee.type || !payee.name) throw new Error("The claim has no payee to pay.");

  const { data: org } = await db
    .from("organizations")
    .select("name, quickbooks_vendor_id")
    .eq("id", claim.organization_id)
    .maybeSingle();

  if (payee.type === "organization" && org?.quickbooks_vendor_id) return org.quickbooks_vendor_id;

  const vendorName = payee.type === "organization" ? org?.name ?? payee.name : payee.name;
  const input: QBVendorInput = {
    DisplayName: expenseVendorName(vendorName),
    PrintOnCheckName: payee.name.slice(0, 100),
    ...(payee.type === "organization" && org?.name ? { CompanyName: org.name } : {}),
    ...(payee.email ? { PrimaryEmailAddr: { Address: payee.email } } : {}),
    ...(payee.phone ? { PrimaryPhone: { FreeFormNumber: payee.phone } } : {}),
    BillAddr: {
      Line1: payee.addressLine1 ?? undefined,
      Line2: payee.addressLine2 ?? undefined,
      City: payee.city ?? undefined,
      CountrySubDivisionCode: payee.province ?? undefined,
      PostalCode: payee.postalCode ?? undefined,
      Country: payee.country ?? undefined,
    },
  };
  const vendor = (await findExpenseVendor(vendorName)) ?? (await createQBVendor(input));

  if (payee.type === "organization") {
    await db.from("organizations").update({ quickbooks_vendor_id: vendor.Id }).eq("id", claim.organization_id);
  }
  await db.from("expense_claims").update({ qbo_vendor_id: vendor.Id }).eq("id", claim.id);
  return vendor.Id;
}

/** Who the claimant said to pay and where, for the Bill's memo: an existing vendor may hold another address. */
export function payToNote(payee: ReturnType<typeof payeeFromRow>): string {
  const address = [payee.addressLine1, payee.addressLine2, payee.city, payee.province, payee.postalCode, payee.country];
  return ["Pay to: " + (payee.name ?? ""), ...address].filter(Boolean).join(", ");
}

/** The Bill exists. Recorded on its own, before anything that can fail. */
async function recordBill(db: Db, row: QueueRow, billId: string): Promise<void> {
  const { error } = await db.from(TABLE).update({ qbo_bill_id: billId }).eq("id", row.id);
  if (error) throw new Error(`Bill ${billId} posted but could not be recorded: ${error.message}`);
  await db
    .from("expense_claims")
    .update({ status: "posted", qbo_bill_id: billId, updated_at: new Date().toISOString() })
    .eq("id", row.expense_claim_id);
}

const receiptNote = (receiptId: string) => `CSC receipt ${receiptId}`;

/** Attach every receipt the Bill doesn't already hold. */
async function attachReceipts(db: Db, claimId: string, billId: string): Promise<void> {
  const claim = await loadClaimRow(db, claimId);
  const program = claim ? await loadExpenseProgram(db, claim.program_id) : null;
  if (!claim || !program) throw new Error(`Expense claim ${claimId} or its program not found.`);
  const { lines, lineIds } = await loadLinesAndReceipts(db, claimId);
  // Only the expenses claimed: a receipt left on a slot the claimant switched
  // away from isn't behind anything on the Bill.
  const labelByLine = new Map(
    lines.filter(lineIsFilled).map((l) => [
      lineIds[l.categoryKey],
      program.categories.find((c) => c.key === l.categoryKey)?.label ?? l.categoryKey,
    ])
  );
  if (labelByLine.size === 0) return;
  const { data: receipts, error } = await db
    .from("expense_claim_receipts")
    .select("id, line_id, storage_path, file_name, content_type")
    .in("line_id", [...labelByLine.keys()])
    .order("created_at");
  if (error) throw new Error(`Could not read the claim's receipts: ${error.message}`);
  if (!receipts?.length) return;

  const held = new Set(await fetchQBBillAttachmentNotes(billId));
  for (const receipt of receipts) {
    const note = receiptNote(receipt.id);
    if (held.has(note)) continue;
    const { data: blob, error: downloadError } = await db.storage.from("expense-receipts").download(receipt.storage_path);
    if (downloadError || !blob) throw new Error(`Could not read the receipt ${receipt.file_name}: ${downloadError?.message ?? "empty"}`);
    const file = await receiptFileForQuickBooks({
      label: labelByLine.get(receipt.line_id) ?? "Receipt",
      fileName: receipt.file_name,
      contentType: receipt.content_type,
      data: new Uint8Array(await blob.arrayBuffer()),
    });
    await attachFileToQBBill(billId, { ...file, note });
  }
}

/** Exported for tests. */
export async function postClaim(db: Db, row: QueueRow): Promise<void> {
  let billId = row.qbo_bill_id;
  if (!billId) {
    const existing = (await findQBDocumentByDocNumber("Bill", qboDocNumber(row.expense_claim_id)))?.Id;
    billId = existing ?? (await createBill(db, row));
    await recordBill(db, row, billId);
    row.qbo_bill_id = billId;
  }
  await attachReceipts(db, row.expense_claim_id, billId);
  await adoptExistingReceipt(db, TABLE, row.id, billId);
}

async function createBill(db: Db, row: QueueRow): Promise<string> {
  const docNumber = qboDocNumber(row.expense_claim_id);
  const claim = await loadClaimRow(db, row.expense_claim_id);
  if (!claim) throw new Error(`Expense claim ${row.expense_claim_id} not found.`);
  if (claim.status !== "approved") throw new Error(`Expense claim is ${claim.status}, not approved.`);
  const program = await loadExpenseProgram(db, claim.program_id);
  if (!program) throw new Error("The claim's program is missing.");
  if (!program.qboExpenseAccountId) {
    throw new Error(`No QuickBooks expense account set for ${program.name}. Set it on /admin/expenses.`);
  }

  const { lines } = await loadLinesAndReceipts(db, claim.id);
  const filled = lines.filter(lineIsFilled).map((l) => {
    const category = program.categories.find((c) => c.key === l.categoryKey);
    const taxKind = lineTaxKind(category, l);
    if (l.taxCents > 0 && !taxKind) throw new Error(`${category?.label ?? l.categoryKey} has tax on it but not which tax.`);
    return { ...l, taxKind };
  });
  const taxes = await resolveTaxes(db, filled);
  const billLines = expenseBillLines({
    categories: program.categories,
    lines: filled,
    accountId: program.qboExpenseAccountId,
    taxCodes: taxes.codes,
  });
  if (billLines.length === 0) throw new Error("The claim has nothing to pay.");

  const txnTaxDetail = expenseBillTax(filled, taxes.rates);

  const vendorId = await resolveVendor(db, claim);
  const bill = await createQBBill({
    VendorRef: { value: vendorId },
    Line: billLines,
    TxnDate: openBooksDay(stripeAccountDay(new Date()), await fetchQBBookCloseDate()),
    DocNumber: docNumber,
    PrivateNote: `CSC expense claim ${claim.id} (${program.name}). ${payToNote(payeeFromRow(claim))}`,
    CurrencyRef: { value: "CAD" },
    GlobalTaxCalculation: "TaxExcluded",
    ...(txnTaxDetail ? { TxnTaxDetail: txnTaxDetail } : {}),
  });

  // The Bill is what gets paid. QuickBooks working out its own tax instead of
  // taking ours would pay the claimant the wrong amount, so say so.
  const claimedCents = claimTotals(filled).totalCents;
  if (bill.TotalAmt != null && Math.round(bill.TotalAmt * 100) !== claimedCents) {
    await raiseAlertIfNotOpen({
      ruleKey: `qbo_expense_bill_total:${claim.id}`,
      severity: "critical",
      message:
        `QuickBooks Bill ${bill.Id} came to $${bill.TotalAmt.toFixed(2)}, but the approved expense claim is ` +
        `$${(claimedCents / 100).toFixed(2)}. Correct the Bill before paying it.`,
      details: { expenseClaimId: claim.id, qboBillId: bill.Id, billTotal: bill.TotalAmt, claimedCents },
    });
  }
  return bill.Id;
}

export async function quickbooksExpenseBillExportRun(): Promise<QBConferenceExportJobResult> {
  const result: QBConferenceExportJobResult = { processed: 0, succeeded: 0, failed: 0, errors: [] };
  if (!(await isFeatureEnabled("quickbooks"))) return result;

  const db = createAdminClient();
  const now = new Date();

  await db
    .from(TABLE)
    .update({ status: "retrying", lease_expires_at: null, next_retry_at: now.toISOString() })
    .eq("status", "processing")
    .lt("lease_expires_at", new Date(now.getTime() - STALE_LEASE_THRESHOLD_MS).toISOString());

  const { data: candidates, error: findError } = await db
    .from(TABLE)
    .select("id")
    .or(`status.eq.pending,and(status.eq.retrying,next_retry_at.lte.${now.toISOString()})`)
    .limit(10);
  if (findError) {
    console.error("[qbo] Failed to find claimable expense bill rows:", findError);
    return result;
  }
  if (!candidates?.length) return result;

  const { data: rows, error: claimError } = await db
    .from(TABLE)
    .update({ status: "processing", lease_expires_at: new Date(now.getTime() + LEASE_DURATION_MS).toISOString() })
    .in("id", candidates.map((c) => c.id))
    .select("id, expense_claim_id, qbo_bill_id, retry_count, max_retries");
  if (claimError) {
    console.error("[qbo] Failed to claim expense bill rows:", claimError);
    return result;
  }

  const isOutOfBudget = startRunBudget();
  for (const [index, row] of (rows ?? []).entries()) {
    if (isOutOfBudget()) {
      await releaseUnprocessedRows(db, TABLE, (rows ?? []).slice(index).map((r) => r.id));
      break;
    }
    result.processed++;
    try {
      await postClaim(db, row);
      result.succeeded++;
    } catch (err) {
      result.failed++;
      const message = err instanceof Error ? err.message : String(err);
      result.errors.push(`expense claim ${row.expense_claim_id}: ${message}`);
      const { exhausted, message: recorded } = await failQueueRow(db, TABLE, row, err);
      if (exhausted) {
        await raiseAlertIfNotOpen({
          ruleKey: `qbo_expense_bill_failed:${row.expense_claim_id}`,
          severity: "critical",
          message: row.qbo_bill_id
            ? `QuickBooks Bill ${row.qbo_bill_id} is posted, but the receipts for expense claim ${row.expense_claim_id} could not be attached to it: ${recorded}`
            : `QuickBooks Bill export failed for expense claim ${row.expense_claim_id}: ${recorded}`,
          details: { expenseClaimId: row.expense_claim_id, qboBillId: row.qbo_bill_id, error: recorded },
        });
      }
    }
  }
  return result;
}
