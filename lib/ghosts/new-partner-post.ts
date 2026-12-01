/**
 * Helpful Ghost's new-partner announcement composer.
 *
 * Turns an activated Vendor Partner into the Circle post members see. Pure —
 * no I/O — so it can be unit tested and previewed without touching Circle.
 *
 * Output is always a DRAFT. Nothing here publishes; a human reads it, edits
 * it, and approves it first. See `ghost_announcements.status`.
 *
 * Node vocabulary is limited to what Circle's API actually renders, verified
 * empirically: `heading`, `paragraph`, `text` (bold / link marks),
 * `horizontalRule`, `cta`, and `bulletList` / `listItem` (verified 2026-08-27
 * against the Board Stuff space — bullets round-trip with a nested `paragraph`
 * and link marks intact). `poll` nodes are accepted with HTTP 200 and silently
 * discarded — see lib/board/vote-post.ts.
 *
 * VERIFYING A NEW NODE TYPE — two traps, both of which look exactly like "the
 * node was rejected":
 *   1. `GET /posts/{id}` does NOT hydrate `body.body`; it returns "" for every
 *      post, including ones built purely from the verified list above. It can
 *      never confirm anything. Read back from the POST response itself (it
 *      echoes the rendered HTML) or from `GET /posts?space_id=…`.
 *   2. `tiptap_body` must be sent in the NESTED form this file returns —
 *      `{ body: { type: "doc", content } }`. A bare `{ type: "doc", content }`
 *      is accepted with HTTP 200 and stored empty.
 * Always run a control post built only from known-good nodes alongside the
 * one under test; without it, either trap reads as a false negative.
 *
 * VOICE — Helpful Ghost, not Butler. Butler states facts about the reader's
 * own situation ("we know"); Suggestion makes recommendations ("we're
 * suggesting"). This is neither: it is network news delivered as a concierge
 * would — warm, useful, and short. It does not editorialise about whether the
 * partner is any good.
 */

import { abbreviateProvince } from "@/lib/constants/provinces";

export type PMNode = Record<string, unknown>;

export const text = (value: string, bold = false): PMNode =>
  bold ? { type: "text", text: value, marks: [{ type: "bold" }] } : { type: "text", text: value };

const link = (label: string, href: string): PMNode => ({
  type: "text",
  text: label,
  marks: [{ type: "link", attrs: { href, target: "_blank", rel: "noopener noreferrer nofollow" } }],
});

export const para = (...content: PMNode[]): PMNode =>
  content.length ? { type: "paragraph", content } : { type: "paragraph" };

const rule = (): PMNode => ({ type: "horizontalRule" });

const cta = (label: string, url: string): PMNode => ({
  type: "cta",
  attrs: {
    url,
    label,
    color: "#B92026",
    text_color: "#FFFFFF",
    alignment: "center",
    full_width: false,
  },
});

const field = (label: string, ...value: PMNode[]): PMNode | null =>
  value.length ? para(text(`${label}: `, true), ...value) : null;

/**
 * A URL safe to put in an href.
 *
 * 30 of 75 partner websites are stored as bare domains ("lifestylemarket.ca"),
 * and a bare domain in an href is a RELATIVE link — it resolves against
 * whatever page it is on and goes nowhere. Anything without a scheme gets
 * https:// prepended.
 */
export function ensureAbsoluteUrl(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** Display form of a URL — no protocol, no trailing slash. */
export function displayUrl(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

/**
 * The org's categories, split out of the flat comma-separated string the
 * profile stores.
 *
 * "General Merchandise" on its own is close to useless to a member — it covers
 * a huge share of the industry — so the subcategories matter more than the
 * parent does.
 */
export function splitCategories(raw: string | null | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
}

/** "Calgary, AB" — skips whichever half is missing. */
export function formatLocation(city?: string | null, province?: string | null): string {
  return [city?.trim(), abbreviateProvince(province)].filter(Boolean).join(", ");
}

export interface NewPartnerPostInput {
  organization: {
    name: string;
    slug: string;
    website?: string | null;
    city?: string | null;
    province?: string | null;
    primaryCategory?: string | null;
    /** Third-person summary derived from their site. Preferred for prose. */
    websiteSummary?: string | null;
    /** The partner's own copy — usually first person. Quoted, never narrated. */
    companyDescription?: string | null;
  };
  /** YYYY-MM-DD they became active. */
  joinedOn: string;
  /** Base URL for the profile link. */
  appUrl: string;
}

export interface NewPartnerPost {
  title: string;
  tiptap_body: { body: { type: "doc"; content: PMNode[] } };
}

export function buildNewPartnerPost(input: NewPartnerPostInput): NewPartnerPost {
  const org = input.organization;
  const name = org.name?.trim() || "A new partner";
  const profileUrl = `${input.appUrl.replace(/\/+$/, "")}/org/${org.slug}`;
  const content: PMNode[] = [];

  content.push(
    para(
      text(`${name} has joined Campus Stores Canada as a Vendor Partner. Here's a quick introduction.`)
    )
  );

  // Prose comes from the third-person summary. The partner's own copy is
  // first person ("Hello! We are…"), which would read as the ghost claiming to
  // be them — so when that is all we have, it is quoted and attributed instead
  // of narrated.
  const summary = org.websiteSummary?.trim();
  const ownWords = org.companyDescription?.trim();

  if (summary) {
    content.push(para(text(summary)));
  } else if (ownWords) {
    content.push(para(text("In their own words:", true)), para(text(`“${ownWords}”`)));
  }

  const details: (PMNode | null)[] = [
    (() => {
      // "**General Merchandise**: Apparel & Spirit Wear, Gifts & Collectibles".
      // The parent is bolded and acts as the label — a member scanning the post
      // sees which corner of the industry this is before reading the specifics.
      const [primary, ...secondary] = splitCategories(org.primaryCategory);
      if (!primary) return null;
      return secondary.length
        ? para(text(`${primary}: `, true), text(secondary.join(", ")))
        : para(text(primary, true));
    })(),
    formatLocation(org.city, org.province)
      ? field("Based in", text(formatLocation(org.city, org.province)))
      : null,
    org.website?.trim()
      ? field("Website", link(displayUrl(org.website), ensureAbsoluteUrl(org.website)))
      : null,
  ];
  content.push(...(details.filter(Boolean) as PMNode[]));

  content.push(rule());
  content.push(cta(`View ${name}`, profileUrl));

  return {
    title: `Welcome, ${name}`,
    tiptap_body: { body: { type: "doc", content } },
  };
}
