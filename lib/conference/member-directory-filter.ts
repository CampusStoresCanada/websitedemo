import { explainMatch } from "@/lib/explore/intent-search";

/**
 * The directory's shape and its filter.
 *
 * Matching delegates to lib/explore's shared rules — the map, this list and
 * the partners page are three windows onto the same question, and each having
 * its own predicate is how "402" came to mean three different things.
 */

export type DirectoryListing = {
  orgId: string;
  name: string;
  slug: string | null;
  logoUrl: string | null;
  description: string | null;
  /** Ascending, as printed. Empty when they hold no booth of their own. */
  booths: string[];
  departments: string[];
  classes: string[];
  /** Consented names only — see MappedThing.people for the gate. */
  people: string[];
  /**
   * Holds a booth that includes a meeting suite, so it can be booked into
   * scheduled meetings. lib/conference/meeting-suites.ts is the rule.
   */
  connected: boolean;
  /**
   * The org's admins, as THIS viewer may see them. Already passed through the
   * field mask and each person's own directory choice on the server, so an
   * empty list means "nobody you may see", never "nobody".
   */
  contacts: DirectoryContact[];
  /** This viewer put this company in their own top 5. */
  picked: boolean;
  /**
   * In this viewer's market, by the match engine (the same answer as their
   * "Your Market" panel). Stores tab only; always false for exhibitors.
   */
  inMarket: boolean;
  /**
   * People who are coming but may not be named to this viewer (hidden, or no
   * contact record to check). Counted, never named. Stores tab only.
   */
  unlistedPeople: number;
};

export type DirectoryContact = {
  name: string;
  email: string | null;
  title?: string | null;
  /** The viewer's categories this person buys, from the store's category_buyers. */
  buys?: string[];
};

export type DirectorySort = "name" | "name_desc" | "booth" | "people" | "people_desc";

const SORTS: readonly DirectorySort[] = ["name", "name_desc", "booth", "people", "people_desc"];

/** Do these sorts list PEOPLE (one row each) rather than organisations? */
export const sortsPeople = (sort: DirectorySort) => sort === "people" || sort === "people_desc";

/**
 * What the reader is looking at: the search box, the chips, the sort and the
 * Connected filter. It lives in the URL, so the toolkit's "Current view"
 * export can ask the server for exactly these rows, and a link to a filtered
 * list is a filtered list.
 */
export type DirectoryView = {
  query: string;
  departments: string[];
  sort: DirectorySort;
  connectedOnly: boolean;
  /** Stores tab: only stores in the viewer's market. */
  marketOnly: boolean;
};

export const EMPTY_DIRECTORY_VIEW: DirectoryView = {
  query: "",
  departments: [],
  sort: "name",
  connectedOnly: false,
  marketOnly: false,
};

type ParamSource = { get(name: string): string | null; getAll(name: string): string[] };

export function parseDirectoryView(params: ParamSource): DirectoryView {
  return {
    query: params.get("q") ?? "",
    departments: params.getAll("dept").filter(Boolean),
    sort: (SORTS as readonly string[]).includes(params.get("sort") ?? "")
      ? (params.get("sort") as DirectorySort)
      : "name",
    connectedOnly: params.get("connected") === "1",
    marketOnly: params.get("market") === "1",
  };
}

/** A page's `searchParams` record, read as a view. Repeated params keep every value. */
export function directoryViewFromRecord(
  record: Record<string, string | string[] | undefined>
): DirectoryView {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(record)) {
    if (Array.isArray(value)) value.forEach((v) => params.append(key, v));
    else if (value !== undefined) params.set(key, value);
  }
  return parseDirectoryView(params);
}

/** Does this view narrow the list at all? Sorting alone does not. */
export function narrowsDirectory(view: DirectoryView): boolean {
  return (
    view.query.trim().length > 0 ||
    view.departments.length > 0 ||
    view.connectedOnly ||
    view.marketOnly
  );
}

/** "“lanyards” · Apparel · Connected Exhibitors" — what the map's banner says it is showing. */
export function describeDirectoryView(view: DirectoryView): string {
  const parts: string[] = [];
  if (view.query.trim()) parts.push(`“${view.query.trim()}”`);
  parts.push(...view.departments);
  if (view.connectedOnly) parts.push("Connected Exhibitors");
  if (view.marketOnly) parts.push("Matches my market");
  return parts.join(" · ");
}

