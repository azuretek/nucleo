---
summary: "SecretRef sources, id formats, validation rules, and provider configuration"
read_when:
  - Writing SecretRefs for provider credentials and auth profiles
  - Configuring the env, file, exec, and store providers
title: "SecretRef contract and provider config"
---

This page lists the SecretRef sources, their `id` formats, and the settings for each provider.

## SecretRef contract

A SecretRef always has exactly these three fields:

```json5
{ source: "env" | "file" | "exec" | "store", provider: "default", id: "..." }
```

`env` and `store` work without a provider entry when `provider` is the default alias (`default`, or `secrets.defaults.env` / `secrets.defaults.store`). Every other alias, and all `file` and `exec` refs, need a `secrets.providers` entry with the same `source`.

If you change a default alias, refs that still name the old alias need a matching provider entry.

Run `openclaw doctor --fix` to update older refs that have no `provider`. Doctor backs up config and auth databases first, removes extra fields, and reports what it removed.

In every tab, `provider` must match `^[a-z][a-z0-9_-]{0,63}$`.

<Tabs>
  <Tab title="env">
    ```json5
    { source: "env", provider: "default", id: "OPENAI_API_KEY" }
    ```

    Shorthand strings also work on SecretRef fields:

    ```json5
    "${OPENAI_API_KEY}"
    "$OPENAI_API_KEY"
    ```

    `id` must match `^[A-Z][A-Z0-9_]{0,127}$`.

  </Tab>
  <Tab title="file">
    ```json5
    { source: "file", provider: "filemain", id: "/providers/openai/apiKey" }
    ```

    `id` must be an absolute JSON pointer (`/...`), or `value` for a `singleValue` provider. In a pointer, write `~` as `~0` and `/` as `~1`.

  </Tab>
  <Tab title="exec">
    ```json5
    { source: "exec", provider: "vault", id: "providers/openai/apiKey#value" }
    ```

    `id` must match `^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,255}$`. It can include a selector such as `secret#json_key`, but not `.` or `..` as a path segment.

  </Tab>
  <Tab title="store">
    ```json5
    { source: "store", provider: "default", id: "OPENAI_API_KEY" }
    ```

    `id` must match `^[A-Z][A-Z0-9_]{0,127}$`. Only the Gateway-wide team scope is supported.

  </Tab>
</Tabs>

## Provider config

Define providers under `secrets.providers`:

```json5
{
  secrets: {
    providers: {
      default: { source: "env" },
      teamstore: { source: "store" },
      filemain: {
        source: "file",
        path: "~/.openclaw/secrets.json",
        mode: "json", // or "singleValue"
      },
      vault: {
        source: "exec",
        command: "/usr/local/bin/openclaw-vault-resolver",
        args: ["--profile", "prod"],
        passEnv: ["PATH", "VAULT_ADDR"],
        jsonOnly: true,
      },
      "team-secrets": {
        source: "exec",
        pluginIntegration: {
          pluginId: "acme-secrets",
          integrationId: "secret-store",
        },
      },
    },
    defaults: {
      env: "default",
      file: "filemain",
      exec: "vault",
      store: "teamstore",
    },
  },
}
```

<Accordion title="Env provider">

| Key         | Default  | Meaning                                                |
| ----------- | -------- | ------------------------------------------------------ |
| `allowlist` | Any name | Exact variable names to allow. `[]` denies every name. |

A missing or empty variable fails. OpenClaw does not try another credential.

</Accordion>

<Accordion title="File provider">

| Key         | Default  | Meaning                                                                                         |
| ----------- | -------- | ----------------------------------------------------------------------------------------------- |
| `path`      | Required | The file to read.                                                                               |
| `mode`      | `json`   | `json` reads a JSON object. `singleValue` returns the file contents without a trailing newline. |
| `timeoutMs` | `5000`   | Read timeout.                                                                                   |
| `maxBytes`  | 1 MiB    | Largest file to read.                                                                           |

