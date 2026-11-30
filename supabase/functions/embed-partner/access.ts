/**
 * Who may call embed-partner, and which key it uses to reach the database.
 *
 * ⛔ This function is deployed with verify_jwt off and had no check of its own,
 * so anyone with the URL could spend Anthropic and Voyage credits and overwrite
 * partner summaries. It now needs a shared secret, and refuses everyone when the
 * secret is missing.
 *
 * Not the service key: new-style Supabase keys are not JWTs and may not be sent
 * as a Bearer token, and a caller needs permission to embed, not the database.
 *
 * Web Crypto only, so the same file runs in Deno and under vitest.
 */

export const CALLER_SECRET_HEADER = "x-embed-partner-secret";

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** Compares digests, so neither length nor content leaks through timing. */
export async function callerIsAllowed(
  presented: string | null,
  expected: string | undefined
): Promise<boolean> {
  const secret = expected?.trim();
  if (!secret || !presented) return false;
  const [a, b] = await Promise.all([sha256(presented), sha256(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * The new secret key when the project has one, otherwise the legacy service key.
 * `SUPABASE_SECRET_KEYS` is a JSON object keyed by name; the first key is `default`.
 */
export function databaseKey(secretKeysJson: string | undefined, legacyKey: string | undefined): string {
  if (secretKeysJson) {
    try {
      const named: unknown = JSON.parse(secretKeysJson);
      const key = (named as Record<string, unknown> | null)?.default;
      if (typeof key === "string" && key) return key;
    } catch {
      // Malformed: fall through to the legacy key rather than failing to boot.
    }
  }
  if (!legacyKey) throw new Error("No Supabase secret key is available to embed-partner");
  return legacyKey;
}
