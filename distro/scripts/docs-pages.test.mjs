import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(new URL("../../.github/workflows/distro.yml", import.meta.url), "utf8"),
);
const jobs = Object.entries(workflow.jobs);
const usesAction = (job, action) =>
  (job.steps || []).some((step) => String(step.uses || "").startsWith(`${action}@`));

// The jobs are found by the actions they run, not by their names.
const [buildName, build] =
  jobs.find(([, job]) => usesAction(job, "actions/upload-pages-artifact")) || [];
const [, deploy] = jobs.find(([, job]) => usesAction(job, "actions/deploy-pages")) || [];

test("the Pages site is deployed by a job that starts after its upload has finished", () => {
  // deploy-pages lists the run's artifacts once and fails when the upload is not listed yet,
  // which is what a deploy in the uploading job's next step sees.
  assert.ok(build, "no job uploads the Pages artifact");
  assert.ok(deploy, "no job deploys the Pages site");
  assert.notEqual(deploy, build, "the job that uploads the Pages artifact also deploys it");
  assert.ok([deploy.needs].flat().includes(buildName), `the deploy job does not need ${buildName}`);
});

test("only the deploy job can publish, and only from a push that built the site", () => {
  assert.deepEqual(build.permissions, { contents: "read" });
  assert.equal(build.environment, undefined);
  assert.equal(build.outputs?.build, "${{ steps.scope.outputs.build }}");
  assert.deepEqual(deploy.permissions, { pages: "write", "id-token": "write" });
  assert.equal(deploy.environment?.name, "github-pages");
  assert.equal(
    deploy.if,
    `github.event_name != 'pull_request' && needs.${buildName}.outputs.build == 'true'`,
  );
});
