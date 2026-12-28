import type { Command } from "commander";
import type {
  CronItemsListResult,
  CronItemsOpenResult,
} from "../../../packages/gateway-protocol/src/schema/cron.js";
import { defaultRuntime } from "../../runtime.js";
import { addGatewayClientOptions, callGatewayFromCli } from "../gateway-rpc.js";
import { CronCliError } from "./cron-cli-error.js";
import { createCronOutputCommand } from "./output-mode.js";
import { handleCronCliError, printCronJson } from "./shared.js";

function requireArgument(value: unknown, name: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    throw new CronCliError(name + " is required");
  }
  return text;
}

export function registerCronItemsCommands(cron: Command) {
  addGatewayClientOptions(
    createCronOutputCommand(cron, "items")
      .description("List the item links in an automation's result conversation")
      .argument("<conversation>", "Session key of the result conversation")
      .action(async (conversationArg, opts) => {
        try {
          const sessionKey = requireArgument(conversationArg, "conversation");
          const res = (await callGatewayFromCli("cron.items.list", opts, {
            sessionKey,
          })) as CronItemsListResult;
          if (opts.json) {
            printCronJson(res);
            return;
          }
          if (res.items.length === 0) {
            defaultRuntime.log("This result has no item links.");
            return;
          }
          for (const item of res.items) {
            defaultRuntime.log(item.title + "\t" + (item.url ?? item.ref));
          }
        } catch (err) {
          handleCronCliError(err);
        }
      }),
  );
  addGatewayClientOptions(
    createCronOutputCommand(cron, "open-item")
      .description("Open the conversation for an item in an automation result")
      .argument("<ref>", "Item reference from an item link")
      .action(async (refArg, opts) => {
        try {
          const ref = requireArgument(refArg, "ref");
          const res = (await callGatewayFromCli("cron.items.open", opts, {
            ref,
          })) as CronItemsOpenResult;
          if (opts.json) {
            printCronJson(res);
            return;
          }
          defaultRuntime.log((res.created ? "Opened " : "Reopened ") + res.sessionKey);
        } catch (err) {
          handleCronCliError(err);
        }
      }),
  );
}
