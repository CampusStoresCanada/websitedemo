import { withTimeout } from "@/lib/auth/with-timeout";

/**
 * Reading something a page cannot do without.
 *
 * supabase-js answers a failed query with `{ data: null, error }` and a query
 * that found nothing with `{ data: null, error: null }`. Read only `data` and
 * the two look the same, so a slow database becomes "404: This page could not
 * be found" or an empty list, both of which state something untrue. On
 * 2026-11-30 partner pages did exactly that, and the 404 was then cached.
 *
 *   readOne   the row, or null when the database says there is none
 *   readList  the rows
 *
 * Both try twice, then throw ReadFailedError. Thrown during render it reaches
 * app/error.tsx, which says to try again. It also keeps the failure out of
 * unstable_cache, which stores what a function returns and never what it throws.
 *
 * A page that can do without one asks for it with ifReadable.
 */
export class ReadFailedError extends Error {
  constructor(what: string, options?: { cause?: unknown }) {
    super(`Could not read ${what}`, options);
    this.name = "ReadFailedError";
  }
}

type ReadError = { code?: string | null; message?: string | null };
type ReadResult = { data: unknown; error: ReadError | null };
/** `data` as it is when the query succeeded. */
type DataOf<R extends ReadResult> = Extract<R, { error: null }>["data"];

interface ReadOptions {
  /** Deadline for each of the two attempts. Omit for none. */
  timeoutMs?: number;
}

const ATTEMPTS = 2;

/**
 * Takes a factory, not a query: a second attempt needs a second query, because
 * a supabase-js builder sends its request once.
 *
 * ⛔ The second attempt carries an abort signal even with no deadline. React
 * answers a repeated GET in the same render from its first response, failures
 * included, and a signal is what opts a request out: without one the retry is
 * handed the failure it is retrying and never reaches the database.
 */
async function attempt<R extends ReadResult>(
  what: string,
  run: () => PromiseLike<R>,
  { timeoutMs }: ReadOptions,
): Promise<{ error: null; data: DataOf<R> } | { error: ReadError }> {
  const send = async (signal?: AbortSignal): Promise<R> => {
    const query = run();
    const cancellable = query as { abortSignal?: (signal: AbortSignal) => unknown };
    if (signal && typeof cancellable.abortSignal === "function") cancellable.abortSignal(signal);
    return query;
  };

  let failure: ReadError = {};
  for (let n = 1; n <= ATTEMPTS; n++) {
    try {
      const result = timeoutMs
        ? await withTimeout(send, timeoutMs, `Reading ${what}`)
        : await send(n > 1 ? new AbortController().signal : undefined);
      if (!result.error) return { error: null, data: result.data as DataOf<R> };
      failure = result.error;
    } catch (thrown) {
      failure = { message: thrown instanceof Error ? thrown.message : String(thrown) };
    }
    if (isAnswer(failure)) return { error: failure };
    console.error(`Reading ${what} failed (attempt ${n} of ${ATTEMPTS}):`, failure);
  }
  return { error: failure };
}

/**
 * Errors that ARE the answer "no such thing", so a retry cannot change them:
 *
 *   PGRST116  .single() matched no row, or more than one
 *   22xxx     the value cannot name a row at all: a malformed uuid or a year
 *             that is not a number, from a mistyped address
 */
function isAnswer(error: ReadError): boolean {
  return error.code === "PGRST116" || /^22[0-9A-Z]{3}$/.test(error.code ?? "");
}

/** One row, or null when there is none. Throws when the database could not say. */
export async function readOne<R extends ReadResult>(
  what: string,
  run: () => PromiseLike<R>,
  options: ReadOptions = {},
): Promise<DataOf<R> | null> {
  const result = await attempt(what, run, options);
  if (result.error === null) return result.data;
  if (isAnswer(result.error)) return null;
  throw new ReadFailedError(what, { cause: result.error });
}

/** The rows. Throws when the database could not say. */
export async function readList<R extends ReadResult>(
  what: string,
  run: () => PromiseLike<R>,
  options: ReadOptions = {},
): Promise<NonNullable<DataOf<R>>> {
  const result = await attempt(what, run, options);
  if (result.error === null) return (result.data ?? []) as NonNullable<DataOf<R>>;
  throw new ReadFailedError(what, { cause: result.error });
}

/** What was read, or `otherwise` when the database could not say. */
export async function ifReadable<T, O>(read: Promise<T>, otherwise: O): Promise<T | O> {
  try {
    return await read;
  } catch (error) {
    // Anything else is a bug or Next's own control flow, and not ours to hide.
    if (error instanceof ReadFailedError) return otherwise;
    throw error;
  }
}
