// 저장해야 하는 비밀(제공사 API 키)을 D1에 평문으로 두지 않기 위한 봉인/해제.
// 열쇠는 Worker secret SOURCE_HASH_KEY에서 SHA-256으로 파생한 AES-GCM 키다(별도 난수 IV, 12바이트).
// SOURCE_HASH_KEY가 없으면 봉인할 수 없으므로 저장을 거절하고, 해제는 조용히 null을 돌려준다.

import { Refused } from "./policy";

const PREFIX = "enc:v1:";
const encoder = new TextEncoder();

async function importKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode("apis:" + secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

const toBase64 = (bytes: Uint8Array) => {
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw);
};

const fromBase64 = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));

export async function sealSecret(secret: string | undefined, plain: string): Promise<string> {
  if (!secret?.trim()) throw new Refused("invalid");
  const key = await importKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(plain)));
  return PREFIX + toBase64(iv) + ":" + toBase64(sealed);
}

export async function openSecret(secret: string | undefined, stored: string | null | undefined): Promise<string | null> {
  if (!stored || !secret?.trim() || !stored.startsWith(PREFIX)) return null;
  try {
    const [iv, sealed] = stored.slice(PREFIX.length).split(":");
    const key = await importKey(secret);
    const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(iv) }, key, fromBase64(sealed));
    const text = new TextDecoder().decode(opened).trim();
    return text || null;
  } catch {
    return null;
  }
}
