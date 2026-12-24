import test from "node:test";
import assert from "node:assert/strict";
import { brand, nucleoContentLinks, nucleoHref } from "./brand.mjs";

test("docs links stay on this site", () => {
  assert.equal(nucleoHref("https://docs.openclaw.ai/gateway/remote#tunnels"), "/gateway/remote#tunnels");
  assert.equal(nucleoHref("https://docs.openclaw.ai"), "/");
});

test("support, the repository and releases go to Núcleo", () => {
  assert.equal(nucleoHref("https://community.openclaw.ai/t/123"), brand.supportUrl);
  assert.equal(nucleoHref("https://github.com/openclaw/openclaw"), brand.repoUrl);
  assert.equal(nucleoHref("https://github.com/openclaw/openclaw/releases"), brand.releasesUrl);
  assert.equal(nucleoHref("https://github.com/openclaw/openclaw/issues/new?template=bug.yml"), brand.supportUrl);
});

test("OpenClaw resources Núcleo does not have are unlinked", () => {
  for (const href of [
    "https://openclaw.ai/showcase",
    "https://openclaw.ai/discord?from=docs",
    "https://discord.gg/clawd",
    "https://x.com/openclaw",
    "https://www.reddit.com/r/openclaw/",
    "https://openclaw.org",
    "https://github.com/openclaw/openclaw/issues/4242",
    "https://github.com/openclaw/openclaw/blob/main/README.md",
    "https://github.com/openclaw/clawhub",
  ]) {
    assert.equal(nucleoHref(href), null, href);
  }
});

test("other links, and the services the docs describe, are untouched", () => {
  for (const href of ["https://clawhub.ai/skills", "https://mcp.openclaw.ai", "https://x.com/someone", "https://github.com/other/repo", "/relative", "#anchor"]) {
    assert.equal(nucleoHref(href), href, href);
  }
});

test("rendered anchors are rewritten or unwrapped", () => {
  const html = '<p><a href="https://docs.openclaw.ai/start">Start</a> and <a href="https://discord.gg/clawd" rel="nofollow">Discord</a> and <a href="https://clawhub.ai">ClawHub</a></p>';
  assert.equal(
    nucleoContentLinks(html),
    '<p><a href="/start">Start</a> and <span>Discord</span> and <a href="https://clawhub.ai">ClawHub</a></p>',
  );
});
