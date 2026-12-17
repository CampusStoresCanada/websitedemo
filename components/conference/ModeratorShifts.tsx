"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { dropModeratorShift, takeModeratorShift } from "@/lib/actions/moderator-shifts";
import { MODERATOR_SHIFT_CAPACITY, type ModeratorBoard } from "@/lib/conference/moderator-shifts";

/**
 * The moderator shifts as cards: who holds each place, and one button for the
 * viewer. A click saves at once, the same as picking a table on /big-ideas-day.
 */
export default function ModeratorShifts({
  conferenceId,
  shifts,
  stranded,
  viewerId,
}: {
  conferenceId: string;
  shifts: ModeratorBoard["shifts"];
  stranded: ModeratorBoard["stranded"];
  viewerId: string;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [, startTransition] = useTransition();

  const act = (startsAt: string, take: boolean) => {
    setError(null);
    setBusy(startsAt);
    startTransition(async () => {
      const result = take
        ? await takeModeratorShift({ conferenceId, startsAt })
        : await dropModeratorShift({ conferenceId, startsAt });
      if (!result.success) {
        setError(result.error);
        // Show who holds it now.
        router.refresh();
      }
      setBusy(null);
    });
  };

  const myStranded = stranded.filter((s) => s.profileId === viewerId);

  return (
    <div>
      {error && (
        <p role="alert" className="mb-4 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </p>
      )}

      <ul className="grid gap-3 sm:grid-cols-2">
        {shifts.map((shift) => {
          const places = Array.from({ length: MODERATOR_SHIFT_CAPACITY }, (_, i) =>
            shift.moderators.find((m) => m.slot === i + 1) ?? null
          );
          const working = busy === shift.startsAt;
          return (
            <li
              key={shift.startsAt}
              className={`rounded-xl border p-4 ${shift.mine ? "border-[#EE2A2E] bg-red-50/40" : "border-gray-200 bg-white"}`}
            >
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-base font-semibold text-gray-900">{shift.label}</h3>
                <span className="text-xs text-gray-500">
                  {shift.moderators.length} of {MODERATOR_SHIFT_CAPACITY}
                </span>
              </div>
              <ul className="mt-2 space-y-1 text-sm">
                {places.map((m, i) => (
                  <li key={i} className={m ? "text-gray-900" : "text-gray-400"}>
                    {m ? (m.profileId === viewerId ? `${m.name} (you)` : m.name) : "Open"}
                  </li>
                ))}
              </ul>
              <div className="mt-3">
                {shift.mine ? (
                  <button
                    type="button"
                    disabled={working}
                    onClick={() => act(shift.startsAt, false)}
                    className="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                  >
                    {working ? "Saving…" : "Drop this shift"}
                  </button>
                ) : shift.full ? (
                  <span className="text-sm text-gray-500">This shift is covered.</span>
                ) : (
                  <button
                    type="button"
                    disabled={working}
                    onClick={() => act(shift.startsAt, true)}
                    className="rounded-md bg-[#EE2A2E] px-4 py-2 text-sm font-medium text-white hover:bg-[#b50001] disabled:opacity-50"
                  >
                    {working ? "Saving…" : "Take this shift"}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {stranded.length > 0 && (
        <div className="mt-6 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <p>
            The schedule changed after these sign-ups, so they no longer match a shift. Pick a new
            time above.
          </p>
          <ul className="mt-2 space-y-1">
            {stranded.map((s) => (
              <li key={`${s.startsAt}-${s.profileId}`} className="flex items-center justify-between gap-2">
                <span>
                  {s.name}, {s.label}
                </span>
                {myStranded.includes(s) && (
                  <button
                    type="button"
                    disabled={busy === s.startsAt}
                    onClick={() => act(s.startsAt, false)}
                    className="text-sm font-medium text-amber-900 underline"
                  >
                    Remove
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
