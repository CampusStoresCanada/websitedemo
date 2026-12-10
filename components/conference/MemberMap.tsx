"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { FloorPlanSurface } from "@/lib/conference/floor-surfaces";
import type { MappedThing } from "@/lib/conference/member-map";
import { leaveFrameProps, withEmbed } from "@/lib/admin/nav";
import { explainMatch, type MatchReason } from "@/lib/explore/intent-search";
import {
  boundsOf, fitView, frameRect, isDrag, isFitted, panBy, walkBetween, zoomAt, type ViewBox,
} from "@/lib/conference/map-view";

/**
 * Finding something at the conference, on a phone, standing up.
 *
 * The sales floor plan answers "which booths are left". This answers "where is
 * that company" — so search is the primary control, not a decoration, and a
 * match highlights in place rather than filtering the map down. Someone
 * looking for Bardown wants to see Bardown AND what is around it, because the
 * next question is always "what else is near there".
 *
 * The same fractional coordinates the print book uses, drawn into a viewBox.
 * No pan/zoom yet: one surface fits a phone screen at this scale, and a custom
 * gesture layer that fights native pinch is worse than none.
 */

const VIEW_W = 1000;
const VIEW_H = 700;

/**
 * The embedded map's width: the frame's, unless the plan's 10:7 would then be
 * taller than the space left. That space is the container's height less the
 * card slot below the map (h-28, 7rem) and the gap above it (0.5rem); the
 * 2px is the svg's border, which sits outside the aspect ratio.
 */
const EMBED_MAP_WIDTH = "min(100cqw, calc((100cqh - 7.5rem - 2px) * 10 / 7 + 2px))";

/**
 * The exhibitor list's current view, carried onto the map.
 *
 * Pick Apparel and Connected Exhibitors in the list, switch to Map, and the
 * same companies stay lit. Worked out on the server by the list's own
 * applyDirectoryView, so the map can never disagree with the list about who
 * is in the view.
 */
export type ListView = {
  orgIds: string[];
  /** "Apparel · Connected Exhibitors", for the banner. */
  label: string;
  /** Back to the list with the same view. */
  listHref: string;
};

