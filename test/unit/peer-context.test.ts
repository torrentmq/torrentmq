import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TorrentPeerContext } from "../../src/contexts/torrent-peer-context";
import { TorrentUtils } from "../../src/torrent-utils";
import { MockDataChannel } from "../helpers/mock-rtc";
import { until } from "../helpers/async";

async function make_ctx(size?: number) {
  const ctx = new TorrentPeerContext({ store_size: size });
  await until(() => ctx.identifier, { label: "identity" });
  return ctx;
}
function add_peer(
  ctx: TorrentPeerContext,
  id: string,
  opts: { distance?: number; open?: boolean } = {},
) {
  const dc = new MockDataChannel(id);
  if (opts.open !== false) dc.open();
  ctx.connected_peers.set(id, {
    pc: {} as any,
    dc: dc as any,
    stats:
      opts.distance === undefined ? undefined : { distance: opts.distance },
  });
  return dc;
}
const publish_msg = (from: string, hop = 0, id = `ctl-${Math.random()}`) =>
  ({
    control_id: id,
    from,
    type: "PUBLISH",
    seeder: { id: "s", name: "orders" },
    artifacts: { public_key: {}, signature: "sig", timestamp: 1 },
    message: {
      body: "enc",
      properties: { headers: { hop_count: hop } },
      artifacts: {},
    },
  }) as any;
const ack_msg = (from = "origin", id = `ctl-${Math.random()}`) =>
  ({
    control_id: id,
    from,
    type: "ACK",
    message_id: "m",
    seeder: { id: "s", name: "orders" },
    artifacts: {},
  }) as any;

