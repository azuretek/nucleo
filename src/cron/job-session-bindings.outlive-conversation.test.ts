import { expect, test, vi } from "vitest";
import {
  disableCronJobsBoundToSessions,
  resolveCronJobSessionBindings,
} from "./job-session-bindings.js";
import type { CronJob, CronStoredJob } from "./types.js";

const CREATOR = "agent:main:dashboard:creator";
const SOURCE = { sessionKey: CREATOR, sessionId: "creator-session" };

function job(partial: Partial<CronStoredJob> & Pick<CronJob, "id">): CronStoredJob {
  return { enabled: true, sessionTarget: "isolated", ...partial } as CronJob;
}

const keys = (definition: CronStoredJob) => [
  ...resolveCronJobSessionBindings(definition, { cfg: {}, defaultAgentId: "main" }).keys(),
];

test("a job that outlives its creating conversation is not bound to it", () => {
  expect(keys(job({ id: "linked", sourceConversation: SOURCE }))).toEqual([
    "agent:main:cron:linked",
    CREATOR,
  ]);
  expect(
    keys(job({ id: "outliving", sourceConversation: SOURCE, outliveConversation: true })),
  ).toEqual(["agent:main:cron:outliving"]);
});

test("an explicit delivery lane stays bound when the job outlives its conversation", () => {
  expect(
    keys(
      job({
        id: "lane",
        sessionKey: CREATOR,
        sourceConversation: SOURCE,
        outliveConversation: true,
      }),
    ),
  ).toEqual(["agent:main:cron:lane", CREATOR]);
});

test("turning the opt-in on or off in place refreshes the binding", () => {
  const definition = job({ id: "toggled", sourceConversation: SOURCE });
  expect(keys(definition)).toContain(CREATOR);
  definition.outliveConversation = true;
  expect(keys(definition)).not.toContain(CREATOR);
  delete definition.outliveConversation;
  expect(keys(definition)).toContain(CREATOR);
});

test("archiving the creating conversation disables a linked job but not one that outlives it", async () => {
  const jobs = [
    job({ id: "linked", sourceConversation: SOURCE }),
    job({ id: "outliving", sourceConversation: SOURCE, outliveConversation: true }),
  ];
  const updateWithPrecondition = vi.fn(
    async (
      id: string,
      _patch: unknown,
      precondition: (current: CronJob, nowMs: number) => void | Promise<void>,
    ) => {
      const current = jobs.find((candidate) => candidate.id === id) as CronJob;
      await precondition(current, 0);
      return current;
    },
  );
  const disabled = await disableCronJobsBoundToSessions({
    cron: { list: async () => jobs, updateWithPrecondition, getDefaultAgentId: () => "main" },
    cfg: {},
    sessionKeys: [CREATOR],
  });
  expect(disabled.get(CREATOR)).toEqual(["linked"]);
  expect(updateWithPrecondition.mock.calls.map(([id]) => id)).toEqual(["linked"]);
});
