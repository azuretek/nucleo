import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PR_ATTRIBUTION_FOOTER } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.ts";
import { listDirectoryTreeStrictSync } from "../../../src/infra/directory-walk.js";
import {
  NUCLEO_REPO_URL,
  NUCLEO_SITE_ORIGIN,
  NUCLEO_SITE_ROUTES,
  OPENCLAW_DOCS_ORIGIN,
  nucleoDocsUrl,
} from "../../../src/shared/nucleo-links.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
/** OpenClaw's docs, as this repository carries them; the same pages docs.openclaw.ai renders. */
const OPENCLAW_DOCS = path.join(REPO, "docs");
/** Núcleo's own pages; the Núcleo app's live in azuretek/chela and are pulled in under chela/. */
const SITE = path.join(REPO, "distro/docs/site");

// Links to OpenClaw that are not documentation: its site, community and socials. A link to OpenClaw's
// docs is expected for every page that is not Núcleo's own; a link to these is a regression.
const OPENCLAW_NON_DOCS =
  /https?:\/\/(?:www\.)?openclaw\.(?:ai|org)(?:[/"'\x60\s)]|$)|community\.openclaw\.ai|openclaw\.ai\/(?:showcase|discord)|x\.com\/openclaw\b|github\.com\/openclaw\/openclaw\b/u;
// docs.azuretek.com was Núcleo's first docs address; it now only redirects.
const RETIRED_SITE = /docs\.azuretek\.com/u;
const SITE_LINK = /https:\/\/nucleo\.azuretek\.com((?:\/[a-z0-9/-]*)?)/gu;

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
  path.join(REPO, "ui/index.html"),
  path.join(REPO, "src/gateway/control-ui-public-session-render.ts"),
  path.join(REPO, "src/shared/public-session-copy.ts"),
  path.join(REPO, "packages/gateway-protocol/src/schema/user-profile-constants.ts"),
];

/** The site's heading id: markdown-it-anchor's default, which both docs sites render. */
function headingId(heading: string): string {
  return encodeURIComponent(heading.trim().toLowerCase().replace(/\s+/gu, "-"));
}

function anchorsOf(file: string): Set<string> {
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  let fenced = false;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (/^\s*(\x60\x60\x60|~~~)/u.test(line)) {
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

/** The file a route names in a docs folder: <route>.md, or <route>/index.md for a section. */
function pageFile(root: string, route: string): string | null {
  const candidates = route ? [`${route}.md`, `${route}/index.md`] : ["index.md"];
  for (const candidate of candidates) {
    if (existsSync(path.join(root, candidate))) {
      return path.join(root, candidate);
    }
  }
  return null;
}

function linesMatching(files: string[], re: RegExp): string[] {
  const hits: string[] = [];
  for (const file of files) {
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, index) => {
        if (re.test(line)) {
          hits.push(`${path.relative(REPO, file)}:${index + 1}: ${line.trim().slice(0, 140)}`);
        }
      });
  }
  return hits;
}

function unknownSiteLinks(files: string[]): string[] {
  const hits: string[] = [];
  for (const file of files) {
    for (const match of readFileSync(file, "utf8").matchAll(SITE_LINK)) {
      const route = (match[1] ?? "").replace(/^\/+|\/+$/gu, "");
      if (!NUCLEO_SITE_ROUTES.has(route)) {
        hits.push(`${path.relative(REPO, file)}: ${match[0]}`);
      }
    }
  }
  return hits;
}

describe("Núcleo links", () => {
  it("knows exactly the pages Núcleo's site renders", () => {
    const nav = JSON.parse(readFileSync(path.join(SITE, "docs.json"), "utf8"));
    const pages: string[] = [];
    const walk = (entries: unknown[]) => {
      for (const entry of entries) {
        if (typeof entry === "string") {
          pages.push(entry === "index" ? "" : entry.replace(/\/index$/u, ""));
        } else if (entry && typeof entry === "object" && "pages" in entry) {
          walk((entry as { pages: unknown[] }).pages);
        }
      }
    };
    for (const lang of nav.navigation.languages) {
      for (const tab of lang.tabs) {
        for (const group of tab.groups) {
          walk(group.pages);
        }
      }
    }
    expect([...NUCLEO_SITE_ROUTES].toSorted()).toEqual(pages.toSorted());
    for (const route of NUCLEO_SITE_ROUTES) {
      if (!route.startsWith("chela")) {
        expect(pageFile(SITE, route), route).not.toBeNull();
      }
    }
  });

  it("sends Núcleo's own pages to its site and every other page to OpenClaw's docs", () => {
    expect(nucleoDocsUrl()).toBe(NUCLEO_SITE_ORIGIN);
    expect(nucleoDocsUrl("update")).toBe(`${NUCLEO_SITE_ORIGIN}/update`);
    expect(nucleoDocsUrl("/chela/pairing/")).toBe(`${NUCLEO_SITE_ORIGIN}/chela/pairing`);
    expect(nucleoDocsUrl("gateway/remote#tunnels")).toBe(
      `${OPENCLAW_DOCS_ORIGIN}/gateway/remote#tunnels`,
    );
    expect(nucleoDocsUrl("channels")).toBe(`${OPENCLAW_DOCS_ORIGIN}/channels`);
  });

  it("links only to docs pages and anchors that exist, on whichever site renders them", () => {
    const broken: string[] = [];
    const call = /nucleoDocsUrl\(\s*"([^"]*)"\s*\)|nucleoDocsUrl\(\s*\)/gu;
    let checked = 0;
    for (const file of SHIPPED) {
      for (const match of readFileSync(file, "utf8").matchAll(call)) {
        const [route = "", anchor] = (match[1] ?? "").replace(/^\/+|\/+$/gu, "").split("#");
        const ours = NUCLEO_SITE_ROUTES.has(route);
        checked += 1;
        if (ours && route.startsWith("chela")) {
          continue;
        }
        const page = pageFile(ours ? SITE : OPENCLAW_DOCS, route);
        if (!page) {
          broken.push(`${path.relative(REPO, file)}: ${match[0]} -> no page ${route || "index"}`);
        } else if (anchor && !anchorsOf(page).has(anchor)) {
          broken.push(`${path.relative(REPO, file)}: ${match[0]} -> no heading #${anchor}`);
        }
      }
    }
    expect(checked).toBeGreaterThan(50);
    expect(broken).toEqual([]);
  });

  it("sends nobody to OpenClaw's site, community or socials from the Control UI", () => {
    expect(linesMatching(SHIPPED, OPENCLAW_NON_DOCS)).toEqual([]);
    expect(linesMatching(SHIPPED, RETIRED_SITE)).toEqual([]);
    expect(unknownSiteLinks(SHIPPED)).toEqual([]);
  });

  it("credits Núcleo in pull requests", () => {
    expect(PR_ATTRIBUTION_FOOTER).toContain(`(${NUCLEO_REPO_URL})`);
  });
});

