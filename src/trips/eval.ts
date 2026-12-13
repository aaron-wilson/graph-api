import type { PlanningBrief } from "../providers/planning.js";
import { ProviderError, type PlanningModel } from "../providers/port.js";
import { AgentFallback, runPlanningAgent } from "./agent.js";
import { ACTIVITIES_PER_DAY, tripDayDates, type Lookups } from "./planner.js";

/** One fixed planning request, with the sources it runs against. */
export interface EvalCase {
  name: string;
  brief: PlanningBrief;
  /** Adjusts the sources for this case, such as a failing places source. */
  sources?: (base: Lookups) => Lookups;
}
export type EvalResult =
  | { name: string; score: "valid" | "repaired"; turns: number; tokens: number }
  | { name: string; score: "fallback"; reason: string; tokens: number };
export interface EvalReport {
  results: EvalResult[];
  valid: number;
  repaired: number;
  fallback: number;
  inputTokens: number;
  outputTokens: number;
}

function brief(
  city: string,
  startDate: string,
  dayCount: number,
  pace: PlanningBrief["pace"],
  interests: string[] = [],
  keep: Record<string, string[]> = {}
): PlanningBrief {
  return {
    city,
    interests,
    pace,
    days: tripDayDates(startDate, dayCount).map((date) => {
      const kept = keep[date] ?? [];
      return { date, activities: Math.max(ACTIVITIES_PER_DAY[pace], kept.length), keep: kept };
    }),
  };
}

/** Ten requests that cover the plan rules: sizes, paces, pins, missing data and failures. */
export const evalCases: readonly EvalCase[] = [
  { name: "one day", brief: brief("Lisbon", "2030-03-02", 1, "balanced", ["food"]) },
  { name: "thirty days", brief: brief("Rome", "2030-04-01", 30, "relaxed", ["art", "food"]) },
  { name: "busy pace", brief: brief("Paris", "2030-05-10", 3, "busy", ["museums"]) },
  { name: "no interests", brief: brief("Tokyo", "2030-06-01", 2, "balanced") },
  {
    name: "refine with pins",
    brief: brief("Lisbon", "2030-03-02", 2, "balanced", ["food"], {
      "2030-03-02": ["Dinner at Ramiro"],
      "2030-03-03": ["Sunset at Miradouro da Senhora do Monte"],
    }),
  },
  {
    name: "pins over the pace",
    brief: brief("Porto", "2030-07-04", 1, "relaxed", [], {
      "2030-07-04": ["Port cellar tour", "Ribeira walk", "Livraria Lello"],
    }),
  },
  { name: "unknown city", brief: brief("Smallville", "2030-08-01", 2, "relaxed", ["parks"]) },
  {
    name: "places unavailable",
    brief: brief("Berlin", "2030-09-01", 2, "balanced", ["history"]),
    sources: (base) => ({
      ...base,
      places: {
        find: async () => {
          throw new ProviderError("unavailable");
        },
      },
    }),
  },
  {
    name: "event on the first day",
    brief: brief("Oslo", "2030-10-01", 3, "balanced", ["music"]),
    sources: (base) => ({
      ...base,
      events: { find: async (_city, dates) => [{ name: "Opera Premiere", date: dates.start }] },
    }),
  },
  {
    name: "long city name",
    brief: brief(
      "Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch",
      "2030-11-01",
      1,
      "busy"
    ),
  },
];

/**
 * Runs each case through the planning agent and scores it by the plan rules: valid on the first
 * submission, repaired once, or fell back to the standard plan. Records no model text.
 */
export async function scorePlans(
  model: (testCase: EvalCase) => PlanningModel,
  sources: Lookups,
  options: { deadlineMs: number; cases?: readonly EvalCase[] }
): Promise<EvalReport> {
  const report: EvalReport = {
    results: [],
    valid: 0,
    repaired: 0,
    fallback: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  for (const testCase of options.cases ?? evalCases) {
    const usage = { input: 0, output: 0 };
    const counted = model(testCase);
    // Count tokens from the stream itself, so a run that falls back still reports its cost.
    const metered: PlanningModel = {
      ...(counted.provider === undefined ? {} : { provider: counted.provider }),
      ...(counted.model === undefined ? {} : { model: counted.model }),
      async *turn(request, signal) {
        for await (const event of counted.turn(request, signal)) {
          if (event.type === "usage") {
            usage.input += event.inputTokens;
            usage.output += event.outputTokens;
          }
          yield event;
        }
      },
    };
    const lookups = testCase.sources ? testCase.sources(sources) : sources;
    try {
      const run = await runPlanningAgent(
        { model: metered, providers: lookups, deadlineMs: options.deadlineMs },
        testCase.brief
      );
      const score = run.repaired ? "repaired" : "valid";
      report[score] += 1;
      report.results.push({
        name: testCase.name,
        score,
        turns: run.turns,
        tokens: usage.input + usage.output,
      });
    } catch (error) {
      if (!(error instanceof AgentFallback)) throw error;
      report.fallback += 1;
      report.results.push({
        name: testCase.name,
        score: "fallback",
        reason: error.failure ? `${error.reason}:${error.failure.code}` : error.reason,
        tokens: usage.input + usage.output,
      });
    }
    report.inputTokens += usage.input;
    report.outputTokens += usage.output;
  }
  return report;
}
