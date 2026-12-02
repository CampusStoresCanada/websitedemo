"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Writes that have not reached the server yet, kept in the browser and sent
 * again until they do.
 *
 * ⛔ The one place that does this. It began as the check-in desk's queue for
 * scans made with no connection; the benchmarking survey uses it for answers.
 */

/**
 * - `saved`      the server has it
 * - `retry`      it did not get through: no connection, signed out, server busy
 * - `{ refused }` the server said no, and why. Asking again would get the same
 *                answer, so it is not resent, but it is kept until a new value
 *                for it saves: it is still not saved, and the person has to see
 *                that rather than have it quietly dropped.
 */
export type SendResult = "saved" | "retry" | { refused: string };

type SendWrite<T> = (id: string, value: T) => Promise<SendResult>;

export interface PendingWrite<T> {
  id: string;
  value: T;
  /** The last attempt did not get through. */
  failed: boolean;
  /**
   * The last attempt was turned down, in the server's words. Stays while a
   * newer value is typed, so the person is not told it is fine before it is.
   */
  refused?: string;
}

type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const RETRY_EVERY_MS = 15_000;

export interface PendingWrites<T> {
  entries: () => PendingWrite<T>[];
  /** Keep a value until it is saved. A newer value for the same id replaces it. */
  put: (id: string, value: T, failed?: boolean) => void;
  send: (id: string) => Promise<void>;
  /** Send with this from now on. */
  sendWith: (send: SendWrite<T>) => void;
  /** Send everything waiting, each once, except a value already turned down. */
  flush: () => Promise<void>;
  /** Pick up what an earlier page load left behind. Returns what it found. */
  load: () => PendingWrite<T>[];
  clear: () => void;
}

export function createPendingWrites<T>(options: {
  key: string;
  getStorage: () => PendingStorage | null;
  send: SendWrite<T>;
  onChange?: (entries: PendingWrite<T>[]) => void;
}): PendingWrites<T> {
  const { key, getStorage, onChange } = options;
  let sendToServer = options.send;
  const waiting = new Map<string, PendingWrite<T>>();
  /** Ids whose current value the server refused. A new value takes it off. */
  const turnedDown = new Set<string>();
  const inFlight = new Map<string, Promise<void>>();
  let flushing: Promise<void> | null = null;

  const entries = () => [...waiting.values()];

  const changed = () => {
    try {
      if (waiting.size === 0) getStorage()?.removeItem(key);
      else
        getStorage()?.setItem(
          key,
          JSON.stringify(entries().map(({ id, value }) => ({ id, value }))),
        );
    } catch {
      // Storage blocked or full: still kept for as long as the page is open.
    }
    onChange?.(entries());
  };

  const sendNow = async (id: string) => {
    for (;;) {
      const sent = waiting.get(id);
      if (!sent) return;

      let result: SendResult;
      try {
        result = await sendToServer(id, sent.value);
      } catch {
        result = "retry";
      }

      // Typed over while it was on its way: the newer value still has to go.
      const replaced = waiting.get(id) !== sent;
      if (result === "retry") {
        const current = waiting.get(id);
        if (current) {
          // Not through, which says nothing about whether it would be refused.
          waiting.set(id, { id, value: current.value, failed: true });
          turnedDown.delete(id);
          changed();
        }
        return;
      }
      if (replaced) continue;

      if (result !== "saved") {
        waiting.set(id, { id, value: sent.value, failed: false, refused: result.refused });
        turnedDown.add(id);
        changed();
        return;
      }

      waiting.delete(id);
      turnedDown.delete(id);
      changed();
      // It is getting through again, so send whatever did not.
      if (entries().some((e) => e.failed)) void flush();
      return;
    }
  };

  // One at a time per id, so an older value cannot land after a newer one.
  const send = (id: string): Promise<void> => {
    const running = inFlight.get(id);
    if (running) return running;
    const started = sendNow(id).finally(() => inFlight.delete(id));
    inFlight.set(id, started);
    return started;
  };

  const flush = (): Promise<void> => {
    if (flushing) return flushing;
    flushing = (async () => {
      for (const id of [...waiting.keys()]) if (!turnedDown.has(id)) await send(id);
    })().finally(() => {
      flushing = null;
    });
    return flushing;
  };

  return {
    entries,
    send,
    flush,
    sendWith(next) {
      sendToServer = next;
    },
    put(id, value, failed = false) {
      const before = waiting.get(id);
      waiting.set(id, {
        id,
        value,
        failed: failed || (before?.failed ?? false),
        ...(before?.refused !== undefined ? { refused: before.refused } : {}),
      });
      turnedDown.delete(id);
      changed();
    },
    load() {
      let found: PendingWrite<T>[] = [];
      try {
        const parsed: unknown = JSON.parse(getStorage()?.getItem(key) ?? "[]");
        if (Array.isArray(parsed)) {
          found = parsed
            .filter((e): e is { id: string; value: T } => typeof e?.id === "string" && "value" in e)
            .map(({ id, value }) => ({ id, value, failed: true }));
        }
      } catch {
        // Not ours to read; start empty.
      }
      const added = found.filter((e) => !waiting.has(e.id));
      for (const entry of added) waiting.set(entry.id, entry);
      if (added.length > 0) onChange?.(entries());
      return added;
    },
    clear() {
      waiting.clear();
      turnedDown.clear();
      changed();
    },
  };
}

/**
 * Retries when the browser comes back online, when the person comes back to
 * the tab, when anything else saves, and every 15 seconds while something is
 * still waiting. `paused` holds all of those, and lifting it sends at once.
 */
export function usePendingWrites<T>(options: {
  key: string;
  storage: "local" | "session";
  send: SendWrite<T>;
  /** Told what an earlier page load left behind, before it is sent again. */
  onRestore?: (entries: PendingWrite<T>[]) => void;
  paused?: boolean;
}): { waiting: PendingWrite<T>[]; queue: PendingWrites<T> } {
  const { key, storage, send, onRestore, paused = false } = options;
  const [waiting, setWaiting] = useState<PendingWrite<T>[]>([]);
  const [queue] = useState(() =>
    createPendingWrites<T>({
      key,
      getStorage: () =>
        typeof window === "undefined"
          ? null
          : storage === "local"
            ? window.localStorage
            : window.sessionStorage,
      send,
      onChange: setWaiting,
    }),
  );
  const onRestoreRef = useRef(onRestore);
  useEffect(() => {
    queue.sendWith(send);
    onRestoreRef.current = onRestore;
  });

  useEffect(() => {
    const found = queue.load();
    if (found.length > 0) onRestoreRef.current?.(found);
  }, [queue]);

  const hasFailed = waiting.some((e) => e.failed);
  useEffect(() => {
    if (paused || !hasFailed) return;
    const retry = () => void queue.flush();
    const retryWhenVisible = () => {
      if (!document.hidden) retry();
    };
    retry();
    const timer = window.setInterval(retry, RETRY_EVERY_MS);
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    document.addEventListener("visibilitychange", retryWhenVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("online", retry);
      window.removeEventListener("focus", retry);
      document.removeEventListener("visibilitychange", retryWhenVisible);
    };
  }, [queue, paused, hasFailed]);

  return { waiting, queue };
}
