import { describe, expect, it } from "vitest";
import { Ladder, verdictOf } from "./ladder.js";

// A dead rung comes back after this many served probes in a row.
const REVIVE_AFTER_SERVED = 3;

const config = {
  rungs: ["anthropic/claude-opus-5-5", "openai/gpt-6.1-sol", "deepseek/deepseek-flash"],
  sessionFailover: [{ from: "xiaomi/mimo-pro", to: "xiaomi/mimo-flash" }],
};

/** Every model one tick probes when no probe changes a verdict. */
function probeAll(ladder: Ladder): string[] {
  const probed = new Set<string>();
  for (let next = ladder.nextProbe(probed); next; next = ladder.nextProbe(probed)) {
    probed.add(next);
  }
  return [...probed];
}

describe("verdictOf", () => {
  it.each([
    [{ kind: "result", stopReason: "stop" }, "served"],
    [{ kind: "result", stopReason: "length" }, "served"],
    [{ kind: "result", stopReason: "error", failoverReason: "rate_limit" }, "refused"],
    [{ kind: "result", stopReason: "error", failoverReason: "billing" }, "refused"],
    [{ kind: "result", stopReason: "error", failoverReason: "auth_permanent" }, "refused"],
    [{ kind: "result", stopReason: "error", failoverReason: "model_not_found" }, "refused"],
    [{ kind: "result", stopReason: "error", failoverReason: "server_error" }, "dead"],
    [{ kind: "result", stopReason: "error", failoverReason: "overloaded" }, "dead"],
    [{ kind: "result", stopReason: "error", failoverReason: "timeout" }, "dead"],
    [{ kind: "result", stopReason: "error" }, "dead"],
    [{ kind: "timeout" }, "dead"],
    [{ kind: "error", code: "LLM_COMPLETION_TIMEOUT" }, "dead"],
  ] as const)("maps %j to %s", (outcome, verdict) => {
    expect(verdictOf(outcome)).toBe(verdict);
  });

  it.each([
    { kind: "stopped" },
    { kind: "result", stopReason: "aborted" },
    { kind: "error", code: "LLM_RUNTIME_LIFECYCLE" },
    { kind: "error", code: "LLM_RUNTIME_UNAVAILABLE" },
    { kind: "error", code: "LLM_COMPLETION_ABORTED" },
    { kind: "error", code: "LLM_COMPLETION_NOT_AUTHORIZED" },
    { kind: "error", code: "LLM_COMPLETION_FAILED" },
    { kind: "error" },
  ] as const)("gives no verdict for %j", (outcome) => {
    expect(verdictOf(outcome)).toBeUndefined();
  });
});

describe("Ladder", () => {
  it("leaves runs alone while every rung serves", () => {
    const ladder = new Ladder(config);
    ladder.record("anthropic/claude-opus-5-5", "served");
    expect(ladder.resolve("anthropic/claude-opus-5-5")).toBeUndefined();
    expect(probeAll(ladder)).toEqual(["anthropic/claude-opus-5-5", "xiaomi/mimo-pro"]);
  });

  it("routes default runs to the first served rung and fails back when the top serves", () => {
    const ladder = new Ladder(config);
    ladder.record("anthropic/claude-opus-5-5", "refused");
    expect(ladder.resolve("anthropic/claude-opus-5-5")).toEqual({
      providerOverride: "openai",
      modelOverride: "gpt-6.1-sol",
      fallbacksOverride: ["deepseek/deepseek-flash"],
    });
    ladder.record("anthropic/claude-opus-5-5", "served");
    expect(ladder.resolve("anthropic/claude-opus-5-5")).toBeUndefined();
  });

  it("drops a dead rung from the fallbacks and revives it only after consecutive served probes", () => {
    const ladder = new Ladder(config);
    ladder.record("openai/gpt-6.1-sol", "dead");
    expect(ladder.resolve("anthropic/claude-opus-5-5")).toEqual({
      fallbacksOverride: ["deepseek/deepseek-flash"],
    });
    for (let served = 1; served < REVIVE_AFTER_SERVED; served += 1) {
      ladder.record("openai/gpt-6.1-sol", "served");
      expect(ladder.verdict("openai/gpt-6.1-sol")).toBe("dead");
    }
    ladder.record("openai/gpt-6.1-sol", "served");
    expect(ladder.resolve("anthropic/claude-opus-5-5")).toBeUndefined();
  });

  it("probes down to the first served rung and every rung below it that does not serve", () => {
    const ladder = new Ladder(config);
    ladder.record("anthropic/claude-opus-5-5", "refused");
    ladder.record("deepseek/deepseek-flash", "dead");
    expect(probeAll(ladder)).toEqual([
      "anthropic/claude-opus-5-5",
      "openai/gpt-6.1-sol",
      "deepseek/deepseek-flash",
      "xiaomi/mimo-pro",
    ]);
  });

  it("probes the next rung in the same tick when the top rung refuses", () => {
    const ladder = new Ladder(config);
    const probed = new Set([ladder.nextProbe(new Set())!]);
    expect([...probed]).toEqual(["anthropic/claude-opus-5-5"]);
    ladder.record("anthropic/claude-opus-5-5", "refused");
    expect(ladder.nextProbe(probed)).toBe("openai/gpt-6.1-sol");
  });

  it("changes nothing when no rung serves", () => {
    const ladder = new Ladder(config);
    for (const rung of config.rungs) {
      ladder.record(rung, "refused");
    }
    expect(ladder.resolve("anthropic/claude-opus-5-5")).toBeUndefined();
  });

  it("fails a session over from a refused model and back once it serves", () => {
    const ladder = new Ladder(config);
    expect(ladder.resolve("xiaomi/mimo-pro")).toBeUndefined();
    ladder.record("xiaomi/mimo-pro", "refused");
    expect(ladder.resolve("xiaomi/mimo-pro")).toEqual({
      providerOverride: "xiaomi",
      modelOverride: "mimo-flash",
    });
    ladder.record("xiaomi/mimo-pro", "served");
    expect(ladder.resolve("xiaomi/mimo-pro")).toBeUndefined();
  });

  it("never moves a run on a model off the ladder", () => {
    const ladder = new Ladder(config);
    ladder.record("anthropic/claude-opus-5-5", "refused");
    expect(ladder.resolve("openai/gpt-6.1-sol")).toBeUndefined();
    expect(ladder.resolve("ollama/qwen3.5:4b")).toBeUndefined();
  });
});
