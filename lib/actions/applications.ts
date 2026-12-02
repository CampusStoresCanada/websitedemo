"use server";

import { createAdminClient } from "@/lib/supabase/admin";
import {
  canManageOrganization,
  isGlobalAdmin,
  requireAdmin,
  requireAuthenticated,
  requireSuperAdmin,
} from "@/lib/auth/guards";
import { transitionMembershipState } from "@/lib/membership/state-machine";
import { mirrorFieldsToMembership } from "@/lib/membership/mirror";
import {
  activateMembershipRenewal,
  computeNewExpiresAt,
  nextCycleStartOnOrAfter,
  isWithinPreRenewalSkipWindow,
} from "@/lib/membership/renewal-activation";
import { getRenewalConfig } from "@/lib/policy/engine";
import {
  createStripeCustomer,
  createProgramInvoice,
  finalizeAndSendInvoice,
  setInvoicePayer,
  stripeDueTerms,
} from "@/lib/stripe/billing";
import {
  sendEmail,
  verificationEmail,
  applicationReceivedEmail,
  adminNewApplicationEmail,
  applicationApprovedEmail,
  applicationRejectedEmail,
  accountInviteEmail,
  paidBoothWelcomeEmail,
} from "@/lib/email/send";
import { ensureKnownPerson, upsertPersonContact } from "@/lib/identity/lifecycle";
import { attachLoginToContact } from "@/lib/identity/org-login";
import { enqueueCircleSync } from "@/lib/circle/sync";
import { getAccessGroupIds } from "@/lib/circle/config";
import { callVoteAgain, markVoteExecuted, withdrawVoteForApplication } from "@/lib/board/vote-service";
import {
  findDuplicateOrganizations,
  UNPAID_INVOICE_STATUSES,
  type DuplicateOrgMatch,
  type MergeTarget,
} from "@/lib/applications/duplicate-orgs";
import { mergeOutcome } from "@/lib/applications/duplicate-match";
import { reviveMembershipToGrace } from "@/lib/actions/renewal";
import { raiseAlertIfNotOpen, resolveAlertsByRuleKey } from "@/lib/ops/alerts";
import { logAuditEventSafe } from "@/lib/ops/audit";
import { revalidatePath } from "next/cache";

// ─────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────

export interface MemberApplicationData {
  organization_name: string;
  institution_type: string;
  website: string;
  province: string;
  city: string;
  contact_name: string;
  contact_email: string;
  contact_phone: string;
  contact_title: string;
  reason_to_join?: string;
  how_heard?: string;
}

export interface PartnerApplicationData {
  company_name: string;
  street_address: string;
  city: string;
  province: string;
  postal_code: string;
  primary_category: string;
  secondary_categories?: string[];
  website: string;
  phone: string;
  contact_name: string;
  contact_email: string;
  brand_info?: string;
  company_description?: string;
}

// findDuplicateOrganizations and DuplicateOrgMatch live in
// lib/applications/duplicate-orgs.ts, shared with adding a prospect company.
export type { DuplicateOrgMatch, MergeTarget } from "@/lib/applications/duplicate-orgs";

// ─────────────────────────────────────────────────────────────────
// Possible-duplicate hold
// ─────────────────────────────────────────────────────────────────
//
// An application that looks like an organization we already have stops here
// until a human says otherwise. Nothing automatic may act on it — in
// particular the hourly board-vote cron, which otherwise opens a board vote
// and posts it to Board Stuff as Butler. That happened for real: an existing,
// already-approved partner re-applied through the booth checkout, and nine
// directors were asked to vote on admitting an organization CSC had been
// billing for years.
//
// The hold is a separate axis from `status`. The application genuinely is
// pending_review and every admin surface should keep showing it that way;
// what's suspended is the automation.
//
// Note this is a module-private helper, not an export — this is a "use server"
// file, where a non-async export breaks the whole module at runtime.

function duplicateHoldRuleKey(applicationId: string): string {
  return `application_duplicate_suspected:${applicationId}`;
}

/**
 * Screens an application that has just reached pending_review, and puts it on
 * hold if it looks like an organization we already have.
 *
 * Best-effort by design: screening failure must not strand an applicant who
 * has already paid, so a thrown error leaves the application un-held and is
 * logged rather than surfaced. The un-held case is the pre-existing behaviour,
 * not a new risk.
 */
async function screenApplicationForDuplicates(
  applicationId: string
): Promise<DuplicateOrgMatch[]> {
  try {
    const db = createAdminClient();

    const { data: app } = await db
      .from("signup_applications")
      .select("id, applicant_email, applicant_name, application_data, duplicate_hold_at, duplicate_cleared_at")
      .eq("id", applicationId)
      .maybeSingle();

    if (!app) return [];
    // Already screened — don't re-hold something an admin has cleared.
    if (app.duplicate_hold_at || app.duplicate_cleared_at) return [];

    const appData = (app.application_data ?? {}) as Record<string, unknown>;
    const orgName =
      (appData.organization_name as string) || (appData.company_name as string) || "";
    if (!orgName) return [];

    const matches = await findDuplicateOrganizations(db, {
      name: orgName,
      email: app.applicant_email,
      website: (appData.website as string) || null,
    });

    if (matches.length === 0) return [];

    const heldAt = new Date().toISOString();

    // A plain snapshot of what the matcher saw at screening time — the same
    // shape goes in the column and in the alert. Kept explicit rather than
    // storing the DuplicateOrgMatch objects directly, so a later change to
    // that interface can't silently alter the historical record.
    const matchSnapshot = matches.map((m) => ({
      id: m.id,
      name: m.name,
      type: m.type,
      membershipStatus: m.membershipStatus,
      matchReasons: m.matchReasons,
      hasPaidInvoice: m.hasPaidInvoice,
      hasOutstandingInvoice: m.hasOutstandingInvoice,
    }));

    await db
      .from("signup_applications")
      .update({
        duplicate_hold_at: heldAt,
        duplicate_matches: matchSnapshot,
        updated_at: heldAt,
      })
      .eq("id", applicationId);

    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || "https://websitedemo-khaki.vercel.app";
    const withMoney = matches.filter((m) => m.hasPaidInvoice || m.hasOutstandingInvoice);

    await raiseAlertIfNotOpen({
      ruleKey: duplicateHoldRuleKey(applicationId),
      // Money already on the other side means approving could double-charge a
      // real organization, which is worse than a stalled application.
      severity: withMoney.length > 0 ? "critical" : "warning",
      // Deliberately no counts of anything that moves — an ops_alert message is
      // frozen at creation, and a stale number reads as a current fact.
      message:
        `Application from ${app.applicant_name ?? "an applicant"} for "${orgName}" is on hold: ` +
        `it matches ${matches.length === 1 ? "an organization" : "organizations"} we already have ` +
        `(${matches.map((m) => m.name).join(", ")}). No board vote will open and nothing will be ` +
        `created until an admin clears or resolves it at ${baseUrl}/admin/applications`,
      details: {
        applicationId,
        applicantEmail: app.applicant_email,
        submittedOrgName: orgName,
        heldAt,
        matches: matchSnapshot,
      },
    });

    return matches;
  } catch (err) {
    console.error(
      `[applications] duplicate screening failed for ${applicationId}; leaving un-held:`,
      err
    );
    return [];
  }
}

/**
 * Releases the hold once a human has dealt with the matches.
 *
 * Called automatically when the application reaches a resolved state (approve,
 * merge, reject), and directly by an admin who has looked at the matches and
 * judged them false positives.
 */
async function releaseDuplicateHold(
  applicationId: string,
  clearedBy: string,
  how: string
): Promise<void> {
  try {
    const db = createAdminClient();
    const now = new Date().toISOString();

    const { data: app } = await db
      .from("signup_applications")
      .select("duplicate_hold_at, duplicate_cleared_at")
      .eq("id", applicationId)
      .maybeSingle();

    if (!app?.duplicate_hold_at || app.duplicate_cleared_at) return;

    await db
      .from("signup_applications")
      .update({
        duplicate_cleared_at: now,
        duplicate_cleared_by: clearedBy,
        updated_at: now,
      })
      .eq("id", applicationId);

    await resolveAlertsByRuleKey(duplicateHoldRuleKey(applicationId));

    await logAuditEventSafe({
      action: "application_duplicate_hold_cleared",
      entityType: "signup_application",
      entityId: applicationId,
      actorId: clearedBy,
      actorType: "user",
      details: { how },
    });
  } catch (err) {
    console.error(`[applications] failed to release duplicate hold for ${applicationId}:`, err);
  }
}

/**
 * Admin action: the matches were looked at and are not the same organization.
 * Releases the hold so the normal flow (board vote, approval) can resume.
 */
