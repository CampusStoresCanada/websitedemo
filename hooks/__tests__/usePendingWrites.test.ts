import { describe, it, expect, vi } from "vitest";
import { createPendingWrites, type SendResult } from "../usePendingWrites";

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => void values.set(k, v),
    removeItem: (k: string) => void values.delete(k),
    values,
  };
}

/** A server that can be signed out of, and remembers what it was given. */
function server() {
  const saved: Record<string, unknown> = {};
  const calls: string[] = [];
  return {
    saved,
    calls,
    signedIn: true,
    refuse: new Set<string>(),
    async send(id: string, value: unknown): Promise<SendResult> {
      calls.push(id);
      if (!this.signedIn) return "retry";
      if (this.refuse.has(id)) return { refused: `${id} is not allowed` };
      saved[id] = value;
      return "saved";
    },
  };
}

function setup(store = storage()) {
  const api = server();
  const queue = createPendingWrites<unknown>({
    key: "k",
    getStorage: () => store,
    send: (id, value) => api.send(id, value),
  });
  return { api, queue, store };
}

describe("pending writes", () => {
  it("⛔ an answer that failed while signed out is saved after signing back in", async () => {
    const { api, queue } = setup();
    api.signedIn = false;
    queue.put("sales", 43330);
    await queue.send("sales");
    expect(api.saved).toEqual({});
    expect(queue.entries()).toEqual([{ id: "sales", value: 43330, failed: true }]);

    api.signedIn = true;
    await queue.flush();
    expect(api.saved).toEqual({ sales: 43330 });
    expect(queue.entries()).toEqual([]);
  });

  it("⛔ survives a reload", async () => {
    const store = storage();
    const first = setup(store);
    first.api.signedIn = false;
    first.queue.put("sales", 43330);
    await first.queue.send("sales");

    const second = setup(store);
    expect(second.queue.load()).toEqual([{ id: "sales", value: 43330, failed: true }]);
    await second.queue.flush();
    expect(second.api.saved).toEqual({ sales: 43330 });
    expect(store.values.size).toBe(0);
  });

  it("keeps an answer that has not been sent at all yet", () => {
    const store = storage();
    setup(store).queue.put("sales", 43330);
    expect(setup(store).queue.load()).toHaveLength(1);
  });

  it("another save getting through sends the ones that did not", async () => {
    const { api, queue } = setup();
    api.signedIn = false;
    queue.put("sales", 1);
    await queue.send("sales");

    api.signedIn = true;
    queue.put("rent", 2);
    await queue.send("rent");
    await vi.waitFor(() => expect(api.saved).toEqual({ sales: 1, rent: 2 }));
  });

  it("a newer value replaces the one that failed", async () => {
    const { api, queue } = setup();
    api.signedIn = false;
    queue.put("sales", 1);
    await queue.send("sales");
    queue.put("sales", 2);
    api.signedIn = true;
    await queue.flush();
    expect(api.saved).toEqual({ sales: 2 });
    expect(api.calls).toHaveLength(2);
  });

  it("⛔ a value typed over while the old one was on its way is sent after it", async () => {
    const landed: unknown[] = [];
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const queue = createPendingWrites<unknown>({
      key: "k",
      getStorage: storage,
      send: async (_id, value) => {
        if (landed.length === 0) await held;
        landed.push(value);
        return "saved";
      },
    });
    queue.put("sales", "old");
    const first = queue.send("sales");
    queue.put("sales", "new");
    const second = queue.send("sales");
    release();
    await Promise.all([first, second]);
    expect(landed).toEqual(["old", "new"]);
    expect(queue.entries()).toEqual([]);
  });

  it("⛔ something added during a resend is not lost", async () => {
    const { api, queue } = setup();
    api.signedIn = false;
    queue.put("a", 1);
    await queue.send("a");
    api.signedIn = true;
    const resend = queue.flush();
    queue.put("b", 2);
    await resend;
    expect(queue.entries().map((e) => e.id)).toEqual(["b"]);
  });

  it("one resend tries each thing once, however long it keeps failing", async () => {
    const { api, queue } = setup();
    api.signedIn = false;
    queue.put("a", 1);
    queue.put("b", 2);
    await queue.flush();
    expect(api.calls).toEqual(["a", "b"]);
  });

  it("⛔ keeps what the server refuses, with its reason, and does not let it block the rest", async () => {
    const { api, queue } = setup();
    api.refuse.add("bad");
    queue.put("bad", "x");
    queue.put("good", 1);
    await queue.flush();
    expect(api.saved).toEqual({ good: 1 });
    expect(queue.entries()).toEqual([
      { id: "bad", value: "x", failed: false, refused: "bad is not allowed" },
    ]);
  });

  it("does not send a refused value again, however often it resends", async () => {
    const { api, queue } = setup();
    api.refuse.add("bad");
    queue.put("bad", "x");
    await queue.flush();
    await queue.flush();
    expect(api.calls).toEqual(["bad"]);
  });

  it("keeps the refusal showing while a new value is typed, until that one saves", async () => {
    const { api, queue } = setup();
    api.refuse.add("bad");
    queue.put("bad", "x");
    await queue.send("bad");

    queue.put("bad", "y");
    expect(queue.entries()[0].refused).toBe("bad is not allowed");

    api.refuse.delete("bad");
    await queue.flush();
    expect(api.saved).toEqual({ bad: "y" });
    expect(queue.entries()).toEqual([]);
  });

  it("a new value that does not get through is waiting to resend, not refused", async () => {
    const { api, queue } = setup();
    api.refuse.add("bad");
    queue.put("bad", "x");
    await queue.send("bad");

    api.signedIn = false;
    queue.put("bad", "y");
    await queue.send("bad");
    expect(queue.entries()).toEqual([{ id: "bad", value: "y", failed: true }]);
  });

  it("treats a thrown error as not getting through", async () => {
    const queue = createPendingWrites<unknown>({
      key: "k",
      getStorage: storage,
      send: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    queue.put("a", 1);
    await queue.send("a");
    expect(queue.entries()).toEqual([{ id: "a", value: 1, failed: true }]);
  });

  it("works with storage blocked, and ignores storage it cannot read", async () => {
    const blocked = createPendingWrites<unknown>({
      key: "k",
      getStorage: () => {
        throw new Error("SecurityError");
      },
      send: async () => "saved",
    });
    blocked.put("a", 1);
    expect(blocked.load()).toEqual([]);
    await blocked.flush();
    expect(blocked.entries()).toEqual([]);

    const junk = storage();
    junk.setItem("k", '[{"qr_token":"old shape"},null,"x"]');
    expect(setup(junk).queue.load()).toEqual([]);
    junk.setItem("k", "not json");
    expect(setup(junk).queue.load()).toEqual([]);
  });
});