// Gateway, CLI, plugin and package text a person reads. The QA lab's fixtures are test data.
// Git remotes, package repository fields, provider attribution headers and the web-push contact are
// identifiers services read, not links a person follows, so only OpenClaw's community and socials count.
const SERVER_NON_DOCS =
  /community\.openclaw\.ai|openclaw\.ai\/(?:showcase|discord)|x\.com\/openclaw\b/u;
const SERVER_ROOTS = ["src", "extensions", "packages", "scripts/lib"];
const SERVER_EXCEPTIONS = [/^extensions\/qa-lab\//u];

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
      files.push(path.join(REPO, rel));
    }
  }
  return files;
}

function rootScripts(): string[] {
  return listDirectoryTreeStrictSync(REPO, { skipDirectory: () => true })
    .filter((entry) => entry.dirent.isFile() && /\.(mjs|js|ts)$/u.test(entry.relativePath))
    .map((entry) => path.join(REPO, entry.relativePath));
}

describe("Núcleo links outside the Control UI", () => {
  it("sends nobody to OpenClaw's site, community or socials from gateway, CLI, plugin or root scripts", () => {
    const files = [...serverFiles(), ...rootScripts()];
    expect(files.length).toBeGreaterThan(1000);
    expect(linesMatching(files, SERVER_NON_DOCS)).toEqual([]);
    expect(linesMatching(files, RETIRED_SITE)).toEqual([]);
    expect(unknownSiteLinks(files)).toEqual([]);
  });

  it("names Núcleo's source in the agent's instructions when no checkout is found", () => {
    const prompt = readFileSync(
      path.join(REPO, "src/agents/system-prompt-documentation.ts"),
      "utf8",
    );
    expect(prompt).not.toMatch(/github\.com\/openclaw\/openclaw/u);
  });
});
