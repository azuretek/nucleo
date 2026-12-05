// Container activation progress: names the running Doctor step for the "starting" listener and the log.
import fs from "node:fs";
import path from "node:path";

/** Set by docker-entrypoint.mjs for the activation Doctor; absent for every other Doctor run. */
export const ACTIVATION_PROGRESS_FILE_ENV = "OPENCLAW_ACTIVATION_PROGRESS_FILE";

type ActivationProgressDeps = {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  log?: (message: string) => void;
};

function writeProgress(file: string, step: string, stepStartedAtMs: number): void {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(temp, JSON.stringify({ step, stepStartedAtMs }), { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch {
    // Progress is advisory; a reader that finds no file reports no step.
    fs.rmSync(temp, { force: true });
  }
}

/**
 * Marks the start of one activation Doctor step and returns its finisher. Outside container
 * activation it does nothing, so ordinary Doctor output is unchanged.
 */
export function beginDoctorActivationStep(
  step: string,
  deps: ActivationProgressDeps = {},
): () => void {
  const env = deps.env ?? process.env;
  const file = env[ACTIVATION_PROGRESS_FILE_ENV]?.trim();
  if (!file) {
    return () => {};
  }
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => process.stderr.write(`${message}\n`));
  const startedAtMs = now();
  writeProgress(file, step, startedAtMs);
  let finished = false;
  return () => {
    if (finished) {
      return;
    }
    finished = true;
    log(`[activation] ${step}: ${((now() - startedAtMs) / 1000).toFixed(1)}s`);
  };
}

/** Runs one activation Doctor step, recording it even when it throws. */
export async function runDoctorActivationStep<T>(
  step: string,
  run: () => Promise<T>,
  deps?: ActivationProgressDeps,
): Promise<T> {
  const finish = beginDoctorActivationStep(step, deps);
  try {
    return await run();
  } finally {
    finish();
  }
}
