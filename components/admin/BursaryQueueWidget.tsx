"use client";

import { useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  BURSARY_STATUSES,
  BURSARY_STATUS_LABELS,
  isBursaryStatus,
  type BursaryStatus,
} from "@/lib/conference/bursary-status";
// Type-only: bursary-widget.ts reaches the database, and an erased import is
// what keeps it out of this bundle.
import type { BursaryApplicationRow, BursaryQueueData } from "@/lib/conference/bursary-widget";
import { setBursaryApplicationStatus, setBursaryHotelNights } from "@/lib/actions/conference-bursary";

/**
 * Travel-bursary applications, on the admin console's front page.
 *
 * A queue, not a dashboard — in the same idiom as the board action list, and
 * for the same reason: the job is to get rows decided, so the one control on a
 * row is the decision, taken in place.
 *
 * ⚠️ Rows are registrations of interest. Nothing here scores or ranks them;
 * oldest sits at the top because that institution has waited longest, and the
 * only thing this widget writes is a status a human picked.
 *
 * Colours and geometry are the approved board-checklist card's.
 */

const NAVY = "#16345a";
const CARD = "#e6e6e6";
const ROW = "#f2f2f2";
const TRACK = "#ccc";
const MUTED = "#999";
const LATE = "#a3282b";

const STATUS_STYLE: Record<BursaryStatus, { bg: string; fg: string }> = {
  submitted: { bg: TRACK, fg: "#555" },
  approved: { bg: "#009245", fg: "#fff" },
  denied: { bg: "#8a8f98", fg: "#fff" },
  fulfilled: { bg: NAVY, fg: "#fff" },
};

type Tab = "review" | "late" | "decided";

function statusLabel(status: string): string {
  return isBursaryStatus(status) ? BURSARY_STATUS_LABELS[status] : status;
}

function Row({
  row,
  busy,
  onSetStatus,
  onSetNights,
  conferenceId,
}: {
  row: BursaryApplicationRow;
  busy: boolean;
  onSetStatus: (id: string, status: BursaryStatus) => void;
  onSetNights: (id: string, nights: number) => void;
  conferenceId: string;
}) {
  const style = isBursaryStatus(row.status) ? STATUS_STYLE[row.status] : { bg: TRACK, fg: "#555" };

  const waited =
    row.daysWaiting === 0
      ? "today"
      : row.daysWaiting === 1
        ? "1 day"
        : `${row.daysWaiting} days`;

  return (
    <div
      className="grid items-center gap-2 rounded-2xl px-3 py-2.5"
      style={{
        background: ROW,
        gridTemplateColumns: "minmax(0,1fr) 44px 64px 118px",
        opacity: busy ? 0.55 : 1,
      }}
    >
      {/* Institution + who asked */}
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          {row.organizationSlug ? (
            <Link
              href={`/org/${row.organizationSlug}`}
              className="block truncate text-[14px] font-medium hover:underline"
              style={{ color: NAVY }}
            >
              {row.organizationName}
            </Link>
          ) : (
            <p className="truncate text-[14px] font-medium" style={{ color: NAVY }}>
              {row.organizationName}
            </p>
          )}
          {/* Carries its own date: the one below is when the school started. */}
          {row.request?.late && (
            <span
              className="shrink-0 rounded-full px-2 py-[1px] text-[11px] font-semibold text-white"
              style={{ background: LATE }}
            >
              Late{row.request.submittedOn && ` · ${row.request.submittedOn}`}
            </span>
          )}
        </div>
        <p className="truncate text-[12px]" style={{ color: MUTED }}>
          {row.contactName} ·{" "}
          <a href={`mailto:${row.contactEmail}`} className="hover:underline">
            {row.contactEmail}
          </a>
          {row.submittedOn && ` · ${row.submittedOn}`}
        </p>
        {row.request ? (
          <p className="truncate text-[12px] text-gray-700">
            {[row.request.hotel && "Hotel", row.request.travel && "Travel"].filter(Boolean).join(" + ")}
            {row.request.payment && ` · ${row.request.payment === "reimburse" ? "reimburse after" : "pay in advance"}`}
            {row.request.delegateName &&
              ` · for ${row.request.delegateName}${row.request.delegateTitle ? `, ${row.request.delegateTitle}` : ""}`}
            {!row.request.seatPicked && " · registration not picked yet"}
            {row.request.hotel && (
              <>
                {" · "}
                {/* Three nights, or four when they can't get home Thursday
                    night. Staff can change it; the claim cap follows. */}
                <select
                  value={row.request.hotelNights ?? 3}
                  disabled={busy}
                  onChange={(e) => onSetNights(row.id, Number(e.target.value))}
                  className="rounded border border-gray-300 bg-white px-1 text-[12px]"
                  aria-label={`Hotel nights for ${row.organizationName}`}
                >
                  {[1, 2, 3, 4].map((n) => (
                    <option key={n} value={n}>
                      {n} night{n === 1 ? "" : "s"}
                    </option>
                  ))}
                </select>
              </>
            )}
          </p>
        ) : (
          <p className="truncate text-[12px] italic" style={{ color: MUTED }}>
            Interest only: request not submitted yet
          </p>
        )}
        {row.notes && (
          <p className="truncate text-[12px] italic text-gray-600" title={row.notes}>
            {row.notes}
          </p>
        )}
      </div>

      {/* Province — the travel in travel bursary */}
      <span className="text-center text-[12px] font-medium" style={{ color: MUTED }}>
        {row.province ?? "—"}
      </span>

      {/* How long they have been waiting */}
      <span className="text-right text-[12px]" style={{ color: row.daysWaiting >= 30 ? "#a3282b" : MUTED }}>
        {waited}
      </span>

      {/* A new application is decided in one place: the War Room's Waiting on
          us, beside everyone else waiting on CSC. A decided one keeps the
          select for what comes after (fulfilled) and for corrections. */}
      {/* Only a request asking for more help waits for a decision now; every
          other request is in, and the select stays for declining one. */}
      {row.status === "submitted" && row.request && row.notes ? (
        <a
          href={`/admin/conference/${conferenceId}/war-room?tab=waiting`}
          className="justify-self-end text-[12px] font-medium hover:underline"
          style={{ color: NAVY }}
        >
          Decide →
        </a>
      ) : (
      <label className="relative cursor-pointer justify-self-end">
        <span
          className="flex h-[22px] w-[118px] items-center justify-center rounded-full text-[11px] font-medium"
          style={{ background: style.bg, color: style.fg }}
        >
          {statusLabel(row.status)}
        </span>
        <select
          value={isBursaryStatus(row.status) ? row.status : ""}
          onChange={(e) => {
            const next = e.target.value;
            if (isBursaryStatus(next)) onSetStatus(row.id, next);
          }}
          disabled={busy}
          className="absolute inset-0 cursor-pointer opacity-0"
          aria-label={`Bursary decision for ${row.organizationName}`}
        >
          {!isBursaryStatus(row.status) && <option value="">{row.status}</option>}
          {BURSARY_STATUSES.map((s) => (
            <option key={s} value={s}>
              {BURSARY_STATUS_LABELS[s]}
            </option>
          ))}
        </select>
      </label>
      )}
    </div>
  );
}

