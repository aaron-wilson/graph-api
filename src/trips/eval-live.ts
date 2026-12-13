/**
 * Operator-only: scores the fixed eval requests against the configured vendor model and real
 * sources, then prints the scores and token totals. It calls paid APIs. It prints no model text,
 * prompt or key. Run with `pnpm eval:live` and PROVIDER_LLM set to openai or anthropic.
 */
import { parseEnv } from "../config/env.js";
import { createProviders } from "../providers/index.js";
import { scorePlans } from "./eval.js";

try {
  process.loadEnvFile(process.env.ENV_FILE ?? ".env");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
const config = parseEnv(process.env);
if (config.providerLlm === "mock") {
  console.error(
    "eval:live needs PROVIDER_LLM=openai or anthropic; the offline eval runs in pnpm test."
  );
  process.exit(2);
}
const providers = createProviders(config);
const report = await scorePlans(() => providers.agent, providers, {
  deadlineMs: config.providerStreamDeadlineMs,
});
for (const result of report.results) {
  const detail = result.score === "fallback" ? result.reason : `${result.turns} turns`;
  process.stdout.write(
    `${result.name.padEnd(24)} ${result.score.padEnd(9)} ${detail.padEnd(28)} ${result.tokens} tokens\n`
  );
}
process.stdout.write(
  `${JSON.stringify({
    provider: providers.agent.provider,
    model: providers.agent.model,
    valid: report.valid,
    repaired: report.repaired,
    fallback: report.fallback,
    inputTokens: report.inputTokens,
    outputTokens: report.outputTokens,
  })}\n`
);
