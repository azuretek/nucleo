import { afterEach, describe, expect, it, vi } from "vitest";
import { gatewayCredentialScope, gatewayOriginScope } from "./gateway-origin-scope.js";

describe("gateway origin scope", () => {
  it.each([
    ["wss://Gateway.Example:443/", "wss://gateway.example"],
    ["ws://gateway.example:80/rpc///", "ws://gateway.example/rpc"],
  ])("normalizes token scope %s", (input, expected) => {
    expect(gatewayOriginScope(input)).toBe(expected);
  });

  it("retains search parameters only for browser credential scopes", () => {
    const input = "wss://gateway.example:443/rpc/?account=work#fragment";

    expect(gatewayCredentialScope(input)).toBe("wss://gateway.example/rpc?account=work");
    expect(gatewayOriginScope(input)).toBe("wss://gateway.example/rpc");
  });

  it.each([
    ["", "default"],
    ["  wss://gateway.example/base/  ", "wss://gateway.example/base"],
    ["not a url", "not a url"],
  ])("preserves fallback semantics for %j", (input, expected) => {
    expect(gatewayOriginScope(input)).toBe(expected);
  });
});

describe("gateway origin scope reuse", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("parses a scope once while the page location is unchanged", () => {
    const parse = vi.spyOn(URL, "parse");
    for (let index = 0; index < 3; index++) {
      expect(gatewayCredentialScope("wss://reuse.example:443/rpc/?a=1")).toBe(
        "wss://reuse.example/rpc?a=1",
      );
    }
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it("resolves a relative scope again when the page location changes", () => {
    vi.stubGlobal("location", {
      href: "https://one.example/a/",
      protocol: "https:",
      host: "one.example",
      pathname: "/a/",
    });
    expect(gatewayCredentialScope("rpc")).toBe("https://one.example/a/rpc");
    vi.stubGlobal("location", {
      href: "https://two.example/b/",
      protocol: "https:",
      host: "two.example",
      pathname: "/b/",
    });
    expect(gatewayCredentialScope("rpc")).toBe("https://two.example/b/rpc");
  });
});
