import { parseEnv } from "./config/env.js";
import { startTelemetry } from "./otel/init.js";

// A local .env file is optional, and values already in the environment win over it.
// ENV_FILE picks another file; ENV_FILE=/dev/null skips it (checks and tests set that).
try {
  process.loadEnvFile(process.env.ENV_FILE ?? ".env");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
const config = parseEnv(process.env);
const sdk = startTelemetry(config);
const { startServer } = await import("./server.js");
startServer(config);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    if (!sdk) process.exit(0);
    else void sdk.shutdown().finally(() => process.exit(0));
  });
}
