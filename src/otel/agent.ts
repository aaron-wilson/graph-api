import { metrics, trace, SpanKind, SpanStatusCode, type Span } from "@opentelemetry/api";
import { ProviderError } from "../providers/port.js";

/**
 * Planning-agent telemetry using the OpenTelemetry GenAI semantic conventions (Development
 * status, checked 2026-12-13). Only names, counts, token usage and outcomes are recorded:
 * never a prompt, tool input, tool result or model text.
 */
const tracer = trace.getTracer("wander-graph");
const meter = metrics.getMeter("wander-graph");
export const AGENT_NAME = "wander-planner";
const runDuration = meter.createHistogram("gen_ai.invoke_agent.duration", { unit: "s" });
const inferenceCalls = meter.createHistogram("gen_ai.invoke_agent.inference_calls", {
  unit: "{inference_call}",
});
const toolCalls = meter.createHistogram("gen_ai.invoke_agent.tool_calls", { unit: "{tool_call}" });
const inputTokens = meter.createCounter("gen_ai.client.inference.usage.input_tokens", {
  unit: "{token}",
});
const outputTokens = meter.createCounter("gen_ai.client.inference.usage.output_tokens", {
  unit: "{token}",
});
const runs = meter.createCounter("wander.agent.runs", { unit: "{run}" });

export interface ModelIdentity {
  provider: string;
  model: string;
}
export type RunOutcome = "valid" | "repaired" | "fallback" | "cancelled" | "error";

const errorType = (error: unknown) =>
  error instanceof ProviderError ? error.code : error instanceof Error ? error.name : "unknown";
function fail(span: Span, error: unknown) {
  span.setStatus({ code: SpanStatusCode.ERROR });
  span.setAttribute("error.type", errorType(error));
}

/** Facts a finished run reports; set by the loop before it returns or throws. */
export interface RunReport {
  outcome: RunOutcome;
  fallbackReason?: string;
  turns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
}

/** One agent run: an `invoke_agent` span (INTERNAL, the agent runs in this process) and its metrics. */
export async function tracedRun<T>(
  identity: ModelIdentity,
  work: (report: RunReport) => Promise<T>
): Promise<T> {
  const report: RunReport = {
    outcome: "error",
    turns: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  const common = {
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.name": AGENT_NAME,
    "gen_ai.provider.name": identity.provider,
    "gen_ai.request.model": identity.model,
  };
  return tracer.startActiveSpan(
    `invoke_agent ${AGENT_NAME}`,
    { kind: SpanKind.INTERNAL, attributes: common },
    async (span) => {
      const start = performance.now();
      try {
        return await work(report);
      } catch (error) {
        if (report.outcome === "error") fail(span, error);
        throw error;
      } finally {
        span.setAttributes({
          "gen_ai.usage.input_tokens": report.inputTokens,
          "gen_ai.usage.output_tokens": report.outputTokens,
          "wander.agent.turns": report.turns,
          "wander.agent.tool_calls": report.toolCalls,
          "wander.agent.outcome": report.outcome,
          ...(report.fallbackReason
            ? { "wander.agent.fallback_reason": report.fallbackReason }
            : {}),
        });
        const labels = { ...common, "wander.agent.outcome": report.outcome };
        runDuration.record((performance.now() - start) / 1000, labels);
        inferenceCalls.record(report.turns, labels);
        toolCalls.record(report.toolCalls, labels);
        runs.add(1, {
          ...labels,
          ...(report.fallbackReason
            ? { "wander.agent.fallback_reason": report.fallbackReason }
            : {}),
        });
        span.end();
      }
    }
  );
}

/** One model turn: a `chat {model}` CLIENT span with its token usage. */
export async function tracedTurn<T>(
  identity: ModelIdentity,
  turn: number,
  maxTokens: number,
  work: (usage: { inputTokens: number; outputTokens: number }) => Promise<T>
): Promise<T> {
  const common = {
    "gen_ai.operation.name": "chat",
    "gen_ai.provider.name": identity.provider,
    "gen_ai.request.model": identity.model,
  };
  return tracer.startActiveSpan(
    `chat ${identity.model}`,
    {
      kind: SpanKind.CLIENT,
      attributes: { ...common, "gen_ai.request.max_tokens": maxTokens, "wander.agent.turn": turn },
    },
    async (span) => {
      const usage = { inputTokens: 0, outputTokens: 0 };
      try {
        return await work(usage);
      } catch (error) {
        fail(span, error);
        throw error;
      } finally {
        span.setAttributes({
          "gen_ai.usage.input_tokens": usage.inputTokens,
          "gen_ai.usage.output_tokens": usage.outputTokens,
        });
        inputTokens.add(usage.inputTokens, common);
        outputTokens.add(usage.outputTokens, common);
        span.end();
      }
    }
  );
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/**
 * One tool call: an `execute_tool {name}` INTERNAL span. `name` must be a known tool name, so
 * an invented name from the model never reaches telemetry; the call id is kept only when it has
 * the shape of a vendor identifier.
 */
export async function tracedTool<T>(
  name: string,
  callId: string,
  work: (span: Span) => Promise<T>
): Promise<T> {
  return tracer.startActiveSpan(
    `execute_tool ${name}`,
    {
      kind: SpanKind.INTERNAL,
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.agent.name": AGENT_NAME,
        "gen_ai.tool.name": name,
        "gen_ai.tool.type": "function",
        ...(SAFE_ID.test(callId) ? { "gen_ai.tool.call.id": callId } : {}),
      },
    },
    async (span) => {
      try {
        return await work(span);
      } catch (error) {
        fail(span, error);
        throw error;
      } finally {
        span.end();
      }
    }
  );
}

/** Marks a tool span whose result went back to the model as an error result. */
export function toolFailed(span: Span, type: string) {
  span.setStatus({ code: SpanStatusCode.ERROR });
  span.setAttribute("error.type", type);
}
