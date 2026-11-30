"use client";

import { useState } from "react";
import Link from "next/link";
import { parseUTC } from "@/lib/utils";

interface Submission {
  id: string;
  organizationName: string;
  organizationSlug: string;
  status: string;
  submittedAt: string | null;
  updatedAt: string | null;
  verifiedBy: string | null;
  verifiedAt: string | null;
  flagCount: number;
  /** The reasonableness review: who is reading it, and what they said. */
  reviewerId: string | null;
  reviewerName: string | null;
  reviewOutcome: "approved" | "second_look" | null;
}

/*
  ⛔ "mine" is a filter, not a separate page. A reviewer's queue is this list
  with one box ticked; a page of its own would be a second place the same rows
  live, and the two would start disagreeing about status the first time one of
  them was changed.
*/
type Filter = "all" | "draft" | "submitted" | "verified" | "mine" | "unreviewed";

interface SubmissionsTableProps {
  submissions: Submission[];
  fiscalYear: number;
  /** Who is looking, so "Assigned to me" can mean anything. */
  viewerId: string | null;
}

const STATUS_BADGE: Record<string, { label: string; color: string }> = {
  draft: { label: "In Progress", color: "bg-amber-100 text-amber-700" },
  submitted: { label: "Submitted", color: "bg-green-100 text-green-700" },
};

export default function SubmissionsTable({
  submissions,
  fiscalYear,
  viewerId,
}: SubmissionsTableProps) {
  const [filter, setFilter] = useState<Filter>("all");
  const [sortBy, setSortBy] = useState<"name" | "status" | "date" | "flags" | "reviewer">("name");

  const filtered = submissions.filter((s) => {
    if (filter === "all") return true;
    if (filter === "verified") return s.verifiedBy !== null;
    if (filter === "mine") return viewerId !== null && s.reviewerId === viewerId;
    // Submitted and nobody has said whether it reads as reasonable yet.
    if (filter === "unreviewed") return s.status === "submitted" && s.reviewOutcome === null;
    return s.status === filter;
  });

  const sorted = [...filtered].sort((a, b) => {
    switch (sortBy) {
      case "name":
        return a.organizationName.localeCompare(b.organizationName);
      case "status":
        return a.status.localeCompare(b.status);
      case "date":
        return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
      case "flags":
        return b.flagCount - a.flagCount;
      // Unassigned last, so the column sorts into "who still needs handing out".
      case "reviewer":
        return (a.reviewerName ?? "\uffff").localeCompare(b.reviewerName ?? "\uffff");
      default:
        return 0;
    }
  });

  const counts = {
    all: submissions.length,
    draft: submissions.filter((s) => s.status === "draft").length,
    submitted: submissions.filter((s) => s.status === "submitted").length,
    verified: submissions.filter((s) => s.verifiedBy !== null).length,
    mine: viewerId
      ? submissions.filter((s) => s.reviewerId === viewerId).length
      : 0,
    unreviewed: submissions.filter(
      (s) => s.status === "submitted" && s.reviewOutcome === null,
    ).length,
  };

  return (
    <div>
      {/* Filter tabs */}
      <div className="flex gap-1 mb-4 bg-gray-100 p-1 rounded-lg w-fit">
        {(["all", "mine", "unreviewed", "draft", "submitted", "verified"] as Filter[]).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
              filter === f
                ? "bg-white text-gray-900 shadow-sm"
                : "text-gray-600 hover:text-gray-900"
            }`}
          >
            {f === "all"
              ? "All"
              : f === "mine"
                ? "Assigned to me"
                : f === "unreviewed"
                  ? "Awaiting review"
                  : f === "draft"
                    ? "Drafts"
                    : f === "submitted"
                      ? "Submitted"
                      : "Verified"}
            <span className="ml-1.5 text-gray-400">{counts[f]}</span>
          </button>
        ))}
      </div>

      {/* Table */}
      {/*
        ⛔ overflow-x-auto, not overflow-hidden. Six columns do not fit a narrow
        window, and hidden silently clipped the last one — the View link, the
        only way into a submission — straight off the right edge with no scroll
        bar to say so. Scrolling keeps every column reachable; min-w sets where
        the squeeze stops, so the org name wraps instead of the row collapsing.
      */}
      <div className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-x-auto">
        <table className="w-full min-w-[780px]">
          <thead>
            <tr className="border-b border-gray-100">
              {[
                { key: "name", label: "Organization" },
                { key: "status", label: "Status" },
                { key: "date", label: "Last Updated" },
                { key: "flags", label: "Flags" },
                { key: "reviewer", label: "Reviewer" },
              ].map((col) => (
                <th
                  key={col.key}
                  onClick={() => setSortBy(col.key as typeof sortBy)}
                  className="text-left px-4 py-3 text-xs font-semibold text-gray-500 uppercase tracking-wider cursor-pointer hover:text-gray-700 whitespace-nowrap"
                >
                  {col.label}
                  {sortBy === col.key && (
                    <span className="ml-1 text-[#EE2A2E]">&#9662;</span>
                  )}
                </th>
              ))}
              {/* Pinned with its column below, so the header stays aligned when scrolled. */}
              <th className="sticky right-0 w-20 border-l border-gray-100 bg-white" />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-50">
            {sorted.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-sm text-gray-500">
                  No submissions found.
                </td>
              </tr>
            ) : (
              sorted.map((s) => {
                const badge = STATUS_BADGE[s.status] ?? STATUS_BADGE.draft;
                return (
                  <tr key={s.id} className="group hover:bg-gray-50 transition-colors">
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium text-gray-900">
                          {s.organizationName}
                        </span>
                        {s.verifiedBy && (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-100 text-[#D92327]">
                            Verified
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${badge.color}`}
                      >
                        {badge.label}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-xs text-gray-500 whitespace-nowrap">
                      {s.updatedAt
                        ? parseUTC(s.updatedAt).toLocaleDateString("en-CA", {
                            month: "short",
                            day: "numeric",
                            year: "numeric",
                          })
                        : "—"}
                    </td>
                    <td className="px-4 py-3">
                      {s.flagCount > 0 ? (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-700">
                          {s.flagCount}
                        </span>
                      ) : (
                        <span className="text-xs text-gray-400">&mdash;</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-col gap-0.5">
                        <span className="text-xs text-gray-700">
                          {s.reviewerName ?? (
                            <span className="text-gray-400">Unassigned</span>
                          )}
                        </span>
                        {s.reviewOutcome === "approved" && (
                          <span className="text-[10px] font-medium text-green-700">
                            Reads as reasonable
                          </span>
                        )}
                        {s.reviewOutcome === "second_look" && (
                          <span className="text-[10px] font-medium text-amber-700">
                            Needs another look
                          </span>
                        )}
                      </div>
                    </td>
                    {/*
                      ⛔ Pinned, not merely scrollable. This is the only way
                      into a submission, and at a narrow window it was the
                      column that went over the edge. It needs its own
                      background because scrolled cells pass underneath it,
                      and group-hover so a pinned cell still tints with its row.
                    */}
                    <td className="sticky right-0 border-l border-gray-100 bg-white px-4 py-3 text-right whitespace-nowrap group-hover:bg-gray-50">
                      <Link
                        href={`/benchmarking/admin/${fiscalYear}/submissions/${s.id}`}
                        className="text-xs text-[#EE2A2E] hover:underline font-medium"
                      >
                        View
                      </Link>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
