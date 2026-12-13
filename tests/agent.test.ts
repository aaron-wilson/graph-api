import { expect, it } from "vitest";
import { parseEnv } from "../src/config/env.js";
import { createProviders } from "../src/providers/index.js";
import { mockProviders } from "../src/providers/mock.js";
import { mockPlanningModel } from "../src/providers/mock-agent.js";
import {
  briefMessage,
  planningTools,
  readBrief,
  toolJsonSchema,
  type Itinerary,
  type PlanningBrief,
} from "../src/providers/planning.js";
import {
  ProviderError,
  type AgentMessage,
  type ModelEvent,
  type PlanningModel,
  type PlanningProviders,
} from "../src/providers/port.js";
import {
  AgentFallback,
  runPlanningAgent,
  validateItinerary,
  type AgentEvent,
} from "../src/trips/agent.js";
import { createTripService } from "../src/trips/service.js";
import type { Trip } from "../src/rest/client.js";

const brief: PlanningBrief = {
  city: "Lisbon",
  interests: ["food"],
  pace: "relaxed",
  days: [
    { date: "2030-01-01", activities: 2, keep: [] },
    { date: "2030-01-02", activities: 2, keep: [] },
  ],
};
const plan = (first = "Taste pastries in Belém"): Itinerary => ({
  days: [
    {
      date: "2030-01-01",
      activities: [
        { title: first, reason: "Matches your interest in food." },
        { title: "Visit Belém Tower", reason: "A landmark close to the bakery." },
      ],
    },
    {
      date: "2030-01-02",
      activities: [
        { title: "Walk through Alfama", reason: "Clear weather suits the hills." },
        { title: "Attend Live Music Night", reason: "Happening on this day." },
      ],
    },
  ],
});
const call = (name: string, input: unknown, id = name): ModelEvent => ({
  type: "tool_call",
  call: { id, name, input },
});
const submit = (itinerary: unknown, id = "submit") => call("submit_itinerary", itinerary, id);

/** A model that replays fixed turns and records the conversation it was shown each time. */
function scripted(...turns: ModelEvent[][]) {
  const seen: AgentMessage[][] = [];
  const model: PlanningModel = {
    async *turn({ messages }) {
      seen.push([...messages]);
      yield* turns[seen.length - 1] ?? [];
    },
  };
  return { model, seen };
}
const run = (
  model: PlanningModel,
  options: {
    providers?: Partial<PlanningProviders>;
    brief?: PlanningBrief;
    signal?: AbortSignal;
    deadlineMs?: number;
  } = {}
) => {
  const events: AgentEvent[] = [];
  const degraded: string[] = [];
  const result = runPlanningAgent(
    {
      model,
      providers: { ...mockProviders, ...options.providers },
      deadlineMs: options.deadlineMs ?? 5_000,
      onDegraded: (error) => degraded.push(`${error.provider}:${error.code}`),
    },
    options.brief ?? brief,
    (event) => events.push(event),
    options.signal
  );
  return { result, events, degraded };
};
const fallback = async (result: Promise<unknown>) => {
  const error = await result.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AgentFallback);
  return (error as AgentFallback).reason;
};
const lastResults = (messages: AgentMessage[] | undefined) => {
  const last = messages?.at(-1);
  return last?.role === "tool" ? last.results : [];
};

it("plans offline through the three lookups and one valid submission", async () => {
  const { result, events } = run(mockPlanningModel);
  const done = await result;
  expect(done).toMatchObject({ repaired: false, turns: 2 });
  expect(
    validateItinerary(brief, [{ name: "Live Music Night", date: "2030-01-02" }], done)
  ).toEqual([]);
  expect(events.filter((event) => event.type === "tool_call").map((event) => event.name)).toEqual([
    "get_weather",
    "find_places",
    "find_events",
  ]);
  expect(events.flatMap((event) => (event.type === "tool_result" ? [event.summary] : []))).toEqual([
    "Checked the weather",
    "Found 5 places",
    "Found 1 event",
  ]);
  expect(events.at(-1)).toMatchObject({ type: "itinerary" });
  // The event sits on its own day, and every activity carries a reason.
  expect(done.days[1]?.activities.map((activity) => activity.title)).toContain(
    "Attend Live Music Night"
  );
  expect(done.days.flatMap((day) => day.activities).every((activity) => activity.reason)).toBe(
    true
  );
  expect(await run(mockPlanningModel).result).toEqual(done);
});

