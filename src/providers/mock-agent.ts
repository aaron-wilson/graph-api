import { z } from "zod";
import {
  MAX_REASON,
  MAX_TITLE,
  readBrief,
  type Itinerary,
  type PlanningBrief,
} from "./planning.js";
import {
  ProviderError,
  eventSchema,
  placeSchema,
  weatherSchema,
  type AgentMessage,
  type CityEvent,
  type Place,
  type PlanningModel,
} from "./port.js";

type Idea = Itinerary["days"][number]["activities"][number];
interface Found {
  weather: string;
  places: Place[];
  events: CityEvent[];
}
const results = {
  get_weather: z.object({ weather: weatherSchema }),
  find_places: z.object({ places: z.array(placeSchema) }),
  find_events: z.object({ events: z.array(eventSchema) }),
};

/** What the lookups returned so far; a failed or missing one leaves its part empty. */
function gathered(messages: readonly AgentMessage[]): Found | null {
  const found: Found = { weather: "", places: [], events: [] };
  let any = false;
  for (const message of messages) {
    if (message.role !== "tool") continue;
    any = true;
    for (const result of message.results) {
      if (result.isError) continue;
      let data: unknown;
      try {
        data = JSON.parse(result.content);
      } catch {
        continue;
      }
      if (result.name === "get_weather")
        found.weather = results.get_weather.safeParse(data).data?.weather ?? "";
      if (result.name === "find_places")
        found.places = results.find_places.safeParse(data).data?.places ?? [];
      if (result.name === "find_events")
        found.events = results.find_events.safeParse(data).data?.events ?? [];
    }
  }
  return any ? found : null;
}

const SPARE = [
  "Try a neighborhood café",
  "Browse a local market",
  "Find a viewpoint over the city",
  "Take an evening stroll",
  "Visit an independent bookshop",
  "Have dinner somewhere new",
  "Rest in a city park",
  "Follow a side street on foot",
];
const idea = (title: string, reason: string): Idea => ({
  title: title.slice(0, MAX_TITLE),
  reason: reason.slice(0, MAX_REASON),
});

/** A plan that meets every rule of the brief, built only from what the lookups returned. */
function compose(brief: PlanningBrief, found: Found): Itinerary {
  const { city } = brief;
  const open = [
    ...brief.interests.map((interest) =>
      idea(`Explore ${interest} in ${city}`, `Matches your interest in ${interest}.`)
    ),
    ...found.places.map((place) =>
      idea(`Visit ${place.name}`, `A well-known ${place.category} in ${city}.`)
    ),
    idea(
      `Walk around ${city}`,
      found.weather
        ? `${found.weather} weather suits time outdoors.`
        : "An easy way to see the city."
    ),
    ...SPARE.map((title) => idea(title, `A flexible stop for a ${brief.pace} day.`)),
  ];
  return {
    days: brief.days.map((day, index) => {
      const chosen: Idea[] = [];
      const taken = new Set<string>();
      const add = (next: Idea) => {
        const title = next.title.trim().toLowerCase();
        if (chosen.length >= day.activities || taken.has(title)) return;
        taken.add(title);
        chosen.push(next);
      };
      // Kept titles always stay, even when they outnumber the day's size.
      for (const kept of day.keep) {
        taken.add(kept.trim().toLowerCase());
        chosen.push({ title: kept, reason: "Kept from your current plan." });
      }
      for (const event of found.events)
        if (event.date === day.date) add(idea(`Attend ${event.name}`, "Happening on this day."));
      for (let step = 0; step < open.length; step++) {
        const next = open[(index * day.activities + step) % open.length];
        if (next) add(next);
      }
      return { date: day.date, activities: chosen };
    }),
  };
}

/**
 * The offline planning model: a fixed script that still takes real agent steps. It first asks
 * for the three lookups, then hands in a plan composed from their results. No network, no key.
 */
export const mockPlanningModel: PlanningModel = {
  provider: "wander",
  model: "offline-planner",
  async *turn({ messages }, signal) {
    if (signal?.aborted) throw new ProviderError("cancelled");
    const first = messages[0];
    const brief = first?.role === "user" ? readBrief(first.text) : null;
    if (!brief) throw new ProviderError("invalid_response");
    const found = gathered(messages);
    const turn = messages.filter((message) => message.role === "assistant").length + 1;
    if (!found) {
      const { city } = brief;
      const range = { start: brief.days[0]?.date ?? "", end: brief.days.at(-1)?.date ?? "" };
      yield { type: "text", text: `Looking into ${city}.\n` };
      yield {
        type: "tool_call",
        call: { id: `mock-${turn}-1`, name: "get_weather", input: { city } },
      };
      yield {
        type: "tool_call",
        call: { id: `mock-${turn}-2`, name: "find_places", input: { city } },
      };
      yield {
        type: "tool_call",
        call: { id: `mock-${turn}-3`, name: "find_events", input: { city, ...range } },
      };
      return;
    }
    yield { type: "text", text: "Putting the days together.\n" };
    yield {
      type: "tool_call",
      call: { id: `mock-${turn}-1`, name: "submit_itinerary", input: compose(brief, found) },
    };
  },
};
