"use client";

import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { RenewalDirectoryOrgType, RenewalDirectoryRow } from "@/lib/renewal/renewal-directory";
import type { MembershipProgramDef } from "@/lib/policy/types";
import { formatCents } from "@/lib/utils";
import { STATUS_META, type OrgMembershipStatus } from "@/lib/membership/types";
import { getConferenceReceiptUrl } from "@/lib/actions/conference-commerce";
import { archiveOrganization, reviveMembership, reviveMembershipToGrace } from "@/lib/actions/renewal";
import { CircleDMPanel } from "@/components/circle/CircleDMPanel";
import { RenewalPauseControl, formatPauseDate } from "@/components/admin/RenewalPauseControl";

/** Synthetic tab key. Not an org type — see the `tabs` comment below. */
const LAPSED_TAB = "__lapsed";

const INK = "#16345a";
const RED = "#e72a28";

/** Naive pluralization for tab labels ("Member" -> "Members", "Vendor
 *  Partner" -> "Vendor Partners") — a reasonable default until a program
 *  needs real authored copy, same posture as Phase 3's onboarding-content
 *  deferral: not worth building for a program that doesn't exist yet. */
function pluralLabel(label: string): string {
  return label.endsWith("s") ? label : `${label}s`;
}

type SortKey = "name" | "status" | "value" | "expiry";

function formatDollars(cents: number | null): string {
  if (cents == null) return "—";
  return new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency: "CAD",
    maximumFractionDigits: 0,
  }).format(cents / 100);
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0])
    .join("")
    .toUpperCase();
}

// ─────────────────────────────────────────────────────────────────
// Invoice status icon — green/paid, yellow/open, red/other, click
// downloads the real PDF or, for bundled-checkout renewals with no
// standalone invoice, opens the Stripe charge receipt instead.
// ─────────────────────────────────────────────────────────────────

function invoiceColor(row: RenewalDirectoryRow): string | null {
  if (row.invoicePdfUrl) {
    if (row.invoiceStatus === "paid") return "#16a34a";
    if (row.invoiceStatus === "draft" || row.invoiceStatus === "invoiced") return "#ca8a04";
    return "#dc2626";
  }
  if (row.receiptOrderId) return "#16a34a"; // a receipt only exists once paid
  return null;
}

function InvoiceButton({ row }: { row: RenewalDirectoryRow }) {
  const color = invoiceColor(row);
  const [loading, setLoading] = useState(false);

  if (!color) return <span className="inline-block w-9 h-9" />;

  async function handleClick(e: React.MouseEvent) {
    e.stopPropagation();
    if (row.invoicePdfUrl) {
      window.open(row.invoicePdfUrl, "_blank", "noopener,noreferrer");
      return;
    }
    if (row.receiptOrderId) {
      setLoading(true);
      try {
        const result = await getConferenceReceiptUrl(row.receiptOrderId);
        if (result.success && result.data.url) {
          window.open(result.data.url, "_blank", "noopener,noreferrer");
        }
      } finally {
        setLoading(false);
      }
    }
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={loading}
      className="flex items-center justify-center w-9 h-9 rounded-full text-white transition-opacity hover:opacity-90 disabled:opacity-50"
      style={{ background: color }}
      aria-label={row.invoicePdfUrl ? "Download invoice" : "View receipt"}
      title={row.invoicePdfUrl ? "Download invoice" : "View receipt"}
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth={2}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 3v12m0 0l-4-4m4 4l4-4M5 19h14" />
      </svg>
    </button>
  );
}

// ─────────────────────────────────────────────────────────────────
// Org-admin name — Circle DM when the contact has a linked Circle
// account, mailto fallback otherwise (including when the viewer
// themselves isn't Circle-linked, or the API call fails).
// ─────────────────────────────────────────────────────────────────

