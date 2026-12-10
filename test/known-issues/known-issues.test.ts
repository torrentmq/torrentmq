/**
 * Each test here encodes the behaviour the code SHOULD have and is marked `it.fails`
 * because it currently does not. They keep the suite green today and turn red
 * ("expected to fail but passed") the moment a bug is fixed — at which point just
 * change `it.fails` to `it`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TorrentUtils } from "../../src/torrent-utils";
import { TorrentEmitter } from "../../src/torrent-emitter";
import { TorrentPeer } from "../../src/torrent-peer";
import { MockWebSocket } from "../helpers/mock-websocket";
import { MockPeerConnection } from "../helpers/mock-rtc";
import {
  make_rig,
  converge,
  seeders_converged,
  furrows_converged,
} from "../helpers/pubsub-rig";
import { fake_timers, until, settle } from "../helpers/async";

beforeEach(() => fake_timers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("TorrentUtils", () => {
  it.fails(
    "decrypt() returns null (not a rejection) for the wrong key — `return` without `await` escapes the try/catch",
    async () => {
      const k1 = await TorrentUtils.generate_swarm_key();
      const k2 = await TorrentUtils.generate_swarm_key();
      const enc = await TorrentUtils.encrypt(
        new Uint8Array([1, 2, 3]).buffer,
        k1,
      );
      await expect(TorrentUtils.decrypt(enc, k2)).resolves.toBeNull();
    },
  );

  it.fails("is_message_params recognises params that only carry `ttl`", () => {
    expect(TorrentUtils.is_message_params({ ttl: 5 })).toBe(true);
  });

  it.fails(
    "from_array_buffer only instantiates real typed-array constructors",
    () => {
      const evil = new TextEncoder().encode(
        JSON.stringify({ t: "typed", c: "Function", v: [], id: 0 }),
      ).buffer;
      expect(() => TorrentUtils.from_array_buffer(evil)).toThrow();
    },
  );

  it.fails("to_array_buffer round-trips BigInt64Array", () => {
    const v = new BigInt64Array([1n, 2n]);
    expect(
      TorrentUtils.from_array_buffer(TorrentUtils.to_array_buffer(v)),
    ).toEqual(v);
  });

  it.fails("to_array_buffer round-trips DataView", () => {
    const v = new DataView(new Uint8Array([1, 2, 3, 4]).buffer);
    const out = TorrentUtils.from_array_buffer<DataView>(
      TorrentUtils.to_array_buffer(v),
    );
    expect(out).toBeInstanceOf(DataView);
  });
});

describe("TorrentEmitter", () => {
  it.fails(
    "a throwing listener does not prevent later listeners from running",
    () => {
      class E extends TorrentEmitter<"x"> {
        fire() {
          this.emit("x");
        }
      }
      const e = new E();
      const later = vi.fn();
      e.on("x", () => {
        throw new Error("boom");
      });
      e.on("x", later);
      try {
        e.fire();
      } catch {}
      expect(later).toHaveBeenCalled();
    },
  );
});

describe("TorrentPeer", () => {
  it.fails(
    "a signalling-socket close does not throw (the BYE it tries to send has no open socket)",
    async () => {
      MockWebSocket.reset();
      vi.stubGlobal("WebSocket", MockWebSocket);
      vi.stubGlobal("RTCPeerConnection", MockPeerConnection);
      const peer = new TorrentPeer({ server_url: "ws://test" });
      const ws = MockWebSocket.last;
      await until(() => (peer as any).ctx.identifier);
      ws.open();
      expect(() => ws.server_close()).not.toThrow();
    },
  );
});

describe("pub/sub semantics", () => {
  it.fails(
    "furrow followers accept the root's EPH_KEY_EXCHANGE (compares msg.to with the peer id, not the seeder id)",
    async () => {
      const rig = await make_rig({ type: "fanout" });
      await vi.advanceTimersByTimeAsync(15_000);
      await until(() => seeders_converged(rig), { label: "seeders" }); // the seeder-level exchange works…
      await until(() => furrows_converged(rig), {
        timeout: 500,
        label: "furrows",
      }); // …the furrow-level one never completes
    },
  );

  it.fails(
    "a received message keeps the sender's message_id (so ACKs reference the right message)",
    async () => {
      const rig = await make_rig({ type: "fanout" });
      const got: any[] = [];
      rig.fA.plant((m) => got.push(m));
      await converge(rig);
      await rig.fB.send("x");
      await until(() => got.length === 1);
      const sent_id =
        rig.B.of_type("PUBLISH").at(-1).message.properties.message_id;
      expect(got[0].properties.message_id).toBe(sent_id);
    },
  );

  it.fails(
    "a received message keeps the sender's routing_key and headers",
    async () => {
      const rig = await make_rig({ type: "direct" }, { routing_keys: ["k"] });
      const got: any[] = [];
      rig.fA.plant((m) => got.push(m));
      await converge(rig);
      await rig.fB.send("x", { routing_key: "k" });
      await until(() => got.length === 1);
      expect(got[0].properties.routing_key).toBe("k");
    },
  );

  it.fails(
    "on_ack is invoked on the sender when the receiver acks",
    async () => {
      const rig = await make_rig({ type: "fanout" });
      const got: any[] = [];
      rig.fA.plant((m) => got.push(m));
      await converge(rig);
      const on_ack = vi.fn();
      await rig.fB.send("x", { on_ack, routing_key: undefined } as any);
      await until(() => got.length === 1);
      got[0].ack();
      await settle();
      expect(on_ack).toHaveBeenCalled();
    },
  );

  it.fails(
    "messages queued before the swarm key has converged are still delivered",
    async () => {
      const rig = await make_rig({ type: "fanout" });
      const got: any[] = [];
      rig.fA.plant((m) => got.push(m.body));
      await rig.fB.send("early"); // queued while WAITING
      await converge(rig);
      await settle();
      expect(got).toEqual(["early"]);
    },
  );

  it.fails(
    "furrow election tie-break compares furrow ids with furrow ids (not seeder ids) so exactly one root emerges",
    async () => {
      // seeder A < seeder B, furrow A < furrow B, but the furrow comparison uses
      // msg.seeder.id vs current.root(=furrow id), so *both* furrows consider themselves the winner.
      const rig = await make_rig(
        { type: "fanout" },
        {},
        {},
        { sA: "a-s", sB: "b-s", fA: "a-e", fB: "a-f" },
      );
      await vi.advanceTimersByTimeAsync(60_000);
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      expect([rig.ctx.fA.mode, rig.ctx.fB.mode].sort()).toEqual([
        "ROOT",
        "SHADOW",
      ]);
    },
  );
});
