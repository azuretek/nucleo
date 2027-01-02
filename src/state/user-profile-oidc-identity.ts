import { executeExistingOpenClawStateRead } from "./openclaw-state-db-readonly.js";
import type { OpenClawStateDatabaseOptions } from "./openclaw-state-db.js";
import type { OidcSubjectBinding } from "./user-profile-oidc-identity.read.worker.js";
import { UserProfileNotFoundError, UserProfileOwnerError } from "./user-profiles-schema.js";

/** Lists a profile's OpenID Connect bindings; an unknown profile is a not-found error. */
export async function listCanonicalUserProfileOidcSubjects(
  profileId: string,
  options: Pick<OpenClawStateDatabaseOptions, "path" | "env"> = {},
): Promise<OidcSubjectBinding[]> {
  const reply = await executeExistingOpenClawStateRead(options, {
    type: "userProfiles.oidcSubject.list",
    profileId,
  });
  if (!reply) {
    return [];
  }
  const { result } = reply;
  if (result.ok) {
    return result.value;
  }
  if (result.kind === "not-found") {
    throw new UserProfileNotFoundError(profileId);
  }
  if (result.kind === "owner") {
    throw new UserProfileOwnerError(result.code);
  }
  throw new Error("Unsupported OpenID Connect subject result");
}
