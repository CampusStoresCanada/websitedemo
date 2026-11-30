"use client";

import { useTransition } from "react";

/**
 * Any page that failed to load, in place of the page. The header and footer stay.
 *
 * What a slow database looks like to a visitor, now that it no longer looks like
 * "404: This page could not be found" (lib/supabase/read.ts). Says nothing about
 * why: in production the error arrives without its message, and nothing here is
 * the visitor's to fix except trying again.
 */
export default function PageError({ retry }: { retry: () => void }) {
  const [trying, startTrying] = useTransition();

  return (
    <div className="mx-auto max-w-xl px-4 py-24 text-center" role="alert">
      <h1 className="text-2xl font-semibold text-gray-900">This page didn&apos;t load</h1>
      <p className="mt-3 text-gray-600">
        Something went wrong on our side. Your link is fine. Please try again in a moment.
      </p>
      <button
        type="button"
        onClick={() => startTrying(() => retry())}
        disabled={trying}
        className="mt-6 inline-flex h-11 items-center rounded-full bg-[#EE2A2E] px-6 text-sm font-medium text-white transition-all hover:bg-[#D92327] disabled:opacity-60"
      >
        {trying ? "Trying again…" : "Try again"}
      </button>
    </div>
  );
}
