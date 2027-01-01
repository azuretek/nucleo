/* @vitest-environment jsdom */

import { afterEach, describe, expect, it } from "vitest";
import { oidcSignInHref, readOidcSignInDocumentEntry } from "./oidc-sign-in-document.ts";

const attribute = "data-openclaw-oidc-sign-in";

afterEach(() => document.documentElement.removeAttribute(attribute));

describe("OpenID Connect sign-in document entry", () => {
  it("is absent when the Gateway serves no entry", () => {
    expect(readOidcSignInDocumentEntry()).toBeNull();
  });

  it("reads the start route and the provider's brand", () => {
    document.documentElement.setAttribute(
      attribute,
      JSON.stringify({ startPath: "/control/auth/oidc/start", provider: "google" }),
    );
    expect(readOidcSignInDocumentEntry()).toEqual({
      startPath: "/control/auth/oidc/start",
      provider: "google",
    });
  });

  it.each([
    "not json",
    JSON.stringify({ startPath: "https://elsewhere.example.test/start", provider: "google" }),
    JSON.stringify({ startPath: "//elsewhere.example.test/start", provider: "google" }),
    JSON.stringify({ startPath: "/auth/oidc/start", provider: "unknown" }),
  ])("offers nothing for a malformed or off-origin entry: %s", (raw) => {
    document.documentElement.setAttribute(attribute, raw);
    expect(readOidcSignInDocumentEntry()).toBeNull();
  });

  it("asks to return to the current page", () => {
    expect(
      oidcSignInHref("/control/auth/oidc/start", {
        pathname: "/control/chat/main",
        search: "?a=1",
      }),
    ).toBe("/control/auth/oidc/start?returnTo=%2Fcontrol%2Fchat%2Fmain%3Fa%3D1");
  });
});
