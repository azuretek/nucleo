---
summary: "SecretRef sources, id grammar, validation rules, and provider configuration"
read_when:
  - Writing SecretRefs for provider credentials and SQLite auth-profile refs
  - Configuring the env, file, exec, and store providers
title: "SecretRef contract and provider config"
---

This page is the SecretRef reference: the accepted sources and their id grammars, the validation rules, and the provider configuration blocks that back them.

## SecretRef contract

One object shape everywhere:

```json5
{ source: "env" | "file" | "exec" | "store", provider: "default", id: "..." }
```

`env` and `store` refs have an implicit provider at their source's effective default alias: `secrets.defaults.env` or `secrets.defaults.store`, falling back to `default` when unset. A matching same-source `secrets.providers` entry takes precedence; otherwise, the ref uses the built-in reader without a provider entry.

Structured refs always include `provider`. Run `openclaw doctor --fix` for older
objects containing only `source` and `id`. Doctor adds the source's configured
default provider to registered config credentials. Stored auth-profile refs keep
their historical `default` provider, independently of config defaults. Doctor
backs up config and auth databases before rewriting them; updates run the same
repair. The Plugin SDK's input coercion remains compatible, and SDK auth writes
save refs in the current format.

SecretRefs contain exactly those three fields. If an older providerless ref in
a registered config credential or auth profile includes other fields, Doctor
reports their removal and preserves the original config or auth row in its
backup or source archive before writing the current-format ref. Opaque values outside
registered credential paths stay unchanged. New SDK auth writes reject extended
inputs before changing stored or published state.
Keep that metadata separately and explicitly call `coerceSecretRef` to choose
the current-format reference before saving.

Other aliases and all `file`/`exec` refs require a registered `secrets.providers` entry with the same `source`. Changing a source's default does not rewrite explicit refs: a ref that still names `default` after an override must match a registered same-source provider, or resolution fails.

<Tabs>
  <Tab title="env">
    ```json5
    { source: "env", provider: "default", id: "OPENAI_API_KEY" }
    ```

    Shorthand strings are also accepted on SecretInput fields:

    ```json5
    "${OPENAI_API_KEY}"
    "$OPENAI_API_KEY"
    ```

    Validation:

    - `provider` must match `^[a-z][a-z0-9_-]{0,63}$`
    - `id` must match `^[A-Z][A-Z0-9_]{0,127}$`

  </Tab>
  <Tab title="file">
    ```json5
    { source: "file", provider: "filemain", id: "/providers/openai/apiKey" }
    ```

    Validation:

    - `provider` must match `^[a-z][a-z0-9_-]{0,63}$`
    - `id` must be an absolute JSON pointer (`/...`), or the literal `value` for `singleValue` providers
    - RFC 6901 escaping in segments: `~` becomes `~0`, `/` becomes `~1`

  </Tab>
  <Tab title="exec">
    ```json5
    { source: "exec", provider: "vault", id: "providers/openai/apiKey#value" }
    ```

    Validation:

    - `provider` must match `^[a-z][a-z0-9_-]{0,63}$`
    - `id` must match `^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,255}$` (supports selectors such as `secret#json_key`)
    - `id` must not contain `.` or `..` as slash-delimited path segments (for example `a/../b` is rejected)

  </Tab>
  <Tab title="store">
    ```json5
    { source: "store", provider: "default", id: "OPENAI_API_KEY" }
    ```

    Validation:

    - `provider` must match `^[a-z][a-z0-9_-]{0,63}$`
    - `id` uses the environment-name grammar `^[A-Z][A-Z0-9_]{0,127}$`
    - Only the Gateway-wide team scope is resolved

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

Provider aliases are source-specific. A matching explicit provider entry wins; if an `env` or `store` default alias is also used by an entry for another source, that source's built-in provider wins. Non-default aliases and `file` or `exec` providers must resolve to an explicit entry with the matching source.

Read-only inspection recognizes valid `store` bindings without opening the database. That is configuration evidence, not proof that the value exists: credential availability stays unknown until runtime resolution.

