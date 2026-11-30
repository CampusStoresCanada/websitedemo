import Link from "next/link";
import { redirect } from "next/navigation";
import { requireAuthenticated, isConferenceDeskStaff } from "@/lib/auth/guards";
import { getPublicConference } from "@/lib/actions/conference";
import { ifReadable } from "@/lib/supabase/read";
import { createAdminClient } from "@/lib/supabase/admin";
import DraftPreviewBanner from "@/components/conference/DraftPreviewBanner";
import { loginWithNext } from "@/lib/auth/login-redirect";

export const metadata = { title: "Checkout Success" };

export default async function ConferenceCheckoutSuccessPage({
  params,
  searchParams,
}: {
  params: Promise<{ year: string; edition: string }>;
  /** `desk`: a sale started at this conference's check-in desk (its id). */
  searchParams: Promise<{ org?: string; desk?: string }>;
}) {
  const { year, edition } = await params;
  const query = await searchParams;

  const auth = await requireAuthenticated();
  // ⛔ A desk sale is paid on the ATTENDEE's own phone (scanning the desk's QR),
  // signed out — or on the desk's iPad after a hand-over, signed in as staff.
  // The first must not be sent to a login screen for having paid; the second
  // goes straight back to the desk.
  if (query.desk && /^[0-9a-f-]{36}$/i.test(query.desk)) {
    // Only the desk's own staff go back to the desk; an attendee who happens to
    // be signed in on their own phone just sees the thank-you.
    if (auth.ok && (await isConferenceDeskStaff(auth.ctx, query.desk))) {
      redirect(`/admin/conference/${query.desk}/check-in`);
    }
    return (
      <main className="max-w-xl mx-auto py-16 px-4 text-center">
        <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-green-100">
          <svg className="h-8 w-8 text-green-700" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
          </svg>
        </div>
        <h1 className="text-2xl font-semibold text-gray-900">Payment received</h1>
        <p className="mt-3 text-base text-gray-700">Thank you. You can head back to the desk for your badge.</p>
      </main>
    );
  }
  if (!auth.ok) redirect(loginWithNext(`/conference/${year}/${edition}/checkout/success`, query));

  // The payment went through whether or not the conference could be read.
  const conferenceResult = await ifReadable(getPublicConference(parseInt(year, 10), edition), null);
  if (!conferenceResult?.success || !conferenceResult.data) {
    return (
      <main className="max-w-3xl mx-auto py-12 px-4 text-center">
        <h1 className="text-2xl font-semibold text-gray-900">Payment completed</h1>
        <p className="mt-2 text-sm text-gray-600">
          Your payment went through, but conference details could not be loaded.
        </p>
      </main>
    );
  }

  const conference = conferenceResult.data;

  // Look up the org slug so we can deep-link to the org's conference page.
  let orgConferenceHref: string | null = null;
  // A member institution's next steps (Steve, 2026-11-02): "you register, we
  // provide you with the links to request, join CANCOLL, etc. We don't make it
  // automatic, we provide you with the surface."
  let memberNext: { bursaryHref: string; cancollHref: string | null } | null = null;
  if (query.org) {
    const db = createAdminClient();
    const [{ data: org }, { data: funded }] = await Promise.all([
      db.from("organizations").select("slug, type, is_cancoll_member").eq("id", query.org).maybeSingle(),
      db
        .from("conference_entities")
        .select("attributes")
        .eq("conference_id", conference.id)
        .eq("attributes->>funded_by", "cancoll")
        .limit(1)
        .maybeSingle(),
    ]);
    if (org?.slug) {
      orgConferenceHref = `/org/${org.slug}`;
    }
    if (org?.type === "Member") {
      // CANCOLL is named only once its funding is switched on, which is after
      // the MOU is signed.
      const fundingLive = (funded?.attributes as Record<string, unknown> | null)?.funding_live === true;
      memberNext = {
        bursaryHref: `/conference/${year}/${edition}/bursary`,
        cancollHref: fundingLive && !org.is_cancoll_member ? "/org/cancoll" : null,
      };
    }
  }

  const orgParam = query.org ? `?org=${query.org}` : "";

  return (
    <main className="max-w-3xl mx-auto py-12 px-4 text-center">
      {conferenceResult.isDraftPreview && (
        <div className="mb-4 text-left">
          <DraftPreviewBanner status={conference.status} />
        </div>
      )}

      <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-green-100">
        <svg className="h-7 w-7 text-green-700" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
        </svg>
      </div>

      <h1 className="text-2xl font-semibold text-gray-900">Checkout complete</h1>
      <p className="mt-2 text-sm text-gray-600">
        Payment for <strong>{conference.name}</strong> was submitted. It may take a few seconds
        for your order to finalise.
      </p>
      <p className="mt-1 text-sm text-gray-500">
        Once confirmed, any seats you didn&apos;t already assign are ready to assign to your team.
      </p>

      {memberNext && (
        <div className="mx-auto mt-6 max-w-xl rounded-lg border border-gray-200 bg-gray-50 p-4 text-left text-sm text-gray-700">
          <p className="font-semibold text-gray-900">Next for your institution</p>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            <li>
              <Link href={memberNext.bursaryHref} className="font-medium text-[#163D6D] underline">
                Request travel support
              </Link>{" "}
              for one delegate: hotel nights, travel, or both.
            </li>
            {memberNext.cancollHref && (
              <li>
                CANCOLL pays the registration for one delegate from each institution that belongs to CANCOLL.{" "}
                <Link href={memberNext.cancollHref} className="font-medium text-[#163D6D] underline">
                  Find out about joining CANCOLL
                </Link>
                .
              </li>
            )}
          </ul>
        </div>
      )}

      <div className="mt-6 flex flex-wrap justify-center gap-3">
        {orgConferenceHref ? (
          <Link
            href={orgConferenceHref}
            className="rounded-md bg-[#EE2A2E] px-5 py-2.5 text-sm font-medium text-white hover:bg-[#b50001]"
          >
            Go to your org profile to assign seats →
          </Link>
        ) : null}
        <Link
          href={`/conference/${year}/${edition}/orders${orgParam}`}
          className="rounded-md border border-gray-300 px-5 py-2.5 text-sm font-medium text-gray-700 hover:border-gray-400"
        >
          View orders
        </Link>
        <Link
          href={`/conference/${year}/${edition}${orgParam}`}
          className="rounded-md border border-gray-300 px-5 py-2.5 text-sm font-medium text-gray-700 hover:border-gray-400"
        >
          Back to conference
        </Link>
      </div>
    </main>
  );
}
