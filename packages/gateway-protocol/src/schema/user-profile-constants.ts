export const GATEWAY_OWNER_PROFILE_ID = "gateway-owner";
export const USER_PROFILE_ID_MAX_LENGTH = 128;

export const USER_PREFS_ENTRY_LIMIT = 32;
export const USER_PREFS_PROFILE_KEY_LIMIT = 128;
export const USER_PREFS_VALUE_BYTES = 4 * 1024;
export const GIT_COAUTHOR_PREFERENCE_KEY = "git.coauthor.enabled";
export const PR_ATTRIBUTION_PREFERENCE_KEY = "github.prAttribution.enabled";
// Links to Núcleo; held equal to NUCLEO_REPO_URL (src/shared/nucleo-links.ts) by its test.
export const PR_ATTRIBUTION_FOOTER = "Made with [Núcleo](https://github.com/azuretek/nucleo)";

export function isGitCoauthorCreditEnabled(value: unknown): boolean {
  return value === undefined || value === true;
}
