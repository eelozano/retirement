import { beforeEach, describe, expect, it, vi } from "vitest";
import demoBaseJson from "../../fixtures/demo/screens/demo-base.json";
import { NO_EFFECTS, planSummary } from "../test/fixtures";
import type { Plan } from "../types/generated/Plan";
import type { Presets } from "../types/generated/Presets";
import type { Projection } from "../types/generated/Projection";

vi.mock("../lib/api");

import * as api from "../lib/api";
import { usePlanStore } from "./planStore";

// Whose figures the store holds (#246): the open scenario's or nobody's. What
// the screens make of that is in `components/layout/cannotProject.test.tsx`.

const demo = demoBaseJson as unknown as { plan: Plan; projection: Projection };
const REASON = "Contributions run past retirement.";

const store = () => usePlanStore.getState();
const scenario = (id: string, name = id): Plan => ({
  ...structuredClone(demo.plan),
  id,
  name,
});

/** Which scenario each projection handed out was computed for. */
let owner: WeakMap<Projection, string>;
/** The scenarios the backend refuses. */
let broken: Set<string>;
let disk: Map<string, Plan>;

/** Makes the next projection wait, and returns what lets it go on. */
function holdProjection() {
  const real = vi.mocked(api.runProjection).getMockImplementation();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(api.runProjection).mockImplementationOnce(async (plan) => {
    await gate;
    return (await real?.(plan)) as Projection;
  });
  return release;
}

beforeEach(async () => {
  vi.resetAllMocks();
  usePlanStore.setState(usePlanStore.getInitialState(), true);
  owner = new WeakMap();
  broken = new Set();
  disk = new Map([
    ["base", scenario("base")],
    ["other", scenario("other")],
  ]);
  const add = (id: string) => {
    const plan = scenario(id);
    disk.set(id, plan);
    return plan;
  };

  vi.mocked(api.runProjection).mockImplementation(async (plan) => {
    if (broken.has(plan.id)) throw REASON;
    const projection = { ...demo.projection };
    owner.set(projection, plan.id);
    return projection;
  });
  vi.mocked(api.savePlan).mockImplementation(async (plan) => {
    if (broken.has(plan.id)) throw REASON;
    disk.set(plan.id, plan);
    return NO_EFFECTS;
  });
  vi.mocked(api.listPlans).mockImplementation(async () =>
    [...disk.values()].map((p) => planSummary(p.id, p.name)),
  );
  vi.mocked(api.loadPlan).mockImplementation(async () => [...disk.values()][0] ?? null);
  vi.mocked(api.loadPlanNamed).mockImplementation(async (id) => disk.get(id) as Plan);
  vi.mocked(api.duplicatePlan).mockImplementation(async () => add("copy"));
  vi.mocked(api.createPlan).mockImplementation(async () => add("new"));
  vi.mocked(api.createSamplePlan).mockImplementation(async () => add("sample"));
  vi.mocked(api.deletePlan).mockImplementation(async (id) => {
    disk.delete(id);
  });
  vi.mocked(api.setStorageDir).mockImplementation(async () => {
    disk = new Map([["elsewhere", scenario("elsewhere")]]);
    return "opened_existing";
  });
  vi.mocked(api.restoreSnapshot).mockImplementation(async (id) => scenario(id));
  vi.mocked(api.getHousehold).mockRejectedValue("not needed here");
  vi.mocked(api.setActivePlan).mockResolvedValue(undefined);
  vi.mocked(api.runMonteCarlos).mockResolvedValue(null);
  vi.mocked(api.getPresets).mockResolvedValue({} as Presets);
  vi.mocked(api.getMonteCarloPaths).mockResolvedValue(1000);
  vi.mocked(api.getMonteCarloLimits).mockResolvedValue({
    min_paths: 100,
    max_paths: 100_000,
    auto_run_max_paths: 10_000,
  });

  await store().init();
});

