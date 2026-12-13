import { createServer } from "node:http";
import { createYoga, Logger } from "graphql-yoga";
import type { parseEnv } from "./config/env.js";
import { demoAuth } from "./auth/demo.js";
import type { AuthPort } from "./auth/port.js";
import { selectAuth } from "./auth/select.js";
import { createContextFactory } from "./graphql/context.js";
import { createErrorMask } from "./graphql/errors.js";
import { queryLimits } from "./graphql/limits.js";
import { tripSchema } from "./graphql/schema.js";
import { createProviders } from "./providers/index.js";
import { ProviderError, type PlanningProviders } from "./providers/port.js";
import { createLogger } from "./lib/utils.js";
import { createGenerationManager, type GenerationManager } from "./trips/generations.js";
import { context, trace, SpanStatusCode } from "@opentelemetry/api";
import { incomingContext, recordFailure } from "./otel/operations.js";

export interface AppDeps {
  providers: PlanningProviders;
  auth: AuthPort;
  restFetch: typeof fetch;
  generations: GenerationManager;
}

/** What a provider failure logs: class, provider and transport facts, never vendor content. */
function failureFields(error: ProviderError) {
  return {
    classification: error.code,
    provider: error.provider ?? "unknown",
    ...(error.source === undefined ? {} : { source: error.source }),
    ...(error.status === undefined ? {} : { status: error.status }),
    ...(error.attempts === undefined ? {} : { attempts: error.attempts }),
    ...(error.network === undefined ? {} : { network: error.network }),
    ...(error.reason === undefined ? {} : { reason: error.reason }),
  };
}

export function createApp(config: ReturnType<typeof parseEnv>, deps: Partial<AppDeps> = {}) {
  const auth = deps.auth ?? selectAuth(config);
  if (config.appMode === "live" && auth === demoAuth)
    throw new Error("Demo auth is unavailable in live mode");
  const log = createLogger(config.logLevel);
  const generations =
    deps.generations ??
    createGenerationManager((error) =>
      log(
        "warn",
        "generation_failed",
        error instanceof ProviderError ? failureFields(error) : { classification: "internal" }
      )
    );
  const yoga = createYoga({
    schema: tripSchema,
    context: createContextFactory({
      auth,
      providers:
        deps.providers ??
        createProviders(config, fetch, {
          // The built-in landmark list answered instead; fewer places, not a failure.
          onFallback: (error) =>
            log("warn", "provider_fallback", { ...failureFields(error), provider: "places" }),
        }),
      restUrl: config.restUrl,
      restTimeoutMs: config.restTimeoutMs,
      restFetch: deps.restFetch ?? fetch,
      onDegraded: (error) => log("warn", "provider_degraded", failureFields(error)),
      // The agent gave way to the standard plan; the trip is still saved.
      onFallback: (reason) => log("warn", "planner_fallback", { classification: reason }),
      agentDeadlineMs: config.providerStreamDeadlineMs,
      generations,
    }),
    plugins: [
      queryLimits({
        maxDepth: config.maxQueryDepth,
        maxCost: config.maxQueryComplexity,
        allowIntrospection: config.allowIntrospection,
      }),
    ],
    graphiql: config.allowIntrospection,
    cors: { origin: config.corsOrigin },
    maskedErrors: {
      isDev: false,
      maskError: createErrorMask(() => {
        trace.getActiveSpan()?.setStatus({ code: SpanStatusCode.ERROR });
        recordFailure("graphql");
        log("error", "graphql_error", { classification: "internal" });
      }),
    },
    // Yoga's own messages and attributes can carry request content, so only the level is kept.
    // Internal failures are reported by the error mask above, not here.
    logging: new Logger({
      level: config.logLevel,
      writers: [
        {
          write(level) {
            if (level === "debug") log("debug", "graphql_debug");
            else if (level === "info") log("info", "graphql_info");
            else if (level === "warn") log("warn", "graphql_warning");
          },
        },
      ],
    }),
  });
  return createServer((request, response) => {
    const spanContext = incomingContext(
      typeof request.headers.traceparent === "string" ? request.headers.traceparent : undefined
    );
    return context.with(spanContext, () =>
      trace.getTracer("wander-graph").startActiveSpan("http.graph", (span) => {
        const end = () => {
          response.removeListener("finish", end);
          response.removeListener("close", end);
          span.end();
        };
        response.once("finish", end);
        response.once("close", end);
        if (request.url === "/health") {
          // The UI footer probes this cross-origin; without the header the browser hides the 200.
          response.writeHead(200, {
            "content-type": "application/json",
            "access-control-allow-origin": config.corsOrigin,
          });
          response.end(JSON.stringify({ status: "healthy" }));
          return;
        }
        const url = new URL(request.url ?? "/", "http://localhost");
        if (url.pathname.startsWith("/generations/") && url.pathname.endsWith("/events")) {
          response.setHeader("Access-Control-Allow-Origin", config.corsOrigin);
          response.setHeader(
            "Access-Control-Allow-Headers",
            "Authorization, Last-Event-ID, traceparent"
          );
          response.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
          if (request.method === "OPTIONS") {
            response.writeHead(204);
            response.end();
            return;
          }
          if (request.method !== "GET") {
            response.writeHead(405);
            response.end();
            return;
          }
          let id: string;
          try {
            id = decodeURIComponent(url.pathname.slice("/generations/".length, -"/events".length));
          } catch {
            response.writeHead(400);
            response.end();
            return;
          }
          const header = request.headers.authorization ?? null;
          void auth
            .authenticate(header)
            .then((principal) => {
              if (!principal) {
                response.writeHead(401);
                response.end();
                return;
              }
              if (!generations.owns(id, principal.id)) {
                response.writeHead(404);
                response.end();
                return;
              }
              const from = Number(
                request.headers["last-event-id"] ?? url.searchParams.get("after") ?? 0
              );
              response.writeHead(200, {
                "content-type": "text/event-stream; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
                connection: "keep-alive",
              });
              let stop: () => void = () => undefined;
              const heartbeat = setInterval(() => response.write(": keepalive\n\n"), 15000);
              heartbeat.unref();
              response.on("close", () => {
                clearInterval(heartbeat);
                stop();
              });
              const result = generations.subscribe(
                id,
                principal.id,
                Number.isSafeInteger(from) && from >= 0 ? from : 0,
                (event) => {
                  response.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
                  if (event.status !== "running") response.end();
                }
              );
              if (!result) {
                clearInterval(heartbeat);
                response.end();
                return;
              }
              stop = result;
            })
            .catch(() => {
              if (!response.headersSent) response.writeHead(401);
              response.end();
            });
          return;
        }
        Promise.resolve(yoga(request, response)).catch((error: unknown) => {
          span.setStatus({ code: SpanStatusCode.ERROR });
          recordFailure("http.graph");
          log("error", "request_error", { name: error instanceof Error ? error.name : "Unknown" });
          if (!response.headersSent)
            response.writeHead(500, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "Internal server error" }));
        });
      })
    );
  });
}
