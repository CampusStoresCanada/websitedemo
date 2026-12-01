import type { MergeTarget } from "@/lib/applications/duplicate-orgs";
import { ORG_TYPE } from "@/lib/constants/org-types";
import { resolveOptOutScope } from "@/lib/renewal/opt-out-scope";

/**
 * Pure helpers for duplicate-organization matching.
 *
 * Split out of lib/actions/applications.ts because that file is "use server",
 * where every export must be an async server action — so nothing in it can be
 * unit tested directly. The matching rules are exactly the part worth testing.
 */

/**
 * A real registrable domain: labels separated by dots, with a TLD of at least
 * two letters. Deliberately strict, because the result is fed to a substring
 * `ilike` — see extractDomain.
 */
const DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/;

/**
 * Domain of an email address or URL, or null if the input isn't one.
 *
 * The null case is the important one. Applicants type things like "N/A" into
 * the website field, and the naive parse turned "https://N/A" into the single
 * character "n" — which then ran as `website ilike '%n%'` and matched almost
 * every organization with a website. A real submission surfaced ~100 "possible
 * duplicates", several flagged as already having paid invoices, burying the one
 * true match. Anything that isn't a registrable domain has to come back null so
 * the caller skips that lookup entirely rather than matching the world.
 */
export function extractDomain(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;

  const atIdx = trimmed.indexOf("@");
  const candidate =
    atIdx !== -1
      ? trimmed.slice(atIdx + 1)
      : trimmed
          .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
          .replace(/^www\./, "")
          .split(/[/?#]/)[0];

  const domain = candidate.split(":")[0].replace(/\.$/, "");
  return DOMAIN_RE.test(domain) ? domain : null;
}

/** What merging an application into an organization will do about money. */
export type MergeOutcome =
  /** A live membership of any status: already billed, so never billed by a merge. */
  | { kind: "no_invoice" }
  /** Canceled, but paid coverage is still running: nothing to bill, left as it is. */
  | { kind: "paid_through"; through: string }
  /** The applicant paid before applying: that payment is applied, nothing is raised. */
  | { kind: "settles_payment" }
  /** No membership on file: it starts one and raises the first invoice. */
  | { kind: "starts" }
  /** Canceled with no coverage left: brought back through Revive & bill. */
  | { kind: "revives" }
  /** Would bill the wrong amount, so the merge refuses before writing anything. */
  | { kind: "blocked"; reason: string; needsFte?: true };

/**
 * The one answer to "what will this merge do?". The review screen prints it
 * before the press and mergeApplicationIntoOrganization acts on it, so the two
 * cannot disagree.
 *
 * Until 2026-12-01 only a missing status was billed, so a canceled match
 * counted as already billed: BMF and Coast Mountain College were merged,
 * approved, and never asked for a cent.
 */
export function mergeOutcome(
  match: Pick<MergeTarget, "name" | "type" | "membershipStatus" | "membershipExpiresAt" | "fte">,
  application: { type: "member" | "partner"; prepaid: boolean },
  today: string = new Date().toISOString().split("T")[0]
): MergeOutcome {
  if (application.prepaid) return { kind: "settles_payment" };
  if (match.membershipStatus !== null && match.membershipStatus !== "canceled") {
    return { kind: "no_invoice" };
  }
  if (match.membershipStatus === "canceled" && match.membershipExpiresAt) {
    const { coverageInForce } = resolveOptOutScope(match.membershipExpiresAt, today);
    if (coverageInForce) return { kind: "paid_through", through: match.membershipExpiresAt };
  }

  // From here the merge bills.
  const billedAs = application.type === "member" ? ORG_TYPE.member : ORG_TYPE.vendorPartner;
  const onFileAs =
    match.type === ORG_TYPE.member || match.type === ORG_TYPE.vendorPartner ? match.type : null;
  if (onFileAs && onFileAs !== billedAs) {
    return {
      kind: "blocked",
      reason: `${match.name} is on file as a ${onFileAs}, but this is a ${billedAs} application. Merging would bill the wrong program.`,
    };
  }
  // With no FTE the pricing policy falls back to the highest tier ($1,000), and
  // nobody is told. A school that left years ago is the likeliest to have none.
  if (billedAs === ORG_TYPE.member && match.fte === null) {
    return {
      kind: "blocked",
      reason: `${match.name} has no Student FTE on file, so it would be billed at the highest tier. Add its FTE before merging.`,
      needsFte: true,
    };
  }

  return { kind: match.membershipStatus === null ? "starts" : "revives" };
}
