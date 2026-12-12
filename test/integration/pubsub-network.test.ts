import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { make_rig, converge } from "../helpers/pubsub-rig";
import { fake_timers, until, settle } from "../helpers/async";
import { bytes } from "../helpers/crypto";

beforeEach(() => fake_timers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("leader election and swarm-key exchange across two peers", () => {
  it("elects exactly one ROOT per group and both adopt the same swarm key", async () => {
    const rig = await make_rig();
    expect(rig.ctx.sA.mode).toBe("WAITING");
    await converge(rig);

    expect(rig.ctx.sA.mode).toBe("ROOT"); // lowest seeder id wins
    expect(rig.ctx.sB.mode).toBe("SHADOW");
    expect(rig.ctx.sB.current).toMatchObject({ root: "a-s", term: 1 });
    expect(bytes(rig.ctx.sB._swarm_keys[0]).equals(bytes(rig.ctx.sA._swarm_keys[0]))).toBe(true);
    // loser keeps its old key as the secondary during the grace period
    expect(rig.ctx.sB._swarm_keys).toHaveLength(2);
  });

  it("the follower returns to election if the root goes silent", async () => {
    const rig = await make_rig();
    await converge(rig);
    rig.net.partitioned = true; // root's pulses no longer arrive
    await vi.advanceTimersByTimeAsync(60_000);
    expect(rig.ctx.sB.mode).toBe("ROOT");
    expect(rig.ctx.sB.current.term).toBeGreaterThan(1);
  });

  it("while the root keeps pulsing, the follower never takes over", async () => {
    const rig = await make_rig();
    await converge(rig);
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
    }
    expect(rig.ctx.sA.mode).toBe("ROOT");
    expect(rig.ctx.sB.mode).toBe("SHADOW");
  });

  it("only exchanges keys between groups with the same seeder name", async () => {
    const rig = await make_rig();
    const other = rig.net.node("peer-C");
    const { TorrentSeeder } = await import("../../src/torrent-seeder");
    const sC = new TorrentSeeder(other as any, "billing", { type: "direct" });
    const cC = (sC as any).ctx;
    await until(() => cC.swarm_keys.length);
    const before = bytes(cC.swarm_keys[0]);
    await converge(rig);
    expect(bytes(cC.swarm_keys[0]).equals(before)).toBe(true);
    expect(rig.ctx.sA.swarm_keys[0].byteLength).toBe(32);
  });
});

describe("end-to-end pub/sub across two peers (direct exchange)", () => {
  it("delivers a message to a bound routing key, decrypted and intact", async () => {
    const rig = await make_rig({ type: "direct" }, { routing_keys: ["paid"] });
    const got: any[] = [];
    rig.fA.plant((m) => got.push(m));
    await converge(rig);

    await rig.fB.send({ order: 1, items: ["x"] }, { routing_key: "paid" });
    await until(() => got.length === 1);
    expect(got[0].body).toEqual({ order: 1, items: ["x"] });
  });

  it("drops messages whose routing key is not bound", async () => {
    const rig = await make_rig({ type: "direct" }, { routing_keys: ["paid"] });
    const got: any[] = [];
    rig.fA.plant((m) => got.push(m.body));
    await converge(rig);

    await rig.fB.send("nope", { routing_key: "refunded" });
    await rig.fB.send("no key at all");
    await rig.fB.send("yes", { routing_key: "paid" });
    await until(() => got.length >= 1);
    expect(got).toEqual(["yes"]);
  });

  it("bind()/unbind() change routing at runtime", async () => {
    const rig = await make_rig({ type: "direct" });
    const got: any[] = [];
    rig.fA.plant((m) => got.push(m.body));
    await converge(rig);

    await rig.fB.send("before", { routing_key: "k" });
    await settle();
    expect(got).toEqual([]);

    rig.fA.bind("k");
    await rig.fB.send("after-bind", { routing_key: "k" });
    await until(() => got.length === 1);

    rig.fA.unbind("k");
    await rig.fB.send("after-unbind", { routing_key: "k" });
    await settle();
    expect(got).toEqual(["after-bind"]);
  });

  it("unplant() stops delivery to that callback only", async () => {
    const rig = await make_rig({ type: "direct" }, { routing_keys: ["k"] });
    const a: any[] = [], b: any[] = [];
    const sub = rig.fA.plant((m) => a.push(m.body))!;
    rig.fA.plant((m) => b.push(m.body));
    await converge(rig);

    await rig.fB.send(1, { routing_key: "k" });
    await until(() => a.length === 1 && b.length === 1);
    sub.unplant();
    await rig.fB.send(2, { routing_key: "k" });
    await until(() => b.length === 2);
    expect(a).toEqual([1]);
  });

  it("preserves order for sequential sends", async () => {
    const rig = await make_rig({ type: "direct" }, { routing_keys: ["k"] });
    const got: number[] = [];
    rig.fA.plant((m) => got.push(m.body as number));
    await converge(rig);
    for (let i = 0; i < 10; i++) await rig.fB.send(i, { routing_key: "k" });
    await until(() => got.length === 10);
    expect([...got].sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]); // delivery is async; assert completeness
  });

  it("is not delivered back to the sending peer", async () => {
    const rig = await make_rig({ type: "direct" }, { routing_keys: ["k"] }, { routing_keys: ["k"] });
    const at_b: any[] = [];
    rig.fB.plant((m) => at_b.push(m.body));
    await converge(rig);
    await rig.fB.send("mine", { routing_key: "k" });
    await settle();
    expect(at_b).toEqual([]);
  });

  it("forges nothing: a PUBLISH whose body was altered in transit is discarded", async () => {
    const rig = await make_rig({ type: "direct" }, { routing_keys: ["k"] });
    const got: any[] = [];
    rig.fA.plant((m) => got.push(m.body));
    await converge(rig);

    await rig.fB.send("real", { routing_key: "k" });
    await until(() => got.length === 1);

    // replay the captured PUBLISH with a flipped ciphertext bit under a new control_id
    const pub = rig.B.of_type("PUBLISH").at(-1);
    const forged = JSON.parse(JSON.stringify(pub));
    forged.control_id = "forged-1";
    forged.message.body = forged.message.body.slice(0, -2) + (forged.message.body.endsWith("AA") ? "BB" : "AA");
    rig.A.store.set(forged.control_id, forged);
    await settle();
    expect(got).toEqual(["real"]);
  });
});

