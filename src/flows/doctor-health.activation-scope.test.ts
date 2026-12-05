import { afterEach, describe, expect, it, vi } from "vitest";
const obs = vi.hoisted(() => ({ note: vi.fn() }));
vi.mock("../../packages/terminal-core/src/note.js", () => ({ note: obs.note }));
import { CONTAINER_ACTIVATION_DOCTOR_ENV } from "../infra/container-activation.js";
import type { DoctorHealthContribution } from "./doctor-health-contribution-types.js";
import { createDoctorHealthContribution } from "./doctor-health-contribution.js";
import {
  createDoctorHealthFlowContext,
  runDoctorHealthContributionList,
} from "./doctor-health-contributions.test-support.js";

afterEach(() => {
  obs.note.mockClear();
});

function contributions(ran: string[]): DoctorHealthContribution[] {
  const run = (id: string) => async () => {
    ran.push(id);
  };
  return [
    createDoctorHealthContribution({
      id: "doctor:required",
      label: "Required",
      required: true,
      run: run("required"),
    }),
    createDoctorHealthContribution({
      id: "doctor:plain-repair",
      label: "Plain repair",
      run: run("plain-repair"),
    }),
    createDoctorHealthContribution({
      id: "doctor:startup",
      label: "Startup",
      updateWork: { kind: "startup" },
      run: run("startup"),
    }),
    createDoctorHealthContribution({
      id: "doctor:inspection-repair",
      label: "Inspection with repairs",
      updateWork: { kind: "inspection", scope: "agent", repairs: true },
      run: run("inspection-repair"),
    }),
    createDoctorHealthContribution({
      id: "doctor:inspection",
      label: "Advisory inspection",
      updateWork: { kind: "inspection", scope: "run" },
      run: run("inspection"),
    }),
    createDoctorHealthContribution({
      id: "doctor:standalone",
      label: "Standalone diagnostic",
      updateWork: { kind: "standalone" },
      run: run("standalone"),
    }),
    createDoctorHealthContribution({
      id: "doctor:finalize",
      label: "Finalize",
      updateWork: { kind: "finalize" },
      run: run("finalize"),
    }),
  ];
}

describe("container activation Doctor scope", () => {
  it("runs required, startup and unclassified repairs and defers inspections and diagnostics", async () => {
    const ran: string[] = [];
    const ctx = createDoctorHealthFlowContext({ env: { [CONTAINER_ACTIVATION_DOCTOR_ENV]: "1" } });
    await runDoctorHealthContributionList(ctx, contributions(ran));
    expect(ran).toEqual(["required", "plain-repair", "startup", "finalize"]);
    expect(obs.note).toHaveBeenCalledWith(
      "Deferred during container activation: Inspection with repairs, Advisory inspection, Standalone diagnostic.\nRun `openclaw doctor --fix` once the gateway is up to complete these checks and repairs.",
      "Activation Doctor scope",
    );
  });

  it("keeps the full scope for an ordinary Doctor run", async () => {
    const ran: string[] = [];
    await runDoctorHealthContributionList(
      createDoctorHealthFlowContext({ env: {} }),
      contributions(ran),
    );
    expect(ran).toEqual([
      "required",
      "plain-repair",
      "startup",
      "inspection-repair",
      "inspection",
      "standalone",
      "finalize",
    ]);
    expect(obs.note).not.toHaveBeenCalledWith(expect.anything(), "Activation Doctor scope");
  });
});
