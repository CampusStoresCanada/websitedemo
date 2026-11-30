"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  assignSubmission,
  recordSubmissionReview,
  type SubmissionReview,
} from "@/lib/actions/benchmarking-submission-review";

/**
 * The reviewer's end of reading one store: who has it, and what they made of it.
 *
 * ⛔ Deliberately beside the submission rather than on a queue of its own. The
 * judgement is "do these figures read as reasonable", which can only be made
 * while looking at them, so the place to record it is the page you made it on.
 *
 * ⛔ Not the Mark as Verified button above. That one is the committee signing
 * the year off. This is earlier, by a different person, and reversible.
 */
export default function SubmissionReviewPanel({
  benchmarkingId,
  review,
  reviewers,
}: {
  benchmarkingId: string;
  review: SubmissionReview | null;
  reviewers: { id: string; name: string; email: string | null }[];
}) {
  const router = useRouter();
  const [note, setNote] = useState(review?.note ?? "");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /*
    ⛔ Shown from local state, set only AFTER the server says it saved.

    router.refresh() alone left the badge reading "Not reviewed yet" with the
    row already written — measured on 2026-11-30, pressing the button and then
    querying the table. A control that records the decision and then shows no
    sign of it is the shape that got every partner three copies of the same
    campaign: nothing happened, so you press it again.

    This is not the optimistic-update bug from the staffing editor. Nothing is
    displayed until res.success comes back, so the screen can only ever show a
    decision the database accepted.
  */
  const [decided, setDecided] = useState(review?.outcome ?? null);
  const [decidedBy, setDecidedBy] = useState(review?.decidedByName ?? null);
  const [decidedAt, setDecidedAt] = useState(review?.decidedAt ?? null);
  const [assignedTo, setAssignedTo] = useState(review?.assignedTo ?? "");

  async function assign(to: string) {
    setBusy("assign");
    setError(null);
    const res = await assignSubmission({
      benchmarkingId,
      assignedTo: to || null,
    });
    setBusy(null);
    if (!res.success) {
      setError(res.error ?? "Could not assign that.");
      return;
    }
    setAssignedTo(to);
    router.refresh();
  }

  async function decide(outcome: "approved" | "second_look") {
    setBusy(outcome);
    setError(null);
    const res = await recordSubmissionReview({ benchmarkingId, outcome, note });
    setBusy(null);
    if (!res.success) {
      setError(res.error ?? "Could not record that.");
      return;
    }
    setDecided(outcome);
    setDecidedAt(new Date().toISOString());
    // The person deciding is whoever is on this screen; the server stamped
    // their id. Re-read on the next load gives the authoritative name.
    setDecidedBy(null);
    router.refresh();
  }

  return (
    <div className="mt-6 rounded-lg border border-gray-200 bg-white p-6 shadow-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h3 className="text-sm font-semibold text-gray-900">Reasonableness review</h3>
        {decided === "approved" && (
          <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-700">
            Approved{decidedBy ? ` by ${decidedBy}` : ""}
          </span>
        )}
        {decided === "second_look" && (
          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-700">
            Needs another look
            {decidedBy ? ` (${decidedBy})` : ""}
          </span>
        )}
        {!decided && (
          <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-600">
            Not reviewed yet
          </span>
        )}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <label htmlFor="assignee" className="text-sm text-gray-700">
          Assigned to
        </label>
        <select
          id="assignee"
          value={assignedTo}
          disabled={busy !== null}
          onChange={(e) => void assign(e.target.value)}
          className="rounded border border-gray-300 bg-white px-2 py-1.5 text-sm"
        >
          <option value="">Nobody yet</option>
          {/*
            Name and email together. The name alone cannot be trusted to
            identify one person: duplicate profiles for the same human exist in
            this data, and two identical options would record a choice nobody
            could later read back.
          */}
          {reviewers.map((r) => (
            <option key={r.id} value={r.id}>
              {r.email ? `${r.name} (${r.email})` : r.name}
            </option>
          ))}
        </select>
      </div>

      <label htmlFor="review-note" className="mt-4 block text-sm text-gray-700">
        Your note on this submission
      </label>
      <textarea
        id="review-note"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        rows={4}
        disabled={busy !== null}
        placeholder="What you checked, what you queried, anything the committee should know."
        className="mt-1 w-full rounded border border-gray-300 px-3 py-2 text-sm"
      />

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          onClick={() => void decide("approved")}
          disabled={busy !== null}
          className="rounded-lg bg-[#163D6D] px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          {busy === "approved" ? "Saving…" : "Reads as reasonable"}
        </button>
        <button
          onClick={() => void decide("second_look")}
          disabled={busy !== null}
          className="rounded-lg border border-amber-500 px-4 py-2 text-sm font-medium text-amber-800 disabled:opacity-50"
        >
          {busy === "second_look" ? "Saving…" : "Needs another look"}
        </button>
        {decidedAt && (
          <span className="text-xs text-gray-500">
            Last recorded {new Date(decidedAt).toLocaleString("en-CA")}
          </span>
        )}
      </div>

      {error && <p className="mt-2 text-sm text-red-700">{error}</p>}
    </div>
  );
}
