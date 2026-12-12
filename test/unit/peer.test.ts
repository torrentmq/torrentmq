import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TorrentPeer } from "../../src/torrent-peer";
import { TorrentError } from "../../src/torrent-error";
import { TorrentIdentity } from "../../src/torrent-identity";
import { MockWebSocket } from "../helpers/mock-websocket";
import { MockPeerConnection, MockDataChannel } from "../helpers/mock-rtc";
import { fake_timers, until, settle } from "../helpers/async";
import { signed_control } from "../helpers/crypto";

// 'm-local' < 'z-remote'  → local is the offerer ("polite" in this codebase)
// 'm-local' > 'a-remote'  → local waits for the remote's OFFER
const LOCAL = "m-local";
const OFFERER_REMOTE = "z-remote";
const ANSWERER_REMOTE = "a-remote";

async function make_peer(opts: Record<string, any> = {}) {
  const peer = new TorrentPeer({ server_url: "ws://test", ...opts });
  const ws = MockWebSocket.last;
  const ctx = (peer as any).ctx;
  await until(() => ctx.identifier, { label: "peer identity" });
  Object.defineProperty(ctx, "identifier", { get: () => LOCAL, configurable: true });
  ws.open();
  return { peer, ws, ctx };
}
const sent_of = (ws: MockWebSocket, type: string) => ws.sent.filter((m) => m.type === type);
let n = 0;
const mid = () => `msg-${++n}`;

beforeEach(() => {
  MockWebSocket.reset();
  MockPeerConnection.reset();
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.stubGlobal("RTCPeerConnection", MockPeerConnection);
  fake_timers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("TorrentPeer startup", () => {
  it("announces itself with HELO as soon as the signalling socket opens", async () => {
    const { ws } = await make_peer();
    expect(ws.sent[0]).toMatchObject({ type: "HELO", from: LOCAL });
    expect(typeof ws.sent[0].message_id).toBe("string");
  });

  it("exposes a stable identifier", async () => {
    const { peer } = await make_peer();
    expect(peer.identifier).toBe(LOCAL);
  });

  it("connects to the configured server_url", () => {
    new TorrentPeer({ server_url: "ws://signal.example:1234" });
    expect(MockWebSocket.last.url).toBe("ws://signal.example:1234");
  });
});

describe("TorrentPeer.seeder()", () => {
  it("throws until the signalling socket is open", () => {
    const peer = new TorrentPeer({ server_url: "ws://test" });
    expect(() => peer.seeder("x")).toThrow(TorrentError);
    expect(() => peer.seeder("x")).toThrow(/connect/i);
  });

  it("returns the same instance for the same name and distinct ones otherwise", async () => {
    const { peer } = await make_peer();
    const a = peer.seeder("orders");
    expect(peer.seeder("orders")).toBe(a);
    expect(peer.seeder("billing")).not.toBe(a);
    expect(peer.seeder().name).not.toBe(peer.seeder().name); // random names
  });

  it("accepts (name, options) and (options, name) argument orders", async () => {
    const { peer } = await make_peer();
    expect(peer.seeder("a", { type: "topic" }).options.type).toBe("topic");
    expect(peer.seeder({ type: "fanout" }, "b").options.type).toBe("fanout");
    expect(peer.seeder("b").name).toBe("b");
  });
});

describe("signalling: discovery", () => {
  it("HELO from a peer we should offer to → creates a data channel, replies HIHI and sends OFFER", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "HELO", from: OFFERER_REMOTE, message_id: mid() });

    await until(() => sent_of(ws, "OFFER").length === 1);
    const pc = ctx.connected_peers.get(OFFERER_REMOTE).pc as MockPeerConnection;
    expect(pc.createDataChannel).toHaveBeenCalledWith("torrent-proto-channel");
    expect(sent_of(ws, "HIHI")).toEqual([
      expect.objectContaining({ from: LOCAL, to: OFFERER_REMOTE }),
    ]);
    expect(sent_of(ws, "OFFER")[0]).toMatchObject({ from: LOCAL, to: OFFERER_REMOTE });
    expect(sent_of(ws, "OFFER")[0].sdp.type).toBe("offer");
  });

  it("HELO from a peer who should offer to us → creates the connection but waits", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "HELO", from: ANSWERER_REMOTE, message_id: mid() });
    await until(() => ctx.connected_peers.has(ANSWERER_REMOTE));
    const pc = ctx.connected_peers.get(ANSWERER_REMOTE).pc as MockPeerConnection;
    expect(pc.createDataChannel).not.toHaveBeenCalled();
    expect(sent_of(ws, "OFFER")).toHaveLength(0);
    expect(sent_of(ws, "HIHI")).toHaveLength(1);
  });

  it("HIHI starts a connection but does not reply", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "HIHI", from: OFFERER_REMOTE, to: LOCAL, message_id: mid() });
    await until(() => sent_of(ws, "OFFER").length === 1);
    expect(ctx.connected_peers.has(OFFERER_REMOTE)).toBe(true);
    expect(sent_of(ws, "HIHI")).toHaveLength(0);
  });

  it("ignores HELO from itself and from peers it already has", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "HELO", from: LOCAL, message_id: mid() });
    expect(ctx.connected_peers.size).toBe(0);

    ws.receive({ type: "HELO", from: OFFERER_REMOTE, message_id: mid() });
    await until(() => sent_of(ws, "OFFER").length === 1);
    ws.receive({ type: "HELO", from: OFFERER_REMOTE, message_id: mid() });
    await Promise.resolve();
    expect(MockPeerConnection.instances).toHaveLength(1);
  });

  it("stops accepting new peers at max_cluster_size", async () => {
    const { ws, ctx } = await make_peer({ max_cluster_size: 2 });
    ws.receive({ type: "HELO", from: "r1", message_id: mid() });
    ws.receive({ type: "HELO", from: "r2", message_id: mid() });
    ws.receive({ type: "HELO", from: "r3", message_id: mid() });
    await until(() => ctx.connected_peers.size === 2);
    expect(ctx.connected_peers.has("r3")).toBe(false);
  });

  it("YOYO connects to the sender and answers with a YOYO addressed to them", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "YOYO", from: OFFERER_REMOTE, message_id: mid() });
    await until(() => sent_of(ws, "YOYO").length === 1);
    expect(ctx.connected_peers.has(OFFERER_REMOTE)).toBe(true);
    expect(sent_of(ws, "YOYO")[0]).toMatchObject({ from: LOCAL, to: OFFERER_REMOTE });
  });

  it("YOYO with an explicit target connects to the target and does not echo", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "YOYO", from: "broker", to: OFFERER_REMOTE, message_id: mid() });
    await until(() => ctx.connected_peers.has(OFFERER_REMOTE));
    expect(sent_of(ws, "YOYO")).toHaveLength(0);
  });

  it("remembers unknown signal types in the store so replays are ignored", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "BYE", from: "someone", message_id: "bye-1" });
    expect(ctx.store.has("bye-1")).toBe(true);
  });
});

