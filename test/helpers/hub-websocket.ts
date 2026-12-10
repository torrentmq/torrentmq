/**
 * In-memory stand-in for the signalling server. Messages with a `to` go to that peer,
 * everything else is broadcast to every other open socket. Delivery is async like a real network.
 */
export class HubSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static sockets: HubSocket[] = [];
  static reset() {
    HubSocket.sockets = [];
  }
  static get last() {
    return HubSocket.sockets[HubSocket.sockets.length - 1]!;
  }

  url: string;
  id?: string;
  readyState = 0;
  onopen: ((e: any) => void) | null = null;
  onmessage: ((e: any) => void) | null = null;
  onclose: ((e: any) => void) | null = null;
  onerror: ((e: any) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    HubSocket.sockets.push(this);
  }

  open() {
    this.readyState = HubSocket.OPEN;
    this.onopen?.({});
  }

  send(data: string) {
    if (this.readyState !== HubSocket.OPEN) throw new Error("not open");
    const msg = JSON.parse(data);
    for (const s of HubSocket.sockets)
      if (s !== this && s.readyState === HubSocket.OPEN && (!msg.to || s.id === msg.to))
        setTimeout(() => s.onmessage?.({ data }), 1);
  }

  close() {
    this.readyState = HubSocket.CLOSED;
    this.onclose?.({});
  }
}
