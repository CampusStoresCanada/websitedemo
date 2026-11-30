import { escapeIcs, foldLine, formatIcsDateTime } from "@/lib/board/action-ics";

/**
 * The showcase as a calendar file. The UID never changes, so opening a later
 * reminder's copy updates the entry somebody already has instead of adding
 * a second one.
 */
export function buildShowcaseIcs(params: {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string;
  joinUrl: string;
  pageUrl: string;
  now?: Date;
}): string {
  const description = [
    `Join: ${params.joinUrl}`,
    `Add or check your hot product: ${params.pageUrl}`,
    "For CSC members. Please don't forward this invitation.",
  ].join("\n\n");
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Campus Stores Canada//Hot Products Showcase//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:hot-products-${params.id}@campusstores.ca`,
    `DTSTAMP:${formatIcsDateTime(params.now ?? new Date())}`,
    `DTSTART:${formatIcsDateTime(new Date(params.startsAt))}`,
    `DTEND:${formatIcsDateTime(new Date(params.endsAt))}`,
    `SUMMARY:${escapeIcs(`CSC ${params.name}`)}`,
    `LOCATION:${escapeIcs(params.joinUrl)}`,
    `DESCRIPTION:${escapeIcs(description)}`,
    `URL:${params.joinUrl}`,
    "STATUS:CONFIRMED",
    "TRANSP:OPAQUE",
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    `DESCRIPTION:${escapeIcs(`CSC ${params.name}`)}`,
    "TRIGGER:-PT15M",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.map(foldLine).join("\r\n") + "\r\n";
}
