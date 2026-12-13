import { expect, it } from "vitest";
import { mockProviders } from "../src/providers/mock.js";
import { mockPlanningModel } from "../src/providers/mock-agent.js";
import type { ModelEvent, PlanningModel } from "../src/providers/port.js";
import { evalCases, scorePlans, type EvalCase } from "../src/trips/eval.js";
import { recorded, type Vendor } from "./vendor-streams.js";

it("scores every fixed request valid on the first try with the offline planner", async () => {
  const report = await scorePlans(() => mockPlanningModel, mockProviders, { deadlineMs: 5000 });
  expect(report.results).toHaveLength(10);
  expect(report.results.filter((result) => result.score !== "valid")).toEqual([]);
  expect(report).toMatchObject({ valid: 10, repaired: 0, fallback: 0, inputTokens: 0 });
});

/** The offline planner's turns for one case, captured so a vendor stream can replay them. */
async function recordTurns(testCase: EvalCase) {
  const turns: ModelEvent[][] = [];
  const recorder: PlanningModel = {
    async *turn(request, signal) {
      const events: ModelEvent[] = [];
      for await (const event of mockPlanningModel.turn(request, signal)) {
        events.push(event);
        yield event;
      }
      turns.push(events);
    },
  };
  await scorePlans(() => recorder, mockProviders, { deadlineMs: 5000, cases: [testCase] });
  return turns;
}

for (const vendor of ["anthropic", "openai"] as const satisfies readonly Vendor[]) {
  it(`${vendor}: scores the same requests through recorded vendor streams`, async () => {
    const recordings = new Map<string, ModelEvent[][]>();
    for (const testCase of evalCases) recordings.set(testCase.name, await recordTurns(testCase));
    const report = await scorePlans(
      (testCase) => recorded(vendor, ...(recordings.get(testCase.name) ?? [])).model,
      mockProviders,
      { deadlineMs: 5000 }
    );
    expect(report).toMatchObject({ valid: 10, repaired: 0, fallback: 0 });
    // Each recorded turn reports 100 input and 20 output tokens; every case takes two turns.
    expect(report).toMatchObject({ inputTokens: 2000, outputTokens: 400 });
  });
}

it("scores a broken planner as repaired or fallen back, with the reason", async () => {
  const broken: PlanningModel = {
    async *turn() {
      yield {
        type: "tool_call",
        call: { id: "s", name: "submit_itinerary", input: { days: [] } },
      } satisfies ModelEvent;
    },
  };
  const report = await scorePlans(() => broken, mockProviders, {
    deadlineMs: 5000,
    cases: evalCases.slice(0, 2),
  });
  expect(report.results.map((result) => [result.name, result.score])).toEqual([
    ["one day", "fallback"],
    ["thirty days", "fallback"],
  ]);
  expect(report.results[0]).toMatchObject({ reason: "invalid_itinerary" });
});
