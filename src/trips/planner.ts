import { ProviderError, type DateRange, type PlanningProviders } from "../providers/port.js";
import type { Activity, Day, Preferences } from "../rest/client.js";
import { observed } from "../otel/operations.js";

const DAY_MS = 86_400_000;
const MAX_TITLE = 120;
export const ACTIVITIES_PER_DAY: Record<Preferences["pace"], number> = {
  relaxed: 2,
  balanced: 3,
  busy: 4,
};

/** The read-only sources a plan draws on. */
export type Lookups = Pick<PlanningProviders, "weather" | "places" | "events">;

/** Activity ideas: open ones fit any day; dated ones belong to their own day only. */
export interface Ideas {
  open: string[];
  dated: { date: string; title: string }[];
}

/** The inclusive dates a trip covers. */
export function tripDates(startDate: string, dayCount: number): DateRange {
  const start = Date.parse(`${startDate}T00:00:00.000Z`);
  return {
    start: startDate,
    end: new Date(start + (dayCount - 1) * DAY_MS).toISOString().slice(0, 10),
  };
}

/** Every date of a trip, in order. */
export function tripDayDates(startDate: string, dayCount: number): string[] {
  const start = Date.parse(`${startDate}T00:00:00.000Z`);
  return Array.from({ length: dayCount }, (_, index) =>
    new Date(start + index * DAY_MS).toISOString().slice(0, 10)
  );
}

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
  providers: Lookups,
  city: string,
  interests: readonly string[],
  dates: DateRange,
  signal?: AbortSignal,
  onDegraded: DegradedHandler = () => undefined
): Promise<Ideas> {
  return observed("planner.gather", async () => {
    const [weather, places, events] = await Promise.allSettled([
      observed("provider.weather", () => providers.weather.current(city, signal)),
      observed("provider.places", () => providers.places.find(city, signal)),
      observed("provider.events", () => providers.events.find(city, dates, signal)),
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
    const open = [
      ...interests.map((interest) => `Explore ${interest} in ${city}`),
      ...found.places.map((place) => `Visit ${place.name}`),
      found.weather ? `Walk around ${city} (${found.weather})` : `Walk around ${city}`,
    ].map((idea) => idea.slice(0, MAX_TITLE));
    // The day's heading shows the date, so an event title needs none of its own.
    const dated = found.events
      .map((event) => ({ date: event.date, title: `Attend ${event.name}`.slice(0, MAX_TITLE) }))
      .filter(
        (event, index, all) =>
          all.findIndex((other) => other.title === event.title && other.date === event.date) ===
          index
      );
    return { open: [...new Set(open)], dated };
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

/** A day's events first (up to its capacity), then open ideas from a rotating offset. */
function fill(ideas: Ideas, date: string, offset: number, count: number, taken: Set<string>) {
  const events: string[] = [];
  for (const event of ideas.dated) {
    if (events.length >= count) break;
    if (event.date === date && !taken.has(event.title)) {
      events.push(event.title);
      taken.add(event.title);
    }
  }
  return [...events, ...pick(ideas.open, offset, count - events.length, taken)];
}

export function planDays(
  ideas: Ideas,
  startDate: string,
  dayCount: number,
  pace: Preferences["pace"],
  newId: () => string
): Day[] {
  const start = Date.parse(`${startDate}T00:00:00.000Z`);
  const perDay = ACTIVITIES_PER_DAY[pace];
  return Array.from({ length: dayCount }, (_, index) => {
    const date = new Date(start + index * DAY_MS).toISOString().slice(0, 10);
    return {
      id: newId(),
      date,
      activities: fill(ideas, date, index * perDay, perDay, new Set()).map((title) => ({
        id: newId(),
        title,
        pinned: false,
      })),
    };
  });
}

/** Keeps pinned activities and replans the rest of each day for the given pace. */
export function refineDays(
  days: readonly Day[],
  ideas: Ideas,
  pace: Preferences["pace"],
  newId: () => string
): Day[] {
  const perDay = ACTIVITIES_PER_DAY[pace];
  return days.map((day, index) => {
    const pinned = day.activities.filter((activity) => activity.pinned);
    const taken = new Set(pinned.map((activity) => activity.title));
    const added: Activity[] = fill(
      ideas,
      day.date,
      index * perDay,
      perDay - pinned.length,
      taken
    ).map((title) => ({ id: newId(), title, pinned: false }));
    return { ...day, activities: [...pinned, ...added] };
  });
}

/** The inclusive dates a saved itinerary covers. */
export function daysRange(days: readonly Day[]): DateRange {
  const dates = days.map((day) => day.date).sort();
  return { start: dates[0] ?? "", end: dates.at(-1) ?? "" };
}
