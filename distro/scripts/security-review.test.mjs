// The monthly security review's record: distro/docs/SECURITY-REVIEW.md writes it, and a half-recorded
// review must not pass the gate.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const record = JSON.parse(
  readFileSync(join(root, "distro/security-review/last-reviewed.json"), "utf8"),
);

test("the last review names a full commit, a date and nothing else", () => {
  assert.deepEqual(Object.keys(record).sort(), ["commit", "date", "report"]);
  assert.match(record.commit, /^[0-9a-f]{40}$/u);
  assert.match(record.date, /^\d{4}-\d{2}-\d{2}$/u);
  assert.ok(!Number.isNaN(Date.parse(`${record.date}T00:00:00Z`)));
});

test("the report it names exists, for the month of the review, and names the commit", () => {
  assert.match(record.report, /^docs\/security\/reviews\/\d{4}-\d{2}\.md$/u);
  assert.equal(record.report.slice(-10, -3), record.date.slice(0, 7));
  const path = join(root, record.report);
  assert.ok(existsSync(path), `${record.report} is missing`);
  assert.ok(
    readFileSync(path, "utf8").includes(record.commit.slice(0, 11)),
    "the report names the reviewed commit",
  );
});

test("the reviewed commit is in this checkout when its history is", (t) => {
  const has = (rev) => {
    try {
      execFileSync("git", ["cat-file", "-e", rev], {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      });
      return true;
    } catch {
      return false;
    }
  };
  if (has("HEAD^{commit}") && !has("HEAD~1^{commit}")) {
    t.skip("shallow history: the commit is checked where history is complete");
    return;
  }
  assert.ok(
    has(`${record.commit}^{commit}`),
    `${record.commit} is not a commit in this repository`,
  );
});

test("the procedure and the threat model it protects are where the record points", () => {
  const procedure = readFileSync(join(root, "distro/docs/SECURITY-REVIEW.md"), "utf8");
  for (const step of ["(a)", "(b)", "(c)", "(d)", "(e)", "(f)", "(g)"])
    assert.ok(procedure.includes(`### ${step}`), step);
  assert.ok(procedure.includes("N patches reviewed, M findings, K fixed"));
  assert.ok(existsSync(join(root, "docs/security/outside-text-threat-model.md")));
});
