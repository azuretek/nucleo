import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { notifyListeners, registerListener } from "../shared/listeners.js";

/**
 * Group or role values from the ID token claim named by gateway.auth.oidc.rolesClaim.
 * They are read at each sign-in and held only beside the Gateway session that
 * carried them, never in the state database, so a group grant cannot outlive
 * the sign-in that proved it.
 */

/** A top-level claim name, or the path segments of a nested claim. */
export type ControlUiOidcRolesClaim = string | readonly string[];

const CONTROL_UI_OIDC_ROLES_CLAIM_MAX_VALUES = 256;
const CONTROL_UI_OIDC_ROLES_CLAIM_MAX_VALUE_LENGTH = 256;

export type ControlUiOidcRolesClaimResult =
  | { ok: true; values: readonly string[] }
  | { ok: false; reason: "missing" | "malformed" | "too_large" };

/** Read the configured claim from a verified ID token payload. */
export function readControlUiOidcRolesClaim(
  payload: Record<string, unknown>,
  claim: ControlUiOidcRolesClaim,
): ControlUiOidcRolesClaimResult {
  const path = typeof claim === "string" ? [claim] : claim;
  let value: unknown = payload;
  for (const segment of path) {
    if (!isRecord(value) || !Object.hasOwn(value, segment)) {
      return { ok: false, reason: "missing" };
    }
    value = value[segment];
  }
  if (value === undefined || value === null) {
    return { ok: false, reason: "missing" };
  }
  // Some providers send a single group as a bare string.
  const values = typeof value === "string" ? [value] : value;
  if (!Array.isArray(values) || values.some((entry) => typeof entry !== "string")) {
    return { ok: false, reason: "malformed" };
  }
  if (
    values.length > CONTROL_UI_OIDC_ROLES_CLAIM_MAX_VALUES ||
    values.some((entry: string) => entry.length > CONTROL_UI_OIDC_ROLES_CLAIM_MAX_VALUE_LENGTH)
  ) {
    return { ok: false, reason: "too_large" };
  }
  return { ok: true, values: Object.freeze([...new Set<string>(values)]) };
}

/** Human-readable claim name for log lines; never the claim's contents. */
export function describeControlUiOidcRolesClaim(claim: ControlUiOidcRolesClaim): string {
  return typeof claim === "string" ? claim : claim.join(".");
}

type RoleAssignments = {
  readonly definitions: Readonly<Record<string, unknown>>;
  readonly assignments?: { readonly byOidcGroup?: Readonly<Record<string, string>> };
};

/**
 * The role for a set of claim values: the first mapping in config order whose
 * value the token carried, so the provider's ordering never decides the outcome.
 */
export function resolveControlUiOidcGroupRole(
  groups: readonly string[] | undefined,
  roles: RoleAssignments | undefined,
): string | undefined {
  const mapping = roles?.assignments?.byOidcGroup;
  if (!groups || groups.length === 0 || !mapping) {
    return undefined;
  }
  const carried = new Set(groups);
  for (const [group, role] of Object.entries(mapping)) {
    if (carried.has(group) && Object.hasOwn(roles.definitions, role)) {
      return role;
    }
  }
  return undefined;
}

type LiveGroups = { groups: readonly string[]; isLive: () => boolean };
const liveGroupsByProfile = new Map<string, LiveGroups>();
const groupListeners = new Set<(profileId: string) => void>();

function sameGroups(left: readonly string[] | undefined, right: readonly string[] | undefined) {
  if (left === right) {
    return true;
  }
  if (!left || !right || left.length !== right.length) {
    return false;
  }
  const set = new Set(left);
  return right.every((entry) => set.has(entry));
}

/**
 * The claim values of the profile's most recent live OIDC session. Once that
 * session has expired they no longer count, even before anything prunes it.
 */
export function readLiveControlUiOidcGroups(
  profileId: string | undefined,
): readonly string[] | undefined {
  if (!profileId) {
    return undefined;
  }
  const entry = liveGroupsByProfile.get(profileId);
  if (!entry) {
    return undefined;
  }
  if (!entry.isLive()) {
    liveGroupsByProfile.delete(profileId);
    return undefined;
  }
  return entry.groups;
}

/**
 * Record the groups now in force for a profile, bound to the liveness of the
 * session that carried them; undefined clears them. Listeners hear about a
 * change only, so retained authorization re-checks when it matters.
 */
export function setLiveControlUiOidcGroups(profileId: string, next: LiveGroups | undefined): void {
  const before = readLiveControlUiOidcGroups(profileId);
  if (next) {
    liveGroupsByProfile.set(profileId, next);
  } else {
    liveGroupsByProfile.delete(profileId);
  }
  if (!sameGroups(before, next?.groups)) {
    notifyListeners([...groupListeners], profileId);
  }
}

export function onControlUiOidcGroupsChanged(listener: (profileId: string) => void): () => void {
  return registerListener(groupListeners, listener);
}
