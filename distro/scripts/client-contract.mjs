#!/usr/bin/env node
// Whether a Núcleo release changed what the Núcleo app depends on, and telling the app when it did.
//
// The Núcleo app (azuretek/nucleo-client) reads things from the gateway that no type system checks: the
// Control UI shell's marker attributes, the hello fields its About names, the product and client
// identity globals, the pairing close and its reason strings, the chat.send frame its reconnect shim
// rewrites, and the classes and values its chrome borrows. Each of those is a spec in the app's
// core/spec, and the files here that produce them are listed in nucleo.json's clientContract, the one
// owner of that list. When a release changes one of them, this sends the app a repository_dispatch
// naming the release, and the app's own workflow opens the pull request that moves its pin
// (core/spec/gateway-release.json) to it, so the app's gate runs against the release and its merge
// ships an app dev build.
//
// "Changed" is the diff from the release before this one to this release: a dev release names only
// what changed since the last one, and so does this. A release with no earlier release to compare
// with sends the dispatch, because a bump that was not needed costs one app build while a contract
// change nobody heard about costs a broken app.
//
//   node distro/scripts/client-contract.mjs check                        # the list is valid and every path exists
//   node distro/scripts/client-contract.mjs decide --tag <tag> [--base <commit>] [--head <commit>]
//   node distro/scripts/client-contract.mjs dispatch --tag <tag> [--base <commit>] [--head <commit>] [--dry-run] [--rehearsal]
//
// dispatch sends with the token in NUCLEO_CLIENT_TRAIN_TOKEN, which the release job mints from the
// release-train GitHub App. With no token it says the train is not connected and exits 0, so the
// release is never held up by the app's half. --rehearsal sends whatever the diff says, marked so the
// app opens its pull request as a draft and closes it at once; it is how the whole chain is proved
// without moving the pin. --root points at another checkout, for the tests.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { previousReleaseTag } from "./release-notes.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, "..", "..");
// A repository_dispatch carries at most ten top-level client_payload properties and a bounded body,
// so the list of touched files is capped; the app's pull request links the release for the rest.
export const MAX_TOUCHED = 50;

/** The manifest under root. */
function readManifest(root) {
  return JSON.parse(readFileSync(join(root, "distro", "nucleo.json"), "utf8"));
}

/** The clientContract block of the manifest under root. */
export function readContract(root = REPO_ROOT) {
  return readManifest(root).clientContract;
}

/**
 * What is wrong with the contract block, as sentences. exists(path) says whether a path is in the tree
 * and isDir(path) whether it is a directory, so a listed file that moved fails here instead of
 * silently matching nothing.
 */
export function contractProblems(contract, { exists = () => true, isDir = () => false } = {}) {
  const problems = [];
  if (!contract || typeof contract !== "object") return ["nucleo.json has no clientContract block"];
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(String(contract.repo || ""))) {
    problems.push("clientContract.repo must be owner/name, got " + JSON.stringify(contract.repo));
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(contract.event || ""))) {
    problems.push(
      "clientContract.event must be a lower-case dispatch type, got " +
        JSON.stringify(contract.event),
    );
  }
  if (!Array.isArray(contract.paths) || contract.paths.length === 0) {
    problems.push("clientContract.paths must list at least one path");
    return problems;
  }
  const seen = new Set();
  for (const [i, entry] of contract.paths.entries()) {
    const at = "clientContract.paths[" + i + "]";
    const p = entry?.path;
    if (typeof p !== "string" || !p || p.startsWith("/") || p.split("/").includes("..")) {
      problems.push(
        at + ": path must be relative to the repository root, got " + JSON.stringify(p),
      );
      continue;
    }
    if (seen.has(p)) problems.push(at + ": " + p + " is listed twice");
    seen.add(p);
    if (
      !Array.isArray(entry.for) ||
      entry.for.length === 0 ||
      !entry.for.every((s) => /^[a-z0-9-]+\.json$/.test(String(s)))
    ) {
      problems.push(
        at +
          ": for must name the app's core/spec files this path backs, got " +
          JSON.stringify(entry.for),
      );
    }
    if (typeof entry.why !== "string" || !entry.why.trim())
      problems.push(at + ": " + p + " has no why");
    const dir = p.endsWith("/");
    const bare = dir ? p.slice(0, -1) : p;
    if (!exists(bare))
      problems.push(
        at +
          ": " +
          p +
          " is not in the tree; a listed file that moved matches nothing, so update the list",
      );
    else if (dir !== isDir(bare))
      problems.push(
        at +
          ": " +
          p +
          (dir
            ? " is listed as a directory but is a file"
            : " is a directory; list it with a trailing /"),
      );
  }
  return problems;
}

/** The changed files that fall under a contract path, sorted: a file matches its own entry, a directory entry everything below it. */
export function touchedPaths(contract, changed) {
  const entries = (contract?.paths || []).map((e) => e.path);
  const hit = new Set();
  for (const file of changed || []) {
    if (entries.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p))) hit.add(file);
  }
  return [...hit].toSorted();
}

/** Whether to tell the app, and why. changed is null when there was no earlier release to compare with. */
export function decide(contract, changed) {
  if (changed === null) {
    return {
      dispatch: true,
      touched: [],
      reason: "there is no earlier release to compare with, so the app is told",
    };
  }
  const touched = touchedPaths(contract, changed);
  if (touched.length === 0) {
    return {
      dispatch: false,
      touched,
      reason:
        "this release changed none of the " + contract.paths.length + " client contract paths",
    };
  }
  return {
    dispatch: true,
    touched,
    reason:
      "this release changed " +
      touched.length +
      " client contract file" +
      (touched.length === 1 ? "" : "s"),
  };
}

