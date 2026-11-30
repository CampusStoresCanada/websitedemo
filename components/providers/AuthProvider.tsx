"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  useCallback,
  useMemo,
  useRef,
} from "react";
import { createClient } from "@/lib/supabase/client";
import { withTimeout } from "@/lib/auth/with-timeout";
import { derivePermissionState } from "@/lib/auth/permissions";
import { opensBenchmarkingAdmin } from "@/lib/auth/capability-names";
import type { User } from "@supabase/supabase-js";
import type {
  GlobalRole,
  PermissionState,
  UserOrganization,
  UserProfile,
} from "@/lib/auth/types";
import type { MembershipProgramDef } from "@/lib/policy/types";
import type { PresentationLevel } from "@/lib/presentation/mode";
import { loginWithNext } from "@/lib/auth/login-redirect";
import { inForceOrgLinkFilter } from "@/lib/auth/org-link";
import { createIdleActivity } from "@/lib/auth/idle-activity";

// Client-safe fallback matching lib/policy/engine.ts's server-only
// defaultMembershipPrograms() — only used if this provider somehow mounts
// without SSR-seeded initialAuth (programs config can't be fetched
// client-side; createAdminClient() is server-only). rateCents is a
// placeholder here since permission resolution never reads it.
const FALLBACK_PROGRAMS: MembershipProgramDef[] = [
  {
    key: "member",
    orgTypeValue: "Member",
    label: "Member",
    permissionLevel: "member",
    orgAdminElevates: true,
    conferenceTier: "member",
    invoiceType: "membership",
    billing: { mode: "metric_engine" },
  },
  {
    key: "partner",
    orgTypeValue: "Vendor Partner",
    label: "Vendor Partner",
    permissionLevel: "partner",
    orgAdminElevates: false,
    conferenceTier: "partner",
    invoiceType: "partnership",
    billing: { mode: "flat_rate", rateCents: 0 },
  },
];

interface AuthContextValue {
  user: User | null;
  profile: UserProfile | null;
  globalRole: GlobalRole;
  permissionState: PermissionState;
  organizations: UserOrganization[];
  /** SSR-seeded once per session; reused (not re-fetched) for every
   *  client-side persona/permission re-derivation — see programsRef. */
  programs: MembershipProgramDef[];
  isLoading: boolean;
  decryptionKey: CryptoKey | null;
  /** True if the user's primary member org has completed the benchmarking survey */
  isSurveyParticipant: boolean;
  /** True if the user is tagged as a benchmarking reviewer */
  isBenchmarkingReviewer: boolean;
  isBenchmarkingContentReviewer: boolean;
  /** True if the viewer's own org is a CANCOLL member — grants visibility of CANCOLL status on partner profiles */
  isCancollMember: boolean;
  /**
   * The audience a CSC staff account is presenting AS, or null.
   *
   * ⛔ DISPLAY ONLY. Never gate a capability on this — `permissionState` is
   * deliberately NOT lowered by presentation mode, because the whole point is
   * that staff keep working while masked. Use it to suppress affordances that
   * would misrepresent the audience being shown (a "View as Partner" toggle a
   * real partner never has, a banner announcing admin access), not to decide
   * who may do something. Server-seeded; see lib/presentation/mode.ts.
   */
  presentationMode: PresentationLevel | null;
  signOut: () => Promise<void>;
  refreshPermissions: () => Promise<void>;
  devOverride: PermissionState | null;
  setDevOverride: (state: PermissionState | null) => void;
  devSurveyParticipantOverride: boolean | null;
  setDevSurveyParticipantOverride: (override: boolean | null) => void;
  requiresReauth: boolean;
  reauthMessage: string | null;
  reauthCountdownSeconds: number;
  idleWarningVisible: boolean;
  idleSecondsRemaining: number;
  keepSessionAlive: () => void;
}

const AuthContext = createContext<AuthContextValue>({
  user: null,
  profile: null,
  globalRole: "user",
  permissionState: "public",
  organizations: [],
  programs: FALLBACK_PROGRAMS,
  isLoading: true,
  decryptionKey: null,
  isSurveyParticipant: false,
  isBenchmarkingReviewer: false,
  isBenchmarkingContentReviewer: false,
  isCancollMember: false,
  presentationMode: null,
  signOut: async () => {},
  refreshPermissions: async () => {},
  devOverride: null,
  setDevOverride: () => {},
  devSurveyParticipantOverride: null,
  setDevSurveyParticipantOverride: () => {},
  requiresReauth: false,
  reauthMessage: null,
  reauthCountdownSeconds: 0,
  idleWarningVisible: false,
  idleSecondsRemaining: 0,
  keepSessionAlive: () => {},
});

export function useAuth() {
  return useContext(AuthContext);
}

