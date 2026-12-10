import { vi } from "vitest";

export class MockDataChannel {
  readyState: "connecting" | "open" | "closing" | "closed" = "connecting";
  sent: string[] = [];
  onmessage: ((ev: { data: any }) => void) | null = null;
  onclose: (() => void) | null = null;
  onopen: (() => void) | null = null;
  constructor(public label = "dc") {}

  send = vi.fn((data: string) => {
    if (this.readyState !== "open") throw new Error("InvalidStateError");
    this.sent.push(data);
  });
  close = vi.fn(() => {
    this.readyState = "closed";
    this.onclose?.();
  });

  // --- test controls
  open() {
    this.readyState = "open";
    this.onopen?.();
  }
  receive(data: unknown) {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
  }
  /** parsed JSON of everything sent */
  get sent_json(): any[] {
    return this.sent.map((s) => JSON.parse(s));
  }
}

/** Minimal RTCPeerConnection with a real-ish signalingState machine. */
export class MockPeerConnection {
  static instances: MockPeerConnection[] = [];
  static reset() {
    MockPeerConnection.instances = [];
  }

  signalingState: string = "stable";
  connectionState: string = "new";
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  channels: MockDataChannel[] = [];
  ondatachannel: ((ev: { channel: any }) => void) | null = null;
  onicecandidate: ((ev: { candidate: any }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;

  constructor() {
    MockPeerConnection.instances.push(this);
  }

  createDataChannel = vi.fn((label: string) => {
    const dc = new MockDataChannel(label);
    this.channels.push(dc);
    return dc;
  });

  async setLocalDescription(desc?: { type: string; sdp?: string }) {
    if (desc?.type === "rollback") {
      this.signalingState = "stable";
      this.localDescription = null;
      return;
    }
    const type =
      desc?.type ?? (this.signalingState === "have-remote-offer" ? "answer" : "offer");
    this.localDescription = { type, sdp: desc?.sdp ?? `mock-${type}-sdp` };
    this.signalingState = type === "offer" ? "have-local-offer" : "stable";
  }

  async setRemoteDescription(desc: { type: string; sdp: string }) {
    this.remoteDescription = desc;
    this.signalingState = desc.type === "offer" ? "have-remote-offer" : "stable";
  }

  createAnswer = vi.fn(async () => ({ type: "answer", sdp: "mock-answer-sdp" }));
  addIceCandidate = vi.fn(async (_c: unknown) => {});
  getStats = vi.fn(async () => new Map<string, any>());
  close = vi.fn(() => {
    this.connectionState = "closed";
  });

  // --- test controls
  set_connection_state(state: string) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
  /** Simulate the remote side opening a data channel to us. */
  remote_opens_channel(label = "torrent-proto-channel") {
    const dc = new MockDataChannel(label);
    dc.open();
    this.ondatachannel?.({ channel: dc });
    return dc;
  }
}