it("returns every result of a turn in one message, errors included", async () => {
  const { model, seen } = scripted(
    [
      { type: "text", text: "Checking." },
      call("get_weather", { city: 42 }, "a"),
      call("find_places", { city: "Paris" }, "b"),
      call("find_events", { city: "Lisbon", start: "2029-12-31", end: "2030-01-02" }, "c"),
      call("delete_everything", {}, "d"),
      call("find_places", { city: "lisbon" }, "e"),
    ],
    [submit(plan())]
  );
  const { result, events } = run(model);
  await expect(result).resolves.toMatchObject({ turns: 2, repaired: false });
  const results = lastResults(seen[1]);
  expect(results.map((item) => [item.id, item.isError])).toEqual([
    ["a", true],
    ["b", true],
    ["c", true],
    ["d", true],
    ["e", false],
  ]);
  expect(results[1]?.content).toContain('city must be \\"Lisbon\\"');
  expect(results[2]?.content).toContain("between 2030-01-01 and 2030-01-02");
  expect(JSON.parse(results[4]?.content ?? "{}").places).toHaveLength(5);
  // A refused input never reaches a provider, so nothing is reported as degraded.
  expect(events.filter((event) => event.type === "tool_result")).toHaveLength(1);
});

it("hands a failed lookup back as an error result and keeps planning", async () => {
  const { model, seen } = scripted(
    [call("get_weather", { city: "Lisbon" }), call("find_places", { city: "Lisbon" })],
    [submit(plan())]
  );
  const { result, events, degraded } = run(model, {
    providers: {
      places: {
        find: async () => {
          throw new ProviderError("unavailable");
        },
      },
    },
  });
  await expect(result).resolves.toMatchObject({ turns: 2 });
  expect(degraded).toEqual(["places:unavailable"]);
  expect(lastResults(seen[1]).map((item) => item.isError)).toEqual([false, true]);
  expect(events).toContainEqual({
    type: "tool_result",
    name: "find_places",
    ok: false,
    summary: "Places unavailable",
  });
});

it("gives one repair turn with the exact problems, then accepts the fix", async () => {
  const broken = plan();
  broken.days[0]?.activities.pop();
  const { model, seen } = scripted([submit(broken, "first")], [submit(plan(), "second")]);
  await expect(run(model).result).resolves.toMatchObject({ repaired: true, turns: 2 });
  const [problem] = lastResults(seen[1]);
  expect(problem).toMatchObject({ id: "first", isError: true });
  expect(problem?.content).toContain("2030-01-01 needs exactly 2 activities, not 1");
});

it("falls back after a second broken plan, a prose-only answer, or too many turns", async () => {
  const broken = { days: [] };
  expect(await fallback(run(scripted([submit(broken)], [submit(broken)]).model).result)).toBe(
    "invalid_itinerary"
  );
  const prose: ModelEvent[] = [{ type: "text", text: "Here is your plan: day one..." }];
  const nudged = scripted(prose, prose);
  expect(await fallback(run(nudged.model).result)).toBe("no_submission");
  expect(nudged.seen[1]?.at(-1)).toEqual({
    role: "user",
    text: "Call submit_itinerary with the finished plan.",
  });
  const looping = scripted(
    ...Array.from({ length: 7 }, () => [call("get_weather", { city: "Lisbon" })])
  );
  expect(await fallback(run(looping.model).result)).toBe("turn_limit");
  expect(looping.seen).toHaveLength(6);
});

it("falls back when the model fails or the run outlives its deadline", async () => {
  const failing: PlanningModel = {
    // eslint-disable-next-line require-yield
    async *turn() {
      throw new ProviderError("rate_limit");
    },
  };
  const error = await run(failing).result.catch((caught: unknown) => caught);
  expect(error).toMatchObject({ reason: "model_failed", failure: { provider: "llm" } });
  const stalled: PlanningModel = {
    // eslint-disable-next-line require-yield
    async *turn(_request, signal) {
      await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
      throw new ProviderError("cancelled");
    },
  };
  expect(await fallback(run(stalled, { deadlineMs: 20 }).result)).toBe("timeout");
});

