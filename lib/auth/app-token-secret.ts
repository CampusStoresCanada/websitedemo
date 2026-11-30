/**
 * The HMAC secret behind the tokens this app mints for itself: badge codes
 * (lib/conference/badges/tokens.ts) and emailed event-action links
 * (lib/email/eventActionTokens.ts).
 *
 * ⛔ This used to BE the Supabase service key, so replacing that key would have
 * silently changed every badge code derived after it. A badge row stores only a
 * hash, so a reprint would have scanned to nothing.
 *
 * `APP_TOKEN_SECRET` must be set to the service key that was in force when the
 * existing codes were minted, NOT to a fresh random value: the derived codes
 * have to stay byte-identical.
 *
 * Until it is set we fall back to the legacy service key, so deploying this
 * changes nothing. The fallback refuses a new-style key (`sb_...`): reaching it
 * with one means the key was swapped before the secret was split out, and an
 * error here is far better than a print run of dead badges.
 */
export function appTokenSecret(): string {
  const dedicated = process.env.APP_TOKEN_SECRET?.trim();
  if (dedicated) return dedicated;

  const legacy = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!legacy) throw new Error("APP_TOKEN_SECRET is not set");
  if (legacy.startsWith("sb_")) {
    throw new Error(
      "APP_TOKEN_SECRET is not set and the Supabase service key has been replaced. " +
        "Set APP_TOKEN_SECRET to the previous service key so existing badge codes and " +
        "event links keep working."
    );
  }
  return legacy;
}