The file must be private and owned by the Gateway user. Symlinks and hardlinks are rejected. On Windows, resolution fails if OpenClaw cannot verify the file's ACL; move the file to a path where it can.

If you see `must not be hardlinked`, replace the file with a new private copy. On Linux or macOS, run this as the Gateway user with your credential path:

```bash
(
  set -eu
  umask 077
  credential_path="$HOME/.openclaw/secrets.json"
  replacement="$(mktemp "${credential_path}.XXXXXX")"
  trap 'rm -f "$replacement"' EXIT
  cat "$credential_path" > "$replacement"
  chmod 600 "$replacement"
  mv -f "$replacement" "$credential_path"
)
```

Then run `openclaw secrets reload`, or start the Gateway if it was down. The [1Password integration](/gateway/secrets/integration-examples#1password) has its own setting for hardlinked token files.

</Accordion>

<Accordion title="Exec provider">

| Key                 | Default             | Meaning                                                                                                      |
| ------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------ |
| `command`           | Required            | Absolute path to the program. It runs without a shell.                                                       |
| `args`              | None                | Arguments.                                                                                                   |
| `env`, `passEnv`    | None                | Variables to set, and names to pass through from the Gateway.                                                |
| `trustedDirs`       | None                | Limit programs to these directories.                                                                         |
| `timeoutMs`         | `5000`              | Total time limit.                                                                                            |
| `noOutputTimeoutMs` | Same as `timeoutMs` | Time limit without output.                                                                                   |
| `maxOutputBytes`    | 1 MiB               | Largest output.                                                                                              |
| `jsonOnly`          | `true`              | Set `false` to accept plain text output when one id is requested.                                            |
| `pluginIntegration` | None                | Use a plugin's resolver instead of `command` and `args`. The plugin must be installed, enabled, and trusted. |
| `write`             | None                | Command `openclaw secrets put` runs; see [write values](#write-values-through-a-provider). None: read-only.  |

`command` must not be a symlink or writable by group or others. On Linux and macOS it must be owned by the Gateway user. For a package-manager shim, use the real path from `realpath "$(command -v vault)"`. On Windows, use a path whose ACL OpenClaw can verify.

[`config validate`](/cli/config#config-validate) checks these path rules. It does not run the program.

Request on stdin:

```json
{ "protocolVersion": 1, "provider": "vault", "ids": ["providers/openai/apiKey"] }
```

Response on stdout:

```jsonc
{ "protocolVersion": 1, "values": { "providers/openai/apiKey": "<openai-api-key>" } }
```

Optional per-id errors:

```json
{
  "protocolVersion": 1,
  "values": {},
  "errors": { "providers/openai/apiKey": { "code": "NOT_FOUND" } }
}
```

OpenClaw shows the codes `NOT_FOUND` and `AMBIGUOUS_DUPLICATE_KEY` with the provider and id. It accepts other codes and fields such as `message`, but does not show them because they could contain a secret.

</Accordion>

<Accordion title="Store provider">

Reads the [shared secret store](/gateway/secrets/secret-store-and-egress#shared-secret-store). It has no settings. `secrets.defaults.store` chooses its default alias.

</Accordion>

## Write values through a provider

`openclaw secrets put --provider <alias> <id>` and the Gateway method `secrets.put` write one value to the place a SecretRef `{ source, provider: <alias>, id }` reads it from, so a setup tool can keep a credential in whichever backend the Gateway is configured with instead of naming one. The value is read from standard input (or a no-echo prompt on a terminal) and travels only on standard input after that: never in an argument, a log line, a process listing or an error.

```bash
printf '%s' "$NEW_TOKEN" | openclaw secrets put --provider default SERVICE_API_TOKEN
printf '%s' "$NEW_TOKEN" | openclaw secrets put --provider onepassword "Automation/Service/credential"
```

What each provider source does with a write:

| Source                          | Write behavior                                                                                                                                                                                                                           |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store`                         | Writes a `secret` entry to the shared secret store, the same write as `openclaw secrets store set`. The id must be a store name (`^[A-Z][A-Z0-9_]{0,127}$`). The built-in default store alias works without a `secrets.providers` entry. |
| `exec` with `pluginIntegration` | Runs the write command the plugin's manifest declares (`secretProviderIntegrations.<id>.write`), with the request on stdin. A plugin integration without one is refused.                                                                 |
| `exec` with a manual `command`  | Runs the provider's `write.command`, with the request on stdin. A manual exec provider without a `write` entry is refused.                                                                                                               |
| `env`                           | Refused: OpenClaw does not write the Gateway's environment. Set the variable where that environment comes from.                                                                                                                          |
| `file`                          | Refused: OpenClaw does not write the provider's file. Edit it with its own tool.                                                                                                                                                         |

Every refusal exits `2` from the CLI and returns `INVALID_REQUEST` from the Gateway, naming the reason; nothing is written. A write command that fails exits `1` (`UNAVAILABLE`).

After a successful write through a running Gateway, refs that already read `{ source, provider, id }` are refreshed cold, as `secrets.store set` does, and the response says so with `reloaded: true`. A write made while the Gateway is stopped takes effect at its next start. The method needs `operator.admin`.

A manual exec provider declares its write command beside its read command. Both commands read their request from stdin, so one resolver can serve both, told apart by its arguments:

```json5
{
  secrets: {
    providers: {
      vault: {
        source: "exec",
        command: "/opt/vault-resolver/bin/resolve",
        args: ["--read"],
        passEnv: ["HOME", "PATH"],
        trustedDirs: ["/opt/vault-resolver/bin"],
        write: {
          command: "/opt/vault-resolver/bin/resolve",
          args: ["--write"],
          timeoutMs: 30000,
        },
      },
    },
  },
}
```

Write request payload (stdin of the write command):

```json
{
  "protocolVersion": 1,
  "provider": "onepassword",
  "id": "Automation/Service/credential",
  "value": "<value>"
}
```

Response payload (stdout):

```json
{ "protocolVersion": 1, "ok": true }
```

or, when the backend refused the write:

```json
{
  "protocolVersion": 1,
  "ok": false,
  "error": { "message": "vault Automation is read-only for this account" }
}
```

A write command runs under the same trust rules as the read command beside it. For a plugin integration that is the materialized Node executable and an in-plugin script, with the integration's `env`/`passEnv` allowlist. For a manual exec provider, `write.command` must pass the checks `command` does (an absolute path that is not a symlink, not group- or world-writable, owned by the current user on POSIX, and inside `trustedDirs` when that is set), and it runs with the provider's own `env`/`passEnv` allowlist and `trustedDirs`; `write` has no environment or trust settings of its own. [`config validate`](/cli/config#config-validate) checks `write.command` with the read command. Both kinds take `timeoutMs` and `noOutputTimeoutMs` from the `write` entry (default 30 seconds). Writes are refused while the Gateway runs as an update rehearsal, so a rehearsal never changes serving credentials.

### Security considerations for writes

- The value is registered for log redaction before any check runs, so a failure at any stage cannot print it through downstream logging.
- OpenClaw never shows a write command's stderr or raw stdout, and reports a non-zero exit only by its code, because a backend may echo what it was given. The `error.message` of an `ok: false` response is shown with every occurrence of the value removed and cut to 512 characters; a write command should still keep values out of it.
- `secrets.put` is an admin-scoped control-plane write, like `secrets.store.set`. It can replace a credential the Gateway uses, so grant `operator.admin` only to clients that should.
- A write integration can only be declared by a plugin OpenClaw already trusts to resolve secrets (bundled, or installed from a managed root, and active). Disabling the plugin removes both its read and write paths.
- A manual write command is declared in Gateway config, by whoever can already set the provider's read command, and passes the same path trust checks before it runs. Removing the `write` entry makes the provider read-only again.
