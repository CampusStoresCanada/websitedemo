"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { cancelBoardMeeting } from "@/lib/actions/board-meeting-event";

interface Props {
  meetingId: string;
  /** The stored status. Only `cancelled` is a decision; see shownStatus. */
  status: string;
  /** Meeting day, YYYY-MM-DD. */
  meetingDate: string;
  /** Status is a super-admin change; everyone else sees the badge only. */
  canEdit: boolean;
}

/**
 * What the badge says. Cancelling is the one status anybody decides; a meeting
 * that was not cancelled is held once its day has passed, so nobody has to
 * close it out. Saving the minutes is what files them (exportBoardMeeting).
 * Rows closed out by hand before this keep `completed` stored, which reads the
 * same. "Today" is the UTC day, the boundary the next-meeting queries use.
 */
function shownStatus(status: string, meetingDate: string): string {
  if (status === "cancelled") return "cancelled";
  return meetingDate < new Date().toISOString().slice(0, 10) ? "completed" : "upcoming";
}

const BADGE: Record<string, string> = {
  upcoming: "bg-blue-100 text-blue-700",
  completed: "bg-gray-100 text-gray-500",
  cancelled: "bg-red-100 text-red-600",
};

export default function MeetingStatusControl({ meetingId, status, meetingDate, canEdit }: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const shown = shownStatus(status, meetingDate);

  const badge = `inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${
    BADGE[shown] ?? "bg-gray-100 text-gray-600"
  }`;

  // Nothing to change: a plain badge, exactly as it read before.
  if (!canEdit || shown === "cancelled") {
    return <span className={badge}>{shown}</span>;
  }

  return (
    <div ref={wrapRef} className="relative inline-flex items-center gap-2">
      <button
        type="button"
        disabled={pending}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Change meeting status"
        className={`${badge} cursor-pointer transition-opacity hover:opacity-80 disabled:opacity-50`}
      >
        {pending ? "saving…" : shown}
        <span aria-hidden className="text-[0.6rem] leading-none">▾</span>
      </button>

      {error && <span className="text-xs text-red-600">{error}</span>}

      {open && (
        <div
          role="menu"
          className="absolute left-0 top-full z-20 mt-1 w-56 overflow-hidden rounded-md border border-gray-200 bg-white py-1 shadow-lg"
        >
          <p className="px-3 py-1 text-[0.65rem] font-medium uppercase tracking-wide text-gray-400">
            Change status to
          </p>
          <button
            type="button"
            role="menuitem"
            disabled={pending}
            onClick={() => {
              // Cancelling also cancels the linked calendar event.
              if (!window.confirm("Cancel this meeting and its calendar event?")) return;
              setOpen(false);
              startTransition(async () => {
                setError(null);
                const result = await cancelBoardMeeting(meetingId);
                if ("error" in result) setError(result.error);
                else router.refresh();
              });
            }}
            className="block w-full px-3 py-1.5 text-left text-sm text-red-600 hover:bg-gray-50 disabled:opacity-50"
          >
            Cancelled
          </button>
        </div>
      )}
    </div>
  );
}
