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
};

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
          people: l.people,
        },
        query
      ) !== null
    );
  });
}

/** "10" before "9" is wrong on a floor; compare numerically when both are numbers. */
export function compareBooths(a: string, b: string): number {
  const na = Number(a), nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a.localeCompare(b, undefined, { numeric: true });
}

export type ListingOrder = "az" | "za" | "booth";

/**
 * The three ways people ask for the list: A to Z, Z to A, and in booth order —
 * the last being how someone walking the floor, or checking a printed plan,
 * reads it. By booth, a company goes where its first booth is, and anyone
 * without a booth of their own goes last.
 */
export function sortListings(listings: DirectoryListing[], order: ListingOrder): DirectoryListing[] {
  const byName = (a: DirectoryListing, b: DirectoryListing) => a.name.localeCompare(b.name);
  const out = [...listings];
  if (order === "za") return out.sort((a, b) => byName(b, a));
  if (order === "booth") {
    return out.sort((a, b) => {
      if (!a.booths[0] || !b.booths[0]) return a.booths[0] ? -1 : b.booths[0] ? 1 : byName(a, b);
      return compareBooths(a.booths[0], b.booths[0]) || byName(a, b);
    });
  }
  return out.sort(byName);
}