describe("opening another scenario", () => {
  const ways: { name: string; run: () => Promise<unknown>; opens: string }[] = [
    { name: "switching", run: () => store().switchScenario("other"), opens: "other" },
    { name: "duplicating", run: () => store().duplicateActive("copy"), opens: "copy" },
    {
      name: "saving a What-if",
      run: () => store().promoteToScenario("copy", () => {}),
      opens: "copy",
    },
    { name: "creating a plan", run: () => store().createPlan("new", []), opens: "new" },
    { name: "opening the example", run: () => store().loadSample(), opens: "sample" },
    {
      name: "deleting the open one",
      run: () => store().deleteScenario("base"),
      opens: "other",
    },
    {
      name: "changing folder",
      run: () => store().changeStorageDir("/other"),
      opens: "elsewhere",
    },
  ];

  it.each(ways)("never holds the last one's figures when $name", async (way) => {
    const strangers: string[] = [];
    const stop = usePlanStore.subscribe(({ plan, projection }) => {
      const of = projection && owner.get(projection);
      if (of && of !== plan?.id) strangers.push(`${of} under ${plan?.id}`);
    });
    await way.run();
    stop();

    expect(strangers).toEqual([]);
    const { plan, projection } = store();
    expect(plan?.id).toBe(way.opens);
    expect(owner.get(projection as Projection)).toBe(way.opens);
  });

  it.each(ways.filter(({ name }) => name !== "saving a What-if"))(
    "has no figures and says why when $name opens one that can't project",
    async (way) => {
      broken.add(way.opens);
      await way.run();
      expect(store()).toMatchObject({
        projection: null,
        projectionError: REASON,
        projecting: false,
        initialized: true,
      });
      expect(store().plan?.id).toBe(way.opens);
    },
  );

  it("drops a projection of the last one that lands late", async () => {
    const release = holdProjection();
    const first = store().switchScenario("other");
    await vi.waitFor(() => expect(store().plan?.id).toBe("other"));
    broken.add("base");
    await store().switchScenario("base");
    release();
    await first;
    expect(store().plan?.id).toBe("base");
    expect(store().projection).toBeNull();
  });
});

describe("a newer version of the same scenario", () => {
  it("keeps the figures until its own arrive", async () => {
    const before = store().projection;
    const release = holdProjection();
    const done = store().restoreSnapshot("2030-01-01");
    await vi.waitFor(() => expect(store().projecting).toBe(true));
    expect(store().projection).toBe(before);
    release();
    await done;
    expect(store().projection).not.toBe(before);
    expect(store().projection).not.toBeNull();
  });
});

describe("leaving a scenario that can't project", () => {
  beforeEach(async () => {
    broken.add("other");
    await store().switchScenario("other");
  });

  it("needs no answer when nothing was edited", async () => {
    await store().switchScenario("base");
    expect(store().unsavedPrompt).toBeNull();
    expect(store()).toMatchObject({ projectionError: null, error: null });
    expect(store().plan?.id).toBe("base");
  });

  it("still asks about an edit it couldn't save", async () => {
    store().updatePlan((draft) => {
      draft.name = "Half fixed";
    });
    const done = store().switchScenario("base");
    await vi.waitFor(() => expect(store().unsavedPrompt?.reason).toBe(REASON));
    store().unsavedPrompt?.answer("stay");
    await done;
    expect(store().plan?.name).toBe("Half fixed");
  });
});

describe("new tax figures", () => {
  it("don't report the last scenario's failure on the next one", async () => {
    broken.add("base");
    const release = holdProjection();
    const done = store().taxFiguresChanged();
    await vi.waitFor(() => expect(store().projecting).toBe(true));
    await store().switchScenario("other");
    release();
    await done;

    expect(store()).toMatchObject({
      projectionError: null,
      error: null,
      projecting: false,
    });
    expect(owner.get(store().projection as Projection)).toBe("other");
  });

  it("report their own", async () => {
    broken.add("base");
    await store().taxFiguresChanged();
    expect(store()).toMatchObject({
      projection: null,
      projectionError: REASON,
      projecting: false,
    });
  });
});

describe("loading", () => {
  it("tells plans that couldn't be read from having none", async () => {
    usePlanStore.setState(usePlanStore.getInitialState(), true);
    vi.mocked(api.loadPlan).mockRejectedValueOnce("no such drive");
    await store().init();
    expect(store()).toMatchObject({
      plan: null,
      initialized: true,
      loadFailure: { reason: "no such drive" },
    });

    disk.clear();
    await store().init();
    expect(store()).toMatchObject({ plan: null, initialized: true, loadFailure: null });
  });
});