describe("signalling: SDP / ICE", () => {
  it("answers an OFFER addressed to us", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({
      type: "OFFER",
      from: ANSWERER_REMOTE,
      to: LOCAL,
      message_id: mid(),
      sdp: { type: "offer", sdp: "remote-sdp" },
    });
    await until(() => sent_of(ws, "ANSWER").length === 1);
    const pc = ctx.connected_peers.get(ANSWERER_REMOTE).pc as MockPeerConnection;
    expect(pc.remoteDescription).toEqual({ type: "offer", sdp: "remote-sdp" });
    expect(sent_of(ws, "ANSWER")[0]).toMatchObject({ from: LOCAL, to: ANSWERER_REMOTE });
    expect(sent_of(ws, "ANSWER")[0].sdp.type).toBe("answer");
  });

  it("ignores OFFERs addressed to someone else", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({
      type: "OFFER",
      from: ANSWERER_REMOTE,
      to: "someone-else",
      message_id: mid(),
      sdp: { type: "offer", sdp: "x" },
    });
    await Promise.resolve();
    expect(ctx.connected_peers.size).toBe(0);
    expect(sent_of(ws, "ANSWER")).toHaveLength(0);
  });

  it("applies an ANSWER only while we have a local offer outstanding", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "HELO", from: OFFERER_REMOTE, message_id: mid() });
    await until(() => sent_of(ws, "OFFER").length === 1);
    const pc = ctx.connected_peers.get(OFFERER_REMOTE).pc as MockPeerConnection;
    expect(pc.signalingState).toBe("have-local-offer");

    ws.receive({
      type: "ANSWER",
      from: OFFERER_REMOTE,
      to: LOCAL,
      message_id: mid(),
      sdp: { type: "answer", sdp: "their-answer" },
    });
    await until(() => pc.signalingState === "stable");
    expect(pc.remoteDescription).toEqual({ type: "answer", sdp: "their-answer" });
  });

  it("ignores ANSWERs from unknown peers", async () => {
    const { ws } = await make_peer();
    expect(() =>
      ws.receive({ type: "ANSWER", from: "ghost", to: LOCAL, message_id: mid(), sdp: { type: "answer", sdp: "x" } }),
    ).not.toThrow();
  });

  it("feeds remote ICE candidates into the matching connection", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "HELO", from: OFFERER_REMOTE, message_id: mid() });
    await until(() => sent_of(ws, "OFFER").length === 1);
    const pc = ctx.connected_peers.get(OFFERER_REMOTE).pc as MockPeerConnection;

    ws.receive({ type: "ICE", from: OFFERER_REMOTE, to: LOCAL, message_id: mid(), candidate: { candidate: "c1" } });
    await until(() => pc.addIceCandidate.mock.calls.length === 1);
    expect(pc.addIceCandidate).toHaveBeenCalledWith({ candidate: "c1" });
  });

  it("forwards local ICE candidates to the remote and ignores end-of-candidates", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "HELO", from: OFFERER_REMOTE, message_id: mid() });
    await until(() => ctx.connected_peers.has(OFFERER_REMOTE));
    const pc = ctx.connected_peers.get(OFFERER_REMOTE).pc as MockPeerConnection;

    pc.onicecandidate!({ candidate: { candidate: "local-c" } });
    pc.onicecandidate!({ candidate: null });
    expect(sent_of(ws, "ICE")).toEqual([
      expect.objectContaining({ from: LOCAL, to: OFFERER_REMOTE, candidate: { candidate: "local-c" } }),
    ]);
  });
});

