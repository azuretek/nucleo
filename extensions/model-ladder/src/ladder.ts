export const PROBE_INTERVAL_MS = 5 * 60_000;
export const PROBE_TIMEOUT_MS = 60_000;
const REVIVE_AFTER_SERVED = 3;

export type Verdict = "served" | "refused" | "dead";

export type LadderConfig = {
  rungs: readonly string[];
  sessionFailover: readonly { from: string; to: string }[];
};

export type ProbeOutcome =
  | { kind: "result"; stopReason?: string; failoverReason?: string }
  | { kind: "error"; code?: string }
  | { kind: "timeout" }
  | { kind: "stopped" };

export type ModelResolution = {
  providerOverride?: string;
  modelOverride?: string;
  fallbacksOverride?: string[];
};

const REFUSALS = new Set([
  "rate_limit",
  "billing",
  "auth",
  "auth_permanent",
  "model_not_found",
  "route_unavailable",
  "session_expired",
]);

export function verdictOf(outcome: ProbeOutcome): Verdict | undefined {
  switch (outcome.kind) {
    case "stopped":
      return undefined;
    case "timeout":
      return "dead";
    case "error":
      return outcome.code === "LLM_COMPLETION_TIMEOUT" ? "dead" : undefined;
    case "result":
      if (outcome.stopReason === "aborted") {
        return undefined;
      }
      if (outcome.stopReason !== "error") {
        return "served";
      }
      return outcome.failoverReason && REFUSALS.has(outcome.failoverReason) ? "refused" : "dead";
    default:
      return outcome satisfies never;
  }
}

type RungState = { verdict: Verdict; servedStreak: number };

export class Ladder {
  readonly #config: LadderConfig;
  #state = new Map<string, RungState>();

  constructor(config: LadderConfig) {
    this.#config = config;
  }

  get config(): LadderConfig {
    return this.#config;
  }

  serves(ref: string): boolean {
    return (this.#state.get(ref)?.verdict ?? "served") === "served";
  }

  verdict(ref: string): Verdict | undefined {
    return this.#state.get(ref)?.verdict;
  }

  record(ref: string, verdict: Verdict): void {
    const previous = this.#state.get(ref);
    if (verdict !== "served") {
      this.#state.set(ref, { verdict, servedStreak: 0 });
      return;
    }
    if (previous?.verdict !== "dead") {
      this.#state.set(ref, { verdict: "served", servedStreak: 0 });
      return;
    }
    const servedStreak = previous.servedStreak + 1;
    this.#state.set(
      ref,
      servedStreak >= REVIVE_AFTER_SERVED
        ? { verdict: "served", servedStreak: 0 }
        : { verdict: "dead", servedStreak },
    );
  }

  reset(): void {
    this.#state = new Map();
  }

  servedRung(): string | undefined {
    return this.#config.rungs.find((ref) => this.serves(ref));
  }

  /**
   * The next model to probe this tick, read from the verdicts recorded so far,
   * so a refusal on one rung sends the same tick on to the rung below it.
   * Walks down to the first rung that serves, then takes every lower rung that
   * does not, then each session-failover source.
   */
  nextProbe(probed: ReadonlySet<string>): string | undefined {
    const { rungs, sessionFailover } = this.#config;
    let servedAbove = false;
    for (const ref of rungs) {
      if (!probed.has(ref) && (!servedAbove || !this.serves(ref))) {
        return ref;
      }
      servedAbove ||= this.serves(ref);
    }
    return sessionFailover.map(({ from }) => from).find((from) => !probed.has(from));
  }

  resolve(ref: string): ModelResolution | undefined {
    const { rungs, sessionFailover } = this.#config;
    if (ref === rungs[0]) {
      const [first, ...rest] = rungs.filter((rung) => this.serves(rung));
      if (!first || (first === rungs[0] && rest.length === rungs.length - 1)) {
        return undefined;
      }
      return first === rungs[0]
        ? { fallbacksOverride: rest }
        : { ...splitRef(first), fallbacksOverride: rest };
    }
    const failover = sessionFailover.find((entry) => entry.from === ref);
    if (failover && !this.serves(failover.from) && this.serves(failover.to)) {
      return splitRef(failover.to);
    }
    return undefined;
  }
}

function splitRef(ref: string): { providerOverride: string; modelOverride: string } {
  const slash = ref.indexOf("/");
  return { providerOverride: ref.slice(0, slash), modelOverride: ref.slice(slash + 1) };
}

export function parseLadderConfig(
  value: unknown,
): (LadderConfig & { enabled: boolean }) | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  // SAFETY: value is a non-null object, and every field is type-checked before use.
  const raw = value as { enabled?: unknown; rungs?: unknown; sessionFailover?: unknown };
  const isRef = (entry: unknown): entry is string =>
    typeof entry === "string" && entry.indexOf("/") > 0 && !entry.endsWith("/");
  const rungs = Array.isArray(raw.rungs) ? raw.rungs.filter(isRef) : [];
  const sessionFailover = Array.isArray(raw.sessionFailover)
    ? raw.sessionFailover.flatMap((entry: unknown) => {
        // SAFETY: pair is null-checked, and from and to pass isRef before use.
        const pair = entry as { from?: unknown; to?: unknown } | null;
        return pair && isRef(pair.from) && isRef(pair.to) ? [{ from: pair.from, to: pair.to }] : [];
      })
    : [];
  return { enabled: raw.enabled === true, rungs, sessionFailover };
}
