import { z } from "zod";
import { getJson, type HttpTransport } from "./http.js";
import { citySchema, placeSchema, type Geocoder, type Place, type PlacesProvider } from "./port.js";

export const defaultWikipediaUrl = "https://en.wikipedia.org/w/api.php";
const query = (endpoint: string, params: Record<string, string>) =>
  `${endpoint}?${new URLSearchParams({ action: "query", format: "json", formatversion: "2", ...params })}`;

const coordinatesSchema = z.object({
  query: z
    .object({
      pages: z
        .array(
          z.object({
            coordinates: z.array(z.object({ lat: z.number(), lon: z.number() })).optional(),
          })
        )
        .max(5),
    })
    .optional(),
});
/**
 * Geocodes a city through its Wikipedia article. An ambiguous name resolves to the article
 * readers mean most often ("Lisbon" is Portugal's capital); a disambiguation page has no
 * coordinates, so the result is null.
 */
export function createWikipediaGeocoder(endpoint: string, transport: HttpTransport): Geocoder {
  return {
    async locate(city, signal) {
      const titles = citySchema.parse(city);
      const url = query(endpoint, { prop: "coordinates", redirects: "1", titles });
      const raw = await getJson(transport, url, coordinatesSchema, {}, signal);
      return raw.query?.pages[0]?.coordinates?.[0] ?? null;
    },
  };
}

const nearbySchema = z.object({
  query: z
    .object({
      pages: z
        .array(
          z.object({
            title: z.string(),
            description: z.string().optional(),
            pageviews: z.record(z.string(), z.number().nullable()).optional(),
          })
        )
        .max(50),
    })
    .optional(),
});
/** Article descriptions that name somewhere to visit, not an agency, school or station. */
const visitable =
  /\b(museum|gallery|park|garden|monument|memorial|church|cathedral|basilica|chapel|monastery|convent|temple|shrine|mosque|synagogue|castle|palace|fort|fortress|tower|bridge|square|plaza|market|theatre|theater|opera|aquarium|zoo|beach|viewpoint|landmark|historic|heritage|neighbou?rhood|quarter)\b/i;
/**
 * Wikipedia articles near the city center that describe a place to visit, most-read first,
 * so well-known places rise to the top without a curated list.
 */
export function createWikipediaPlaces(
  endpoint: string,
  geocoder: Geocoder,
  transport: HttpTransport
): PlacesProvider {
  return {
    async find(city, signal) {
      const value = citySchema.parse(city);
      const center = await geocoder.locate(value, signal);
      if (!center) return [];
      const url = query(endpoint, {
        generator: "geosearch",
        ggscoord: `${center.lat}|${center.lon}`,
        ggsradius: "8000",
        ggslimit: "50",
        prop: "description|pageviews",
        pvipdays: "7",
      });
      const raw = await getJson(transport, url, nearbySchema, {}, signal);
      const views = (page: { pageviews?: Record<string, number | null> | undefined }) =>
        Object.values(page.pageviews ?? {}).reduce<number>((sum, count) => sum + (count ?? 0), 0);
      const places: Place[] = [];
      for (const page of [...(raw.query?.pages ?? [])].sort((a, b) => views(b) - views(a))) {
        if (page.title.toLowerCase() === value.toLowerCase()) continue;
        if (!visitable.test(`${page.title} ${page.description ?? ""}`)) continue;
        const parsed = placeSchema.safeParse({
          name: page.title.slice(0, 120),
          category: page.description?.slice(0, 80) ?? "landmark",
        });
        if (parsed.success) places.push(parsed.data);
        if (places.length === 10) break;
      }
      return places;
    },
  };
}
