import { readFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { receiptFileForQuickBooks } from "../receipt-file";

const bytes = (b: Buffer) => new Uint8Array(b);

describe("a receipt on its way to QuickBooks", () => {
  it("leaves a PDF, JPEG or PNG as it is", async () => {
    const data = bytes(Buffer.from("%PDF-1.4"));
    const file = await receiptFileForQuickBooks({ label: "Hotel", fileName: "Folio 12/3.pdf", contentType: "application/pdf", data });
    expect(file).toEqual({ name: "Hotel - Folio 12_3.pdf", contentType: "application/pdf", data });
  });

  it("turns an iPhone photo into a JPEG", async () => {
    const data = bytes(readFileSync(path.join(__dirname, "fixtures/receipt.heic")));
    const file = await receiptFileForQuickBooks({ label: "Airfare", fileName: "IMG_0412.HEIC", contentType: "image/heic", data });
    expect([file.name, file.contentType]).toEqual(["Airfare - IMG_0412.jpg", "image/jpeg"]);
    const meta = await sharp(file.data).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["jpeg", 64, 48]);
    const { dominant } = await sharp(file.data).stats();
    expect(dominant.r).toBeGreaterThan(150);
    expect(dominant.g).toBeLessThan(60);
  });

  it("turns a WebP into a JPEG", async () => {
    const data = bytes(await sharp({ create: { width: 10, height: 10, channels: 3, background: "#fff" } }).webp().toBuffer());
    const file = await receiptFileForQuickBooks({ label: "Train", fileName: "via.webp", contentType: "image/webp", data });
    expect([file.name, (await sharp(file.data).metadata()).format]).toEqual(["Train - via.jpg", "jpeg"]);
  });
});