describe("TorrentPeerContext identity", () => {
  it("derives a 43-char base64url identifier asynchronously", async () => {
    const ctx = new TorrentPeerContext();
    expect(ctx.identifier).toBeUndefined();
    await until(() => ctx.identifier);
    expect(ctx.identifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  it("two contexts get different identities", async () => {
    expect((await make_ctx()).identifier).not.toBe(
      (await make_ctx()).identifier,
    );
  });
  it("uses the supplied store size (default 1024)", async () => {
    const ctx = await make_ctx(2);
    ctx.store.set("a", 1 as any);
    ctx.store.set("b", 2 as any);
    ctx.store.set("c", 3 as any);
    expect(ctx.store.has("a")).toBe(false);
  });
});

describe("publish(): signing a fresh control message", () => {
  it("adds from, control_id and a signature that verifies over the canonical bytes", async () => {
    const ctx = await make_ctx();
    const dc = add_peer(ctx, "p1");
    await ctx.publish({
      type: "ACK",
      message_id: "m1",
      seeder: { id: "s", name: "orders" },
    } as any);

    expect(dc.sent).toHaveLength(1);
    const wire = dc.sent_json[0];
    expect(wire.from).toBe(ctx.identifier);
    expect(typeof wire.control_id).toBe("string");

    const { control_id, artifacts, ...body } = wire;
    const valid = await TorrentUtils.verify_with_key(
      TorrentUtils.to_array_buffer(body),
      TorrentUtils.base64_to_buffer(artifacts.signature),
      artifacts.public_key,
    );
    expect(valid).toBe(true);
    expect(artifacts.timestamp).toBeTypeOf("number");
  });

  it("strips undefined fields before signing so the receiver can re-verify", async () => {
    const ctx = await make_ctx();
    const dc = add_peer(ctx, "p1");
    await ctx.publish({
      type: "ACK",
      message_id: "m",
      seeder: { id: "s", name: "n" },
      to: undefined,
    } as any);
    expect(dc.sent_json[0]).not.toHaveProperty("to");
  });

  it("records what it published so it is not forwarded again", async () => {
    const ctx = await make_ctx();
    const dc = add_peer(ctx, "p1");
    const msg = ack_msg("origin", "fixed-id");
    await ctx.publish(msg);
    await ctx.publish(msg);
    expect(dc.sent).toHaveLength(1);
    expect(ctx.store.has("fixed-id")).toBe(true);
  });

  it("does not re-sign an already-signed message", async () => {
    const ctx = await make_ctx();
    const dc = add_peer(ctx, "p1");
    const msg = ack_msg("origin", "keep");
    await ctx.publish(msg);
    expect(dc.sent_json[0]).toEqual(msg);
  });
});

describe("publish(): fan-out of non-PUBLISH control traffic", () => {
  it("broadcasts to every open data channel, skipping closed ones", async () => {
    const ctx = await make_ctx();
    const a = add_peer(ctx, "a");
    const b = add_peer(ctx, "b");
    const closed = add_peer(ctx, "c", { open: false });
    await ctx.publish(ack_msg());
    expect(a.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(1);
    expect(closed.sent).toHaveLength(0);
  });

  it("peers without a data channel are skipped", async () => {
    const ctx = await make_ctx();
    ctx.connected_peers.set("nodc", { pc: {} as any });
    await expect(ctx.publish(ack_msg())).resolves.toBeUndefined();
  });

  it("a throwing channel does not stop delivery to the rest", async () => {
    const ctx = await make_ctx();
    const bad = add_peer(ctx, "bad");
    bad.send.mockImplementation(() => {
      throw new Error("boom");
    });
    const good = add_peer(ctx, "good");
    await ctx.publish(ack_msg());
    expect(good.sent).toHaveLength(1);
  });
});

describe("publish(): k-best forwarding of PUBLISH messages", () => {
  it("sends to ceil(sqrt(n)) peers — the ones with the lowest distance", async () => {
    const ctx = await make_ctx();
    const d = {
      p1: add_peer(ctx, "p1", { distance: 40 }),
      p2: add_peer(ctx, "p2", { distance: 10 }),
      p3: add_peer(ctx, "p3", { distance: 30 }),
      p4: add_peer(ctx, "p4", { distance: 20 }),
    };
    await ctx.publish(publish_msg("origin"));
    // n=4 → k=2 → lowest distances are p2 (10) and p4 (20)
    expect(d.p2.sent).toHaveLength(1);
    expect(d.p4.sent).toHaveLength(1);
    expect(d.p1.sent).toHaveLength(0);
    expect(d.p3.sent).toHaveLength(0);
  });

  it("increments hop_count on every forward", async () => {
    const ctx = await make_ctx();
    const dc = add_peer(ctx, "p1", { distance: 1 });
    await ctx.publish(publish_msg("origin", 3));
    expect(dc.sent_json[0].message.properties.headers.hop_count).toBe(4);
  });

  it("never sends a message back to the peer id it came from", async () => {
    const ctx = await make_ctx();
    const src = add_peer(ctx, "src", { distance: 1 });
    add_peer(ctx, "other", { distance: 2 });
    await ctx.publish(publish_msg("src"));
    expect(src.sent).toHaveLength(0);
  });

  it("with no stats yet, picks k random peers", async () => {
    const ctx = await make_ctx();
    const dcs = Array.from({ length: 9 }, (_, i) => add_peer(ctx, `p${i}`)); // k = 3
    await ctx.publish(publish_msg("origin"));
    expect(dcs.filter((d) => d.sent.length === 1)).toHaveLength(3);
  });

  it("mixes known-best with unknown peers when fewer than k have stats", async () => {
    const ctx = await make_ctx();
    const known = add_peer(ctx, "known", { distance: 5 });
    const unk = Array.from({ length: 8 }, (_, i) => add_peer(ctx, `u${i}`)); // n=9 → k=3
    await ctx.publish(publish_msg("origin"));
    expect(known.sent).toHaveLength(1);
    expect(unk.filter((d) => d.sent.length === 1)).toHaveLength(2);
  });

  it("only considers peers whose channel is open", async () => {
    const ctx = await make_ctx();
    const closed = add_peer(ctx, "closed", { distance: 0, open: false });
    const open = add_peer(ctx, "open", { distance: 99 });
    await ctx.publish(publish_msg("origin"));
    expect(closed.sent).toHaveLength(0);
    expect(open.sent).toHaveLength(1);
  });

  it("is a no-op with no peers", async () => {
    const ctx = await make_ctx();
    await expect(ctx.publish(publish_msg("origin"))).resolves.toBeUndefined();
  });
});
