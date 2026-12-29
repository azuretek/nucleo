import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decryptCuateHookJwe,
  openCuateHookDelivery,
  parseCuateHookKeys,
  parseCuateHookSecrets,
  verifyCuateHookSignature,
} from "./hook.js";

const NOW_MS = Date.UTC(2026, 11, 29, 18, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);
const SECRET = "test-secret-current";
const OLD_SECRET = "test-secret-previous";
const KEY = randomBytes(32);
const KID = "kfixture1";

function encryptJwe(data: unknown, key = KEY, kid = KID): string {
  const header = Buffer.from(JSON.stringify({ alg: "dir", enc: "A256GCM", kid })).toString(
    "base64url",
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(header, "ascii"));
  const ct = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()]);
  return [
    header,
    "",
    iv.toString("base64url"),
    ct.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
  ].join(".");
}

function sign(body: string, secrets: string[], t = NOW_S): string {
  const v1 = secrets.map(
    (secret) =>
      "v1=" +
      createHmac("sha256", secret)
        .update(t + "." + body)
        .digest("hex"),
  );
  return ["t=" + t, ...v1].join(",");
}

function delivery(data: unknown, id = "dlv-1") {
  return JSON.stringify({
    id,
    event: "message.new",
    sentAt: new Date(NOW_MS).toISOString(),
    jwe: encryptJwe(data),
  });
}

describe("Cuate hook signature", () => {
  it("accepts a delivery signed with the held secret", () => {
    const body = delivery({ message: { id: "m1" } });
    expect(
      verifyCuateHookSignature({
        header: sign(body, [SECRET]),
        body,
        secrets: [SECRET],
        nowMs: NOW_MS,
      }),
    ).toBe("ok");
  });

  it("refuses a missing or malformed signature header", () => {
    const body = delivery({});
    expect(
      verifyCuateHookSignature({ header: undefined, body, secrets: [SECRET], nowMs: NOW_MS }),
    ).toBe("missing");
    expect(
      verifyCuateHookSignature({ header: "v1=abcd", body, secrets: [SECRET], nowMs: NOW_MS }),
    ).toBe("missing");
  });

  it("refuses a signature made with another secret", () => {
    const body = delivery({});
    expect(
      verifyCuateHookSignature({
        header: sign(body, ["someone-else"]),
        body,
        secrets: [SECRET],
        nowMs: NOW_MS,
      }),
    ).toBe("bad");
  });

  it("refuses a body changed after signing", () => {
    const body = delivery({});
    const header = sign(body, [SECRET]);
    expect(
      verifyCuateHookSignature({ header, body: body + " ", secrets: [SECRET], nowMs: NOW_MS }),
    ).toBe("bad");
  });

  it("refuses a timestamp more than five minutes away in either direction", () => {
    const body = delivery({});
    for (const t of [NOW_S - 301, NOW_S + 301]) {
      expect(
        verifyCuateHookSignature({
          header: sign(body, [SECRET], t),
          body,
          secrets: [SECRET],
          nowMs: NOW_MS,
        }),
      ).toBe("stale");
    }
    expect(
      verifyCuateHookSignature({
        header: sign(body, [SECRET], NOW_S - 299),
        body,
        secrets: [SECRET],
        nowMs: NOW_MS,
      }),
    ).toBe("ok");
  });

  it("accepts every active secret while Cuate rotates", () => {
    const body = delivery({});
    const both = sign(body, [SECRET, OLD_SECRET]);
    expect(
      verifyCuateHookSignature({ header: both, body, secrets: [OLD_SECRET], nowMs: NOW_MS }),
    ).toBe("ok");
    expect(verifyCuateHookSignature({ header: both, body, secrets: [SECRET], nowMs: NOW_MS })).toBe(
      "ok",
    );
    const onlyNew = sign(body, [SECRET]);
    expect(
      verifyCuateHookSignature({
        header: onlyNew,
        body,
        secrets: [OLD_SECRET, SECRET],
        nowMs: NOW_MS,
      }),
    ).toBe("ok");
    expect(
      verifyCuateHookSignature({ header: onlyNew, body, secrets: [OLD_SECRET], nowMs: NOW_MS }),
    ).toBe("bad");
  });
});

