# Model ladder

An opt-in plugin that keeps runs on the first model of an ordered ladder that actually serves.

Every five minutes the service probes the ladder with a one-token `runtime.llm.complete` call per rung, top down to the first rung that serves, plus every rung below it that does not, plus each `sessionFailover.from` model. A probe's outcome becomes a verdict:

| Outcome                                                                                | Verdict                                      |
| -------------------------------------------------------------------------------------- | -------------------------------------------- |
| The call returns                                                                       | served                                       |
| A provider refusal (rate limit, billing, auth, a model the provider no longer serves)  | refused                                      |
| A timeout, a server error, an overload or an unclassified provider error               | dead, revived after 3 served probes in a row |
| The gateway could not make the call (reload, retirement, abort, missing authorization) | none: nothing changes                        |

A `before_model_resolve` hook applies the verdicts per run. A run on the top rung moves to the first rung that serves, with the served rungs below it as its fallbacks. A run on a `sessionFailover.from` model moves to its `to` model while `from` is refused, and back once it serves. Runs on any other model, and sessions with a locked model selection, are left alone. Nothing is written to the config file.

## Configuration

```json5
{
  plugins: {
    entries: {
      "model-ladder": {
        enabled: true,
        llm: {
          allowModelOverride: true,
          allowedModels: ["anthropic/claude-opus-5-5", "openai/gpt-6.1-sol"],
        },
        config: {
          enabled: true,
          rungs: ["anthropic/claude-opus-5-5", "openai/gpt-6.1-sol"],
          sessionFailover: [{ from: "xiaomi/mimo-pro", to: "xiaomi/mimo-flash" }],
        },
      },
    },
  },
}
```

The top rung must be the configured default model; the service reports a health failure otherwise. `llm.allowedModels` must list every rung and every `sessionFailover` model, or the probes are refused and the service reports it.
