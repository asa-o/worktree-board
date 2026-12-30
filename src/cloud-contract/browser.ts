import { z } from "zod";

// サイト・専用フレーム・常駐アプリで共有する。URL とアカウント情報は入力から受け取らない。
export const protocol = 1;
export const pairingMs = 300_000, challengeMs = 30_000, sessionMs = 300_000;
export const portNumber = z.number().int().min(1).max(65535);
export function loopback(port: number) {
  return new URL("http://127.0.0.1:" + portNumber.parse(port)).origin;
}
export function encode(bytes: ArrayBuffer | Uint8Array) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
export function decode(value: string) {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}
const binary = (length: number) => z.string().length(Math.ceil(length * 4 / 3)).regex(/^[\w-]+$/)
  .refine(s => { try { return encode(decode(s)) === s; } catch { return false; } });
export const randomId = binary(32);
export const publicKey = binary(91); // P-256 の SubjectPublicKeyInfo
export const signature = binary(64);
const purpose = z.enum(["pair", "once", "resume", "renew"]);
const version = z.literal(protocol);
export const hello = z.strictObject({ version, purpose, client: publicKey, nonce: randomId, permit: randomId.nullable() });
export const challenge = hello.extend({ permit: randomId, computer: publicKey, request: randomId, proof: signature });
export const answer = z.strictObject({ version, request: randomId, proof: signature });
export const receipt = z.strictObject({ version, request: randomId, proof: signature });
export type Hello = z.infer<typeof hello>;
export type Challenge = z.infer<typeof challenge>;
export const failure = z.enum(["closed", "denied", "expired", "revoked", "busy", "version", "invalid", "storage", "offline"]);
export type Failure = z.infer<typeof failure>;
export const isPairing = (value: Hello) => value.purpose === "pair" || value.purpose === "once";

// DER 公開鍵、乱数、署名はパディングなしの base64url。オブジェクトの挿入順には依存しない。
export function transcript(value: Omit<Challenge, "proof">, site: string, local: string,
  direction: "computer" | "browser" | "number" | "accepted") {
  return new TextEncoder().encode(JSON.stringify(["WorktreeBoard", value.purpose, direction, value.version, site, local,
    value.permit, value.client, value.computer, value.nonce, value.request]));
}
export function digits(hash: Uint8Array) {
  return String(new DataView(hash.buffer, hash.byteOffset, hash.byteLength).getUint32(0) % 1_000_000).padStart(6, "0");
}
