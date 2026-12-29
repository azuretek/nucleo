import { createDecipheriv, createHmac, timingSafeEqual } from "node:crypto";

export const CUATE_HOOK_MAX_SKEW_SECONDS = 300;
const KEY_BYTES = 32;

export type CuateHookKeys = ReadonlyMap<string, Buffer>;

export type CuateHookSignatureVerdict = "ok" | "missing" | "stale" | "bad";

export type CuateHookOpened =
  | { ok: true; id: string; event: string; data: unknown }
  | { ok: false; status: 400 | 401; reason: string };

export function parseCuateHookSecrets(value: string): string[] {
  return value.split(/\s+/).filter(Boolean);
}

export function parseCuateHookKeys(value: string): Map<string, Buffer> {
  const keys = new Map<string, Buffer>();
  for (const line of value.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/).filter(Boolean);
    if (fields.length === 0) {
      continue;
    }
    if (fields.length !== 2) {
      throw new Error(
        'Cuate hook key lines read "<kid> <key>", as hooks add and hooks rotate print them.',
      );
    }
    const [kid, encoded] = fields as [string, string];
    const key = Buffer.from(encoded, "base64url");
    if (key.length !== KEY_BYTES) {
      throw new Error(`Cuate hook key ${kid} must be ${KEY_BYTES} bytes.`);
    }
    keys.set(kid, key);
  }
  if (keys.size === 0) {
    throw new Error("Cuate hook key reference resolved to no key.");
  }
  return keys;
}

export function verifyCuateHookSignature(params: {
  header: string | undefined;
  body: string;
  secrets: readonly string[];
  nowMs: number;
}): CuateHookSignatureVerdict {
  const fields = (params.header ?? "").split(",").map((field) => field.trim());
  const stamps = fields.filter((field) => field.startsWith("t="));
  const signatures = fields
    .filter((field) => field.startsWith("v1="))
    .map((field) => Buffer.from(field.slice(3), "hex"));
  if (stamps.length !== 1 || signatures.length === 0) {
    return "missing";
  }
  const stamp = stamps[0]?.slice(2) ?? "";
  const t = /^\d{1,12}$/.test(stamp) ? Number(stamp) : Number.NaN;
  if (!Number.isFinite(t)) {
    return "missing";
  }
  if (Math.abs(params.nowMs / 1000 - t) > CUATE_HOOK_MAX_SKEW_SECONDS) {
    return "stale";
  }
  let matched = false;
  for (const secret of params.secrets) {
    const want = createHmac("sha256", secret).update(`${stamp}.${params.body}`).digest();
    for (const got of signatures) {
      if (got.length === want.length && timingSafeEqual(got, want)) {
        matched = true;
      }
    }
  }
  return matched ? "ok" : "bad";
}

export function decryptCuateHookJwe(jwe: string, keys: CuateHookKeys): unknown {
  const parts = jwe.split(".");
  if (parts.length !== 5) {
    throw new Error("Cuate hook payload is not a compact JWE.");
  }
  const [protectedHeader, encryptedKey, iv, ciphertext, tag] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  const header = JSON.parse(Buffer.from(protectedHeader, "base64url").toString("utf8")) as {
    alg?: unknown;
    enc?: unknown;
    kid?: unknown;
  };
  if (header.alg !== "dir" || header.enc !== "A256GCM" || encryptedKey !== "") {
    throw new Error("Cuate hook payload must use alg dir and enc A256GCM.");
  }
  const key = typeof header.kid === "string" ? keys.get(header.kid) : undefined;
  if (!key) {
    throw new Error("Cuate hook payload names a kid this receiver does not hold.");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(protectedHeader, "ascii"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertext, "base64url")),
    decipher.final(),
  ]);
  return JSON.parse(plaintext.toString("utf8"));
}

export function openCuateHookDelivery(params: {
  header: string | undefined;
  body: string;
  secrets: readonly string[];
  keys: CuateHookKeys;
  nowMs: number;
}): CuateHookOpened {
  const verdict = verifyCuateHookSignature(params);
  if (verdict !== "ok") {
    return { ok: false, status: 401, reason: verdict === "stale" ? "stale" : "bad signature" };
  }
  let envelope: { id?: unknown; event?: unknown; jwe?: unknown };
  try {
    envelope = JSON.parse(params.body) as typeof envelope;
  } catch {
    return { ok: false, status: 400, reason: "malformed" };
  }
  if (typeof envelope.id !== "string" || !envelope.id || typeof envelope.event !== "string") {
    return { ok: false, status: 400, reason: "malformed" };
  }
  if (typeof envelope.jwe !== "string") {
    return { ok: false, status: 400, reason: "not encrypted" };
  }
  try {
    return {
      ok: true,
      id: envelope.id,
      event: envelope.event,
      data: decryptCuateHookJwe(envelope.jwe, params.keys),
    };
  } catch {
    return { ok: false, status: 400, reason: "undecryptable" };
  }
}
