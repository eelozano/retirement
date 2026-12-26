import { boundaryOptions } from "../../lib/streamBoundary";
import type { Plan } from "../../types/generated/Plan";
import { BoundaryField } from "./BoundaryField";
import {
  CheckboxField,
  NumberField,
  PercentField,
  SelectField,
  TextField,
} from "./fields";
import type { UpdatePlan } from "./shared";

/**
 * One `CashFlowStream`'s fields — used both for a person's own income/expense
 * streams (People pane) and for household spending (Spending pane). Which
 * list it lives in is entirely determined by `owner`, set by the caller when
 * the stream is created; this component never edits it.
 *
 * A new survivor share is offered on an owned stream, in a household with
 * someone to outlive that owner, whose end can be at their death or later —
 * which keeps it off the salaries that make up most owned streams, since
 * they stop at retirement. A share that is already set is always shown: the
 * engine pays it from the death whatever the end says (#252).
 */
export function StreamCard(props: {
  plan: Plan;
  streamIndex: number;
  updatePlan: UpdatePlan;
  removeLabel: string;
}) {
  const { plan, streamIndex: i, updatePlan } = props;
  const stream = plan.streams[i];
  const runsUntilItsOwnerDies =
    stream.end === "PlanEnd" ||
    (typeof stream.end === "object" && ("Date" in stream.end || "AtDeath" in stream.end));
  const offersSurvivorShare =
    stream.survivor_percentage !== null ||
    (stream.owner !== null && plan.people.length > 1 && runsUntilItsOwnerDies);

  return (
    <fieldset>
      <legend>{stream.name || `Stream ${i + 1}`}</legend>
      <TextField
        label="Name"
        value={stream.name}
        onChange={(name) =>
          updatePlan((d) => {
            d.streams[i].name = name;
          })
        }
      />
      <SelectField
        label="Direction"
        value={stream.direction}
        options={
          [
            { value: "Income", label: "Income" },
            { value: "Expense", label: "Expense" },
          ] as const
        }
        onChange={(direction) =>
          updatePlan((d) => {
            d.streams[i].direction = direction;
          })
        }
      />
      <NumberField
        label="Amount / yr ($, today's)"
        value={stream.annual_amount}
        onChange={(amount) =>
          updatePlan((d) => {
            d.streams[i].annual_amount = amount;
          })
        }
      />
      <BoundaryField
        plan={plan}
        label="Starts"
        detailLabel="Start"
        boundary={stream.start}
        options={boundaryOptions(plan, "start")}
        onChange={(change) =>
          updatePlan((d) => {
            d.streams[i].start = change(d.streams[i].start);
          })
        }
      />
      <BoundaryField
        plan={plan}
        label="Ends"
        detailLabel="End"
        boundary={stream.end}
        options={boundaryOptions(plan, "end")}
        onChange={(change) =>
          updatePlan((d) => {
            d.streams[i].end = change(d.streams[i].end);
          })
        }
      />
      <SelectField
        label="Grows with"
        value={stream.growth === "Inflation" ? "Inflation" : "None"}
        options={
          [
            { value: "Inflation", label: "Inflation" },
            { value: "None", label: "Nothing (flat)" },
          ] as const
        }
        onChange={(growth) =>
          updatePlan((d) => {
            d.streams[i].growth = growth;
          })
        }
      />
      {offersSurvivorShare && (
        <>
          <CheckboxField
            label="Continues for a survivor"
            tooltip="For a pension or annuity with a survivor benefit. The full amount never runs past this stream's owner's death. The share below is paid from that death, or from the stream's start if that is later, to the end of the plan, even when the stream had ended before the death."
            checked={stream.survivor_percentage !== null}
            onChange={(checked) =>
              updatePlan((d) => {
                d.streams[i].survivor_percentage = checked ? 0.5 : null;
              })
            }
          />
          {stream.survivor_percentage !== null && (
            <PercentField
              label="Survivor share"
              rate={stream.survivor_percentage}
              minPercent={0}
              maxPercent={100}
              onChange={(rate) =>
                updatePlan((d) => {
                  d.streams[i].survivor_percentage = rate;
                })
              }
            />
          )}
        </>
      )}
      <button
        type="button"
        className="remove"
        onClick={() =>
          updatePlan((d) => {
            d.streams.splice(i, 1);
          })
        }
      >
        {props.removeLabel}
      </button>
    </fieldset>
  );
}