export async function clearApplicationDuplicateHold(
  applicationId: string,
  note: string
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };

  const trimmed = note.trim();
  if (trimmed.length < 8) {
    return { success: false, error: "A note is required (minimum 8 characters)." };
  }

  const db = createAdminClient();
  const { data: app } = await db
    .from("signup_applications")
    .select("id, duplicate_hold_at, duplicate_cleared_at")
    .eq("id", applicationId)
    .maybeSingle();

  if (!app) return { success: false, error: "Application not found." };
  if (!app.duplicate_hold_at) return { success: false, error: "This application is not on hold." };
  if (app.duplicate_cleared_at) return { success: false, error: "This hold has already been cleared." };

  await releaseDuplicateHold(
    applicationId,
    auth.ctx.userId,
    `Cleared by admin as not a duplicate: ${trimmed}`
  );

  revalidatePath("/admin/applications");
  return { success: true };
}

/**
 * Admin action: the board's vote on this application closed with no decision,
 * and staff are asking again. Opens a fresh vote and a fresh post.
 */
export async function callBoardVoteAgain(
  applicationId: string
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };

  const result = await callVoteAgain(applicationId);
  if (!result.ok) return { success: false, error: result.error };

  await logAuditEventSafe({
    action: "board_vote_called_again",
    entityType: "signup_application",
    entityId: applicationId,
    actorId: auth.ctx.userId,
    details: { vote_id: result.voteId },
  });

  revalidatePath("/admin/applications");
  return { success: true };
}

/**
 * True while an application is held for possible-duplicate review. Automation
 * must check this before acting on a pending_review application.
 */
export async function isApplicationOnDuplicateHold(applicationId: string): Promise<boolean> {
  const db = createAdminClient();
  const { data } = await db
    .from("signup_applications")
    .select("duplicate_hold_at, duplicate_cleared_at")
    .eq("id", applicationId)
    .maybeSingle();
  return Boolean(data?.duplicate_hold_at && !data.duplicate_cleared_at);
}

/**
 * The org's category string, built from the application's primary AND
 * secondary selections.
 *
 * `organizations.primary_category` is a flat comma-separated list mixing the
 * parent category with its subcategories — that is what the partner profile
 * parses and groups. Writing only `primary_category` threw away every
 * subcategory the applicant chose: all six partners approved before
 * 2026-08-20 landed with just "General Merchandise" or "Course Materials",
 * having each selected between one and four subcategories on the form.
 *
 * That matters to members. "General Merchandise" spans a huge share of the
 * industry; "Apparel & Spirit Wear, Gifts & Collectibles" is the part that
 * tells them whether to care.
 */
