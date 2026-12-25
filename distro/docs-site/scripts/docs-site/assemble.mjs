#!/usr/bin/env node
// Assemble the site's source: Núcleo's pages, Chela's pages, and the list of changes we carry.
//
//   node scripts/docs-site/assemble.mjs --chela <chela checkout> [--out docs]
//
// Copies distro/docs/site into <out>, Chela's docs/site into <out>/chela, and fills the
// <!-- nucleo:patches --> marker in changes.md with the "Carried" table of distro/docs/PATCHES.md,
// so that page cannot drift from the record. It refuses a root-relative link to a page that does not
// exist in either set only when the link is meant to stay here, which is none: the build sends such
// links to OpenClaw's documentation, so this only checks that every page the navigation names exists.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
if (!fs.existsSync(path.join(chelaPages, "index.md"))) throw new Error(`no Chela pages at ${chelaPages}`);
copy(chelaPages, path.join(out, "chela"));

// The carried patches, straight from the record.
const patches = fs.readFileSync(path.join(REPO, "distro/docs/PATCHES.md"), "utf8");
const section = patches.split(/^## /mu).find((part) => part.startsWith("Carried\n"));
if (!section) throw new Error("PATCHES.md has no Carried section");
const rows = section.split("\n").filter((line) => line.startsWith("|"));
if (rows.length < 3) throw new Error("PATCHES.md's Carried table is empty");
const cells = (line) => line.split("|").slice(1, -1).map((cell) => cell.trim());
const header = cells(rows[0]);
const col = (name) => header.findIndex((h) => h.toLowerCase() === name);
const [since, upstream, subject] = [col("carried since"), col("upstream"), col("subject")];
if ([since, upstream, subject].includes(-1)) throw new Error(`unexpected Carried columns: ${header.join(", ")}`);
const upstreamCell = (value) => {
  const m = /^#(\d+)$/u.exec(value);
  return m ? `[#${m[1]}](https://github.com/openclaw/openclaw/pull/${m[1]})` : value;
};
const table = [
  "| Change | Upstream | Since |",
  "| --- | --- | --- |",
  ...rows.slice(2).map(cells).map((c) => `| ${c[subject].replace(/^./u, (ch) => ch.toUpperCase())} | ${upstreamCell(c[upstream])} | ${c[since]} |`),
].join("\n");
const changesPath = path.join(out, "changes.md");
const changes = fs.readFileSync(changesPath, "utf8");
if (!changes.includes("<!-- nucleo:patches -->")) throw new Error("changes.md has no <!-- nucleo:patches --> marker");
fs.writeFileSync(changesPath, changes.replace("<!-- nucleo:patches -->", `${table}\n\n${rows.length - 2} changes, from [PATCHES.md](https://github.com/azuretek/nucleo/blob/main/distro/docs/PATCHES.md).`));

// Every page the navigation names must exist.
const nav = JSON.parse(fs.readFileSync(path.join(out, "docs.json"), "utf8")).navigation.languages;
const missing = [];
const walk = (entries) => entries.forEach((e) => (typeof e === "string" ? (fs.existsSync(path.join(out, `${e}.md`)) || missing.push(e)) : walk(e.pages ?? [])));
for (const lang of nav) for (const tab of lang.tabs) for (const group of tab.groups) walk(group.pages);
if (missing.length) throw new Error(`the navigation names pages that do not exist: ${missing.join(", ")}`);
console.log(`assembled ${out}: Núcleo pages, Chela pages, ${rows.length - 2} carried changes`);
