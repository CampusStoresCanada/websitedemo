import Link from "next/link";
import { notFound } from "next/navigation";
import { createAdminClient } from "@/lib/supabase/admin";
import { getOptionalAuthContext, isGlobalAdmin } from "@/lib/auth/guards";
import { loginWithNext } from "@/lib/auth/login-redirect";
import { loadConferenceOnSale } from "@/lib/conference/big-ideas-day";
import { loadModeratorBoard, MODERATOR_SHIFT_CAPACITY } from "@/lib/conference/moderator-shifts";
import ModeratorShifts from "@/components/conference/ModeratorShifts";

/**
 * The board picks its Big Ideas Day moderator shifts here.
 *
 * Made to be framed in a Board Stuff post: /big-ideas-day/moderators?embed=1
 * drops the site's header and footer (app/layout.tsx). Circle and the site
 * share a domain, so a director signed in on the website is signed in inside
 * the post too. The Circle phone app keeps its own sign-ins, so signing in
 * happens inside the frame and comes straight back here.
 */

export const dynamic = "force-dynamic";
export const metadata = { title: "Big Ideas Day moderators" };

const NUMBER_WORDS: Record<number, string> = { 2: "two", 3: "three", 4: "four" };

export default async function ModeratorShiftsPage({
  searchParams,
}: {
  searchParams: Promise<{ embed?: string }>;
}) {
  const embedded = (await searchParams).embed === "1";
  const db = createAdminClient();
  const conference = await loadConferenceOnSale(db);
  if (!conference) notFound();

  const auth = await getOptionalAuthContext();
  const board = await loadModeratorBoard(db, conference.id, auth?.userId ?? null);

  // Signing in happens in the frame and comes back to it header-less.
  const signIn = loginWithNext("/big-ideas-day/moderators", { embed: embedded ? "1" : undefined });

  return (
    <main className={embedded ? "px-4 py-5" : "mx-auto max-w-3xl px-4 py-12"}>
      <h1 className="text-2xl font-semibold text-gray-900">Pick your time as a moderator</h1>
      <p className="mt-1 text-sm text-gray-600">
        {board?.dayLabel ? `Big Ideas Day is ${board.dayLabel}. ` : ""}
        Each shift needs {NUMBER_WORDS[MODERATOR_SHIFT_CAPACITY] ?? MODERATOR_SHIFT_CAPACITY} directors.
        Take any shift with an open place, and drop it if your plans change.
      </p>

      <div className="mt-6">
        {!auth ? (
          <div className="rounded-xl border border-gray-200 bg-gray-50 p-5">
            <p className="text-sm text-gray-700">Sign in to your CSC account to pick a shift.</p>
            <Link
              href={signIn}
              className="mt-3 inline-block rounded-md bg-[#EE2A2E] px-5 py-2.5 text-sm font-medium text-white hover:bg-[#b50001]"
            >
              Sign in
            </Link>
          </div>
        ) : !isGlobalAdmin(auth.globalRole) ? (
          <p className="rounded-xl border border-gray-200 bg-gray-50 p-5 text-sm text-gray-700">
            This sign-up is for CSC&apos;s board of directors.
          </p>
        ) : !board || board.shifts.length === 0 ? (
          <p className="rounded-xl border border-gray-200 bg-gray-50 p-5 text-sm text-gray-700">
            The Big Ideas Day schedule is not set yet, so there are no shifts to pick.
          </p>
        ) : (
          <ModeratorShifts
            conferenceId={conference.id}
            shifts={board.shifts}
            stranded={board.stranded}
            viewerId={auth.userId}
          />
        )}
      </div>
    </main>
  );
}
