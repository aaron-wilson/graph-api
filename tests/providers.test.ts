import { expect, it, vi } from "vitest";
import { parseEnv } from "../src/config/env.js";
import { createProviders } from "../src/providers/index.js";
import { getJson, boundedStream } from "../src/providers/http.js";
import { mockProviders } from "../src/providers/mock.js";
import { ProviderError } from "../src/providers/port.js";
import { createWttrWeather } from "../src/providers/wttr.js";
import { createOverpassPlaces } from "../src/providers/overpass.js";
import { catalogPlaces } from "../src/providers/catalog.js";
import { cached, guarded, resilientPlaces } from "../src/providers/places.js";
import { createWikipediaGeocoder, createWikipediaPlaces } from "../src/providers/wikipedia.js";
import { createTicketmasterEvents } from "../src/providers/ticketmaster.js";
import { createOpenAiLlm } from "../src/providers/openai.js";
import { createAnthropicLlm } from "../src/providers/anthropic.js";
import { gatherIdeas } from "../src/trips/planner.js";
import { z } from "zod";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const here = { locate: async () => ({ lat: 40.7, lon: -74 }) };
const trip = { start: "2026-10-01", end: "2026-10-03" };
const transport = (fetcher: typeof fetch) => ({ fetch: fetcher, timeoutMs: 100, retryBaseMs: 1 });
const collect = async (stream: AsyncIterable<string>) => {
  let result = "";
  for await (const chunk of stream) result += chunk;
  return result;
};

it("keeps all mock capabilities deterministic and selects mixed adapters", async () => {
  expect(await mockProviders.weather.current("Rome")).toBe(
    await mockProviders.weather.current("Rome")
  );
  expect(await mockProviders.places.find("Rome")).toEqual(await mockProviders.places.find("Rome"));
  expect(await mockProviders.events.find("Rome", trip)).toEqual([
    { name: "Live Music Night", date: trip.end },
  ]);
  expect(await collect(mockProviders.llm.stream("Rome"))).toBe(
    await collect(mockProviders.llm.stream("Rome"))
  );
  const fetcher = vi.fn(async () =>
    json({ current_condition: [{ weatherDesc: [{ value: "Sunny" }] }] })
  ) as typeof fetch;
  const mixed = createProviders(parseEnv({ PROVIDER_WEATHER: "wttr" }), fetcher);
  expect(await mixed.weather.current("Rome")).toBe("Sunny");
  // Places default to the offline mock: listed landmarks, or a placeholder elsewhere.
  expect(await mixed.places.find("Rome")).toEqual(await catalogPlaces.find("Rome"));
  expect(await mixed.places.find("Springfield")).toEqual([
    { name: "Central Springfield Museum", category: "museum" },
  ]);
  expect(() => parseEnv({ PROVIDER_EVENTS: "ticketmaster" })).toThrow("TICKETMASTER_API_KEY");
  expect(() => parseEnv({ PROVIDER_LLM: "openai" })).toThrow("OPENAI_API_KEY");
  expect(() => parseEnv({ PROVIDER_LLM: "anthropic" })).toThrow("ANTHROPIC_API_KEY");
});