<Accordion title="Env provider">
- Optional exact-name allowlist via `allowlist`. A matching explicit env provider enforces this list even when it is the selected default. Omit the list to allow any name; use `[]` to deny every name.
- Missing or empty env values fail resolution. An explicit env SecretRef remains authoritative and does not fall through to another credential or auth profile.

</Accordion>

<Accordion title="File provider">
- Reads the local file at `path`.
- `mode: "json"` (default) expects a JSON object payload and resolves `id` as a JSON pointer.
- `mode: "singleValue"` expects ref id `"value"` and returns the raw file contents (trailing newline stripped).
- Path must be a private regular file with one hard link and pass ownership/permission checks. Symlinks and hardlinked files are rejected; `timeoutMs` (default 5000) and `maxBytes` (default 1 MiB) bound the read.
- Windows ACL checks: resolution fails if ACL verification is unavailable for the path. Move the secret to a path whose ACLs OpenClaw can verify; there is no provider-level bypass.

If an upgrade reports `must not be hardlinked`, copy the contents into a new private
file and replace the configured path. Changing permissions alone does not break
hardlinks. On Linux or macOS, run this as the Gateway user, using the actual
credential path in an existing private directory:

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

This preserves the configured path and contents while creating a single-link,
`0600` file. Other names for the old inode remain unchanged. Run
`openclaw secrets reload` for a running Gateway; if startup failed, repair the file
before starting the Gateway again. See [activation behavior](/gateway/secrets/operations#activation-triggers).
The [1Password integration](/gateway/secrets/integration-examples#1password) retains
its separate, explicit allowance for broker-token hardlinks.

</Accordion>

<Accordion title="Exec provider">
- Runs the configured absolute binary path directly, no shell.
- `command` must not be a symlink, must not be group- or world-writable, and on POSIX must be owned by the current user. For package-manager shims, resolve the real binary path (for example with `realpath "$(command -v vault)"`) and configure that absolute path. Use `trustedDirs` to restrict executables to approved directories.
- [`config validate`](/cli/config#config-validate) checks every manual exec command path without executing providers. Config writes and dry runs check only changed or newly referenced providers, so an unrelated inactive provider does not block repairs. These are path trust checks, not proof that a provider can execute or return a secret.
- Supports `timeoutMs` (default 5000), `noOutputTimeoutMs` (default equals `timeoutMs`), `maxOutputBytes` (default 1 MiB), `env`/`passEnv` allowlist, and `trustedDirs`.
- `jsonOnly` defaults to `true`. With `jsonOnly: false` and a single requested id, plain non-JSON stdout is accepted as that id's value.
- Optional `write` (`command`, `args`, `timeoutMs`, `noOutputTimeoutMs`) declares the command `openclaw secrets put` runs for this provider; see [write values through a provider](#write-values-through-a-provider). Without it the provider is read-only.
- Windows ACL checks: resolution fails if ACL verification is unavailable for the command path. Use a command path whose ACLs OpenClaw can verify; there is no provider-level bypass.
- Plugin-managed exec providers can use `pluginIntegration` instead of a copied `command`/`args`. OpenClaw resolves the current command details from the installed plugin manifest during startup/reload; if the plugin is disabled, removed, untrusted, or no longer declares the integration, active SecretRefs on that provider cannot resolve.

Request payload (stdin):

```json
{ "protocolVersion": 1, "provider": "vault", "ids": ["providers/openai/apiKey"] }
```

Response payload (stdout):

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

`code` is an optional machine-readable diagnostic. OpenClaw displays the recognized
codes `NOT_FOUND` and `AMBIGUOUS_DUPLICATE_KEY` with the provider and ref id. Other
codes and free-form fields such as `message` are accepted for protocol-v1 compatibility
but are not displayed because resolver output can contain credential material.

</Accordion>

<Accordion title="Store provider">
- Reads values from OpenClaw's shared state database, using the configured `database.families.state` engine (SQLite or PostgreSQL). CLI commands that authenticate to a local Gateway read store-backed `gateway.auth.*` refs from that same engine.
- The provider has no connection settings. `secrets.defaults.store` selects its default alias.
- Only team scope is resolved. Identity scope is not supported yet.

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
