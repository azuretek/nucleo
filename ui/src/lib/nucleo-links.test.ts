import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PR_ATTRIBUTION_FOOTER } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.ts";
import { listDirectoryTreeStrictSync } from "../../../src/infra/directory-walk.js";
import {
  NUCLEO_DOCS_INDEX_PAGES,
  NUCLEO_DOCS_ORIGIN,
  NUCLEO_REPO_URL,
  nucleoDocsUrl,
} from "../../../src/shared/nucleo-links.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DOCS = path.join(REPO, "docs");
const DOCS_BASE = `${NUCLEO_DOCS_ORIGIN}/`;

// Running services Núcleo has no equivalent of; every other OpenClaw link is a regression.
const ALLOWED_OPENCLAW_HOSTS = new Set(["mcp.openclaw.ai", "team.openclaw.ai"]);
const OPENCLAW_LINK =
  /https?:\/\/((?:[a-z0-9-]+\.)*openclaw\.ai)\b|github\.com\/openclaw\/|x\.com\/openclaw\b/giu;

function sourceFiles(dir: string): string[] {
  return listDirectoryTreeStrictSync(dir)
    .filter((entry) => entry.dirent.isFile())
    .map((entry) => entry.relativePath)
    .filter((file) => /\.(ts|tsx)$/u.test(file))
    .filter(
      (file) => !/(\.test\.|\.test-support\.|(^|\/)e2e\/|test-helpers\/|\.generated)/u.test(file),
    )
    .filter((file) => !/i18n\/locales\/(?!en)/u.test(file))
    .map((file) => path.join(dir, file));
}

const SHIPPED = [
  ...sourceFiles(path.join(REPO, "ui/src")),
  path.join(REPO, "src/gateway/control-ui-public-session-render.ts"),
  path.join(REPO, "src/shared/public-session-copy.ts"),
  path.join(REPO, "packages/gateway-protocol/src/schema/user-profile-constants.ts"),
];

/** The site's heading id: markdown-it-anchor's default, which the docs renderer uses. */
function headingId(heading: string): string {
  return encodeURIComponent(heading.trim().toLowerCase().replace(/\s+/gu, "-"));
}

function anchorsOf(file: string): Set<string> {
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  let fenced = false;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (/^\s*(```|~~~)/u.test(line)) {
      fenced = !fenced;
      continue;
    }
    const heading = !fenced && /^#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line);
    if (!heading) {
      continue;
    }
    const slug = headingId(heading[1]!);
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${count}`);
  }
  return anchors;
}

describe("Núcleo links", () => {
  it("sends nobody to OpenClaw from anything the Control UI or the gateway's public pages show", () => {
    const offenders: string[] = [];
    for (const file of SHIPPED) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        for (const match of line.matchAll(OPENCLAW_LINK)) {
          if (match[1] && ALLOWED_OPENCLAW_HOSTS.has(match[1].toLowerCase())) {
            continue;
          }
          offenders.push(`${path.relative(REPO, file)}:${index + 1}: ${match[0]}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it("knows every docs section that is a folder", () => {
    const folders = listDirectoryTreeStrictSync(DOCS)
      .map((entry) => entry.relativePath)
      .filter((file) => file.endsWith(`${path.sep}index.md`))
      .map((file) => file.slice(0, -"/index.md".length).split(path.sep).join("/"))
      .toSorted();
    expect([...NUCLEO_DOCS_INDEX_PAGES].toSorted()).toEqual(folders);
  });

  it("links only to docs pages and anchors that exist", () => {
    const broken: string[] = [];
    const call = /nucleoDocsUrl\(\s*"([^"]*)"\s*\)|nucleoDocsUrl\(\s*\)/gu;
    let checked = 0;
    for (const file of SHIPPED) {
      for (const match of readFileSync(file, "utf8").matchAll(call)) {
        const url = nucleoDocsUrl(match[1] ?? "");
        const [route, anchor] = url.slice(DOCS_BASE.length).split("#");
        const target = !route
          ? "index.md"
          : NUCLEO_DOCS_INDEX_PAGES.has(route!)
            ? `${route}/index.md`
            : `${route}.md`;
        const page = path.join(DOCS, target);
        checked += 1;
        if (!existsSync(page)) {
          broken.push(`${path.relative(REPO, file)}: ${match[0]} -> missing docs/${target}`);
        } else if (anchor && !anchorsOf(page).has(anchor)) {
          broken.push(
            `${path.relative(REPO, file)}: ${match[0]} -> no heading #${anchor} in docs/${target}`,
          );
        }
      }
    }
    expect(checked).toBeGreaterThan(50);
    expect(broken).toEqual([]);
  });

  it("maps a page path onto its page on the site, keeping the anchor", () => {
    expect(nucleoDocsUrl()).toBe(DOCS_BASE);
    expect(nucleoDocsUrl("gateway/remote")).toBe(`${DOCS_BASE}gateway/remote`);
    expect(nucleoDocsUrl("/channels/")).toBe(`${DOCS_BASE}channels`);
    expect(nucleoDocsUrl("web/control-ui#insecure-http")).toBe(
      `${DOCS_BASE}web/control-ui#insecure-http`,
    );
  });

  it("credits Núcleo in pull requests", () => {
    expect(PR_ATTRIBUTION_FOOTER).toContain(`(${NUCLEO_REPO_URL})`);
  });
});

