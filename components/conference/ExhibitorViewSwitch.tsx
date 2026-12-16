"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { withEmbed } from "@/lib/admin/nav";

/**
 * Map | Exhibitors — the two ways to look at who is on the floor.
 *
 * Two ordinary links styled as one control, not client-side tabs: each view is
 * its own page, so back works, a shared link opens the right one, and the map
 * keeps its ?find= deep link. Used on both pages and on /me, so the way across
 * is the same control everywhere.
 *
 * ⛔ THE VIEW TRAVELS. The list keeps its search, chips and Connected filter in
 * the URL (q, dept, connected, sort), and the map leaves those params alone, so
 * switching carries them over: pick Apparel in the list, tap Map, and Apparel
 * is what lights up. Read at tap time from window.location, because the list
 * writes the URL with replaceState and no render follows it. `find` is the
 * map's own one-off search and stays behind.
 */
const VIEW_PARAMS = ["q", "dept", "connected", "sort"];

export default function ExhibitorViewSwitch({
  year,
  edition,
  current = null,
  showStores = false,
  embedded = false,
}: {
  year: number;
  edition: string;
  /** Which page this is. null on /me, where neither is "here". */
  current?: "map" | "directory" | "stores" | null;
  /**
   * The Stores tab, for someone at an exhibiting company and for CSC staff (resolveStoresOrg).
   * Decided by the page on the server; the stores page checks again.
   */
  showStores?: boolean;
  /** Shown inside a Circle post (`?embed=1`): every tab stays in the frame. */
  embedded?: boolean;
}) {
  const router = useRouter();
  const base = `/conference/${year}/${edition}`;
  const items = [
    { key: "map" as const, label: "Map", href: `${base}/map` },
    { key: "directory" as const, label: "Exhibitors", href: `${base}/directory` },
    ...(showStores ? [{ key: "stores" as const, label: "Stores", href: `${base}/stores` }] : []),
  ];

  // The view travels between the two views of the FLOOR only. The Stores tab's
  // chips are provinces; carrying ?dept=Apparel onto it would filter by nothing.
  const floor = (key: string | null) => key === "map" || key === "directory";

  const withView = (href: string, target: string) => {
    if (!floor(current) || !floor(target)) return withEmbed(href, embedded);
    const from = new URLSearchParams(window.location.search);
    const to = new URLSearchParams();
    for (const [key, value] of from) if (VIEW_PARAMS.includes(key)) to.append(key, value);
    const qs = to.toString();
    return withEmbed(qs ? `${href}?${qs}` : href, embedded);
  };

  return (
    <nav aria-label="Exhibitor views" className="inline-flex rounded-lg border border-gray-300 bg-white p-0.5">
      {items.map((item) => {
        const active = item.key === current;
        return (
          <Link
            key={item.key}
            href={withEmbed(item.href, embedded)}
            aria-current={active ? "page" : undefined}
            onClick={(e) => {
              if (active || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
              e.preventDefault();
              router.push(withView(item.href, item.key));
            }}
            className={`rounded-md px-3 py-1.5 text-sm font-medium ${
              active ? "bg-[#163D6D] text-white" : "text-[#163D6D] hover:bg-gray-100"
            }`}
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
