import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  validateUsageAccountsParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { readAccountUsage } from "../../state/account-usage.js";
import { isGatewayAdmin } from "../session-sharing.js";
import { resolveAuthenticatedGatewayOperatorProfileId } from "./gateway-personal-caller.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlers } from "./types.js";
import { resolveUsageDateRangeOrRespond } from "./usage-request.js";
import { assertValidParams } from "./validation.js";

type UsageAccountsHandler = NonNullable<GatewayRequestHandlers[string]>;

/**
 * Per-person totals read only from the usage ledger, so reporting and later limits agree.
 * The profile is chosen here from the caller, and another person's rows are refused, not filtered.
 */
export const usageAccountsHandler: UsageAccountsHandler = async ({ respond, params, client }) => {
  if (!assertValidParams(params, validateUsageAccountsParams, "usage.accounts", respond)) {
    return;
  }
  const dateRange = resolveUsageDateRangeOrRespond(params, respond);
  if (!dateRange) {
    return;
  }
  const requested = params.profileId === null ? null : normalizeOptionalString(params.profileId);
  let profileId: string | null | undefined = requested;
  if (!isGatewayAdmin(client ?? null)) {
    const own = resolveAuthenticatedGatewayOperatorProfileId(client ?? null);
    if (!own) {
      respondError(
        respond,
        ErrorCodes.FORBIDDEN,
        "Usage by person needs a signed-in profile; ask an administrator to review Gateway-wide usage.",
      );
      return;
    }
    if (requested !== undefined && requested !== own) {
      respondError(
        respond,
        ErrorCodes.FORBIDDEN,
        "You can read only your own usage; ask an administrator to review another person's.",
      );
      return;
    }
    profileId = own;
  }
  const { startMs, endMs } = dateRange.range;
  const accounts = await readAccountUsage({
    startMs,
    endMs,
    ...(profileId !== undefined ? { profileId } : {}),
  });
  respond(true, { startMs, endMs, accounts }, undefined);
};
