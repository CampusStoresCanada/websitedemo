/**
 * The Hot Products Showcase: what a school is asked, what makes an entry
 * finished, the order people present in, and the tags that go to the vendors.
 *
 * Pure module, read by the form, the save, the staff page and the deck alike,
 * so the order on screen and the order in the room cannot differ.
 *
 * The rules (Steve, 2026-11-30):
 *   * Members only. Vendors must not see a price or a margin.
 *   * You present in the order you finish. Not finished by the deadline means
 *     the end of the order, with nobody having to decide it.
 *   * A school's second product goes after everyone's first.
 *   * Each product names its vendor, so the "Hot Product" tags can be printed
 *     before the conference for the vendors who are featured.
 */

export const PRODUCT_NAME_MAX = 60;
export const WHY_HOT_MAX = 220;
export const VENDOR_NAME_MAX = 80;
export const PRESENTER_NAME_MAX = 80;

/** Thirty seconds to call them up, then two minutes: the length of the OBS countdown. */
export const SLOT_SECONDS = 150;

export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
/** The organization-images bucket's own limit. */
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;

/** What an entry must answer. Read by the gaps, and nothing else decides. */
export type HotProductAnswers = {
  presenterName: string | null;
  productName: string | null;
  photoPath: string | null;
  vendorOrganizationId: string | null;
  vendorName: string | null;
  priceCents: number | null;
  marginPercent: number | null;
  whyHot: string | null;
};

const GAP_CHECKS: Array<{ label: string; answered: (a: HotProductAnswers) => boolean }> = [
  { label: "who's presenting", answered: (a) => !!a.presenterName?.trim() },
  { label: "product name", answered: (a) => !!a.productName?.trim() },
  { label: "photo", answered: (a) => !!a.photoPath },
  { label: "vendor", answered: (a) => !!a.vendorOrganizationId || !!a.vendorName?.trim() },
  { label: "price", answered: (a) => a.priceCents !== null },
  { label: "margin", answered: (a) => a.marginPercent !== null },
  { label: "why it's hot", answered: (a) => !!a.whyHot?.trim() },
];

/** The questions still unanswered, in the order the form asks them. */
export function hotProductGaps(answers: HotProductAnswers): string[] {
  return GAP_CHECKS.filter((c) => !c.answered(answers)).map((c) => c.label);
}

/** "$39.95", "39.95", "1,200" to cents. Null when it isn't a price. */
export function parsePriceCents(text: string): number | null {
  const cleaned = text.replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const cents = Math.round(Number(cleaned) * 100);
  return cents >= 1 && cents <= 10_000_000 ? cents : null;
}

