import { createClient } from "@/lib/supabase/server";
import { readOne } from "@/lib/supabase/read";

export interface ResolvedOrg {
  id: string;
  name: string;
  slug: string;
  membership_status: string | null;
}

/**
 * Resolve an organization slug to its core identifiers.
 *
 * Uses the server Supabase client (cookie-based auth) so RLS is respected.
 * Returns null if the slug does not match any non-archived organization, and
 * throws if the read failed, so a slow database is never a 404.
 */
export async function resolveOrgSlug(
  slug: string
): Promise<ResolvedOrg | null> {
  const supabase = await createClient();

  const data = await readOne(`organization ${slug}`, () =>
    supabase
      .from("organizations")
      .select("id, name, slug, membership_status")
      .eq("slug", slug)
      .is("archived_at", null)
      .maybeSingle()
  );

  if (!data) {
    return null;
  }

  return {
    id: data.id,
    name: data.name ?? "",
    slug: data.slug ?? slug,
    membership_status: data.membership_status,
  };
}
