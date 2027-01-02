import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import {
  requireResolvedUserProfileMetadataById,
  userProfilesDb,
} from "./user-profiles-internal.js";

/**
 * Provider-name prefix of an OpenID Connect binding in user_profile_identities.
 * The dot keeps these rows out of the provider-login alias namespace.
 */
export const OIDC_IDENTITY_PROVIDER_PREFIX = "oidc.issuer:";

/** One issuer's bound subject on a profile; `boundAt` is when the first sign-in bound it. */
export type OidcSubjectBinding = { issuer: string; subject: string; boundAt: number };

/**
 * The profile's OpenID Connect bindings, ordered by issuer, so an administrator
 * can see which subject a profile holds before releasing it. A merged profile
 * reads its survivor's, since merges move identity rows to the survivor.
 */
export function listProfileOidcSubjectsInDatabase(
  db: EngineConnection,
  profileId: string,
): OidcSubjectBinding[] {
  return runSqliteReadSnapshotSync(db, () => {
    if (!tableExists(db, "user_profiles") || !tableExists(db, "user_profile_identities")) {
      return [];
    }
    const profile = requireResolvedUserProfileMetadataById(db, profileId);
    return executeSqliteQuerySync(
      db,
      userProfilesDb(db)
        .selectFrom("user_profile_identities")
        .select(["provider", "subject", "created_at"])
        .where("profile_id", "=", profile.id)
        .where("provider", "like", OIDC_IDENTITY_PROVIDER_PREFIX + "%")
        .orderBy("provider", "asc"),
    ).rows.map((row) => ({
      issuer: row.provider.slice(OIDC_IDENTITY_PROVIDER_PREFIX.length),
      subject: row.subject,
      boundAt: row.created_at,
    }));
  });
}