export function BursaryQueueWidget({ data }: { data: BursaryQueueData }) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("review");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  const awaiting = useMemo(() => data.rows.filter((r) => r.status === "submitted"), [data.rows]);
  const decided = useMemo(() => data.rows.filter((r) => r.status !== "submitted"), [data.rows]);
  const late = useMemo(() => data.rows.filter((r) => r.request?.late), [data.rows]);
  const visible = tab === "review" ? awaiting : tab === "late" ? late : decided;

  async function onSetStatus(id: string, status: BursaryStatus) {
    setBusyId(id);
    setError(null);
    const result = await setBursaryApplicationStatus({ applicationId: id, status });
    setBusyId(null);
    if (!result.success) {
      setError(result.error);
      return;
    }
    startTransition(() => router.refresh());
  }

  async function onSetNights(id: string, nights: number) {
    setBusyId(id);
    setError(null);
    const result = await setBursaryHotelNights({ applicationId: id, nights });
    setBusyId(null);
    if (!result.success) {
      setError(result.error);
      return;
    }
    startTransition(() => router.refresh());
  }

  // A render helper, not a component: a component declared inside render is a
  // new type every render (react-hooks/static-components).
  const tabButton = (id: Tab, label: string, color = NAVY) => (
    <button
      type="button"
      onClick={() => setTab(id)}
      className="pb-1.5 text-[15px] font-medium transition-colors"
      style={{
        color: tab === id || color !== NAVY ? color : "#9a9b9b",
        borderBottom: tab === id ? `2px solid ${color}` : "2px solid transparent",
      }}
    >
      {label}
    </button>
  );

  return (
    <div className="flex flex-col rounded-[22px] p-4" style={{ background: CARD, height: 310 }}>
      <div className="mb-1 flex items-baseline justify-between gap-3">
        <h2 className="text-xs font-semibold uppercase tracking-wider" style={{ color: MUTED }}>
          Travel bursary
        </h2>
        <span className="truncate text-[11px]" style={{ color: MUTED }}>
          {data.conferenceName}
        </span>
      </div>

      <div className="mb-3 flex items-center gap-6">
        {tabButton("review", `Received (${awaiting.length})`)}
        {/* The list opens on whoever started first, so late ones sit at the
            bottom of a scroll. Their own tab keeps them in sight. */}
        {late.length > 0 && tabButton("late", `Late (${late.length})`, LATE)}
        {tabButton("decided", `Decided (${decided.length})`)}
        {/* The proof CANCOLL asks for afterwards: each institution's meetings,
            and which the booth check-in cards confirmed. */}
        <a
          href={`/admin/conference/${data.conferenceId}/bursary-proof`}
          className="ml-auto text-[12px] hover:underline"
          style={{ color: MUTED }}
        >
          Meeting proof →
        </a>
      </div>

      {error && (
        <div className="mb-3 rounded-lg bg-white px-3 py-2 text-[12px]" style={{ color: "#a3282b" }}>
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1">
        {visible.length === 0 ? (
          <div className="rounded-2xl py-10 text-center text-[13px]" style={{ background: ROW, color: MUTED }}>
            {tab === "review"
              ? "Every application has a decision."
              : tab === "late"
                ? "No late requests."
                : "No decisions recorded yet."}
          </div>
        ) : (
          visible.map((row) => (
            <Row key={row.id} row={row} busy={busyId === row.id} onSetStatus={onSetStatus} onSetNights={onSetNights} conferenceId={data.conferenceId} />
          ))
        )}
      </div>
    </div>
  );
}