/** "50", "50%", "52.5 %" to a number. Null when it isn't a margin. */
export function parseMarginPercent(text: string): number | null {
  const cleaned = text.replace(/[%\s]/g, "");
  if (!/^-?\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return value >= -100 && value <= 100 ? value : null;
}

export function formatPrice(cents: number): string {
  return (cents / 100).toLocaleString("en-CA", { style: "currency", currency: "CAD" });
}

export function formatMargin(percent: number): string {
  return `${Number(percent.toFixed(1))}%`;
}

// ── The order ─────────────────────────────────────────────────────

export type Orderable = {
  id: string;
  organizationId: string;
  signedUpAt: string;
  /** When every question was first answered, and still is. */
  completedAt: string | null;
  withdrawnAt: string | null;
};

export type SlotReason = "on_time" | "late" | "unfinished" | "second_product";

export type Slot<T extends Orderable> = { entry: T; position: number; reason: SlotReason };

const time = (iso: string) => Date.parse(iso);

function reasonFor(entry: Orderable, slotsCloseAt: string): Exclude<SlotReason, "second_product"> {
  if (!entry.completedAt) return "unfinished";
  return time(entry.completedAt) < time(slotsCloseAt) ? "on_time" : "late";
}

const RANK: Record<SlotReason, number> = { on_time: 0, late: 1, unfinished: 2, second_product: 3 };

/** Finished people by when they finished; unfinished ones by when they signed up. */
function within(a: Orderable, b: Orderable): number {
  const byTime = time(a.completedAt ?? a.signedUpAt) - time(b.completedAt ?? b.signedUpAt);
  return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
}

/**
 * Who presents when. On-time entries in the order they finished, then the ones
 * finished late, then the ones never finished, then second products. Every
 * school gets a turn before anyone gets two.
 *
 * Before the deadline this is the order as it stands now, which is what the
 * form shows a school as its place.
 */
export function runningOrder<T extends Orderable>(entries: readonly T[], slotsCloseAt: string): Slot<T>[] {
  const ranked = entries
    .filter((e) => !e.withdrawnAt)
    .map((entry) => ({ entry, reason: reasonFor(entry, slotsCloseAt) as SlotReason }))
    .sort((a, b) => RANK[a.reason] - RANK[b.reason] || within(a.entry, b.entry));

  // A school's first is its best-placed entry, so an unfinished draft never
  // pushes the product it did finish to the end.
  const seen = new Set<string>();
  for (const slot of ranked) {
    if (seen.has(slot.entry.organizationId)) slot.reason = "second_product";
    else seen.add(slot.entry.organizationId);
  }

  return ranked
    .sort((a, b) => RANK[a.reason] - RANK[b.reason] || within(a.entry, b.entry))
    .map((slot, i) => ({ ...slot, position: i + 1 }));
}

// ── The vendor tags ───────────────────────────────────────────────

export type TagSource = {
  id: string;
  productName: string | null;
  schoolName: string;
  vendorOrganizationId: string | null;
  vendorName: string | null;
  withdrawnAt: string | null;
};

export type ExhibitorBooths = { organizationId: string; name: string; booths: string[] };

export type TagLine = { vendor: string; booths: string[]; tags: number; products: string[] };

/**
 * The tags to print, one per product, by booth. Anything whose vendor isn't
 * exhibiting is listed apart so a person can see whether a typed-in name is
 * really one of the exhibitors.
 */
export function tagList(
  entries: readonly TagSource[],
  exhibitors: readonly ExhibitorBooths[]
): { atBooths: TagLine[]; elsewhere: TagLine[]; total: number } {
  const byId = new Map(exhibitors.map((e) => [e.organizationId, e]));
  const booths = new Map<string, TagLine>();
  const elsewhere = new Map<string, TagLine>();

  for (const entry of entries) {
    if (entry.withdrawnAt) continue;
    const exhibitor = entry.vendorOrganizationId ? byId.get(entry.vendorOrganizationId) : undefined;
    const name = exhibitor?.name ?? entry.vendorName?.trim();
    if (!name) continue;
    const into = exhibitor ? booths : elsewhere;
    const key = exhibitor?.organizationId ?? name.toLowerCase();
    const line = into.get(key) ?? { vendor: name, booths: exhibitor?.booths ?? [], tags: 0, products: [] };
    line.tags += 1;
    line.products.push(`${entry.productName?.trim() || "Product not named yet"} (${entry.schoolName})`);
    into.set(key, line);
  }

  const boothNumber = (l: TagLine) => Number(l.booths[0]) || Number.MAX_SAFE_INTEGER;
  const atBooths = [...booths.values()].sort(
    (a, b) => boothNumber(a) - boothNumber(b) || a.vendor.localeCompare(b.vendor)
  );
  return {
    atBooths,
    elsewhere: [...elsewhere.values()].sort((a, b) => a.vendor.localeCompare(b.vendor)),
    total: atBooths.reduce((n, l) => n + l.tags, 0),
  };
}

// ── Saying when ───────────────────────────────────────────────────

const ZONE = "America/Toronto";

/** "Wednesday, January 20" */
export function showcaseDay(startsAt: string): string {
  return new Date(startsAt).toLocaleDateString("en-CA", {
    timeZone: ZONE,
    weekday: "long",
    month: "long",
    day: "numeric",
  });
}

/** "noon Eastern", "1:30 PM Eastern" */
export function showcaseTime(startsAt: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: ZONE,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(new Date(startsAt));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const clock = `${get("hour")}:${get("minute")} ${get("dayPeriod").toUpperCase()}`;
  return `${clock === "12:00 PM" ? "noon" : clock} Eastern`;
}
