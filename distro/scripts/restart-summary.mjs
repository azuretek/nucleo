// Summarize a restart-measure.sh results directory: per run (cold start and each restart), the
// seconds to the first /healthz answer, the first 200, the gateway's "http server listening" and
// "ready" lines, the slowest startup phases, and every window of 1.5 s or more in which the port
// accepted a connection but did not answer.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const DARK = new Set(["no-handshake", "no-response", "connect-timeout"]);
const MIN_DARK_MS = 1500;

export function parseJsonl(text) {
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// Docker's -t prefix: an RFC 3339 timestamp with nanoseconds, then a space.
export function parseLogLine(line) {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?Z (.*)$/.exec(line);
  if (!m) return undefined;
  const ms = m[2] ? Number(m[2].slice(0, 4).padEnd(4, "0").slice(1)) : 0;
  return { ts: Date.parse(`${m[1]}Z`) + ms, text: m[3] };
}

export function summarize({ probes, events, logLines, topPhases = 5 }) {
  const runs = events.filter((e) => e.event === "start" || e.event === "restart");
  const ps = probes.map((p) => ({ ...p, ts: Date.parse(p.t) }));
  const logs = logLines.map(parseLogLine).filter(Boolean);
  return runs.map((e, i) => {
    const t0 = Date.parse(e.t);
    const end = i + 1 < runs.length ? Date.parse(runs[i + 1].t) : Infinity;
    const inRun = ({ ts }) => ts >= t0 && ts < end;
    const rel = (ts) => (ts === undefined ? null : Number(((ts - t0) / 1000).toFixed(1)));
    const mine = ps.filter(inRun);
    const lines = logs.filter(inRun);
    const firstHttp = mine.find((p) => p.outcome === "http");
    const first200 = mine.find((p) => p.outcome === "http" && p.status === 200);
    const windows = [];
    let cur;
    for (const p of mine) {
      if (DARK.has(p.outcome)) {
        cur ??= { from: p.ts, to: p.ts, n: 0 };
        cur.to = p.ts + (p.ms ?? 0);
        cur.n++;
      } else if (cur) {
        windows.push(cur);
        cur = undefined;
      }
    }
    if (cur) windows.push(cur);
    const counts = {};
    for (const p of mine) {
      const k = p.outcome === "http" ? `http ${p.status}` : p.outcome;
      counts[k] = (counts[k] ?? 0) + 1;
    }
    const phases = [];
    for (const { text } of lines) {
      const m = /startup phase: (\S+) ([\d.]+)ms total=/.exec(text);
      if (m) phases.push({ phase: m[1], s: Number((Number(m[2]) / 1000).toFixed(1)) });
    }
    phases.sort((a, b) => b.s - a.s);
    const at = (re) => rel(lines.find(({ text }) => re.test(text))?.ts);
    return {
      run: e.label,
      firstAnswerS: rel(firstHttp?.ts),
      first200S: rel(first200?.ts),
      listeningS: at(/\[gateway\] http server listening/),
      readyS: at(/\[gateway\] ready$/),
      slowestPhases: phases.slice(0, topPhases),
      darkWindows: windows
        .filter((w) => w.to - w.from >= MIN_DARK_MS)
        .map((w) => ({
          fromS: rel(w.from),
          seconds: Number(((w.to - w.from) / 1000).toFixed(1)),
          afterFirst200: Boolean(first200 && w.from > first200.ts),
        })),
      counts,
    };
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [dir] = process.argv.slice(2);
  if (!dir) {
    console.error("usage: restart-summary.mjs <results-dir>");
    process.exit(2);
  }
  const read = (f) => fs.readFileSync(`${dir}/${f}`, "utf8");
  const summary = summarize({
    probes: parseJsonl(read("probe.jsonl")),
    events: parseJsonl(read("events.jsonl")),
    logLines: read("gateway.log").split("\n"),
  });
  console.log(JSON.stringify(summary, null, 2));
}
