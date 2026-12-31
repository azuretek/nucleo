/* @vitest-environment jsdom */

import { afterEach, describe, expect, it } from "vitest";
import { mountFailure } from "./login-gate.test-support.ts";

const attribute = "data-openclaw-oidc-sign-in";

afterEach(() => {
  document.body.replaceChildren();
  document.documentElement.removeAttribute(attribute);
});

async function mountGate(gatewayUrl: string) {
  const element = await mountFailure("", null);
  element.props = { ...element.props, gatewayUrl };
  await element.updateComplete;
  return element;
}

function signInLink(element: HTMLElement) {
  return element.querySelector<HTMLAnchorElement>(".login-gate__oidc-sign-in");
}

describe("login gate OpenID Connect sign-in", () => {
  it("offers the configured provider for the Gateway serving this page", async () => {
    document.documentElement.setAttribute(
      attribute,
      JSON.stringify({ startPath: "/auth/oidc/start", provider: "google" }),
    );
    const element = await mountGate("ws://" + window.location.host);
    const link = signInLink(element);
    expect(link?.textContent).toBe("Sign in with Google");
    expect(link?.getAttribute("href")).toBe(
      "/auth/oidc/start?returnTo=" +
        encodeURIComponent(window.location.pathname + window.location.search),
    );
  });

  it("names a generic provider without a brand", async () => {
    document.documentElement.setAttribute(
      attribute,
      JSON.stringify({ startPath: "/auth/oidc/start", provider: "oidc" }),
    );
    const element = await mountGate("ws://" + window.location.host);
    expect(signInLink(element)?.textContent).toBe("Sign in with single sign-on");
  });

  it("offers nothing without a configured provider", async () => {
    const element = await mountGate("ws://" + window.location.host);
    expect(signInLink(element)).toBeNull();
  });

  it("offers nothing while another Gateway is selected", async () => {
    document.documentElement.setAttribute(
      attribute,
      JSON.stringify({ startPath: "/auth/oidc/start", provider: "google" }),
    );
    const element = await mountGate("wss://other-gateway.example.test");
    expect(signInLink(element)).toBeNull();
  });
});