function buildOrgCategoryString(appData: Record<string, unknown>): string | null {
  const primary = (appData.primary_category as string)?.trim();
  const secondary = Array.isArray(appData.secondary_categories)
    ? (appData.secondary_categories as unknown[])
        .map((c) => String(c ?? "").trim())
        .filter(Boolean)
    : [];

  const all = [primary, ...secondary].filter(Boolean) as string[];
  // De-duplicate while preserving order — a form could send the parent twice.
  const seen = new Set<string>();
  const unique = all.filter((c) => {
    const key = c.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return unique.length ? unique.join(", ") : null;
}

// ─────────────────────────────────────────────────────────────────
// Submit Application (public, no auth)
// ─────────────────────────────────────────────────────────────────

export async function submitApplication(
  type: "member" | "partner",
  formData: MemberApplicationData | PartnerApplicationData,
  /** Set when this application follows a pay-first booth purchase (see lib/actions/prospective-booth-checkout.ts). */
  paymentId?: string
): Promise<{ success: boolean; applicationId?: string; error?: string }> {
  const db = createAdminClient();

  const contactEmail =
    type === "member"
      ? (formData as MemberApplicationData).contact_email
      : (formData as PartnerApplicationData).contact_email;

  const contactName =
    type === "member"
      ? (formData as MemberApplicationData).contact_name
      : (formData as PartnerApplicationData).contact_name;

  // Normalize email
  const normalizedEmail = contactEmail.trim().toLowerCase();

  // Anti-abuse: check for recent duplicate submissions
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const { data: recentApps } = await db
    .from("signup_applications")
    .select("id")
    .eq("applicant_email", normalizedEmail)
    .gte("created_at", fiveMinutesAgo);

  if (recentApps && recentApps.length > 0) {
    return {
      success: false,
      error: "An application was recently submitted with this email. Please check your inbox for a verification email.",
    };
  }

  // Generate verification token
  const token = crypto.randomUUID();

  // If this follows a pay-first booth purchase, carry the payment fields
  // onto the application so admin review sees "already paid $X for booth Y"
  // — accepting 'pending' as well as 'paid' since the webhook can lag a few
  // seconds behind the Stripe redirect the applicant just followed.
  let paymentFields: Record<string, unknown> = {};
  let payment: { id: string; amount_cents: number; stripe_checkout_session_id: string; booth_entity_id: string; conference_id: string } | null = null;
  if (paymentId) {
    const { data: paymentRow } = await db
      .from("prospective_booth_payments")
      .select("id, amount_cents, stripe_checkout_session_id, booth_entity_id, conference_id, status")
      .eq("id", paymentId)
      .in("status", ["pending", "paid"])
      .maybeSingle();
    if (paymentRow) {
      payment = paymentRow;
      paymentFields = {
        paid_at: new Date().toISOString(),
        stripe_checkout_session_id: paymentRow.stripe_checkout_session_id,
        paid_amount_cents: paymentRow.amount_cents,
        paid_for: "booth",
        paid_booth_entity_id: paymentRow.booth_entity_id,
        paid_conference_id: paymentRow.conference_id,
      };
    }
  }

  // Create application record
  const { data: app, error: insertError } = await db
    .from("signup_applications")
    .insert({
      application_type: type,
      status: "pending_verification",
      applicant_email: normalizedEmail,
      applicant_name: contactName.trim(),
      application_data: JSON.parse(JSON.stringify(formData)),
      verification_token: token,
      verification_sent_at: new Date().toISOString(),
      ...paymentFields,
    })
    .select("id")
    .single();

  if (insertError || !app) {
    console.error("Failed to create application:", insertError);
    return { success: false, error: "Failed to submit application. Please try again." };
  }

  if (payment) {
    await db
      .from("prospective_booth_payments")
      .update({ status: "linked", linked_application_id: app.id })
      .eq("id", payment.id);
  }

  // Send verification email
  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || "https://websitedemo-khaki.vercel.app";
  const verificationUrl = `${baseUrl}/apply/verify?token=${token}`;

  const emailContent = await verificationEmail(contactName, verificationUrl);
  await sendEmail({
    to: normalizedEmail,
    subject: emailContent.subject,
    html: emailContent.html,
  });

  return { success: true, applicationId: app.id };
}

// ─────────────────────────────────────────────────────────────────
// Verify Application Email
// ─────────────────────────────────────────────────────────────────

export async function verifyApplicationEmail(
  token: string
): Promise<{ success: boolean; error?: string }> {
  const db = createAdminClient();

  // Find application by token
  const { data: app, error } = await db
    .from("signup_applications")
    .select("id, status, applicant_email, applicant_name, application_type, application_data")
    .eq("verification_token", token)
    .maybeSingle();

  if (error || !app) {
    return { success: false, error: "Invalid or expired verification link." };
  }

  if (app.status !== "pending_verification") {
    // Already verified or processed
    return { success: true };
  }

  // Mark as verified → pending_review
  await db
    .from("signup_applications")
    .update({
      status: "pending_review",
      verified_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", app.id);

  // Screen before anything automatic can pick this up. pending_review is the
  // state the board-vote cron watches, so the hold has to be in place from the
  // moment the application enters it.
  await screenApplicationForDuplicates(app.id as string);

  // Send "application received" to applicant
  const receivedContent = await applicationReceivedEmail(
    app.applicant_name ?? "Applicant",
    app.application_type as "member" | "partner"
  );
  await sendEmail({
    to: app.applicant_email!,
    subject: receivedContent.subject,
    html: receivedContent.html,
  });

  // Notify admins
  const appData = app.application_data as Record<string, unknown> | null;
  const orgName =
    (appData?.organization_name as string) ||
    (appData?.company_name as string) ||
    "Unknown";

  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || "https://websitedemo-khaki.vercel.app";
  const adminContent = await adminNewApplicationEmail(
    app.applicant_name ?? "Applicant",
    orgName,
    app.application_type as "member" | "partner",
    `${baseUrl}/admin/applications`
  );

  // Send to admin notification email (configured or fallback)
  const adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL || "info@campusstores.ca";
  await sendEmail({
    to: adminEmail,
    subject: adminContent.subject,
    html: adminContent.html,
  });

  return { success: true };
}

// ─────────────────────────────────────────────────────────────────
// Fast-track Verification (admin only)
// ─────────────────────────────────────────────────────────────────
//
// Skips waiting for the applicant to click the emailed confirmation
// link — for cases like a phone call-in, a bounced/delayed email, or
// staff having otherwise confirmed the applicant out of band. Moves
// the application straight to pending_review, same destination state
// as verifyApplicationEmail, so it becomes eligible for Approve/Reject.

export async function fastTrackApplicationVerification(
  applicationId: string
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };
  const userId = auth.ctx.userId;

  const db = createAdminClient();

  const { data: app } = await db
    .from("signup_applications")
    .select("id, status, applicant_email, applicant_name, application_type")
    .eq("id", applicationId)
    .single();

  if (!app) return { success: false, error: "Application not found" };
  if (app.status !== "pending_verification") {
    return { success: false, error: `Cannot fast-track application in ${app.status} status` };
  }

  await db
    .from("signup_applications")
    .update({
      status: "pending_review",
      verified_at: new Date().toISOString(),
      review_notes: `Verification fast-tracked by admin ${userId} — applicant did not click the emailed verification link.`,
      updated_at: new Date().toISOString(),
    })
    .eq("id", applicationId);

  // Same screening as the emailed-link path — fast-tracking skips the
  // applicant's click, not the duplicate check.
  await screenApplicationForDuplicates(applicationId);

  // Let the applicant know their application is moving forward, same
  // email they'd have gotten had they clicked the verification link.
  if (app.applicant_email) {
    const receivedContent = await applicationReceivedEmail(
      app.applicant_name ?? "Applicant",
      app.application_type as "member" | "partner"
    );
    await sendEmail({
      to: app.applicant_email,
      subject: receivedContent.subject,
      html: receivedContent.html,
    });
  }

  return { success: true };
}

// ─────────────────────────────────────────────────────────────────
// Approve Application (admin only)
// ─────────────────────────────────────────────────────────────────

/**
 * Both admin surfaces that list applications. Without this, an approve/reject
 * submitted from the ops page re-renders nothing: the row stays "pending_review"
 * on screen, the buttons stay live, and the action looks like it failed. That is
 * what makes an operator click again — see the comms Send Now incident.
 */
function revalidateApplicationSurfaces() {
  revalidatePath("/admin/ops");
  revalidatePath("/admin/applications");
}

export async function approveApplication(
  applicationId: string,
  options?: {
    confirmDuplicates?: boolean;
    /** When the first invoice falls due, if CSC agreed later terms (YYYY-MM-DD). */
    invoiceDueDate?: string;
    /**
     * Partner only: no dues invoice is sent now. The partner goes straight to
     * grace, and the dues ride on the invoice for their conference order (the
     * cart adds the dues line to a booth for a partner with no paid coverage).
     */
    duesOnConferenceInvoice?: boolean;
    /**
     * Member only: the store's Student FTE, which prices their dues. The
     * application form does not ask for it, so the reviewer supplies it.
     */
    fte?: number;
  }
): Promise<{
  success: boolean;
  error?: string;
  /** Approved, but something still needs doing: the first invoice failed. */
  warning?: string;
  duplicates?: MergeTarget[];
  /** Refused before anything was written: a member needs a Student FTE. */
  needsFte?: true;
}> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };
  const userId = auth.ctx.userId;

  const db = createAdminClient();

  // Load application
  const { data: app } = await db
    .from("signup_applications")
    .select("*")
    .eq("id", applicationId)
    .single();

  if (!app) return { success: false, error: "Application not found" };
  if (app.status !== "pending_review") {
    return { success: false, error: `Cannot approve application in ${app.status} status` };
  }

  // A bad due date must stop the approval here. Later, the invoice step treats
  // any failure as non-fatal and the org would be approved with no invoice.
  if (options?.invoiceDueDate) {
    try {
      stripeDueTerms(options.invoiceDueDate);
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : "Invalid due date" };
    }
  }

  const appData = app.application_data as Record<string, unknown>;
  const applicationType = app.application_type as "member" | "partner";
  const duesOnConferenceInvoice =
    options?.duesOnConferenceInvoice === true && applicationType === "partner";

  const orgName =
    (appData.organization_name as string) ||
    (appData.company_name as string);

  // Duplicate-org / duplicate-charge preflight — runs before any org,
  // Stripe customer, or invoice is created. If matches are found and the
  // admin hasn't explicitly confirmed past the warning, stop here.
  const duplicates = await findDuplicateOrganizations(db, {
    name: orgName,
    email: app.applicant_email,
    website: (appData.website as string) || null,
  });
  if (duplicates.length > 0 && !options?.confirmDuplicates) {
    return {
      success: false,
      error: `Found ${duplicates.length} possible duplicate organization${duplicates.length > 1 ? "s" : ""}. Review before approving.`,
      duplicates,
    };
  }

  // A member's dues are priced on its Student FTE, and with none the pricing
  // policy falls back to the highest tier: Georgian Stores, Portage College and
  // Medicine Hat College were each billed $1,000 that way. Asked after the
  // duplicate check, so a returning school can still be merged into its old
  // record without typing an FTE it already has.
  let memberFte: number | null = null;
  if (applicationType === "member") {
    if (options?.fte === undefined) {
      return {
        success: false,
        needsFte: true,
        error: `Enter ${orgName}'s Student FTE, then approve. Their dues are priced on it, and without one they are billed at the highest tier.`,
      };
    }
    if (!Number.isFinite(options.fte) || options.fte <= 0) {
      return { success: false, needsFte: true, error: "The Student FTE has to be a number above zero." };
    }
    memberFte = options.fte;
  }

  // 1. Create the organization
  const slug = orgName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

  // Ensure unique slug
  const { data: existingSlug } = await db
    .from("organizations")
    .select("id")
    .eq("slug", slug)
    .maybeSingle();

  const finalSlug = existingSlug ? `${slug}-${Date.now()}` : slug;

  const orgType = applicationType === "member" ? "Member" : "Vendor Partner";

  const orgId = crypto.randomUUID();
  const { data: org, error: orgError } = await db
    .from("organizations")
    .insert({
      id: orgId,
      name: orgName,
      slug: finalSlug,
      type: orgType,
      membership_status: "applied",
      website: (appData.website as string) || null,
      city: (appData.city as string) || null,
      province: (appData.province as string) || null,
      email: app.applicant_email,
      phone: (appData.phone as string) || (appData.contact_phone as string) || null,
      street_address: (appData.street_address as string) || null,
      postal_code: (appData.postal_code as string) || null,
      primary_category: buildOrgCategoryString(appData),
      company_description: (appData.company_description as string) || null,
      // Entered by the reviewer, so it stands as an admin's figure, as an edit
      // on the org page does, until a benchmarking submission refreshes it.
      ...(memberFte !== null ? { fte: memberFte, fte_is_manual_override: true } : {}),
      tenant_id: "29300837-1d49-45b4-bd09-1c4525c409d1", // the org default tenant
      updated_at: new Date().toISOString(),
    })
    .select("id")
    .single();

  if (orgError || !org) {
    console.error("Failed to create organization:", orgError);
    return { success: false, error: `Failed to create organization: ${orgError?.message}` };
  }

  // Phase 4 Stage 0: mirror into memberships alongside the org insert above,
  // in the same step, so there's no gap where the org exists without a
  // matching membership row (transition_membership_state's mirror only
  // fires on the NEXT transition, e.g. applied -> approved).
  const programKey = applicationType === "member" ? "member" : "partner";
  const { error: membershipError } = await db.from("memberships").insert({
    organization_id: org.id,
    program_key: programKey,
    status: "applied",
    status_changed_at: new Date().toISOString(),
    ...(memberFte !== null ? { fte: memberFte } : {}),
  });
  if (membershipError) {
    console.error("Failed to create membership row:", membershipError);
  }

  // Link application to org
  await db
    .from("signup_applications")
    .update({
      organization_id: org.id,
      status: "approved",
      reviewed_by: userId,
      reviewed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", applicationId);

  // Close the loop on a board vote, if one carried for this application. No-op
  // when there wasn't one, so approvals that never went to the board (or that
  // predate the vote system) are unaffected.
  await markVoteExecuted(applicationId, userId);

  // The admin confirmed past the duplicate warning to get here, so the hold is
  // resolved by that decision.
  await releaseDuplicateHold(
    applicationId,
    userId,
    "Approved as a new organization past the duplicate warning"
  );

  // 2. Create contact record for primary contact
  const knownPerson = await ensureKnownPerson({
    organizationId: org.id,
    tenantId: "29300837-1d49-45b4-bd09-1c4525c409d1",
    name: app.applicant_name ?? orgName,
    email: app.applicant_email ?? null,
    title: (appData.contact_title as string) || null,
    workPhone: (appData.contact_phone as string) || (appData.phone as string) || null,
  });
  if (knownPerson.personId) {
    await upsertPersonContact({
      organizationId: org.id,
      personId: knownPerson.personId,
      name: app.applicant_name ?? orgName,
      email: app.applicant_email ?? null,
      roleTitle: (appData.contact_title as string) || null,
      phone: (appData.contact_phone as string) || (appData.phone as string) || null,
      contactType: ["primary"],
    });
  }

  // 3. Transition state: applied → approved
  await transitionMembershipState(
    org.id,
    "approved",
    "admin",
    userId,
    "Application approved by admin",
    // Who set the FTE the first invoice is priced on, and to what.
    memberFte !== null ? { student_fte_entered: memberFte } : undefined
  );

  // 4. Create Stripe customer
  await createStripeCustomer(
    org.id,
    orgName,
    app.applicant_email ?? ""
  );

  // 5. Generate invoice — skipped entirely for a pay-first booth application:
  // dues were already collected up front (see lib/actions/prospective-booth-checkout.ts),
  // invoicing again here would double-charge them. Instead, mint the booth
  // they already paid for (their org didn't exist yet at payment time) and
  // advance membership_expires_at through the same shared helper the normal
  // invoice-paid webhook uses.
  const isPaidFirstBoothApplication = Boolean(
    app.paid_at && app.paid_booth_entity_id && app.paid_conference_id
  );
  let stripeInvoiceUrl = "";
  let warning: string | undefined;
  // Populated below for the pay-first case — used to make the welcome email
  // (step 6) say what they actually paid for, instead of a bare "you're paid".
  let paidBoothLabel: string | null = null;
  let paidConferenceLabel: string | null = null;
  if (isPaidFirstBoothApplication) {
    // Non-null: isPaidFirstBoothApplication already confirmed both are set.
    const paidBoothEntityId = app.paid_booth_entity_id!;
    const paidConferenceId = app.paid_conference_id!;
    try {
      const [{ data: booth }, { data: conference }] = await Promise.all([
        db.from("conference_entities").select("name, kind, price_cents").eq("id", paidBoothEntityId).maybeSingle(),
        db.from("conference_instances").select("name, end_date").eq("id", paidConferenceId).maybeSingle(),
      ]);
      paidBoothLabel = booth?.name ? (booth.kind === "booth" ? `Booth ${booth.name}` : booth.name) : null;
      paidConferenceLabel = conference?.name ?? null;
      await db.rpc("mint_prospective_booth_purchase", {
        p_conference_id: paidConferenceId,
        p_organization_id: org.id,
        p_booth_entity_id: paidBoothEntityId,
        p_price_cents: booth?.price_cents ?? 0,
        p_buyer: `application:${applicationId}`,
      });

      const { billingPeriodStart, billingPeriodEnd } = await computeNewExpiresAt(
        null,
        conference?.end_date ?? null
      );
      const activation = await activateMembershipRenewal({
        organizationId: org.id,
        newExpiresAt: billingPeriodEnd,
        billingPeriodStart,
        triggeredBy: "conference_checkout",
        idempotencyKey: `prospective_booth_application:${applicationId}`,
        invoiceId: null,
        metadata: { application_id: applicationId, paid_amount_cents: app.paid_amount_cents },
      });
      if (!activation.success) {
        console.error(`approveApplication: membership activation failed for prospect org ${org.id}: ${activation.error}`);
      }
    } catch (err) {
      console.error("Booth minting / membership activation failed for pay-first application:", err);
      // Non-fatal — admin can reconcile manually; the org and payment record still exist.
    }
  } else if (duesOnConferenceInvoice) {
    // No dues invoice. A sponsor billed booth, sponsorship and dues together
    // (Kivuto, 2026-11) used to get this standalone invoice by email and then
    // see it voided minutes later, when the conference invoice replaced it.
    // Same state Revive & bill reaches (in, not yet paid), without its bill.
    // If the conference invoice never goes out, Revive & bill still raises the
    // dues invoice on its own.
    const moved = await transitionMembershipState(
      org.id,
      "grace",
      "admin",
      userId,
      "Approved with dues billed on their conference invoice",
      { revived_from: "approved", dues_on_conference_invoice: true }
    );
    if (!moved.success) {
      console.error(`approveApplication: could not move ${org.id} to grace: ${moved.error}`);
    }
  } else {
    const invoiced = await invoiceFirstMembershipPeriod(org.id, app.applicant_email, options?.invoiceDueDate);
    stripeInvoiceUrl = invoiced.payUrl;
    if (invoiced.error) {
      warning = `${orgName} is approved, but the invoice failed: ${invoiced.error} Retry it with Revive & bill on their row in Renewals.`;
    }
  }

  // 6. Give the applicant their admin login, linked to the contact from step
  // 2, and send the set-up code. An email that already has a login (from
  // another org, say) is reused: it gets admin here and no surprise reset
  // code, the same as a merge. This used to fail outright on an existing
  // account and leave the applicant with no access at all.
  try {
    const attached = app.applicant_email
      ? await attachLoginToContact({
          orgId: org.id,
          email: app.applicant_email,
          role: "org_admin",
          contactId: knownPerson.personId,
          displayName: app.applicant_name,
          ifAlreadyActive: "keep",
        })
      : null;

    if (attached && !attached.success) {
      console.error("Granting the applicant a login failed:", attached.error);
    } else if (attached?.isNewAccount) {
      // Generate password reset link as invite
      const { data: resetData } = await db.auth.admin.generateLink({
        type: "recovery",
        email: app.applicant_email!,
      });

      // A 6-digit code, not a link — generateLink mints the credential and
      // sends nothing, so we deliver it ourselves and email_otp is the same
      // code /reset-password already verifies. See accountSetupBlock in
      // lib/email/send.ts for why this is not action_link.
      if (resetData?.properties?.email_otp) {
        // Pay-first applicants get one terminal email confirming they're
        // paid up and can log in — not the generic invite, which says
        // nothing about payment status and previously left step 7's (now
        // skipped) payment-request email as the only mention of billing.
        const inviteContent = isPaidFirstBoothApplication
          ? await paidBoothWelcomeEmail(
              app.applicant_name ?? "there",
              resetData.properties.email_otp,
              app.applicant_email!,
              paidBoothLabel,
              paidConferenceLabel
            )
          : await accountInviteEmail(
              app.applicant_name ?? "there",
              resetData.properties.email_otp,
              app.applicant_email!
            );
        await sendEmail({
          to: app.applicant_email!,
          subject: inviteContent.subject,
          html: inviteContent.html,
        });
      }
    }
  } catch (err) {
    console.error("User invite failed:", err);
    // Non-fatal — admin can manually invite
  }

  // 7. Send approval email with payment link — skipped for a pay-first booth
  // application, same condition as step 5: dues are already collected, so
  // asking them to "complete payment" (and pointing that link at a billing
  // page with nothing owed) would be wrong. The account invite in step 6
  // already gets them into the app and on to the next onboarding step.
  // Also skipped when the dues ride on the conference invoice: there is nothing
  // to pay yet, and that invoice is the one that asks.
  if (app.applicant_email && !isPaidFirstBoothApplication && !duesOnConferenceInvoice) {
    await sendApplicationApprovedEmail(
      app.applicant_email,
      app.applicant_name,
      applicationType,
      stripeInvoiceUrl
    );
  }

  revalidateApplicationSurfaces();
  return { success: true, warning };
}

/**
 * Raise and send the first dues invoice for an org that is joining, not
 * renewing. Shared by approveApplication and by a merge into an existing org
 * that holds no membership, so a returning school is priced exactly like a new
 * one. Returns the Stripe hosted URL. A failure is not fatal to the approval,
 * but the caller has to show `error` to whoever pressed the button: until
 * 2026-12-01 it was only logged, and they were told it worked.
 */
async function invoiceFirstMembershipPeriod(
  orgId: string,
  applicantEmail: string | null,
  dueDate?: string
): Promise<{ payUrl: string; error?: string }> {
  try {
    // A brand-new org joining within the pre-renewal skip-stub window
    // isn't worth billing a small prorated stub for the dying cycle's
    // last few days — sign them up starting with the upcoming full cycle
    // at full price instead (mirrors the same case in
    // priceMembershipRenewalForOrg / priceProspectiveMembershipCents).
    const { cycle_start_month_day: cycleStartMonthDay, pre_renewal_skip_stub_days: skipStubDays } =
      await getRenewalConfig();
    const now = new Date();
    const withinSkipWindow = isWithinPreRenewalSkipWindow(now, cycleStartMonthDay, skipStubDays);

    const { billingPeriodStart, billingPeriodEnd } = withinSkipWindow
      ? await computeNewExpiresAt(nextCycleStartOnOrAfter(now, cycleStartMonthDay))
      : await computeNewExpiresAt(null);

    const invoiceOptions = withinSkipWindow
      ? { billingPeriodStart, billingPeriodEnd, dueDate }
      : { billingPeriodStart, billingPeriodEnd, applyProrationFromDate: now, dueDate };

    const invoice = await createProgramInvoice(orgId, invoiceOptions);

    // Finalize and send via Stripe. Use the pay link Stripe returns: one built
    // from the invoice id opens "Invoice not found" (Red River College got
    // exactly that in its approval email, 2026-10-30).
    const sent = await finalizeAndSendInvoice(invoice.id);
    if (sent.success && applicantEmail) await makeApplicantThePayer(invoice.id, applicantEmail);
    return { payUrl: sent.hostedInvoiceUrl ?? "", error: sent.success ? undefined : asSentence(sent.error) };
  } catch (err) {
    console.error("Invoice creation failed:", err);
    // Non-fatal — the org is in, and Revive & bill raises the invoice.
    return { payUrl: "", error: asSentence(err instanceof Error ? err.message : undefined) };
  }
}

/**
 * The approval email hands the applicant the pay link directly, so they are the
 * payer: put them on the org's Stripe customer for the receipt. The invoice is
 * already out by now, so a failure here must not read as a failed invoice.
 */
async function makeApplicantThePayer(invoiceId: string, email: string): Promise<void> {
  try {
    await setInvoicePayer(invoiceId, email);
  } catch (err) {
    console.error(`Could not put ${email} on invoice ${invoiceId} as the payer:`, err);
  }
}

/** An error message as a sentence, so another can follow it on screen. */
function asSentence(message: string | undefined): string {
  return `${(message || "unknown error").trim().replace(/\.+$/, "")}.`;
}

async function sendApplicationApprovedEmail(
  to: string,
  applicantName: string | null,
  applicationType: "member" | "partner",
  stripeInvoiceUrl: string
): Promise<void> {
  const paymentUrl = stripeInvoiceUrl || `${process.env.NEXT_PUBLIC_APP_URL || "https://websitedemo-khaki.vercel.app"}/org/billing`;
  const approvedContent = await applicationApprovedEmail(
    applicantName ?? "there",
    applicationType,
    paymentUrl
  );
  await sendEmail({
    to,
    subject: approvedContent.subject,
    html: approvedContent.html,
  });
}

// ─────────────────────────────────────────────────────────────────
// Merge Application Into Existing Organization (super admin only)
// ─────────────────────────────────────────────────────────────────
//
// Alternative to approveApplication for the case where the applicant is
// a duplicate of an org that already exists (same real org re-applying,
// a new contact at an existing member, etc). Instead of creating a new
// organization, links the application to the matched org, refreshes its
// profile with the freshly-submitted details, and grants the applicant
// login access. A pre-paid booth purchase attached to the application is
// still fulfilled, since that's honoring money already collected.
//
// Whether it bills depends on the matched org; mergeOutcome
// (lib/applications/duplicate-match.ts) decides, and the review screen prints
// the same answer before the press:
//
//   - Any live membership is already billed, so the merge never invoices it.
//   - One that holds NO membership — a former member that left before the
//     software, sitting on file as a Non-Member — is joining, so it gets the
//     same membership start, first invoice and approval email as
//     approveApplication. Red River College (2026-10) is the case: the merge
//     left it with a login and nothing to pay, and no other button could start
//     a membership from no status.
//   - A canceled one with no coverage left is coming back, so it goes through
//     Revive & bill (reviveMembershipToGrace): un-archived, moved to grace,
//     billed a full year, and the applicant gets the pay link. BMF and Coast
//     Mountain College (2026-11) were merged as "already billed" instead, and
//     got neither a membership nor an invoice.
//   - A member with no FTE on file is refused before anything is written,
//     rather than billed at the fallback price.

export async function mergeApplicationIntoOrganization(
  applicationId: string,
  targetOrgId: string
): Promise<{
  success: boolean;
  error?: string;
  /** Merged, but something still needs doing: the invoice failed. */
  warning?: string;
}> {
  const auth = await requireSuperAdmin();
  if (!auth.ok) return { success: false, error: auth.error };
  const userId = auth.ctx.userId;

  const db = createAdminClient();

  const { data: app } = await db
    .from("signup_applications")
    .select("*")
    .eq("id", applicationId)
    .single();

  if (!app) return { success: false, error: "Application not found" };
  if (app.status !== "pending_review") {
    return { success: false, error: `Cannot merge application in ${app.status} status` };
  }

  const appData = app.application_data as Record<string, unknown>;
  const orgName =
    (appData.organization_name as string) ||
    (appData.company_name as string);

  // Re-verify the target is actually a flagged duplicate for this
  // application server-side — never trust a client-supplied org id blindly.
  const duplicates = await findDuplicateOrganizations(db, {
    name: orgName,
    email: app.applicant_email,
    website: (appData.website as string) || null,
  });
  const target = duplicates.find((d) => d.id === targetOrgId);
  if (!target) {
    return {
      success: false,
      error: "That organization is no longer a recognized duplicate match for this application. Refresh and try again.",
    };
  }

  const applicationType = app.application_type as "member" | "partner";
  const isPaidFirstBoothApplication = Boolean(
    app.paid_at && app.paid_booth_entity_id && app.paid_conference_id
  );
  const outcome = mergeOutcome(target, {
    type: applicationType,
    prepaid: isPaidFirstBoothApplication,
  });
  if (outcome.kind === "blocked") {
    return { success: false, error: outcome.reason };
  }

  // 1. Refresh the existing org's profile with the application's
  // submitted details. Only fields the application actually provided are
  // touched — billing/system fields (Stripe id, membership status, slug,
  // tenant, etc) are never written by a merge.
  const profileUpdate: Record<string, unknown> = { updated_at: new Date().toISOString() };
  const setIfPresent = (key: string, value: unknown) => {
    if (typeof value === "string" && value.trim()) profileUpdate[key] = value;
  };
  setIfPresent("name", orgName);
  setIfPresent("website", appData.website as string);
  setIfPresent("city", appData.city as string);
  setIfPresent("province", appData.province as string);
  setIfPresent("phone", (appData.phone as string) || (appData.contact_phone as string));
  setIfPresent("street_address", appData.street_address as string);
  setIfPresent("postal_code", appData.postal_code as string);
  setIfPresent("primary_category", buildOrgCategoryString(appData) ?? "");
  setIfPresent("company_description", appData.company_description as string);
  setIfPresent("email", app.applicant_email as string);

  // A target with no membership is joining, and a canceled one with nothing
  // paid is coming back. Its type has to be set before the status transition
  // below: the RPC only mirrors a memberships row for a Member / Vendor Partner
  // org, and the invoice is priced off the type. (A canceled org kept as a
  // prospect is the one whose type is neither.)
  const startsMembership = target.membershipStatus === null;
  const revivesMembership = outcome.kind === "revives";
  if (startsMembership || revivesMembership) {
    profileUpdate.type = applicationType === "member" ? "Member" : "Vendor Partner";
  }
  // Archived and billed is hidden and owing. Revive & bill clears it itself.
  if (startsMembership && target.archivedAt) profileUpdate.archived_at = null;

  const { error: updateOrgError } = await db
    .from("organizations")
    .update(profileUpdate)
    .eq("id", targetOrgId);

  if (updateOrgError) {
    console.error("Failed to update organization during merge:", updateOrgError);
    return { success: false, error: `Failed to update organization: ${updateOrgError.message}` };
  }

  if (startsMembership) {
    const transitionMetadata = {
      application_id: applicationId,
      previous_type: target.type,
      ...(target.archivedAt ? { unarchived_from: target.archivedAt } : {}),
    };
    const applied = await transitionMembershipState(
      targetOrgId,
      "applied",
      "admin",
      userId,
      "Application merged into an existing organization with no membership",
      transitionMetadata
    );
    if (!applied.success) {
      return { success: false, error: `Failed to start membership: ${applied.error}` };
    }
    await transitionMembershipState(
      targetOrgId,
      "approved",
      "admin",
      userId,
      "Application approved by admin (merged into existing organization)",
      transitionMetadata
    );

    // The RPC creates the memberships row with a status and nothing else, but
    // the invoice below prices off that row's FTE, not the org's. Carry over
    // what the org already has on file, or a returning school with a known
    // FTE is billed at the fallback price.
    const { data: onFile } = await db
      .from("organizations")
      .select("fte, is_cancoll_member, cancoll_tier")
      .eq("id", targetOrgId)
      .single();
    if (onFile) {
      await mirrorFieldsToMembership(
        targetOrgId,
        {
          fte: onFile.fte,
          is_cancoll_member: onFile.is_cancoll_member ?? undefined,
          cancoll_tier: onFile.cancoll_tier,
        },
        { orgType: profileUpdate.type as string, source: "mergeApplicationIntoOrganization" }
      );
    }
  }

  // Set when this merge billed and the bill failed. The merge stands: the org is
  // back, and Revive & bill on its Renewals row raises the invoice.
  let invoiceError: string | undefined;
  let stripeInvoiceUrl = "";

  // Before the application is marked approved: if the org can't be brought
  // back, the merge stops here and can be pressed again. Also before step 6, so
  // the applicant isn't an admin yet when the invoice email goes to the admins:
  // theirs is the approval email, with the same pay link.
  if (revivesMembership) {
    const revived = await reviveMembershipToGrace(
      targetOrgId,
      `Returning applicant: application ${applicationId} merged into this organization`
    );
    if (!revived.movedToGrace) {
      return {
        success: false,
        error: `Failed to bring ${target.name} back: ${revived.error ?? "unknown error"}`,
      };
    }
    stripeInvoiceUrl = revived.invoiceUrl ?? "";
    if (!revived.success) {
      invoiceError = asSentence(revived.invoiceError);
    } else if (revived.invoiceId && app.applicant_email) {
      await makeApplicantThePayer(revived.invoiceId, app.applicant_email);
    }
  }

  // 2. Link the application to the existing org instead of a new one.
  await db
    .from("signup_applications")
    .update({
      organization_id: targetOrgId,
      status: "approved",
      reviewed_by: userId,
      reviewed_at: new Date().toISOString(),
      review_notes: `Merged into existing organization "${target.name}" (${targetOrgId}) by admin ${userId} — duplicate match on: ${target.matchReasons.join(", ")}. ${
        outcome.kind === "revives"
          ? `Org was canceled with no paid coverage, so it was moved to grace${invoiceError ? ", but its invoice failed" : " and billed"}.`
          : outcome.kind === "starts"
            ? "Org held no membership, so membership started and first invoice raised."
            : "No new invoice generated."
      }`,
      updated_at: new Date().toISOString(),
    })
    .eq("id", applicationId);

  await releaseDuplicateHold(
    applicationId,
    userId,
    `Merged into existing organization "${target.name}" (${targetOrgId})`
  );

  // A merge means this was never a new partner, so any board vote the cron
  // opened for it was asking the wrong question — withdraw it rather than
  // leave nine directors being reminded about a decision that no longer
  // exists. markVoteExecuted only touches carried votes, so it can't do this.
  await withdrawVoteForApplication(
    applicationId,
    userId,
    revivesMembership
      ? `Application merged into existing organization "${target.name}", which was canceled and has been brought back, so no new organization was approved.`
      : `Application merged into existing organization "${target.name}" — already an approved partner, so no board decision was required.`
  );

  // 3. Record/refresh the applicant as a known contact on the org.
  const knownPerson = await ensureKnownPerson({
    organizationId: targetOrgId,
    tenantId: "29300837-1d49-45b4-bd09-1c4525c409d1",
    name: app.applicant_name ?? orgName,
    email: app.applicant_email ?? null,
    title: (appData.contact_title as string) || null,
    workPhone: (appData.contact_phone as string) || (appData.phone as string) || null,
  });
  if (knownPerson.personId) {
    await upsertPersonContact({
      organizationId: targetOrgId,
      personId: knownPerson.personId,
      name: app.applicant_name ?? orgName,
      email: app.applicant_email ?? null,
      roleTitle: (appData.contact_title as string) || null,
      phone: (appData.contact_phone as string) || (appData.phone as string) || null,
      contactType: ["primary"],
    });
  }

  // 4. Ensure a Stripe customer exists — createStripeCustomer reuses the
  // org's existing stripe_customer_id when it already has one, so this is
  // a no-op in the common merge case.
  await createStripeCustomer(
    targetOrgId,
    (profileUpdate.name as string) || target.name,
    app.applicant_email ?? ""
  );

  // 5. Honor a pre-paid booth purchase carried on the application, if any.
  // This fulfills money already collected — not a new charge — so it runs
  // on every merge.
  if (isPaidFirstBoothApplication) {
    // Non-null: isPaidFirstBoothApplication already confirmed both are set.
    const paidBoothEntityId = app.paid_booth_entity_id!;
    const paidConferenceId = app.paid_conference_id!;
    try {
      const [{ data: booth }, { data: conference }] = await Promise.all([
        db.from("conference_entities").select("price_cents").eq("id", paidBoothEntityId).maybeSingle(),
        db.from("conference_instances").select("end_date").eq("id", paidConferenceId).maybeSingle(),
      ]);
      await db.rpc("mint_prospective_booth_purchase", {
        p_conference_id: paidConferenceId,
        p_organization_id: targetOrgId,
        p_booth_entity_id: paidBoothEntityId,
        p_price_cents: booth?.price_cents ?? 0,
        p_buyer: `application:${applicationId}`,
      });

      const { billingPeriodStart, billingPeriodEnd } = await computeNewExpiresAt(
        null,
        conference?.end_date ?? null
      );
      const activation = await activateMembershipRenewal({
        organizationId: targetOrgId,
        newExpiresAt: billingPeriodEnd,
        billingPeriodStart,
        triggeredBy: "conference_checkout",
        idempotencyKey: `prospective_booth_application:${applicationId}`,
        invoiceId: null,
        metadata: {
          application_id: applicationId,
          paid_amount_cents: app.paid_amount_cents,
          merged_into_organization_id: targetOrgId,
        },
      });
      if (!activation.success) {
        console.error(`mergeApplicationIntoOrganization: membership activation failed for org ${targetOrgId}: ${activation.error}`);
      }
    } catch (err) {
      console.error("Booth minting / membership activation failed for pre-paid merge application:", err);
      // Non-fatal — admin can reconcile manually; the org and payment record still exist.
    }
  } else if (startsMembership) {
    const invoiced = await invoiceFirstMembershipPeriod(targetOrgId, app.applicant_email);
    stripeInvoiceUrl = invoiced.payUrl;
    invoiceError = invoiced.error;
  }
  // Otherwise no invoice here: a returning org was billed above, and any other
  // already holds a membership, so a merge must not charge it again.

  // 6. Grant login access. Reuse an existing auth account for this email
  // if one already exists (common — the merged org's real admin likely
  // already has a login); otherwise create one, same as a normal approval.
  try {
    const attached = app.applicant_email
      ? await attachLoginToContact({
          orgId: targetOrgId,
          email: app.applicant_email,
          role: "org_admin",
          contactId: knownPerson.personId,
          displayName: app.applicant_name,
          ifAlreadyActive: "keep",
        })
      : null;

    if (attached && !attached.success) {
      console.error("Granting access failed during merge:", attached.error);
    } else if (attached) {
      // Only send an invite (set-password) link for a brand-new account —
      // an email that already had a login shouldn't get a surprise reset link.
      if (attached.isNewAccount) {
        const { data: resetData } = await db.auth.admin.generateLink({
          type: "recovery",
          email: app.applicant_email!,
        });
        if (resetData?.properties?.email_otp) {
          const inviteContent = await accountInviteEmail(
            app.applicant_name ?? "there",
            resetData.properties.email_otp,
            app.applicant_email!
          );
          await sendEmail({
            to: app.applicant_email!,
            subject: inviteContent.subject,
            html: inviteContent.html,
          });
        }
      }
    }
  } catch (err) {
    console.error("Grant access failed during merge:", err);
    // Non-fatal — admin can manually invite via People.
  }

  // 7. Approval email with the payment link, on the same terms as
  // approveApplication's step 7. Not when the invoice failed: it asks for
  // payment, and there is nothing to pay. Retrying the invoice emails every org
  // admin, and step 6 just made the applicant one.
  const billed = (startsMembership || revivesMembership) && !isPaidFirstBoothApplication;
  if (billed && !invoiceError && app.applicant_email) {
    await sendApplicationApprovedEmail(
      app.applicant_email,
      app.applicant_name,
      applicationType,
      stripeInvoiceUrl
    );
  }

  revalidateApplicationSurfaces();
  return {
    success: true,
    warning: invoiceError
      ? `Merged into ${target.name}, but the invoice failed: ${invoiceError} No approval email was sent. Retry with Revive & bill on their row in Renewals, which emails the invoice.`
      : undefined,
  };
}

// ─────────────────────────────────────────────────────────────────
// Reject Application (admin only)
// ─────────────────────────────────────────────────────────────────

export async function rejectApplication(
  applicationId: string,
  reason: string
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };
  const userId = auth.ctx.userId;

  const db = createAdminClient();

  const { data: app } = await db
    .from("signup_applications")
    .select("id, status, applicant_email, applicant_name, application_type")
    .eq("id", applicationId)
    .single();

  if (!app) return { success: false, error: "Application not found" };
  if (app.status !== "pending_review") {
    return { success: false, error: `Cannot reject application in ${app.status} status` };
  }

  // The status write is this function's first mutation, so making it conditional
  // turns it into the lock for free: two admins (or two tabs) racing the Reject
  // button cannot both get past it, and only the winner mails the applicant.
  const { data: claimed } = await db
    .from("signup_applications")
    .update({
      status: "rejected",
      rejection_reason: reason,
      reviewed_by: userId,
      reviewed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", applicationId)
    .eq("status", "pending_review")
    .select("id");

  if (!claimed || claimed.length === 0) {
    return { success: false, error: "This application was already resolved by someone else." };
  }

  // A rejected application is resolved, so its hold and ops alert must not
  // outlive it — and any open vote is moot.
  await releaseDuplicateHold(applicationId, userId, "Application rejected");
  await withdrawVoteForApplication(
    applicationId,
    userId,
    "Application rejected by staff before the vote closed."
  );

  // Send rejection email
  if (app.applicant_email) {
    const rejectedContent = await applicationRejectedEmail(
      app.applicant_name ?? "Applicant",
      app.application_type as "member" | "partner",
      reason
    );
    await sendEmail({
      to: app.applicant_email,
      subject: rejectedContent.subject,
      html: rejectedContent.html,
    });
  }

  revalidateApplicationSurfaces();
  return { success: true };
}

// ─────────────────────────────────────────────────────────────────
// Delete Application (super admin only)
// ─────────────────────────────────────────────────────────────────

const DELETABLE_STATUSES: readonly string[] = ["pending_verification", "pending_review"];

/**
 * Removes an application nobody will ever act on: spam, a test, a duplicate
 * sent from the wrong address. Unlike Reject, the applicant hears nothing.
 *
 * Only while it is still pending. An approved application is the record behind
 * an organization, and a rejected one is the record of a decision.
 *
 * Refuses once money or the board is involved. A paid application is a
 * payment to settle, and deleting one with a vote would cascade the vote and
 * its ballots away while the post stayed up in Circle. Reject withdraws a vote
 * properly, so that is where those go.
 */
export async function deletePendingApplication(
  applicationId: string
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireSuperAdmin();
  if (!auth.ok) return { success: false, error: auth.error };

  const db = createAdminClient();

  const [appRes, votesRes, paymentsRes] = await Promise.all([
    db
      .from("signup_applications")
      .select("id, status, application_type, applicant_name, applicant_email, application_data, created_at, paid_at")
      .eq("id", applicationId)
      .maybeSingle(),
    db.from("board_votes").select("id").eq("application_id", applicationId).limit(1),
    db
      .from("prospective_booth_payments")
      .select("id")
      .eq("linked_application_id", applicationId)
      .limit(1),
  ]);

  const app = appRes.data;
  if (!app) return { success: false, error: "Application not found" };
  if (!DELETABLE_STATUSES.includes(app.status)) {
    return { success: false, error: `Cannot delete application in ${app.status} status` };
  }

  // A failed lookup is not "no vote" or "no payment".
  if (votesRes.error || paymentsRes.error) {
    console.error("[deletePendingApplication] guard lookup failed", votesRes.error ?? paymentsRes.error);
    return { success: false, error: "Could not check this application for votes and payments. Nothing was deleted." };
  }
  if (app.paid_at || paymentsRes.data.length > 0) {
    return { success: false, error: "This applicant has paid. Settle the payment before removing the application." };
  }
  if (votesRes.data.length > 0) {
    return { success: false, error: "The board has a vote on this application. Reject it instead, which withdraws the vote." };
  }

  // Conditional, so an application verified or approved since the read above
  // is left alone, and a second press finds nothing to delete.
  const { data: deleted, error } = await db
    .from("signup_applications")
    .delete()
    .eq("id", applicationId)
    .eq("status", app.status)
    .is("paid_at", null)
    .select("id");

  if (error) {
    console.error("[deletePendingApplication]", error);
    return { success: false, error: "Failed to delete the application" };
  }
  if (!deleted || deleted.length === 0) {
    return { success: false, error: "This application changed while you were looking at it. Reload and check it." };
  }

  // After the delete, never before: releasing the hold on an application that
  // then failed to delete would let a board vote open on it. Resolved by key
  // because releaseDuplicateHold reads the row, which is gone.
  await resolveAlertsByRuleKey(duplicateHoldRuleKey(applicationId)).catch((err) =>
    console.error("[deletePendingApplication] alert resolve failed", err)
  );

  const data = (app.application_data ?? {}) as Record<string, unknown>;
  await logAuditEventSafe({
    action: "application_deleted",
    entityType: "signup_application",
    entityId: applicationId,
    actorId: auth.ctx.userId,
    details: {
      status: app.status,
      applicationType: app.application_type,
      applicantName: app.applicant_name,
      applicantEmail: app.applicant_email,
      organization: data.organization_name ?? data.company_name ?? null,
      submittedAt: app.created_at,
    },
  });

  revalidateApplicationSurfaces();
  return { success: true };
}

// ─────────────────────────────────────────────────────────────────
// Onboarding
// ─────────────────────────────────────────────────────────────────

export async function saveOnboardingStep(
  orgId: string,
  step: number,
  data: Record<string, unknown>
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireAuthenticated();
  if (!auth.ok) return { success: false, error: auth.error };
  const { userId } = auth.ctx;
  const isAdmin = isGlobalAdmin(auth.ctx.globalRole);
  const isOrgAdmin = canManageOrganization(auth.ctx, orgId);

  if (!isAdmin && !isOrgAdmin) {
    return { success: false, error: "Only org admins can edit onboarding data" };
  }

  const db = createAdminClient();

  // Save step-specific data to organization
  // Steps map to specific org fields
  switch (step) {
    case 1: // Public profile
      await db
        .from("organizations")
        .update({
          logo_url: (data.logo_url as string) || undefined,
          company_description: (data.company_description as string) || undefined,
          street_address: (data.street_address as string) || undefined,
          city: (data.city as string) || undefined,
          province: (data.province as string) || undefined,
          postal_code: (data.postal_code as string) || undefined,
          email: (data.email as string) || undefined,
          phone: (data.phone as string) || undefined,
          website: (data.website as string) || undefined,
          onboarding_step: Math.max(step, 1),
          updated_at: new Date().toISOString(),
        })
        .eq("id", orgId);
      break;

    case 2: // Private profile
      await db
        .from("organizations")
        .update({
          metadata: JSON.parse(JSON.stringify(data)),
          onboarding_step: Math.max(step, 2),
          updated_at: new Date().toISOString(),
        })
        .eq("id", orgId);
      break;

    case 3: // Admin account setup — profile data
      if (userId) {
        await db
          .from("profiles")
          .update({
            display_name: (data.display_name as string) || undefined,
            updated_at: new Date().toISOString(),
          })
          .eq("id", userId);
      }
      await db
        .from("organizations")
        .update({
          onboarding_step: Math.max(step, 3),
          updated_at: new Date().toISOString(),
        })
        .eq("id", orgId);
      break;

    case 4: {
      // Members: purchasing profile. The wizard only collects a subset of
      // procurement_info — the profile editor owns the rest (category_buyers,
      // store_services, structured key_dates). Merge rather than replace, or
      // re-running onboarding silently wipes everything the editor wrote.
      const { data: current } = await db
        .from("organizations")
        .select("procurement_info")
        .eq("id", orgId)
        .maybeSingle();
      const existing = (current?.procurement_info as Record<string, unknown> | null) ?? {};
      const incoming = JSON.parse(JSON.stringify(data)) as Record<string, unknown>;
      const merged = {
        ...existing,
        ...incoming,
        buying_cycle: {
          ...((existing.buying_cycle as Record<string, unknown> | undefined) ?? {}),
          ...((incoming.buying_cycle as Record<string, unknown> | undefined) ?? {}),
        },
      };

      await db
        .from("organizations")
        .update({
          procurement_info: JSON.parse(JSON.stringify(merged)),
          onboarding_step: Math.max(step, 4),
          updated_at: new Date().toISOString(),
        })
        .eq("id", orgId);
      break;
    }

    case 5: // Partners: sales profile
      await db
        .from("organizations")
        .update({
          metadata: JSON.parse(JSON.stringify(data)),
          onboarding_step: Math.max(step, 5),
          updated_at: new Date().toISOString(),
        })
        .eq("id", orgId);
      break;

    default:
      return { success: false, error: `Invalid onboarding step: ${step}` };
  }

  return { success: true };
}

export async function completeOnboarding(
  orgId: string
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireAuthenticated();
  if (!auth.ok) return { success: false, error: auth.error };
  const { userId } = auth.ctx;

  const db = createAdminClient();

  // Check org status
  const { data: org } = await db
    .from("organizations")
    .select("id, membership_status, onboarding_completed_at")
    .eq("id", orgId)
    .single();

  if (!org) return { success: false, error: "Organization not found" };

  if (org.onboarding_completed_at) {
    return { success: true }; // Already completed
  }

  // Check that invoice is paid (Stripe or out-of-band)
  const { data: paidInvoice } = await db
    .from("invoices")
    .select("id")
    .eq("organization_id", orgId)
    .eq("status", "paid")
    .limit(1)
    .maybeSingle();

  if (!paidInvoice) {
    // Allow admin override
    const isAdmin = isGlobalAdmin(auth.ctx.globalRole);
    if (!isAdmin) {
      return { success: false, error: "Payment must be completed before finishing onboarding." };
    }
  }

  // Transition: approved → active
  if (org.membership_status === "approved") {
    await transitionMembershipState(
      orgId,
      "active",
      "user",
      userId,
      "Onboarding completed"
    );
  }

  // Mark onboarding complete
  await db
    .from("organizations")
    .update({
      onboarding_completed_at: new Date().toISOString(),
      onboarding_reset_required: false,
      updated_at: new Date().toISOString(),
    })
    .eq("id", orgId);

  // Enqueue Circle account link + tag sync (non-blocking — must not fail onboarding)
  // Reads circle_cutover_enabled flag internally; no-ops if Circle is not configured.
  void (async () => {
    try {
      // Look up the primary contact for this org (match by org_id since contacts
      // don't have user_id — find the primary contact of the org)
      const { data: contact } = await db
        .from("contacts")
        .select("id, email, name, organization_id")
        .eq("organization_id", orgId)
        .contains("contact_type", ["primary"])
        .limit(1)
        .maybeSingle();

      if (!contact?.email) return;

      // Fetch org's Circle tag ID + type (type decides which shared access
      // group this contact belongs in)
      const { data: orgRow } = await db
        .from("organizations")
        .select("circle_tag_id, type")
        .eq("id", orgId)
        .single();

      await enqueueCircleSync({
        operation: "link_member",
        entityType: "contact",
        entityId: contact.id,
        payload: { email: contact.email, name: contact.name ?? contact.email },
        orgId,
        idempotencyKey: `onboarding-link-${contact.id}`,
      });

      // Access group. The approved → active transition above queues this for
      // the whole org, but only when the transition actually fires — an org
      // already active when onboarding completes (a partner who paid first)
      // took neither path, so its primary contact landed in Circle carrying
      // the org tag and no group. Stable key, so the two paths can't
      // double-queue when both apply.
      const groupIds = getAccessGroupIds();
      const isPartner = orgRow?.type?.toLowerCase().includes("partner") ?? false;
      const groupId = isPartner ? groupIds.partner : groupIds.member;

      if (groupId) {
        await enqueueCircleSync({
          operation: "add_to_access_group",
          entityType: "contact",
          entityId: contact.id,
          payload: { groupId, email: contact.email },
          orgId,
          idempotencyKey: `onboarding-access-${contact.id}-${groupId}`,
        });
      }

      if (orgRow?.circle_tag_id) {
        await enqueueCircleSync({
          operation: "add_tag",
          entityType: "contact",
          entityId: contact.id,
          payload: { tagId: Number(orgRow.circle_tag_id), email: contact.email },
          orgId,
          idempotencyKey: `onboarding-tag-${contact.id}-${orgRow.circle_tag_id}`,
        });
      }
    } catch (err) {
      console.error("[completeOnboarding] Circle enqueue failed (non-fatal):", err instanceof Error ? err.message : err);
    }
  })();

  return { success: true };
}

// ─────────────────────────────────────────────────────────────────
// Resend Invite / Payment Link (admin only)
// ─────────────────────────────────────────────────────────────────

export async function resendApplicationInvite(
  applicationId: string
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };

  const db = createAdminClient();

  const { data: app } = await db
    .from("signup_applications")
    .select("id, applicant_name, applicant_email, application_type, organization_id, status, paid_at, paid_booth_entity_id, paid_conference_id")
    .eq("id", applicationId)
    .single();

  if (!app) return { success: false, error: "Application not found" };
  if (app.status !== "approved") {
    return { success: false, error: "Can only resend for approved applications" };
  }
  if (!app.applicant_email) {
    return { success: false, error: "No email on file for this applicant" };
  }

  // Same pay-first booth check as approveApplication — dues already
  // collected, so there's no payment link to resend.
  const isPaidFirstBoothApplication = Boolean(
    app.paid_at && app.paid_booth_entity_id && app.paid_conference_id
  );

  let sentInvite = false;
  let sentPayment = false;

  let paidBoothLabel: string | null = null;
  let paidConferenceLabel: string | null = null;
  if (isPaidFirstBoothApplication) {
    const [{ data: booth }, { data: conference }] = await Promise.all([
      db.from("conference_entities").select("name, kind").eq("id", app.paid_booth_entity_id!).maybeSingle(),
      db.from("conference_instances").select("name").eq("id", app.paid_conference_id!).maybeSingle(),
    ]);
    paidBoothLabel = booth?.name ? (booth.kind === "booth" ? `Booth ${booth.name}` : booth.name) : null;
    paidConferenceLabel = conference?.name ?? null;
  }

  // Resend account invite (password reset link)
  try {
    const { data: resetData } = await db.auth.admin.generateLink({
      type: "recovery",
      email: app.applicant_email,
    });
    if (resetData?.properties?.email_otp) {
      const inviteContent = isPaidFirstBoothApplication
        ? await paidBoothWelcomeEmail(
            app.applicant_name ?? "there",
            resetData.properties.email_otp,
            app.applicant_email,
            paidBoothLabel,
            paidConferenceLabel
          )
        : await accountInviteEmail(
            app.applicant_name ?? "there",
            resetData.properties.email_otp,
            app.applicant_email
          );
      await sendEmail({
        to: app.applicant_email,
        subject: inviteContent.subject,
        html: inviteContent.html,
      });
      sentInvite = true;
    }
  } catch (err) {
    console.error("Resend invite failed:", err);
  }

  // Resend payment link
  if (app.organization_id && !isPaidFirstBoothApplication) {
    try {
      const { data: invoice } = await db
        .from("invoices")
        .select("id, hosted_invoice_url, status")
        .eq("organization_id", app.organization_id)
        .in("status", Array.from(UNPAID_INVOICE_STATUSES))
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!invoice) {
        // Nothing outstanding — skip the payment nudge entirely. This used to
        // fall through to the billing page whenever the lookup missed, which
        // meant an org that had already PAID got a "[Reminder] complete your
        // payment" email every time an admin resent their invite. The lookup
        // misses for paid orgs by design, so the fallback fired precisely in
        // the case where it was most wrong. The invite still goes out above.
        return { success: sentInvite, error: sentInvite ? undefined : "Failed to send invite" };
      }

      // The pay link Stripe issued, stored at finalize. Never build one from
      // the invoice id — that URL opens Stripe's "Invoice not found".
      const paymentUrl = invoice.hosted_invoice_url
        ? invoice.hosted_invoice_url
        : `${process.env.NEXT_PUBLIC_APP_URL || "https://websitedemo-khaki.vercel.app"}/org/billing`;

      const approvedContent = await applicationApprovedEmail(
        app.applicant_name ?? "there",
        app.application_type as "member" | "partner",
        paymentUrl
      );
      await sendEmail({
        to: app.applicant_email,
        subject: `[Reminder] ${approvedContent.subject}`,
        html: approvedContent.html,
      });
      sentPayment = true;
    } catch (err) {
      console.error("Resend payment link failed:", err);
    }
  }

  if (!sentInvite && !sentPayment) {
    return { success: false, error: "Failed to send both invite and payment link" };
  }

  return { success: true };
}

export async function resetOnboardingForNewOrgAdmin(
  orgId: string,
  actorId: string,
  reason: "org_admin_changed" | "manual_admin_reset"
): Promise<{ success: boolean; error?: string }> {
  const db = createAdminClient();

  await db
    .from("organizations")
    .update({
      onboarding_reset_required: true,
      onboarding_reset_reason: reason,
      onboarding_step: 3, // Reset to admin account setup step
      updated_at: new Date().toISOString(),
    })
    .eq("id", orgId);

  return { success: true };
}
