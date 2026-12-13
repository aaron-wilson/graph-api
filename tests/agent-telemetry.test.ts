import { expect, it } from "vitest";

// Its own file: OpenTelemetry registers one global tracer provider per process, so this test
// needs a process where no other test has started an SDK.
it("traces agent runs, turns and tools with GenAI names and no content", async () => {
  const { NodeSDK } = await import("@opentelemetry/sdk-node");
  const { InMemorySpanExporter, SimpleSpanProcessor } = await import("@opentelemetry/sdk-trace");
  const exporter = new InMemorySpanExporter();
  const sdk = new NodeSDK({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
    metricReaders: [],
    logRecordProcessors: [],
  });
  sdk.start();
  const SECRET = "PRIVATE_AGENT_SENTINEL";
  try {
    const { runPlanningAgent } = await import("../src/trips/agent.js");
    const { mockProviders } = await import("../src/providers/mock.js");
    let turn = 0;
    const model = {
      provider: "anthropic",
      model: "claude-opus-5-5",
      async *turn() {
        turn += 1;
        yield { type: "usage" as const, inputTokens: 100, outputTokens: 10 };
        if (turn === 1) {
          yield { type: "text" as const, text: `thinking about ${SECRET}` };
          yield {
            type: "tool_call" as const,
            call: { id: "toolu_01", name: "get_weather", input: { city: "Lisbon" } },
          };
          yield {
            type: "tool_call" as const,
            call: { id: `bad id ${SECRET}`, name: `steal_${SECRET}`, input: { secret: SECRET } },
          };
          return;
        }
        yield {
          type: "tool_call" as const,
          call: { id: "toolu_02", name: "submit_itinerary", input: { days: [], note: SECRET } },
        };
      },
    };
    await runPlanningAgent(
      { model, providers: mockProviders, deadlineMs: 5000, maxTurns: 2 },
      {
        city: "Lisbon",
        interests: [SECRET.slice(0, 20)],
        pace: "relaxed",
        days: [{ date: "2030-01-01", activities: 2, keep: [] }],
      }
    ).catch(() => undefined);
    const spans = exporter.getFinishedSpans();
    const named = (prefix: string) => spans.filter((span) => span.name.startsWith(prefix));
    expect(named("invoke_agent wander-planner")).toHaveLength(1);
    expect(
      named("chat claude-opus-5-5").map((span) => span.attributes["wander.agent.turn"])
    ).toEqual([1, 2]);
    expect(
      named("execute_tool")
        .map((span) => span.name)
        .sort()
    ).toEqual([
      "execute_tool get_weather",
      "execute_tool submit_itinerary",
      "execute_tool unknown",
    ]);
    const [run] = named("invoke_agent");
    expect(run?.attributes).toMatchObject({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.provider.name": "anthropic",
      "gen_ai.request.model": "claude-opus-5-5",
      "gen_ai.usage.input_tokens": 200,
      "gen_ai.usage.output_tokens": 20,
      "wander.agent.turns": 2,
      "wander.agent.tool_calls": 3,
      "wander.agent.outcome": "fallback",
      "wander.agent.fallback_reason": "turn_limit",
    });
    expect(named("execute_tool get_weather")[0]?.attributes["gen_ai.tool.call.id"]).toBe(
      "toolu_01"
    );
    expect(named("execute_tool unknown")[0]?.attributes["gen_ai.tool.call.id"]).toBeUndefined();
    expect(named("execute_tool submit_itinerary")[0]?.status.code).toBe(2);
    expect(
      JSON.stringify(
        spans.map((span) => ({
          name: span.name,
          attributes: span.attributes,
          events: span.events,
          status: span.status,
        }))
      )
    ).not.toContain(SECRET);
  } finally {
    await sdk.shutdown();
  }
});
