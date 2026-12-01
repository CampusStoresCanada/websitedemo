// A receipt as QuickBooks will take it. Every file it holds is a PDF, JPEG or
// PNG (plus spreadsheets); an iPhone photo (HEIC) or a WebP is turned into a
// JPEG on the way. The original stays in storage as the claimant uploaded it.

import sharp, { type Sharp } from "sharp";

const ACCEPTED: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
};

export type ReceiptFile = { name: string; contentType: string; data: Uint8Array<ArrayBuffer> };

async function toJpeg(data: Uint8Array<ArrayBuffer>, contentType: string): Promise<Uint8Array<ArrayBuffer>> {
  let image: Sharp;
  if (contentType === "image/heic" || contentType === "image/heif") {
    // sharp can't read an iPhone's HEIC. The decoder is a 9MB module, so it
    // loads only when one turns up.
    const { default: decode } = await import("heic-decode");
    const raw = await decode({ buffer: data });
    image = sharp(new Uint8Array(raw.data), { raw: { width: raw.width, height: raw.height, channels: 4 } });
  } else {
    image = sharp(data).rotate();
  }
  return new Uint8Array(await image.flatten({ background: "#ffffff" }).jpeg({ quality: 85 }).toBuffer());
}

/** Named for its expense, so the list on the Bill reads "Hotel - folio.pdf". */
export async function receiptFileForQuickBooks(params: {
  label: string;
  fileName: string;
  contentType: string;
  data: Uint8Array<ArrayBuffer>;
}): Promise<ReceiptFile> {
  const base = `${params.label} - ${params.fileName.replace(/\.[^.]*$/, "")}`
    .replace(/[^a-zA-Z0-9 ._()-]/g, "_")
    .slice(0, 90);
  const extension = ACCEPTED[params.contentType];
  if (extension) return { name: `${base}.${extension}`, contentType: params.contentType, data: params.data };
  return { name: `${base}.jpg`, contentType: "image/jpeg", data: await toJpeg(params.data, params.contentType) };
}
