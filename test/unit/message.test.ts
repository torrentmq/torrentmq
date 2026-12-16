import { describe, it, expect, vi } from "vitest";
import { TorrentMessage } from "../../src/torrent-message";
import { TorrentSeederContext } from "../../src/contexts/torrent-seeder-context";
import { TorrentFurrowContext } from "../../src/contexts/torrent-furrow-context";
import package_json from "../../package.json" with { type: "json" };

const ctx = {} as any;

describe("TorrentMessage construction", () => {
  it("fills in default headers and properties", () => {
    const m = new TorrentMessage({
      ctx,
      body: "hello",
      params: { routing_key: "rk", ttl: 30 }
    });
    expect(m.body).toBe("hello");
    expect(m.properties).toMatchObject({
      routing_key: "rk",
      ttl: 30,
      content_type: "string",
      body_size: 5,
      headers: {
        hop_count: 0,
        source: undefined, // there is no actual ctx hence expect undefined
        retry_count: 0,
        re_delivered: false,
        schema_version: package_json.version,
      },
    });
  });

  it("generates a 8-32 char message_id that is unique per message", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const id = new TorrentMessage({ctx, body: null}).properties.message_id!;
      expect(id.length).toBeGreaterThanOrEqual(8);
      expect(id.length).toBeLessThanOrEqual(32);
      ids.add(id);
    }
    expect(ids.size).toBe(500);
  });

  it.each([
    ["string", "x", "string", 1],
    ["number", 7, "number", 1],
    ["boolean", true, "boolean", 4],
    ["object", { a: 1 }, "object", 7],
    ["Uint8Array", new Uint8Array(3), "object", 3],
    ["null", null, "object", 0], // typeof null === "object"
  ])("content_type/body_size for %s", (_n, body, type, size) => {
    const m = new TorrentMessage({ ctx, body: body as any});
    expect(m.properties.content_type).toBe(type);
    expect(m.properties.body_size).toBe(size);
  });

  it("keeps the on_ack callback", () => {
    const on_ack = vi.fn();
    expect(new TorrentMessage({ ctx, body: "x", params: { on_ack } }).on_ack).toBe(on_ack);
  });

  it("works without params", () => {
    const m = new TorrentMessage({ ctx, body: 1 });
    expect(m.properties.headers?.source).toBeUndefined();
    expect(m.properties.routing_key).toBeUndefined();
  });
});

describe("TorrentMessage.ack()", () => {
  it("from a seeder context publishes an ACK carrying the seeder identity", () => {
    const publish = vi.fn();
    const seeder_ctx = Object.assign(
      Object.create(TorrentSeederContext.prototype),
      {
        _identifier: "seeder-id",
        name: "orders",
        ctx: { publish },
      },
    );
    const m = new TorrentMessage({ ctx: seeder_ctx, body: "x" });
    m.ack();
    expect(publish).toHaveBeenCalledWith({
      type: "ACK",
      message_id: m.properties.message_id,
      seeder: { id: "seeder-id", name: "orders" },
    });
  });

  it("from a furrow context publishes an ACK carrying seeder and furrow identity", () => {
    const publish = vi.fn();
    const seeder_ctx = {
      identifier: "seeder-id",
      name: "orders",
      ctx: { publish },
    };
    const furrow_ctx = Object.assign(
      Object.create(TorrentFurrowContext.prototype),
      {
        _identifier: "furrow-id",
        name: "q1",
        ctx: seeder_ctx,
      },
    );
    const m = new TorrentMessage({ ctx: furrow_ctx, body: "x" });
    m.ack();
    expect(publish).toHaveBeenCalledWith({
      type: "ACK",
      message_id: m.properties.message_id,
      seeder: { id: "seeder-id", name: "orders" },
      furrow: { id: "furrow-id", name: "q1" },
    });
  });
});
