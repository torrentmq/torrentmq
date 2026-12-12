import { TorrentIdentity } from "../../src/torrent-identity";
import { TorrentUtils } from "../../src/torrent-utils";

/** Build a control message that passes TorrentPeer's signature check. */
export async function signed_control(identity: TorrentIdentity, partial: Record<string, any>) {
  const from = await identity.get_identifier();
  const cleaned = JSON.parse(JSON.stringify({ ...partial, from }));
  const signature = await identity.sign(TorrentUtils.to_array_buffer(cleaned));
  return {
    ...cleaned,
    control_id: TorrentUtils.random_string({ min_length: 12, max_length: 12 }),
    artifacts: {
      public_key: (await identity.export_public_key()) as JsonWebKey,
      signature: TorrentUtils.buffer_to_base64(signature),
      timestamp: Date.now(),
    },
  };
}

export const bytes = (b: ArrayBuffer | Uint8Array) =>
  Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b));
