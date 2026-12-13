# graph-api

> TypeScript-first GraphQL orchestration with Yoga, typed REST access, streaming, and Cognito.

---

## Table of Contents

- [Overview](#overview)
- [Tech Stack](#tech-stack)
- [Getting Started](#getting-started)
- [Configuration](#configuration)
- [Database](#database)
- [Authentication & Security](#authentication--security)
- [Testing](#testing)
- [CI/CD](#cicd)
- [Observability](#observability)
- [License](#license)

---

## Overview

The GraphQL layer shapes REST data for the UI and runs the trip-planning agent. It uses generated types, request-local batching, validated integrations, and authenticated streaming.

- GraphQL queries/mutations plus generation subscriptions and SSE replay
- A planning agent: the model calls weather, places and events tools, then submits a plan that is validated, repaired once or replaced by the standard plan
- Cognito access-token verification and depth/cost limits

---

## Tech Stack

| Layer              | Technology                                         | Role                                                 |
| ------------------ | -------------------------------------------------- | ---------------------------------------------------- |
| Language / runtime | TypeScript 6.0.3 · Node 24                         | Strict ESM service; Node 24 container baseline       |
| Package management | pnpm 11.29.0                                       | Locked independent install                           |
| API                | GraphQL 17.1.0 · Yoga 6.2.0 / Envelop              | Typed schema, HTTP and subscriptions                 |
| Data access        | DataLoader 2.2.3 · Zod 4.6.7                       | Request-scoped REST batching and response validation |
| Authentication     | Cognito · aws-jwt-verify 5.2.1                     | Verify live access tokens                            |
| Planning agent     | OpenAI 7.72 · Anthropic SDK 1.19 · validated fetch | Mock or vendor model; weather, places, events tools  |
| Testing            | Vitest 5.1.2 · Supertest 7.3                       | Unit and real REST/graph integration                 |
| Deployment         | Docker · CDK · ECS Fargate · ALB                   | Private tasks behind HTTPS routing                   |
| Observability      | OpenTelemetry API 1.10 / SDK 0.302                 | Traces, metrics and correlated logs                  |

---

## Getting Started

Use Node 24 and pnpm 11.29.0. Start the sibling REST service first.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

GraphQL: http://localhost:4000/graphql. Health: `/health`. Private requests use `Authorization: Bearer demo` in default demo mode. GraphiQL/introspection are disabled unless `ALLOW_INTROSPECTION=true`.

---

## Configuration

[.env.example](.env.example) lists runtime settings; [infra/.env.example](infra/.env.example) lists deployment inputs. `REST_URL` defaults to localhost:3000. All `PROVIDER_*` selectors default to mock; only a selected real provider needs its credentials/model. `PROVIDER_STREAM_DEADLINE_MS` bounds a whole planning run. Local bootstrap loads `.env` (`ENV_FILE` names another file; `/dev/null` skips it); deploy apps use explicit environment inputs.

---

## Database

REST owns persistence. GraphQL reaches memory/DynamoDB through its typed REST client and has no database permissions. Generation jobs, replay and caches are process-local: restart interrupts pending work.

---

## Authentication & Security

`APP_MODE=live` requires Cognito pool/client settings shared with REST. Zod validation, depth/cost limits, explicit CORS and safe error mapping protect API boundaries. Public shares expose a read-only projection; live mode never falls back to demo identity.

---

## Testing

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm test:integration
pnpm codegen:check
pnpm build
```

`pnpm test` includes an offline plan eval: ten fixed requests scored by the plan rules through the offline and recorded vendor models. `pnpm eval:live` scores the same requests against the configured vendor model and prints token totals. Integration checks require the sibling REST checkout and Bun. `infra:typecheck`, `infra:test` and `infra:synth` use the shared platform CDK toolchain from the sibling hub checkout, found by its package name or set with `WANDER_HUB`.

---

## CI/CD

Disabled templates live under `.github/workflow-templates/`. `infra/` defines Fargate health checks, scoped roles, selected Secrets Manager injection and a CPU alarm. One graph task uses stop-before-start rollout because streaming state is local. Deployment goes through the platform's dry-run-default orchestration; live AWS operation is not yet verified.

---

## Observability

`TELEMETRY_MODE=off` by default. Opt into OTLP with `OTEL_EXPORTER_OTLP_ENDPOINT`; the platform supplies collector/Jaeger and New Relic profiles. W3C trace context follows graph calls into REST. Planning runs follow the OpenTelemetry GenAI conventions (`invoke_agent`, `chat`, `execute_tool` spans, token and turn metrics) and record no prompt or model text.

---

## License

See [LICENSE](LICENSE).
