import type { CashFlowStream } from "../types/generated/CashFlowStream";

/** A stream as an "Add" button puts it in the plan: what every new one starts
 * with, and what this one says about itself. */
export function newStream(
  stream: Pick<CashFlowStream, "id" | "name" | "owner" | "direction" | "start" | "end"> &
    Partial<CashFlowStream>,
): CashFlowStream {
  return {
    annual_amount: 0,
    growth: "Inflation",
    survivor_percentage: null,
    kind: "General",
    ...stream,
  };
}
