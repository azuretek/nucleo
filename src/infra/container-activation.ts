// Container activation: the Doctor pass an image entrypoint runs before the gateway starts.

/** Set by docker-entrypoint.mjs on the Doctor it runs before exec'ing the gateway. */
export const CONTAINER_ACTIVATION_DOCTOR_ENV = "OPENCLAW_DOCTOR_ACTIVATION";

/**
 * True for the image activation Doctor. That pass sits in front of every container start, so it
 * runs what correctness needs and leaves full scans and advisory diagnostics to maintenance.
 */
export function isContainerActivationDoctor(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[CONTAINER_ACTIVATION_DOCTOR_ENV] === "1";
}
