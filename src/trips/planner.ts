import { ProviderError, type PlanningProviders } from "../providers/port.js";
import type { Activity, Day, Preferences } from "../rest/client.js";
import { observed } from "../otel/operations.js";

const DAY_MS = 86_400_000;
const MAX_TITLE = 120;
const ACTIVITIES_PER_DAY: Record<Preferences["pace"], number> = {
  relaxed: 2,
  balanced: 3,
  busy: 4,
};

/** Reports an enrichment that failed and was left out of the plan. */
export type DegradedHandler = (error: ProviderError) => void;

/** A failed enrichment degrades the plan; only cancellation and code faults stop it. */
export function degradable(error: unknown, signal?: AbortSignal): error is ProviderError {
  return error instanceof ProviderError && error.code !== "cancelled" && !signal?.aborted;
}

/**
 * Collects distinct activity ideas from the configured providers; order is deterministic.
 * Weather, places and events are enrichments: one that fails is reported and left out, so a
 * plan always comes back from the interests alone. Mock data is never substituted.
 */
export async function gatherIdeas(
  providers: PlanningProviders,
  city: string,
  interests: readonly string[],
  signal?: AbortSignal,
  onDegraded: DegradedHandler = () => undefined
): Promise<string[]> {
  return observed("planner.gather", async () => {
    const [weather, places, events] = await Promise.allSettled([
      observed("provider.weather", () => providers.weather.current(city, signal)),
      observed("provider.places", () => providers.places.find(city, signal)),
      observed("provider.events", () => providers.events.find(city, signal)),
    ]);
    const value = <T>(result: PromiseSettledResult<T>, empty: T): T => {
      if (result.status === "fulfilled") return result.value;
      if (!degradable(result.reason, signal)) throw result.reason;
      onDegraded(result.reason);
      return empty;
    };
    const found = {
      weather: value(weather, ""),
      places: value(places, []),
      events: value(events, []),
    };
    const ideas = [
      ...interests.map((interest) => `Explore ${interest} in ${city}`),
      ...found.places.map((place) => `Visit ${place.name}`),
      ...found.events.map((event) => `Attend ${event.name} (${event.date})`),
      found.weather ? `Walk around ${city} (${found.weather})` : `Walk around ${city}`,
    ].map((idea) => idea.slice(0, MAX_TITLE));
    return [...new Set(ideas)];
  });
}

/** Picks up to `count` ideas starting at a rotating offset, skipping titles the day already has. */
function pick(ideas: readonly string[], offset: number, count: number, taken: Set<string>) {
  const chosen: string[] = [];
  for (let step = 0; step < ideas.length && chosen.length < count; step++) {
    const idea = ideas[(offset + step) % ideas.length];
    if (idea !== undefined && !taken.has(idea)) {
      chosen.push(idea);
      taken.add(idea);
    }
  }
  return chosen;
}

export function planDays(
  ideas: readonly string[],
  startDate: string,
  dayCount: number,
  pace: Preferences["pace"],
  newId: () => string
): Day[] {
  const start = Date.parse(`${startDate}T00:00:00.000Z`);
  const perDay = ACTIVITIES_PER_DAY[pace];
  return Array.from({ length: dayCount }, (_, index) => ({
    id: newId(),
    date: new Date(start + index * DAY_MS).toISOString().slice(0, 10),
    activities: pick(ideas, index * perDay, perDay, new Set()).map((title) => ({
      id: newId(),
      title,
      pinned: false,
    })),
  }));
}

/** Keeps pinned activities and replans the rest of each day for the given pace. */
export function refineDays(
  days: readonly Day[],
  ideas: readonly string[],
  pace: Preferences["pace"],
  newId: () => string
): Day[] {
  const perDay = ACTIVITIES_PER_DAY[pace];
  return days.map((day, index) => {
    const pinned = day.activities.filter((activity) => activity.pinned);
    const taken = new Set(pinned.map((activity) => activity.title));
    const added: Activity[] = pick(ideas, index * perDay, perDay - pinned.length, taken).map(
      (title) => ({ id: newId(), title, pinned: false })
    );
    return { ...day, activities: [...pinned, ...added] };
  });
}
