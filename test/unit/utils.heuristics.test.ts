import { describe, it, expect } from "vitest";
import { TorrentUtils } from "../../src/torrent-utils";

const fake_pc = (reports: any[]) =>
  ({ getStats: async () => new Map(reports.map((r, i) => [String(i), r])) }) as unknown as RTCPeerConnection;
const pair = (rtt: number, aob = 1_000_000) => ({
  type: "candidate-pair",
  state: "succeeded",
  currentRoundTripTime: rtt,
  availableOutgoingBitrate: aob,
});

describe("_ema_distance", () => {
  it("blends the new cost into the previous distance (alpha defaults to 0.1)", () => {
    expect(TorrentUtils._ema_distance(0, 100)).toBeCloseTo(10);
    expect(TorrentUtils._ema_distance(10, 100)).toBeCloseTo(19);
    expect(TorrentUtils._ema_distance(50, 100, 0.5)).toBeCloseTo(75);
  });
  it("converges toward a constant cost", () => {
    let d = 0;
    for (let i = 0; i < 200; i++) d = TorrentUtils._ema_distance(d, 40);
    expect(d).toBeCloseTo(40, 3);
  });
});

describe("_get_connection_cost", () => {
  it("derives cost from rtt, loss, jitter and bitrate", async () => {
    const r = await TorrentUtils._get_connection_cost(fake_pc([pair(0.05)]));
    expect(r.rtt).toBe(0.05);
    expect(r.plr).toBe(0);
    expect(r.cost).toBeCloseTo(0.05 * 1000 + 1 / (1_000_000 + 1), 6);
    expect(r.quality).toBe("EXCELLENT");
  });

  it("ignores candidate pairs that have not succeeded", async () => {
    const r = await TorrentUtils._get_connection_cost(
      fake_pc([{ ...pair(9), state: "in-progress" }]),
    );
    expect(r.rtt).toBe(0);
  });

  it("takes the worse of inbound/outbound packet-loss ratios", async () => {
    const r = await TorrentUtils._get_connection_cost(
      fake_pc([
        pair(0.01),
        { type: "outbound-rtp", packetsSent: 90, packetsLost: 10 }, // 0.10
        { type: "inbound-rtp", packetsReceived: 99, packetsLost: 1 }, // 0.01
      ]),
    );
    expect(r.plr).toBeCloseTo(0.1);
    expect(r.cost).toBeGreaterThan(0.01 * 1000 + 0.1 * 5000 - 1);
  });

  it("is all zeros / EXCELLENT for a data-channel-only connection with no RTP stats", async () => {
    const r = await TorrentUtils._get_connection_cost(fake_pc([]));
    expect(r).toMatchObject({ rtt: 0, plr: 0, jitter: 0, aob: 0, quality: "EXCELLENT" });
  });

  it.each([
    [0.05, "EXCELLENT"],
    [0.1, "GOOD"],
    [0.3, "FAIR"],
    [1.0, "POOR"],
    [2.0, "BAD"],
  ])("rtt %fs → %s", async (rtt, quality) => {
    expect((await TorrentUtils._get_connection_cost(fake_pc([pair(rtt)]))).quality).toBe(quality);
  });

  it("jitter and loss can degrade quality independently of rtt", async () => {
    const jittery = await TorrentUtils._get_connection_cost(
      fake_pc([pair(0.01), { type: "inbound-rtp", jitter: 0.2 }]),
    );
    expect(jittery.quality).toBe("BAD");
    const lossy = await TorrentUtils._get_connection_cost(
      fake_pc([pair(0.01), { type: "outbound-rtp", packetsSent: 90, packetsLost: 10 }]),
    );
    expect(lossy.quality).toBe("POOR");
  });

  it("falls through to DEAD only for non-comparable metrics (NaN)", async () => {
    expect((await TorrentUtils._get_connection_cost(fake_pc([pair(NaN)]))).quality).toBe("DEAD");
  });
});

describe("calculate_timeout", () => {
  const peers = (...stats: any[]) => new Map(stats.map((s, i) => [`p${i}`, { pc: {} as any, stats: s }]));

  it("is 5s when there are no peers or no stats yet", () => {
    expect(TorrentUtils.calculate_timeout(new Map())).toBe(5_000);
    expect(TorrentUtils.calculate_timeout(new Map([["p", { pc: {} as any }]]))).toBe(5_000);
  });

  it("uses defaults for missing stat fields (rtt 500, aob floor → 5s)", () => {
    // 500 * 1 * 1 * 1 / max(sqrt(1e-6), 0.1) = 5000
    expect(TorrentUtils.calculate_timeout(peers({}))).toBe(5_000);
  });

  it("clamps to [100ms, 10s]", () => {
    expect(TorrentUtils.calculate_timeout(peers({ rtt: 1, aob: 100_000_000, cost: 0, distance: 0 }))).toBe(100);
    expect(TorrentUtils.calculate_timeout(peers({ rtt: 5_000, aob: 1 }))).toBe(10_000);
  });

  it("grows with loss, distance and cost", () => {
    const base = { rtt: 200, aob: 1_000_000 };
    const t0 = TorrentUtils.calculate_timeout(peers(base));
    expect(TorrentUtils.calculate_timeout(peers({ ...base, plr: 0.2 }))).toBeGreaterThan(t0);
    expect(TorrentUtils.calculate_timeout(peers({ ...base, distance: 100 }))).toBeGreaterThan(t0);
    expect(TorrentUtils.calculate_timeout(peers({ ...base, cost: 1 }))).toBeGreaterThan(t0);
  });

  it("averages the per-peer windows", () => {
    const one = (rtt: number) => ({ rtt, aob: 1_000_000 });
    const a = TorrentUtils.calculate_timeout(peers(one(200)));
    const b = TorrentUtils.calculate_timeout(peers(one(400)));
    expect(TorrentUtils.calculate_timeout(peers(one(200), one(400)))).toBeCloseTo((a + b) / 2);
  });
});
