import { describe, expect, it } from "vitest";
import demo from "../../fixtures/demo/screens/demo-base.json";
import type { Plan } from "../types/generated/Plan";
import { resultInputs, sameResults } from "./planResults";

const plan = () => structuredClone(demo.plan) as unknown as Plan;

function edited(mutate: (draft: Plan) => void): Plan {
  const draft = plan();
  mutate(draft);
  return draft;
}

describe("resultInputs", () => {
  it("leaves out the scenario's name and the dollar basis", () => {
    const after = edited((draft) => {
      draft.name = "Renamed";
      draft.sim_config.display_real_dollars = !draft.sim_config.display_real_dollars;
    });

    expect(sameResults(after, plan())).toBe(true);
  });

  // A field the model gains later has to count without anyone listing it here.
  it("counts every other field, ones it has never heard of included", () => {
    const fields = Object.keys(plan()).filter((k) => k !== "name" && k !== "sim_config");
    const changes: ((draft: Plan) => void)[] = [
      ...fields.map((key) => (draft: Plan) => {
        Object.assign(draft, { [key]: "something else" });
      }),
      (draft) => {
        draft.sim_config.start = { year: 1999, month: 1 };
      },
      (draft) => Object.assign(draft, { new_field: 1 }),
      (draft) => Object.assign(draft.sim_config, { new_setting: 1 }),
    ];

    for (const change of changes) {
      expect(resultInputs(edited(change))).not.toBe(resultInputs(plan()));
    }
  });

  it("has no answers for when no plan is open", () => {
    expect(sameResults(null, plan())).toBe(false);
  });
});
