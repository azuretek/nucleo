import fs from "node:fs";
import path from "node:path";
import { describe, expect } from "vitest";
import { createCommandTest, type CommandFixture } from "./helpers/command-fixture.js";

const it = createCommandTest();

// Doctor and Gateway stand-ins probe the gateway port the way a client would.
const CLI = String.raw`#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
const args = process.argv.slice(2);
const record = (row) => fs.appendFileSync(process.env.RECORD, JSON.stringify(row) + '\n');
const probe = () => new Promise((resolve) => {
  let port;
  try { port = Number(fs.readFileSync(process.env.PORT_FILE, 'utf8')); } catch { return resolve({ listening: false }); }
  const req = http.get({ host: '127.0.0.1', port, path: '/healthz' }, (res) => {
    let body = '';
    res.on('data', (chunk) => (body += chunk));
    res.on('end', () => resolve({ listening: true, status: res.statusCode, body: JSON.parse(body) }));
  });
  req.on('error', () => resolve({ listening: false }));
});
const release = (socketPath) => new Promise((resolve) => {
  const socket = net.createConnection(socketPath);
  socket.on('connect', () => socket.write('release\n'));
  socket.on('data', (chunk) => { socket.destroy(); resolve(String(chunk).trim()); });
  socket.on('error', () => resolve('error'));
});
if (args.includes('doctor')) {
  record({ role: 'doctor', activation: process.env.OPENCLAW_DOCTOR_ACTIVATION, progressFile: Boolean(process.env.OPENCLAW_ACTIVATION_PROGRESS_FILE), probe: await probe() });
  process.exit(Number(process.env.DOCTOR_EXIT || 0));
}
const socketPath = process.env.OPENCLAW_ACTIVATION_CONTROL_SOCKET;
record({ role: 'gateway', handoff: Boolean(socketPath), probe: await probe() });
if (socketPath) {
  const reply = await release(socketPath);
  record({ role: 'gateway', released: reply, probe: await probe() });
}
`;

// The listener stand-in honours the same contract as dist/gateway-activation-status.js.
const STATUS_ENTRY = String.raw`import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
const controlSocket = process.env.OPENCLAW_ACTIVATION_CONTROL_SOCKET;
const progressFile = process.env.OPENCLAW_ACTIVATION_PROGRESS_FILE;
const step = () => { try { return JSON.parse(fs.readFileSync(progressFile, 'utf8')).step; } catch { return undefined; } };
if (controlSocket && !process.env.STATUS_SKIP) {
  const server = http.createServer((req, res) => {
    res.statusCode = 503;
    res.end(JSON.stringify({ ok: false, status: 'starting', step: step() }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(process.env.PORT_FILE, String(server.address().port));
  const control = net.createServer((socket) => {
    socket.on('data', () => {
      server.close(() => {
        fs.appendFileSync(process.env.RECORD, JSON.stringify({ statusReleased: true }) + '\n');
        socket.end('released\n', () => process.exit(0));
      });
    });
  });
  control.listen(controlSocket);
}
`;

function fixture(command: CommandFixture) {
  const root = command.createTempDir("docker-activation-status-");
  for (const file of ["docker-entrypoint.mjs", "gateway-run-argv.mjs", "cli-root-options.mjs"]) {
    fs.copyFileSync(path.resolve(file), path.join(root, file));
  }
  fs.mkdirSync(path.join(root, "dist"));
  fs.writeFileSync(path.join(root, "openclaw.mjs"), CLI, { mode: 0o755 });
  fs.writeFileSync(path.join(root, "dist/gateway-activation-status.js"), STATUS_ENTRY);
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp);
  const record = path.join(root, "calls.jsonl");
  return {
    run: (args: string[], env: Record<string, string> = {}) =>
      command.run(
        process.execPath,
        [path.join(root, "docker-entrypoint.mjs"), process.execPath, ...args],
        {
          cwd: root,
          env: {
            PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
            HOME: root,
            TMPDIR: tmp,
            RECORD: record,
            PORT_FILE: path.join(root, "port"),
            ...env,
          },
          timeout: 15000,
        },
      ),
    read: () =>
      fs
        .readFileSync(record, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
  };
}

describe.skipIf(process.platform === "win32")("Docker image activation status", () => {
  it("answers starting from Doctor until the gateway frees the port to bind it", async ({
    command,
  }) => {
    const f = fixture(command);
    const result = await f.run(["openclaw.mjs", "gateway"]);
    expect(result, result.stderr).toMatchObject({ status: 0, signal: null, error: undefined });
    expect(f.read()).toEqual([
      {
        role: "doctor",
        activation: "1",
        progressFile: true,
        probe: { listening: true, status: 503, body: { ok: false, status: "starting" } },
      },
      {
        role: "gateway",
        handoff: true,
        probe: {
          listening: true,
          status: 503,
          body: { ok: false, status: "starting", step: "Gateway startup" },
        },
      },
      { statusReleased: true },
      { role: "gateway", released: "released", probe: { listening: false } },
    ]);
  });

  it("frees the port and starts nothing when Doctor refuses repair", async ({ command }) => {
    const f = fixture(command);
    expect((await f.run(["openclaw.mjs", "gateway"], { DOCTOR_EXIT: "78" })).status).toBe(78);
    expect(f.read()).toEqual([
      expect.objectContaining({ role: "doctor", probe: expect.objectContaining({ status: 503 }) }),
      { statusReleased: true },
    ]);
  });

  it("activates exactly as before when the listener binds nothing", async ({ command }) => {
    const f = fixture(command);
    const result = await f.run(["openclaw.mjs", "gateway"], { STATUS_SKIP: "1" });
    expect(result.status).toBe(0);
    expect(f.read()).toEqual([
      { role: "doctor", activation: "1", progressFile: true, probe: { listening: false } },
      { role: "gateway", handoff: false, probe: { listening: false } },
    ]);
  });

  it("leaves a profile-selected activation to Doctor alone", async ({ command }) => {
    const f = fixture(command);
    expect((await f.run(["openclaw.mjs", "--profile", "demo", "gateway"])).status).toBe(0);
    expect(f.read()).toEqual([
      { role: "doctor", activation: "1", progressFile: true, probe: { listening: false } },
      { role: "gateway", handoff: false, probe: { listening: false } },
    ]);
  });
});