// Gateway, CLI, plugin and package text a person reads. The three exceptions are services, not links:
// the hosted docs search the CLI queries, the doctor's network probe host, and the QA lab's fixtures.
const SERVER_ROOTS = ["src", "extensions", "packages", "scripts/lib"];
const SERVER_EXCEPTIONS = [
  /^src\/cli\/docs-cli\.ts$/u,
  /^src\/commands\/doctor-web-fetch-proxy\.ts$/u,
  /^extensions\/qa-lab\//u,
];
const SERVER_OPENCLAW_LINK =
  /docs\.openclaw\.ai|community\.openclaw\.ai|openclaw\.ai\/(?:showcase|discord)|x\.com\/openclaw\b/u;

function serverFiles(): string[] {
  const files: string[] = [];
  for (const top of SERVER_ROOTS) {
    for (const entry of listDirectoryTreeStrictSync(path.join(REPO, top), {
      maxEntries: 400_000,
      skipDirectory: (dir) =>
        /(^|\/)(node_modules|dist|\.turbo|fixtures|e2e)$/u.test(dir.relativePath),
    })) {
      const rel = `${top}/${entry.relativePath.split(path.sep).join("/")}`;
      if (!entry.dirent.isFile() || !/\.(ts|tsx|json)$/u.test(rel)) {
        continue;
      }
      if (/\.test\.|test-support|test-helpers|\.generated/u.test(rel)) {
        continue;
      }
      if (SERVER_EXCEPTIONS.some((pattern) => pattern.test(rel))) {
        continue;
      }
      files.push(rel);
    }
  }
  return files;
}

describe("Núcleo links outside the Control UI", () => {
  it("sends nobody to OpenClaw from the repo's root scripts", () => {
    for (const entry of listDirectoryTreeStrictSync(REPO, { skipDirectory: () => true })) {
      if (!entry.dirent.isFile() || !/\.(mjs|js|ts)$/u.test(entry.relativePath)) {
        continue;
      }
      const text = readFileSync(path.join(REPO, entry.relativePath), "utf8");
      expect(text.match(SERVER_OPENCLAW_LINK), entry.relativePath).toBeNull();
    }
  });

  it("links the Control UI's boot page to Núcleo", () => {
    const page = readFileSync(path.join(REPO, "ui/index.html"), "utf8");
    expect(page.match(SERVER_OPENCLAW_LINK)).toBeNull();
  });

  it("names Núcleo's source in the agent's instructions when no checkout is found", () => {
    const prompt = readFileSync(
      path.join(REPO, "src/agents/system-prompt-documentation.ts"),
      "utf8",
    );
    expect(prompt).not.toMatch(/github\.com\/openclaw\/openclaw/u);
  });

  it("sends nobody to OpenClaw's docs, forum, showcase or socials from gateway, CLI or plugin text", () => {
    const offenders: string[] = [];
    const files = serverFiles();
    expect(files.length).toBeGreaterThan(1000);
    for (const file of files) {
      readFileSync(path.join(REPO, file), "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (SERVER_OPENCLAW_LINK.test(line)) {
            offenders.push(`${file}:${index + 1}: ${line.trim().slice(0, 140)}`);
          }
        });
    }
    expect(offenders).toEqual([]);
  });
});
