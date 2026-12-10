/**
 * Two TorrentPeers connected by REAL WebRTC (via @roamhq/wrtc) over loopback,
 * with an in-memory signalling hub in place of the websocket server.
 * Real timers: the full-stack test needs ~16s because leader election is 10s + one 5s pulse.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { TorrentPeer } from "../../src/torrent-peer";
import { HubSocket } from "../helpers/hub-websocket";
import { until } from "../helpers/async";

let wrtc: any;
try {
  wrtc = (await import("@roamhq/wrtc")).default;
} catch {
  wrtc = undefined;
}

/**
 * The library calls the parameterless `pc.setLocalDescription()` (implicit offer/answer, "perfect negotiation").
 * Browsers support it; the wrtc native module does not, so we add it here to behave like a browser.
 */
function browser_like(Base: any) {
  return class extends Base {
    async setLocalDescription(desc?: any) {
      if (desc) return super.setLocalDescription(desc);
      const d = this.signalingState === "have-remote-offer" ? await this.createAnswer() : await this.createOffer();
      return super.setLocalDescription(d);
    }
  };
}

async function make_peer() {
  const peer = new TorrentPeer({ server_url: "ws://hub" });
  const ws = HubSocket.last;
  const ctx = (peer as any).ctx;
  await until(() => ctx.identifier, { label: "identity" });
  ws.id = ctx.identifier;
  return { peer, ws, ctx };
}

describe.skipIf(!wrtc)("TorrentPeer over real WebRTC", () => {
  const peers: any[] = [];

  beforeEach(() => {
    HubSocket.reset();
    vi.stubGlobal("WebSocket", HubSocket);
    vi.stubGlobal("RTCPeerConnection", browser_like(wrtc.RTCPeerConnection));
  });
  afterEach(() => {
    for (const p of peers.splice(0))
      for (const [, e] of p.ctx.connected_peers) {
        try {
          e.dc?.close();
          e.pc.close();
        } catch {}
      }
  });

  async function connected_pair() {
    const a = await make_peer();
    const b = await make_peer();
    peers.push(a, b);
    a.ws.open();
    b.ws.open(); // b's HELO reaches a → discovery → offer/answer → data channel
    const open = (x: any, y: any) => () => x.ctx.connected_peers.get(y.ctx.identifier)?.dc?.readyState === "open";
    await until(open(a, b), { timeout: 15_000, label: "a→b data channel open" });
    await until(open(b, a), { timeout: 15_000, label: "b→a data channel open" });
    return { a, b };
  }

  it("discovers each other via HELO and opens a data channel in both directions", async () => {
    const { a, b } = await connected_pair();
    expect(a.ctx.connected_peers.size).toBe(1);
    expect(b.ctx.connected_peers.size).toBe(1);
  }, 30_000);

  it("delivers a signed control message to the addressee, which verifies and stores it", async () => {
    const { a, b } = await connected_pair();
    const received: any[] = [];
    b.ctx.store.on("set", (m: any) => received.push(m));

    await a.ctx.publish({
      type: "ACK",
      to: b.ctx.identifier,
      message_id: "m-1",
      seeder: { id: "s", name: "orders" },
    });

    await until(() => received.find((m) => m.type === "ACK"), { timeout: 10_000, label: "ACK received" });
    const ack = received.find((m) => m.type === "ACK");
    expect(ack).toMatchObject({ from: a.ctx.identifier, to: b.ctx.identifier, message_id: "m-1" });
  }, 40_000);

  it("rejects a message with a forged signature without storing or relaying it", async () => {
    const { a, b } = await connected_pair();
    const received: any[] = [];
    b.ctx.store.on("set", (m: any) => received.push(m));
    // The library does not catch rejections from _handle_control_message (it surfaces as an
    // unhandledRejection today), so capture them here to assert on them.
    const rejections: any[] = [];
    const original = b.peer._handle_control_message.bind(b.peer);
    b.peer._handle_control_message = (m: any) => original(m).catch((e: any) => void rejections.push(e));

    const dc = a.ctx.connected_peers.get(b.ctx.identifier).dc as RTCDataChannel;
    dc.send(
      JSON.stringify({
        control_id: "forged-1",
        from: "someone-else",
        to: b.ctx.identifier,
        type: "ACK",
        message_id: "x",
        seeder: { id: "s", name: "n" },
        artifacts: { public_key: (await a.ctx.identity.export_public_key()), signature: "AAAA", timestamp: 1 },
      }),
    );
    // follow with a genuine message so we know the channel has drained
    await a.ctx.publish({ type: "ACK", to: b.ctx.identifier, message_id: "genuine", seeder: { id: "s", name: "n" } });
    await until(() => received.find((m) => m.message_id === "genuine"), { timeout: 10_000 });
    expect(received.find((m) => m.control_id === "forged-1")).toBeUndefined();
    expect(rejections).toHaveLength(1);
    expect(rejections[0].name).toBe("TorrentError");
    expect(rejections[0].message).toMatch(/Malformed/);
  }, 40_000);

  it("removes the peer when the remote side closes the connection", async () => {
    const { a, b } = await connected_pair();
    b.ctx.connected_peers.get(a.ctx.identifier).pc.close();
    await until(() => a.ctx.connected_peers.size === 0, { timeout: 20_000, label: "a notices disconnect" });
  }, 40_000);

  it("full stack: elects a root, exchanges the swarm key and delivers an encrypted message", async () => {
    const { a, b } = await connected_pair();
    const sa = a.peer.seeder("orders", { type: "fanout" });
    const sb = b.peer.seeder("orders", { type: "fanout" });
    const fb = sb.furrow("q");
    const got: any[] = [];
    fb.plant((m: any) => got.push(m.body));

    // election (10s) + first pulse (5s) + key exchange
    const ca = (sa as any).ctx, cb = (sb as any).ctx;
    await until(
      () =>
        [ca.mode, cb.mode].sort().join() === "ROOT,SHADOW" &&
        Buffer.from(ca.swarm_keys[0]).equals(Buffer.from(cb.swarm_keys[0])),
      { timeout: 30_000, label: "seeders converge" },
    );

    await sa.send({ hello: "over real webrtc" });
    await until(() => got.length === 1, { timeout: 10_000, label: "message delivered" });
    expect(got[0]).toEqual({ hello: "over real webrtc" });
  }, 60_000);
});
