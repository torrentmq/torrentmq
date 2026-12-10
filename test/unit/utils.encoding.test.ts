import { describe, it, expect, afterEach } from "vitest";
import { TorrentUtils } from "../../src/torrent-utils";

describe("TorrentUtils.random_string", () => {
  const CHARSET =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*()_-+=<>?";

  it("defaults to 8-16 characters from the documented charset", () => {
    for (let i = 0; i < 200; i++) {
      const s = TorrentUtils.random_string();
      expect(s.length).toBeGreaterThanOrEqual(8);
      expect(s.length).toBeLessThanOrEqual(16);
      expect([...s].every((c) => CHARSET.includes(c))).toBe(true);
    }
  });

  it("honours min/max length (exact when equal)", () => {
    expect(TorrentUtils.random_string({ min_length: 5, max_length: 5 })).toHaveLength(5);
    for (let i = 0; i < 50; i++) {
      const n = TorrentUtils.random_string({ max_length: 32 }).length;
      expect(n).toBeGreaterThanOrEqual(8);
      expect(n).toBeLessThanOrEqual(32);
    }
  });

  it("does not collide in practice", () => {
    const seen = new Set(Array.from({ length: 2000 }, () => TorrentUtils.random_string({ min_length: 16 })));
    expect(seen.size).toBe(2000);
  });
});

describe("base64url helpers", () => {
  it("uses the URL-safe alphabet without padding", () => {
    // 0xFB 0xFF 0xBF is "+/+/" in standard base64
    expect(TorrentUtils.buffer_to_base64(new Uint8Array([0xfb, 0xff, 0xbf]).buffer)).toBe("-_-_");
    expect(TorrentUtils.buffer_to_base64(new Uint8Array([1]).buffer)).toBe("AQ");
  });

  it.each(Array.from({ length: 33 }, (_, i) => i))("round-trips %i random bytes", (n) => {
    const src = crypto.getRandomValues(new Uint8Array(n));
    const out = new Uint8Array(TorrentUtils.base64_to_buffer(TorrentUtils.buffer_to_base64(src.buffer)));
    expect([...out]).toEqual([...src]);
  });

  it("handles the empty buffer", () => {
    expect(TorrentUtils.buffer_to_base64(new ArrayBuffer(0))).toBe("");
    expect(TorrentUtils.base64_to_buffer("").byteLength).toBe(0);
  });
});

describe("is_message_params", () => {
  it("recognises objects carrying routing_key or on_ack", () => {
    expect(TorrentUtils.is_message_params({ routing_key: "a" })).toBe(true);
    expect(TorrentUtils.is_message_params({ on_ack: () => {} })).toBe(true);
  });
  it.each([null, undefined, "str", 5, true, {}, { foo: 1 }, new Uint8Array(2)])(
    "treats %j as a message body, not params",
    (v) => expect(TorrentUtils.is_message_params(v)).toBe(false),
  );
});

describe("is_control_message", () => {
  it("requires string control_id, from and type", () => {
    expect(TorrentUtils.is_control_message({ control_id: "a", from: "b", type: "ACK" })).toBe(true);
    expect(TorrentUtils.is_control_message({ from: "b", type: "ACK" })).toBeFalsy();
    expect(TorrentUtils.is_control_message({ control_id: 1, from: "b", type: "ACK" })).toBeFalsy();
    expect(TorrentUtils.is_control_message(null)).toBeFalsy();
    expect(TorrentUtils.is_control_message(undefined)).toBeFalsy();
  });
});

describe("compute_body_size", () => {
  it.each([
    [null, 0],
    ["", 0],
    ["abc", 3],
    ["héllo", 6], // UTF-8 bytes, not code units
    [new Uint8Array(5), 5],
    [123, 3],
    [true, 4],
    [{ a: 1 }, 7],
    [undefined as any, 0],
  ])("size of %j is %i", (body, size) => {
    expect(TorrentUtils.compute_body_size(body as any)).toBe(size);
  });
});

describe("security_and_host", () => {
  const original = (globalThis as any).location;
  afterEach(() => ((globalThis as any).location = original));

  it("reads hostname and protocol from window.location", () => {
    (globalThis as any).location = { hostname: "example.org", protocol: "https:" };
    expect(TorrentUtils.security_and_host()).toEqual({ host: "example.org", secure: true });
    (globalThis as any).location = { hostname: "localhost", protocol: "http:" };
    expect(TorrentUtils.security_and_host()).toEqual({ host: "localhost", secure: false });
  });
});
