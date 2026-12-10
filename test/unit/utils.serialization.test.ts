import { describe, it, expect } from "vitest";
import { TorrentUtils } from "../../src/torrent-utils";
import { TorrentError } from "../../src/torrent-error";

const round = <T>(v: T) => TorrentUtils.from_array_buffer<T>(TorrentUtils.to_array_buffer(v));
const same_bytes = (a: unknown, b: unknown) =>
  Buffer.compare(
    Buffer.from(TorrentUtils.to_array_buffer(a)),
    Buffer.from(TorrentUtils.to_array_buffer(b)),
  ) === 0;

describe("to_array_buffer / from_array_buffer round trip", () => {
  const cases: [string, unknown][] = [
    ["null", null],
    ["undefined", undefined],
    ["number", 42],
    ["negative float", -3.5],
    ["string", "héllo ✓"],
    ["boolean", false],
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["-Infinity", -Infinity],
    ["bigint", 10n ** 30n],
    ["nested array", [1, [2, [3, [4]]]]],
    ["nested object", { a: { b: { c: [1, 2, { d: "e" }] } } }],
    ["array with undefined", [1, undefined, 3]],
    ["Date", new Date("2026-01-02T03:04:05.000Z")],
    ["RegExp", /ab+c/gi],
    ["Map", new Map<any, any>([["a", 1], ["b", { x: [1, 2] }]])],
    ["Set", new Set([1, 2, 3])],
    ["Uint8Array", new Uint8Array([1, 2, 3])],
    ["Float32Array", new Float32Array([1.5, 2.5])],
    ["ArrayBuffer", new Uint8Array([9, 8, 7]).buffer],
  ];

  it.each(cases)("%s", (_name, value) => {
    expect(round(value)).toEqual(value);
  });

  it("preserves typed-array class", () => {
    expect(round(new Int16Array([1, -2]))).toBeInstanceOf(Int16Array);
  });

  it("preserves cycles", () => {
    const o: any = { name: "x" };
    o.self = o;
    const out = round(o);
    expect(out.name).toBe("x");
    expect(out.self).toBe(out);
  });

  it("preserves shared (non-cyclic) references", () => {
    const shared = { n: 1 };
    const out = round({ a: shared, b: shared });
    expect(out.a).toBe(out.b);
  });

  it("returns an exactly-sized buffer (no pooled backing store)", () => {
    const buf = TorrentUtils.to_array_buffer({ a: 1 });
    expect(buf.byteLength).toBe(JSON.stringify({ t: "obj", v: { a: { t: "num", v: 1 } }, id: 0 }).length);
  });
});

describe("canonical (deterministic) encoding — signatures depend on this", () => {
  it("is independent of object key order", () => {
    expect(same_bytes({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
  });
  it("is independent of Map insertion order", () => {
    expect(
      same_bytes(new Map([["a", 1], ["b", 2]]), new Map([["b", 2], ["a", 1]])),
    ).toBe(true);
  });
  it("is independent of Set insertion order", () => {
    expect(same_bytes(new Set(["x", "y", "z"]), new Set(["z", "x", "y"]))).toBe(true);
  });
  it("differs when any value differs", () => {
    expect(same_bytes({ a: 1 }, { a: 2 })).toBe(false);
    expect(same_bytes([1, 2], [2, 1])).toBe(false);
    expect(same_bytes("1", 1)).toBe(false);
  });
  it("is stable across repeated calls", () => {
    const v = { z: [1, 2, { y: new Set([3, 1, 2]) }], a: "s" };
    expect(same_bytes(v, v)).toBe(true);
  });
});

describe("unsupported values", () => {
  it.each([
    ["function", () => 1],
    ["symbol", Symbol("s")],
  ])("%s throws TorrentError", (_n, v) => {
    expect(() => TorrentUtils.to_array_buffer(v)).toThrow(TorrentError);
    expect(() => TorrentUtils.to_array_buffer(v)).toThrow(/Unsupported type/);
  });
});

describe("from_array_buffer error handling", () => {
  it("throws on garbage input", () => {
    expect(() => TorrentUtils.from_array_buffer(new TextEncoder().encode("not json").buffer)).toThrow();
  });
});