it("stops on cancellation without falling back", async () => {
  const controller = new AbortController();
  const { model } = scripted([call("get_weather", { city: "Lisbon" })], [submit(plan())]);
  const { result } = run(model, {
    signal: controller.signal,
    providers: {
      weather: {
        current: async () => {
          controller.abort();
          throw new ProviderError("cancelled");
        },
      },
    },
  });
  const error = await result.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ProviderError);
  expect(error).toMatchObject({ code: "cancelled" });
});

it("rejects plans that move an event, drop a pinned title or repeat an activity", () => {
  const events = [{ name: "Live Music Night", date: "2030-01-02" }];
  expect(validateItinerary(brief, events, plan())).toEqual([]);
  expect(validateItinerary(brief, events, plan("Attend live music night early"))).toEqual([
    '"Live Music Night" happens on 2030-01-02, not 2030-01-01',
  ]);
  expect(validateItinerary(brief, events, plan("visit belém tower"))).toEqual([
    "2030-01-01 repeats a title; each activity must differ",
  ]);
  const pinned: PlanningBrief = {
    ...brief,
    days: [{ date: "2030-01-01", activities: 2, keep: ["Dinner at Ramiro"] }],
  };
  expect(validateItinerary(pinned, events, plan())).toEqual([
    "days must be exactly these dates in this order: 2030-01-01",
    '2030-01-01 must keep this title unchanged: "Dinner at Ramiro"',
  ]);
});

it("derives each tool's JSON Schema from its Zod schema and round-trips the brief", () => {
  expect(planningTools.map((tool) => tool.name)).toEqual([
    "get_weather",
    "find_places",
    "find_events",
    "submit_itinerary",
  ]);
  for (const tool of planningTools) {
    const schema = toolJsonSchema(tool);
    expect(schema).toMatchObject({ type: "object", additionalProperties: false });
    expect(Object.keys(schema.properties ?? {})).toEqual(schema.required);
  }
  expect(readBrief(briefMessage(brief))).toEqual(brief);
  expect(readBrief("Plan this trip.")).toBeNull();
  expect(readBrief('<brief>\n{"city":""}\n</brief>')).toBeNull();
});

it("selects the offline agent by default and a vendor planner when chosen", () => {
  expect(createProviders(parseEnv({})).agent).toBe(mockPlanningModel);
  const vendor = createProviders(
    parseEnv({ PROVIDER_LLM: "openai", OPENAI_API_KEY: "sk-test", OPENAI_MODEL: "model" })
  );
  expect(vendor.agent).toBeDefined();
  expect(vendor.agent).not.toBe(mockPlanningModel);
});

function service(providers: PlanningProviders, trip?: Trip) {
  type Rest = Parameters<typeof createTripService>[0]["rest"];
  const saved: { days: Trip["days"] }[] = [];
  const reasons: string[] = [];
  const degraded: string[] = [];
  let next = 0;
  const rest = {
    create: async (body: { days: Trip["days"] }) => {
      saved.push(body);
      return { id: "00000000-0000-4000-8000-000000000009", ...body };
    },
    update: async (_id: string, _version: number, body: { days: Trip["days"] }) => {
      saved.push(body);
      return { ...trip, ...body };
    },
  } as unknown as Rest;
  const trips = createTripService({
    rest,
    providers,
    principal: { id: "owner" },
    newId: () => `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`,
    onDegraded: (error) => degraded.push(`${error.provider}:${error.code}`),
    onFallback: (reason) => reasons.push(reason),
  });
  return { trips, saved, reasons, degraded };
}
const create = {
  city: "Lisbon",
  startDate: "2030-01-01",
  dayCount: 2,
  preferences: { interests: ["food"], pace: "relaxed" as const },
};

