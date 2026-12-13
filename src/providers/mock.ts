import { catalogPlaces } from "./catalog.js";
import { mockPlanningModel } from "./mock-agent.js";
import { citySchema, type PlanningProviders } from "./port.js";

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
  agent: mockPlanningModel,
};
