import { z } from "zod";

export const citySchema = z.string().trim().min(1).max(100);
export const weatherSchema = z.string().trim().min(1).max(120);
export const placeSchema = z.object({
  name: z.string().trim().min(1).max(120),
  category: z.string().trim().min(1).max(80),
});
export const eventSchema = z.object({
  name: z.string().trim().min(1).max(120),
  date: z.string().date(),
});
export const promptSchema = z.string().trim().min(1).max(4000);
export interface WeatherProvider {
  current(city: string, signal?: AbortSignal): Promise<string>;
}
export type Place = z.infer<typeof placeSchema>;
/** Points of interest for a city: named places worth visiting, best first. */
export interface PlacesProvider {
  find(city: string, signal?: AbortSignal): Promise<Place[]>;
}
export interface Coordinates {
  lat: number;
  lon: number;
}
/** Resolves a city name to the coordinates of its best-known match, or null if none. */
export interface Geocoder {
  locate(city: string, signal?: AbortSignal): Promise<Coordinates | null>;
}
export type CityEvent = z.infer<typeof eventSchema>;
/** Inclusive calendar range, YYYY-MM-DD. */
export interface DateRange {
  start: string;
  end: string;
}
/** Dated events in a city; every result falls inside the requested range. */
export interface EventsProvider {
  find(city: string, dates: DateRange, signal?: AbortSignal): Promise<CityEvent[]>;
}
export const inRange = (date: string, { start, end }: DateRange) => date >= start && date <= end;
export interface LlmProvider {
  stream(prompt: string, signal?: AbortSignal): AsyncIterable<string>;
}
export interface PlanningProviders {
  weather: WeatherProvider;
  places: PlacesProvider;
  events: EventsProvider;
  llm: LlmProvider;
}
export class ProviderError extends Error {
  constructor(
    public readonly code:
      | "timeout"
      | "rate_limit"
      | "unavailable"
      | "invalid_response"
      | "cancelled"
      | "output_limit"
  ) {
    super("Planning provider unavailable");
  }
  /** Which provider failed, such as "places"; set by the innermost observed operation. */
  provider?: string;
  /** The vendor's HTTP status when it answered with an error; never its body. */
  status?: number;
  /** How many requests were sent before giving up. */
  attempts?: number;
  /** The network error code, such as ENOTFOUND, when no response arrived. */
  network?: string;
  /** Why a response was rejected (too_large, not_json, wrong_shape) or not sent (circuit_open). */
  reason?: "too_large" | "not_json" | "wrong_shape" | "circuit_open";
  /** Which adapter failed when a capability has several, such as "wikipedia" for places. */
  source?: string;
}
