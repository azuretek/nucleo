import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
} from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronJob } from "../cron/types.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createAutomationResultConversation } from "./automation-result-conversation.js";
import {
  listAutomationResultItems,
  openAutomationResultItem,
  resetAutomationItemRateLimitForTest,
} from "./automation-result-items.js";
import type { GatewayClient } from "./server-methods/types.js";

const roles = (others: "view" | "none"): OpenClawConfig => ({
  gateway: {
    roles: {
      default: "member",
      definitions: {
        member: {
          sessions: { others },
          agents: "*",
          scopes: ["operator.read", "operator.write"],
        },
      },
    },
  },
});

const person = (profileId: string) =>
  ({
    connect: { scopes: ["operator.read", "operator.write"] },
    authenticatedUserProfile: { profileId },
  }) as GatewayClient;

function standupJob(ownerProfileId: string): CronJob {
  return {
    id: "standup",
    name: "team-standup",
    description: "Team standup",
    agentId: "main",
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "UTC" },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "command", argv: ["standup"] },
    ownerProfileId,
    resultConversation: true,
    state: {},
  } as CronJob;
}

const text = "Standup notes\n\n- Blocked on the design review\n- Release notes drafted";

async function itemRefs(sessionKey: string): Promise<string[]> {
  const entry = loadSessionEntryReadOnly({ agentId: "main", sessionKey });
  const events = await loadTranscriptEvents({
    agentId: "main",
    sessionKey,
    sessionId: entry?.sessionId ?? "",
  });
  const message = events
    .map((event: unknown) => (isRecord(event) && isRecord(event.message) ? event.message : {}))
    .find((candidate) => isRecord(candidate.openclawAutomation));
  const marker = isRecord(message?.openclawAutomation) ? message.openclawAutomation : {};
  return (Array.isArray(marker.items) ? marker.items : []).map(
    (item) => (item as { ref: string }).ref,
  );
}

describe("item links on a multi-user Gateway", { timeout: 120_000 }, () => {
  it("opens only for people who can see the result, under their own authority", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      resetAutomationItemRateLimitForTest();
      const lead = ensureProfileForEmail("lead@example.test");
      const viewer = ensureProfileForEmail("viewer@example.test");
      const outsider = ensureProfileForEmail("outsider@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const viewerCfg = roles("view");
      const outsiderCfg = roles("none");
      setRuntimeConfigSnapshot(viewerCfg);
      const sessionKey = await createAutomationResultConversation({
        cfg: viewerCfg,
        job: standupJob(lead.id),
        agentId: "main",
        runId: "run-1",
        text,
        items: [
          {
            key: "design-review",
            line: "- Blocked on the design review",
            title: "Design review",
            card: { text: "Waiting since Tuesday." },
          },
        ],
      });
      const [ref] = await itemRefs(sessionKey);
      expect(ref).toBeDefined();

      const opened = await openAutomationResultItem({
        ref: ref!,
        cfg: viewerCfg,
        client: person(viewer.id),
      });
      expect(opened).toMatchObject({ ok: true, created: true });
      expect(Object.keys(opened).toSorted()).toEqual(["agentId", "created", "ok", "sessionKey"]);
      const itemEntry = loadSessionEntryReadOnly({
        agentId: "main",
        sessionKey: opened.ok ? opened.sessionKey : "",
      });
      expect(itemEntry?.createdActor).toMatchObject({ type: "human", id: viewer.id });
      expect(itemEntry?.createdActor).not.toMatchObject({ id: lead.id });
      expect(itemEntry?.parentSessionKey).toBe(sessionKey);

      setRuntimeConfigSnapshot(outsiderCfg);
      const refused = await openAutomationResultItem({
        ref: ref!,
        cfg: outsiderCfg,
        client: person(outsider.id),
      });
      const unknown = await openAutomationResultItem({
        ref: "QQQQQQQQQQQQQQQQQQQQQQ",
        cfg: outsiderCfg,
        client: person(outsider.id),
      });
      expect(refused).toEqual(unknown);
      expect(refused).toMatchObject({
        ok: false,
        error: { message: "This item is not available." },
      });
      expect(JSON.stringify(refused)).not.toContain("Design review");
      expect(
        await listAutomationResultItems({
          sessionKey,
          cfg: outsiderCfg,
          client: person(outsider.id),
        }),
      ).toMatchObject({ ok: false });

      setRuntimeConfigSnapshot(viewerCfg);
      const listed = await listAutomationResultItems({
        sessionKey,
        cfg: viewerCfg,
        client: person(viewer.id),
      });
      expect(listed).toEqual({
        ok: true,
        items: [
          {
            ref,
            key: "design-review",
            title: "Design review",
            line: "- Blocked on the design review",
          },
        ],
      });
    });
  });
});
