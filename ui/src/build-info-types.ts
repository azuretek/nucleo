export type ControlUiBuildInfo = Readonly<{
  version: string | null;
  /** Núcleo's own release; `version` stays the OpenClaw version used for compatibility. */
  nucleoVersion: string | null;
  commit: string | null;
  commitAt: string | null;
  builtAt: string | null;
  branch: string | null;
  dirty: boolean | null;
  release: boolean;
  buildId: string;
}>;
