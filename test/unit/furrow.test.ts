import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TorrentSeeder } from "../../src/torrent-seeder";
import { TorrentFurrow } from "../../src/torrent-furrow";
import { FakeNetwork } from "../helpers/fake-network";
import { fake_timers, until } from "../helpers/async";

async function make_furrow(...args: any[]) {
  const node = new FakeNetwork().node("peer-A");
  const seeder = new TorrentSeeder(node as any, "orders", { type: "direct" });
  const furrow = seeder.furrow(...(args as []));
  const ctx = (furrow as any).ctx;
  await until(() => ctx.identifier && ctx._swarm_keys.length, { label: "furrow init" });
  return { node, seeder, furrow, ctx };
}

beforeEach(() => fake_timers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("TorrentFurrow construction", () => {
  it("applies defaults (auto_delete true, unsent cache on, not exclusive)", async () => {
    const { furrow } = await make_furrow("q");
    expect(furrow.name).toBe("q");
    expect(furrow.options).toEqual({
      passive: false,
      durable: false,
      auto_delete: true,
      key_refresh: 600_000,
      routing_keys: undefined,
      args: { x_unsent_cache: true },
      exclusive: false,
    });
  });

  it("merges options over defaults, in either argument order", async () => {
    const a = await make_furrow("q", { exclusive: true, args: { x: 1 } });
    expect(a.furrow.options).toMatchObject({ exclusive: true, durable: false });
    expect(a.furrow.options.args).toEqual({ x_unsent_cache: true, x: 1 });
    const b = await make_furrow({ durable: true }, "q2");
    expect(b.furrow.name).toBe("q2");
    expect(b.furrow.options.durable).toBe(true);
  });

  it("generates a random name when none is supplied", async () => {
    const { furrow } = await make_furrow();
    expect(furrow.name.length).toBeGreaterThanOrEqual(8);
  });

  it("has its own identity distinct from its seeder", async () => {
    const { furrow, seeder } = await make_furrow("q");
    expect(furrow.identifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(furrow.identifier).not.toBe(seeder.identifier);
  });

  it("seeds routing keys from options.routing_keys once initialised", async () => {
    const { ctx } = await make_furrow("q", { routing_keys: ["a", "b"] });
    expect([...ctx.routing_keys]).toEqual(["a", "b"]);
  });
});

describe("bind / unbind", () => {
  it("track routing keys and mirror them into options.routing_keys", async () => {
    const { furrow, ctx } = await make_furrow("q");
    furrow.bind("a");
    furrow.bind("b");
    furrow.bind("a"); // idempotent
    expect([...ctx.routing_keys].sort()).toEqual(["a", "b"]);
    expect(furrow.options.routing_keys!.sort()).toEqual(["a", "b"]);
    furrow.unbind("a");
    expect(furrow.options.routing_keys).toEqual(["b"]);
  });

  it("unbinding an unknown key is harmless", async () => {
    const { furrow } = await make_furrow("q");
    expect(() => furrow.unbind("never-bound")).not.toThrow();
  });
});

describe("plant / unplant", () => {
  it("registers callbacks (either argument order) and returns a subscription", async () => {
    const { furrow, ctx } = await make_furrow("q");
    const a = vi.fn(), b = vi.fn();
    const sa = furrow.plant(a)!;
    const sb = furrow.plant({ no_ack: false }, b)!;
    expect(ctx.plant_callbacks.size).toBe(2);
    sa.unplant();

    // need to check using size
    // callback is modified using on_ack
    expect(ctx.plant_callbacks.size).toBe(1);
    sb.unplant();
    expect(ctx.plant_callbacks.size).toBe(0);
  });

  it("returns undefined and registers nothing without a callback", async () => {
    const { furrow, ctx } = await make_furrow("q");
    expect((furrow as any).plant({ tag: "x" })).toBeUndefined();
    expect(ctx.plant_callbacks.size).toBe(0);
  });
});

describe("send", () => {
  it("stamps the message with the owning peer as source and queues it while WAITING", async () => {
    const { furrow, ctx } = await make_furrow("q");
    await furrow.send("hi", { routing_key: "rk" });
    const [msg] = [...ctx.unsent];
    expect(msg.body).toBe("hi");
    expect(msg.properties.headers.source).toBe("peer-A");
    expect(msg.properties.routing_key).toBe("rk");
  });

  it("accepts (params, body) as well as (body, params)", async () => {
    const { furrow, ctx } = await make_furrow("q");
    await furrow.send({ routing_key: "rk" }, "hi");
    const [msg] = [...ctx.unsent];
    expect(msg.body).toBe("hi");
    expect(msg.properties.routing_key).toBe("rk");
  });

  it("allows sending with no body", async () => {
    const { furrow, ctx } = await make_furrow("q");
    await furrow.send();
    expect([...ctx.unsent][0].body).toBeNull();
  });
});

describe("_topic_matches (AMQP-style wildcards)", () => {
  let match: (binding: string, key: string) => boolean;
  beforeEach(async () => {
    const { ctx } = await make_furrow("q");
    match = (b, k) => ctx._topic_matches(b, k);
  });

  it.each([
    ["a.b.c", "a.b.c", true],
    ["a.b.c", "a.b.d", false],
    ["a.b", "a.b.c", false],
    ["a.b.c", "a.b", false],
    ["a.*", "a.b", true],
    ["a.*", "a", false],
    ["a.*", "a.b.c", false],
    ["*.b", "a.b", true],
    ["*.*", "x.y", true],
    ["*", "x", true],
    ["#", "anything.at.all", true],
    ["#", "x", true],
    ["a.#", "a", true],
    ["a.#", "a.b.c.d", true],
    ["a.#", "b.c", false],
    ["a.#.z", "a.b.z", true], // '#' short-circuits: trailing segments are not checked
    ["a.*.c", "a.b.c", true],
    ["a.*.c", "a.b.d", false],
  ])("binding %s vs key %s → %s", (binding, key, expected) => {
    expect(match(binding, key)).toBe(expected);
  });
});

describe("TorrentFurrow class", () => {
  it("is exported and constructed via seeder.furrow()", async () => {
    const { furrow } = await make_furrow("q");
    expect(furrow).toBeInstanceOf(TorrentFurrow);
  });
});