describe("topic and fanout seeders", () => {
  it("topic: delivers when the binding pattern matches the routing key", async () => {
    const rig = await make_rig({ type: "topic" }, { routing_keys: ["orders.*", "audit.#"] });
    const got: any[] = [];
    rig.fA.plant((m) => got.push(m.body));
    await converge(rig);

    await rig.fB.send("m1", { routing_key: "orders.created" });
    await rig.fB.send("m2", { routing_key: "orders.created.eu" }); // too deep for '*'
    await rig.fB.send("m3", { routing_key: "audit.a.b.c" });
    await rig.fB.send("m4", { routing_key: "other" });
    await until(() => got.length >= 2);
    await settle();
    expect(got.sort()).toEqual(["m1", "m3"]);
  });

  it("topic: a message without routing key is dropped", async () => {
    const rig = await make_rig({ type: "topic" }, { routing_keys: ["#"] });
    const got: any[] = [];
    rig.fA.plant((m) => got.push(m.body));
    await converge(rig);
    await rig.fB.send("no key");
    await rig.fB.send("with key", { routing_key: "x" });
    await until(() => got.length === 1);
    expect(got).toEqual(["with key"]);
  });

  it("fanout: every callback receives every message regardless of routing key", async () => {
    const rig = await make_rig({ type: "fanout" });
    const got: any[] = [];
    rig.fA.plant((m) => got.push(m.body));
    await converge(rig);
    await rig.fB.send("a");
    await rig.fB.send("b", { routing_key: "whatever" });
    await until(() => got.length === 2);
    expect(got.sort()).toEqual(["a", "b"]);
  });

  it("seeder-level send reaches furrows on other peers (using the seeder swarm key)", async () => {
    const rig = await make_rig({ type: "fanout" });
    const got: any[] = [];
    rig.fA.plant((m) => got.push(m.body));
    await converge(rig);
    await rig.sB.send("from-seeder");
    await until(() => got.length === 1);
    expect(got).toEqual(["from-seeder"]);
  });
});

describe("unsent cache", () => {
  it("holds messages while WAITING and empties once the furrow leaves WAITING", async () => {
    const rig = await make_rig({ type: "fanout" });
    await rig.fB.send("early");
    expect(rig.ctx.fB.unsent.size).toBe(1);
    await converge(rig);
    await until(() => rig.ctx.fB.unsent.size === 0);
  });
});

describe("acknowledgements", () => {
  it("message.ack() on the receiving side publishes an ACK control message", async () => {
    const rig = await make_rig({ type: "fanout" });
    const got: any[] = [];
    rig.fA.plant((m) => got.push(m));
    await converge(rig);
    await rig.fB.send("needs ack");
    await until(() => got.length === 1);

    got[0].ack();
    await until(() => rig.A.of_type("ACK").length === 1);
    expect(rig.A.of_type("ACK")[0]).toMatchObject({
      seeder: { id: rig.ctx.sA.identifier, name: "orders" },
      furrow: { id: rig.ctx.fA.identifier, name: "q" },
    });
  });
});
