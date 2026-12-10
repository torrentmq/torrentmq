import { describe, it, expect, vi } from "vitest";
import { TorrentLRUCache } from "../../src/torrent-lru";

describe("TorrentLRUCache", () => {
  it("stores and retrieves values; misses return undefined", () => {
    const c = new TorrentLRUCache<string, number>(3);
    c.set("a", 1);
    expect(c.get("a")).toBe(1);
    expect(c.get("zzz")).toBeUndefined();
    expect(c.has("a")).toBe(true);
    expect(c.has("zzz")).toBe(false);
  });

  it("defaults to a capacity of 512", () => {
    const c = new TorrentLRUCache<number, number>();
    for (let i = 0; i < 600; i++) c.set(i, i);
    expect(c.has(0)).toBe(false);
    expect(c.has(87)).toBe(false);
    expect(c.has(88)).toBe(true);
    expect(c.has(599)).toBe(true);
  });

  it("evicts the least-recently-used entry when over capacity", () => {
    const c = new TorrentLRUCache<string, number>(2);
    c.set("a", 1);
    c.set("b", 2);
    c.set("c", 3);
    expect(c.has("a")).toBe(false);
    expect(c.has("b")).toBe(true);
    expect(c.has("c")).toBe(true);
  });

  it("get() refreshes recency", () => {
    const c = new TorrentLRUCache<string, number>(2);
    c.set("a", 1);
    c.set("b", 2);
    c.get("a"); // a is now most recent
    c.set("c", 3); // evicts b
    expect(c.has("a")).toBe(true);
    expect(c.has("b")).toBe(false);
  });

  it("set() on an existing key updates the value and refreshes recency", () => {
    const c = new TorrentLRUCache<string, number>(2);
    c.set("a", 1);
    c.set("b", 2);
    c.set("a", 10);
    c.set("c", 3); // evicts b
    expect(c.get("a")).toBe(10);
    expect(c.has("b")).toBe(false);
  });

  it("has() does not refresh recency", () => {
    const c = new TorrentLRUCache<string, number>(2);
    c.set("a", 1);
    c.set("b", 2);
    c.has("a");
    c.set("c", 3); // a is still the LRU
    expect(c.has("a")).toBe(false);
  });

  it("capacity 1 keeps only the newest entry", () => {
    const c = new TorrentLRUCache<string, number>(1);
    c.set("a", 1);
    c.set("b", 2);
    expect(c.has("a")).toBe(false);
    expect(c.get("b")).toBe(2);
  });

  it("survives heavy churn without corrupting the list", () => {
    const c = new TorrentLRUCache<number, number>(50);
    for (let i = 0; i < 5000; i++) {
      c.set(i % 120, i);
      if (i % 3 === 0) c.get((i * 7) % 120);
    }
    let hits = 0;
    for (let k = 0; k < 120; k++) if (c.has(k)) hits++;
    expect(hits).toBe(50);
  });

  describe("'set' event", () => {
    it("emits the stored value (not the key) for inserts and updates", () => {
      const c = new TorrentLRUCache<string, string>(5);
      const spy = vi.fn();
      c.on("set", spy);
      c.set("k", "v1");
      c.set("k", "v2");
      expect(spy.mock.calls.map((x) => x[0])).toEqual(["v1", "v2"]);
    });

    it("does not emit on get()", () => {
      const c = new TorrentLRUCache<string, string>(5);
      c.set("k", "v");
      const spy = vi.fn();
      c.on("set", spy);
      c.get("k");
      expect(spy).not.toHaveBeenCalled();
    });
  });
});
