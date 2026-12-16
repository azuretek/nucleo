import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLogLine, summarize } from "./restart-summary.mjs";

const T0 = Date.parse("2026-01-01T00:00:00Z");
const iso = (s) => new Date(T0 + s * 1000).toISOString();
const probe = (s, outcome, extra = {}) => ({ t: iso(s), outcome, ms: 500, ...extra });
const log = (s, text) => `${iso(s).replace("Z", "")}123456Z ${text}`;

test("parseLogLine reads docker's nanosecond timestamp to the millisecond", () => {
  assert.deepEqual(parseLogLine("2026-01-01T00:00:01.250999999Z [gateway] ready"), {
    ts: T0 + 1250,
    text: "[gateway] ready",
  });
  assert.equal(parseLogLine("not a log line"), undefined);
});

test("splits runs at each start and restart and times each one from its own event", () => {
  const events = [
    { t: iso(0), event: "start", label: "cold" },
    { t: iso(5), event: "ready", label: "cold" },
    { t: iso(100), event: "restart", label: "restart1" },
  ];
  const probes = [
    probe(0.5, "refused"),
    probe(3, "http", { status: 503 }),
    probe(4, "http", { status: 200 }),
    probe(100.5, "refused"),
    probe(130, "http", { status: 200 }),
  ];
  const logLines = [
    log(2, "[gateway] startup phase: plugins.runtime-post-bind 35000.0ms total=40000.0ms"),
    log(2.5, "[gateway] http server listening (2 plugins)"),
    log(4.5, "[gateway] ready"),
    log(131, "[gateway] ready"),
  ];
  const [cold, restart] = summarize({ probes, events, logLines });
  assert.equal(cold.run, "cold");
  assert.equal(cold.firstAnswerS, 3);
  assert.equal(cold.first200S, 4);
  assert.equal(cold.listeningS, 2.5);
  assert.equal(cold.readyS, 4.5);
  assert.deepEqual(cold.slowestPhases, [{ phase: "plugins.runtime-post-bind", s: 35 }]);
  assert.deepEqual(cold.counts, { refused: 1, "http 503": 1, "http 200": 1 });
  assert.equal(restart.run, "restart1");
  assert.equal(restart.first200S, 30);
  assert.equal(restart.readyS, 31);
});

test("reports a dark window of 1.5 s or more and whether it came after the first 200", () => {
  const events = [{ t: iso(0), event: "start", label: "cold" }];
  const probes = [
    probe(1, "no-handshake", { ms: 2000 }),
    probe(3, "no-handshake", { ms: 2000 }),
    probe(5, "http", { status: 200 }),
    probe(6, "no-response", { ms: 1000 }),
    probe(7, "http", { status: 200 }),
    probe(8, "no-response", { ms: 2000 }),
    probe(10, "http", { status: 200 }),
  ];
  const [cold] = summarize({ probes, events, logLines: [] });
  assert.deepEqual(cold.darkWindows, [
    { fromS: 1, seconds: 4, afterFirst200: false },
    { fromS: 8, seconds: 2, afterFirst200: true },
  ]);
  assert.equal(cold.readyS, null);
});