export default function MemberMap({
  surfaces,
  things,
  initialQuery = "",
  meeting,
  listView = null,
  directoryHref,
  embedded = false,
}: {
  surfaces: FloorPlanSurface[];
  things: MappedThing[];
  /** From the directory's "Find on map" — arrive already searching. */
  initialQuery?: string;
  /**
   * From a schedule's "Show on map": the booth a meeting is in, and the booth
   * of the meeting before it, so the map draws the walk between them.
   *
   * Named outright, never searched for. A search for "100" also finds Agency
   * 1008 by its name, and lights booth 1 beside booth 100; a meeting is in
   * one booth and the map should say which without being asked twice.
   */
  meeting?: { at: string; from?: string };
  listView?: ListView | null;
  /** The exhibitor list, for "See in list" on a selected company. */
  directoryHref: string;
  /**
   * Shown inside a Circle post (`?embed=1`): the list stays in the frame, a
   * company profile opens in a new tab.
   */
  embedded?: boolean;
}) {
  // The surface holding the incoming match, so a hand-off does not land on
  // floor 1 while the company is on floor 2.
  const initialSurface = (() => {
    const at = meeting
      ? things.find((t) => t.label.toLowerCase() === meeting.at.trim().toLowerCase())
      : null;
    if (at) return at.surfaceId;
    const q = initialQuery.trim().toLowerCase();
    if (!q) {
      // Arriving with the list's view: open on the floor where it starts.
      const fromList = listView ? things.find((t) => t.orgId && listView.orgIds.includes(t.orgId)) : null;
      return fromList?.surfaceId ?? surfaces[0]?.id ?? "";
    }
    const hit = things.find(
      (t) => t.label.toLowerCase().includes(q) || (t.orgName ?? "").toLowerCase().includes(q)
    );
    return hit?.surfaceId ?? surfaces[0]?.id ?? "";
  })();
  const [surfaceId, setSurfaceId] = useState(initialSurface);
  const [query, setQuery] = useState(initialQuery);
  const [listActive, setListActive] = useState(listView !== null);

  /** Stop showing the list's view: drop it from the URL too, so a reload agrees. */
  const clearListView = () => {
    setListActive(false);
    setSelected(null);
    const url = new URL(window.location.href);
    for (const key of ["q", "dept", "sort", "connected"]) url.searchParams.delete(key);
    window.history.replaceState(window.history.state, "", url.toString());
  };

  /**
   * Keep ?find= in step with the box, so a search can be shared, bookmarked,
   * and survives switching apps on a phone and coming back.
   *
   * replaceState, not push: one history entry per keystroke would turn the
   * back button into an undo-typing button and bury whatever page they came
   * from. And history.replaceState rather than router.replace, because the
   * latter re-runs the server component — a round trip per character to
   * re-render a map whose data has not changed.
   *
   * Debounced so the address bar is not rewritten mid-word.
   */
  const urlTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (urlTimer.current) clearTimeout(urlTimer.current);
    urlTimer.current = setTimeout(() => {
      const url = new URL(window.location.href);
      const q = query.trim();
      // Other params are preserved. This owns `find`, and a meeting's `at` and
      // `from`: left alone while the meeting is what is shown, dropped the
      // moment the reader searches for anything else, so a reload never draws
      // a stale walk.
      if (meeting && q.toLowerCase() === meeting.at.trim().toLowerCase()) return;
      if (q) url.searchParams.set("find", q);
      else url.searchParams.delete("find");
      url.searchParams.delete("at");
      url.searchParams.delete("from");
      if (url.toString() !== window.location.href) {
        window.history.replaceState(window.history.state, "", url.toString());
      }
    }, 300);
    return () => { if (urlTimer.current) clearTimeout(urlTimer.current); };
  }, [query]);
  const [selected, setSelected] = useState<MappedThing | null>(null);

  const surface = surfaces.find((s) => s.id === surfaceId) ?? surfaces[0];
  const onThisSurface = useMemo(
    () => things.filter((t) => t.surfaceId === surface?.id),
    [things, surface?.id]
  );

  const q = query.trim().toLowerCase();

  /**
   * The meeting the schedule sent them to, and the walk from the one before,
   * shown until the reader searches for something else. Both ends by booth
   * NUMBER: a meeting is in one booth even when the company holds two.
   */
  const pinned = useMemo(() => {
    if (!meeting) return null;
    const byLabel = (label: string) =>
      things.find((t) => t.label.toLowerCase() === label.trim().toLowerCase()) ?? null;
    const at = byLabel(meeting.at);
    if (!at) return null;
    const from = meeting.from ? byLabel(meeting.from) : null;
    return { at, from: from && from.entityId !== at.entityId ? from : null };
  }, [things, meeting]);
  const pinnedShown = pinned !== null && q === pinned.at.label.toLowerCase();
  // Memoised: the framing effect below depends on it, and a fresh object each
  // render would re-frame the map on every render.
  const walk = useMemo(
    () => (pinnedShown && pinned?.from ? { to: pinned.at, from: pinned.from } : null),
    [pinnedShown, pinned]
  );
  const walkShown = walk !== null;
  const listOrgIds = useMemo(
    () => new Set(listActive && listView ? listView.orgIds : []),
    [listActive, listView]
  );
  /**
   * Is anything being looked for? A typed search wins over the list's view:
   * typing is the more recent, more specific question. Clearing the box hands
   * the map back to the list's view rather than to nothing.
   */
  const usingList = q.length === 0 && listActive && listView !== null;
  const looking = q.length > 0 || usingList;
  // One matcher for every surface — the map, the exhibitor list and the
  // partners page all ask the same question of the same rules.
  const matched = useMemo(() => {
    const q = query.trim();
    if (pinnedShown) return [{ ...pinned.at, reason: "booth" as MatchReason }];
    if (!q) {
      if (!usingList) return [] as Array<MappedThing & { reason: MatchReason }>;
      // The list already decided who is in the view; nothing to explain.
      return things
        .filter((t) => t.orgId !== null && listOrgIds.has(t.orgId))
        .map((t) => ({ ...t, reason: "name" as MatchReason }));
    }
    const out: Array<MappedThing & { reason: MatchReason }> = [];
    for (const t of things) {
      const reason = explainMatch(
        {
          name: t.orgName ?? t.label,
          description: t.orgDescription,
          departments: t.departments,
          classes: t.classes,
          booths: [t.label],
          people: t.people,
        },
        q
      );
      if (reason) out.push({ ...t, reason });
    }
    return out;
  }, [things, query, usingList, listOrgIds, pinnedShown, pinned]);
  const matches = useMemo(() => new Set(matched.map((t) => t.entityId)), [matched]);

  // A hit on another floor is the most useful thing to say when the map looks
  // empty — otherwise someone concludes the company isn't at the show.
  const elsewhere = useMemo(() => {
    if (!looking) return [];
    return surfaces
      .filter((s) => s.id !== surface?.id)
      .map((s) => ({
        surface: s,
        count: matched.filter((t) => t.surfaceId === s.id).length,
      }))
      .filter((r) => r.count > 0);
  }, [surfaces, matched, surface?.id, looking]);

  const hereMatches = useMemo(
    () => matched.filter((t) => t.surfaceId === surface?.id),
    [matched, surface?.id]
  );
  const guessOnly = hereMatches.length > 0 && hereMatches.every((t) => t.reason === "guess");

  /**
   * One entry per company, not per booth.
   *
   * A company holding two adjacent booths is one answer to "who sells
   * hoodies", not two. Ungrouped, a 21-booth result listed MV Sport, Hotline
   * Apparel and four others twice each and pushed the map off a phone screen —
   * so the thing you searched for was the thing you could not see.
   */
  const groups = useMemo(() => {
    const byCompany = new Map<string, { key: string; name: string; things: typeof hereMatches }>();
    for (const t of hereMatches) {
      // Unsold booths have no company, so each stands alone under its number.
      const key = t.orgName ?? `booth:${t.entityId}`;
      const existing = byCompany.get(key);
      if (existing) existing.things.push(t);
      else byCompany.set(key, { key, name: t.orgName ?? t.label, things: [t] });
    }
    return [...byCompany.values()];
  }, [hereMatches]);

  /** The booths the selection covers, in floor order, for the card to name. */
  const selectedIds = useMemo(() => {
    if (!selected) return new Set<string>();
    if (!selected.orgName) return new Set([selected.entityId]);
    // A meeting is in ONE booth, not every booth the company holds. Ookami
    // (200 and 202) and Canadian Custom Apparel (108 and 110) meet any one
    // buyer in one of them; lighting both left the buyer guessing which.
    if (pinnedShown && selected.entityId === pinned.at.entityId) return new Set([selected.entityId]);
    return new Set(
      onThisSurface.filter((t) => t.orgName === selected.orgName).map((t) => t.entityId)
    );
  }, [selected, onThisSurface, pinnedShown, pinned]);

  const selectedBooths = useMemo(
    () =>
      onThisSurface
        .filter((t) => selectedIds.has(t.entityId))
        .map((t) => t.label)
        .sort((a, b) => {
          // "10" after "9" on a floor; compare numerically when both are.
          const na = Number(a), nb = Number(b);
          return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.localeCompare(b);
        }),
    [onThisSurface, selectedIds]
  );

  /**
   * One match is an answer, so show it. Several are a shortlist, so let them
   * choose. Highlighting a box red and leaving it at that assumes the reader
   * can see the whole floor at once — on a phone, held at arm's length in a
   * hall, they cannot.
   */
  useEffect(() => {
    // One COMPANY is an answer, even when it holds three booths.
    if (groups.length === 1) setSelected(groups[0].things[0]);
    else if (groups.length === 0) setSelected(null);
  }, [groups]);

  /**
   * Pan and zoom.
   *
   * Pointer events rather than separate mouse/touch paths, so one set of
   * handlers covers a finger, a trackpad and a mouse. `touch-action: none` on
   * the svg only — the browser must stop scrolling the PAGE when a drag starts
   * on the map, but everywhere else on the page still scrolls normally.
   */
  const [view, setView] = useState<ViewBox>(() => fitView(VIEW_W, VIEW_H));
  const svgRef = useRef<SVGSVGElement | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinchDist = useRef<number | null>(null);
  // Distinguishes a tap from the end of a drag, so panning never selects a
  // booth the reader was only sliding past.
  const dragged = useRef(false);
  const downAt = useRef({ x: 0, y: 0 });

  /** Client pixels → world units, via the rendered size. */
  const toWorld = useCallback((clientX: number, clientY: number) => {
    const el = svgRef.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    return {
      x: view.x + ((clientX - r.left) / r.width) * view.w,
      y: view.y + ((clientY - r.top) / r.height) * view.h,
    };
  }, [view]);

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    // Capture on the svg, not the box under the finger, so a drag that leaves
    // the map still tracks. And guarded: setPointerCapture throws
    // NotFoundError if the pointer has already been released — which is a
    // race, not a failure, and must not take the page down with it.
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Nothing to capture; the gesture simply ends early.
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    dragged.current = false;
    downAt.current = { x: e.clientX, y: e.clientY };
    pinchDist.current = null;
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pts = [...pointers.current.values()];
    const el = svgRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();

    if (pts.length >= 2) {
      const [a, b] = pts;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDist.current != null && dist > 0) {
        const mid = toWorld((a.x + b.x) / 2, (a.y + b.y) / 2);
        setView((v) => zoomAt(v, dist / pinchDist.current!, mid.x, mid.y, VIEW_W, VIEW_H));
        dragged.current = true;
      }
      pinchDist.current = dist;
      return;
    }

    const dx = ((e.clientX - prev.x) / r.width) * view.w;
    const dy = ((e.clientY - prev.y) / r.height) * view.h;
    // A finger never lands perfectly still. Counting any movement at all as a
    // drag swallowed most taps on a phone.
    if (isDrag(downAt.current, { x: e.clientX, y: e.clientY })) dragged.current = true;
    setView((v) => panBy(v, -dx, -dy, VIEW_W, VIEW_H));
  };

  /**
   * A tap, worked out from what is under the finger when it lifts.
   *
   * Not onClick on each booth. The svg captures the pointer on the way down
   * (so a drag that leaves the map still pans), and Chrome then sends the
   * click to the CAPTURING element — the svg — never the booth. Measured
   * 2026-12-02: every tap on a booth arrived at the svg and selected nothing.
   * elementFromPoint ignores capture, so it finds the booth that was tapped.
   */
  const tapAt = (clientX: number, clientY: number) => {
    const id = document.elementFromPoint(clientX, clientY)
      ?.closest("[data-entity]")?.getAttribute("data-entity");
    const thing = id ? onThisSurface.find((t) => t.entityId === id) : null;
    if (thing) setSelected(thing);
  };

  const endPointer = (e: React.PointerEvent<SVGSVGElement>) => {
    const lastFinger = pointers.current.size === 1 && pointers.current.has(e.pointerId);
    if (e.type === "pointerup" && lastFinger && !dragged.current) tapAt(e.clientX, e.clientY);
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinchDist.current = null;
  };

  /**
   * The scroll wheel belongs to the page; zooming takes a pinch or a held key.
   *
   * The map sits inside pages that scroll: the conference page, and a Circle
   * post whose feed scrolls around the frame. A plain wheel that zoomed the
   * map took the reader's scroll hostage the moment the pointer crossed it,
   * and because React's wheel listener is passive it could not even stop the
   * page, so both moved at once. Now a plain wheel scrolls past, and a
   * trackpad pinch (which Chrome reports as a wheel with ctrlKey) or a wheel
   * with Ctrl or Cmd held zooms. The same convention as an embedded Google map.
   *
   * A native listener, not onWheel: preventDefault only works on a listener
   * registered as non-passive, and without it a pinch would zoom the whole
   * page around the map.
   */
  const [wheelHint, setWheelHint] = useState<string | null>(null);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasSurface = Boolean(surface);
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) {
        // Let it scroll the page, and say how to zoom instead.
        const mac = /Mac|iPhone|iPad/.test(navigator.userAgent);
        setWheelHint(mac ? "Pinch, or hold \u2318 and scroll, to zoom the map" : "Hold Ctrl and scroll to zoom the map");
        if (hintTimer.current) clearTimeout(hintTimer.current);
        hintTimer.current = setTimeout(() => setWheelHint(null), 1500);
        return;
      }
      e.preventDefault();
      setWheelHint(null);
      const r = el.getBoundingClientRect();
      const fx = (e.clientX - r.left) / r.width;
      const fy = (e.clientY - r.top) / r.height;
      // A pinch arrives as many small deltas, a mouse notch as one of ~100.
      // Scaling by the delta keeps a pinch smooth; the clamp keeps a notch
      // from leaping.
      const delta = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
      const factor = Math.min(1.3, Math.max(1 / 1.3, Math.exp(-delta * 0.01)));
      setView((v) => zoomAt(v, factor, v.x + fx * v.w, v.y + fy * v.h, VIEW_W, VIEW_H));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      if (hintTimer.current) clearTimeout(hintTimer.current);
    };
  }, [hasSurface]);

  /**
   * Selecting something takes you TO it.
   *
   * Auto-select used to tell the reader the answer existed without moving the
   * map, which on a phone means the highlighted booth can be off screen —
   * knowing it is somewhere is not knowing where.
   */
  useEffect(() => {
    if (!selected) return;
    // Arriving on a walk, frame where it starts too: the reader is standing
    // there, so it is the part of the floor they can match to the room.
    const walkStart =
      walkShown && walk && selected.entityId === walk.to.entityId ? walk.from.entityId : null;
    const rects = onThisSurface
      .filter((t) => selectedIds.has(t.entityId) || t.entityId === walkStart)
      .map((t) => ({ x: t.x * VIEW_W, y: t.y * VIEW_H, w: t.w * VIEW_W, h: t.h * VIEW_H }));
    const bounds = boundsOf(rects);
    // Two booths need less padding than one to keep both on a phone screen.
    if (bounds) setView(frameRect(bounds, VIEW_W, VIEW_H, walkStart ? 2 : undefined));
  }, [selected, selectedIds, onThisSurface, walkShown, walk]);

  if (!surface) {
    return <p className="text-sm text-gray-500">No floor plan has been published yet.</p>;
  }

  return (
    // Embedded, the map fills a fixed-height frame (a Circle post): everything
    // else keeps its natural height and the map takes what is left, so the
    // frame never scrolls inside a page that is already scrolling.
    <div className={embedded ? "flex min-h-0 flex-1 flex-col gap-2" : "space-y-3"}>
      <div className="relative">
        <input
          value={query}
          onChange={(e) => { setQuery(e.target.value); setSelected(null); }}
          placeholder="Find a company, booth number or what they sell"
          // text-base, not text-sm: anything under 16px makes iOS zoom the page
          // on focus, which throws away the map position.
          className="w-full rounded-lg border border-gray-300 px-3 py-2.5 pr-10 text-base"
          aria-label="Find a company, booth number or what they sell"
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              // Take the top result. With one match it is already selected, so
              // this is for the shortlist case — Enter should not require
              // choosing between fifteen chips before anything happens.
              e.preventDefault();
              if (groups.length > 0) setSelected(groups[0].things[0]);
            } else if (e.key === "Escape") {
              // Clear rather than blur. On a phone the keyboard is covering
              // the map, and getting rid of the search is what someone wants
              // when they hit Escape — an empty box with focus is fine.
              e.preventDefault();
              setQuery("");
              setSelected(null);
            }
          }}
        />
        {query && (
          <button
            type="button"
            onClick={() => { setQuery(""); setSelected(null); }}
            aria-label="Clear search"
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full px-2 py-1 text-lg leading-none text-gray-400 hover:text-gray-700"
          >
            &times;
          </button>
        )}
      </div>

      {surfaces.length > 1 && (
        <div className="flex flex-wrap gap-2">
          {surfaces.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => { setSurfaceId(s.id); setSelected(null); }}
              className={`rounded-full px-3 py-1.5 text-sm font-medium ${
                s.id === surface.id
                  ? "bg-[#163D6D] text-white"
                  : "border border-gray-300 text-gray-700 hover:border-gray-400"
              }`}
            >
              {s.name}
            </button>
          ))}
        </div>
      )}

      {usingList && listView && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-[#163D6D]/20 bg-[#163D6D]/5 px-3 py-2 text-sm">
          <span className="text-gray-700">
            From your list: <span className="font-medium text-gray-900">{listView.label}</span>
          </span>
          <Link href={listView.listHref} className="font-medium text-[#163D6D] hover:underline">
            Back to list
          </Link>
          <button type="button" onClick={clearListView} className="font-medium text-gray-500 underline">
            Show everyone
          </button>
        </div>
      )}

      {looking && (
        <div className="space-y-2">
          <p className="text-sm text-gray-600">
            {hereMatches.length > 0
              ? guessOnly
                // The whole point of tracking the reason: an inference has to
                // look like one. "We think" is the honest verb for a synonym
                // landing on a category a CSC admin may have guessed at.
                ? `We think ${hereMatches.length === 1 ? "this one does" : `these ${hereMatches.length} do`} that`
                : `${hereMatches.length} match${hereMatches.length === 1 ? "" : "es"} on ${surface.name}`
              : elsewhere.length > 0
                ? `Nothing matching on ${surface.name}`
                : // Nowhere at all is a different answer from "not on this
                  // floor", and the reader needs to stop looking.
                  "No match — they may not be exhibiting this year."}
            {elsewhere.map((r) => (
              <button
                key={r.surface.id}
                type="button"
                onClick={() => setSurfaceId(r.surface.id)}
                className="ml-2 font-medium text-[#163D6D] underline"
              >
                {r.count} on {r.surface.name}
              </button>
            ))}
          </p>

          {/* A shortlist, not a filter of the map: the boxes stay where they
              are so the reader keeps their bearings. */}
          {groups.length > 1 && (
            // Scrolls rather than growing: the map must stay on screen, which
            // is the whole reason someone is looking at this page.
            <ul className={`flex flex-wrap gap-2 overflow-y-auto ${embedded ? "max-h-20" : "max-h-32"}`}>
              {groups.map((g) => {
                const on = g.things.some((t) => selectedIds.has(t.entityId));
                return (
                  <li key={g.key}>
                    <button
                      type="button"
                      onClick={() => setSelected(g.things[0])}
                      aria-pressed={on}
                      className={`rounded-full px-3 py-1.5 text-sm font-medium ${
                        on
                          ? "bg-[#EE2A2E] text-white"
                          : "border border-gray-300 text-gray-700 hover:border-gray-400"
                      }`}
                    >
                      {g.name}
                      <span className="ml-1 tabular-nums opacity-70">
                        {g.things.map((t) => t.label).join(", ")}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {/* Embedded: the map and its card share the height left over. The map
          is as wide as the frame allows while its 10:7 (plus the card below
          it) still fits; the svg must keep that aspect, or toWorld's
          pixel-to-plan arithmetic is off by the letterbox. Any height the map
          cannot use falls below the card, not between the two. */}
      <div
        className={embedded ? "min-h-0 flex-1" : undefined}
        style={embedded ? { containerType: "size" } : undefined}
      >
      <div
        className={embedded ? "mx-auto space-y-2" : "space-y-3"}
        style={embedded ? { width: EMBED_MAP_WIDTH } : undefined}
      >
      <div className="relative">
        {!isFitted(view, VIEW_W) && (
          <button
            type="button"
            onClick={() => setView(fitView(VIEW_W, VIEW_H))}
            className="absolute right-2 top-2 z-10 rounded-md border border-gray-300 bg-white/95 px-2.5 py-1.5 text-xs font-semibold text-gray-700 shadow-sm hover:border-gray-400"
          >
            Whole floor
          </button>
        )}
        <svg
          ref={svgRef}
          viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          // touch-action:none stops the browser scrolling the page out from
          // under a drag that started on the map. Scoped to the svg, so the
          // rest of the page still scrolls with a finger as normal.
          className={`w-full touch-none rounded-lg border border-gray-200 bg-white ${embedded ? "block" : ""}`}
          role="img"
          aria-label={`Map: ${surface.name}`}
        >
          {surface.imageUrl ? (
            <image href={surface.imageUrl} x={0} y={0} width={VIEW_W} height={VIEW_H}
                   preserveAspectRatio="none" />
          ) : (
            <rect x={0} y={0} width={VIEW_W} height={VIEW_H} fill="#f7f7f6" />
          )}

          {onThisSurface.map((t) => {
            const x = t.x * VIEW_W, y = t.y * VIEW_H, w = t.w * VIEW_W, h = t.h * VIEW_H;
            const isMatch = matches.has(t.entityId);
            // De-emphasise by COLOUR, never by opacity. Fading a box to 25%
            // makes it translucent, and the background artwork's own serif booth
            // numbers show through underneath ours — which is why the map went
            // back to numbers-on-numbers the moment anyone searched. Every fill
            // here stays opaque; quiet booths just go grey.
            const isWalkStart = walkShown && walk?.from.entityId === t.entityId;
            const muted = looking && !isMatch && !isWalkStart;
            const isSelected = selectedIds.has(t.entityId);
            // Held booths carry the brand navy, matches the accent red, free
            // booths stay white. `onDark` keeps the label legible on whichever
            // of those it lands on.
            // Three states that have to be told apart at arm's length on a
            // phone: quiet, found, and the one you are looking at. Matched and
            // selected were both #EE2A2E, distinguished only by a stroke width
            // that vanishes at this scale — so selection now changes HUE, and
            // keeps a red ring to stay visibly part of the result set.
            // Where the walk starts is outlined, not filled: it is where you
            // were, and the solid booth is where you are going.
            const fill = isSelected
              ? "#1A1A1A"
              : isWalkStart
                ? "#FFFFFF"
                : muted
                ? "#EDEEF0"
                : isMatch
                  ? "#EE2A2E"
                  : t.orgName
                    ? "#163D6D"
                    : "#FFFFFF";
            const onDark = isSelected || (!muted && !isWalkStart && (isMatch || !!t.orgName));
            return (
              <g
                key={t.entityId}
                transform={t.rotation ? `rotate(${t.rotation} ${x + w / 2} ${y + h / 2})` : undefined}
                data-entity={t.entityId}
                className="cursor-pointer"
              >
                {/* The background artwork draws each booth as a filled box with
                    its number set in the venue's own serif. Two earlier attempts
                    both failed on that: an opaque box with our label on top read
                    as numbers-on-numbers, and a translucent tint left the printed
                    number showing through while washing out the state colour.

                    So the fill is OPAQUE and covers the artwork's number
                    completely, and we redraw the number ourselves. One number per
                    booth, in the site's own face, and the fill is free to carry
                    state because nothing has to show through it. */}
                <rect
                  x={x} y={y} width={w} height={h} rx={2}
                  fill={fill}
                  stroke={
                    isSelected ? "#EE2A2E" : isWalkStart ? "#1A1A1A" : muted ? "#D5D7DB" : isMatch ? "#B81E22" : "#163D6D"
                  }
                  strokeWidth={isSelected ? 4 : isWalkStart ? 3 : isMatch ? 2 : 1}
                  strokeDasharray={isWalkStart ? "4 3" : undefined}
                />
                <text
                  x={x + w / 2} y={y + h / 2}
                  textAnchor="middle" dominantBaseline="central"
                  fontSize={Math.max(9, Math.min(w, h) * 0.44)}
                  fill={onDark ? "#ffffff" : isWalkStart ? "#1A1A1A" : muted ? "#9AA0A8" : "#163D6D"}
                  fontWeight={700}
                  fontFamily="var(--font-primary)"
                  pointerEvents="none"
                >
                  {t.label}
                </text>
              </g>
            );
          })}

          {(() => {
            /**
             * The walk itself: a straight line from the meeting before to
             * this one, drawn over the booths so no booth in between breaks
             * it. A cased stroke that stays the same width at any zoom, and an
             * arrowhead sized to the view, so it reads the same on a phone
             * zoomed in as on the whole floor.
             */
            if (!walkShown || !walk || walk.from.surfaceId !== surface.id || walk.to.surfaceId !== surface.id) {
              return null;
            }
            const rectOf = (t: MappedThing) => ({
              x: t.x * VIEW_W, y: t.y * VIEW_H, w: t.w * VIEW_W, h: t.h * VIEW_H, rotation: t.rotation,
            });
            const line = walkBetween(rectOf(walk.from), rectOf(walk.to));
            if (!line) return null;
            const angle = Math.atan2(line.y2 - line.y1, line.x2 - line.x1);
            const size = view.w * 0.035;
            const head = [
              [line.x2, line.y2],
              [line.x2 - size * Math.cos(angle - 0.45), line.y2 - size * Math.sin(angle - 0.45)],
              [line.x2 - size * Math.cos(angle + 0.45), line.y2 - size * Math.sin(angle + 0.45)],
            ].map((p) => p.join(",")).join(" ");
            // Stop the stroke inside the arrowhead, so its square end never
            // pokes out past the point.
            const back = Math.min(size * 0.6, Math.hypot(line.x2 - line.x1, line.y2 - line.y1));
            const ex = line.x2 - back * Math.cos(angle), ey = line.y2 - back * Math.sin(angle);
            return (
              <g pointerEvents="none" aria-hidden="true">
                <line x1={line.x1} y1={line.y1} x2={ex} y2={ey}
                      stroke="#ffffff" strokeWidth={8} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                <line x1={line.x1} y1={line.y1} x2={ex} y2={ey}
                      stroke="#EE2A2E" strokeWidth={4} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                <polygon points={head} fill="#EE2A2E" stroke="#ffffff" strokeWidth={1.5}
                         strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
              </g>
            );
          })()}
        </svg>
        {wheelHint && (
          <p
            role="status"
            className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-gray-900/85 px-3 py-1.5 text-xs font-medium text-white"
          >
            {wheelHint}
          </p>
        )}
      </div>

      {/* Embedded, this slot keeps one height whether or not something is
          selected, so tapping a booth never resizes the map under the finger. */}
      <div className={embedded ? "h-28 overflow-hidden" : undefined}>
      {selected ? (
        <div className="rounded-lg border border-gray-200 bg-white p-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className={`text-base font-semibold text-gray-900 ${embedded ? "truncate" : ""}`}>
                {selected.orgName ?? selected.label}
              </p>
              <p className={`text-sm text-gray-500 ${embedded ? "truncate" : ""}`}>
                {selected.orgName
                  ? `${selected.kind}${selectedBooths.length === 1 ? "" : "s"} ${selectedBooths.join(", ")}`
                  : selected.kind}
                {" · "}{surface.name}
              </p>
              {walkShown && walk && selected.entityId === walk.to.entityId && (() => {
                const from = walk.from;
                const where = `${from.kind.charAt(0).toUpperCase()}${from.kind.slice(1)} ${from.label}`;
                const who = from.orgName ? ` (${from.orgName})` : "";
                const room = surfaces.find((s) => s.id === from.surfaceId)?.name;
                return (
                  <p className="mt-1 text-sm text-gray-700">
                    {from.surfaceId === surface.id
                      ? `The line starts at ${where}${who}, your meeting before this one.`
                      : `Your meeting before this one is at ${where}${who}${room ? `, in ${room}` : ""}.`}
                  </p>
                );
              })()}
            </div>
            <button
              type="button"
              onClick={() => setSelected(null)}
              className="text-sm text-gray-400 hover:text-gray-600"
              aria-label="Close"
            >
              Close
            </button>
          </div>
          {selected.orgName && (
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {selected.orgSlug && (
                <Link
                  href={`/org/${selected.orgSlug}`}
                  {...leaveFrameProps(embedded)}
                  className="font-medium text-[#163D6D] hover:underline"
                >
                  See their profile &rarr;
                </Link>
              )}
              {/* The way back: their card in the list, contacts and all. */}
              <Link
                href={withEmbed(`${directoryHref}?q=${encodeURIComponent(selected.orgName)}`, embedded)}
                className="font-medium text-[#163D6D] hover:underline"
              >
                See in list &rarr;
              </Link>
            </div>
          )}
        </div>
      ) : (
        <p className="text-sm text-gray-500">Tap anything on the map to see who&rsquo;s there.</p>
      )}
      </div>
      </div>
      </div>
    </div>
  );
}
