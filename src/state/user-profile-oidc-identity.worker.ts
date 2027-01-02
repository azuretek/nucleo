import { executeSqliteQuerySync, executeSqliteQueryTakeFirstSync } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import {
  ensureProfileForEmailInDatabase,
  normalizeProfileEmail,
} from "./user-profile-email.kernel.js";
import {
  publishUserProfileAuthorityChange,
  publishUserProfileIdentityChange,
} from "./user-profile-events.js";
import { publishUserProfilesChange } from "./user-profile-list.js";
import {
  runUserProfileWriteTransaction,
  type UserProfileMutationOptions,
} from "./user-profile-mutation.js";
import { OIDC_IDENTITY_PROVIDER_PREFIX } from "./user-profile-oidc-identity.read.worker.js";
import {
  requireResolvedUserProfileMetadataById,
  selectUserProfileEmailAlias,
  toUserProfile,
  userProfilesDb,
} from "./user-profiles-internal.js";
import { ensureUserProfilesSchema } from "./user-profiles-schema.js";
import type { UserProfile } from "./user-profiles.types.js";

/**
 * OpenID Connect sign-in identities. Only an issuer and its `sub` together
 * identify a person (OpenID Connect Core 1.0, section 5.7), so the pair, not
 * the email, is what a profile is bound to. The dot keeps these rows out of
 * the provider-login namespace that undotted provider rows project into.
 */
function controlUiOidcIdentityProvider(issuer: string): string {
  return OIDC_IDENTITY_PROVIDER_PREFIX + issuer;
}

export type OidcSubjectProfileInput = {
  issuer: string;
  subject: string;
  /** Verified email from the ID token; used only to find the profile for a first binding. */
  email: string;
  /** Create and bind a profile for an unbound subject whose email names none. */
  createProfile: boolean;
};

/**
 * `subject_mismatch`: the subject is unbound and the profile its email names is
 * bound to another subject at this issuer, as when an address is given to
 * someone new. `email_mismatch`: the subject is bound, and its email now names
 * a different profile. Neither refusal writes anything.
 */
export type OidcSubjectProfileResult =
  | { ok: true; profile: UserProfile }
  | { ok: false; reason: "no_profile" | "subject_mismatch" | "email_mismatch" };

type Decision =
  | { kind: "done"; result: OidcSubjectProfileResult }
  | { kind: "bind"; profileId: string }
  | { kind: "create" };

function decide(
  db: EngineConnection,
  provider: string,
  input: OidcSubjectProfileInput,
  email: string,
): Decision {
  const kysely = userProfilesDb(db);
  const alias = selectUserProfileEmailAlias(db, email);
  const named = alias ? requireResolvedUserProfileMetadataById(db, alias.profile_id) : undefined;
  const binding = executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom("user_profile_identities")
      .select("profile_id")
      .where("provider", "=", provider)
      .where("subject", "=", input.subject),
  );
  if (binding) {
    const bound = requireResolvedUserProfileMetadataById(db, binding.profile_id);
    // An email the token carries that names nobody, or the same person, follows the subject.
    if (named && named.id !== bound.id) {
      return { kind: "done", result: { ok: false, reason: "email_mismatch" } };
    }
    return { kind: "done", result: { ok: true, profile: toUserProfile(bound) } };
  }
  if (!named) {
    return input.createProfile
      ? { kind: "create" }
      : { kind: "done", result: { ok: false, reason: "no_profile" } };
  }
  // Merges move identity rows to the surviving profile, so its id is enough here.
  const held = executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom("user_profile_identities")
      .select("subject")
      .where("provider", "=", provider)
      .where("profile_id", "=", named.id),
  );
  if (held) {
    return { kind: "done", result: { ok: false, reason: "subject_mismatch" } };
  }
  return { kind: "bind", profileId: named.id };
}

/**
 * Resolve an OpenID Connect sign-in to its profile by issuer and subject. The
 * first sign-in binds the subject to the profile its verified email names, or
 * with `createProfile` to a profile created in the same transaction; every
 * later sign-in follows the subject whatever email the token carries.
 */
