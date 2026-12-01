/**
 * The name Circle holds for a member, if it is fit to write back to a contact.
 *
 * ⛔ An email address is never a name. Invites used to create the Circle
 * account with the address as its name, and the nightly sweep then copied it
 * over the real one: 13 people were renamed to their own email between
 * September and December 2026. A Circle account can still carry an address
 * (nobody gave a name, or they typed one themselves); it stays there.
 */
export function nameFromCircle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  return name && !name.includes("@") ? name : null;
}
