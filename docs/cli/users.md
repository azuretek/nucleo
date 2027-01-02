---
summary: "CLI reference for `openclaw users` (profiles, email aliases, duplicate merges, and OpenID Connect subjects)"
read_when:
  - You need to find a durable Gateway profile ID
  - You want to link an email alias or merge duplicate profiles
  - A person whose OpenID Connect account was recreated is refused at sign-in
title: "Users"
---

# `openclaw users`

Manage durable Gateway profiles through the Gateway RPC API. These profiles
identify people; they are separate from the CLI's `--profile` option, which
selects an isolated OpenClaw configuration and state directory.

## Common options

- `--url <url>`: Gateway WebSocket URL; defaults to `gateway.remote.url` when configured.
- `--token <token>`: Gateway token, if required.
- `--timeout <ms>`: RPC timeout in milliseconds; defaults to `10000`.
- `--json`: Print the Gateway result as JSON.

Place these options after the subcommand.

## List profiles

```bash
openclaw users list
openclaw users list --json
```

Requires `operator.read`. Human output lists each profile's ID, display name, and
email aliases. Use the durable IDs when linking or merging profiles.

With `--json`, Ctrl-C or SIGTERM stops a pending list without printing a late
result; the CLI exits with status 130 or 143. Without `--json`, Ctrl-C cancels the
progress spinner and the CLI exits with status 0.

## Link an email alias

```bash
openclaw users link-email person@example.com --to <profile-id>
```

Requires `operator.admin`. Calls `users.linkEmail` to move one email alias to the
target profile. If the previous profile loses its last email, it merges into the
target. Otherwise, it remains a separate profile with its other aliases.

## Merge duplicate profiles

```bash
openclaw users merge <source-profile-id> --into <target-profile-id>
openclaw users merge <source-profile-id> --into <target-profile-id> --json
```

Requires `operator.admin`. Calls `users.merge` with `sourceProfileId` and
`targetProfileId`. Use this when both profiles belong to the same person and the
whole source profile should retire, including when it has no email aliases.

The target must be an existing, unmerged profile distinct from the source.
The shared **Owner** profile cannot be merged in either direction. Repeating an
already completed merge into the same target succeeds. If the source points to
another survivor, the command fails and names that current profile.

On a single-user Gateway, a personal sign-in, such as Tailscale Serve identity
with `gateway.auth.allowTailscale`, creates a durable personal profile next to
the shared **Owner** profile. Turning that sign-in off does not remove it, and
there is no command to delete it or merge it into **Owner**. Token and password
connections keep using **Owner**. The personal profile keeps its email aliases
and saved preferences, and a later sign-in with the same identity reuses it.

Human output names the survivor and retired ID. JSON returns `profile`, the
surviving profile, and `movedAliasKinds`, the alias categories actually moved:
`email`, `provider`, or `channel`. An unchanged repeat returns an empty list.

The survivor keeps its role, display name, primary identity, and conflicting
preferences and account choices. Logins, channel links, and personal accounts
follow the survivor under the existing merge rules. History keeps its original
attribution; previously captured authority for the retired profile does not
transfer. See [Merging duplicate profiles](/concepts/user-model#merging-duplicate-profiles)
for transfer rules and personal `USER.md` handling.

## Release an OpenID Connect subject

```bash
openclaw users oidc-subjects <profile-id>
openclaw users unbind-oidc <profile-id> --issuer https://accounts.example.com --subject <sub>
```

Both require `operator.admin`. `oidc-subjects` calls `users.listOidcSubjects` and
prints each binding's issuer, subject, and when it was bound. `unbind-oidc` calls
`users.unbindOidcSubject` to release one binding, as when a person's provider
account was recreated and their sign-ins are refused because the new account has
a new subject. It signs out the released subject's Control UI sessions and
disconnects the profile's clients. The next sign-in with the profile's email binds
the new subject. A subject bound to a different profile is refused and left in
place. See [OpenID Connect subject bindings](/concepts/user-model#openid-connect-subject-bindings).
