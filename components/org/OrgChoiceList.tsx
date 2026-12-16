"use client";

import { useState } from "react";
import Image from "next/image";
import type { PresentOrg } from "@/lib/actions/conference-meeting-preferences";

/**
 * A tick-list of the organizations at the conference. Used for both
 * "who do you want to meet" and "who would you rather not".
 *
 * Steve's spec, verbatim: checkbox, logo, name linked to the profile in a new
 * tab, then whether they take meetings. "Oh who is that?" — click the name,
 * read, come back to the selection. Nothing else on the row.
 *
 * ⛔ NO ORG TYPE ON THE ROW. Every candidate is a vendor partner, so printing
 * "Vendor Partner" eighty times says nothing and crowds out the one label that
 * does — whether they can actually hold a meeting.
 *
 * ⛔ TARGET="_blank" IS THE POINT. Going to read a profile must not lose a
 * half-finished selection; the list is still there when they come back.
 *
 * Shared rather than written twice: the two lists differ in what a tick MEANS,
 * not in how they look or behave, and two copies would drift the moment one got
 * a fix.
 *
 * ⛔ A FULL LIST MUST SAY SO. With a cap, the first version disabled every
 * unticked box at the cap and said nothing, and on a sixty-row alphabetical
 * list the ticked rows are scattered out of sight. Members read the greyed list
 * as "my picks are locked" (Jason Kack for Andrea, 2026-12-16, and others).
 * Nothing locks them: the server only caps the list. So at the cap the list
 * names the picks with a ✕ on each (the same words as the directory's top 5
 * button), and ticking a greyed row answers right there instead of ignoring
 * the click. Taking one off never adds the row they tried: they tick it again.
 *
 * ⚠️ The greyed boxes stay ENABLED at the cap. A disabled checkbox swallows the
 * click without an event, so the one moment someone needs telling would be
 * silent again. The tick is refused here and the controlled box stays clear.
 */
export default function OrgChoiceList({
  orgs,
  selectedIds,
  onToggle,
  disabled = false,
  /** Set when a cap applies: unticked rows grey out once it is reached. */
  limit,
  accentClassName = "accent-[#163D6D]",
}: {
  orgs: PresentOrg[];
  selectedIds: string[];
  onToggle: (orgId: string) => void;
  disabled?: boolean;
  limit?: number;
  accentClassName?: string;
}) {
  const atLimit = typeof limit === "number" && selectedIds.length >= limit;
  /** The greyed row someone just tried to tick, answered under that row. */
  const [triedId, setTriedId] = useState<string | null>(null);

  function toggle(orgId: string) {
    setTriedId(null);
    onToggle(orgId);
  }

  /*
    The picks by name, in the order they were ticked. A saved pick whose
    company has since left the list still counts toward the cap and has no row
    to untick, so it is named here too, or it would hold a slot nobody can free.
  */
  const picks = selectedIds.map((id) => ({
    id,
    name: orgs.find((o) => o.id === id)?.name ?? "A pick that is no longer listed",
  }));

  const takeOneOff = (
    <span className="mt-2 flex flex-wrap gap-2">
      {picks.map((pick) => (
        <button
          key={pick.id}
          type="button"
          onClick={() => toggle(pick.id)}
          disabled={disabled}
          aria-label={`Take ${pick.name} off`}
          className="rounded-full border border-amber-300 bg-white px-3 py-1 text-xs font-medium text-gray-900 hover:border-amber-500 hover:bg-amber-100 disabled:opacity-60"
        >
          {pick.name} <span aria-hidden>✕</span>
        </button>
      ))}
    </span>
  );

  return (
    <div className="space-y-2">
      {atLimit && !disabled ? (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          You have picked {limit}, the most you can. Take one off to choose someone else:
          {takeOneOff}
        </div>
      ) : null}

      <ul className="divide-y divide-gray-200 rounded-md border border-gray-200">
        {orgs.map((org) => {
          const isSelected = selectedIds.includes(org.id);
          // Only unticked rows grey out at the cap, so the tick that frees a slot
          // always looks live.
          const isFull = atLimit && !isSelected;
          const isLocked = disabled || isFull;

          return (
            <li key={org.id}>
              <label
                className={`flex items-center gap-3 px-3 py-2 ${
                  disabled
                    ? "opacity-50"
                    : isFull
                      ? "cursor-pointer opacity-50"
                      : "cursor-pointer hover:bg-gray-50"
                }`}
              >
                <input
                  type="checkbox"
                  checked={isSelected}
                  disabled={disabled}
                  aria-disabled={isLocked || undefined}
                  onChange={() => (isFull ? setTriedId(org.id) : toggle(org.id))}
                  className={`h-4 w-4 shrink-0 rounded border-gray-300 ${accentClassName}`}
                />

                <span className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded bg-gray-100">
                  {org.logoUrl ? (
                    <Image
                      src={org.logoUrl}
                      alt=""
                      width={32}
                      height={32}
                      className="h-8 w-8 object-contain"
                      unoptimized
                    />
                  ) : (
                    <span className="text-[10px] font-semibold text-gray-500">
                      {org.name.slice(0, 2).toUpperCase()}
                    </span>
                  )}
                </span>

                <span className="min-w-0 flex-1 truncate text-sm text-gray-900">
                  {org.slug ? (
                    <a
                      href={`/org/${org.slug}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      // Stop the label from toggling the box when they meant to read.
                      onClick={(event) => event.stopPropagation()}
                      className="font-medium text-[#163D6D] hover:underline"
                    >
                      {org.name}
                    </a>
                  ) : (
                    <span className="font-medium">{org.name}</span>
                  )}
                  {org.showsMeetingCapability ? (
                    <span className="text-gray-500">
                      {" · "}
                      {org.takesMeetings ? "Connected Exhibitor" : "No CSC scheduled meetings"}
                    </span>
                  ) : null}
                </span>
              </label>

              {isFull && triedId === org.id ? (
                <div
                  role="status"
                  className="mx-3 mb-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
                >
                  You have picked {limit}. Take one off to add {org.name}:
                  {takeOneOff}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
