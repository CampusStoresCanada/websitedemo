// QuickBooks API client — Chunk 21
// Handles OAuth2 token lifecycle and typed API calls.

import { createAdminClient } from "@/lib/supabase/admin";
import { raiseAlertIfNotOpen } from "@/lib/ops/alerts";
import type {
  QBCustomer,
  QBCustomerInput,
  QBInvoice,
  QBInvoiceInput,
  QBPayment,
  QBPaymentInput,
  QBSalesReceipt,
  QBSalesReceiptInput,
  QBRefundReceipt,
  QBRefundReceiptInput,
  QBTokenResponse,
  QBReport,
  QBAccount,
  QBBudget,
  QBTransaction,
} from "./types";

const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const API_BASE_SANDBOX = "https://sandbox-quickbooks.api.intuit.com";
const API_BASE_PRODUCTION = "https://quickbooks.api.intuit.com";
const APP_SETTINGS_KEY = "qbo_refresh_token";

// QBO's DocNumber field caps at 21 characters — a full UUID (36 chars) is
// rejected outright. Truncated to a prefix here; callers that need exact
// lookup should also carry the full id in PrivateNote.
export function qboDocNumber(id: string): string {
  return id.slice(0, 21);
}

// Module-level access token cache — valid for the lifetime of this process.
// In serverless, this resets per cold start, which is fine.
let cachedAccessToken: string | null = null;
let cacheExpiresAt: number = 0;

function getConfig() {
  const clientId = process.env.QUICKBOOKS_CLIENT_ID;
  const clientSecret = process.env.QUICKBOOKS_CLIENT_SECRET;
  const environment = process.env.QUICKBOOKS_ENVIRONMENT ?? "sandbox";

  if (!clientId || !clientSecret) {
    throw new Error("Missing QUICKBOOKS_CLIENT_ID or QUICKBOOKS_CLIENT_SECRET");
  }

  return {
    clientId,
    clientSecret,
    apiBase: environment === "production" ? API_BASE_PRODUCTION : API_BASE_SANDBOX,
  };
}

async function getConfig2() {
  const base = getConfig();
  const realmId = await getRealmId();
  return { ...base, realmId };
}

// ─────────────────────────────────────────────────────────────────
// Token management
// ─────────────────────────────────────────────────────────────────

async function getStoredRefreshToken(): Promise<string> {
  // app_settings takes precedence over env (handles rotation after OAuth)
  const db = createAdminClient();
  const { data } = await db
    .from("app_settings")
    .select("value")
    .eq("key", APP_SETTINGS_KEY)
    .single();

  if (data?.value) return data.value;

  // Fall back to env seed value
  const envToken = process.env.QUICKBOOKS_REFRESH_TOKEN;
  if (!envToken) throw new Error("QuickBooks not connected — visit /admin/board/financials to authorise");
  return envToken;
}

async function getRealmId(): Promise<string> {
  // Env var takes priority
  if (process.env.QUICKBOOKS_REALM_ID) return process.env.QUICKBOOKS_REALM_ID;

  // Fall back to value stored during OAuth callback
  const db = createAdminClient();
  const { data } = await db
    .from("app_settings")
    .select("value")
    .eq("key", "qbo_realm_id")
    .single();

  if (data?.value) return data.value;
  throw new Error("QUICKBOOKS_REALM_ID not set and not found in app_settings");
}

async function persistRefreshToken(token: string): Promise<void> {
  const db = createAdminClient();
  await db
    .from("app_settings")
    .upsert({ key: APP_SETTINGS_KEY, value: token }, { onConflict: "key" });
}

async function fetchFreshAccessToken(): Promise<string> {
  const { clientId, clientSecret } = await getConfig();
  const refreshToken = await getStoredRefreshToken();

  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }).toString(),
  });

  if (!res.ok) {
    const body = await res.text();
    const message = `QB token refresh failed (${res.status}): ${body}`;
    await raiseAlertIfNotOpen({
      ruleKey: "qbo_oauth_refresh_failure",
      severity: "critical",
      message: "QuickBooks OAuth refresh token has expired or been revoked. QB exports and reconciliation are blocked until credentials are renewed.",
      details: { httpStatus: res.status, responseBody: body.slice(0, 500) },
    });
    throw new Error(message);
  }

  const tokens: QBTokenResponse = await res.json();

  // Persist rotated refresh token if QB issued a new one
  if (tokens.refresh_token && tokens.refresh_token !== refreshToken) {
    await persistRefreshToken(tokens.refresh_token);
  }

  // Seed env-value into app_settings on first successful use
  if (!refreshToken || refreshToken === process.env.QUICKBOOKS_REFRESH_TOKEN) {
    await persistRefreshToken(tokens.refresh_token ?? refreshToken);
  }

  // Cache access token (subtract 60s buffer from stated expiry)
  cachedAccessToken = tokens.access_token;
  cacheExpiresAt = Date.now() + (tokens.expires_in - 60) * 1000;

  return tokens.access_token;
}