/** The inverse of parseDirectoryView. Defaults are left out, so the bare URL is the whole list. */
export function directoryViewToParams(view: DirectoryView): URLSearchParams {
  const params = new URLSearchParams();
  if (view.query.trim()) params.set("q", view.query);
  for (const d of view.departments) params.append("dept", d);
  if (view.sort !== "name") params.set("sort", view.sort);
  if (view.connectedOnly) params.set("connected", "1");
  if (view.marketOnly) params.set("market", "1");
  return params;
}

/** "10" before "9" is wrong on a floor; compare numerically when both are numbers. */
export function compareBooths(a: string, b: string): number {
  const na = Number(a), nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a.localeCompare(b, undefined, { numeric: true });
}

/**
 * Walking order: by each company's lowest booth, the order the printed book
 * and the floor run in. Companies without a booth go last, by name.
 */
function compareByBooth(a: DirectoryListing, b: DirectoryListing): number {
  const fa = a.booths[0], fb = b.booths[0];
  if (fa && fb) return compareBooths(fa, fb) || a.name.localeCompare(b.name);
  if (fa) return -1;
  if (fb) return 1;
  return a.name.localeCompare(b.name);
}

/** The rows a view shows, in the order it shows them. One function for the page and the CSV. */
export function applyDirectoryView(
  listings: DirectoryListing[],
  view: DirectoryView
): DirectoryListing[] {
  const shown = filterListings(listings, view.query, new Set(view.departments)).filter(
    (l) => (!view.connectedOnly || l.connected) && (!view.marketOnly || l.inMarket)
  );
  if (view.sort === "booth") return [...shown].sort(compareByBooth);
  if (view.sort === "name_desc") return [...shown].sort((a, b) => b.name.localeCompare(a.name));
  return [...shown].sort((a, b) => a.name.localeCompare(b.name));
}

export type DirectoryPersonRow = { person: DirectoryContact; listing: DirectoryListing };

/**
 * One row per PERSON, for the People A to Z / Z to A sorts.
 *
 * A search that names someone narrows that organisation to the people it
 * names: "shawn" lists Shawn Davies, not everyone from Algonquin. A search
 * that matched the organisation some other way (its name, its province)
 * lists all of its people.
 */
export function directoryPeople(
  listings: DirectoryListing[],
  view: DirectoryView
): DirectoryPersonRow[] {
  const q = view.query.trim().toLowerCase();
  const rows: DirectoryPersonRow[] = [];
  for (const listing of applyDirectoryView(listings, { ...view, sort: "name" })) {
    const named = q ? listing.contacts.filter((c) => c.name.toLowerCase().includes(q)) : [];
    for (const person of named.length > 0 ? named : listing.contacts) rows.push({ person, listing });
  }
  const dir = view.sort === "people_desc" ? -1 : 1;
  return rows.sort(
    (a, b) =>
      dir * a.person.name.localeCompare(b.person.name) || a.listing.name.localeCompare(b.listing.name)
  );
}

/** How many companies carry each department, for the chip labels. */
export function departmentCounts(listings: DirectoryListing[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const l of listings) {
    for (const d of l.departments) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  return counts;
}

/**
 * Search box and department chips.
 *
 * Chips are ADDITIVE, not intersecting: picking Apparel and Drinkware shows
 * both aisles. Nobody browsing a trade show floor wants the empty set of
 * companies that sell both.
 */
export function filterListings(
  listings: DirectoryListing[],
  query: string,
  picked: ReadonlySet<string>
): DirectoryListing[] {
  return listings.filter((l) => {
    if (picked.size > 0 && !l.departments.some((d) => picked.has(d))) return false;
    if (!query.trim()) return true;
    return (
      explainMatch(
        {
          name: l.name,
          description: l.description,
          departments: l.departments,
          classes: l.classes,
          booths: l.booths,
          // The contacts on the card are searchable too: "Mike Cooper" should
          // find Lago Apparel. They are already filtered to what this reader
          // may see, so searching them reveals nothing the card does not.
          people: [...l.people, ...l.contacts.map((c) => c.name)],
        },
        query
      ) !== null
    );
  });
}
