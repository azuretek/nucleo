import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Command } from "commander";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { callGatewayFromCli, type GatewayRpcOpts } from "./gateway-rpc.js";
import { applyParentDefaultHelpAction } from "./program/parent-default-help.js";

type UsersCliOpts = GatewayRpcOpts & {
  to?: string;
  into?: string;
  issuer?: string;
  subject?: string;
};

const DEFAULT_USERS_TIMEOUT_MS = 10_000;

function addUsersGatewayOptions(command: Command) {
  return command
    .option("--url <url>", "Gateway WebSocket URL (defaults to gateway.remote.url when configured)")
    .option("--token <token>", "Gateway token (if required)")
    .option("--timeout <ms>", "Timeout in ms", String(DEFAULT_USERS_TIMEOUT_MS))
    .option("--json", "Output JSON", false);
}

type UserProfile = { id?: string; displayName?: string | null; emails?: string[] };
type UsersListResult = { profiles?: UserProfile[]; profile?: UserProfile };

function writeUsersList(result: unknown, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const response = result as UsersListResult;
  const profiles = response.profiles ?? (response.profile ? [response.profile] : []);
  if (profiles.length === 0) {
    process.stdout.write("No user profiles found.\n");
    return;
  }
  for (const profile of profiles) {
    process.stdout.write(
      `${sanitizeTerminalText(profile.id ?? "")}\t${sanitizeTerminalText(profile.displayName ?? "")}\t${sanitizeTerminalText((profile.emails ?? []).join(","))}\n`,
    );
  }
}

function writeJson(result: unknown): void {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function writeOidcSubjects(result: unknown): void {
  const bindings = isRecord(result) && Array.isArray(result.bindings) ? result.bindings : [];
  if (bindings.length === 0) {
    process.stdout.write("No OpenID Connect subjects are bound to this profile.\n");
    return;
  }
  for (const binding of bindings) {
    if (!isRecord(binding)) {
      continue;
    }
    const issuer = typeof binding.issuer === "string" ? binding.issuer : "";
    const subject = typeof binding.subject === "string" ? binding.subject : "";
    const boundAt =
      typeof binding.boundAt === "number" ? new Date(binding.boundAt).toISOString() : "";
    process.stdout.write(
      `${sanitizeTerminalText(issuer)}\t${sanitizeTerminalText(subject)}\t${boundAt}\n`,
    );
  }
}

export function registerUsersCli(program: Command) {
  const users = program
    .command("users")
    .description("Manage durable user profiles and email aliases");

  addUsersGatewayOptions(
    users
      .command("list")
      .description("List durable user profiles")
      .action(async (opts: UsersCliOpts) => {
        const signal = getAsyncWorkSignal();
        try {
          const result = await callGatewayFromCli(
            "users.list",
            opts,
            {},
            { scopes: ["operator.read"] },
          );
          if (!signal?.aborted) {
            writeUsersList(result, opts.json === true);
          }
        } catch (error) {
          if (!signal?.aborted) {
            throw error;
          }
        }
      }),
  );

  addUsersGatewayOptions(
    users
      .command("link-email <email>")
      .description("Link an email alias to a user profile")
      .requiredOption("--to <profileId>", "Target profile id")
      .action(async (email: string, opts: UsersCliOpts) => {
        const result = await callGatewayFromCli(
          "users.linkEmail",
          opts,
          { email, targetProfileId: opts.to },
          { scopes: ["operator.admin"] },
        );
        writeUsersList(result, opts.json === true);
      }),
  );

  addUsersGatewayOptions(
    users
      .command("merge <sourceProfileId>")
      .description("Merge a duplicate user profile into a surviving profile")
      .requiredOption("--into <targetProfileId>", "Surviving profile id")
      .action(async (sourceProfileId: string, opts: UsersCliOpts) => {
        const result = await callGatewayFromCli(
          "users.merge",
          opts,
          { sourceProfileId, targetProfileId: opts.into },
          { scopes: ["operator.admin"] },
        );
        if (opts.json === true) {
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
          return;
        }
        if (!isRecord(result.profile) || typeof result.profile.id !== "string") {
          throw new Error("Invalid users.merge response: missing survivor profile ID");
        }
        process.stdout.write(
          `Survivor: ${sanitizeTerminalText(result.profile.id)}\n` +
            `Retired profile: ${sanitizeTerminalText(sourceProfileId)}\n` +
            "History keeps its original attribution; logins, links, and accounts follow the survivor.\n",
        );
      }),
  );

  addUsersGatewayOptions(
    users
      .command("oidc-subjects <profileId>")
      .description("List the OpenID Connect subjects bound to a user profile")
      .action(async (profileId: string, opts: UsersCliOpts) => {
        const result = await callGatewayFromCli(
          "users.listOidcSubjects",
          opts,
          { profileId },
          { scopes: ["operator.admin"] },
        );
        if (opts.json === true) {
          writeJson(result);
          return;
        }
        writeOidcSubjects(result);
      }),
  );

  addUsersGatewayOptions(
    users
      .command("unbind-oidc <profileId>")
      .description("Release a user profile's OpenID Connect subject so a new one can bind")
      .requiredOption("--issuer <url>", "Issuer URL of the binding")
      .requiredOption("--subject <sub>", "Bound subject, as listed by oidc-subjects")
      .action(async (profileId: string, opts: UsersCliOpts) => {
        const result = await callGatewayFromCli(
          "users.unbindOidcSubject",
          opts,
          { profileId, issuer: opts.issuer, subject: opts.subject },
          { scopes: ["operator.admin"] },
        );
        if (opts.json === true) {
          writeJson(result);
          return;
        }
        if (!isRecord(result) || result.removed !== true) {
          process.stdout.write("No binding for that subject; nothing was removed.\n");
          return;
        }
        const revoked = typeof result.revokedSessions === "number" ? result.revokedSessions : 0;
        process.stdout.write(
          `Released the subject from ${sanitizeTerminalText(profileId)}; ${revoked} Control UI session${revoked === 1 ? "" : "s"} signed out.\n` +
            "The next sign-in with this profile's email binds its new subject.\n",
        );
      }),
  );

  applyParentDefaultHelpAction(users);
}
