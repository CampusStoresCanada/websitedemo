declare module "heic-decode" {
  /** Decodes the main image in a HEIC/HEIF file to RGBA. */
  export default function decode(input: {
    buffer: Uint8Array;
  }): Promise<{ width: number; height: number; data: Uint8ClampedArray }>;
}
