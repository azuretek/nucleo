import { afterEach, expect, it } from "vitest";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import { findSourceImportBackedges } from "../../test/helpers/source-import-closure.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { nativeBoundaryTestEntrypoints } from "../infra/native-boundary-runtime.test-support.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
it("keeps log-tail redaction out of ordinary writer startup", () => {
  expect(
    findSourceImportBackedges("src/logging/logger-file.worker.ts", [
      "src/logging/log-tail.ts",
      "src/logging/redact.ts",
      "src/logging/secret-redaction-registry.ts",
    ]),
  ).toEqual([]);
});

it.for<{ name: string; args: string[]; droppedWarnings?: number }>([
  {
    name: "keeps ordinary logger I/O off the main thread while preserving recovery and shutdown",
    args: [],
  },
  {
    // An unsafe default directory drops file logs; resolving the path must not fail callers.
    name: "resolves default log targets, including an unsafe directory, off the main thread",
    args: ["--disposable-default-root"],
  },
  {
    name: "closes the writer in time while an unsafe default directory drops every record",
    args: ["--unavailable-default-root"],
    // The writer's own task failures stay out of the log, so this line is how a person sees them.
    droppedWarnings: 1,
  },
])("$name", async ({ args, droppedWarnings }) => {
  const directory = directories.make("openclaw-file-worker-");
  const result = await runNodeScript(
    (workerArgv) => [
      ...workerArgv(resolveRuntimeWorkerUrl(nativeBoundaryTestEntrypoints.fileLogTransport)),
      directory,
      ...args,
    ],
    { ...process.env, VITEST: "false", NODE_ENV: undefined, TSLOG_SOURCE_MAPS: undefined },
    undefined,
    { requireProcessTreeExit: process.platform !== "win32" },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  if (droppedWarnings !== undefined) {
    const warnings = result.stderr
      .split("\n")
      .filter((line) => line.includes("log directory unavailable; records dropped"));
    expect(warnings, result.stderr).toHaveLength(droppedWarnings);
  }
});
