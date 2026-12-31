import dns from "node:dns/promises";
import fs from "node:fs";
// Probe a gateway's port every interval and log what it answers, one JSON line per try.
// outcome: dns | refused | no-handshake (TCP accepted, TLS not done in time) | no-response | http
import tls from "node:tls";
const [host, port, out, intervalMs = "500", timeoutMs = "2000"] = process.argv.slice(2);
const log = fs.createWriteStream(out, { flags: "a" });
const tryOnce = () =>
  new Promise((resolve) => {
    const t0 = Date.now();
    const rec = { t: new Date(t0).toISOString() };
    const done = (o) => {
      if (rec.outcome) return;
      Object.assign(rec, o, { ms: Date.now() - t0 });
      sock.destroy();
      resolve(rec);
    };
    let connected = false;
    const sock = tls.connect({
      host,
      port: Number(port),
      rejectUnauthorized: false,
      servername: "gateway",
    });
    sock.setTimeout(Number(timeoutMs), () =>
      done({ outcome: connected ? "no-handshake" : "connect-timeout" }),
    );
    sock.on("connect", () => {
      connected = true;
    });
    sock.on("secureConnect", () => {
      rec.tlsMs = Date.now() - t0;
      sock.write(`GET /healthz HTTP/1.1\r\nHost: gateway\r\nConnection: close\r\n\r\n`);
      sock.setTimeout(Number(timeoutMs), () => done({ outcome: "no-response" }));
    });
    let buf = "";
    sock.on("data", (d) => {
      buf += d;
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(buf);
      if (m) done({ outcome: "http", status: Number(m[1]) });
    });
    sock.on("error", (e) =>
      done({
        outcome:
          e.code === "ECONNREFUSED"
            ? "refused"
            : e.code === "ENOTFOUND" || e.code === "EAI_AGAIN"
              ? "dns"
              : "error",
        code: e.code,
      }),
    );
    sock.on("close", () => done({ outcome: connected ? "closed" : "refused" }));
  });
for (;;) {
  const start = Date.now();
  try {
    await dns.lookup(host);
    log.write(JSON.stringify(await tryOnce()) + "\n");
  } catch {
    log.write(JSON.stringify({ t: new Date().toISOString(), outcome: "dns", ms: 0 }) + "\n");
  }
  await new Promise((r) => setTimeout(r, Math.max(0, Number(intervalMs) - (Date.now() - start))));
}