it("validates weather, places and events through injected HTTP transports", async () => {
  const wttrFetch = vi.fn(async (url: string) => {
    expect(url).toContain("New%20York");
    return json({ current_condition: [{ weatherDesc: [{ value: "Clear" }] }] });
  }) as typeof fetch;
  expect(
    await createWttrWeather("https://wttr.test", transport(wttrFetch)).current("New York")
  ).toBe("Clear");
  const overpassFetch = vi.fn(async (_url: string, init?: RequestInit) => {
    // Searches around the geocoded center, not by a name that other towns share.
    expect(decodeURIComponent(String(init?.body))).toContain("around:5000,40.7,-74");
    return json({ elements: [{ tags: { name: "City Museum", tourism: "attraction" } }] });
  }) as typeof fetch;
  expect(
    await createOverpassPlaces("https://overpass.test", here, transport(overpassFetch)).find(
      "New York"
    )
  ).toEqual([{ name: "City Museum", category: "attraction" }]);
  const ticketFetch = vi.fn(async (url: string) => {
    expect(url).toContain("apikey=local-key");
    expect(url).toContain("startDateTime=2026-10-01T00%3A00%3A00Z");
    expect(url).toContain("endDateTime=2026-10-03T23%3A59%3A59Z");
    const at = (localDate: string) => ({
      name: `Show ${localDate}`,
      dates: { start: { localDate } },
    });
    // The vendor filters in UTC, so a neighboring local date can slip through; it is dropped.
    return json({
      _embedded: {
        events: [{ ...at("2026-10-02"), name: "Concert" }, at("2026-09-30"), at("2026-10-04")],
      },
    });
  }) as typeof fetch;
  expect(
    await createTicketmasterEvents(
      "https://ticket.test/events",
      "local-key",
      transport(ticketFetch)
    ).find("Rome", trip)
  ).toEqual([{ name: "Concert", date: "2026-10-02" }]);
  const malformed = createTicketmasterEvents(
    "https://ticket.test/events",
    "local-key",
    transport(async () =>
      json({ _embedded: { events: [{ name: "Bad", dates: { start: { localDate: "wrong" } } }] } })
    )
  );
  await expect(malformed.find("Rome", trip)).resolves.toEqual([]);
  await expect(
    createWttrWeather(
      "https://wttr.test",
      transport(async () => json({ bad: true }))
    ).current("Rome")
  ).rejects.toMatchObject({ code: "invalid_response" });
});

it("filters invalid vendor items after validating collection envelopes", async () => {
  const event = (events: unknown) =>
    createTicketmasterEvents(
      "https://ticket.test/events",
      "local-key",
      transport(async () => json({ _embedded: { events } }))
    );
  const place = (elements: unknown) =>
    createOverpassPlaces(
      "https://overpass.test",
      here,
      transport(async () => json({ elements }))
    );
  const validEvent = { name: "E".repeat(121), dates: { start: { localDate: "2026-10-02" } } };
  const invalidEvent = { name: "TBA", dates: { start: { dateTBA: true } } };
  expect(await event([invalidEvent, validEvent]).find("Rome", trip)).toEqual([
    { name: "E".repeat(120), date: "2026-10-02" },
  ]);
  expect(
    await event([...Array(10).fill(invalidEvent), validEvent]).find("Rome", trip)
  ).toHaveLength(1);
  expect(await event([invalidEvent]).find("Rome", trip)).toEqual([]);
  await expect(event({ bad: true }).find("Rome", trip)).rejects.toMatchObject({
    code: "invalid_response",
  });
  const validPlace = { tags: { name: "P".repeat(121), tourism: "attraction" } };
  expect(await place([{ tags: { name: "  ", tourism: "bad" } }, validPlace]).find("Rome")).toEqual([
    { name: "P".repeat(120), category: "attraction" },
  ]);
  expect(await place([...Array(10).fill({}), validPlace]).find("Rome")).toHaveLength(1);
  expect(await place([{ tags: { name: "  " } }]).find("Rome")).toEqual([]);
  await expect(place({ bad: true }).find("Rome")).rejects.toMatchObject({
    code: "invalid_response",
  });
});