function OrgAdminLink({
  row,
  onOpenDM,
}: {
  row: RenewalDirectoryRow;
  onOpenDM: (roomUuid: string, label: string) => void;
}) {
  const [loading, setLoading] = useState(false);

  if (!row.orgAdminName) return null;

  async function handleClick(e: React.MouseEvent) {
    e.stopPropagation();
    if (!row.orgAdminCircleId) {
      if (row.orgAdminEmail) window.location.href = `mailto:${row.orgAdminEmail}`;
      return;
    }
    setLoading(true);
    try {
      const res = await fetch("/api/circle/dm/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetCircleId: row.orgAdminCircleId }),
      });
      if (!res.ok) throw new Error("failed");
      const data = await res.json();
      onOpenDM(data.room.uuid, row.orgAdminName!);
    } catch {
      if (row.orgAdminEmail) window.location.href = `mailto:${row.orgAdminEmail}`;
    } finally {
      setLoading(false);
    }
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={loading}
      className="text-left text-[12.5px] text-gray-400 hover:text-[#16345a] hover:underline disabled:opacity-60"
    >
      {row.orgAdminName}
    </button>
  );
}

// ─────────────────────────────────────────────────────────────────
// Row
// ─────────────────────────────────────────────────────────────────

/**
 * A small control that captures a required reason inline and then runs one
 * action against this row.
 *
 * The reason goes in a real field rather than a window.prompt because it lands
 * in the membership state log, which is the only record of why a status was
 * reversed — and for a revive, the only record of why an org that had left is
 * back holding access it has not paid for. It deserves something you can
 * re-read before pressing.
 *
 * Shared by both cancellation remedies below: the same interaction with a
 * different consequence, so one component with props rather than two
 * near-identical ones that drift.
 */
