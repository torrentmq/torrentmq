import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TorrentSeeder } from "../../src/torrent-seeder";
import { TorrentUtils } from "../../src/torrent-utils";
import { FakeNetwork } from "../helpers/fake-network";
import { fake_timers, until, settle } from "../helpers/async";
import { bytes } from "../helpers/crypto";

const net_of = () => new FakeNetwork();
async function make_seeder(arg?: any, arg2?: any) {
  const node = net_of().node("peer-A");
  const seeder = new TorrentSeeder(node as any, arg, arg2);
  const ctx = (seeder as any).ctx;
  await until(() => ctx.identifier && ctx.swarm_keys.length, { label: "seeder init" });
  return { node, seeder, ctx };
}

beforeEach(() => fake_timers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("TorrentSeeder construction", () => {
  it("applies defaults", async () => {
    const { seeder } = await make_seeder("orders");
    expect(seeder.name).toBe("orders");
    expect(seeder.options).toEqual({
      passive: false,
      durable: false,
      auto_delete: false,
      key_refresh: 600_000,
      type: "direct",
      internal: false,
      args: { x_unsent_cache: true },
    });
  });

  it("generates a random name when none is given", async () => {
    const { seeder } = await make_seeder();
    expect(seeder.name.length).toBeGreaterThanOrEqual(8);
  });

  it("merges options (including args) over defaults, in either argument order", async () => {
    const a = await make_seeder("n", { type: "topic", args: { custom: 1 } });
    expect(a.seeder.options).toMatchObject({ type: "topic", key_refresh: 600_000 });
    expect(a.seeder.options.args).toEqual({ x_unsent_cache: true, custom: 1 });
    const b = await make_seeder({ type: "fanout" }, "n2");
    expect(b.seeder.name).toBe("n2");
    expect(b.seeder.options.type).toBe("fanout");
  });

  it("caches furrows by name", async () => {
    const { seeder } = await make_seeder("orders");
    const f = seeder.furrow("q");
    expect(seeder.furrow("q")).toBe(f);
    expect(seeder.furrow("other")).not.toBe(f);
  });
});

describe("seeder context initialisation", () => {
  it("derives its own identity and a 256-bit swarm key", async () => {
    const { ctx, seeder } = await make_seeder("orders");
    expect(seeder.identifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(ctx.swarm_keys).toHaveLength(1);
    expect(ctx.swarm_keys[0].byteLength).toBe(32);
  });

  it("has an unsent cache only when args.x_unsent_cache === true", async () => {
    expect((await make_seeder("a")).ctx.unsent).toBeInstanceOf(Set);
    expect((await make_seeder("b", { args: { x_unsent_cache: false } })).ctx.unsent).toBeUndefined();
  });
});

describe("election (single node, no peers)", () => {
  it("starts WAITING and becomes ROOT (term 1) after 10s", async () => {
    const { ctx } = await make_seeder("orders");
    expect(ctx.mode).toBe("WAITING");
    await vi.advanceTimersByTimeAsync(9_999);
    expect(ctx.mode).toBe("WAITING");
    await vi.advanceTimersByTimeAsync(1);
    expect(ctx.mode).toBe("ROOT");
    expect(ctx.current).toEqual({ root: ctx.identifier, term: 1 });
  });

  it("then heartbeats with PULSE every 5s carrying the term and options", async () => {
    const { ctx, node } = await make_seeder("orders");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(node.of_type("PULSE")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5_000);
    await until(() => node.of_type("PULSE").length === 1);
    expect(node.of_type("PULSE")[0]).toMatchObject({
      seeder: { id: ctx.identifier, name: "orders" },
      term: 1,
      options: expect.objectContaining({ type: "direct" }),
    });
    expect(node.of_type("PULSE")[0].furrow).toBeUndefined();
  });

  it("as ROOT rotates the swarm key every key_refresh, keeping the old key through a grace period", async () => {
    const { ctx, node } = await make_seeder("orders", { key_refresh: 1_000 });
    await vi.advanceTimersByTimeAsync(10_000); // become ROOT
    const first = bytes(ctx.swarm_keys[0]);

    await vi.advanceTimersByTimeAsync(1_000);
    await until(() => ctx.swarm_keys.length === 2);
    expect(bytes(ctx.swarm_keys[1]).equals(first)).toBe(true); // old key retained
    expect(bytes(ctx.swarm_keys[0]).equals(first)).toBe(false);
    expect(node.of_type("SWARM_KEY_REFRESH")).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(800); // 0.8 × key_refresh grace period
    expect(ctx.swarm_keys).toHaveLength(1);
  });
});

describe("publishing", () => {
  it("queues messages while WAITING (nothing leaves the node)", async () => {
    const { seeder, ctx, node } = await make_seeder("orders");
    await seeder.send("hello");
    expect(ctx.unsent.size).toBe(1);
    expect(node.of_type("PUBLISH")).toHaveLength(0);
  });

  it("flushes the queue as soon as the seeder becomes ROOT", async () => {
    const { seeder, ctx, node } = await make_seeder("orders");
    await seeder.send("one");
    await seeder.send("two");
    await vi.advanceTimersByTimeAsync(10_000);
    await until(() => node.of_type("PUBLISH").length === 2);
    expect(ctx.unsent.size).toBe(0);
  });

  it("publishes immediately when the unsent cache is disabled", async () => {
    const { seeder, node } = await make_seeder("orders", { args: { x_unsent_cache: false } });
    await seeder.send("now");
    await until(() => node.of_type("PUBLISH").length === 1);
  });

  it("encrypts the body with the swarm key, MACs it, and signs it", async () => {
    const { seeder, ctx, node } = await make_seeder("orders", { args: { x_unsent_cache: false } });
    const original = { order: 7, items: ["a", "b"] };
    await seeder.send(original, { routing_key: "rk" });
    const pub = (await until(() => node.of_type("PUBLISH")[0])) as any;

    expect(pub.seeder).toEqual({ id: ctx.identifier, name: "orders" });
    expect(pub.furrow).toBeUndefined();
    expect(typeof pub.message.body).toBe("string");
    expect(pub.message.body).not.toContain("order"); // not plaintext

    const key = ctx.swarm_keys[0];
    const cipher = TorrentUtils.base64_to_buffer(pub.message.body);
    expect(await TorrentUtils.verify_mac(cipher, key, pub.message.artifacts.mac)).toBe(true);
    const plain = await TorrentUtils.decrypt(cipher, key);
    expect(TorrentUtils.from_array_buffer(plain!)).toEqual(original);

    expect(
      await TorrentUtils.verify_with_key(
        TorrentUtils.to_array_buffer(pub.message.body),
        TorrentUtils.base64_to_buffer(pub.message.artifacts.signature),
        pub.message.artifacts.public_key,
      ),
    ).toBe(true);
    expect(pub.message.properties).toMatchObject({
      routing_key: "rk",
      headers: { source: "peer-A", hop_count: 0 },
    });
  });

  it.each([
    ["string", "text"],
    ["number", 3.14],
    ["boolean", false],
    ["null", null],
    ["object", { nested: { a: [1, 2, 3] } }],
    ["Uint8Array", new Uint8Array([1, 2, 3])],
  ])("round-trips a %s body through encrypt/decrypt", async (_n, body) => {
    const { seeder, ctx, node } = await make_seeder("orders", { args: { x_unsent_cache: false } });
    await seeder.send(body as any);
    const pub = (await until(() => node.of_type("PUBLISH")[0])) as any;
    const plain = await TorrentUtils.decrypt(TorrentUtils.base64_to_buffer(pub.message.body), ctx.swarm_keys[0]);
    expect(TorrentUtils.from_array_buffer(plain!)).toEqual(body);
  });
});

describe("election handlers (messages arriving from other nodes)", () => {
  const pulse = (over: any = {}) => ({
    control_id: `c-${Math.random()}`,
    from: "other-peer",
    type: "PULSE",
    term: 5,
    options: {},
    seeder: { id: "zzz-other-seeder", name: "orders" },
    ...over,
  });

  it("steps down for a higher term and offers an ephemeral key to the new root", async () => {
    const { ctx, node } = await make_seeder("orders");
    const m = pulse();
    node.store.set(m.control_id, m);
    await until(() => node.of_type("EPH_KEY_OFFER").length === 1);

    expect(ctx.mode).toBe("WAITING");
    expect(ctx.current).toEqual({ root: "zzz-other-seeder", term: 5 });
    const offer = node.of_type("EPH_KEY_OFFER")[0];
    expect(offer).toMatchObject({ to: "other-peer", seeder: { id: ctx.identifier, name: "orders" } });
    expect(TorrentUtils.base64_to_buffer(offer.eph_public_key).byteLength).toBe(65);
  });

  it("does not send a second offer to the same peer", async () => {
    const { node } = await make_seeder("orders");
    const a = pulse({ term: 5 });
    node.store.set(a.control_id, a);
    await until(() => node.of_type("EPH_KEY_OFFER").length === 1);
    const b = pulse({ term: 6 });
    node.store.set(b.control_id, b);
    await settle();
    expect(node.of_type("EPH_KEY_OFFER")).toHaveLength(1);
  });

  it("ignores PULSEs from an older term", async () => {
    const { ctx, node } = await make_seeder("orders");
    await vi.advanceTimersByTimeAsync(10_000); // ROOT, term 1
    const old = pulse({ term: 0 });
    node.store.set(old.control_id, old);
    await settle();
    expect(ctx.mode).toBe("ROOT");
    expect(ctx.current.term).toBe(1);
  });

  it("ignores control traffic for other seeders, from itself, or that targets a furrow", async () => {
    const { ctx, node } = await make_seeder("orders");
    for (const m of [
      pulse({ seeder: { id: "x", name: "different" } }),
      pulse({ from: node.identifier }),
      pulse({ furrow: { id: "f", name: "q" } }),
    ]) {
      node.store.set(m.control_id, m);
    }
    await settle();
    expect(ctx.current).toEqual({ root: "", term: 0 });
    expect(node.of_type("EPH_KEY_OFFER")).toHaveLength(0);
  });

  it("ignores non-control entries in the shared store (e.g. signalling messages)", async () => {
    const { ctx, node } = await make_seeder("orders");
    node.store.set("sig-1", { type: "HELO", from: "x", message_id: "sig-1" });
    await settle();
    expect(ctx.mode).toBe("WAITING");
  });

  it("only a ROOT answers an EPH_KEY_OFFER", async () => {
    const { node } = await make_seeder("orders");
    const eph = await (await import("../../src/torrent-ephemeral")).TorrentEphemeral.create();
    const offer = {
      control_id: "o1",
      from: "other-peer",
      to: node.identifier,
      type: "EPH_KEY_OFFER",
      seeder: { id: "other", name: "orders" },
      eph_public_key: TorrentUtils.buffer_to_base64((await eph.export_public_key("raw")) as ArrayBuffer),
    };
    node.store.set(offer.control_id, offer); // still WAITING → ignored
    await settle();
    expect(node.of_type("EPH_KEY_EXCHANGE")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(10_000); // now ROOT
    const offer2 = { ...offer, control_id: "o2" };
    node.store.set(offer2.control_id, offer2);
    await until(() => node.of_type("EPH_KEY_EXCHANGE").length === 1);
    expect(node.of_type("EPH_KEY_EXCHANGE")[0]).toMatchObject({
      to: "other-peer",
      key_sig: { eph_public_key: offer.eph_public_key },
      encrypted: { swarm_key: expect.any(String), aes_salt: expect.any(String) },
    });
  });
});