interface AuthProviderProps {
  children: React.ReactNode;
  initialAuth?: {
    user: { id: string; email?: string } | null;
    profile: UserProfile | null;
    globalRole: GlobalRole;
    permissionState: PermissionState;
    organizations: UserOrganization[];
    programs: MembershipProgramDef[];
    isSurveyParticipant: boolean;
    isBenchmarkingReviewer: boolean;
    isBenchmarkingContentReviewer: boolean;
    isCancollMember?: boolean;
    presentationMode?: PresentationLevel | null;
  } | null;
}

const MAX_PERMISSION_RETRIES = 3;
const RETRY_BASE_MS = 500;
const REAUTH_REDIRECT_DELAY_MS = 25000;
const AUTH_BOOTSTRAP_TIMEOUT_MS = 8000;
const AUTH_FETCH_TIMEOUT_MS = 2500;
const ADMIN_IDLE_TIMEOUT_MS = 8 * 60 * 60 * 1000;
const STANDARD_IDLE_TIMEOUT_MS = 25 * 60 * 1000;
const STANDARD_IDLE_WARNING_MS = 5 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return {
      type: err.constructor?.name ?? "Error",
      name: err.name,
      message: err.message,
      stack: err.stack ?? null,
      cause: typeof err.cause === "undefined" ? null : describeError(err.cause),
    };
  }

  if (typeof err === "object" && err !== null) {
    const objectRecord = err as Record<string, unknown>;
    const ownNames = Object.getOwnPropertyNames(err);
    const ownEntries = ownNames.reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = objectRecord[key];
      return acc;
    }, {});

    const knownFields = {
      code: objectRecord.code ?? null,
      message: objectRecord.message ?? null,
      details: objectRecord.details ?? null,
      hint: objectRecord.hint ?? null,
      status: objectRecord.status ?? objectRecord.statusCode ?? null,
      error: objectRecord.error ?? objectRecord.error_description ?? null,
    };

    return {
      type: err.constructor?.name ?? "Object",
      ...knownFields,
      keys: ownNames,
      ownEntries,
      asString: String(err),
    };
  }

  return { type: typeof err, value: err };
}

function isExpectedMissingSessionError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const maybeError = err as { name?: string; message?: string };
  const name = (maybeError.name ?? "").toLowerCase();
  const message = (maybeError.message ?? "").toLowerCase();
  return (
    name.includes("authsessionmissingerror") ||
    message.includes("auth session missing")
  );
}

async function emitAuthTelemetry(
  event: "auth_idle_timeout" | "auth_bootstrap_recovery_failed",
  details: Record<string, unknown>,
): Promise<void> {
  try {
    await fetch("/api/telemetry/auth-event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      keepalive: true,
      body: JSON.stringify({ event, details }),
    });
  } catch {
    // non-blocking telemetry
  }
}