export function resolveProfileForOidcSubject(
  input: OidcSubjectProfileInput,
  options: UserProfileMutationOptions,
): OidcSubjectProfileResult {
  const provider = controlUiOidcIdentityProvider(input.issuer);
  const email = normalizeProfileEmail(input.email);
  ensureUserProfilesSchema(options);
  const { db: reader } = openOpenClawStateDatabase(options);
  // A returning or refused sign-in writes nothing, so it takes no writer admission.
  const read = runSqliteReadSnapshotSync(reader, () => decide(reader, provider, input, email));
  if (read.kind === "done") {
    return read.result;
  }
  return runUserProfileWriteTransaction(
    ({ db }) => {
      const decision = decide(db, provider, input, email);
      if (decision.kind === "done") {
        return decision.result;
      }
      const now = Date.now();
      const profile =
        decision.kind === "create"
          ? ensureProfileForEmailInDatabase(db, email, null, now, options.mutation)
          : toUserProfile(requireResolvedUserProfileMetadataById(db, decision.profileId));
      options.mutation?.before(db, profile.id);
      executeSqliteQuerySync(
        db,
        userProfilesDb(db).insertInto("user_profile_identities").values({
          provider,
          subject: input.subject,
          profile_id: profile.id,
          canonical_login: null,
          created_at: now,
        }),
      );
      options.mutation?.authority(profile.id);
      options.mutation?.identity(profile.id);
      publishUserProfileAuthorityChange(db, profile.id);
      publishUserProfileIdentityChange(db, profile.id);
      options.mutation?.publish(profile.id);
      publishUserProfilesChange(db, profile.id);
      return { ok: true, profile };
    },
    options,
    { operationLabel: "user-profiles.oidc-subject" },
  );
}

export type OidcSubjectUnbindInput = { profileId: string; issuer: string; subject: string };

/**
 * `removed`: the binding belonged to the profile and is gone. `absent`: no
 * profile holds that subject at the issuer. `conflict`: another profile holds
 * it, so a stale request cannot release someone else's binding; nothing changes.
 */
export type OidcSubjectUnbindResult =
  | { kind: "removed"; profileId: string }
  | { kind: "absent" }
  | { kind: "conflict" };

/**
 * Release one OpenID Connect subject from the profile it is bound to, so the
 * next sign-in with that profile's email binds a new subject through the
 * normal first-sign-in path. Nothing is re-bound here.
 */
export function unbindProfileOidcSubject(
  input: OidcSubjectUnbindInput,
  options: UserProfileMutationOptions,
): OidcSubjectUnbindResult {
  const provider = controlUiOidcIdentityProvider(input.issuer);
  ensureUserProfilesSchema(options);
  return runUserProfileWriteTransaction(
    ({ db }) => {
      const profile = requireResolvedUserProfileMetadataById(db, input.profileId);
      const binding = executeSqliteQueryTakeFirstSync(
        db,
        userProfilesDb(db)
          .selectFrom("user_profile_identities")
          .select("profile_id")
          .where("provider", "=", provider)
          .where("subject", "=", input.subject),
      );
      if (!binding) {
        return { kind: "absent" };
      }
      if (requireResolvedUserProfileMetadataById(db, binding.profile_id).id !== profile.id) {
        return { kind: "conflict" };
      }
      options.mutation?.before(db, profile.id);
      executeSqliteQuerySync(
        db,
        userProfilesDb(db)
          .deleteFrom("user_profile_identities")
          .where("provider", "=", provider)
          .where("subject", "=", input.subject),
      );
      options.mutation?.authority(profile.id);
      options.mutation?.identity(profile.id);
      publishUserProfileAuthorityChange(db, profile.id);
      publishUserProfileIdentityChange(db, profile.id);
      options.mutation?.publish(profile.id);
      publishUserProfilesChange(db, profile.id);
      return { kind: "removed", profileId: profile.id };
    },
    options,
    { operationLabel: "user-profiles.oidc-subject-unbind" },
  );
}
