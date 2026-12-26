import { render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import demoBaseJson from "../../fixtures/demo/screens/demo-base.json";
import { NO_EFFECTS, planSummary } from "../test/fixtures";
import type { Plan } from "../types/generated/Plan";
import type { Presets } from "../types/generated/Presets";
import type { Projection } from "../types/generated/Projection";

vi.mock("../lib/api");

import { ScenariosScreen } from "../components/layout/ScenariosScreen";
import * as api from "../lib/api";
import { usePlanStore } from "./planStore";

// Two households whose scenarios have the same ids in their files and the same
// names (#302). The backend tells them apart in the key it sends as every id,
// so everything here has only to use that key and nothing shorter.

const demo = demoBaseJson as unknown as { plan: Plan; projection: Projection };
const KEYS = ["parents/base-plan", "smiths/base-plan"];

let disk: Map<string, Plan>;
const store = () => usePlanStore.getState();
const inflation = (key: string) => disk.get(key)?.assumptions.inflation;

beforeEach(async () => {
  vi.resetAllMocks();
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  disk = new Map(
    KEYS.map((id) => [id, { ...structuredClone(demo.plan), id, name: "Base plan" }]),
  );
  vi.mocked(api.listPlans).mockImplementation(async () =>
    [...disk.keys()].map((key) => {
      const household = key.split("/")[0] ?? "";
      return planSummary(key, "Base plan", {
        household_id: household,
        household_name: `The ${household}`,
      });
    }),
  );
  vi.mocked(api.loadPlan).mockImplementation(async () => disk.get(KEYS[1]) ?? null);
  vi.mocked(api.loadPlanNamed).mockImplementation(async (id) => disk.get(id) as Plan);
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    disk.set(plan.id, plan);
    return NO_EFFECTS;
  });
  vi.mocked(api.deletePlan).mockImplementation(async (id) => {
    disk.delete(id);
  });
  vi.mocked(api.getHousehold).mockRejectedValue("not needed here");
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.runProjection).mockResolvedValue(demo.projection);
  vi.mocked(api.runProjections).mockImplementation(async (plans) =>
    plans.map(() => ({ Ok: demo.projection })),
  );
  vi.mocked(api.runMonteCarlos).mockResolvedValue(null);
  // Called only if a run is still going when it is stopped, so only on a
  // slow machine.
  vi.mocked(api.cancelMonteCarlo).mockResolvedValue(undefined);
  vi.mocked(api.listIgnoredFiles).mockResolvedValue([]);
  vi.mocked(api.getPresets).mockResolvedValue({} as Presets);
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 10_000,
  });
  await store().init();
});

describe("two households with the same scenario ids", () => {
  it("switches between them, and saves each edit where it was made", async () => {
    const before = inflation("parents/base-plan");
    store().updatePlan((draft) => {
      draft.assumptions.inflation = 0.041;
    });
    await store().switchScenario("parents/base-plan");

    expect(store().plan?.id).toBe("parents/base-plan");
    expect(api.setActivePlan).toHaveBeenLastCalledWith("parents/base-plan");
    expect(inflation("smiths/base-plan")).toBe(0.041);
    expect(inflation("parents/base-plan")).toBe(before);
  });

  it("deletes the one asked for and leaves the other open", async () => {
    await store().deleteScenario("parents/base-plan");

    expect([...disk.keys()]).toEqual(["smiths/base-plan"]);
    expect(store().plan?.id).toBe("smiths/base-plan");
  });

  it("lists both, and compares only the current one's household (#266)", async () => {
    for (const key of KEYS) {
      const id = key.replace("base-plan", "early");
      disk.set(id, { ...structuredClone(demo.plan), id, name: "Early" });
    }
    usePlanStore.setState({ scenarios: await api.listPlans() });
    render(<ScenariosScreen />);

    expect(screen.getAllByText("Current")).toHaveLength(1);
    const theirs = screen.getByText("The parents").parentElement as HTMLElement;
    expect(within(theirs).getAllByRole("button", { name: "Switch" })).toHaveLength(2);
    await waitFor(() =>
      expect(
        vi.mocked(api.runProjections).mock.lastCall?.[0].map((plan) => plan.id),
      ).toEqual(["smiths/base-plan", "smiths/early"]),
    );
  });
});