export function AuthProvider({
  children,
  initialAuth = null,
}: AuthProviderProps) {
  const hasInitialAuthUser = Boolean(initialAuth?.user);
  const initialUser = initialAuth?.user
    ? ({ id: initialAuth.user.id, email: initialAuth.user.email } as User)
    : null;
  // Auth state - starts empty, populated from client-side cookie check
  const [user, setUser] = useState<User | null>(initialUser);
  const [profile, setProfile] = useState<UserProfile | null>(
    initialAuth?.profile ?? null,
  );
  const [globalRole, setGlobalRole] = useState<GlobalRole>(
    initialAuth?.globalRole ?? "user",
  );
  const [permissionState, setPermissionState] = useState<PermissionState>(
    initialAuth?.permissionState ?? "public",
  );
  const [organizations, setOrganizations] = useState<UserOrganization[]>(
    initialAuth?.organizations ?? [],
  );
  const [isSurveyParticipant, setIsSurveyParticipant] = useState<boolean>(
    initialAuth?.isSurveyParticipant ?? false,
  );
  const [isBenchmarkingReviewer, setIsBenchmarkingReviewer] = useState<boolean>(
    initialAuth?.isBenchmarkingReviewer ?? false,
  );
  const [isBenchmarkingContentReviewer, setIsBenchmarkingContentReviewer] =
    useState<boolean>(initialAuth?.isBenchmarkingContentReviewer ?? false);
  const [isCancollMember, setIsCancollMember] = useState<boolean>(
    initialAuth?.isCancollMember ?? false,
  );
  // Pass-through rather than state: presentation mode changes only through the
  // server action, which revalidates the layout root and reseeds initialAuth.
  // Holding it in useState would let a stale copy survive that refresh.
  const presentationMode = initialAuth?.presentationMode ?? null;
  const [isLoading, setIsLoading] = useState(initialAuth ? false : true);
  const [decryptionKey, setDecryptionKey] = useState<CryptoKey | null>(null);
  const [devOverride, setDevOverride] = useState<PermissionState | null>(null);
  const [devSurveyParticipantOverride, setDevSurveyParticipantOverride] =
    useState<boolean | null>(null);
  const [requiresReauth, setRequiresReauth] = useState(false);
  const [reauthMessage, setReauthMessage] = useState<string | null>(null);
  const [reauthCountdownSeconds, setReauthCountdownSeconds] = useState(0);
  const [idleWarningVisible, setIdleWarningVisible] = useState(false);
  const [idleSecondsRemaining, setIdleSecondsRemaining] = useState(0);
  // Programs config rarely changes (admin-edited only) — reuse the SSR-seeded
  // snapshot for every client-side re-derivation rather than re-fetching
  // (getProgramsConfig() is server-only anyway, so there's no client fetch
  // path to add even if we wanted fresher data on every auth-state-change).
  const programsRef = useRef<MembershipProgramDef[]>(
    initialAuth?.programs ?? FALLBACK_PROGRAMS,
  );
  const consecutivePermissionFailuresRef = useRef(0);
  const [idleActivity] = useState(() =>
    createIdleActivity(() =>
      typeof window === "undefined" ? null : window.localStorage,
    ),
  );
  const idleTimeoutTriggeredRef = useRef(false);
  const ensuredCircleSessionForUserRef = useRef<string | null>(null);
  const finalizedConferenceAssignmentsForUserRef = useRef<string | null>(null);
  const bootstrapResolvedRef = useRef(Boolean(initialAuth));
  const lastKnownGoodRef = useRef<{
    userId: string;
    profile: UserProfile | null;
    globalRole: GlobalRole;
    permissionState: PermissionState;
    organizations: UserOrganization[];
    isSurveyParticipant: boolean;
    isBenchmarkingReviewer: boolean;
    isBenchmarkingContentReviewer: boolean;
    isCancollMember: boolean;
  } | null>(
    initialAuth
      ? {
          userId: initialAuth.user?.id ?? "",
          profile: initialAuth.profile,
          globalRole: initialAuth.globalRole,
          permissionState: initialAuth.permissionState,
          organizations: initialAuth.organizations,
          isSurveyParticipant: initialAuth.isSurveyParticipant,
          isBenchmarkingReviewer: initialAuth.isBenchmarkingReviewer,
          isBenchmarkingContentReviewer:
            initialAuth.isBenchmarkingContentReviewer,
          isCancollMember: initialAuth.isCancollMember ?? false,
        }
      : null,
  );

  const supabase = useMemo(() => createClient(), []);

  const clearAuthState = useCallback(() => {
    setUser(null);
    setProfile(null);
    setOrganizations([]);
    setGlobalRole("user");
    setPermissionState("public");
    setIsSurveyParticipant(false);
    setIsBenchmarkingReviewer(false);
    setIsBenchmarkingContentReviewer(false);
    setDecryptionKey(null);
    setDevOverride(null);
    setDevSurveyParticipantOverride(null);
    setIdleWarningVisible(false);
    setIdleSecondsRemaining(0);
    ensuredCircleSessionForUserRef.current = null;
    finalizedConferenceAssignmentsForUserRef.current = null;
    lastKnownGoodRef.current = null;
    consecutivePermissionFailuresRef.current = 0;
  }, []);

  const ensureCircleSession = useCallback(async (userId: string) => {
    if (ensuredCircleSessionForUserRef.current === userId) {
      return;
    }

    ensuredCircleSessionForUserRef.current = userId;

    try {
      const response = await fetch("/api/circle/session/ensure", {
        method: "POST",
        credentials: "same-origin",
      });
      if (!response.ok) {
        ensuredCircleSessionForUserRef.current = null;
      }
    } catch {
      ensuredCircleSessionForUserRef.current = null;
    }
  }, []);

  const finalizePendingConferenceAssignments = useCallback(
    async (userId: string) => {
      if (finalizedConferenceAssignmentsForUserRef.current === userId) {
        return;
      }

      finalizedConferenceAssignmentsForUserRef.current = userId;

      try {
        await fetch("/api/conference/assignments/finalize", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "content-type": "application/json",
          },
        });
      } catch {
        // Non-blocking: assignment finalization retries next auth refresh.
        finalizedConferenceAssignmentsForUserRef.current = null;
      }
    },
    [],
  );

  const keepSessionAlive = useCallback(() => {
    idleActivity.touch(Date.now());
    idleTimeoutTriggeredRef.current = false;
    setIdleWarningVisible(false);
    setIdleSecondsRemaining(0);
  }, [idleActivity]);

  const finishBootstrap = useCallback(() => {
    if (bootstrapResolvedRef.current) return;
    bootstrapResolvedRef.current = true;
    setIsLoading(false);
  }, []);

  const fetchUserData = useCallback(
    /**
     * ⚠️ `signal` is optional so the non-deadline caller (`refreshPermissions`)
     * keeps working unchanged, but every query below honours it when given —
     * otherwise a cancelled attempt would still hold four requests open.
     */
    async (userId: string, signal?: AbortSignal, timings?: Record<string, number>) => {
      /**
       * ⚠️ Per-call timing, because "fetchUserData timed out after 2500ms" says
       * nothing about WHICH of the four calls was slow — and the database is not
       * the answer: the RPC measures 30ms and the org query 2.7ms with RLS
       * applied, with Postgres hoisting the auth.uid() checks into InitPlans that
       * never execute. Something between the browser and that is spending the
       * budget, and one aggregate number cannot say what.
       *
       * Recorded into a caller-owned object rather than returned, so the numbers
       * survive the timeout that discards this promise — which is exactly the
       * case worth seeing.
       */
      // ⚠️ PromiseLike, not Promise: supabase-js query builders are thenables and
      // only become promises when awaited.
      const mark = async <T,>(label: string, work: PromiseLike<T>): Promise<T> => {
        const started = performance.now();
        // ⛔ Mark PENDING synchronously. The first version only wrote on settle,
        // so a timed-out attempt logged `timings: {}` — true, but unreadable: it
        // could not tell "never started" from "started and still hanging". -1
        // means started and not yet back.
        if (timings) timings[label] = -1;
        try {
          return await work;
        } finally {
          const ms = Math.round(performance.now() - started);
          if (timings) timings[label] = ms;
          // ⚠️ The interesting case settles AFTER the deadline, by which time the
          // caller has already logged and thrown its object away. Report the real
          // duration when it finally arrives — that number is the whole question.
          if (ms > AUTH_FETCH_TIMEOUT_MS) {
            console.warn(`[AuthProvider] ${label} settled LATE: ${ms}ms`);
          }
        }
      };

      const [profileResult, orgsResult, grantsResult] = await Promise.all([
        mark("profiles", supabase.from("profiles").select("*").eq("id", userId)
          .abortSignal(signal as AbortSignal)
          .single()),
        mark("orgs", supabase
          .from("user_organizations")
          .select(
            `
            id,
            user_id,
            organization_id,
            role,
            status,
            created_at,
            organization:organizations(id, name, type, slug, logo_url, is_cancoll_member, membership_status, memberships(status, program_key))
          `,
          )
          .eq("user_id", userId)
          .eq("status", "active")
          // A link past its end date is off from that day, nightly run or not.
          .or(inForceOrgLinkFilter())
          .abortSignal(signal as AbortSignal)),
        // Capabilities follow the roles this person currently holds.
        mark("capabilities", supabase.rpc("current_capabilities", { p_subject: userId })
          .abortSignal(signal as AbortSignal)),
      ]);

      if (profileResult.error || orgsResult.error) {
        const anyError = profileResult.error ?? orgsResult.error;
        const isAbort =
          anyError?.message?.toLowerCase().includes("abort") ||
          anyError?.details?.toLowerCase().includes("abort");
        if (!isAbort) {
          console.error(
            "[AuthProvider] query errors:",
            JSON.stringify(
              {
                profileError: profileResult.error
                  ? {
                      message: profileResult.error.message,
                      code: profileResult.error.code,
                      details: profileResult.error.details,
                      hint: profileResult.error.hint,
                    }
                  : null,
                orgsError: orgsResult.error
                  ? {
                      message: orgsResult.error.message,
                      code: orgsResult.error.code,
                      details: orgsResult.error.details,
                      hint: orgsResult.error.hint,
                    }
                  : null,
              },
              null,
              2,
            ),
          );
        }
        throw new Error("Failed to fetch profile or organization membership");
      }

      const userProfile =
        (profileResult.data as unknown as UserProfile) || null;
      const userOrgs = (orgsResult.data as unknown as UserOrganization[]) || [];
      const role: GlobalRole = userProfile?.global_role || "user";
      const programs = programsRef.current;
      const resolvedPermissionState = derivePermissionState(
        role,
        userOrgs,
        programs,
      );

      // Super admins and admins always have survey access.
      // For other roles, attempt benchmarking lookup best-effort only.
      let hasSurveyData = role === "super_admin" || role === "admin";
      if (!hasSurveyData) {
        const elevatingOrgTypes = new Set(
          programs.filter((p) => p.orgAdminElevates).map((p) => p.orgTypeValue),
        );
        const memberOrgIds = userOrgs
          .filter(
            (uo) =>
              uo.organization?.type != null &&
              elevatingOrgTypes.has(uo.organization.type) &&
              uo.role === "org_admin" &&
              uo.status === "active",
          )
          .map((uo) => uo.organization_id);

        // ⛔ Do not START a fourth request for an attempt already abandoned. This
        // one runs sequentially, after the three above, so without this guard a
        // timed-out attempt opens a brand-new connection on its way out.
        if (memberOrgIds.length > 0 && !signal?.aborted) {
          const { data: benchmarkingData, error: benchmarkingError } =
            await supabase
              .from("benchmarking")
              .select("organization_id")
              .in("organization_id", memberOrgIds)
              .limit(1)
              .abortSignal(signal as AbortSignal);

          if (benchmarkingError) {
            console.warn(
              "[AuthProvider] benchmarking query failed (non-blocking)",
              {
                code: benchmarkingError.code,
                message: benchmarkingError.message,
              },
            );
          } else {
            hasSurveyData = (benchmarkingData?.length ?? 0) > 0;
          }
        }
      }

      // True if any of the viewer's active orgs is a CANCOLL member
      const hasCANCOLL = userOrgs.some(
        (uo) => uo.organization?.is_cancoll_member === true,
      );

      // Persistent, non-httpOnly cookie so logged-out visits can tell "known
      // member/org admin/admin/partner, nudge log in" from "never seen them,
      // nudge join" — refreshed every time we resolve identity, not just on
      // sign-in, so it never goes stale while a session stays valid.
      if (typeof document !== "undefined") {
        document.cookie = `csc_had_session=${resolvedPermissionState}; max-age=31536000; path=/; SameSite=Lax`;
      }

      setProfile(userProfile);
      setOrganizations(userOrgs);
      setGlobalRole(role);
      setPermissionState(resolvedPermissionState);
      setIsSurveyParticipant(hasSurveyData);
      const heldCapabilities = new Set(
        ((grantsResult.data ?? []) as (string | { capability: string })[]).map(
          (g) => (typeof g === "string" ? g : g.capability),
        ),
      );
      const holdsQaVerify = heldCapabilities.has("benchmarking.qa_verify");
      // Matches isBenchmarkingReviewer in lib/auth/guards.ts. When the two
      // disagreed, a content reviewer had server access to the admin shell
      // with no link to it, and a lead had a link the server refused.
      const opensAdminShell = opensBenchmarkingAdmin([...heldCapabilities]);
      const holdsContentReview = heldCapabilities.has(
        "benchmarking.content_review",
      );
      setIsBenchmarkingReviewer(opensAdminShell);
      setIsBenchmarkingContentReviewer(holdsContentReview);
      setIsCancollMember(hasCANCOLL);
      setRequiresReauth(false);
      setReauthMessage(null);
      setReauthCountdownSeconds(0);
      consecutivePermissionFailuresRef.current = 0;
      lastKnownGoodRef.current = {
        userId,
        profile: userProfile,
        globalRole: role,
        permissionState: resolvedPermissionState,
        organizations: userOrgs,
        isSurveyParticipant: hasSurveyData,
        isBenchmarkingReviewer: opensAdminShell,
        isBenchmarkingContentReviewer: holdsContentReview,
        isCancollMember: hasCANCOLL,
      };

      console.log("[AuthProvider] fetchUserData success:", {
        userId,
        profileFound: !!userProfile,
        globalRole: role,
        permission: resolvedPermissionState,
        orgsCount: userOrgs.length,
      });
    },
    [supabase],
  );

  useEffect(() => {
    let mounted = true;
    let hasProcessedFirstLoadSession = false;

    const loadSession = async (
      session: { user: User } | null,
      source: string,
    ) => {
      if (!mounted) return;

      const isFirstLoadSessionCall = !hasProcessedFirstLoadSession;
      hasProcessedFirstLoadSession = true;

      if (!session?.user) {
        clearAuthState();
        finishBootstrap();
        return;
      }

      console.log(
        `[AuthProvider] loadSession (${source}):`,
        session.user.email,
      );
      setUser(session.user);
      const previousSnapshotUserId = lastKnownGoodRef.current?.userId ?? null;
      if (
        previousSnapshotUserId &&
        previousSnapshotUserId !== session.user.id
      ) {
        // Session switched accounts. Reset authz state to safe defaults until fresh fetch succeeds.
        setProfile(null);
        setOrganizations([]);
        setGlobalRole("user");
        setPermissionState("public");
        setIsSurveyParticipant(false);
        setIsBenchmarkingReviewer(false);
        setIsBenchmarkingContentReviewer(false);
        setDevOverride(null);
        setDevSurveyParticipantOverride(null);
        lastKnownGoodRef.current = null;
      }
      void ensureCircleSession(session.user.id);
      void finalizePendingConferenceAssignments(session.user.id);
      // Session identity is known at this point; do not block the entire app shell
      // while profile/permission hydration retries in the background.
      finishBootstrap();

      // Server already resolved this exact user via initialAuth on this same
      // request, and our state was seeded straight from it — skip the redundant
      // client-side re-fetch on this first callback only. Anything after the
      // first call (a later TOKEN_REFRESHED, etc.) still does a real fetch,
      // since a mid-session role/org change should still be caught.
      if (
        isFirstLoadSessionCall &&
        previousSnapshotUserId === session.user.id
      ) {
        console.log(
          "[AuthProvider] loadSession: skipping fetchUserData — SSR-seeded data already matches",
          { userId: session.user.id, source },
        );
        return;
      }

      let fetched = false;
      for (let attempt = 1; attempt <= MAX_PERMISSION_RETRIES; attempt++) {
        // ⚠️ Owned by the CALLER so it survives the timeout that throws away the
        // promise. A per-call breakdown of a failed attempt is the only thing
        // that can say where a 2,500ms budget went, and the aggregate message
        // cannot.
        const timings: Record<string, number> = {};
        /**
         * ⛔ Counted BEFORE, read after. The question the timings alone cannot
         * answer is whether the three requests were ever DISPATCHED — a call that
         * never reaches the network is a client-side stall, one that reaches it
         * and is never handled is a response-handling bug, and they need
         * different fixes. Resource Timing only records requests the browser
         * actually issued, so the delta across a failed attempt separates them.
         */
        const restBefore = typeof performance !== "undefined"
          ? performance.getEntriesByType("resource").filter((e) => e.name.includes("/rest/v1/")).length
          : -1;
        try {
          await withTimeout(
            (signal) => fetchUserData(session.user.id, signal, timings),
            AUTH_FETCH_TIMEOUT_MS,
            "fetchUserData",
          );
          fetched = true;
          break;
        } catch (err) {
          consecutivePermissionFailuresRef.current += 1;
          const isLastAttempt = attempt === MAX_PERMISSION_RETRIES;
          const delay = RETRY_BASE_MS * 2 ** (attempt - 1);
          const errorDetails = describeError(err);
          const errorText =
            Object.keys(errorDetails).length > 0
              ? null
              : err instanceof Error
                ? err.message
                : String(err ?? "unknown error");

          const restAfter = typeof performance !== "undefined"
            ? performance.getEntriesByType("resource").filter((e) => e.name.includes("/rest/v1/")).length
            : -1;
          /**
           * ⚠️ Locks read AT THE FAILURE, not afterwards. supabase-js serialises
           * token refresh through navigator.locks; a query that needs a token
           * queues behind whoever holds it. Sampling once the page is idle shows
           * an empty list and proves nothing — the contention, if any, exists
           * only while the call is stuck.
           */
          let locks = "unread";
          try {
            const q = await navigator.locks.query();
            locks = [
              ...(q.held ?? []).map((l) => `HELD:${l.name}`),
              ...(q.pending ?? []).map((l) => `WAIT:${l.name}`),
            ].join(",") || "none";
          } catch { /* not supported; leave as unread */ }

          console.warn("[AuthProvider] fetchUserData attempt failed:", {
            attempt,
            isLastAttempt,
            // dispatched > 0 = the requests went out and were never handled.
            // dispatched === 0 = they never left the client.
            dispatched: restAfter - restBefore,
            locks,
            // Which call was slow, and whether any finished at all. A call that
            // never appears here did not settle before the deadline.
            timings,
            err: errorDetails,
            errorText,
          });

          if (!isLastAttempt) {
            await sleep(delay + Math.floor(Math.random() * 150));
          }
        }
      }

      if (!fetched) {
        // Keep last known good permissions if we have them. Do not downgrade on transient data errors.
        if (lastKnownGoodRef.current?.userId === session.user.id) {
          console.warn(
            "[AuthProvider] retaining last-known-good permissions after repeated fetch failures",
            { failures: consecutivePermissionFailuresRef.current },
          );
          setProfile(lastKnownGoodRef.current.profile);
          setGlobalRole(lastKnownGoodRef.current.globalRole);
          setPermissionState(lastKnownGoodRef.current.permissionState);
          setOrganizations(lastKnownGoodRef.current.organizations);
          setIsSurveyParticipant(lastKnownGoodRef.current.isSurveyParticipant);
          setIsBenchmarkingReviewer(
            lastKnownGoodRef.current.isBenchmarkingReviewer,
          );
          setIsBenchmarkingContentReviewer(
            lastKnownGoodRef.current.isBenchmarkingContentReviewer,
          );
          setIsCancollMember(lastKnownGoodRef.current.isCancollMember);
        } else if (
          consecutivePermissionFailuresRef.current >= MAX_PERMISSION_RETRIES
        ) {
          // No valid permission snapshot to trust yet. Keep the session alive and
          // avoid forced sign-out loops; server guards enforce authorization.
          console.error(
            "[AuthProvider] no trusted permission snapshot available; deferring reauth while session remains valid",
          );
        }
      }

      if (mounted) finishBootstrap();
    };

    const recoverSessionFromUser = async (source: string): Promise<boolean> => {
      const {
        data: { user: fallbackUser },
        error: fallbackUserError,
      } = await withTimeout(
        // ⚠️ Timed because this is the suspected culprit: an auth call that hangs
        // while holding GoTrue's internal lock would block every later query
        // before it reaches the network, which matches all three observations —
        // calls start, never dispatch, and the abort does nothing because there
        // is no in-flight fetch to cancel.
        // ⚠️ supabase-js auth methods accept no abort signal, so this one still
        // only races. Called once on a recovery path rather than retried three
        // times, so it cannot pile up the way fetchUserData did.
        async () => {
          const t0 = performance.now();
          try {
            return await supabase.auth.getUser();
          } finally {
            const ms = Math.round(performance.now() - t0);
            // Only worth a line when it is the problem. A fast getUser is noise;
            // a slow one is the whole theory.
            if (ms > 500) console.warn(`[AuthProvider] getUser took ${ms}ms`);
          }
        },
        AUTH_FETCH_TIMEOUT_MS,
        "getUser",
      );

      if (fallbackUserError) {
        if (isExpectedMissingSessionError(fallbackUserError)) {
          return false;
        }
        throw fallbackUserError;
      }

      if (!fallbackUser) {
        return false;
      }

      await loadSession({ user: fallbackUser }, source);
      return true;
    };

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (!mounted) return;
      console.log("[AuthProvider] onAuthStateChange:", event);
      if (event === "SIGNED_OUT" || (event as string) === "USER_DELETED") {
        await loadSession(null, event);
        return;
      }
      await loadSession(session, event);
    });

    // Bootstrap from current session — but SKIP if the server already provided
    // initialAuth. The server used getClaims() (instant JWT check) so we trust it.
    // Running getSession() redundantly causes 8s hangs and AbortErrors.
    if (!hasInitialAuthUser) {
      (async () => {
        try {
          const {
            data: { session },
            error,
          } = await withTimeout(
            // Same caveat as getUser: races only, and runs once at bootstrap.
            () => supabase.auth.getSession(),
            AUTH_BOOTSTRAP_TIMEOUT_MS,
            "getSession",
          );

          if (error) {
            console.error(
              "[AuthProvider] getSession failed during bootstrap:",
              error,
            );
            const recovered = await recoverSessionFromUser(
              "BOOTSTRAP_RECOVERY_AFTER_SESSION_ERROR",
            ).catch((recoverErr) => {
              if (!isExpectedMissingSessionError(recoverErr)) {
                console.error(
                  "[AuthProvider] getUser recovery failed:",
                  recoverErr,
                );
              }
              return false;
            });

            if (!recovered && mounted) {
              void emitAuthTelemetry("auth_bootstrap_recovery_failed", {
                source: "BOOTSTRAP_RECOVERY_AFTER_SESSION_ERROR",
                hadSessionError: true,
              });
              clearAuthState();
              finishBootstrap();
            }
            return;
          }

          if (!session?.user) {
            const recovered = await recoverSessionFromUser(
              "BOOTSTRAP_RECOVERY_AFTER_EMPTY_SESSION",
            );
            if (!recovered) {
              await loadSession(null, "BOOTSTRAP_EMPTY_SESSION");
            }
            return;
          }

          await loadSession(session as { user: User }, "BOOTSTRAP");
        } catch (err) {
          console.error("[AuthProvider] bootstrap error:", err);
          const recovered = await recoverSessionFromUser(
            "BOOTSTRAP_RECOVERY_AFTER_THROW",
          ).catch((recoverErr) => {
            if (!isExpectedMissingSessionError(recoverErr)) {
              console.error(
                "[AuthProvider] getUser recovery after throw failed:",
                recoverErr,
              );
            }
            return false;
          });

          if (!recovered && mounted) {
            void emitAuthTelemetry("auth_bootstrap_recovery_failed", {
              source: "BOOTSTRAP_RECOVERY_AFTER_THROW",
              hadBootstrapThrow: true,
            });
            clearAuthState();
            finishBootstrap();
          }
        }
      })();
    } else {
      console.log(
        "[AuthProvider] skipping bootstrap — server provided initialAuth",
      );
    }

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, [
    supabase,
    fetchUserData,
    clearAuthState,
    finishBootstrap,
    ensureCircleSession,
    finalizePendingConferenceAssignments,
    hasInitialAuthUser,
  ]);

  useEffect(() => {
    if (!requiresReauth) return;

    const deadline = Date.now() + REAUTH_REDIRECT_DELAY_MS;
    const tick = setInterval(() => {
      const remainingMs = Math.max(0, deadline - Date.now());
      setReauthCountdownSeconds(Math.ceil(remainingMs / 1000));
    }, 250);

    const timer = setTimeout(() => {
      // Back to the page the expired session was on. ⛔ Computed here, not
      // from usePathname in this provider: it wraps the whole app, so a
      // pathname hook here would re-render every consumer on each navigation.
      const path = window.location.pathname;
      window.location.assign(
        path.startsWith("/login") ? "/login" : loginWithNext(path),
      );
    }, REAUTH_REDIRECT_DELAY_MS);

    return () => {
      clearInterval(tick);
      clearTimeout(timer);
    };
  }, [requiresReauth]);

  const signOut = useCallback(async () => {
    // Clear local state immediately - don't wait for network
    clearAuthState();
    setRequiresReauth(false);
    setReauthMessage(null);
    setReauthCountdownSeconds(0);
    // Fire and forget the actual signout - if Supabase is slow, we don't care
    supabase.auth.signOut().catch(() => {});
  }, [supabase, clearAuthState]);

  useEffect(() => {
    if (!user?.id) {
      return;
    }

    if (globalRole === "super_admin") {
      return;
    }

    const timeoutMs =
      globalRole === "admin" ? ADMIN_IDLE_TIMEOUT_MS : STANDARD_IDLE_TIMEOUT_MS;
    const warningMs = globalRole === "admin" ? 0 : STANDARD_IDLE_WARNING_MS;

    idleTimeoutTriggeredRef.current = false;
    idleActivity.touch(Date.now());

    const onActivity = () => {
      keepSessionAlive();
    };

    const events: (keyof WindowEventMap)[] = [
      "mousemove",
      "mousedown",
      "keydown",
      "scroll",
      "touchstart",
      "focus",
    ];

    events.forEach((eventName) =>
      window.addEventListener(eventName, onActivity, { passive: true }),
    );

    const onVisibilityChange = () => {
      if (!document.hidden) {
        onActivity();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    const intervalId = window.setInterval(() => {
      if (idleTimeoutTriggeredRef.current) return;

      const now = Date.now();
      const remainingMs = timeoutMs - (now - idleActivity.lastActiveAt(now));
      if (remainingMs <= 0) {
        idleTimeoutTriggeredRef.current = true;
        setIdleWarningVisible(false);
        setIdleSecondsRemaining(0);
        signOut().finally(() => {
          void emitAuthTelemetry("auth_idle_timeout", {
            role: globalRole,
            timeoutMs,
            warningMs,
            path:
              typeof window !== "undefined" ? window.location.pathname : null,
          });
          /*
            Come back to the page they were timed out of. ⛔ Without the
            destination an idle timeout mid-task dumps them on the homepage
            after they re-authenticate, which reads as "it lost my work".
            Not from a hook — this runs in a timer callback.
          */
          const timedOutPath = window.location.pathname;
          const returnTo = timedOutPath.startsWith("/login")
            ? "/login"
            : loginWithNext(timedOutPath);
          window.location.assign(`${returnTo}${returnTo.includes("?") ? "&" : "?"}reason=idle_timeout`);
        });
        return;
      }

      if (warningMs > 0 && remainingMs <= warningMs) {
        setIdleWarningVisible(true);
        setIdleSecondsRemaining(Math.ceil(remainingMs / 1000));
      } else {
        setIdleWarningVisible(false);
        setIdleSecondsRemaining(0);
      }
    }, 1000);

    return () => {
      window.clearInterval(intervalId);
      events.forEach((eventName) =>
        window.removeEventListener(eventName, onActivity),
      );
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [user?.id, globalRole, signOut, keepSessionAlive, idleActivity]);

  const refreshPermissions = useCallback(async () => {
    if (!user) return;

    for (let attempt = 1; attempt <= MAX_PERMISSION_RETRIES; attempt++) {
      try {
        await fetchUserData(user.id);
        return;
      } catch (err) {
        const isLastAttempt = attempt === MAX_PERMISSION_RETRIES;
        const errorDetails = describeError(err);
        const errorText =
          Object.keys(errorDetails).length > 0
            ? null
            : err instanceof Error
              ? err.message
              : String(err ?? "unknown error");
        console.warn("[AuthProvider] refreshPermissions attempt failed:", {
          attempt,
          isLastAttempt,
          err: errorDetails,
          errorText,
        });

        if (!isLastAttempt) {
          const delay = RETRY_BASE_MS * 2 ** (attempt - 1);
          await sleep(delay + Math.floor(Math.random() * 150));
        }
      }
    }
  }, [user, fetchUserData]);

  const effectivePermission = devOverride ?? permissionState;
  const effectiveSurveyParticipant =
    devSurveyParticipantOverride ?? isSurveyParticipant;

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      profile,
      globalRole,
      permissionState: effectivePermission,
      organizations,
      programs: programsRef.current,
      isLoading,
      decryptionKey,
      isSurveyParticipant: effectiveSurveyParticipant,
      isBenchmarkingReviewer,
      isBenchmarkingContentReviewer,
      isCancollMember,
      presentationMode,
      signOut,
      refreshPermissions,
      devOverride,
      setDevOverride,
      devSurveyParticipantOverride,
      setDevSurveyParticipantOverride,
      requiresReauth,
      reauthMessage,
      reauthCountdownSeconds,
      idleWarningVisible,
      idleSecondsRemaining,
      keepSessionAlive,
    }),
    [
      user,
      profile,
      globalRole,
      effectivePermission,
      organizations,
      isLoading,
      decryptionKey,
      effectiveSurveyParticipant,
      isBenchmarkingReviewer,
      isBenchmarkingContentReviewer,
      isCancollMember,
      presentationMode,
      signOut,
      refreshPermissions,
      devOverride,
      devSurveyParticipantOverride,
      requiresReauth,
      reauthMessage,
      reauthCountdownSeconds,
      idleWarningVisible,
      idleSecondsRemaining,
      keepSessionAlive,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
