import { TorrentLRUCache } from "../../src/torrent-lru";
import { TorrentUtils } from "../../src/torrent-utils";

/**
 * Stands in for TorrentPeerContext. `publish()` JSON-clones the control message
 * (like the wire would) and drops it into every *other* node's store, which is
 * exactly what the real peer does after verifying a message off a data channel.
 * That lets seeder/furrow logic be exercised end-to-end without any WebRTC.
 */
export class FakeNode {
  readonly store = new TorrentLRUCache<string, any>(1024);
  readonly connected_peers = new Map<string, any>();
  readonly published: any[] = [];
  constructor(
    readonly identifier: string,
    private readonly net: FakeNetwork,
  ) {}

  async publish(control: any) {
    const msg = JSON.parse(
      JSON.stringify({
        control_id: control.control_id ?? TorrentUtils.random_string(),
        ...control,
        from: control.from ?? this.identifier,
      }),
    );
    this.published.push(msg);
    this.net.deliver(this, msg);
  }

  of_type(type: string) {
    return this.published.filter((m) => m.type === type);
  }
}

export class FakeNetwork {
  readonly nodes: FakeNode[] = [];
  /** set to drop all traffic (simulate a partition) */
  partitioned = false;

  node(id: string) {
    const n = new FakeNode(id, this);
    this.nodes.push(n);
    return n;
  }

  deliver(from: FakeNode, msg: any) {
    if (this.partitioned) return;
    for (const n of this.nodes)
      if (n !== from)
        queueMicrotask(() => n.store.set(msg.control_id, JSON.parse(JSON.stringify(msg))));
  }
}