it("retries body-read timeouts and preserves caller cancellation", async () => {
  const responses: Response[] = [];
  const stalled = (_url: string, init?: RequestInit) => {
    const response = new Response(
      new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
        },
      })
    );
    responses.push(response);
    return response;
  };
  const fetcher = vi.fn(async (url: string, init?: RequestInit) =>
    fetcher.mock.calls.length === 1 ? stalled(url, init) : json({ ok: true })
  ) as typeof fetch;
  await expect(
    getJson({ fetch: fetcher, timeoutMs: 20 }, "https://test", z.object({ ok: z.boolean() }))
  ).resolves.toEqual({ ok: true });
  expect(fetcher).toHaveBeenCalledTimes(2);
  const exhausted = vi.fn(stalled) as typeof fetch;
  await expect(
    getJson({ fetch: exhausted, timeoutMs: 20 }, "https://test", z.object({}))
  ).rejects.toMatchObject({ code: "timeout" });
  expect(exhausted).toHaveBeenCalledTimes(3);
  const controller = new AbortController();
  const pending = getJson(
    { fetch: stalled as typeof fetch, timeoutMs: 1000 },
    "https://test",
    z.object({}),
    {},
    controller.signal
  );
  setTimeout(() => controller.abort(), 5);
  await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  expect(responses.every((response) => response.body?.locked === false)).toBe(true);
});

it("bounds retries, timeouts, cancellation and response size", async () => {
  const rateFetch = vi.fn(async () => json({}, 429)) as typeof fetch;
  await expect(getJson(transport(rateFetch), "https://test", z.object({}))).rejects.toMatchObject({
    code: "rate_limit",
  });
  expect(rateFetch).toHaveBeenCalledTimes(3);
  const refusedFetch = vi.fn(async () => new Response("<html>no</html>", { status: 406 }));
  await expect(
    getJson(transport(refusedFetch as typeof fetch), "https://test", z.object({}))
  ).rejects.toMatchObject({ code: "unavailable", status: 406, attempts: 1 });
  expect(refusedFetch).toHaveBeenCalledTimes(1);
  const busyFetch = vi.fn(async () => new Response("busy", { status: 502 }));
  await expect(
    getJson(transport(busyFetch as typeof fetch), "https://test", z.object({}))
  ).rejects.toMatchObject({ code: "unavailable", status: 502, attempts: 3 });
  const offline = vi.fn(async () => {
    throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
  });
  await expect(
    getJson(transport(offline as typeof fetch), "https://test", z.object({}))
  ).rejects.toMatchObject({ code: "unavailable", network: "ENOTFOUND", attempts: 1 });
  const html = vi.fn(async () => new Response("<html>OSM3S Response</html>", { status: 200 }));
  await expect(
    getJson(transport(html as typeof fetch), "https://test", z.object({}))
  ).rejects.toMatchObject({ code: "invalid_response", reason: "not_json" });
  await expect(
    getJson(
      transport(vi.fn(async () => json({ other: 1 })) as typeof fetch),
      "https://test",
      z.object({ a: z.number() })
    )
  ).rejects.toMatchObject({ code: "invalid_response", reason: "wrong_shape" });
  const timeoutFetch = vi.fn(
    async (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
      )
  ) as typeof fetch;
  await expect(
    getJson(transport(timeoutFetch), "https://test", z.object({}))
  ).rejects.toMatchObject({ code: "timeout" });
  const controller = new AbortController();
  controller.abort();
  await expect(
    getJson(transport(timeoutFetch), "https://test", z.object({}), {}, controller.signal)
  ).rejects.toMatchObject({ code: "cancelled" });
  const large = async function* () {
    yield "x".repeat(4001);
  };
  await expect(collect(boundedStream(large()))).rejects.toMatchObject({ code: "output_limit" });
  await expect(collect(mockProviders.llm.stream("Rome", controller.signal))).rejects.toBeInstanceOf(
    ProviderError
  );
});

