import { describe, it, expect } from "vitest";
import { TorrentUtils } from "../../src/torrent-utils";
import { TorrentIdentity } from "../../src/torrent-identity";
import { TorrentEphemeral } from "../../src/torrent-ephemeral";
import { bytes } from "../helpers/crypto";

const text = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
const str = (b: ArrayBuffer) => new TextDecoder().decode(b);

describe("swarm key / salt generation", () => {
  it("generate_swarm_key returns 256 random bits", async () => {
    const a = await TorrentUtils.generate_swarm_key();
    const b = await TorrentUtils.generate_swarm_key();
    expect(a.byteLength).toBe(32);
    expect(bytes(a).equals(bytes(b))).toBe(false);
  });
  it("generate_salt returns an exactly-sized ArrayBuffer", () => {
    expect(TorrentUtils.generate_salt().byteLength).toBe(32);
    expect(TorrentUtils.generate_salt(16).byteLength).toBe(16);
    expect(bytes(TorrentUtils.generate_salt()).equals(bytes(TorrentUtils.generate_salt()))).toBe(false);
  });
});

describe("AES-GCM encrypt/decrypt", () => {
  it("round-trips with a raw key", async () => {
    const key = await TorrentUtils.generate_swarm_key();
    const enc = await TorrentUtils.encrypt(text("hello swarm"), key);
    expect(str((await TorrentUtils.decrypt(enc, key))!)).toBe("hello swarm");
  });

  it("round-trips with a CryptoKey", async () => {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    const enc = await TorrentUtils.encrypt(text("x"), key);
    expect(str((await TorrentUtils.decrypt(enc, key))!)).toBe("x");
  });

  it("prepends a 12-byte IV and appends a 16-byte tag", async () => {
    const key = await TorrentUtils.generate_swarm_key();
    const enc = await TorrentUtils.encrypt(text("12345"), key);
    expect(enc.byteLength).toBe(12 + 5 + 16);
  });

  it("uses a fresh IV every time (ciphertexts differ)", async () => {
    const key = await TorrentUtils.generate_swarm_key();
    const a = await TorrentUtils.encrypt(text("same"), key);
    const b = await TorrentUtils.encrypt(text("same"), key);
    expect(bytes(a).equals(bytes(b))).toBe(false);
  });

  it("does not decrypt tampered ciphertext", async () => {
    const key = await TorrentUtils.generate_swarm_key();
    const enc = new Uint8Array(await TorrentUtils.encrypt(text("secret"), key));
    enc[enc.length - 1]! ^= 1;
    const out = await TorrentUtils.decrypt(enc.buffer, key).catch(() => null);
    expect(out).toBeNull();
  });
});

describe("HMAC", () => {
  it("verifies a genuine MAC and rejects tampering / wrong keys", async () => {
    const key = await TorrentUtils.generate_swarm_key();
    const other = await TorrentUtils.generate_swarm_key();
    const data = text("payload");
    const mac = await TorrentUtils.generate_mac(data, key);

    expect(await TorrentUtils.verify_mac(data, key, mac)).toBe(true);
    expect(await TorrentUtils.verify_mac(text("payloaD"), key, mac)).toBe(false);
    expect(await TorrentUtils.verify_mac(data, other, mac)).toBe(false);
  });

  it("is deterministic for the same key+data", async () => {
    const key = await TorrentUtils.generate_swarm_key();
    expect(await TorrentUtils.generate_mac(text("a"), key)).toBe(await TorrentUtils.generate_mac(text("a"), key));
  });
});

describe("ECDSA verify_with_key", () => {
  it("accepts a valid signature via JWK and via CryptoKey", async () => {
    const id = await TorrentIdentity.create();
    const data = text("sign me");
    const sig = await id.sign(data);
    expect(await TorrentUtils.verify_with_key(data, sig, (await id.export_public_key()) as JsonWebKey)).toBe(true);
    expect(await TorrentUtils.verify_with_key(data, sig, (await id.export_public_key("crypto")) as CryptoKey)).toBe(true);
  });

  it("rejects tampered data, wrong signer, and garbage signatures", async () => {
    const a = await TorrentIdentity.create();
    const b = await TorrentIdentity.create();
    const sig = await a.sign(text("data"));
    const jwk_a = (await a.export_public_key()) as JsonWebKey;
    const jwk_b = (await b.export_public_key()) as JsonWebKey;

    expect(await TorrentUtils.verify_with_key(text("datA"), sig, jwk_a)).toBe(false);
    expect(await TorrentUtils.verify_with_key(text("data"), sig, jwk_b)).toBe(false);
    expect(await TorrentUtils.verify_with_key(text("data"), new Uint8Array(64).buffer, jwk_a)).toBe(false);
  });
});

describe("ECDH → HKDF create_aes_key", () => {
  it("both sides derive the same key", async () => {
    const a = await TorrentEphemeral.create();
    const b = await TorrentEphemeral.create();
    const salt = TorrentUtils.generate_salt();

    const key_a = await TorrentUtils.create_aes_key(
      (await a.export_private_key("crypto")) as CryptoKey,
      (await b.export_public_key("raw")) as ArrayBuffer,
      salt,
    );
    const key_b = await TorrentUtils.create_aes_key(
      (await b.export_private_key("crypto")) as CryptoKey,
      (await a.export_public_key("raw")) as ArrayBuffer,
      salt,
    );

    const enc = await TorrentUtils.encrypt(text("swarm key bytes"), key_a);
    expect(str((await TorrentUtils.decrypt(enc, key_b))!)).toBe("swarm key bytes");
  });

  it("a different salt or a third party derives a different key", async () => {
    const a = await TorrentEphemeral.create();
    const b = await TorrentEphemeral.create();
    const eve = await TorrentEphemeral.create();
    const salt = TorrentUtils.generate_salt();
    const pub_a = (await a.export_public_key("raw")) as ArrayBuffer;

    const good = await TorrentUtils.create_aes_key((await b.export_private_key("crypto")) as CryptoKey, pub_a, salt);
    const bad_salt = await TorrentUtils.create_aes_key((await b.export_private_key("crypto")) as CryptoKey, pub_a, TorrentUtils.generate_salt());
    const bad_party = await TorrentUtils.create_aes_key((await eve.export_private_key("crypto")) as CryptoKey, pub_a, salt);

    const enc = await TorrentUtils.encrypt(text("m"), good);
    expect(await TorrentUtils.decrypt(enc, bad_salt).catch(() => null)).toBeNull();
    expect(await TorrentUtils.decrypt(enc, bad_party).catch(() => null)).toBeNull();
  });
});
