import Link from "next/link";
import { redirect } from "next/navigation";
import { canManageOrganization, isGlobalAdmin, requireAuthenticated } from "@/lib/auth/guards";
import { loginWithNext } from "@/lib/auth/login-redirect";
import { formatDeadline } from "@/lib/benchmarking/deadline";
import { loadStoreContacts } from "@/lib/actions/benchmarking-respondent";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadCurrentShowcase, loadExhibitors, loadHotProducts, mySchool } from "@/lib/hot-products/data";
import { runningOrder, showcaseDay, showcaseTime } from "@/lib/hot-products/rules";
import HotProductForm from "@/components/hot-products/HotProductForm";
import AddHotProductButton from "@/components/hot-products/AddHotProductButton";

export const dynamic = "force-dynamic";
export const metadata = { title: "Hot Products Showcase", robots: { index: false } };

/**
 * Where a member store signs up for the Hot Products Showcase, and where
 * members join it on the day. Members only, all of it: the link to join lives
 * here rather than on the event, which partners can open.
 */
export default async function HotProductsPage() {
  const auth = await requireAuthenticated();
  if (!auth.ok) redirect(loginWithNext("/hot-products"));

  const [school, showcase] = await Promise.all([mySchool(auth.ctx), loadCurrentShowcase()]);
  const staff = isGlobalAdmin(auth.ctx.globalRole);
  const staffLink = staff && (
    <p className="text-sm">
      <Link href="/admin/hot-products" className="font-medium text-[#163D6D] underline">
        Running order, tags and deck
      </Link>
    </p>
  );

  if (!school) {
    return (
      <main className="mx-auto max-w-3xl space-y-3 px-4 py-12">
        <h1 className="text-2xl font-semibold text-gray-900">Hot Products Showcase</h1>
        <p className="text-gray-700">
          This one is for CSC member stores. It&apos;s where they show each other what&apos;s selling.
        </p>
        {staffLink}
      </main>
    );
  }

  if (!showcase) {
    return (
      <main className="mx-auto max-w-3xl space-y-3 px-4 py-12">
        <h1 className="text-2xl font-semibold text-gray-900">Hot Products Showcase</h1>
        <p className="text-gray-700">There&apos;s no showcase scheduled right now.</p>
        {staffLink}
      </main>
    );
  }

  const now = new Date();
  const started = now >= new Date(showcase.startsAt);
  const over = now >= new Date(showcase.endsAt);
  const pastClose = now >= new Date(showcase.slotsCloseAt);
  const closesOn = formatDeadline(showcase.slotsCloseAt) ?? "";

  const [everyone, exhibitors, { contacts }, org] = await Promise.all([
    // A test school sees itself among the others; nobody else ever sees it.
    loadHotProducts(showcase.id, { includeTest: school.isTest }),
    loadExhibitors(showcase.conferenceId),
    loadStoreContacts(school.id),
    createAdminClient()
      .from("organizations")
      .select("logo_url, hero_image_url, brand_colors(hex, sort_order)")
      .eq("id", school.id)
      .maybeSingle(),
  ]);
  const colors = [...(org.data?.brand_colors ?? [])].sort((a, b) => (a.sort_order ?? 99) - (b.sort_order ?? 99));
  const look = {
    name: school.name,
    logoUrl: org.data?.logo_url ?? null,
    heroUrl: org.data?.hero_image_url ?? null,
    color: colors[0]?.hex ?? null,
  };

  const mine = runningOrder(everyone, showcase.slotsCloseAt).filter((s) => s.entry.organizationId === school.id);
  const canOfferPhoto = canManageOrganization(auth.ctx, school.id);

  return (
    <main className="mx-auto max-w-6xl space-y-8 px-4 py-10">
      <header className="max-w-3xl space-y-3">
        <p className="text-sm text-gray-500">{school.name}</p>
        <h1 className="text-3xl font-semibold text-gray-900">{showcase.name}</h1>
        <p className="text-lg text-gray-900">
          {showcaseDay(showcase.startsAt)} at {showcaseTime(showcase.startsAt)}, online
        </p>
        {!started && (
          <>
            <p className="text-gray-700">
              Show other stores what&apos;s working in yours. You get two minutes, and we make your slide from what you
              fill in here. No product this time? Come and watch. You&apos;ll join from this page.
            </p>
            <p className="text-gray-700">
              You present in the order you finish. Finish by {closesOn} to hold your place. After that you go to the
              end.
            </p>
            <p className="text-sm text-gray-600">
              Only CSC members see your price and margin. If your vendor is exhibiting in Toronto, we&apos;ll give them
              a Hot Product tag for their booth.
            </p>
          </>
        )}
        {showcase.joinUrl && !over && (
          <p>
            <a
              href={showcase.joinUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-block rounded-md bg-[#163D6D] px-5 py-2.5 text-sm font-semibold text-white"
            >
              {started ? "Join now" : `Join on ${showcaseDay(showcase.startsAt)}`}
            </a>
          </p>
        )}
        {over && <p className="text-gray-700">That&apos;s a wrap. Thanks to everyone who brought a product.</p>}
        {staffLink}
      </header>

      {mine.length === 0 && !started && <AddHotProductButton label="Add your hot product" />}

      {mine.map((slot) => (
        <section key={slot.entry.id} className="rounded-xl border border-gray-200 p-6">
          <HotProductForm
            product={slot.entry}
            school={look}
            contacts={contacts.filter((c) => !c.isArchived).map((c) => ({ id: c.id, name: c.name }))}
            exhibitors={exhibitors}
            place={slot.position}
            reason={slot.reason}
            closesOn={closesOn}
            pastClose={pastClose}
            canOfferPhoto={canOfferPhoto}
            locked={started}
          />
        </section>
      ))}

      {mine.length > 0 && !started && (
        <div className="space-y-1">
          <AddHotProductButton quiet label="Add another product" />
          <p className="text-sm text-gray-600">Second products go after everyone&apos;s first, if there&apos;s time.</p>
        </div>
      )}
    </main>
  );
}