it("streams OpenAI and Anthropic SDK events through injected fetch", async () => {
  const openaiFetch = vi.fn(
    async () =>
      new Response(
        'data: {"type":"response.output_text.delta","delta":"Hello"}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } }
      )
  ) as typeof fetch;
  const openai = createOpenAiLlm({
    apiKey: "local",
    model: "test",
    baseURL: "https://openai.test/v1",
    timeoutMs: 1000,
    deadlineMs: 5000,
    fetch: openaiFetch,
  });
  expect(await collect(openai.stream("Rome"))).toBe("Hello");
  const anthropicFetch = vi.fn(
    async () =>
      new Response(
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        { headers: { "content-type": "text/event-stream" } }
      )
  ) as typeof fetch;
  const anthropic = createAnthropicLlm({
    apiKey: "local",
    model: "test",
    baseURL: "https://anthropic.test",
    timeoutMs: 1000,
    deadlineMs: 5000,
    fetch: anthropicFetch,
  });
  expect(await collect(anthropic.stream("Rome"))).toBe("Hello");
  const controller = new AbortController();
  const iterator = openai.stream("Rome", controller.signal)[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toBe("Hello");
  controller.abort();
  await expect(iterator.next()).rejects.toMatchObject({ code: "cancelled" });
  const rateFetch = vi.fn(async () => new Response("busy", { status: 429 })) as typeof fetch;
  const limited = createOpenAiLlm({
    apiKey: "local",
    model: "test",
    baseURL: "https://openai.test/v1",
    timeoutMs: 1000,
    deadlineMs: 5000,
    fetch: rateFetch,
  });
  await expect(collect(limited.stream("Rome"))).rejects.toMatchObject({ code: "rate_limit" });
  const emptyFetch = vi.fn(
    async () =>
      new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
  ) as typeof fetch;
  const empty = createAnthropicLlm({
    apiKey: "local",
    model: "test",
    baseURL: "https://anthropic.test",
    timeoutMs: 1000,
    deadlineMs: 5000,
    fetch: emptyFetch,
  });
  await expect(collect(empty.stream("Rome"))).rejects.toMatchObject({ code: "invalid_response" });
});

it("bounds LLM streams by first-token, idle and total deadlines", async () => {
  // Emits `count` frames every `everyMs`, then `end`; a negative count never ends.
  const paced =
    (frame: (index: number) => string, end: string, count: number, everyMs: number): typeof fetch =>
    async (_input, init) => {
      const encoder = new TextEncoder();
      let sent = 0;
      let timer: ReturnType<typeof setInterval> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          timer = setInterval(() => {
            if (count < 0 || sent < count) controller.enqueue(encoder.encode(frame((sent += 1))));
            else {
              clearInterval(timer);
              controller.enqueue(encoder.encode(end));
              controller.close();
            }
          }, everyMs);
          init?.signal?.addEventListener("abort", () => {
            clearInterval(timer);
            controller.error(init.signal?.reason);
          });
        },
        cancel: () => clearInterval(timer),
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
  const vendors = [
    (fetcher: typeof fetch, deadlineMs = 2000) =>
      createOpenAiLlm({
        apiKey: "local",
        model: "test",
        baseURL: "https://openai.test/v1",
        timeoutMs: 150,
        deadlineMs,
        fetch: fetcher,
      }),
    (fetcher: typeof fetch, deadlineMs = 2000) =>
      createAnthropicLlm({
        apiKey: "local",
        model: "test",
        baseURL: "https://anthropic.test",
        timeoutMs: 150,
        deadlineMs,
        fetch: fetcher,
      }),
  ];
  const frames = [
    [
      (index: number) => `data: {"type":"response.output_text.delta","delta":"w${index} "}\n\n`,
      "data: [DONE]\n\n",
    ],
    [
      (index: number) =>
        `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"w${index} "}}\n\n`,
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ],
  ] as const;
  for (const [index, create] of vendors.entries()) {
    const [frame, end] = frames[index] ?? frames[0];
    // Twelve chunks 40 ms apart outlast the 150 ms step timeout but never stall.
    const steady = await collect(create(paced(frame, end, 12, 40)).stream("Rome"));
    expect(steady.trim().split(" ")).toHaveLength(12);
    await expect(collect(create(paced(frame, end, 1, 400)).stream("Rome"))).rejects.toMatchObject({
      code: "timeout",
    });
    await expect(
      collect(create(paced(frame, end, -1, 40), 400).stream("Rome"))
    ).rejects.toMatchObject({ code: "timeout" });
    const controller = new AbortController();
    const iterator = create(paced(frame, end, -1, 40))
      .stream("Rome", controller.signal)
      [Symbol.asyncIterator]();
    expect((await iterator.next()).value).toBe("w1 ");
    controller.abort();
    await expect(iterator.next()).rejects.toMatchObject({ code: "cancelled" });
  }
});

it("fails a selected provider clearly instead of answering from a mock", async () => {
  const key = "PRIVATE_VENDOR_KEY";
  const selected = (fetcher: typeof fetch) =>
    createProviders(
      parseEnv({
        PROVIDER_WEATHER: "wttr",
        PROVIDER_PLACES: "overpass",
        PROVIDER_EVENTS: "ticketmaster",
        TICKETMASTER_API_KEY: key,
        PROVIDER_TIMEOUT_MS: "100",
      }),
      fetcher
    );
  const outcome = async (work: Promise<unknown>) => {
    try {
      await work;
      return { code: "resolved", text: "" };
    } catch (error) {
      return {
        code: error instanceof ProviderError ? error.code : "other",
        text: `${String(error)} ${JSON.stringify(error)}`,
      };
    }
  };
  const failures: [string, typeof fetch, string][] = [
    ["authentication", vi.fn(async () => json({ fault: key }, 401)) as typeof fetch, "unavailable"],
    ["forbidden", vi.fn(async () => json({ fault: key }, 403)) as typeof fetch, "unavailable"],
    [
      "invalid payload",
      vi.fn(async () => json({ unexpected: key })) as typeof fetch,
      "invalid_response",
    ],
    [
      "not json",
      vi.fn(async () => new Response(`<html>${key}</html>`, { status: 200 })) as typeof fetch,
      "invalid_response",
    ],
    [
      "timeout",
      vi.fn(
        async (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
          )
      ) as typeof fetch,
      "timeout",
    ],
  ];
  for (const [name, fetcher, code] of failures) {
    const providers = selected(fetcher);
    for (const [capability, work] of [
      ["weather", providers.weather.current("Rome")],
      ["events", providers.events.find("Rome", trip)],
    ] as const) {
      const result = await outcome(work);
      // An events envelope with no events is valid, so a stray payload yields an empty list.
      if (name === "invalid payload" && capability === "events") {
        expect(result.code, `${name} ${capability}`).toBe("resolved");
        continue;
      }
      expect(result.code, `${name} ${capability}`).toBe(code);
      expect(result.text, `${name} ${capability}`).not.toContain(key);
    }
    expect(fetcher).toHaveBeenCalled();
    // The planner leaves the failed sources out and reports them; no mock idea is substituted.
    const degraded: ProviderError[] = [];
    const ideas = await gatherIdeas(selected(fetcher), "Rome", ["food"], trip, undefined, (error) =>
      degraded.push(error)
    );
    // Places fall back to the built-in catalog; the other failed sources are left out.
    const visits = (await catalogPlaces.find("Rome")).map((place) => `Visit ${place.name}`);
    expect(ideas, name).toEqual({
      open: ["Explore food in Rome", ...visits, "Walk around Rome"],
      dated: [],
    });
    expect(degraded.map((error) => error.provider)).toContain("weather");
    expect(degraded.map((error) => error.provider)).not.toContain("places");
    if (name !== "invalid payload")
      expect(
        degraded.every((error) => error.code === code),
        name
      ).toBe(true);
    expect(JSON.stringify(degraded)).not.toContain(key);
  }
});

it("names the application to every vendor and adds an optional contact", async () => {
  const agents: (string | null)[] = [];
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    agents.push(new Headers(init?.headers).get("user-agent"));
    expect(new Headers(init?.headers).get("content-type")).toMatch(/^application\/x-www-form/);
    return json({ elements: [] });
  }) as typeof fetch;
  await createProviders(parseEnv({ PROVIDER_PLACES: "overpass" }), fetcher).places.find("Lisbon");
  await createProviders(
    parseEnv({ PROVIDER_PLACES: "overpass", PROVIDER_CONTACT: "https://example.org/wander" }),
    fetcher
  ).places.find("Lisbon");
  expect(agents).toEqual(["wander/1.0", "wander/1.0 (+https://example.org/wander)"]);
  for (const contact of ["ops@example.org", "https://example.org"])
    expect(parseEnv({ PROVIDER_CONTACT: contact }).providerContact).toBe(contact);
  for (const contact of [
    "http://example.org",
    "https://user:pw@example.org",
    "a b@c.d",
    "x(y)@z.io",
  ])
    expect(() => parseEnv({ PROVIDER_CONTACT: contact })).toThrow("PROVIDER_CONTACT");
});

