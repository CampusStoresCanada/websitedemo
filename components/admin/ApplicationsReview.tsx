"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  approveApplication,
  rejectApplication,
  fastTrackApplicationVerification,
  mergeApplicationIntoOrganization,
  clearApplicationDuplicateHold,
  deletePendingApplication,
} from "@/lib/actions/applications";
import { updateField } from "@/lib/actions/update-field";
import type { MergeTarget } from "@/lib/actions/applications";
import { mergeOutcome, type MergeOutcome } from "@/lib/applications/duplicate-match";
import { parseUTC } from "@/lib/utils";
import { BoardVoteStatus, type BoardVoteSummary } from "@/components/admin/BoardVoteStatus";
import type { Json } from "@/lib/database.types";

interface Application {
  id: string;
  status: string;
  application_type: string;
  applicant_name: string | null;
  applicant_email: string | null;
  application_data: Json;
  verified_at: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  rejection_reason: string | null;
  created_at: string | null;
  paid_at: string | null;
  paid_amount_cents: number | null;
  paid_for: string | null;
  paid_booth_entity_id: string | null;
  paid_conference_id: string | null;
  duplicate_hold_at: string | null;
  duplicate_matches: Json;
  duplicate_cleared_at: string | null;
}

/** Held while screening found matches and no admin has cleared them yet. */
function isOnDuplicateHold(app: Application): boolean {
  return Boolean(app.duplicate_hold_at && !app.duplicate_cleared_at);
}

/**
 * The match snapshot stored at screening time. Read defensively — it is
 * historical JSON, not a live join, and its shape may predate later changes.
 */
function heldMatches(app: Application): Array<{ name?: string; matchReasons?: string[] }> {
  return Array.isArray(app.duplicate_matches)
    ? (app.duplicate_matches as Array<{ name?: string; matchReasons?: string[] }>)
    : [];
}

function formatCentsDisplay(cents: number): string {
  return (cents / 100).toLocaleString("en-CA", { style: "currency", currency: "CAD" });
}

/** What pressing Merge does about money, from the same answer the merge acts on. */
function describeMergeBilling(
  outcome: Exclude<MergeOutcome, { kind: "blocked" }>,
  match: MergeTarget,
  app: Application
): string {
  const applicant = app.applicant_name || "the applicant";
  const program = app.application_type === "partner" ? "Vendor Partner" : "Member";
  switch (outcome.kind) {
    case "no_invoice":
      return `No invoice: ${match.name} already holds a membership (${match.membershipStatus}).`;
    case "paid_through":
      return `No invoice: ${match.name} is canceled but paid through ${outcome.through}. It stays canceled${match.archivedAt ? " and archived" : ""}.`;
    case "settles_payment":
      return `No invoice: ${applicant} already paid, and that payment is applied to ${match.name}.`;
    case "starts":
      return `Sends an invoice: ${match.name} holds no membership, so this makes it a ${program}, raises its first invoice and emails ${applicant} the approval with the pay link.`;
    case "revives":
      return `Sends an invoice: ${match.name} is canceled with no paid coverage, so this ${match.archivedAt ? "un-archives it, " : ""}moves it to grace as a ${program}, bills this year's dues in full (no proration) and emails ${applicant} the approval with the pay link.`;
  }
}

const STATUS_BADGES: Record<string, { label: string; className: string }> = {
  pending_verification: {
    label: "Pending Verification",
    className: "bg-yellow-100 text-yellow-800",
  },
  pending_review: {
    label: "Pending Review",
    className: "bg-blue-100 text-blue-800",
  },
  approved: {
    label: "Approved",
    className: "bg-green-100 text-green-800",
  },
  rejected: {
    label: "Rejected",
    className: "bg-red-100 text-red-800",
  },
};