describe("connection lifecycle", () => {
  it("adopts a data channel opened by the remote", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "HELO", from: ANSWERER_REMOTE, message_id: mid() });
    await until(() => ctx.connected_peers.has(ANSWERER_REMOTE));
    const entry = ctx.connected_peers.get(ANSWERER_REMOTE);
    expect(entry.dc).toBeUndefined();
    const dc = (entry.pc as MockPeerConnection).remote_opens_channel();
    expect(entry.dc).toBe(dc);
  });

  it.each(["failed", "disconnected", "closed"])("drops the peer when the connection becomes %s", async (state) => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "HELO", from: ANSWERER_REMOTE, message_id: mid() });
    await until(() => ctx.connected_peers.has(ANSWERER_REMOTE));
    (ctx.connected_peers.get(ANSWERER_REMOTE).pc as MockPeerConnection).set_connection_state(state);
    expect(ctx.connected_peers.has(ANSWERER_REMOTE)).toBe(false);
  });

  it("keeps the peer while the connection is merely 'connecting' or 'connected'", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "HELO", from: ANSWERER_REMOTE, message_id: mid() });
    await until(() => ctx.connected_peers.has(ANSWERER_REMOTE));
    const pc = ctx.connected_peers.get(ANSWERER_REMOTE).pc as MockPeerConnection;
    pc.set_connection_state("connecting");
    pc.set_connection_state("connected");
    expect(ctx.connected_peers.has(ANSWERER_REMOTE)).toBe(true);
  });

  it("drops the peer when its data channel closes", async () => {
    const { ws, ctx } = await make_peer();
    ws.receive({ type: "HELO", from: ANSWERER_REMOTE, message_id: mid() });
    await until(() => ctx.connected_peers.has(ANSWERER_REMOTE));
    const dc = (ctx.connected_peers.get(ANSWERER_REMOTE).pc as MockPeerConnection).remote_opens_channel();
    dc.close();
    expect(ctx.connected_peers.has(ANSWERER_REMOTE)).toBe(false);
  });
});

describe("periodic maintenance", () => {
  it("sends YOYO every partition_heal_interval while below min_cluster_size", async () => {
    const { ws } = await make_peer({ partition_heal_interval: 1_000, min_cluster_size: 2 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sent_of(ws, "YOYO")).toHaveLength(2);
    expect(sent_of(ws, "YOYO")[0]).toMatchObject({ from: LOCAL });
  });

  it("stays quiet once min_cluster_size is reached", async () => {
    const { ws, ctx } = await make_peer({ partition_heal_interval: 1_000, min_cluster_size: 1, max_cluster_size: 3 });
    ctx.connected_peers.set("p1", { pc: new MockPeerConnection() });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sent_of(ws, "YOYO")).toHaveLength(0);
  });

  it("refreshes per-peer stats every stats_refresh_interval", async () => {
    const { ctx } = await make_peer({ stats_refresh_interval: 500 });
    const pc = new MockPeerConnection();
    pc.getStats.mockResolvedValue(
      new Map([["x", { type: "candidate-pair", state: "succeeded", currentRoundTripTime: 0.05, availableOutgoingBitrate: 1e6 }]]),
    );
    const entry: any = { pc };
    ctx.connected_peers.set("p1", entry);

    await vi.advanceTimersByTimeAsync(500);
    await until(() => entry.stats);
    expect(entry.stats).toMatchObject({ rtt: 0.05, quality: "EXCELLENT" });
    expect(entry.stats.distance).toBeCloseTo(entry.stats.cost * 0.1); // first EMA step from 0
  });
});