it("plans without failed enrichments and stops only on cancellation", async () => {
  const fail = (code: "timeout" | "unavailable" | "cancelled") => async () => {
    throw new ProviderError(code);
  };
  const degraded: string[] = [];
  const ideas = await gatherIdeas(
    {
      ...mockProviders,
      weather: { current: fail("timeout") },
      places: { find: fail("unavailable") },
    },
    "Lisbon",
    ["food"],
    trip,
    undefined,
    (error) => degraded.push(`${error.provider}:${error.code}`)
  );
  expect(degraded.sort()).toEqual(["places:unavailable", "weather:timeout"]);
  expect(ideas.open).toContain("Explore food in Lisbon");
  expect(ideas.open).toContain("Walk around Lisbon");
  await expect(
    gatherIdeas({ ...mockProviders, places: { find: fail("cancelled") } }, "Lisbon", [], trip)
  ).rejects.toMatchObject({ code: "cancelled" });
  const bug = new TypeError("adapter bug");
  await expect(
    gatherIdeas(
      { ...mockProviders, places: { find: async () => Promise.reject(bug) } },
      "L",
      [],
      trip
    )
  ).rejects.toBe(bug);
});

it("streams a degraded note and still saves the trip when the LLM fails", async () => {
  const { createTripService } = await import("../src/trips/service.js");
  type Rest = Parameters<typeof createTripService>[0]["rest"];
  const saved: unknown[] = [];
  const rest = {
    create: async (body: { days: unknown[] }) => {
      saved.push(body);
      return { id: "00000000-0000-4000-8000-000000000009", ...body };
    },
  } as unknown as Rest;
  const degraded: string[] = [];
  const service = createTripService({
    rest,
    principal: { id: "owner" },
    providers: {
      ...mockProviders,
      places: {
        find: async () => {
          throw new ProviderError("unavailable");
        },
      },
      llm: {
        stream: async function* () {
          yield "half a note";
          throw new ProviderError("timeout");
        },
      },
    },
    onDegraded: (error) => degraded.push(`${error.provider}:${error.code}`),
  });
  const notes: string[] = [];
  await service.generateCreate(
    {
      city: "Lisbon",
      startDate: "2030-01-01",
      dayCount: 1,
      preferences: { interests: ["food"], pace: "balanced" },
    },
    (chunk) => notes.push(chunk),
    new AbortController().signal,
    () => undefined
  );
  expect(degraded).toEqual(["places:unavailable", "llm:timeout"]);
  expect(notes.join("")).toContain("Places unavailable; planning without it.");
  expect(notes.join("")).toContain("Planning notes unavailable; planning without it.");
  expect(saved).toHaveLength(1);
  expect(JSON.stringify(saved)).not.toContain("half a note");
});

