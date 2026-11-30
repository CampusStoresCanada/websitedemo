"use client";

import { useState, useTransition } from "react";
import { saveJoinLink } from "@/lib/actions/hot-products";

export default function JoinLinkForm({ showcaseId, joinUrl }: { showcaseId: string; joinUrl: string | null }) {
  const [url, setUrl] = useState(joinUrl ?? "");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  return (
    <form
      className="grid gap-4 text-sm md:grid-cols-[1fr_auto] md:items-end"
      onSubmit={(e) => {
        e.preventDefault();
        startTransition(async () => {
          const result = await saveJoinLink(showcaseId, url);
          setMessage(result.success ? { ok: true, text: "Saved" } : { ok: false, text: result.error });
        });
      }}
    >
      <label className="block">
        <span className="font-medium text-gray-900">Join link, shown to members on the sign-up page</span>
        <input
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://meet.google.com/…"
          className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1.5"
        />
      </label>
      <button type="submit" disabled={isPending} className="rounded-md bg-[#163D6D] px-4 py-2 font-semibold text-white disabled:opacity-50">
        {isPending ? "Saving…" : "Save"}
      </button>
      {message && (
        <p role="status" className={`md:col-span-2 ${message.ok ? "text-gray-600" : "font-medium text-[#C81E22]"}`}>
          {message.text}
        </p>
      )}
    </form>
  );
}
