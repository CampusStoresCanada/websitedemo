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
 * - `saved`    the server has it
 * - `refused`  the server said no, and asking again would get the same answer
 * - `retry`    it did not get through: no connection, signed out, server busy
 */
export type SendResult = "saved" | "refused" | "retry";

type SendWrite<T> = (id: string, value: T) => Promise<SendResult>;

export interface PendingWrite<T> {
  id: string;
  value: T;
  /** Sent at least once and did not get through. */
  failed: boolean;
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
  /** Send everything waiting, each once. */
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
          waiting.set(id, { ...current, failed: true });
          changed();
        }
        return;
      }
      if (replaced) continue;

      waiting.delete(id);
      changed();
      // It is getting through again, so send whatever did not.
      if (result === "saved" && entries().some((e) => e.failed)) void flush();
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
      for (const id of [...waiting.keys()]) await send(id);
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
      waiting.set(id, { id, value, failed: failed || (waiting.get(id)?.failed ?? false) });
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