export function ApplicationsReview({
  initialApplications,
  isSuperAdmin = false,
  voteSummaries = {},
}: {
  initialApplications: Application[];
  isSuperAdmin?: boolean;
  /** Board-vote standing keyed by application id. Empty for member applications. */
  voteSummaries?: Record<string, BoardVoteSummary>;
}) {
  const router = useRouter();
  const [applications, setApplications] = useState(initialApplications);
  const [filterType, setFilterType] = useState<"all" | "member" | "partner">("all");
  const [filterStatus, setFilterStatus] = useState<string>("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Per application: blank means the usual 30 days. Set only when CSC agreed
  // later terms (Kivuto, 2026-11: dues due January 1).
  const [invoiceDueDates, setInvoiceDueDates] = useState<Record<string, string>>({});
  // Per application: dues go on the partner's conference invoice, so approval
  // sends no dues invoice of its own.
  const [duesOnConference, setDuesOnConference] = useState<Record<string, boolean>>({});
  // Per member application: the Student FTE their dues are priced on. The
  // application form does not ask for it.
  const [memberFtes, setMemberFtes] = useState<Record<string, string>>({});
  // Per application: the admin said "this is a new org" past the duplicate
  // warning and was then asked for the FTE, so the next press need not ask again.
  const [confirmedNewOrg, setConfirmedNewOrg] = useState<Record<string, boolean>>({});
  // Per application: why the approval stopped to ask for the FTE, shown beside
  // the field rather than in the banner above the list.
  const [fteAsks, setFteAsks] = useState<Record<string, string>>({});
  const [duplicateWarning, setDuplicateWarning] = useState<{
    id: string;
    matches: MergeTarget[];
  } | null>(null);
  const [fastTrackConfirmId, setFastTrackConfirmId] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [clearHoldNote, setClearHoldNote] = useState("");

  async function handleClearHold(id: string) {
    setError(null);
    setActionLoading(id);

    const result = await clearApplicationDuplicateHold(id, clearHoldNote);

    setActionLoading(null);

    if (!result.success) {
      setError(result.error || "Failed to clear the duplicate hold");
      return;
    }

    setClearHoldNote("");
    setApplications((prev) =>
      prev.map((a) =>
        a.id === id ? { ...a, duplicate_cleared_at: new Date().toISOString() } : a
      )
    );
    router.refresh();
  }

  const filtered = applications.filter((app) => {
    if (filterType !== "all" && app.application_type !== filterType) return false;
    if (filterStatus !== "all" && app.status !== filterStatus) return false;
    return true;
  });

  const pendingCount = applications.filter(
    (a) => a.status === "pending_review"
  ).length;

  async function handleApprove(id: string, confirmDuplicates = false) {
    setError(null);
    setActionLoading(id);

    setFteAsks((prev) => ({ ...prev, [id]: "" }));

    const invoiceDueDate = invoiceDueDates[id] || undefined;
    const fteText = memberFtes[id]?.trim();
    const confirmed = confirmDuplicates || confirmedNewOrg[id] === true;
    const result = await approveApplication(id, {
      confirmDuplicates: confirmed,
      invoiceDueDate,
      duesOnConferenceInvoice: duesOnConference[id] === true,
      fte: fteText ? Number(fteText) : undefined,
    });

    setActionLoading(null);

    if (!result.success) {
      if (result.duplicates && result.duplicates.length > 0) {
        setDuplicateWarning({ id, matches: result.duplicates });
        return;
      }
      if (result.needsFte) {
        // Back to the approve row, where the FTE is entered.
        if (confirmed) setConfirmedNewOrg((prev) => ({ ...prev, [id]: true }));
        setDuplicateWarning(null);
        setFteAsks((prev) => ({ ...prev, [id]: result.error ?? "Enter their Student FTE, then approve." }));
        return;
      }
      setError(result.error || "Failed to approve");
      return;
    }

    // Update local state
    if (result.warning) setError(result.warning);
    setDuplicateWarning(null);
    setApplications((prev) =>
      prev.map((a) => (a.id === id ? { ...a, status: "approved" } : a))
    );
    setExpandedId(null);
    router.refresh();
  }

  async function handleReject(id: string) {
    if (!rejectReason.trim()) {
      setError("Please provide a reason for rejection.");
      return;
    }

    setError(null);
    setActionLoading(id);

    const result = await rejectApplication(id, rejectReason.trim());

    setActionLoading(null);

    if (!result.success) {
      setError(result.error || "Failed to reject");
      return;
    }

    setApplications((prev) =>
      prev.map((a) =>
        a.id === id
          ? { ...a, status: "rejected", rejection_reason: rejectReason.trim() }
          : a
      )
    );
    setRejectingId(null);
    setRejectReason("");
    setExpandedId(null);
    router.refresh();
  }

  async function handleFastTrack(id: string) {
    setError(null);
    setActionLoading(id);

    const result = await fastTrackApplicationVerification(id);

    setActionLoading(null);

    if (!result.success) {
      setError(result.error || "Failed to fast-track verification");
      return;
    }

    setApplications((prev) =>
      prev.map((a) => (a.id === id ? { ...a, status: "pending_review" } : a))
    );
    setFastTrackConfirmId(null);
    router.refresh();
  }

  async function handleDelete(id: string) {
    setError(null);
    setActionLoading(id);

    const result = await deletePendingApplication(id);

    setActionLoading(null);

    if (!result.success) {
      setError(result.error || "Failed to delete the application");
      return;
    }

    setApplications((prev) => prev.filter((a) => a.id !== id));
    setDeleteConfirmId(null);
    setExpandedId(null);
    router.refresh();
  }

  // A member is priced on its FTE, and a school back after years often has none.
  // Saved through the same write as the org page's FTE, then the card re-reads
  // it and the merge opens. Asked here because an archived org has no page.
  async function handleSaveFte(id: string, match: MergeTarget, fte: number) {
    setError(null);
    setActionLoading(id);

    const result = await updateField({
      table: "organizations",
      column: "fte",
      entityId: match.id,
      newValue: fte,
      entityDisplayName: match.name,
      pageHref: "/admin/applications",
    });

    setActionLoading(null);

    if (!result.success) {
      setError(result.error || "Failed to save the FTE");
      return;
    }

    setDuplicateWarning((prev) =>
      prev && {
        ...prev,
        matches: prev.matches.map((m) => (m.id === match.id ? { ...m, fte } : m)),
      }
    );
  }

  async function handleMerge(id: string, targetOrgId: string) {
    setError(null);
    setActionLoading(id);

    const result = await mergeApplicationIntoOrganization(id, targetOrgId);

    setActionLoading(null);

    if (!result.success) {
      setError(result.error || "Failed to merge into organization");
      return;
    }

    if (result.warning) setError(result.warning);
    setDuplicateWarning(null);
    setApplications((prev) =>
      prev.map((a) => (a.id === id ? { ...a, status: "approved" } : a))
    );
    setExpandedId(null);
    router.refresh();
  }

  return (
    <div className="space-y-4">
      {/* Filters */}
      <div className="flex items-center gap-4 flex-wrap">
        <div className="flex items-center gap-2">
          <label className="text-sm font-medium text-gray-700">Type:</label>
          <select
            value={filterType}
            onChange={(e) => setFilterType(e.target.value as typeof filterType)}
            className="px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-accent/20 focus:border-accent"
          >
            <option value="all">All</option>
            <option value="member">Members</option>
            <option value="partner">Partners</option>
          </select>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-sm font-medium text-gray-700">Status:</label>
          <select
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value)}
            className="px-3 py-1.5 border border-gray-300 rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-accent/20 focus:border-accent"
          >
            <option value="all">All</option>
            <option value="pending_verification">Pending Verification</option>
            <option value="pending_review">Pending Review</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
          </select>
        </div>
        {pendingCount > 0 && (
          <span className="text-sm text-accent bg-blue-50 px-2.5 py-1 rounded-full font-medium">
            {pendingCount} awaiting review
          </span>
        )}
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* Applications list */}
      {filtered.length === 0 ? (
        <div className="text-center py-12 text-sm text-gray-500">
          No applications match the current filters.
        </div>
      ) : (
        <div className="border border-gray-200 rounded-xl overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200">
                <th className="text-left px-4 py-3 font-medium text-gray-700">
                  Applicant
                </th>
                <th className="text-left px-4 py-3 font-medium text-gray-700">
                  Type
                </th>
                <th className="text-left px-4 py-3 font-medium text-gray-700">
                  Organization
                </th>
                <th className="text-left px-4 py-3 font-medium text-gray-700">
                  Status
                </th>
                <th className="text-left px-4 py-3 font-medium text-gray-700">
                  Date
                </th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {filtered.map((app) => {
                const data = (app.application_data as Record<string, unknown>) || {};
                const orgName =
                  (data.organization_name as string) ||
                  (data.company_name as string) ||
                  "\u2014";
                const isExpanded = expandedId === app.id;
                const badge = STATUS_BADGES[app.status] || {
                  label: app.status,
                  className: "bg-gray-100 text-gray-700",
                };

                return (
                  <tr
                    key={app.id}
                    className="group"
                  >
                    <td className="px-4 py-3" colSpan={isExpanded ? 6 : 1}>
                      {isExpanded ? (
                        <ExpandedView
                          app={app}
                          orgName={orgName}
                          badge={badge}
                          actionLoading={actionLoading}
                          rejectingId={rejectingId}
                          rejectReason={rejectReason}
                          duplicateWarning={
                            duplicateWarning?.id === app.id ? duplicateWarning.matches : null
                          }
                          isFastTrackConfirming={fastTrackConfirmId === app.id}
                          isSuperAdmin={isSuperAdmin}
                          boardVote={voteSummaries[app.id] ?? null}
                          invoiceDueDate={invoiceDueDates[app.id] ?? ""}
                          onInvoiceDueDateChange={(v) =>
                            setInvoiceDueDates((prev) => ({ ...prev, [app.id]: v }))
                          }
                          duesOnConference={duesOnConference[app.id] === true}
                          onDuesOnConferenceChange={(v) =>
                            setDuesOnConference((prev) => ({ ...prev, [app.id]: v }))
                          }
                          memberFte={memberFtes[app.id] ?? ""}
                          onMemberFteChange={(v) =>
                            setMemberFtes((prev) => ({ ...prev, [app.id]: v }))
                          }
                          fteAsk={fteAsks[app.id] || null}
                          onApprove={() => handleApprove(app.id)}
                          onConfirmApproveAnyway={() => handleApprove(app.id, true)}
                          onCancelDuplicateWarning={() => setDuplicateWarning(null)}
                          onMerge={(targetOrgId) => handleMerge(app.id, targetOrgId)}
                          onSaveFte={(match, fte) => handleSaveFte(app.id, match, fte)}
                          onStartReject={() => setRejectingId(app.id)}
                          onCancelReject={() => {
                            setRejectingId(null);
                            setRejectReason("");
                          }}
                          onReject={() => handleReject(app.id)}
                          onRejectReasonChange={setRejectReason}
                          onStartFastTrack={() => setFastTrackConfirmId(app.id)}
                          onCancelFastTrack={() => setFastTrackConfirmId(null)}
                          onConfirmFastTrack={() => handleFastTrack(app.id)}
                          isDeleteConfirming={deleteConfirmId === app.id}
                          onStartDelete={() => setDeleteConfirmId(app.id)}
                          onCancelDelete={() => setDeleteConfirmId(null)}
                          onConfirmDelete={() => handleDelete(app.id)}
                          clearHoldNote={clearHoldNote}
                          onClearHoldNoteChange={setClearHoldNote}
                          onClearHold={() => handleClearHold(app.id)}
                          onCollapse={() => {
                            setExpandedId(null);
                            setDuplicateWarning(null);
                            setFastTrackConfirmId(null);
                            setDeleteConfirmId(null);
                            setClearHoldNote("");
                          }}
                        />
                      ) : (
                        <div>
                          <p className="font-medium text-gray-900">
                            {app.applicant_name || "\u2014"}
                          </p>
                          <p className="text-xs text-gray-500">
                            {app.applicant_email}
                          </p>
                        </div>
                      )}
                    </td>
                    {!isExpanded && (
                      <>
                        <td className="px-4 py-3 capitalize text-gray-700">
                          {app.application_type}
                        </td>
                        <td className="px-4 py-3 text-gray-700">{orgName}</td>
                        <td className="px-4 py-3">
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                          {app.paid_at ? (
                            <span
                              className="ml-1.5 inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-emerald-100 text-emerald-800"
                              title={`Paid ${app.paid_amount_cents != null ? formatCentsDisplay(app.paid_amount_cents) : ""} for ${app.paid_for ?? "booth"} before applying`}
                            >
                              PAID{app.paid_amount_cents != null ? ` — ${formatCentsDisplay(app.paid_amount_cents)}` : ""}
                            </span>
                          ) : null}
                          {isOnDuplicateHold(app) ? (
                            <span
                              className="ml-1.5 inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-900"
                              title="Possible duplicate — no board vote will open and Butler will post nothing until an admin resolves it"
                            >
                              ON HOLD — POSSIBLE DUPLICATE
                            </span>
                          ) : null}
                        </td>
                        <td className="px-4 py-3 text-gray-500 text-xs">
                          {app.created_at
                            ? parseUTC(app.created_at).toLocaleDateString(
                                "en-CA"
                              )
                            : "\u2014"}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <button
                            onClick={() => setExpandedId(app.id)}
                            className="text-xs text-accent hover:text-accent font-medium"
                          >
                            View
                          </button>
                        </td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// -----------------------------------------------------------------
// Expanded detail view for a single application
// -----------------------------------------------------------------

function ExpandedView({
  app,
  orgName,
  badge,
  actionLoading,
  rejectingId,
  rejectReason,
  duplicateWarning,
  isFastTrackConfirming,
  isSuperAdmin,
  boardVote,
  invoiceDueDate,
  onInvoiceDueDateChange,
  duesOnConference,
  onDuesOnConferenceChange,
  memberFte,
  onMemberFteChange,
  fteAsk,
  onApprove,
  onConfirmApproveAnyway,
  onCancelDuplicateWarning,
  onMerge,
  onSaveFte,
  onStartReject,
  onCancelReject,
  onReject,
  onRejectReasonChange,
  onStartFastTrack,
  onCancelFastTrack,
  onConfirmFastTrack,
  isDeleteConfirming,
  onStartDelete,
  onCancelDelete,
  onConfirmDelete,
  onCollapse,
  clearHoldNote,
  onClearHoldNoteChange,
  onClearHold,
}: {
  app: Application;
  orgName: string;
  badge: { label: string; className: string };
  actionLoading: string | null;
  rejectingId: string | null;
  rejectReason: string;
  duplicateWarning: MergeTarget[] | null;
  isFastTrackConfirming: boolean;
  isSuperAdmin: boolean;
  boardVote: BoardVoteSummary | null;
  invoiceDueDate: string;
  onInvoiceDueDateChange: (v: string) => void;
  duesOnConference: boolean;
  onDuesOnConferenceChange: (v: boolean) => void;
  memberFte: string;
  onMemberFteChange: (v: string) => void;
  /** Set when the approval stopped to ask for the FTE: what to tell the admin. */
  fteAsk: string | null;
  onApprove: () => void;
  onConfirmApproveAnyway: () => void;
  onCancelDuplicateWarning: () => void;
  onMerge: (targetOrgId: string) => void;
  onSaveFte: (match: MergeTarget, fte: number) => void;
  onStartReject: () => void;
  onCancelReject: () => void;
  onReject: () => void;
  onRejectReasonChange: (v: string) => void;
  onStartFastTrack: () => void;
  onCancelFastTrack: () => void;
  onConfirmFastTrack: () => void;
  isDeleteConfirming: boolean;
  onStartDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
  onCollapse: () => void;
  clearHoldNote: string;
  onClearHoldNoteChange: (v: string) => void;
  onClearHold: () => void;
}) {
  const data = (app.application_data as Record<string, unknown>) || {};
  const isLoading = actionLoading === app.id;
  const isRejecting = rejectingId === app.id;
  const canAct = app.status === "pending_review";
  // A paid application or one the board is voting on is not clutter. The action
  // refuses both; this only decides whether to offer the button.
  const canDelete =
    isSuperAdmin &&
    (app.status === "pending_review" || app.status === "pending_verification") &&
    !app.paid_at &&
    !boardVote;
  const paidFirst = Boolean(app.paid_at && app.paid_booth_entity_id && app.paid_conference_id);
  const onDuplicateHold = isOnDuplicateHold(app);
  const holdMatches = heldMatches(app);

  const fields = Object.entries(data).map(([key, value]) => ({
    label: key.replace(/_/g, " ").replace(/\b\w/g, (l) => l.toUpperCase()),
    value: Array.isArray(value) ? value.join(", ") : String(value ?? "\u2014"),
  }));

  return (
    <div className="py-4 space-y-4">
      {/* Header */}
      <div className="flex items-start justify-between">
        <div>
          <h3 className="text-lg font-semibold text-gray-900">
            {app.applicant_name || "Unknown Applicant"}
          </h3>
          <p className="text-sm text-gray-500">{app.applicant_email}</p>
          <div className="flex items-center gap-2 mt-1">
            <span className="capitalize text-xs text-gray-600 bg-gray-100 px-2 py-0.5 rounded-full">
              {app.application_type}
            </span>
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${badge.className}`}
            >
              {badge.label}
            </span>
          </div>
        </div>
        <button
          onClick={onCollapse}
          className="text-sm text-gray-500 hover:text-gray-700"
        >
          ✕ Close
        </button>
      </div>

      {/* Organization */}
      <div className="p-3 bg-gray-50 rounded-lg">
        <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
          Organization
        </p>
        <p className="font-medium text-gray-900">{orgName}</p>
      </div>

      {/* Application data */}
      <div className="grid grid-cols-2 gap-x-6 gap-y-3">
        {fields.map((f) => (
          <div key={f.label}>
            <p className="text-xs font-medium text-gray-500">{f.label}</p>
            <p className="text-sm text-gray-900">{f.value}</p>
          </div>
        ))}
      </div>

      {/* Timestamps */}
      <div className="flex items-center gap-6 text-xs text-gray-500">
        <span>
          Submitted:{" "}
          {app.created_at
            ? parseUTC(app.created_at).toLocaleString("en-CA")
            : "\u2014"}
        </span>
        {app.verified_at && (
          <span>
            Verified:{" "}
            {parseUTC(app.verified_at).toLocaleString("en-CA")}
          </span>
        )}
        {app.reviewed_at && (
          <span>
            Reviewed:{" "}
            {parseUTC(app.reviewed_at).toLocaleString("en-CA")}
          </span>
        )}
      </div>

      {/* Rejection reason if rejected */}
      {app.status === "rejected" && app.rejection_reason && (
        <div className="p-3 bg-red-50 rounded-lg border border-red-200">
          <p className="text-xs font-medium text-red-700 mb-0.5">
            Rejection Reason
          </p>
          <p className="text-sm text-red-800">{app.rejection_reason}</p>
        </div>
      )}

      {/* Fast-track: skip waiting for the applicant to click the verification email */}
      {app.status === "pending_verification" && (
        <div className="pt-2 border-t border-gray-200">
          {isFastTrackConfirming ? (
            <div className="p-3 bg-blue-50 rounded-lg border border-blue-200 space-y-2">
              <p className="text-sm text-blue-900">
                This skips waiting for {app.applicant_name || "the applicant"} to click the
                verification link sent to {app.applicant_email}. Only do this if you&apos;ve
                confirmed the applicant and their email some other way (phone call, known
                contact, etc) — it moves the application straight to Pending Review.
              </p>
              <div className="flex items-center gap-2">
                <button
                  onClick={onConfirmFastTrack}
                  disabled={isLoading}
                  className="px-4 py-1.5 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
                >
                  {isLoading ? "Fast-tracking…" : "Confirm fast-track"}
                </button>
                <button
                  onClick={onCancelFastTrack}
                  disabled={isLoading}
                  className="px-4 py-1.5 text-sm text-gray-600 hover:text-gray-800"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={onStartFastTrack}
              className="text-sm text-accent hover:text-accent font-medium"
            >
              Fast-track verification (skip email link) →
            </button>
          )}
        </div>
      )}

      {/* Where the board vote stands. Partner applications only. */}
      {boardVote && <BoardVoteStatus vote={boardVote} />}

      {/* Duplicate organization / duplicate charge warning */}
      {canAct && duplicateWarning && duplicateWarning.length > 0 && (
        <div className="p-3 bg-amber-50 rounded-lg border border-amber-300 space-y-3">
          <p className="text-sm font-semibold text-amber-900">
            {"⚠️"} Possible duplicate organization
            {duplicateWarning.length > 1 ? "s" : ""} found
          </p>
          <div className="space-y-2">
            {duplicateWarning.map((match) => {
              const outcome = mergeOutcome(match, {
                type: app.application_type === "partner" ? "partner" : "member",
                prepaid: paidFirst,
              });
              return (
                <div
                  key={match.id}
                  className="p-2.5 bg-white rounded-md border border-amber-200 text-sm"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-gray-900">{match.name}</span>
                    <span className="text-xs text-gray-500">
                      {match.type ?? "—"} · {match.membershipStatus ?? "no status"}
                      {match.archivedAt ? " · archived" : ""}
                    </span>
                  </div>
                  {(match.email || match.website) && (
                    <p className="text-xs text-gray-500">
                      {[match.email, match.website].filter(Boolean).join(" · ")}
                    </p>
                  )}
                  <p className="text-xs text-gray-500 mt-1">
                    Matched on: {match.matchReasons.join(", ")}
                  </p>
                  {(match.hasOutstandingInvoice || match.hasPaidInvoice) && (
                    <p className="text-xs font-medium text-red-700 mt-1">
                      {match.hasPaidInvoice
                        ? "This organization already has a paid invoice — approving may double-charge."
                        : "This organization already has an outstanding invoice."}
                    </p>
                  )}
                  {isSuperAdmin && (
                    <div className="mt-2 pt-2 border-t border-amber-100">
                      <button
                        onClick={() => onMerge(match.id)}
                        disabled={isLoading || outcome.kind === "blocked"}
                        className="text-xs font-medium text-accent hover:text-accent disabled:opacity-50"
                      >
                        {isLoading ? "Merging…" : `Merge this application into "${match.name}" →`}
                      </button>
                      {outcome.kind === "blocked" ? (
                        <>
                          <p className="text-xs font-medium text-red-700 mt-1">{outcome.reason}</p>
                          {outcome.needsFte && (
                            <form
                              className="mt-1 flex items-center gap-2"
                              onSubmit={(e) => {
                                e.preventDefault();
                                const fte = Number(new FormData(e.currentTarget).get("fte"));
                                if (Number.isFinite(fte) && fte > 0) onSaveFte(match, fte);
                              }}
                            >
                              <input
                                type="number"
                                name="fte"
                                min={1}
                                required
                                placeholder="Student FTE"
                                aria-label={`Student FTE for ${match.name}`}
                                className="w-28 rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-700"
                              />
                              <button
                                type="submit"
                                disabled={isLoading}
                                className="text-xs font-medium text-accent disabled:opacity-50"
                              >
                                {isLoading ? "Saving…" : "Save FTE"}
                              </button>
                            </form>
                          )}
                        </>
                      ) : (
                        <>
                          <p className="text-[11px] text-gray-500 mt-0.5">
                            Updates {match.name}&apos;s profile with the application&apos;s details,
                            links this application to it, and grants {app.applicant_name || "the applicant"} org_admin
                            login.
                          </p>
                          <p className="text-xs font-medium text-gray-900 mt-1">
                            {describeMergeBilling(outcome, match, app)}
                          </p>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <p className="text-xs text-amber-800">
            Approving will create a brand-new organization and generate a new invoice.
            {isSuperAdmin
              ? " If this applicant belongs to one of the organizations above, merge into it instead using the link on that organization's card."
              : " If this applicant belongs to one of the organizations above, cancel and ask a super admin to merge instead of approving."}
          </p>
          <div className="flex items-center gap-2">
            <button
              onClick={onConfirmApproveAnyway}
              disabled={isLoading}
              className="px-4 py-1.5 bg-amber-600 text-white text-sm font-medium rounded-lg hover:bg-amber-700 disabled:opacity-50 transition-colors"
            >
              {isLoading ? "Approving…" : "This is a new org — approve anyway"}
            </button>
            <button
              onClick={onCancelDuplicateWarning}
              disabled={isLoading}
              className="px-4 py-1.5 text-sm text-gray-600 hover:text-gray-800"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Possible-duplicate hold. Automation is suspended while this shows —
          no board vote opens and Butler posts nothing — so the admin needs to
          see both the reason and the way out. */}
      {canAct && !duplicateWarning && onDuplicateHold && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 space-y-3">
          <p className="text-sm font-semibold text-amber-900">
            On hold — possible duplicate
          </p>
          <p className="text-sm text-amber-900">
            This looks like an organization we already have, so nothing automatic will
            act on it: no board vote will open and Butler will post nothing until this is
            resolved.
          </p>
          {holdMatches.length > 0 && (
            <ul className="text-sm text-amber-900 list-disc pl-5 space-y-0.5">
              {holdMatches.map((m, i) => (
                <li key={i}>
                  <span className="font-medium">{m.name ?? "Unknown organization"}</span>
                  {m.matchReasons?.length ? ` — matched on ${m.matchReasons.join(", ")}` : null}
                </li>
              ))}
            </ul>
          )}
          <p className="text-sm text-amber-900">
            If it is the same organization, use <span className="font-medium">Approve</span> and
            merge into it. Only clear the hold if you have checked and these are genuinely
            different organizations.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={clearHoldNote}
              onChange={(e) => onClearHoldNoteChange(e.target.value)}
              placeholder="Why is this not a duplicate? (required)"
              className="flex-1 min-w-[16rem] rounded-md border border-amber-300 px-2 py-1 text-sm"
            />
            <button
              onClick={onClearHold}
              disabled={isLoading || clearHoldNote.trim().length < 8}
              className="rounded-md border border-amber-400 px-3 py-1 text-sm font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
            >
              {isLoading ? "Clearing…" : "Not a duplicate — clear hold"}
            </button>
          </div>
        </div>
      )}

      {/* Actions for pending_review */}
      {canAct && !duplicateWarning && (
        <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-gray-200">
          {isRejecting ? (
            <div className="flex-1 space-y-2">
              <textarea
                rows={2}
                value={rejectReason}
                onChange={(e) => onRejectReasonChange(e.target.value)}
                placeholder="Reason for rejection (required)..."
                className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-red-200 focus:border-red-400 resize-none"
              />
              <div className="flex items-center gap-2">
                <button
                  onClick={onReject}
                  disabled={isLoading}
                  className="px-4 py-1.5 bg-red-600 text-white text-sm font-medium rounded-lg hover:bg-red-700 disabled:opacity-50 transition-colors"
                >
                  {isLoading ? "Rejecting\u2026" : "Confirm Rejection"}
                </button>
                <button
                  onClick={onCancelReject}
                  className="px-4 py-1.5 text-sm text-gray-600 hover:text-gray-800"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <>
              <button
                onClick={onApprove}
                disabled={isLoading}
                className="px-5 py-2 bg-green-600 text-white text-sm font-medium rounded-lg hover:bg-green-700 disabled:opacity-50 transition-colors"
              >
                {isLoading ? "Approving\u2026" : "Approve"}
              </button>
              <label className="flex items-center gap-1.5 text-xs text-gray-500">
                Invoice due
                <input
                  type="date"
                  value={invoiceDueDate}
                  onChange={(e) => onInvoiceDueDateChange(e.target.value)}
                  disabled={isLoading || duesOnConference}
                  className="rounded-md border border-gray-300 px-2 py-1 text-xs text-gray-700 disabled:opacity-50"
                  aria-label="First invoice due date, blank for 30 days"
                />
                {!invoiceDueDate && !duesOnConference && <span className="text-gray-400">30 days</span>}
              </label>
              {app.application_type === "member" && (
                <label
                  className="flex items-center gap-1.5 text-xs text-gray-500"
                  title="Their dues are priced on it. Without one they would be billed at the highest tier."
                >
                  Student FTE
                  <input
                    type="number"
                    min={1}
                    value={memberFte}
                    onChange={(e) => onMemberFteChange(e.target.value)}
                    disabled={isLoading}
                    autoFocus={fteAsk !== null}
                    className={`w-24 rounded-md border px-2 py-1 text-xs text-gray-700 disabled:opacity-50 ${
                      fteAsk ? "border-red-400" : "border-gray-300"
                    }`}
                    aria-label="Student FTE, which prices their dues"
                    aria-invalid={fteAsk !== null}
                  />
                </label>
              )}
              {app.application_type === "partner" && (
                <label
                  className="flex items-center gap-1.5 text-xs text-gray-500"
                  title="No dues invoice is sent now. They get access straight away, and the dues are added to the invoice for their booth."
                >
                  <input
                    type="checkbox"
                    checked={duesOnConference}
                    onChange={(e) => onDuesOnConferenceChange(e.target.checked)}
                    disabled={isLoading}
                  />
                  Bill dues with their booth
                </label>
              )}
              <button
                onClick={onStartReject}
                disabled={isLoading}
                className="px-5 py-2 bg-white text-red-600 text-sm font-medium rounded-lg border border-red-200 hover:bg-red-50 disabled:opacity-50 transition-colors"
              >
                Reject
              </button>
            </>
          )}
        </div>
      )}

      {canAct && !duplicateWarning && !isRejecting && fteAsk && (
        <p className="text-xs font-medium text-red-700">{fteAsk}</p>
      )}

      {canDelete && (
        <div className="pt-2 border-t border-gray-200">
          {isDeleteConfirming ? (
            <div className="p-3 bg-red-50 rounded-lg border border-red-200 space-y-2">
              <p className="text-sm text-red-900">
                Delete this application from {app.applicant_name || "this applicant"} (
                {app.applicant_email})? It cannot be undone, and they will not be told.
              </p>
              <div className="flex items-center gap-2">
                <button
                  onClick={onConfirmDelete}
                  disabled={isLoading}
                  className="px-4 py-1.5 bg-red-600 text-white text-sm font-medium rounded-lg hover:bg-red-700 disabled:opacity-50 transition-colors"
                >
                  {isLoading ? "Deleting…" : "Delete application"}
                </button>
                <button
                  onClick={onCancelDelete}
                  disabled={isLoading}
                  className="px-4 py-1.5 text-sm text-gray-600 hover:text-gray-800"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={onStartDelete}
              disabled={isLoading}
              className="text-sm text-red-600 hover:text-red-700 font-medium disabled:opacity-50"
            >
              Delete application
            </button>
          )}
        </div>
      )}
    </div>
  );
}
