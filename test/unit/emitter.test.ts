import { describe, it, expect, vi } from "vitest";
import { TorrentEmitter } from "../../src/torrent-emitter";
import { TorrentError } from "../../src/torrent-error";

class E extends TorrentEmitter<"a" | "b"> {
  fire<T>(ev: "a" | "b", p?: T) {
    this.emit<T>(ev, p);
  }
}

describe("TorrentEmitter", () => {
  it("delivers payloads to every listener of an event only", () => {
    const e = new E();
    const a1 = vi.fn(), a2 = vi.fn(), b = vi.fn();
    e.on("a", a1);
    e.on("a", a2);
    e.on("b", b);
    e.fire("a", 42);
    expect(a1).toHaveBeenCalledWith(42);
    expect(a2).toHaveBeenCalledWith(42);
    expect(b).not.toHaveBeenCalled();
  });

  it("accepts the object form to register many events at once", () => {
    const e = new E();
    const a = vi.fn(), b = vi.fn();
    e.on({ a, b });
    e.fire("a", 1);
    e.fire("b", 2);
    expect(a).toHaveBeenCalledWith(1);
    expect(b).toHaveBeenCalledWith(2);
  });

  it("ignores non-function entries in the object form", () => {
    const e = new E();
    expect(() => e.on({ a: "nope" as any })).not.toThrow();
    expect(() => e.fire("a")).not.toThrow();
  });

  it("throws TorrentError when no handler is given", () => {
    expect(() => new E().on("a" as any)).toThrow(TorrentError);
  });

  it("emitting with no listeners is a no-op", () => {
    expect(() => new E().fire("a", 1)).not.toThrow();
  });

  it("registering the same function twice only fires it once", () => {
    const e = new E();
    const fn = vi.fn();
    e.on("a", fn);
    e.on("a", fn);
    e.fire("a");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("emits payload undefined when none is given", () => {
    const e = new E();
    const fn = vi.fn();
    e.on("a", fn);
    e.fire("a");
    expect(fn).toHaveBeenCalledWith(undefined);
  });
});
