import { ProviderError, type Place, type PlacesProvider } from "./port.js";

/** Remembers each city's places for a while, so repeat plans skip the network. */
export function cached(inner: PlacesProvider, ttlMs = 3_600_000, maxEntries = 200): PlacesProvider {
  const entries = new Map<string, { at: number; places: Place[] }>();
  return {
    async find(city, signal) {
      const key = city.trim().toLowerCase();
      const hit = entries.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return hit.places;
      const places = await inner.find(city, signal);
      entries.delete(key);
      entries.set(key, { at: Date.now(), places });
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value as string);
      return places;
    },
  };
}

/**
 * Circuit breaker: after a vendor failure, fail fast for `cooldownMs` instead of calling it
 * again. Public map services block clients that keep retrying, so this protects access too.
 */
export function guarded(inner: PlacesProvider, cooldownMs = 60_000): PlacesProvider {
  let openUntil = 0;
  return {
    async find(city, signal) {
      if (Date.now() < openUntil) {
        const open = new ProviderError("unavailable");
        open.reason = "circuit_open";
        throw open;
      }
      try {
        return await inner.find(city, signal);
      } catch (error) {
        if (error instanceof ProviderError && error.code !== "cancelled")
          openUntil = Date.now() + cooldownMs;
        throw error;
      }
    },
  };
}

/**
 * Answers from `fallback` when `primary` fails or finds nothing; cancellation still propagates.
 * Only failures are reported: an empty answer is a normal result.
 */
export function withFallback(
  primary: PlacesProvider,
  fallback: PlacesProvider,
  onFallback: (error: ProviderError) => void
): PlacesProvider {
  return {
    async find(city, signal) {
      try {
        const places = await primary.find(city, signal);
        return places.length > 0 ? places : await fallback.find(city, signal);
      } catch (error) {
        if (!(error instanceof ProviderError) || error.code === "cancelled" || signal?.aborted)
          throw error;
        onFallback(error);
        return fallback.find(city, signal);
      }
    },
  };
}

/** Labels an adapter's failures with its name, so logs tell sources apart. */
export function named(source: string, inner: PlacesProvider): PlacesProvider {
  return {
    async find(city, signal) {
      try {
        return await inner.find(city, signal);
      } catch (error) {
        if (error instanceof ProviderError) error.source ??= source;
        throw error;
      }
    },
  };
}

/**
 * A network places adapter as the planner sees it: named, guarded, cached, and backed by the
 * built-in landmark list. A vendor outage means fewer or no places, never a failed plan or fake data.
 */
export function resilientPlaces(
  source: string,
  network: PlacesProvider,
  fallback: PlacesProvider,
  onFallback: (error: ProviderError) => void = () => undefined
): PlacesProvider {
  return withFallback(cached(guarded(named(source, network))), fallback, onFallback);
}
