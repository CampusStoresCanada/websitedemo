import Link from "next/link";
import { requireAdmin } from "@/lib/auth/guards";
import AdminPageHeader from "@/components/admin/AdminPageHeader";
import ShowcaseSettingsForm from "@/components/hot-products/ShowcaseSettingsForm";
import { formatDeadline } from "@/lib/benchmarking/deadline";
import { loadCurrentShowcase, loadExhibitors, loadHotProducts } from "@/lib/hot-products/data";
import { loadEventOptions, loadShowcaseRsvps } from "@/lib/hot-products/staff";
import {
  formatMargin,
  formatPrice,
  hotProductGaps,
  runningOrder,
  showcaseDay,
  showcaseTime,
  tagList,
  type SlotReason,
  type TagLine,
} from "@/lib/hot-products/rules";

export const dynamic = "force-dynamic";
export const metadata = { title: "Hot Products | Admin" };

const REASON_HEADINGS: Record<Exclude<SlotReason, "on_time">, string> = {
  late: "Finished after the deadline",
  unfinished: "Not finished",
  second_product: "Second products, if there's time",
};

const th = "px-3 py-2 text-left text-xs font-semibold uppercase tracking-wider text-gray-500";
const td = "px-3 py-2 align-top";

function TagTable({ lines }: { lines: TagLine[] }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-gray-200">
      <table className="w-full text-sm">
        <thead className="border-b border-gray-200 bg-gray-50">
          <tr>
            <th className={th}>Booth</th>
            <th className={th}>Vendor</th>
            <th className={th}>Tags</th>
            <th className={th}>For</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {lines.map((l) => (
            <tr key={l.vendor}>
              <td className={td}>{l.booths.join(", ")}</td>
              <td className={`${td} font-medium text-gray-900`}>{l.vendor}</td>
              <td className={td}>{l.tags}</td>
              <td className={`${td} text-gray-600`}>{l.products.join("; ")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default async function AdminHotProductsPage({
  searchParams,
}: {
  searchParams: Promise<{ test?: string }>;
}) {
  const auth = await requireAdmin();
  if (!auth.ok) return <div className="p-8 text-gray-500">Access denied.</div>;

  const showcase = await loadCurrentShowcase();
  if (!showcase) return <div className="p-8 text-gray-500">No showcase has been set up.</div>;

  // Test schools are left out of the real list; ?test=1 shows a rehearsal.
  const includeTest = (await searchParams).test === "1";
  const [entries, exhibitors, events, rsvps] = await Promise.all([
    loadHotProducts(showcase.id, { includeTest }),
    loadExhibitors(showcase.conferenceId),
    loadEventOptions(),
    loadShowcaseRsvps(showcase),
  ]);

  const order = runningOrder(entries, showcase.slotsCloseAt);
  const tags = tagList(entries, exhibitors);
  const boothOf = new Map(exhibitors.map((e) => [e.organizationId, e]));
  const started = new Set(entries.map((e) => e.signedUpBy));
  const waiting = rsvps.invites.filter((i) => i.sentAt && !started.has(i.userId));
  const failed = rsvps.invites.filter((i) => !i.sentAt && i.error);
  const forStorePages = entries.filter((e) => e.useOnStorePage && e.photoUrl);

  return (
    <div className="space-y-10">
      <AdminPageHeader
        title={showcase.name}
        description={`${showcaseDay(showcase.startsAt)} at ${showcaseTime(showcase.startsAt)}. Places close at the end of ${formatDeadline(showcase.slotsCloseAt)}.`}
        actions={
          <>
            <Link href="/hot-products" className="rounded-md border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700">
              Sign-up page
            </Link>
            <Link
              href={`/admin/hot-products/deck${includeTest ? "?test=1" : ""}`}
              className="rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover"
            >
              Open the deck
            </Link>
          </>
        }
      />

      <section className="rounded-xl border border-gray-200 p-4">
        <ShowcaseSettingsForm
          showcaseId={showcase.id}
          eventId={showcase.eventId}
          joinUrl={showcase.joinUrl}
          events={events.map((e) => ({ id: e.id, label: `${e.title}, ${showcaseDay(e.startsAt)}` }))}
        />
        <p className="mt-3 text-sm text-gray-600">
          {showcase.eventId
            ? "Every member who RSVPs to this event, here or in Circle, is emailed the sign-up page within about an hour."
            : "Link the event and every member who RSVPs, here or in Circle, is emailed the sign-up page. Nothing is sent until then."}
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-gray-900">
          Running order <span className="font-normal text-gray-500">({order.length}, about {order.length * 2} minutes)</span>
        </h2>
        {order.length === 0 ? (
          <p className="text-sm text-gray-600">Nobody has added a product yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-gray-200">
            <table className="w-full text-sm">
              <thead className="border-b border-gray-200 bg-gray-50">
                <tr>
                  <th className={th}>#</th>
                  <th className={th}>School</th>
                  <th className={th}>Presenter</th>
                  <th className={th}>Product</th>
                  <th className={th}>Vendor</th>
                  <th className={th}>Price</th>
                  <th className={th}>Margin</th>
                  <th className={th}>Still needed</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {order.map((slot, i) => {
                  const e = slot.entry;
                  const vendor = e.vendorOrganizationId ? boothOf.get(e.vendorOrganizationId) : null;
                  const startsGroup = slot.reason !== (order[i - 1]?.reason ?? "on_time");
                  const heading = startsGroup && slot.reason !== "on_time" ? REASON_HEADINGS[slot.reason] : null;
                  return [
                    heading && (
                      <tr key={`${e.id}-h`} className="bg-gray-50">
                        <td colSpan={8} className="px-3 py-1.5 text-xs font-semibold text-gray-600">
                          {heading}
                        </td>
                      </tr>
                    ),
                    <tr key={e.id}>
                      <td className={td}>{slot.position}</td>
                      <td className={`${td} font-medium text-gray-900`}>{e.schoolName}</td>
                      <td className={td}>{e.presenterName}</td>
                      <td className={td}>{e.productName}</td>
                      <td className={td}>
                        {vendor ? `${vendor.name}${vendor.booths.length ? ` (${vendor.booths.join(", ")})` : ""}` : e.vendorName}
                      </td>
                      <td className={td}>{e.priceCents !== null && formatPrice(e.priceCents)}</td>
                      <td className={td}>{e.marginPercent !== null && formatMargin(e.marginPercent)}</td>
                      <td className={`${td} text-[#C81E22]`}>{hotProductGaps(e).join(", ")}</td>
                    </tr>,
                  ];
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-gray-900">
          Hot Product tags <span className="font-normal text-gray-500">({tags.total} to print)</span>
        </h2>
        {tags.atBooths.length === 0 ? (
          <p className="text-sm text-gray-600">No product names an exhibitor yet.</p>
        ) : (
          <TagTable lines={tags.atBooths} />
        )}
        {tags.elsewhere.length > 0 && (
          <div className="space-y-2">
            <p className="text-sm text-gray-600">
              Not on the exhibitor list, so not counted. Check whether any of these is an exhibitor under another name.
            </p>
            <TagTable lines={tags.elsewhere} />
          </div>
        )}
      </section>

      {forStorePages.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-lg font-semibold text-gray-900">Photos to put on store pages</h2>
          <ul className="space-y-1 text-sm text-gray-700">
            {forStorePages.map((e) => (
              <li key={e.id}>
                <a href={e.photoUrl ?? "#"} target="_blank" rel="noopener noreferrer" className="text-[#163D6D] underline">
                  {e.schoolName}: {e.productName ?? "photo"}
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="space-y-2 text-sm text-gray-700">
        <h2 className="text-lg font-semibold text-gray-900">RSVPs</h2>
        <p>
          {rsvps.invites.filter((i) => i.sentAt).length} members emailed the sign-up page. {waiting.length} of them have
          not started a product.
        </p>
        {waiting.length > 0 && <p className="text-gray-600">Not started: {waiting.map((w) => w.name).join(", ")}</p>}
        {failed.length > 0 && (
          <p className="font-medium text-[#C81E22]">Email failed: {failed.map((f) => `${f.name} (${f.error})`).join(", ")}</p>
        )}
        {rsvps.unmatched.length > 0 && (
          <p className="text-gray-600">
            RSVP&apos;d in Circle with no login here, so nothing was sent. Vendors can be in this list:{" "}
            {rsvps.unmatched.join(", ")}
          </p>
        )}
      </section>
    </div>
  );
}
