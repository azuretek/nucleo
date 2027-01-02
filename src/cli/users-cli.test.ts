import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { registerUsersCli } from "./users-cli.js";

const callGatewayFromCli = vi.hoisted(() => vi.fn());
vi.mock("./gateway-rpc.js", () => ({ callGatewayFromCli }));

afterEach(() => {
  vi.restoreAllMocks();
  callGatewayFromCli.mockReset();
});

function createProgram(response: unknown) {
  const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  callGatewayFromCli.mockResolvedValue(response);
  const program = new Command().exitOverride();
  registerUsersCli(program);
  return {
    output,
    run: (...args: string[]) => program.parseAsync(["users", ...args], { from: "user" }),
  };
}

it.each([
  [
    ["link-email", "Ada@example.com", "--to", "p-1"],
    {
      profile: {
        id: "p-1\nshadow",
        displayName: "Ada\tadmin\u001b[2J",
        emails: ["ada@example.com\nnext@example.com"],
      },
    },
    "users.linkEmail",
    expect.objectContaining({ to: "p-1" }),
    { email: "Ada@example.com", targetProfileId: "p-1" },
    "operator.admin",
    "p-1\\nshadow\tAda\\tadmin\tada@example.com\\nnext@example.com\n",
  ],
  [
    ["list"],
    { profiles: [] },
    "users.list",
    expect.any(Object),
    {},
    "operator.read",
    "No user profiles found.\n",
  ],
  [
    ["merge", "p-retired\nforged", "--into", "p-survivor"],
    { profile: { id: "p-survivor" } },
    "users.merge",
    expect.objectContaining({ into: "p-survivor" }),
    { sourceProfileId: "p-retired\nforged", targetProfileId: "p-survivor" },
    "operator.admin",
    "Survivor: p-survivor\nRetired profile: p-retired\\nforged\n" +
      "History keeps its original attribution; logins, links, and accounts follow the survivor.\n",
  ],
  [
    ["oidc-subjects", "p-1"],
    {
      bindings: [{ issuer: "https://accounts.example.test", subject: "sub-1\nforged", boundAt: 0 }],
    },
    "users.listOidcSubjects",
    expect.any(Object),
    { profileId: "p-1" },
    "operator.admin",
    "https://accounts.example.test\tsub-1\\nforged\t1970-01-01T00:00:00.000Z\n",
  ],
  [
    ["oidc-subjects", "p-1"],
    {
      bindings: [
        { issuer: "https://accounts.example.test", subject: { id: "sub-1" } },
        "not-a-binding",
      ],
    },
    "users.listOidcSubjects",
    expect.any(Object),
    { profileId: "p-1" },
    "operator.admin",
    "https://accounts.example.test\t\t\n",
  ],
  [
    ["oidc-subjects", "p-1"],
    { bindings: [] },
    "users.listOidcSubjects",
    expect.any(Object),
    { profileId: "p-1" },
    "operator.admin",
    "No OpenID Connect subjects are bound to this profile.\n",
  ],
  [
    ["unbind-oidc", "p-1", "--issuer", "https://accounts.example.test", "--subject", "sub-1"],
    { removed: true, revokedSessions: 2 },
    "users.unbindOidcSubject",
    expect.objectContaining({ issuer: "https://accounts.example.test", subject: "sub-1" }),
    { profileId: "p-1", issuer: "https://accounts.example.test", subject: "sub-1" },
    "operator.admin",
    "Released the subject from p-1; 2 Control UI sessions signed out.\n" +
      "The next sign-in with this profile's email binds its new subject.\n",
  ],
  [
    ["unbind-oidc", "p-1", "--issuer", "https://accounts.example.test", "--subject", "sub-1"],
    { removed: false, revokedSessions: 0 },
    "users.unbindOidcSubject",
    expect.any(Object),
    { profileId: "p-1", issuer: "https://accounts.example.test", subject: "sub-1" },
    "operator.admin",
    "No binding for that subject; nothing was removed.\n",
  ],
] as const)(
  "routes %j with scoped authority and sanitized output",
  async (args, response, method, options, params, scope, text) => {
    const { output, run } = createProgram(response);
    await run(...args);
    expect(callGatewayFromCli).toHaveBeenCalledWith(method, options, params, { scopes: [scope] });
    expect(output).toHaveBeenCalledWith(text);
  },
);

it("prints the complete merge result as JSON", async () => {
  const result = { profile: { id: "p-survivor", emails: [] }, movedAliasKinds: ["channel"] };
  const { output, run } = createProgram(result);
  await run("merge", "p-retired", "--into", "p-survivor", "--json");
  expect(output.mock.calls).toEqual([[`${JSON.stringify(result, null, 2)}\n`]]);
});

it("prints nothing when users list settles after Ctrl+C", async () => {
  const work = new AsyncWorkScope();
  const { output, run } = createProgram({ profiles: [] });
  callGatewayFromCli.mockImplementation(() => work.beginClose());
  await work.run(() => run("list", "--json"));
  expect(output).not.toHaveBeenCalled();
});