function InlineReasonAction({
  label,
  busyLabel,
  placeholder,
  title,
  submit,
  optionLabel,
}: {
  label: string;
  busyLabel: string;
  placeholder: string;
  title: string;
  submit: (
    reason: string,
    optionChecked: boolean
  ) => Promise<{ success: boolean; error?: string; invoiceUrl?: string }>;
  /** One yes/no that changes what Confirm does. Unticked by default. */
  optionLabel?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [optionChecked, setOptionChecked] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invoiceUrl, setInvoiceUrl] = useState<string | null>(null);

  async function handleSubmit(e: React.MouseEvent) {
    e.stopPropagation();
    if (!reason.trim()) {
      setError("A reason is required");
      return;
    }

    setError(null);
    setLoading(true);
    const result = await submit(reason.trim(), optionChecked);
    setLoading(false);

    if (!result.success) {
      setError(result.error ?? `Failed to ${label.toLowerCase()}`);
      return;
    }

    // Keep the invoice link on screen — it is the thing staff need in hand,
    // and router.refresh() would wipe it.
    if (result.invoiceUrl) {
      setInvoiceUrl(result.invoiceUrl);
      router.refresh();
      return;
    }

    setOpen(false);
    setReason("");
    router.refresh();
  }

  if (invoiceUrl) {
    return (
      <a
        href={invoiceUrl}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => e.stopPropagation()}
        className="shrink-0 text-[11.5px] font-medium underline"
        style={{ color: INK }}
      >
        Invoice sent — open
      </a>
    );
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
        title={title}
        className="shrink-0 rounded-md border border-gray-300 bg-white px-2 py-1 text-[11.5px] font-medium hover:bg-gray-50"
        style={{ color: INK }}
      >
        {label}
      </button>
    );
  }

  return (
    <div className="shrink-0 flex flex-col gap-1" onClick={(e) => e.stopPropagation()}>
      <div className="flex items-center gap-1.5">
        <input
          type="text"
          autoFocus
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder={placeholder}
          className="w-48 rounded-md border border-gray-300 px-2 py-1 text-[11.5px] focus:outline-none focus:ring-2 focus:ring-[#16345a]/20"
          style={{ color: INK }}
        />
        <button
          type="button"
          onClick={handleSubmit}
          disabled={loading}
          className="rounded-md px-2 py-1 text-[11.5px] font-medium text-white disabled:opacity-50"
          style={{ background: INK }}
        >
          {loading ? busyLabel : "Confirm"}
        </button>
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            setReason("");
            setError(null);
          }}
          className="px-1.5 py-1 text-[11.5px] text-gray-500 hover:text-gray-700"
        >
          Cancel
        </button>
      </div>
      {optionLabel && (
        <label className="flex items-center gap-1.5 text-[11.5px]" style={{ color: INK }}>
          <input
            type="checkbox"
            checked={optionChecked}
            onChange={(e) => setOptionChecked(e.target.checked)}
          />
          {optionLabel}
        </label>
      )}
      {error && (
        <p className="text-[11px]" style={{ color: RED }}>
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * True when this cancelled row's paid coverage is still running — the shape of
 * a cancellation that should not have happened, rather than a member who left.
 * The two remedies below key off it in opposite directions, so exactly one can
 * ever show on a given row.
 */
function hasCoverageInForce(row: RenewalDirectoryRow): boolean {
  const todayISO = new Date().toISOString().split("T")[0];
  return !!row.membershipExpiresAt && row.membershipExpiresAt.split("T")[0] >= todayISO;
}

/**
 * Undo a cancellation for a former member whose paid coverage is still
 * running. Straight back to active — they are paid up, so there is no clock to
 * start. reviveMembership enforces the same rule server-side.
 */
function RestoreButton({ row }: { row: RenewalDirectoryRow }) {
  if (row.membershipStatus !== "canceled" || !hasCoverageInForce(row)) return null;

  return (
    <InlineReasonAction
      label="Restore"
      busyLabel="Restoring..."
      placeholder="Reason for restoring (required)"
      title="Restore this membership to active"
      submit={(reason) => reviveMembership(row.id, reason)}
    />
  );
}

/**
 * Bring a lapsed member back with no coverage left. They go to `grace`, not
 * active: access and admin management return, the normal grace clock starts,
 * and Renew Now then bills them like any other renewal. Payment lifts them to
 * active from there.
 *
 * Shows on exactly the rows Restore refuses, so a cancelled org always has one
 * remedy offered and never both.
 */
function ReviveToGraceButton({ row }: { row: RenewalDirectoryRow }) {
  if (hasCoverageInForce(row)) return null;

  // Cancelled rows are the ordinary case. Grace rows whose newest dues invoice
  // is not asking for money are the stranded ones: moved to grace, but the
  // invoice failed. Offering it here is how they get finished, and where a merge
  // whose invoice failed sends staff. An older invoice doesn't count: nearly
  // every canceled partner has a voided one, and it used to hide this button.
  const isStrandedInGrace =
    row.membershipStatus === "grace" &&
    !["invoiced", "pending_settlement", "overdue", "failed"].includes(row.invoiceStatus ?? "");
  // A new partner approved but not yet paid, when CSC has agreed they pay
  // later: grace lets them in now and holds until their invoice falls due.
  const isApproved = row.membershipStatus === "approved";
  if (row.membershipStatus !== "canceled" && !isStrandedInGrace && !isApproved) return null;

  return (
    <InlineReasonAction
      label="Revive & bill"
      busyLabel="Reviving..."
      placeholder="Reason for reviving (required)"
      title="Put this lapsed member into grace, raise their renewal invoice and send it"
      submit={(reason) => reviveMembershipToGrace(row.id, reason)}
    />
  );
}

/**
 * Take an organization off the books. Offered where it can succeed without
 * cancelling something paid for: never on a row whose coverage is still
 * running. archiveOrganization enforces that, and also refuses while anything
 * is owing, so the button reports the open invoice instead of hiding it.
 */
function ArchiveButton({ row }: { row: RenewalDirectoryRow }) {
  if (hasCoverageInForce(row)) return null;

  return (
    <InlineReasonAction
      label="Archive"
      busyLabel="Archiving..."
      placeholder="Reason for archiving (required)"
      title="Remove this organization from the directories and billing, and end its membership"
      submit={(reason, keepAsProspect) => archiveOrganization(row.id, reason, { keepAsProspect })}
      // Someone who left is someone to win back: ticked, they move to the
      // Prospects call list with their people instead of being hidden.
      optionLabel="Keep as a prospect"
    />
  );
}

function DirectoryRow({
  row,
  onOpenDM,
  showType,
}: {
  row: RenewalDirectoryRow;
  onOpenDM: (roomUuid: string, label: string) => void;
  /** Lapsed is the one tab that mixes org types, so the rows have to say which. */
  showType?: boolean;
}) {
  const meta = row.membershipStatus ? STATUS_META[row.membershipStatus as OrgMembershipStatus] : null;

  return (
    <div className="flex items-center gap-5 rounded-xl px-[18px] py-4 odd:bg-white/60">
      <div className="w-14 h-14 rounded-full bg-gray-300 flex items-center justify-center text-white font-medium text-base overflow-hidden shrink-0">
        {row.logoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={row.logoUrl} alt="" className="w-full h-full object-cover" />
        ) : (
          initials(row.name)
        )}
      </div>

      <div className="flex-1 min-w-0">
        <div className="font-medium text-[15.5px] leading-tight flex items-center gap-2" style={{ color: INK }}>
          <span className="truncate">{row.name}</span>
          {showType && (
            <span className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-medium uppercase tracking-wide bg-gray-100 text-gray-600">
              {row.type}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <OrgAdminLink row={row} onOpenDM={onOpenDM} />
          {row.renewalPausedUntil && (
            // Visible on the row itself, not just behind the kebab: an org
            // that has gone quiet needs to look different from one nobody has
            // chased yet, or the next person reads the empty contact log as
            // neglect and starts chasing.
            <span
              className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-700"
              title={row.renewalPauseReason ?? undefined}
            >
              <svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor">
                <rect x="6" y="4" width="4" height="16" rx="1" />
                <rect x="14" y="4" width="4" height="16" rx="1" />
              </svg>
              Reminders paused to {formatPauseDate(row.renewalPausedUntil)}
            </span>
          )}
        </div>
      </div>

      {/* Only where a pause could actually suppress something. An org nobody
          is chasing has nothing to pause, and a button that cannot have an
          effect is worse than an absent one — an admin presses it and believes
          they have stopped the mail. A paused org keeps its control even if it
          falls out of the chase, so the pause stays visible and liftable. */}
      {row.renewalChaseable || row.renewalPausedUntil ? (
        <RenewalPauseControl
          organizationId={row.id}
          organizationName={row.name}
          pausedUntil={row.renewalPausedUntil}
          pauseReason={row.renewalPauseReason}
        />
      ) : (
        <span className="inline-block w-7 h-7 shrink-0" />
      )}

      <RestoreButton row={row} />
      <ReviveToGraceButton row={row} />
      <ArchiveButton row={row} />

      <Link
        href={`/org/${row.slug}`}
        target="_blank"
        rel="noopener noreferrer"
        className="flex items-center justify-center w-7 h-7 rounded-lg text-gray-400 hover:text-[#16345a] hover:bg-[#16345a]/10 shrink-0"
        title="View organization"
        aria-label={`View ${row.name}`}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6M15 3h6v6M10 14L21 3"
          />
        </svg>
      </Link>

      <div className="flex items-center gap-7 shrink-0">
        {meta ? (
          <span
            className={`inline-flex items-center justify-center w-[132px] rounded-lg px-2.5 py-2 text-xs font-semibold whitespace-nowrap ${meta.bgClass} ${meta.textClass} ${
              row.membershipStatus === "canceled" ? "line-through" : ""
            }`}
          >
            {meta.label}
          </span>
        ) : (
          <span className="inline-block w-[132px]" />
        )}

        {row.typeClass ? (
          <div
            className="w-9 h-9 rounded-full flex items-center justify-center text-white font-bold text-[11.5px]"
            style={{ background: INK }}
          >
            {row.typeClass}
          </div>
        ) : (
          <span className="inline-block w-9 h-9" />
        )}

        <div
          className="w-16 text-center font-medium text-[15.5px] tabular-nums"
          style={{ color: row.renewalAmountCents == null ? "#b6b6b6" : INK }}
        >
          {formatDollars(row.renewalAmountCents)}
          {row.balanceCents > 0 && (
            <div
              className="text-[10.5px] font-semibold whitespace-nowrap -mx-4"
              style={{ color: RED }}
              title={`${formatCents(row.balanceCents)} issued and not paid, tax included`}
            >
              owes {formatCents(row.balanceCents)}
            </div>
          )}
        </div>

        <InvoiceButton row={row} />

        <button
          type="button"
          disabled
          className="flex items-center justify-center w-7 h-7 rounded-lg text-gray-300 cursor-not-allowed"
          aria-label="More actions (coming soon)"
        >
          <svg width="15" height="4" viewBox="0 0 16 4" fill="currentColor">
            <circle cx="1.85" cy="2" r="1.85" />
            <circle cx="8" cy="2" r="1.85" />
            <circle cx="14.15" cy="2" r="1.85" />
          </svg>
        </button>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────
// Widget
// ─────────────────────────────────────────────────────────────────

export function RenewalsDirectory({
  rows,
  programs,
}: {
  rows: RenewalDirectoryRow[];
  programs: MembershipProgramDef[];
}) {
  // Lapsed members are a cohort, not an org type: every one of them is still
  // `type = "Member"`. They get their own tab because the job is different —
  // the other tabs are a renewal worklist for people who are still members,
  // this one is win-back — and because burying former members inside the
  // Members tab is how they went unseen in the first place.
  const tabs = useMemo(
    () => [
      ...programs.map((p) => ({ type: p.orgTypeValue, label: pluralLabel(p.label) })),
      { type: LAPSED_TAB, label: "Lapsed" },
    ],
    [programs]
  );

  const [activeType, setActiveType] = useState<RenewalDirectoryOrgType>(
    () => tabs[0]?.type ?? ""
  );
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<Set<string>>(new Set());
  const [withBalance, setWithBalance] = useState(false);
  const [sort, setSort] = useState<SortKey>("name");
  const [refineOpen, setRefineOpen] = useState(false);
  const [dm, setDm] = useState<{ roomUuid: string; label: string } | null>(null);
  const refineRef = useRef<HTMLDivElement>(null);

  const counts = useMemo(() => {
    const c: Record<RenewalDirectoryOrgType, number> = Object.fromEntries(
      tabs.map((t) => [t.type, 0])
    );
    for (const r of rows) {
      // A canceled org counts once, under Lapsed, never under its org type.
      if (r.membershipStatus === "canceled") {
        c[LAPSED_TAB]++;
      } else if (r.type in c) {
        c[r.type]++;
      }
    }
    return c;
  }, [rows, tabs]);

  const visible = useMemo(() => {
    let list =
      activeType === LAPSED_TAB
        ? rows.filter((r) => r.membershipStatus === "canceled")
        : rows.filter((r) => r.type === activeType && r.membershipStatus !== "canceled");

    if (search) {
      const q = search.toLowerCase();
      list = list.filter((r) => r.name.toLowerCase().includes(q));
    }
    if (statusFilter.size > 0) {
      list = list.filter((r) => r.membershipStatus && statusFilter.has(r.membershipStatus));
    }

    if (withBalance) list = list.filter((r) => r.balanceCents > 0);

    list = [...list].sort((a, b) => {
      if (sort === "name") return a.name.localeCompare(b.name);
      if (sort === "status") return (a.membershipStatus ?? "").localeCompare(b.membershipStatus ?? "");
      if (sort === "value") return (b.renewalAmountCents ?? -1) - (a.renewalAmountCents ?? -1);
      if (sort === "expiry") return (a.membershipExpiresAt ?? "").localeCompare(b.membershipExpiresAt ?? "");
      return 0;
    });

    return list;
  }, [rows, activeType, search, statusFilter, withBalance, sort]);


  function toggleStatus(status: string) {
    setStatusFilter((prev) => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  }

  // Mirrors the cohort split in `visible` — on the Lapsed tab the only status
  // present is "canceled", and a type-scoped check would leave Refine empty.
  const statusesInTab = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) {
      if (!r.membershipStatus) continue;
      const inTab =
        activeType === LAPSED_TAB
          ? r.membershipStatus === "canceled"
          : r.type === activeType && r.membershipStatus !== "canceled";
      if (inTab) set.add(r.membershipStatus);
    }
    return set;
  }, [rows, activeType]);

  return (
    <div className="rounded-2xl p-7 pb-5" style={{ background: "#e5e5e5" }} onClick={() => setRefineOpen(false)}>
      <p className="font-bold uppercase tracking-wide mb-4" style={{ color: RED, fontSize: 34 }}>
        Renewals
      </p>

      <div className="flex gap-7 border-b mb-4" style={{ borderColor: "rgba(22,52,90,0.15)" }}>
        {tabs.map((tab) => (
          <button
            key={tab.type}
            type="button"
            onClick={() => setActiveType(tab.type)}
            className="pb-2.5 text-[15px] relative"
            style={{
              color: activeType === tab.type ? INK : "#999",
              fontWeight: activeType === tab.type ? 500 : 400,
              borderBottom: activeType === tab.type ? `2.5px solid ${INK}` : "2.5px solid transparent",
            }}
          >
            {tab.label} <span className="opacity-60 text-[0.85em]">({counts[tab.type]})</span>
          </button>
        ))}
      </div>

      <div className="flex items-center gap-2.5 flex-wrap mb-3.5">
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search org name..."
          className="text-[13px] px-3 py-1.5 rounded-lg border bg-white w-56"
          style={{ borderColor: "rgba(22,52,90,0.18)" }}
          onClick={(e) => e.stopPropagation()}
        />

        <div className="relative" ref={refineRef} onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => setRefineOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2.5 py-1.5 rounded-full border border-dashed"
            style={{ borderColor: "rgba(22,52,90,0.35)", color: INK }}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5}>
              <path strokeLinecap="round" d="M12 4v16m8-8H4" />
            </svg>
            Refine
          </button>
          {refineOpen && (
            <div
              className="absolute top-8 left-0 z-10 w-60 bg-white rounded-lg border shadow-lg overflow-hidden"
              style={{ borderColor: "rgba(22,52,90,0.15)" }}
            >
              <div className="p-3 border-b" style={{ borderColor: "rgba(22,52,90,0.08)" }}>
                <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-400 mb-1.5">Status</div>
                {Array.from(statusesInTab).map((status) => (
                  <label key={status} className="flex items-center gap-1.5 text-[12.5px] py-1 cursor-pointer" style={{ color: INK }}>
                    <input
                      type="checkbox"
                      checked={statusFilter.has(status)}
                      onChange={() => toggleStatus(status)}
                    />
                    {STATUS_META[status as OrgMembershipStatus]?.label ?? status}
                  </label>
                ))}
              </div>
              <div className="p-3 border-b" style={{ borderColor: "rgba(22,52,90,0.08)" }}>
                <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-400 mb-1.5">Billing</div>
                <label className="flex items-center gap-1.5 text-[12.5px] py-1 cursor-pointer" style={{ color: INK }}>
                  <input type="checkbox" checked={withBalance} onChange={(e) => setWithBalance(e.target.checked)} />
                  With a balance
                </label>
              </div>
              <div className="p-3">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-gray-400 mb-1.5">Sort by</div>
                <select
                  value={sort}
                  onChange={(e) => setSort(e.target.value as SortKey)}
                  className="w-full text-[12.5px] px-2 py-1.5 rounded-md border bg-gray-50"
                  style={{ borderColor: "rgba(22,52,90,0.18)" }}
                >
                  <option value="name">Name (A–Z)</option>
                  <option value="status">Status</option>
                  <option value="value">Renewal value (high–low)</option>
                  <option value="expiry">Expiry date</option>
                </select>
              </div>
            </div>
          )}
        </div>

        {withBalance && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setWithBalance(false);
            }}
            className="inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1.5 rounded-full text-white"
            style={{ background: INK }}
            title="Show everyone again"
          >
            With a balance ×
          </button>
        )}

        <span className="ml-auto text-[11.5px] text-gray-500">
          {visible.length} result{visible.length !== 1 ? "s" : ""}
          {withBalance
            ? `, owing ${formatCents(visible.reduce((sum, r) => sum + r.balanceCents, 0))}`
            : ""}
        </span>
      </div>

      <div className="flex flex-col gap-1.5">
        {visible.map((row) => (
          <DirectoryRow
            key={row.id}
            row={row}
            onOpenDM={(roomUuid, label) => setDm({ roomUuid, label })}
            showType={activeType === LAPSED_TAB}
          />
        ))}
        {visible.length === 0 && (
          <p className="text-center py-10 text-gray-400 text-sm">No organizations match your filters.</p>
        )}
      </div>

      <CircleDMPanel
        isOpen={!!dm}
        onClose={() => setDm(null)}
        initialRoomUuid={dm?.roomUuid}
        initialRoomLabel={dm?.label}
      />
    </div>
  );
}