it("geocodes through Wikipedia and ranks nearby articles by readership", async () => {
  const urls: URL[] = [];
  const fetcher = vi.fn(async (url: string) => {
    const parsed = new URL(url);
    urls.push(parsed);
    if (parsed.searchParams.get("prop") === "coordinates")
      return json({
        query: { pages: [{ title: "Lisbon", coordinates: [{ lat: 38.72, lon: -9.14 }] }] },
      });
    return json({
      query: {
        pages: [
          {
            title: "Rua Augusta Arch",
            description: "Triumphal arch and landmark",
            pageviews: { a: 10, b: null },
          },
          {
            title: "Avenida Station",
            description: "Metro station in Lisbon",
            pageviews: { a: 9999 },
          },
          { title: "Lisbon", pageviews: { a: 9000 } },
          { title: "Belém Tower", description: "Fortified tower in Lisbon", pageviews: { a: 500 } },
        ],
      },
    });
  }) as typeof fetch;
  const geocoder = createWikipediaGeocoder("https://wiki.test/api.php", transport(fetcher));
  const places = createWikipediaPlaces("https://wiki.test/api.php", geocoder, transport(fetcher));
  expect(await places.find("Lisbon")).toEqual([
    { name: "Belém Tower", category: "Fortified tower in Lisbon" },
    { name: "Rua Augusta Arch", category: "Triumphal arch and landmark" },
  ]);
  expect(urls[1]?.searchParams.get("ggscoord")).toBe("38.72|-9.14");
  const nowhere = createWikipediaGeocoder(
    "https://wiki.test/api.php",
    transport(async () => json({ query: { pages: [{ title: "Springfield" }] } }))
  );
  expect(await nowhere.locate("Springfield")).toBeNull();
  expect(
    await createWikipediaPlaces("https://wiki.test/api.php", nowhere, transport(fetcher)).find(
      "Springfield"
    )
  ).toEqual([]);
});

