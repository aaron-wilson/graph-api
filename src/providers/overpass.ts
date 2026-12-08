import { z } from "zod";
import { getJson, type HttpTransport } from "./http.js";
import { citySchema, placeSchema, type Geocoder, type Place, type PlacesProvider } from "./port.js";

export const defaultOverpassUrl = "https://overpass-api.de/api/interpreter";
const responseSchema = z.object({
  elements: z.array(z.unknown()).max(100),
});
const itemSchema = z.object({
  tags: z.object({ name: z.string().optional(), tourism: z.string().optional() }).optional(),
});
/**
 * OpenStreetMap tourism features within a few kilometers of the geocoded city center. Searching
 * by coordinates, not by area name, keeps "Lisbon" from matching a namesake town elsewhere.
 */
export function createOverpassPlaces(
  endpoint: string,
  geocoder: Geocoder,
  transport: HttpTransport
): PlacesProvider {
  return {
    async find(city, signal) {
      const center = await geocoder.locate(citySchema.parse(city), signal);
      if (!center) return [];
      const around = `around:5000,${center.lat},${center.lon}`;
      const query = `[out:json][timeout:15];nwr(${around})["tourism"~"^(attraction|museum|gallery|viewpoint)$"]["name"];out tags 20;`;
      const raw = await getJson(
        transport,
        endpoint,
        responseSchema,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ data: query }),
        },
        signal
      );
      const places: Place[] = [];
      for (const value of raw.elements) {
        const item = itemSchema.safeParse(value);
        if (!item.success) continue;
        const parsed = placeSchema.safeParse({
          name: item.data.tags?.name?.trim().slice(0, 120) ?? "",
          category: item.data.tags?.tourism ?? "attraction",
        });
        if (parsed.success) places.push(parsed.data);
        if (places.length === 10) break;
      }
      return places;
    },
  };
}
