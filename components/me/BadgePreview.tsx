/**
 * Their badge, as the print run will print it.
 *
 * ⛔ Two earlier versions drew something else. The first was a card I
 * invented. The second called `renderBadgeHtml` for the markup alone: no badge
 * stylesheet (that lives in `renderJobDocumentHtml`), no logo, no map centre,
 * so the layers stacked down the page and a member saw her name and nothing
 * else (Naomi Nichol, 2026-12-04). A preview that does not match the print run
 * gets someone to sign off on a badge that is not theirs.
 *
 * So the server builds the print document itself, front only, for this one
 * person (`buildBadgePreviewDocument`, which shares the print job's step that
 * turns a seat into a badge record), and this shows it in a frame at the
 * card's real size. The frame keeps the badge's stylesheet out of the page and
 * runs no script.
 *
 * When that document could not be built, it shows the words as data and says
 * so. An honest field list beats a convincing drawing of something else.
 */
export default function BadgePreview({
  preview,
  person,
}: {
  preview: { html: string; widthPx: number; heightPx: number } | null;
  person: {
    displayName: string | null;
    roleTitle: string | null;
    organizationName: string | null;
  };
}) {
  if (!preview) {
    return (
      <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
        <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">
          What your badge will say
        </p>
        <dl className="mt-2 space-y-1 text-sm">
          <Row label="Name" value={person.displayName} />
          <Row label="Job title" value={person.roleTitle} />
          <Row label="Organisation" value={person.organizationName} />
        </dl>
        <p className="mt-2 text-xs text-gray-500">
          We couldn&rsquo;t draw your badge just now, so these are the words that will
          be printed on it.
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">
        Your badge
      </p>
      <div className="mt-2 overflow-x-auto">
        <iframe
          title="Your badge"
          srcDoc={preview.html}
          sandbox="allow-same-origin"
          loading="lazy"
          // No border: the page is border-box, so one would eat into the
          // card and put scrollbars on it. The sheet's own grey frames it.
          className="mx-auto block"
          style={{ width: preview.widthPx, height: preview.heightPx }}
        />
      </div>
      <p className="mt-2 text-xs text-gray-500">
        Printed from your contact details. Anything wrong here is wrong on the badge.
      </p>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="flex gap-2">
      <dt className="w-28 shrink-0 text-gray-500">{label}</dt>
      <dd className={value?.trim() ? "text-gray-900" : "text-amber-800"}>
        {value?.trim() || "missing"}
      </dd>
    </div>
  );
}
