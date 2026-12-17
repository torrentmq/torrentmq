import { TorrentUtils } from "./torrent-utils";
import { TorrentSignaller } from "./torrent-signaller";
import { TorrentError } from "./torrent-error";
import type {
  TorrentSignalMessage,
  TorrentWebSocketUrl,
  TorrentPeerEntry,
  TorrentControlMessage,
  TorrentPeerOptions,
  TorrentSeederParams,
} from "./torrent-types";
import { TorrentSeeder } from "./torrent-seeder";
import { TorrentPeerContext } from "./contexts/torrent-peer-context";

export class TorrentPeer {
  private signaller: TorrentSignaller;
  protected _connected: boolean = false;
  private readonly options: TorrentPeerOptions;

  protected ctx: TorrentPeerContext;
  protected seeders: Map<string, TorrentSeeder> = new Map();

  constructor({
    store_size = 1024,
    pending_acks_size,
    min_cluster_size = 4,
    max_cluster_size = 8,
    stats_refresh_interval = 60000,
    partition_heal_interval = 600_000,
    server_url,
  }: TorrentPeerOptions & {
    server_url?: TorrentWebSocketUrl;
    store_size?: number;
    pending_acks_size?: number;
  } = {}) {
    this.options = {
      min_cluster_size,
      max_cluster_size,
      stats_refresh_interval,
      partition_heal_interval,
    };
    this.ctx = new TorrentPeerContext({ store_size, pending_acks_size });
    this.signaller = new TorrentSignaller();

    this.signaller.connect(server_url);
    this.signaller.on({
      open: () => {
        this._connected = true;
        this.signaller.send({
          message_id: TorrentUtils.random_string(),
          type: "HELO",
          from: this.ctx.identifier,
        });
      },
      close: () => {
        // well ain't this dumb as shit
        // how is this supposed to send... i'm ded
        this.signaller.send({
          message_id: TorrentUtils.random_string(),
          type: "BYE",
          from: this.ctx.identifier,
        });
      },
      message: (m: TorrentSignalMessage) => {
        this._handle_signal_message(m);
      },
    });

    setInterval(() => {
      this.ctx.connected_peers.forEach((p) =>
        TorrentUtils._get_connection_cost(p.pc).then(
          (res) =>
            (p.stats = {
              cost: res.cost,
              quality: res.quality,
              rtt: res.rtt,
              plr: res.plr,
              jitter: res.jitter,
              aob: res.aob,
              distance: TorrentUtils._ema_distance(
                p.stats?.distance ?? 0,
                res.cost,
              ),
            }),
        ),
      );
    }, stats_refresh_interval);

    setInterval(() => {
      if (this.ctx.connected_peers.size >= this.options.max_cluster_size!)
        return;
      if (this.ctx.connected_peers.size < this.options.min_cluster_size!)
        // request YOYO from signaller or reconnect to random known peer
        this.signaller.send({
          message_id: TorrentUtils.random_string(),
          type: "YOYO",
          from: this.ctx.identifier,
        });
    }, this.options.partition_heal_interval);
  }

  get identifier(): string {
    return this.ctx.identifier;
  }

  get connected(): boolean {
    return this ._connected
  }

  seeder(
    arg1?: string | TorrentSeederParams,
    arg2?: string | TorrentSeederParams,
  ) {
    if (!this._connected)
      throw new TorrentError("You must connect to an RTC client");
    let name: string | undefined;
    let options: TorrentSeederParams | undefined;

    for (const arg of [arg1, arg2]) {
      if (typeof arg === "string") name = arg;
      else if (arg) options = arg;
    }

    if (name) {
      const existing = this.seeders.get(name);
      if (existing) return existing;
    }

    const seeder = new TorrentSeeder(this.ctx, name, options);
    this.seeders.set(seeder.name, seeder);

    return seeder;
  }

  private _handle_signal_message(msg: TorrentSignalMessage) {
    if (msg.from === this.ctx.identifier) return;
    if (this.ctx.store.has(msg.message_id)) return;

    switch (msg.type) {
      case "HELO":
        return this._handle_helo(msg);
      case "HIHI":
        return this._handle_hihi(msg);
      case "YOYO":
        return this._handle_yoyo(msg);

      case "OFFER":
        return this._handle_offer(msg);
      case "ANSWER":
        return this._handle_answer(msg);
      case "ICE":
        return this._handle_ice(msg);

      default:
        // ignore unknown or control messages coming over websocket
        this.ctx.store.set(msg.message_id, msg);
        return;
    }
  }