describe("Cuate hook secrets and keys", () => {
  it("reads one secret per line or whitespace-separated token", () => {
    expect(parseCuateHookSecrets(" a\nb  c ")).toEqual(["a", "b", "c"]);
  });

  it("reads keys in the form hooks add and hooks rotate print them", () => {
    const keys = parseCuateHookKeys(
      `${KID} ${KEY.toString("base64url")}\nkold ${randomBytes(32).toString("base64url")}`,
    );
    expect([...keys.keys()]).toEqual([KID, "kold"]);
    expect(keys.get(KID)?.equals(KEY)).toBe(true);
  });

  it("refuses a key that is not 32 bytes or has no kid", () => {
    expect(() => parseCuateHookKeys("kshort " + randomBytes(16).toString("base64url"))).toThrow(
      /32 bytes/,
    );
    expect(() => parseCuateHookKeys(KEY.toString("base64url"))).toThrow(/kid/);
  });
});

describe("Cuate hook decryption", () => {
  const keys = new Map([[KID, KEY]]);

  it("decrypts a dir/A256GCM JWE with the key its kid names", () => {
    expect(decryptCuateHookJwe(encryptJwe({ message: { id: "m1", text: "hi" } }), keys)).toEqual({
      message: { id: "m1", text: "hi" },
    });
  });

  it("refuses an unknown kid, a wrong key and a tampered tag", () => {
    expect(() => decryptCuateHookJwe(encryptJwe({}, KEY, "kother"), keys)).toThrow(/kid/);
    expect(() => decryptCuateHookJwe(encryptJwe({}, randomBytes(32)), keys)).toThrow();
    const parts = encryptJwe({ a: 1 }).split(".");
    parts[4] = Buffer.alloc(16).toString("base64url");
    expect(() => decryptCuateHookJwe(parts.join("."), keys)).toThrow();
  });

  it("refuses another algorithm", () => {
    const header = Buffer.from(
      JSON.stringify({ alg: "A256KW", enc: "A256GCM", kid: KID }),
    ).toString("base64url");
    expect(() => decryptCuateHookJwe([header, "", "", "", ""].join("."), keys)).toThrow(/dir/);
  });
});

describe("openCuateHookDelivery", () => {
  const keys = new Map([[KID, KEY]]);

  it("verifies first and decrypts second, naming the delivery", () => {
    const body = delivery({ message: { id: "m1" } }, "dlv-9");
    const opened = openCuateHookDelivery({
      header: sign(body, [SECRET]),
      body,
      secrets: [SECRET],
      keys,
      nowMs: NOW_MS,
    });
    expect(opened).toEqual({
      ok: true,
      id: "dlv-9",
      event: "message.new",
      data: { message: { id: "m1" } },
    });
  });

  it("never decrypts a delivery whose signature fails", () => {
    const body = delivery({ message: { id: "m1" } });
    expect(
      openCuateHookDelivery({
        header: sign(body, ["x"]),
        body,
        secrets: [SECRET],
        keys,
        nowMs: NOW_MS,
      }),
    ).toEqual({ ok: false, status: 401, reason: "bad signature" });
  });

  it("refuses a plaintext body, which Cuate allows only on loopback", () => {
    const body = JSON.stringify({
      id: "d",
      event: "message.new",
      sentAt: "x",
      data: { message: {} },
    });
    expect(
      openCuateHookDelivery({
        header: sign(body, [SECRET]),
        body,
        secrets: [SECRET],
        keys,
        nowMs: NOW_MS,
      }),
    ).toEqual({ ok: false, status: 400, reason: "not encrypted" });
  });
});
