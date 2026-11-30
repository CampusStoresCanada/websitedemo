"use client";

import { useState, useTransition } from "react";
import { saveShowcaseSettings } from "@/lib/actions/hot-products";

export default function ShowcaseSettingsForm({
  showcaseId,
  eventId,
  joinUrl,
  events,
}: {
  showcaseId: string;
  eventId: string | null;
  joinUrl: string | null;
  events: Array<{ id: string; label: string }>;
}) {
  const [event, setEvent] = useState(eventId ?? "");
  const [url, setUrl] = useState(joinUrl ?? "");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  return (
    <form
      className="grid gap-4 text-sm md:grid-cols-[1fr_1fr_auto] md:items-end"
      onSubmit={(e) => {
        e.preventDefault();
        startTransition(async () => {
          const result = await saveShowcaseSettings({ showcaseId, eventId: event || null, joinUrl: url });
          setMessage(result.success ? { ok: true, text: "Saved" } : { ok: false, text: result.error });
        });
      }}
    >
      <label className="block">
        <span className="font-medium text-gray-900">Event people RSVP to</span>
        <select value={event} onChange={(e) => setEvent(e.target.value)} className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1.5">
          <option value="">Not linked yet</option>
          {events.map((e) => (
            <option key={e.id} value={e.id}>
              {e.label}
            </option>
          ))}
        </select>
      </label>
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
        <p role="status" className={`md:col-span-3 ${message.ok ? "text-gray-600" : "font-medium text-[#C81E22]"}`}>
          {message.text}
        </p>
      )}
    </form>
  );
}
