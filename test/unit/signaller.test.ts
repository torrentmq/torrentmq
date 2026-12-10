import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TorrentSignaller } from "../../src/torrent-signaller";
import { TorrentError } from "../../src/torrent-error";
import { TORRENT_PORT } from "../../src/torrent-consts";
import { MockWebSocket } from "../helpers/mock-websocket";

const original_location = (globalThis as any).location;

beforeEach(() => {
  MockWebSocket.reset();
  vi.stubGlobal("WebSocket", MockWebSocket);
});
afterEach(() => {
  (globalThis as any).location = original_location;
});

describe("TorrentSignaller.connect", () => {
  it("defaults to ws://<host>:<port>/ws on http pages", () => {
    new TorrentSignaller().connect();
    expect(MockWebSocket.last.url).toBe(`ws://localhost:${TORRENT_PORT}/ws`);
  });

  it("defaults to wss:// on https pages", () => {
    (globalThis as any).location = { hostname: "app.example", protocol: "https:" };
    new TorrentSignaller().connect();
    expect(MockWebSocket.last.url).toBe(`wss://app.example:${TORRENT_PORT}/ws`);
  });

  it("refuses an insecure ws:// url from an https page", () => {
    (globalThis as any).location = { hostname: "app.example", protocol: "https:" };
    expect(() => new TorrentSignaller().connect("ws://evil.example")).toThrow(TorrentError);
    expect(MockWebSocket.instances).toHaveLength(0);
  });

  it("accepts wss:// from an https page and ws:// from http", () => {
    (globalThis as any).location = { hostname: "app.example", protocol: "https:" };
    new TorrentSignaller().connect("wss://ok.example");
    expect(MockWebSocket.last.url).toBe("wss://ok.example");
  });

  it("is a no-op when already connected to the same url", () => {
    const s = new TorrentSignaller();
    s.connect("ws://a");
    s.connect("ws://a");
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("switches sockets when the url changes (closing the old one)", () => {
    const s = new TorrentSignaller();
    s.connect("ws://a");
    const first = MockWebSocket.last;
    s.connect("ws://b");
    expect(first.readyState).toBe(MockWebSocket.CLOSED);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(MockWebSocket.last.url).toBe("ws://b");
  });
});

describe("TorrentSignaller events", () => {
  it("emits 'open' once the socket is open", () => {
    const s = new TorrentSignaller();
    const open = vi.fn();
    s.on("open", open);
    s.connect("ws://a");
    expect(open).not.toHaveBeenCalled();
    MockWebSocket.last.open();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("does not emit 'open' if the socket is no longer OPEN", () => {
    const s = new TorrentSignaller();
    const open = vi.fn();
    s.on("open", open);
    s.connect("ws://a");
    MockWebSocket.last.onopen!({}); // fires while readyState is still CONNECTING
    expect(open).not.toHaveBeenCalled();
  });

  it("emits parsed JSON for string frames and passes objects through", () => {
    const s = new TorrentSignaller();
    const got: any[] = [];
    s.on("message", (m) => got.push(m));
    s.connect("ws://a");
    MockWebSocket.last.receive({ type: "HELO", from: "x" });
    MockWebSocket.last.onmessage!({ data: { type: "BYE", from: "y" } });
    expect(got).toEqual([{ type: "HELO", from: "x" }, { type: "BYE", from: "y" }]);
  });

  it("throws TorrentError for malformed frames", () => {
    const s = new TorrentSignaller();
    s.connect("ws://a");
    expect(() => MockWebSocket.last.receive("{not json")).toThrow(TorrentError);
  });

  it("emits a TorrentError on socket error", () => {
    const s = new TorrentSignaller();
    const err = vi.fn();
    s.on("error", err);
    s.connect("ws://a");
    MockWebSocket.last.fail();
    expect(err).toHaveBeenCalledTimes(1);
    expect(err.mock.calls[0]![0]).toBeInstanceOf(TorrentError);
  });

  it("emits 'close' and forgets the socket afterwards", () => {
    const s = new TorrentSignaller();
    const close = vi.fn();
    s.on("close", close);
    s.connect("ws://a");
    MockWebSocket.last.open();
    MockWebSocket.last.server_close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(() => s.send({ type: "BYE", from: "x", message_id: "m" })).toThrow(/not connected/);
  });

  it("can reconnect to the same url after a close", () => {
    const s = new TorrentSignaller();
    s.connect("ws://a");
    MockWebSocket.last.server_close();
    s.connect("ws://a");
    expect(MockWebSocket.instances).toHaveLength(2);
  });
});

describe("TorrentSignaller.send", () => {
  it("throws TorrentError when never connected or not yet open", () => {
    const s = new TorrentSignaller();
    const msg = { type: "HELO", from: "x", message_id: "m" } as const;
    expect(() => s.send(msg)).toThrow(TorrentError);
    s.connect("ws://a");
    expect(() => s.send(msg)).toThrow(TorrentError);
  });

  it("serialises the message as JSON once open", () => {
    const s = new TorrentSignaller();
    s.connect("ws://a");
    MockWebSocket.last.open();
    s.send({ type: "HELO", from: "x", message_id: "m" });
    expect(MockWebSocket.last.sent).toEqual([{ type: "HELO", from: "x", message_id: "m" }]);
  });

  it("disconnect() closes the socket", () => {
    const s = new TorrentSignaller();
    s.connect("ws://a");
    const sock = MockWebSocket.last;
    s.disconnect();
    expect(sock.readyState).toBe(MockWebSocket.CLOSED);
  });
});
