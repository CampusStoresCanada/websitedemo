"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import OrgLogo from "@/components/ui/OrgLogo";
import { leaveFrameProps, withEmbed } from "@/lib/admin/nav";
import { saveMyTopChoices, saveTopChoices } from "@/lib/actions/conference-meeting-preferences";
import {
  applyDirectoryView,
  departmentCounts,
  directoryPeople,
  directoryViewToParams,
  sortsPeople,
  type DirectoryListing,
  type DirectorySort,
  type DirectoryView,
} from "@/lib/conference/member-directory-filter";

/**
 * Browsing the floor by what people sell.
 *
 * The map's other half. Search matches name, description and booth number in
 * one box, because a reader holding a booth number and a reader holding half a
 * company name are the same person thirty seconds apart.
 *
 * Department chips are additive: picking two shows both, not the intersection.
 * Nobody looking for apparel AND drinkware wants the empty set — they want
 * both aisles.
 *
 * The whole view (search, chips, sort, Connected) lives in the URL. That is
 * what lets the toolkit's Export offer "Current view": it reads the same
 * params and the server applies the same applyDirectoryView.
 */
export default function MemberDirectory({
  listings,
  departments,
  mapHref,
  initialView,
  loginHref,
  topFive,
  variant = "exhibitors",
  embedded = false,
}: {
  listings: DirectoryListing[];
  departments: string[];
  mapHref: string;
  initialView: DirectoryView;
  /** Where to sign in and come back here. null when the reader is signed in. */
  loginHref: string | null;
  /** The reader's own top 5, when they are registered and can pick. */
  topFive: TopFive | null;
  /**
   * Which side of the floor this is. The Stores tab is the same tool shown to
   * an exhibitor: same search, sorts, URL view and Export; its chips are
   * provinces plus "Matches my market", and its cards list who is coming.
   */
  variant?: "exhibitors" | "stores";
  /**
   * Shown inside a Circle post (`?embed=1`): the map stays in the frame,
   * profiles and sign-in open in a new tab.
   */
  embedded?: boolean;
}) {
  const signedIn = loginHref === null;
  const stores = variant === "stores";
  const orgNoun = stores ? "Institution" : "Company";

  /**
   * The reader's top 5, saved through saveMyTopChoices (the action /me's
   * picker uses), or the company's through saveTopChoices (forOrgId)
   * picker uses — so this and /me are one list. Optimistic, rolled back on
   * failure: the save replaces the whole list, so a stale local copy must
   * never be the one that wins.
   */
  const [chosen, setChosen] = useState<string[]>(topFive?.chosen ?? []);
  const [saving, setSaving] = useState<string | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  const pickable = useMemo(() => new Set(topFive?.pickable ?? []), [topFive]);

  async function setInTopFive(orgId: string, add: boolean) {
    if (!topFive || saving) return;
    const before = chosen;
    const next = add ? [...before, orgId] : before.filter((id) => id !== orgId);
    setChosen(next);
    setSaving(orgId);
    setPickError(null);
    const result = topFive.forOrgId
      ? await saveTopChoices(topFive.conferenceId, topFive.forOrgId, next)
      : await saveMyTopChoices(topFive.conferenceId, next);
    setSaving(null);
    if (!result.success) {
      setChosen(before);
      setPickError(result.error ?? "Could not save your top 5.");
    }
  }
  const [query, setQuery] = useState(initialView.query);
  const [picked, setPicked] = useState<Set<string>>(new Set(initialView.departments));
  const [sort, setSort] = useState<DirectorySort>(initialView.sort);
  const [connectedOnly, setConnectedOnly] = useState(initialView.connectedOnly);
  const [marketOnly, setMarketOnly] = useState(initialView.marketOnly);

  const view = useMemo<DirectoryView>(
    () => ({ query, departments: [...picked].sort(), sort, connectedOnly, marketOnly }),
    [query, picked, sort, connectedOnly, marketOnly]
  );
  const shown = useMemo(() => applyDirectoryView(listings, view), [listings, view]);
  const peopleRows = useMemo(
    () => (sortsPeople(sort) ? directoryPeople(listings, view) : []),
    [listings, view, sort]
  );
  const counts = useMemo(() => departmentCounts(listings), [listings]);
  const connectedCount = useMemo(() => listings.filter((l) => l.connected).length, [listings]);
  const marketCount = useMemo(() => listings.filter((l) => l.inMarket).length, [listings]);

  /**
   * Same rule as the map's ?find=: replaceState, debounced, never a push and
   * never router.replace (a server round trip per keystroke for data that has
   * not changed). Params this list does not own are left alone.
   */
  const urlTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (urlTimer.current) clearTimeout(urlTimer.current);
    urlTimer.current = setTimeout(() => {
      const url = new URL(window.location.href);
      for (const key of ["q", "dept", "sort", "connected", "market"]) url.searchParams.delete(key);
      directoryViewToParams(view).forEach((value, key) => url.searchParams.append(key, value));
      if (url.toString() !== window.location.href) {
        window.history.replaceState(window.history.state, "", url.toString());
      }
    }, 300);
    return () => {
      if (urlTimer.current) clearTimeout(urlTimer.current);
    };
  }, [view]);

  function toggle(dept: string) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(dept)) next.delete(dept);
      else next.add(dept);
      return next;
    });
  }

  const filtersOn = picked.size > 0 || connectedOnly || marketOnly;
  const chip = (on: boolean) =>
    `rounded-full px-3 py-1.5 text-sm font-medium ${
      on ? "bg-[#163D6D] text-white" : "border border-gray-300 text-gray-700 hover:border-gray-400"
    }`;

  const topFiveFor = (l: DirectoryListing) =>
    topFive && pickable.has(l.orgId) ? (
      <TopFiveButton
        inTopFive={chosen.includes(l.orgId)}
        full={chosen.length >= topFive.limit}
        limit={topFive.limit}
        count={chosen.length}
        // A store meets in the vendor's suite, so "no suite" never applies to one.
        connected={stores || l.connected}
        noun={stores ? "stores" : "companies"}
        company={!!topFive.forOrgId}
        saving={saving === l.orgId}
        onToggle={(add) => setInTopFive(l.orgId, add)}
      />
    ) : null;

  return (
    <div className="space-y-3">
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={
          stores
            ? "Search by institution, person or province"
            : signedIn
              ? "Search by company, person, booth number or what they sell"
              : "Search by company, booth number or what they sell"
        }
        // 16px minimum, or iOS zooms the page on focus.
        className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-base"
        aria-label={stores ? "Search the stores coming" : "Search the exhibitor directory"}
      />

      <div className="flex flex-wrap gap-2">
        {stores && (
          <InfoPopover
            label="What does Matches my market mean?"
            trigger={
              <button
                type="button"
                onClick={() => setMarketOnly((v) => !v)}
                aria-pressed={marketOnly}
                className={chip(marketOnly)}
              >
                Matches my market ({marketCount})
              </button>
            }
          >
            <span className="block font-semibold text-gray-900">Matches my market</span>
            Stores that buy in your categories: the stores in Your Market on your page, plus any
            store that has named a buyer for one of your categories. It comes from what stores
            told us in the benchmarking survey and their conference reminders. People marked
            &ldquo;Buys&rdquo; are the ones who buy your categories.
          </InfoPopover>
        )}
        {!stores && connectedCount > 0 && (
          <button
            type="button"
            onClick={() => setConnectedOnly((v) => !v)}
            aria-pressed={connectedOnly}
            className={chip(connectedOnly)}
          >
            Connected Exhibitors ({connectedCount})
          </button>
        )}
        {departments.map((d) => (
          <button
            key={d}
            type="button"
            onClick={() => toggle(d)}
            aria-pressed={picked.has(d)}
            className={chip(picked.has(d))}
          >
            {d} ({counts.get(d) ?? 0})
          </button>
        ))}
        {filtersOn && (
          <button
            type="button"
            onClick={() => {
              setPicked(new Set());
              setConnectedOnly(false);
              setMarketOnly(false);
            }}
            className="px-2 py-1.5 text-sm font-medium text-gray-500 underline"
          >
            Clear
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-gray-500">
          {sortsPeople(sort)
            ? `${peopleRows.length} ${peopleRows.length === 1 ? "person" : "people"}`
            : `${shown.length} of ${listings.length} ${stores ? "stores" : "exhibitors"}`}
        </p>
        <label className="flex items-center gap-2 text-sm text-gray-600">
          Sort
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value as DirectorySort)}
            // 16px, or iOS zooms the page when it opens.
            className="rounded-md border border-gray-300 bg-white px-2 py-1 text-base"
          >
            <option value="name">{orgNoun} A to Z</option>
            <option value="name_desc">{orgNoun} Z to A</option>
            {!stores && <option value="booth">Booth number</option>}
            <option value="people">People A to Z</option>
            <option value="people_desc">People Z to A</option>
          </select>
        </label>
      </div>

      {pickError && (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {pickError}
        </p>
      )}

      {sortsPeople(sort) ? (
        peopleRows.length === 0 ? (
          <p className="rounded-lg border border-gray-200 bg-white p-4 text-sm text-gray-600">
            {signedIn
              ? "No names to show for this. Try a shorter search, or clear the filters."
              : "Sign in to see people's names."}
          </p>
        ) : (
          // One row per person. Their organisation is a link back to its card.
          <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
            {peopleRows.map(({ person, listing }, i) => (
              <li key={`${listing.orgId}|${person.name}|${i}`} className="flex items-start gap-3 px-3 py-2.5">
                <OrgLogo name={listing.name} logoUrl={listing.logoUrl} className="mt-0.5 h-8 w-8 flex-shrink-0 rounded" />
                <div className="min-w-0 flex-1 text-sm">
                  <p>
                    <span className="font-semibold text-gray-900">{person.name}</span>
                    {person.title && <span className="text-gray-500"> · {person.title}</span>}
                  </p>
                  <p className="text-gray-600">
                    {listing.slug ? (
                      <Link href={`/org/${listing.slug}`} {...leaveFrameProps(embedded)} className="font-medium text-[#163D6D] hover:underline">
                        {listing.name}
                      </Link>
                    ) : (
                      listing.name
                    )}
                    {listing.booths.length > 0 && (
                      <span className="tabular-nums text-gray-500"> · Booth {listing.booths.join(", ")}</span>
                    )}
                    {stores && listing.departments.length > 0 && (
                      <span className="text-gray-500"> · {listing.departments.join(", ")}</span>
                    )}
                  </p>
                  <BuysLine buys={person.buys} />
                  {person.email && (
                    <a href={`mailto:${person.email}`} className="break-all text-[#163D6D] hover:underline">
                      {person.email}
                    </a>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )
      ) : shown.length === 0 ? (
        <p className="rounded-lg border border-gray-200 bg-white p-4 text-sm text-gray-600">
          Nothing matches that. Try a shorter search, or clear the filters.
        </p>
      ) : (
        <ul className="space-y-2">
          {shown.map((l) => (
            <li key={l.orgId} className="rounded-lg border border-gray-200 bg-white p-3">
              <div className="flex items-start gap-3">
                <OrgLogo name={l.name} logoUrl={l.logoUrl} className="h-10 w-10 flex-shrink-0 rounded" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <p className="text-base font-semibold text-gray-900">{l.name}</p>
                    {l.booths.length > 0 && (
                      <span className="text-sm font-medium tabular-nums text-[#163D6D]">
                        {l.booths.length === 1 ? "Booth " : "Booths "}
                        {l.booths.map((b, i) => (
                          <span key={b}>
                            {i > 0 ? ", " : ""}
                            {/* The number IS the way to the floor: tap it, see the booth. */}
                            <Link href={withEmbed(`${mapHref}?find=${encodeURIComponent(b)}`, embedded)} className="hover:underline">
                              {b}
                            </Link>
                          </span>
                        ))}
                      </span>
                    )}
                    {stores && l.departments.length > 0 && (
                      <span className="text-sm text-gray-500">{l.departments.join(", ")}</span>
                    )}
                  </div>

                  {(l.connected || l.inMarket) && (
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      {l.connected && <ConnectedBadge canPick={topFive !== null && pickable.has(l.orgId)} signedIn={signedIn} />}
                      {l.inMarket && (
                        <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-800">
                          Matches my market
                        </span>
                      )}
                    </div>
                  )}

                  {l.description && (
                    <p className="mt-1 line-clamp-2 text-sm text-gray-600">{l.description}</p>
                  )}
                  {!stores && l.departments.length > 0 && (
                    <p className="mt-1 text-xs text-gray-500">{l.departments.join(" · ")}</p>
                  )}

                  {l.contacts.length > 0 && (
                    <ul className="mt-2 space-y-1 text-sm">
                      {l.contacts.map((c) => (
                        <li key={`${c.name}|${c.email ?? ""}`} className="text-gray-700">
                          <span className="font-medium">{c.name}</span>
                          {c.title && <span className="text-gray-500"> · {c.title}</span>}
                          {c.email && (
                            <>
                              {" · "}
                              <a href={`mailto:${c.email}`} className="text-[#163D6D] hover:underline break-all">
                                {c.email}
                              </a>
                            </>
                          )}
                          <BuysLine buys={c.buys} />
                        </li>
                      ))}
                    </ul>
                  )}
                  {stores && (
                    <p className="mt-1 text-xs text-gray-500">
                      {l.unlistedPeople > 0
                        ? l.contacts.length > 0
                          ? `+${l.unlistedPeople} more not listed`
                          : `${l.unlistedPeople} registered, not listed`
                        : l.contacts.length === 0
                          ? "Registered. Names not added yet."
                          : null}
                    </p>
                  )}

                  <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">
                    {topFiveFor(l)}
                    {l.slug && (
                      <Link href={`/org/${l.slug}`} {...leaveFrameProps(embedded)} className="font-medium text-[#163D6D] hover:underline">
                        Profile
                      </Link>
                    )}
                    {l.booths.length > 0 && (
                      // Straight to the map with the search already filled in —
                      // the reader's next move is almost always "where is that".
                      <Link
                        href={withEmbed(`${mapHref}?find=${encodeURIComponent(l.name)}`, embedded)}
                        className="font-medium text-[#163D6D] hover:underline"
                      >
                        Find on map
                      </Link>
                    )}
                  </div>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {loginHref && (
        <p className="text-sm text-gray-500">
          <Link href={loginHref} {...leaveFrameProps(embedded)} className="font-medium text-[#163D6D] hover:underline">
            Sign in
          </Link>{" "}
          to see who to contact at each company.
        </p>
      )}
    </div>
  );
}

/** "Buys Apparel · Gifts": the viewer's categories this person buys. */
function BuysLine({ buys }: { buys?: string[] }) {
  if (!buys || buys.length === 0) return null;
  return (
    <span className="ml-0 mt-0.5 flex flex-wrap gap-1">
      {buys.map((b) => (
        <span key={b} className="rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-800">
          Buys {b}
        </span>
      ))}
    </span>
  );
}

type TopFive = {
  conferenceId: string;
  /**
   * Set when this is a COMPANY's list (an exhibitor picking stores): saved with
   * saveTopChoices, the org page's own save, so the two are one list. Unset
   * for a delegate's own list. Steve, 2026-12-02: an exhibitor's organization
   * picks who it meets, its staff don't.
   */
  forOrgId?: string;
  chosen: string[];
  /** The companies this reader may pick: the other side, and only who is coming. */
  pickable: string[];
  limit: number;
};

/**
 * A control with its explanation one tap away.
 *
 * Opens on hover for a mouse and on tap for a finger. Most people reading
 * this are on a phone, where a hover-only tooltip simply does not exist.
 */
function InfoPopover({
  trigger,
  label,
  children,
}: {
  trigger: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  return (
    <span
      ref={ref}
      className="relative inline-flex items-center gap-1"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      {trigger}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={label}
        className="rounded-full px-1 text-xs text-gray-400 hover:text-gray-700"
      >
        ⓘ
      </button>
      {open && (
        <span
          role="tooltip"
          className="absolute left-0 top-full z-20 mt-1 block w-64 rounded-lg border border-gray-200 bg-white p-3 text-xs font-normal leading-relaxed text-gray-700 shadow-lg"
        >
          {children}
        </span>
      )}
    </span>
  );
}

/**
 * Connected Exhibitor, with what it means one tap away.
 *
 * Meetings are not scheduled yet, so the useful thing to say is "you could
 * meet them", not "you are meeting them".
 */
function ConnectedBadge({ canPick, signedIn }: { canPick: boolean; signedIn: boolean }) {
  return (
    <InfoPopover
      label="What is a Connected Exhibitor?"
      trigger={
        <span className="rounded-full bg-[#163D6D]/10 px-2 py-0.5 text-xs font-medium text-[#163D6D]">
          Connected Exhibitor
        </span>
      }
    >
      <span className="block font-semibold text-gray-900">A potential meeting</span>
      On Tuesday this company hosts small groups of buyers in its booth. Meetings aren&apos;t
      scheduled yet.{" "}
      {canPick
        ? "To ask for one, add them to your top 5."
        : signedIn
          ? "Stores registered for the conference ask for one by adding them to their top 5."
          : "Stores ask for one by adding them to their top 5."}
    </InfoPopover>
  );
}

/**
 * Add to / remove from the reader's top 5, right on the card.
 *
 * ⛔ Offered for EVERY exhibitor, not only Connected ones. A pick of a company
 * without a suite cannot become a meeting this year, but it is still recorded
 * on purpose (see PresentOrg.takesMeetings): it is the demand signal. The
 * explainer says so, so nobody thinks they have booked something.
 */
function TopFiveButton({
  inTopFive,
  full,
  limit,
  count,
  connected,
  noun = "companies",
  company = false,
  saving,
  onToggle,
}: {
  inTopFive: boolean;
  full: boolean;
  limit: number;
  count: number;
  connected: boolean;
  /** What is being picked: "companies" for a store, "stores" for an exhibitor. */
  noun?: string;
  /** The company's one list, not the reader's own. */
  company?: boolean;
  saving: boolean;
  onToggle: (add: boolean) => void;
}) {
  const button = inTopFive ? (
    <button
      type="button"
      onClick={() => onToggle(false)}
      disabled={saving}
      aria-pressed="true"
      className="rounded-full bg-emerald-600 px-3 py-1 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-60"
    >
      {saving ? "Saving…" : company ? "✓ In our top 5" : "✓ In your top 5"}
    </button>
  ) : (
    <button
      type="button"
      onClick={() => onToggle(true)}
      disabled={saving || full}
      aria-pressed="false"
      className="rounded-full border border-[#163D6D] px-3 py-1 text-sm font-medium text-[#163D6D] hover:bg-[#163D6D]/5 disabled:border-gray-300 disabled:text-gray-400"
    >
      {saving
        ? "Saving…"
        : full
          ? `Top 5 full (${count} of ${limit})`
          : company
            ? "+ Add to our top 5"
            : "+ Add to my top 5"}
    </button>
  );

  return (
    <InfoPopover label={company ? "What is our top 5?" : "What is my top 5?"} trigger={button}>
      <span className="block font-semibold text-gray-900">
        {company ? "Your company's top 5" : "Your top 5"}
      </span>
      {company
        ? `The ${noun} your company most wants to meet in your booth on Tuesday. We schedule as many as we can. Your company has one list: anyone who manages it can change it here or on your company page until the meeting schedule is locked.`
        : `The ${noun} you most want a Tuesday meeting with. We schedule as many as we can. You can change them here or on your own page until the meeting schedule is locked.`}
      {inTopFive && " Tap the button again to take them off."}
      {full && !inTopFive && ` You have picked ${limit}. Take one off to add this one.`}
      {!connected && (
        <span className="mt-2 block">
          This company isn&apos;t hosting Tuesday meetings this year, so we can&apos;t book one
          with them. You&apos;ll find them on the floor Wednesday and Thursday. Picking them still
          counts: it tells us you wanted to meet them.
        </span>
      )}
    </InfoPopover>
  );
}