async function getAccessToken(): Promise<string> {
  if (cachedAccessToken && Date.now() < cacheExpiresAt) {
    return cachedAccessToken;
  }
  return fetchFreshAccessToken();
}

// ─────────────────────────────────────────────────────────────────
// API request helper
// ─────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────
// Transport
//
// A bare fetch is not a safe transport for money. On 2026-09-01 a single
// Intuit 504 on a *customer lookup* permanently killed a $5,198 sales
// receipt: nothing here retried, so the owning queue spent its whole
// three-attempt budget inside 45 minutes and marked the row terminally
// failed. Intuit incidents routinely outlast 45 minutes, which made
// "transient" and "fatal" the same thing.
//
// Two rules:
//
//  1. Retry only what a retry can fix — timeouts, rate limits, gateway and
//     server errors, and network faults. A 400/401/403/404 is our bug or our
//     config; it will fail identically forever, and spending attempts on it
//     only delays the human who has to fix it. QBApiError carries that
//     verdict outward so the queue layer can pick a backoff to match
//     (see lib/quickbooks/queue.ts).
//
//  2. Stay inside the caller's lease. A single queue row can make several of
//     these calls, three workers run concurrently, and each holds a 5-minute
//     lease — so attempts and backoff are deliberately tight. Surviving a
//     long outage is the queue ladder's job, not this function's.
// ─────────────────────────────────────────────────────────────────

/** Per-attempt ceiling. There was no timeout at all before, so a hung socket
 *  could eat the worker's entire lease while holding rows in `processing`. */
const REQUEST_TIMEOUT_MS = 10_000;
const REQUEST_ATTEMPTS = 3;
/** 400ms then 1200ms — worst case ~31.6s per call, three calls deep still
 *  well inside a 5-minute lease. No jitter: at three concurrent workers
 *  there is no herd to disperse, and determinism makes this testable. */
const RETRY_BACKOFF_MS = [400, 1200];

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/** A QBO API failure that knows whether trying again could ever help. */
export class QBApiError extends Error {
  /** HTTP status, or null when the request never got a response. */
  readonly status: number | null;
  readonly retryable: boolean;
  /** How many attempts this call actually made before giving up. */
  readonly attempts: number;

