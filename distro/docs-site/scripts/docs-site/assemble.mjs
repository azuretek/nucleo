#!/usr/bin/env node
// Assemble the site's source: Núcleo's pages, the Núcleo app's pages, and the list of changes we carry.
//
//   node scripts/docs-site/assemble.mjs --chela <chela checkout> [--out docs]
//
// Copies distro/docs/site into <out>, the Núcleo app's docs/site into <out>/chela, and fills the
// <!-- nucleo:patches --> marker in changes.md with the carried and retired changes, rendered from
// distro/patches/*.json and nucleo.json at build time, so that page cannot drift from the record and no
// patch pull request has to edit a shared table. It refuses a root-relative link to a page that does not
// exist in either set only when the link is meant to stay here, which is none: the build sends such
// links to OpenClaw's documentation, so this only checks that every page the navigation names exists.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadManifest } from "../../../scripts/manifest.mjs";
import { renderSiteChanges } from "../../../scripts/patches-doc.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(HERE, "../..");
const REPO = path.resolve(SITE, "../..");
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const out = path.resolve(SITE, opt("--out", "docs"));
const chela = opt("--chela");
if (!chela) throw new Error("--chela <checkout of azuretek/chela> is required");

const copy = (from, to) => fs.cpSync(from, to, { recursive: true });
fs.rmSync(out, { recursive: true, force: true });
copy(path.join(REPO, "distro/docs/site"), out);
const chelaPages = path.join(path.resolve(chela), "docs/site");
if (!fs.existsSync(path.join(chelaPages, "index.md"))) throw new Error(`no Núcleo app pages at ${chelaPages}`);
copy(chelaPages, path.join(out, "chela"));

// The carried and retired patches, straight from the patch files.
const manifest = loadManifest(path.join(REPO, "distro/nucleo.json"));
if (manifest.patches.length === 0) throw new Error("distro/patches/ holds no patch files");
const changesPath = path.join(out, "changes.md");
const changes = fs.readFileSync(changesPath, "utf8");
if (!changes.includes("<!-- nucleo:patches -->")) throw new Error("changes.md has no <!-- nucleo:patches --> marker");
fs.writeFileSync(changesPath, changes.replace("<!-- nucleo:patches -->", renderSiteChanges(manifest)));

// Every page the navigation names must exist.
const nav = JSON.parse(fs.readFileSync(path.join(out, "docs.json"), "utf8")).navigation.languages;
const missing = [];
const walk = (entries) => entries.forEach((e) => (typeof e === "string" ? (fs.existsSync(path.join(out, `${e}.md`)) || missing.push(e)) : walk(e.pages ?? [])));
for (const lang of nav) for (const tab of lang.tabs) for (const group of tab.groups) walk(group.pages);
if (missing.length) throw new Error(`the navigation names pages that do not exist: ${missing.join(", ")}`);
console.log(`assembled ${out}: Núcleo pages, Núcleo app pages, ${manifest.patches.length} carried changes`);
