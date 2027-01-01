import test from "node:test";
import assert from "node:assert/strict";
import { brand, nucleoContentLinks, nucleoHref } from "./brand.mjs";

const built = new Set(["/", "/install", "/clients", "/clients/pairing"]);

test("a link to one of our pages stays on this site", () => {
  assert.equal(nucleoHref("/install#reach-it-from-elsewhere", built), "/install#reach-it-from-elsewhere");
  assert.equal(nucleoHref("/clients/pairing", built), "/clients/pairing");
});

test("a link to any other docs page goes to OpenClaw's documentation", () => {
  assert.equal(nucleoHref("/gateway/remote#tunnels", built), "https://docs.openclaw.ai/gateway/remote#tunnels");
  assert.equal(nucleoHref("https://docs.openclaw.ai/tools/browser", built), "https://docs.openclaw.ai/tools/browser");
  assert.equal(nucleoHref("https://docs.openclaw.ai/install", built), "/install");
});

test("OpenClaw's site, community and socials are unlinked; support goes to Núcleo", () => {
  for (const href of ["https://openclaw.ai/showcase", "https://discord.gg/clawd", "https://x.com/openclaw"]) {
    assert.equal(nucleoHref(href, built), null, href);
  }
  assert.equal(nucleoHref("https://community.openclaw.ai/t/1", built), brand.supportUrl);
});

test("other links and assets are untouched", () => {
  for (const href of ["https://clawhub.ai", "https://github.com/azuretek/nucleo-client/releases", "/assets/nucleo-dark.svg", "#top"]) {
    assert.equal(nucleoHref(href, built), href, href);
  }
});

test("rendered anchors are rewritten", () => {
  assert.equal(
    nucleoContentLinks('<a href="/gateway/remote">Remote</a> <a href="/install">Install</a>', built),
    '<a href="https://docs.openclaw.ai/gateway/remote">Remote</a> <a href="/install">Install</a>',
  );
});
