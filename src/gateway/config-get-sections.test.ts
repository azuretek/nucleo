import { describe, expect, it } from "vitest";
import { projectConfigGetSections } from "./config-get-sections.js";

describe("projectConfigGetSections", () => {
  it("narrows every projection, drops whole-file fields and marks the result partial", () => {
    const config = { ui: { prefs: {} }, agents: { list: [] }, models: { providers: {} } };
    const projected = projectConfigGetSections(
      {
        path: "/config.json",
        exists: true,
        valid: true,
        hash: "h1",
        issues: [],
        raw: "{ ui: {} }",
        includedPaths: ["/included.json"],
        includeProvenance: [{ path: "/included.json" }],
        parsed: config,
        sourceConfig: config,
        resolved: config,
        runtimeConfig: config,
        config,
      },
      ["ui", "agents", "ui"],
    );
    expect(projected).toEqual({
      path: "/config.json",
      exists: true,
      valid: true,
      hash: "h1",
      issues: [],
      raw: null,
      partial: true,
      sections: ["ui", "agents"],
      parsed: { ui: { prefs: {} }, agents: { list: [] } },
      sourceConfig: { ui: { prefs: {} }, agents: { list: [] } },
      resolved: { ui: { prefs: {} }, agents: { list: [] } },
      runtimeConfig: { ui: { prefs: {} }, agents: { list: [] } },
      config: { ui: { prefs: {} }, agents: { list: [] } },
    });
  });

  it("keeps withheld projections of an invalid config withheld", () => {
    const projected = projectConfigGetSections(
      { valid: false, raw: null, parsed: null, config: {}, resolved: {} },
      ["ui"],
    );
    expect(projected).toMatchObject({
      valid: false,
      raw: null,
      parsed: null,
      config: {},
      resolved: {},
    });
  });

  it("copies a section named like a prototype key as plain data", () => {
    const config = JSON.parse('{"__proto__": {"polluted": true}, "ui": {}}') as Record<
      string,
      unknown
    >;
    const projected = projectConfigGetSections({ config }, ["__proto__"]);
    expect(Object.getPrototypeOf(projected.config)).toBe(Object.prototype);
    expect(Object.keys(projected.config as object)).toEqual(["__proto__"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