it("streams agent steps as notes and saves the agent's plan", async () => {
  const { trips, saved, reasons } = service({ ...mockProviders, agent: mockPlanningModel });
  const notes: string[] = [];
  let committed = 0;
  await trips.generateCreate(
    create,
    (chunk) => notes.push(chunk),
    new AbortController().signal,
    () => committed++
  );
  expect(notes.join("")).toBe(
    "Looking into Lisbon.\nChecked the weather.\nFound 5 places.\nFound 1 event.\nPutting the days together.\n"
  );
  expect(committed).toBe(1);
  expect(reasons).toEqual([]);
  expect(saved[0]?.days.map((day) => day.activities.map((activity) => activity.title))).toEqual([
    ["Explore food in Lisbon", "Visit Belém Tower"],
    ["Attend Live Music Night", "Visit Jerónimos Monastery"],
  ]);
  expect(
    saved[0]?.days.flatMap((day) => day.activities).every((activity) => !activity.pinned)
  ).toBe(true);
  // Every planned activity is saved with the reason the model gave.
  expect(saved[0]?.days[0]?.activities[0]).toMatchObject({
    title: "Explore food in Lisbon",
    reason: "Matches your interest in food.",
  });
  expect(saved[0]?.days.flatMap((day) => day.activities).every((activity) => activity.reason)).toBe(
    true
  );
});

it("keeps pinned activities and their identity when the agent refines a trip", async () => {
  const pinnedId = "00000000-0000-4000-8000-00000000abcd";
  const trip = {
    id: "00000000-0000-4000-8000-000000000001",
    city: "Lisbon",
    preferences: create.preferences,
    version: 3,
    days: [
      {
        id: "00000000-0000-4000-8000-000000000002",
        date: "2030-01-01",
        activities: [
          { id: pinnedId, title: "Dinner at Ramiro", pinned: true },
          { id: "00000000-0000-4000-8000-00000000dead", title: "Old idea", pinned: false },
        ],
      },
    ],
  } as unknown as Trip;
  const { trips, saved } = service({ ...mockProviders, agent: mockPlanningModel }, trip);
  await trips.generateRefine(
    { trip, version: 3, preferences: { interests: ["art"], pace: "balanced" } },
    () => undefined,
    new AbortController().signal,
    () => undefined
  );
  const [day] = saved[0]?.days ?? [];
  expect(day?.id).toBe("00000000-0000-4000-8000-000000000002");
  expect(day?.activities[0]).toEqual({ id: pinnedId, title: "Dinner at Ramiro", pinned: true });
  expect(day?.activities.map((activity) => activity.title)).toEqual([
    "Dinner at Ramiro",
    "Attend Live Music Night",
    "Explore art in Lisbon",
  ]);
});

it("falls back to the standard plan, says so once, and asks each source once", async () => {
  const asked = { weather: 0, places: 0 };
  const stubborn = scripted(
    [call("get_weather", { city: "Lisbon" }), call("find_places", { city: "Lisbon" })],
    [submit({ days: [] })],
    [submit({ days: [] })]
  );
  const { trips, saved, reasons, degraded } = service({
    ...mockProviders,
    weather: {
      current: async (city) => {
        asked.weather++;
        return mockProviders.weather.current(city);
      },
    },
    places: {
      find: async () => {
        asked.places++;
        throw new ProviderError("unavailable");
      },
    },
    agent: stubborn.model,
  });
  const notes: string[] = [];
  await trips.generateCreate(
    create,
    (chunk) => notes.push(chunk),
    new AbortController().signal,
    () => undefined
  );
  expect(reasons).toEqual(["invalid_itinerary"]);
  expect(asked).toEqual({ weather: 1, places: 1 });
  expect(degraded).toEqual(["places:unavailable"]);
  expect(notes.join("")).toBe(
    "Checked the weather.\nPlaces unavailable; planning without it.\nPlanner unavailable; using the standard plan.\n"
  );
  expect(saved[0]?.days).toHaveLength(2);
  expect(saved[0]?.days[0]?.activities.map((activity) => activity.title)).toContain(
    "Explore food in Lisbon"
  );
  // The standard plan gives no reasons.
  expect(JSON.stringify(saved[0])).not.toContain('"reason"');
});
