import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
export default defineConfig({
  envDir: false,
  // Vite resolves graphql's development build for app source while Node gives Yoga the standard
  // one: two graphql realms that reject each other's types. Use the file Node resolves for both.
  resolve: {
    alias: [{ find: /^graphql$/, replacement: fileURLToPath(import.meta.resolve("graphql")) }],
  },
  test: { include: ["tests/**/*.test.ts"] },
});