  private _handle_helo(msg: Extract<TorrentSignalMessage, { type: "HELO" }>) {
    // HELO auto-discovery: when a peer broadcasts HELO we start initiating a connection to them
    // if we already have a connection to them, ignore
    if (this.ctx.connected_peers.has(msg.from)) return;
    if (this.ctx.connected_peers.size >= this.options.max_cluster_size!) return;

    // create pc + dc and send OFFER
    this._initiate_connection_to_peer(msg.from);
    // they might not have discovered this peer so say "HIHI"
    this.signaller.send({
      message_id: TorrentUtils.random_string(),
      type: "HIHI",
      from: this.ctx.identifier,
      to: msg.from,
    });
  }

  private _handle_hihi(msg: Extract<TorrentSignalMessage, { type: "HIHI" }>) {
    if (this.ctx.connected_peers.has(msg.from)) return;
    if (this.ctx.connected_peers.size >= this.options.max_cluster_size!) return;
    this._initiate_connection_to_peer(msg.from);
  }

  private async _handle_yoyo(
    msg: Extract<TorrentSignalMessage, { type: "YOYO" }>,
  ) {
    const target_id = msg.to ?? msg.from;
    if (this.ctx.connected_peers.has(target_id)) return;

    if (this.ctx.connected_peers.size >= this.options.max_cluster_size!) return;
    // this should exict only when
    // some sort of connection is being made and not before that
    // this was previously in the
    // logic for sending a "YOYO" message smh
    this._evict_worst_peer();
    // only evict when "healing"
    // ik this is optimisation and not "healing" but fuck it we ball

    this._initiate_connection_to_peer(target_id);
    if (msg.to) return;
    // they might not have discovered this peer so say "YOYO"
    this.signaller.send({
      message_id: TorrentUtils.random_string(),
      type: "YOYO",
      from: this.ctx.identifier,
      to: msg.from,
    });
  }

  private async _handle_offer(
    msg: Extract<TorrentSignalMessage, { type: "OFFER" }>,
  ) {
    if (msg.to !== this.ctx.identifier) return; // reject if offer not to us

    try {
      const entry = this._create_peer_connection(msg.from);
      const pc: RTCPeerConnection = entry.pc;
      const is_polite = this.ctx.identifier.localeCompare(msg.from) < 0;

      if (pc.signalingState !== "stable") {
        if (!is_polite) return;
        await pc.setLocalDescription({ type: "rollback" });
        await pc.setRemoteDescription(msg.sdp);
        // await this._flush_ice_candidates(entry);
      } else {
        await pc.setRemoteDescription(msg.sdp);
      }

      if (pc.signalingState !== "have-remote-offer") return;

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      // send answer back
      this.signaller.send({
        message_id: TorrentUtils.random_string(),
        type: "ANSWER",
        from: this.ctx.identifier,
        to: msg.from,
        sdp: pc.localDescription as RTCSessionDescription,
      });
    } catch (e) {}
  }

  private async _handle_answer(
    msg: Extract<TorrentSignalMessage, { type: "ANSWER" }>,
  ) {
    const entry = this.ctx.connected_peers.get(msg.from);
    if (!entry) return;

    const pc: RTCPeerConnection = entry.pc;

    if (pc.signalingState === "stable") return;

    try {
      if (pc.signalingState === "have-local-offer")
        await pc.setRemoteDescription(msg.sdp);

      // await this._flush_ice_candidates(entry);
    } catch (e) {}
  }

  private async _handle_ice(
    msg: Extract<TorrentSignalMessage, { type: "ICE" }>,
  ) {
    const entry = this.ctx.connected_peers.get(msg.from);
    if (!entry) return;

    const pc: RTCPeerConnection = entry.pc;

    try {
      const { candidate } = msg;
      await pc.addIceCandidate(candidate);
    } catch (e) {}
  }

  private async _initiate_connection_to_peer(peer_id: string) {
    // deterministic tie-break
    const is_polite = this.ctx.identifier.localeCompare(peer_id) < 0;

    const entry = this._create_peer_connection(peer_id, is_polite);
    const pc: RTCPeerConnection = entry.pc;

    if (!is_polite) return;

    // set making offer flag and create offer
    try {
      // entry.making_offer = true;
      await pc.setLocalDescription();

      this.signaller.send({
        message_id: TorrentUtils.random_string(),
        type: "OFFER",
        from: this.ctx.identifier,
        to: peer_id,
        sdp: pc.localDescription as RTCSessionDescription,
      });
    } catch (e) {
      console.warn("failed while creating/sending offer", e);
    } finally {
      // entry.making_offer = false;
    }
  }