describe("control messages over the data channel", () => {
  async function connected_pair() {
    const ctxs = await make_peer();
    const dc_src = new MockDataChannel(); dc_src.open();
    const dc_other = new MockDataChannel(); dc_other.open();
    ctxs.ctx.connected_peers.set("src", { pc: new MockPeerConnection(), dc: dc_src });
    ctxs.ctx.connected_peers.set("other", { pc: new MockPeerConnection(), dc: dc_other });
    // hook the real handlers onto our channels
    (ctxs.peer as any)._attach_dc_handlers(dc_src, "src");
    (ctxs.peer as any)._attach_dc_handlers(dc_other, "other");
    return { ...ctxs, dc_src, dc_other };
  }
  const ack = { type: "ACK", message_id: "orig", seeder: { id: "s", name: "orders" } };

  it("verifies, stores-if-for-us, and relays a signed broadcast to the other peers", async () => {
    const { dc_src, dc_other } = await connected_pair();
    const remote = await TorrentIdentity.create();
    const msg = await signed_control(remote, ack);

    dc_src.receive(JSON.stringify(msg));
    await until(() => dc_other.sent.length === 1);
    expect(dc_other.sent_json[0].control_id).toBe(msg.control_id);
  });

  it("drops a replayed control_id (no double relay)", async () => {
    const { dc_src, dc_other } = await connected_pair();
    const msg = await signed_control(await TorrentIdentity.create(), ack);
    dc_src.receive(JSON.stringify(msg));
    await until(() => dc_other.sent.length === 1);
    dc_src.receive(JSON.stringify(msg));
    await settle();
    expect(dc_other.sent).toHaveLength(1);
  });

  it("keeps a message addressed to us (in the store) and does not relay it", async () => {
    const { ctx, dc_src, dc_other } = await connected_pair();
    const msg = await signed_control(await TorrentIdentity.create(), { ...ack, to: LOCAL });
    dc_src.receive(JSON.stringify(msg));
    await until(() => ctx.store.has(msg.control_id));
    expect(dc_other.sent).toHaveLength(0);
  });

  it("relays a message addressed to a third party", async () => {
    const { dc_src, dc_other } = await connected_pair();
    const msg = await signed_control(await TorrentIdentity.create(), { ...ack, to: "someone-else" });
    dc_src.receive(JSON.stringify(msg));
    await until(() => dc_other.sent.length === 1);
  });

  it("ignores messages that claim to be from ourselves", async () => {
    const { ctx, dc_src, dc_other } = await connected_pair();
    const id = await TorrentIdentity.create();
    const msg = await signed_control(id, ack);
    msg.from = LOCAL;
    dc_src.receive(JSON.stringify(msg));
    await settle();
    expect(dc_other.sent).toHaveLength(0);
    expect(ctx.store.has(msg.control_id)).toBe(false);
  });

  it("rejects a tampered message with TorrentError and relays nothing", async () => {
    const { peer, dc_other } = await connected_pair();
    const msg = await signed_control(await TorrentIdentity.create(), ack);
    msg.seeder.name = "tampered";
    await expect((peer as any)._handle_control_message(msg)).rejects.toThrow(TorrentError);
    expect(dc_other.sent).toHaveLength(0);
  });

  it("rejects a message signed by a different key than the one it presents", async () => {
    const { peer } = await connected_pair();
    const signer = await TorrentIdentity.create();
    const impostor = await TorrentIdentity.create();
    const msg = await signed_control(signer, ack);
    msg.artifacts.public_key = (await impostor.export_public_key()) as JsonWebKey;
    await expect((peer as any)._handle_control_message(msg)).rejects.toThrow(/Malformed/);
  });

  it("ignores non-JSON text frames on the data channel without throwing", async () => {
    const { dc_src } = await connected_pair();
    expect(() => dc_src.receive("this is not json")).not.toThrow();
  });
});