/** The repository_dispatch body. */
export function dispatchBody(contract, { tag, commit, touched, rehearsal = false }) {
  return {
    event_type: contract.event,
    client_payload: {
      tag,
      commit,
      touched: (touched || []).slice(0, MAX_TOUCHED),
      rehearsal: Boolean(rehearsal),
    },
  };
}

/** The files that differ between two commits, or a thrown error naming the diff that failed. */
export function changedFiles({ root = REPO_ROOT, base, head }) {
  const r = spawnSync("git", ["diff", "--name-only", base, head], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0)
    throw new Error(
      "cannot read what changed (git diff " + base + " " + head + "): " + (r.stderr || "").trim(),
    );
  return r.stdout.split("\n").filter(Boolean);
}

function git(root, args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

// The commit of the release before tag, or null when there is none. A tag this clone lacks is read
// through the API, the way the release notes read it.
function previousReleaseCommit(root, repo, tag) {
  const listed = spawnSync(
    "gh",
    [
      "release",
      "list",
      "--repo",
      repo,
      "--limit",
      "50",
      "--json",
      "tagName,isDraft,isPrerelease,createdAt",
    ],
    { encoding: "utf8" },
  );
  if (listed.status !== 0)
    throw new Error("cannot list the releases of " + repo + ": " + (listed.stderr || "").trim());
  const prev = previousReleaseTag(JSON.parse(listed.stdout || "[]"), tag);
  if (!prev) return { prev: null, base: null };
  let base = git(root, ["rev-parse", prev + "^{commit}"]);
  if (!base) {
    const api = spawnSync("gh", ["api", "repos/" + repo + "/commits/" + prev, "--jq", ".sha"], {
      encoding: "utf8",
    });
    base = api.status === 0 ? api.stdout.trim() : null;
  }
  if (!base) throw new Error("cannot resolve the commit of the previous release " + prev);
  return { prev, base };
}

function summary(lines) {
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run" || a === "--rehearsal") out[a.slice(2)] = true;
    else if (a.startsWith("--")) out[a.slice(2)] = argv[++i];
    else out._.push(a);
  }
  return out;
}

function main(argv) {
  const opts = parseArgs(argv);
  const root = opts.root || REPO_ROOT;
  const contract = readContract(root);
  const cmd = opts._[0];
  if (cmd === "check") {
    const problems = contractProblems(contract, {
      exists: (p) => existsSync(join(root, p)),
      isDir: (p) => statSync(join(root, p)).isDirectory(),
    });
    for (const p of problems) console.error(p);
    if (problems.length) return 1;
    console.log("clientContract: " + contract.paths.length + " paths, every one in the tree");
    return 0;
  }
  if (cmd !== "decide" && cmd !== "dispatch") {
    console.error(
      "usage: client-contract.mjs check | decide --tag <tag> [--base <commit>] [--head <commit>] | dispatch --tag <tag> [--base <commit>] [--head <commit>] [--dry-run] [--rehearsal]",
    );
    return 2;
  }
  if (!opts.tag) {
    console.error("--tag is required: the release this run published");
    return 2;
  }
  const head = git(root, ["rev-parse", opts.head || "HEAD"]);
  if (!head) {
    console.error("cannot resolve " + (opts.head || "HEAD"));
    return 1;
  }
  let base = opts.base ? git(root, ["rev-parse", opts.base + "^{commit}"]) : undefined;
  let prev = opts.base || null;
  if (opts.base && !base) {
    console.error("cannot resolve --base " + opts.base);
    return 1;
  }
  if (base === undefined)
    ({ prev, base } = previousReleaseCommit(root, readManifest(root).fork.repo, opts.tag));
  const decision = decide(contract, base ? changedFiles({ root, base, head }) : null);
  const against = prev ? " since " + prev : "";
  console.log(opts.tag + ": " + decision.reason + against + ".");
  for (const f of decision.touched) console.log("  " + f);
  const lines = [
    "### The Núcleo app release train",
    "",
    opts.tag + ": " + decision.reason + against + ".",
  ];
  if (cmd === "decide") return 0;
  if (!decision.dispatch && !opts.rehearsal) {
    summary([...lines, "", "Nothing was sent to " + contract.repo + "."]);
    return 0;
  }
  const body = dispatchBody(contract, {
    tag: opts.tag,
    commit: head,
    touched: decision.touched,
    rehearsal: opts.rehearsal,
  });
  if (opts["dry-run"]) {
    console.log("dry run: would send " + contract.repo + " " + JSON.stringify(body));
    return 0;
  }
  const token = process.env.NUCLEO_CLIENT_TRAIN_TOKEN;
  if (!token) {
    const msg =
      "the app release train is not connected (no NUCLEO_CLIENT_TRAIN_TOKEN, so the release-train App secrets are not set): " +
      contract.repo +
      " was not told about " +
      opts.tag;
    console.log("::warning::" + msg);
    summary([...lines, "", msg + "."]);
    return 0;
  }
  const sent = spawnSync(
    "gh",
    ["api", "-X", "POST", "repos/" + contract.repo + "/dispatches", "--input", "-"],
    {
      input: JSON.stringify(body),
      encoding: "utf8",
      env: { ...process.env, GH_TOKEN: token },
    },
  );
  if (sent.status !== 0) {
    console.error(
      "the dispatch to " + contract.repo + " failed: " + (sent.stderr || sent.stdout || "").trim(),
    );
    return 1;
  }
  const done =
    "sent " +
    contract.repo +
    " a " +
    contract.event +
    " dispatch for " +
    opts.tag +
    (opts.rehearsal ? " (rehearsal)" : "");
  console.log(done);
  summary([...lines, "", done + "."]);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