  private _create_peer_connection(peer_id: string, create_dc: boolean = false) {
    // if existing peer connection exists, return it
    const existing = this.ctx.connected_peers.get(peer_id);
    if (existing) return existing;

    const pc = new RTCPeerConnection();
    let dc: RTCDataChannel | undefined;

    if (create_dc) {
      dc = pc.createDataChannel("torrent-proto-channel");
      this._attach_dc_handlers(dc, peer_id);
    }

    const entry: TorrentPeerEntry = {
      pc,
      dc,
      // ice_queue: [],
      // making_offer: false,
    };
    this.ctx.connected_peers.set(peer_id, entry);
    this._attach_pc_handlers(pc, peer_id);

    return entry;
  }

  private _attach_pc_handlers(pc: RTCPeerConnection, peer_id: string) {
    // remote may create a datachannel; capture it
    pc.ondatachannel = (ev) => {
      const channel = ev.channel;
      this._attach_dc_handlers(channel, peer_id);

      // store dc
      const entry = this.ctx.connected_peers.get(peer_id);
      if (entry) entry.dc = channel;
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate)
        this.signaller.send({
          message_id: TorrentUtils.random_string(),
          type: "ICE",
          from: this.ctx.identifier,
          to: peer_id,
          candidate: ev.candidate,
        });
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (
        state === "disconnected" ||
        state === "failed" ||
        state === "closed"
      ) {
        this.ctx.connected_peers.delete(peer_id);
      }
    };
  }

  private _attach_dc_handlers(dc: RTCDataChannel, peer_id: string) {
    dc.onmessage = (ev) => {
      try {
        const parsed =
          typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data;

        this._handle_control_message(parsed as TorrentControlMessage);
      } catch (e) {
        new TorrentError(`Invalid control message from dc: ${ev}`);
      }
    };

    dc.onclose = () => {
      // clean up dead peers
      this.ctx.connected_peers.delete(peer_id);
    };
  }

  private async _handle_control_message(
    msg: TorrentControlMessage,
  ): Promise<void> {
    // NOTE: de-dup bullshit
    // ignore if message from self
    if (msg.from === this.ctx.identifier) return;
    // already processed, skip entirely
    if (this.ctx.store.has(msg.control_id)) return;

    const temp_msg = msg;
    // reset hop count for message verification
    if (temp_msg.type === "PUBLISH")
      temp_msg.message = {
        ...temp_msg.message,
        properties: {
          ...temp_msg.message.properties,
          headers: {
            ...temp_msg.message?.properties?.headers,
            hop_count: 0,
          },
        },
      };
    const { control_id, artifacts, ...msg_body } = temp_msg;
    const msg_bytes = TorrentUtils.to_array_buffer(msg_body);
    const valid = await TorrentUtils.verify_with_key(
      msg_bytes,
      TorrentUtils.base64_to_buffer(artifacts.signature),
      artifacts.public_key,
    );

    if (!valid)
      throw new TorrentError(
        "Malformed message received. The message may be corrupted or incorrectly formatted.",
      );

    // if message is to us then store it
    // objects with access to the context can attach to the store
    // and handle messages themselves
    // store in the data store so is ignored if re_delivered
    if (msg.to === this.ctx.identifier) this.ctx.store.set(msg.control_id, msg);
    // always forward if we are not the recepient
    if (!msg.to || msg.to !== this.ctx.identifier) this.ctx.publish(msg);
  }

  // get the worst peers that can be evicted
  private _get_worst_peers(num: number = 1): string[] {
    return Array.from(this.ctx.connected_peers.entries())
      .sort(([, a], [, b]) => {
        const dist_a = a.stats?.distance ?? Infinity;
        const dist_b = b.stats?.distance ?? Infinity;
        return dist_b - dist_a; // descending (worst first)
      })
      .slice(0, num)
      .map(([peer_id]) => peer_id);
  }

  private _evict_worst_peer(): void {
    const overflow =
      this.ctx.connected_peers.size - this.options.max_cluster_size! + 1; // +1 to allow for adding one more peer
    if (overflow <= 0) return;

    const worst_peers = this._get_worst_peers(overflow);
    worst_peers.forEach((peer_id) => this._close_peer_connection(peer_id));
  }

  private _close_peer_connection(peer_id: string): void {
    const entry = this.ctx.connected_peers.get(peer_id);
    if (!entry) return;
    try {
      entry.pc.close();
      entry.dc?.close();
    } catch (e) {}
    this.ctx.connected_peers.delete(peer_id);
  }
}