  constructor(params: {
    message: string;
    status: number | null;
    retryable: boolean;
    attempts: number;
  }) {
    super(params.message);
    this.name = "QBApiError";
    this.status = params.status;
    this.retryable = params.retryable;
    this.attempts = params.attempts;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function qbRequest<T>(
  method: "GET" | "POST",
  path: string,
  body?: unknown
): Promise<T> {
  const { apiBase, realmId } = await getConfig2();
  const separator = path.includes("?") ? "&" : "?";
  const url = `${apiBase}/v3/company/${realmId}${path}${separator}minorversion=65`;

  let lastError: QBApiError | null = null;

  for (let attempt = 1; attempt <= REQUEST_ATTEMPTS; attempt++) {
    // Re-read per attempt rather than hoisting: getAccessToken refreshes an
    // expired token, so a token that lapses mid-sequence self-heals.
    const accessToken = await getAccessToken();

    try {
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (res.ok) return (await res.json()) as T;

      const text = await res.text();
      lastError = new QBApiError({
        message: `QB API ${method} ${path} failed (${res.status}): ${text}`,
        status: res.status,
        retryable: RETRYABLE_STATUSES.has(res.status),
        attempts: attempt,
      });
    } catch (err) {
      // A timeout aborts as AbortError; DNS/TCP/TLS faults land here too.
      // Both are worth another go — neither says anything about the request.
      lastError = new QBApiError({
        message: `QB API ${method} ${path} failed (no response): ${
          err instanceof Error ? err.message : String(err)
        }`,
        status: null,
        retryable: true,
        attempts: attempt,
      });
    }

    if (!lastError.retryable || attempt === REQUEST_ATTEMPTS) break;
    await sleep(RETRY_BACKOFF_MS[attempt - 1] ?? RETRY_BACKOFF_MS.at(-1)!);
  }

  throw lastError!;
}

// ─────────────────────────────────────────────────────────────────
// Customer operations
// ─────────────────────────────────────────────────────────────────

/**
 * Look up a QBO customer by name, checking DisplayName first and falling back
 * to CompanyName.
 *
 * The CompanyName leg is not a nicety — most of CSC's QBO customers are filed
 * under the *contact person* as DisplayName, with the institution in
 * CompanyName (e.g. DisplayName "Jill Lewis" / CompanyName "University of
 * Guelph"). A DisplayName-only lookup can never match those, so resolveQBCustomer
 * fell through to createQBCustomer and would have minted a duplicate customer
 * for an org QBO already knew about. That's how 21 active orgs ended up with no
 * quickbooks_customer_id despite years of invoicing — see the 2026-08-21
 * reconciliation.
 */
export async function findQBCustomer(name: string): Promise<QBCustomer | null> {
  const escaped = name.replace(/'/g, "\\'");
  for (const field of ["DisplayName", "CompanyName"] as const) {
    const query = `SELECT * FROM Customer WHERE ${field} = '${escaped}'`;
    const res = await qbRequest<{ QueryResponse: { Customer?: QBCustomer[] } }>(
      "GET",
      `/query?query=${encodeURIComponent(query)}`
    );
    const hit = res.QueryResponse.Customer?.[0];
    if (hit) return hit;
  }
  return null;
}

export async function createQBCustomer(input: QBCustomerInput): Promise<QBCustomer> {
  const res = await qbRequest<{ Customer: QBCustomer }>("POST", "/customer", input);
  return res.Customer;
}

/**
 * List every customer in the QBO company, active and inactive. QBO's query
 * API caps a single response at 1000 rows and doesn't return a total count
 * up front, so this pages with STARTPOSITION/MAXRESULTS until a short page
 * confirms the end — for a one-time reconciliation pass against Supabase
 * orgs, not a hot path.
 */
export async function listQBCustomers(): Promise<QBCustomer[]> {
  const pageSize = 1000;
  const all: QBCustomer[] = [];
  for (let startPosition = 1; ; startPosition += pageSize) {
    const query = `SELECT * FROM Customer ORDERBY Id STARTPOSITION ${startPosition} MAXRESULTS ${pageSize}`;
    const res = await qbRequest<{ QueryResponse: { Customer?: QBCustomer[] } }>(
      "GET",
      `/query?query=${encodeURIComponent(query)}`
    );
    const page = res.QueryResponse.Customer ?? [];
    all.push(...page);
    if (page.length < pageSize) break;
  }
  return all;
}

/**
 * Look up a QBO customer by its own ID. Returns null if inaccessible — or if
 * the record is inactive.
 *
 * The Active check matters after a merge. QBO does not delete the losing
 * record: it deactivates it and renames it "<name> (deleted)". A direct
 * /customer/<id> GET still returns it perfectly happily, so a stored
 * quickbooks_customer_id pointing at a merged-away record would keep
 * resolving, and resolveQBCustomer would go on posting invoices to a dead
 * customer instead of the survivor. Returning null instead lets the caller
 * fall through to the name lookup, which finds the surviving record.
 */
export async function getQBCustomerById(id: string): Promise<QBCustomer | null> {
  try {
    const res = await qbRequest<{ Customer: QBCustomer }>("GET", `/customer/${id}`);
    return res.Customer?.Active === false ? null : res.Customer;
  } catch {
    return null;
  }
}

/**
 * Sparse-update a QBO customer. QBO requires the current SyncToken on every
 * write (optimistic concurrency) — always fetch/pass the one from the
 * customer object you just read, never a cached one.
 */
export async function updateQBCustomer(
  id: string,
  syncToken: string,
  fields: Partial<QBCustomerInput>
): Promise<QBCustomer> {
  const res = await qbRequest<{ Customer: QBCustomer }>("POST", "/customer", {
    Id: id,
    SyncToken: syncToken,
    sparse: true,
    ...fields,
  });
  return res.Customer;
}

/**
 * Resolve the QBO customer for an org and keep its contact info current.
 *
 * Prefers the stored `knownId` (organizations.quickbooks_customer_id) over
 * a DisplayName search — matching by name alone means an org rename
 * silently spawns a second, unlinked QBO customer instead of finding the
 * existing one. Falls back to name search only when no ID is on file yet
 * (first export, or the ID was never persisted).
 *
 * Unlike the old findOrCreateQBCustomer, this doesn't just return whatever
 * it finds — if the resolved customer's PrimaryEmailAddr differs from
 * `input.PrimaryEmailAddr`, it pushes an update. QBO customer contact info
 * was previously write-once at creation time (frequently with organizations
 * .email, which is often null) and never touched again, unlike the Stripe
 * customer this mirrors (see ensureStripeCustomer in lib/stripe/billing.ts).
 */
export async function resolveQBCustomer(
  input: QBCustomerInput,
  knownId?: string | null
): Promise<QBCustomer> {
  const existing = (knownId ? await getQBCustomerById(knownId) : null) ??
    (await findQBCustomer(input.DisplayName));

  if (!existing) {
    return createQBCustomer(input);
  }

  const currentEmail = existing.PrimaryEmailAddr?.Address ?? null;
  const desiredEmail = input.PrimaryEmailAddr?.Address ?? null;
  if (desiredEmail && desiredEmail !== currentEmail) {
    return updateQBCustomer(existing.Id, existing.SyncToken, {
      PrimaryEmailAddr: input.PrimaryEmailAddr,
    });
  }

  return existing;
}

// ─────────────────────────────────────────────────────────────────
// Invoice operations
// ─────────────────────────────────────────────────────────────────

export async function createQBInvoice(input: QBInvoiceInput): Promise<QBInvoice> {
  const res = await qbRequest<{ Invoice: QBInvoice }>("POST", "/invoice", input);
  return res.Invoice;
}

/** Read a posted invoice back, for what is still open on it. */
export async function getQBInvoice(id: string): Promise<QBInvoice> {
  const res = await qbRequest<{ Invoice: QBInvoice }>("GET", `/invoice/${id}`);
  return res.Invoice;
}

/**
 * Every invoice QuickBooks still shows a balance on. This is who owes what as
 * the bookkeeper sees it, which is the standard the site and Stripe are
 * brought into line with.
 */
export async function listQBOpenInvoices(): Promise<QBInvoice[]> {
  const PAGE = 500;
  const all: QBInvoice[] = [];
  for (let start = 1; ; start += PAGE) {
    const query = `SELECT * FROM Invoice WHERE Balance > '0' STARTPOSITION ${start} MAXRESULTS ${PAGE}`;
    const res = await qbRequest<{ QueryResponse: { Invoice?: QBInvoice[] } }>(
      "GET",
      `/query?query=${encodeURIComponent(query)}`
    );
    const page = res.QueryResponse.Invoice ?? [];
    all.push(...page);
    if (page.length < PAGE) return all;
  }
}

// ─────────────────────────────────────────────────────────────────
// Payment operations
// ─────────────────────────────────────────────────────────────────

export async function createQBPayment(input: QBPaymentInput): Promise<QBPayment> {
  const res = await qbRequest<{ Payment: QBPayment }>("POST", "/payment", input);
  return res.Payment;
}

// ─────────────────────────────────────────────────────────────────
// Sales Receipt / Refund Receipt — already-paid conference commerce
// (no AR, no Invoice — Stripe already collected the money)
// ─────────────────────────────────────────────────────────────────

/**
 * Find an already-posted document by the DocNumber we derived from our own row
 * id — the pre-flight that makes a retry safe to press.
 *
 * Every write path stamps `DocNumber: qboDocNumber(<our row id>)`, so the
 * document QBO holds is addressable from our side without storing anything.
 * That closes the one window a queue row cannot see: QBO created the document
 * and the write-back of its id never landed. Retrying then posts a second one.
 * There is a live example on record of a retry that would have double-posted
 * $4,520 for exactly this reason.
 *
 * ⚠️ Only sound where the DocNumber identifies ONE document. It does for
 * invoices, sales receipts and expense-claim bills (one per invoice / order /
 * payment / claim). It does NOT
 * for refunds: both refund paths derive DocNumber from the *parent* invoice or
 * order, so two partial refunds of the same parent share one DocNumber, and
 * adopting the first would silently skip the second. Refund workers therefore
 * guard on their own stored receipt id only — see the callers.
 */
export async function findQBDocumentByDocNumber(
  entity: "Invoice" | "SalesReceipt" | "Bill",
  docNumber: string
): Promise<{ Id: string } | null> {
  const escaped = docNumber.replace(/'/g, "\\'");
  const query = `SELECT Id, DocNumber FROM ${entity} WHERE DocNumber = '${escaped}'`;
  const res = await qbRequest<{ QueryResponse: Record<string, Array<{ Id: string }> | undefined> }>(
    "GET",
    `/query?query=${encodeURIComponent(query)}`
  );
  return res.QueryResponse?.[entity]?.[0] ?? null;
}

export async function createQBSalesReceipt(input: QBSalesReceiptInput): Promise<QBSalesReceipt> {
  const res = await qbRequest<{ SalesReceipt: QBSalesReceipt }>("POST", "/salesreceipt", input);
  return res.SalesReceipt;
}

/** Read a posted Sales Receipt back. Returns null if it's been deleted or is
 * otherwise unreadable — the tax reconciler treats that as "can't verify"
 * rather than "mismatch". */
export async function getQBSalesReceipt(id: string): Promise<QBSalesReceipt | null> {
  try {
    const res = await qbRequest<{ SalesReceipt: QBSalesReceipt }>("GET", `/salesreceipt/${id}`);
    return res.SalesReceipt;
  } catch {
    return null;
  }
}

export async function createQBRefundReceipt(input: QBRefundReceiptInput): Promise<QBRefundReceipt> {
  const res = await qbRequest<{ RefundReceipt: QBRefundReceipt }>("POST", "/refundreceipt", input);
  return res.RefundReceipt;
}

// ─────────────────────────────────────────────────────────────────
// Payables: vendors and bills (expense claims)
// ─────────────────────────────────────────────────────────────────

export interface QBVendor {
  Id: string;
  DisplayName: string;
}

export interface QBVendorInput {
  DisplayName: string;
  PrintOnCheckName?: string;
  CompanyName?: string;
  PrimaryEmailAddr?: { Address: string };
  PrimaryPhone?: { FreeFormNumber: string };
  BillAddr?: {
    Line1?: string;
    Line2?: string;
    City?: string;
    CountrySubDivisionCode?: string;
    PostalCode?: string;
    Country?: string;
  };
}

export interface QBBillLine {
  DetailType: "AccountBasedExpenseLineDetail";
  Amount: number;
  Description?: string;
  AccountBasedExpenseLineDetail: {
    AccountRef: { value: string };
    TaxCodeRef?: { value: string };
  };
}

export interface QBTxnTaxDetail {
  TotalTax: number;
  TaxLine: Array<{
    DetailType: "TaxLineDetail";
    Amount: number;
    TaxLineDetail: {
      TaxRateRef: { value: string };
      PercentBased: boolean;
      TaxPercent: number;
      NetAmountTaxable: number;
    };
  }>;
}

export interface QBBillInput {
  VendorRef: { value: string };
  Line: QBBillLine[];
  TxnDate?: string;
  DocNumber?: string;
  PrivateNote?: string;
  CurrencyRef?: { value: string };
  GlobalTaxCalculation?: "TaxExcluded" | "TaxInclusive" | "NotApplicable";
  /** The tax as the receipts show it, overriding what QuickBooks would work out. */
  TxnTaxDetail?: QBTxnTaxDetail;
}

/** A vendor by exact DisplayName. QuickBooks keeps one name list across
 *  customers, vendors and employees, so callers pick a name no customer has. */
export async function findQBVendor(displayName: string): Promise<QBVendor | null> {
  const escaped = displayName.replace(/'/g, "\\'");
  const query = `SELECT * FROM Vendor WHERE DisplayName = '${escaped}'`;
  const res = await qbRequest<{ QueryResponse: { Vendor?: QBVendor[] } }>(
    "GET",
    `/query?query=${encodeURIComponent(query)}`
  );
  return res.QueryResponse.Vendor?.[0] ?? null;
}

export async function createQBVendor(input: QBVendorInput): Promise<QBVendor> {
  const res = await qbRequest<{ Vendor: QBVendor }>("POST", "/vendor", input);
  return res.Vendor;
}

export async function createQBBill(input: QBBillInput): Promise<{ Id: string; TotalAmt?: number }> {
  const res = await qbRequest<{ Bill: { Id: string; TotalAmt?: number } }>("POST", "/bill", input);
  return res.Bill;
}

/** The notes on the files already attached to a Bill. A note is ours to write, so it says which file it is. */
export async function fetchQBBillAttachmentNotes(billId: string): Promise<string[]> {
  const query =
    `SELECT * FROM Attachable WHERE AttachableRef.EntityRef.Type = 'Bill' ` +
    `AND AttachableRef.EntityRef.value = '${billId}' MAXRESULTS 100`;
  const res = await qbRequest<{ QueryResponse: { Attachable?: Array<{ Note?: string }> } }>(
    "GET",
    `/query?query=${encodeURIComponent(query)}`
  );
  return (res.QueryResponse.Attachable ?? []).map((a) => a.Note ?? "");
}

/** A phone photo takes longer to send than a JSON body. */
const UPLOAD_TIMEOUT_MS = 30_000;

/**
 * Attach one file to a Bill. One attempt: the owning queue retries, and it
 * checks what is already attached first, so a lost response never attaches the
 * file twice. QuickBooks reports a refused file inside a 200, so the body is
 * checked, not just the status.
 */
export async function attachFileToQBBill(
  billId: string,
  file: { name: string; contentType: string; note: string; data: Uint8Array<ArrayBuffer> }
): Promise<void> {
  const { apiBase, realmId } = await getConfig2();
  const form = new FormData();
  const metadata = {
    AttachableRef: [{ EntityRef: { type: "Bill", value: billId }, IncludeOnSend: false }],
    FileName: file.name,
    ContentType: file.contentType,
    Note: file.note,
  };
  form.append("file_metadata_01", new Blob([JSON.stringify(metadata)], { type: "application/json" }), "metadata.json");
  form.append("file_content_01", new Blob([file.data], { type: file.contentType }), file.name);

  const accessToken = await getAccessToken();
  let res: Response;
  try {
    res = await fetch(`${apiBase}/v3/company/${realmId}/upload?minorversion=65`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      body: form,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
  } catch (err) {
    throw new QBApiError({
      message: `QB API POST /upload failed (no response): ${err instanceof Error ? err.message : String(err)}`,
      status: null,
      retryable: true,
      attempts: 1,
    });
  }
  const text = await res.text();
  if (!res.ok) {
    throw new QBApiError({
      message: `QB API POST /upload failed (${res.status}): ${text}`,
      status: res.status,
      retryable: RETRYABLE_STATUSES.has(res.status),
      attempts: 1,
    });
  }
  let attached = false;
  try {
    const body = JSON.parse(text) as { AttachableResponse?: Array<{ Attachable?: { Id?: string }; Fault?: unknown }> };
    attached = !!body.AttachableResponse?.[0]?.Attachable?.Id;
  } catch {
    // not JSON: reported below
  }
  if (!attached) {
    throw new QBApiError({
      message: `QuickBooks did not attach ${file.name}: ${text.slice(0, 500)}`,
      status: res.status,
      retryable: false,
      attempts: 1,
    });
  }
}

// ─────────────────────────────────────────────────────────────────
// Payment query (inbound reconciliation)
// ─────────────────────────────────────────────────────────────────

export interface QBPaymentRecord {
  Id: string;
  TotalAmt: number;
  CustomerRef: { value: string; name?: string };
  TxnDate: string;
  Line?: Array<{
    Amount: number;
    LinkedTxn?: Array<{ TxnId: string; TxnType: string }>;
  }>;
}

export interface QBItem {
  Id: string;
  Name: string;
  Description?: string;
  Type: string;
  Active: boolean;
  UnitPrice?: number;
}

export async function fetchQBItems(): Promise<QBItem[]> {
  const query = `SELECT * FROM Item WHERE Active = true MAXRESULTS 200`;
  const res = await qbRequest<{ QueryResponse: { Item?: QBItem[] } }>(
    "GET",
    `/query?query=${encodeURIComponent(query)}`
  );
  return res.QueryResponse.Item ?? [];
}

export interface QBTaxCode {
  Id: string;
  Name: string;
  Description?: string;
  Active: boolean;
}

/**
 * The one sales or purchase tax rate a tax code applies, for stating a
 * document's tax outright. Null when the code has no rate on that side (an
 * exempt code) or more than one (a combined code), where one amount cannot
 * say how it splits.
 */
export async function fetchQBTaxRate(
  taxCodeId: string,
  side: "Sales" | "Purchase"
): Promise<{ id: string; percent: number } | null> {
  type RateList = { TaxRateDetail?: Array<{ TaxRateRef: { value: string } }> };
  const code = await qbRequest<{ TaxCode: { SalesTaxRateList?: RateList; PurchaseTaxRateList?: RateList } }>(
    "GET",
    `/taxcode/${taxCodeId}`
  );
  const rates = (side === "Sales" ? code.TaxCode.SalesTaxRateList : code.TaxCode.PurchaseTaxRateList)?.TaxRateDetail ?? [];
  if (rates.length !== 1) return null;
  const id = rates[0].TaxRateRef.value;
  const rate = await qbRequest<{ TaxRate: { RateValue?: number } }>("GET", `/taxrate/${id}`);
  return { id, percent: rate.TaxRate.RateValue ?? 0 };
}

export async function fetchQBTaxCodes(): Promise<QBTaxCode[]> {
  const query = `SELECT * FROM TaxCode WHERE Active = true MAXRESULTS 100`;
  const res = await qbRequest<{ QueryResponse: { TaxCode?: QBTaxCode[] } }>(
    "GET",
    `/query?query=${encodeURIComponent(query)}`
  );
  return res.QueryResponse.TaxCode ?? [];
}

/**
 * Fetch QB payments settled on or after the given date (YYYY-MM-DD).
 * Returns up to 100 — caller should track last-run timestamp to keep batches small.
 */
export async function fetchQBPaymentsSince(since: string): Promise<QBPaymentRecord[]> {
  const query = `SELECT * FROM Payment WHERE TxnDate >= '${since}' MAXRESULTS 100`;
  const res = await qbRequest<{ QueryResponse: { Payment?: QBPaymentRecord[] } }>(
    "GET",
    `/query?query=${encodeURIComponent(query)}`
  );
  return res.QueryResponse.Payment ?? [];
}

// ─────────────────────────────────────────────────────────────────
// Reports API — P&L and Balance Sheet
// ─────────────────────────────────────────────────────────────────

export type QBReportType = "ProfitAndLoss" | "BalanceSheet";

export interface FetchReportOptions {
  /** YYYY-MM-DD — defaults to first day of current month */
  startDate?: string;
  /** YYYY-MM-DD — defaults to today */
  endDate?: string;
  /** "Accrual" | "Cash" — defaults to Accrual */
  accountingMethod?: "Accrual" | "Cash";
}

/**
 * Fetch a QBO report (ProfitAndLoss or BalanceSheet).
 * Uses the standard qbRequest helper — same auth, same base URL.
 */
export async function fetchQBReport(
  reportType: QBReportType,
  options: FetchReportOptions = {}
): Promise<QBReport> {
  const today = new Date().toISOString().slice(0, 10);
  const firstOfMonth = today.slice(0, 8) + "01";

  const startDate        = options.startDate        ?? firstOfMonth;
  const endDate          = options.endDate          ?? today;
  const accountingMethod = options.accountingMethod ?? "Accrual";

  const params = new URLSearchParams({
    start_date:         startDate,
    end_date:           endDate,
    accounting_method:  accountingMethod,
  });

  // Reports live under /reports/<name> — qbRequest appends ?minorversion=65
  return qbRequest<QBReport>("GET", `/reports/${reportType}?${params.toString()}`);
}

/**
 * The bookkeeper's closing date (QuickBooks: Settings > Account and settings >
 * Advanced > Close the books), or null when the books are not closed.
 *
 * Everything on or before it is a period she has already filed. Read live each
 * time: closing a quarter is her act, done in QuickBooks, and the export must
 * respect it the moment she does it.
 */
export async function fetchQBBookCloseDate(): Promise<string | null> {
  const res = await qbRequest<{ Preferences?: { AccountingInfoPrefs?: { BookCloseDate?: string } } }>(
    "GET",
    "/preferences"
  );
  return res.Preferences?.AccountingInfoPrefs?.BookCloseDate ?? null;
}

// ─────────────────────────────────────────────────────────────────
// Chart of Accounts
// ─────────────────────────────────────────────────────────────────

/**
 * Fetch all active accounts from QBO (used to map IDs → account numbers).
 */
export async function fetchQBAccounts(): Promise<QBAccount[]> {
  const query = `SELECT * FROM Account WHERE Active = true MAXRESULTS 500`;
  const res = await qbRequest<{ QueryResponse: { Account?: QBAccount[] } }>(
    "GET",
    `/query?query=${encodeURIComponent(query)}`
  );
  return res.QueryResponse.Account ?? [];
}

// ─────────────────────────────────────────────────────────────────
// Budgets
// ─────────────────────────────────────────────────────────────────

/**
 * Fetch all budgets from QBO.
 */
export async function fetchQBBudgets(): Promise<QBBudget[]> {
  const query = `SELECT * FROM Budget MAXRESULTS 20`;
  const res = await qbRequest<{ QueryResponse: { Budget?: QBBudget[] } }>(
    "GET",
    `/query?query=${encodeURIComponent(query)}`
  );
  return res.QueryResponse.Budget ?? [];
}

// ─────────────────────────────────────────────────────────────────
// General Ledger — transaction detail for hover
// ─────────────────────────────────────────────────────────────────

export interface FetchTransactionsOptions {
  accountId:  string;   // QBO account ID
  startDate:  string;   // YYYY-MM-DD
  endDate:    string;   // YYYY-MM-DD
  accountingMethod?: "Accrual" | "Cash";
}

/**
 * Fetch individual transactions for a single account via the GeneralLedger report.
 * Used for the hover popover on income statement rows.
 *
 * GL column order varies by QBO minor version — we read the Columns header to
 * find the right indices rather than assuming fixed positions.
 * Typical columns: Date | Txn Type | No. | Name | Memo | Split | Amount | Balance
 */
export async function fetchQBTransactions(
  options: FetchTransactionsOptions
): Promise<QBTransaction[]> {
  const { accountId, startDate, endDate, accountingMethod = "Accrual" } = options;

  const params = new URLSearchParams({
    start_date:        startDate,
    end_date:          endDate,
    accounting_method: accountingMethod,
    account:           accountId,
  });

  const report = await qbRequest<QBReport>(
    "GET",
    `/reports/GeneralLedger?${params.toString()}`
  );

  // Build a ColType → index map from the report's column header
  const colTypeIndex = new Map<string, number>();
  (report.Columns?.Column ?? []).forEach((col, i) => {
    colTypeIndex.set(col.ColType, i);
  });

  // Fall back to common known positions if header isn't present
  const iDate   = colTypeIndex.get("tx_date")         ?? 0;
  const iType   = colTypeIndex.get("txn_type")         ?? 1;
  const iDocNum = colTypeIndex.get("doc_num")          ?? 2;
  const iName   = colTypeIndex.get("name")             ?? 3;
  const iMemo   = colTypeIndex.get("memo")             ?? 4;
  // "subt_nat_amount" is the net amount column in QBO GL reports
  const iAmount = colTypeIndex.get("subt_nat_amount")  ??
                  colTypeIndex.get("amount")            ?? 6;

  const transactions: QBTransaction[] = [];

  // GL report: top-level Sections are accounts; their children are Data rows
  // (sometimes with an extra intermediate Section for the account sub-group)
  function parseRows(rows: Array<import("./types").QBDataRow | import("./types").QBSectionRow>) {
    for (const row of rows) {
      if (row.type === "Data") {
        const cols   = (row as import("./types").QBDataRow).ColData;
        const date   = cols[iDate]?.value   ?? "";
        const type   = cols[iType]?.value   ?? "";
        const docNum = cols[iDocNum]?.value ?? "";
        const payee  = cols[iName]?.value   ?? "";
        const memo   = cols[iMemo]?.value   ?? "";
        const rawAmt = cols[iAmount]?.value ?? "";
        const amount = parseFloat(rawAmt);

        // Skip blank/header rows and Beginning Balance lines
        if (!date || date === "Date" || !rawAmt || isNaN(amount)) continue;

        transactions.push({ date, type, docNum, payee, memo, amount });
      } else if (row.type === "Section") {
        // Recurse — handles nested sections (e.g. sub-accounts)
        const sr = row as import("./types").QBSectionRow;
        parseRows(sr.Rows?.Row ?? []);
      }
    }
  }

  for (const row of report.Rows?.Row ?? []) {
    if (row.type !== "Section") continue;
    const sr = row as import("./types").QBSectionRow;
    parseRows(sr.Rows?.Row ?? []);
  }

  // Sort chronologically
  transactions.sort((a, b) => a.date.localeCompare(b.date));

  return transactions;
}
