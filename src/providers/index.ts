import type { parseEnv } from "../config/env.js";
import { createAnthropicLlm, createAnthropicPlanner } from "./anthropic.js";
import { createOpenAiLlm, createOpenAiPlanner } from "./openai.js";
import { catalogPlaces } from "./catalog.js";
import { createOverpassPlaces, defaultOverpassUrl } from "./overpass.js";
import { resilientPlaces } from "./places.js";
import {
  createWikipediaGeocoder,
  createWikipediaPlaces,
  defaultWikipediaUrl,
} from "./wikipedia.js";
import { createTicketmasterEvents } from "./ticketmaster.js";
import { createWttrWeather } from "./wttr.js";
import { providerUserAgent, type HttpTransport } from "./http.js";
import { mockProviders } from "./mock.js";
import { mockPlanningModel } from "./mock-agent.js";
import type { PlacesProvider, PlanningProviders, ProviderError } from "./port.js";

export interface ProviderHooks {
  /** A network places source failed and the built-in landmark list answered instead. */
  onFallback?: (error: ProviderError) => void;
}

/** Factory: one adapter per capability, chosen by configuration. */
export function createProviders(
  config: ReturnType<typeof parseEnv>,
  transportFetch: typeof fetch = fetch,
  hooks: ProviderHooks = {}
): PlanningProviders {
  const transport = {
    fetch: transportFetch,
    timeoutMs: config.providerTimeoutMs,
    userAgent: providerUserAgent(config.providerContact),
  };
  return {
    weather:
      config.providerWeather === "wttr"
        ? createWttrWeather(config.wttrUrl, transport)
        : mockProviders.weather,
    places: selectPlaces(config, transport, hooks),
    events:
      config.providerEvents === "ticketmaster"
        ? createTicketmasterEvents(
            config.ticketmasterUrl,
            config.ticketmasterApiKey ?? "",
            transport
          )
        : mockProviders.events,
    llm:
      config.providerLlm === "openai"
        ? createOpenAiLlm({
            apiKey: config.openaiApiKey ?? "",
            model: config.openaiModel ?? "",
            baseURL: config.openaiBaseUrl,
            timeoutMs: config.providerTimeoutMs,
            deadlineMs: config.providerStreamDeadlineMs,
            fetch: transportFetch,
          })
        : config.providerLlm === "anthropic"
          ? createAnthropicLlm({
              apiKey: config.anthropicApiKey ?? "",
              model: config.anthropicModel ?? "",
              baseURL: config.anthropicBaseUrl,
              timeoutMs: config.providerTimeoutMs,
              deadlineMs: config.providerStreamDeadlineMs,
              fetch: transportFetch,
            })
          : mockProviders.llm,
    agent: selectPlanner(config, transportFetch),
  };
}

/** The planning model: the offline script (default) or a vendor model with tools. */
function selectPlanner(config: ReturnType<typeof parseEnv>, transportFetch: typeof fetch) {
  const shared = {
    timeoutMs: config.providerTimeoutMs,
    deadlineMs: config.providerStreamDeadlineMs,
    fetch: transportFetch,
  };
  if (config.providerLlm === "openai")
    return createOpenAiPlanner({
      ...shared,
      apiKey: config.openaiApiKey ?? "",
      model: config.openaiModel ?? "",
      baseURL: config.openaiBaseUrl,
    });
  if (config.providerLlm === "anthropic")
    return createAnthropicPlanner({
      ...shared,
      apiKey: config.anthropicApiKey ?? "",
      model: config.anthropicModel ?? "",
      baseURL: config.anthropicBaseUrl,
    });
  return mockPlanningModel;
}

/**
 * Places: the offline mock (default) or a network source. Network sources geocode through
 * Wikipedia and fall back to the built-in landmark list, never to the mock's placeholder.
 */
function selectPlaces(
  config: ReturnType<typeof parseEnv>,
  transport: HttpTransport,
  hooks: ProviderHooks
): PlacesProvider {
  if (config.providerPlaces === "mock") return mockProviders.places;
  const geocoder = createWikipediaGeocoder(defaultWikipediaUrl, transport);
  const network =
    config.providerPlaces === "wikipedia"
      ? createWikipediaPlaces(config.placesUrl ?? defaultWikipediaUrl, geocoder, transport)
      : createOverpassPlaces(config.placesUrl ?? defaultOverpassUrl, geocoder, transport);
  return resilientPlaces(config.providerPlaces, network, catalogPlaces, hooks.onFallback);
}