it("finds catalog places by alias, accents and case", async () => {
  expect(await catalogPlaces.find(" lisboa ")).toEqual(await catalogPlaces.find("Lisbon"));
  expect((await catalogPlaces.find("Lisbon"))[0]).toEqual({
    name: "Belém Tower",
    category: "monument",
  });
  expect(await catalogPlaces.find("Praha")).toEqual(await catalogPlaces.find("prague"));
  expect(await catalogPlaces.find("Springfield")).toEqual([]);
});

it("caches, opens the circuit after a failure, and falls back to the catalog", async () => {
  let calls = 0;
  const flaky = {
    async find() {
      calls++;
      throw new ProviderError("unavailable");
    },
  };
  const breaker = guarded(flaky, 60_000);
  await expect(breaker.find("Rome")).rejects.toMatchObject({ code: "unavailable" });
  await expect(breaker.find("Rome")).rejects.toMatchObject({ reason: "circuit_open" });
  expect(calls).toBe(1);
  let hits = 0;
  const counted = cached({ find: async () => (hits++, [{ name: "A", category: "b" }]) });
  await counted.find("Rome");
  await counted.find(" rome ");
  expect(hits).toBe(1);
  const fallbacks: ProviderError[] = [];
  const places = resilientPlaces("wikipedia", flaky, catalogPlaces, (error) =>
    fallbacks.push(error)
  );
  expect(await places.find("Rome")).toEqual(await catalogPlaces.find("Rome"));
  expect(fallbacks[0]).toMatchObject({ code: "unavailable", source: "wikipedia" });
  const cancelled = resilientPlaces(
    "wikipedia",
    { find: async () => Promise.reject(new ProviderError("cancelled")) },
    catalogPlaces
  );
  await expect(cancelled.find("Rome")).rejects.toMatchObject({ code: "cancelled" });
});

it("uses the catalog when a network source finds nothing", async () => {
  const fallbacks: ProviderError[] = [];
  const empty = resilientPlaces("wikipedia", { find: async () => [] }, catalogPlaces, (error) =>
    fallbacks.push(error)
  );
  expect(await empty.find("Rome")).toEqual(await catalogPlaces.find("Rome"));
  expect(fallbacks).toEqual([]);
});
