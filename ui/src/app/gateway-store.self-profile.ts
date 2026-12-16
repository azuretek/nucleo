import type { UserProfile, UsersSelfResult } from "../../../packages/gateway-protocol/src/index.js";
import { userProfileDisplayName } from "../../../src/shared/user-profile-display-name.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { userProfileAvatarUrl } from "../pages/profile/profile-avatar-url.ts";
import type { ApplicationGatewayConnection, ApplicationGatewaySnapshot } from "./gateway.ts";
import { hasOperatorReadAccess, hasOperatorSelfReadAccess } from "./operator-access.ts";
import {
  readPresenceEntries,
  resolveSelfPresenceUser,
  sameSelfUser,
  type AuthenticatedUser,
} from "./user-profile.ts";

export function createGatewaySelfProfile(options: {
  getSnapshot: () => ApplicationGatewaySnapshot;
  getConnection: () => ApplicationGatewayConnection;
  publish: (selfUser: AuthenticatedUser | null) => void;
  resourceBasePath?: string;
}) {
  let selfProfileRequest: Promise<UserProfile | null> | null = null;
  const settledSelfProfile = new WeakSet<Promise<UserProfile | null>>();
  let fallbackAvatarUrl: string | undefined;
  /** Reuses this connection's answer unless refresh asks the Gateway again. */
  const loadSelfProfile = (load?: { refresh?: boolean }): Promise<UserProfile | null> => {
    const requestClient = options.getSnapshot().client;
    const hello = options.getSnapshot().hello;
    if (!requestClient || !hello || options.getSnapshot().phase !== "connected") {
      return Promise.resolve(null);
    }
    if (!hasOperatorSelfReadAccess(hello.auth ?? null)) {
      if (!options.getSnapshot().selfUser) {
        options.publish(null);
      }
      return Promise.resolve(null);
    }
    if (load?.refresh && selfProfileRequest && settledSelfProfile.has(selfProfileRequest)) {
      // An explicit refresh replaces a settled answer; a read still in flight is fresh enough.
      selfProfileRequest = null;
    }
    if (selfProfileRequest) {
      return selfProfileRequest;
    }
    const selfAtStart = options.getSnapshot().selfUser;
    const isCurrent = (): boolean =>
      options.getSnapshot().client === requestClient &&
      options.getSnapshot().hello === hello &&
      options.getSnapshot().phase === "connected" &&
      selfProfileRequest === request;
    const request: Promise<UserProfile | null> = requestClient
      .request<UsersSelfResult>("users.self", {})
      .then(({ profile }) => {
        if (!isCurrent()) {
          return null;
        }
        const currentSelf = options.getSnapshot().selfUser;
        const currentProfile = currentSelf?.id === profile.id ? currentSelf : null;
        const newerDisplay = currentProfile && currentSelf !== selfAtStart ? currentProfile : null;
        const presence = resolveSelfPresenceUser(
          readPresenceEntries(hello.snapshot) ?? [],
          requestClient.instanceId,
        );
        const previousAvatar =
          currentProfile?.avatarUrl ??
          (presence?.id === profile.id ? presence.avatarUrl : undefined);
        const fallback =
          userProfileAvatarUrl(
            options.getConnection().gatewayUrl,
            profile.id,
            profile.updatedAt,
            options.resourceBasePath,
          ) ?? undefined;
        const avatarUrl =
          previousAvatar && previousAvatar !== fallbackAvatarUrl ? previousAvatar : fallback;
        fallbackAvatarUrl = fallback;
        const selfUser = {
          id: profile.id,
          identity: { type: "profile" as const, id: profile.id },
          name: newerDisplay
            ? newerDisplay.name
            : userProfileDisplayName(
                profile.id,
                profile.displayName,
                profile.githubIdentity?.login,
              ),
          email: profile.emails[0],
          // Refresh our timestamp fallback without replacing a precise presence/upload revision.
          avatarUrl,
        };
        if (!sameSelfUser(options.getSnapshot().selfUser, selfUser)) {
          options.publish(selfUser);
        }
        // Publishing identity can synchronously stop or replace the connection.
        return isCurrent() ? profile : null;
      })
      .catch((error: unknown) => {
        if (!isCurrent()) {
          return null;
        }
        if (error instanceof GatewayRequestError && error.code === "FORBIDDEN") {
          options.publish(null);
          return null;
        }
        throw error;
      })
      .catch((error: unknown) => {
        if (selfProfileRequest === request) {
          selfProfileRequest = null;
        }
        throw error;
      });
    // A loaded profile answers later readers on this connection; reconnects, identity
    // changes and local edits invalidate it. A denial or a failure stays retryable.
    void request.then(
      (loaded) => {
        if (loaded) {
          settledSelfProfile.add(request);
        } else if (selfProfileRequest === request) {
          selfProfileRequest = null;
        }
      },
      () => undefined,
    );
    selfProfileRequest = request;
    return request;
  };
  return {
    load: loadSelfProfile,
    applyPresence: (payload: unknown) => {
      const snapshot = options.getSnapshot();
      const current = snapshot.selfUser;
      if (snapshot.phase !== "connected") {
        return;
      }
      const presence = resolveSelfPresenceUser(
        readPresenceEntries(payload) ?? [],
        snapshot.client?.instanceId,
      );
      if (!presence) {
        return;
      }
      if (
        hasOperatorReadAccess(snapshot.hello?.auth ?? null) &&
        (presence.id !== current?.id ||
          (presence.identity && presence.identity.id !== current.identity?.id))
      ) {
        // Broad readers receive live identity attachment changes through their own presence row.
        selfProfileRequest = null;
        fallbackAvatarUrl = undefined;
        options.publish(presence);
      } else if (presence.id === current?.id) {
        const updated = {
          ...current,
          // An omitted presence name clears the display name; profile facts stay canonical.
          name: presence.name,
          avatarUrl: presence.avatarUrl ?? current.avatarUrl,
        };
        if (!sameSelfUser(current, updated)) {
          options.publish(updated);
        }
      }
    },
    invalidate: () => {
      selfProfileRequest = null;
      if (options.getSnapshot().phase !== "connected") {
        fallbackAvatarUrl = undefined;
      }
    },
  };
}
