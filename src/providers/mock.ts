import { catalogPlaces } from "./catalog.js";
import { citySchema, promptSchema, ProviderError, type PlanningProviders } from "./port.js";

const hash = (input: string) =>
  [...input.toLowerCase()].reduce((sum, char) => sum + char.charCodeAt(0), 0);
export const mockProviders: PlanningProviders = {
  weather: {
    async current(city) {
      const choices = ["Clear", "Cloudy", "Mild"];
      return choices[hash(citySchema.parse(city)) % choices.length] ?? "Mild";
    },
  },
  places: {
    // Real landmarks for listed cities; a deterministic placeholder elsewhere.
    async find(city) {
      const value = citySchema.parse(city);
      const listed = await catalogPlaces.find(value);
      return listed.length > 0 ? listed : [{ name: `Central ${value} Museum`, category: "museum" }];
    },
  },
  events: {
    // One evening event on the last day of the trip, so it always lands inside the plan.
    async find(city, dates) {
      citySchema.parse(city);
      return [{ name: "Live Music Night", date: dates.end }];
    },
  },
  llm: {
    async *stream(prompt, signal) {
      const value = promptSchema.parse(prompt);
      // The planner uses the streamed text as an activity title, so it must read as one.
      const city = /^Plan activities in (.+?) for\b/.exec(value)?.[1] ?? "the city";
      for (const chunk of [
        `Start with an unhurried walk through ${city.slice(0, 60)},`,
        " pausing wherever something catches your eye.",
      ]) {
        if (signal?.aborted) throw new ProviderError("cancelled");
        yield chunk;
      }
    },
  },
};
