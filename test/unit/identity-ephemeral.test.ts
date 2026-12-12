import { describe, it, expect } from "vitest";
import { TorrentIdentity } from "../../src/torrent-identity";
import { TorrentEphemeral } from "../../src/torrent-ephemeral";
import { TorrentUtils } from "../../src/torrent-utils";
import { bytes } from "../helpers/crypto";

describe("TorrentIdentity", () => {
  it("identifier is the base64url SHA-256 of the raw public key", async () => {
    const id = await TorrentIdentity.create();
    const raw = (await id.export_public_key("raw")) as ArrayBuffer;
    const expected = TorrentUtils.buffer_to_base64(await crypto.subtle.digest("SHA-256", raw));
    expect(await id.get_identifier()).toBe(expected);
    expect(expected).toHaveLength(43);
    expect(expected).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("is stable per identity and unique across identities", async () => {
    const a = await TorrentIdentity.create();
    const b = await TorrentIdentity.create();
    expect(await a.get_identifier()).toBe(await a.get_identifier());
    expect(await a.get_identifier()).not.toBe(await b.get_identifier());
  });

  it("exports the public key as a P-256 JWK / 65-byte raw point / CryptoKey", async () => {
    const id = await TorrentIdentity.create();
    const jwk = (await id.export_public_key()) as JsonWebKey;
    expect(jwk).toMatchObject({ kty: "EC", crv: "P-256" });
    expect(jwk.d).toBeUndefined();
    expect(((await id.export_public_key("raw")) as ArrayBuffer).byteLength).toBe(65);
    expect(await id.export_public_key("crypto")).toBeInstanceOf(CryptoKey);
  });

  it("exports the private key as JWK (with d) or CryptoKey", async () => {
    const id = await TorrentIdentity.create();
    expect(((await id.export_private_key()) as JsonWebKey).d).toBeTruthy();
    expect(await id.export_private_key("crypto")).toBeInstanceOf(CryptoKey);
  });

  it("refuses to export the private key as raw", async () => {
    const id = await TorrentIdentity.create();
    await expect(id.export_private_key("raw")).rejects.toThrow();
  });

  it("signatures verify with the matching public key only", async () => {
    const a = await TorrentIdentity.create();
    const b = await TorrentIdentity.create();
    const data = new TextEncoder().encode("hi").buffer as ArrayBuffer;
    const sig = await a.sign(data);
    expect(sig.byteLength).toBe(64); // P-256 raw r||s
    expect(await TorrentUtils.verify_with_key(data, sig, (await a.export_public_key("crypto")) as CryptoKey)).toBe(true);
    expect(await TorrentUtils.verify_with_key(data, sig, (await b.export_public_key("crypto")) as CryptoKey)).toBe(false);
  });
});

describe("TorrentEphemeral", () => {
  it("creates distinct ECDH P-256 key pairs", async () => {
    const a = await TorrentEphemeral.create();
    const b = await TorrentEphemeral.create();
    const pa = (await a.export_public_key("raw")) as ArrayBuffer;
    const pb = (await b.export_public_key("raw")) as ArrayBuffer;
    expect(pa.byteLength).toBe(65);
    expect(bytes(pa).equals(bytes(pb))).toBe(false);
  });

  it("exports in jwk (default), raw and crypto formats", async () => {
    const e = await TorrentEphemeral.create();
    expect(await e.export_public_key()).toMatchObject({ kty: "EC", crv: "P-256" });
    expect(await e.export_public_key("crypto")).toBeInstanceOf(CryptoKey);
    expect(await e.export_private_key("crypto")).toBeInstanceOf(CryptoKey);
  });

  it("two parties derive identical shared bits", async () => {
    const a = await TorrentEphemeral.create();
    const b = await TorrentEphemeral.create();
    const bits = async (me: TorrentEphemeral, other: TorrentEphemeral) =>
      crypto.subtle.deriveBits(
        { name: "ECDH", public: (await other.export_public_key("crypto")) as CryptoKey },
        (await me.export_private_key("crypto")) as CryptoKey,
        256,
      );
    expect(bytes(await bits(a, b)).equals(bytes(await bits(b, a)))).toBe(true);
  });
});
