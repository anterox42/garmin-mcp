import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Inlined so the alias below reaches its import of the Workers runtime module.
    server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } },
  },
  resolve: {
    // The OAuth library imports the Workers runtime module. Unit tests run on Node, where a
    // stub is enough; the real thing is exercised by `pnpm e2e` inside workerd.
    alias: { "cloudflare:workers": fileURLToPath(new URL("./test/helpers/cloudflare-workers-stub.ts", import.meta.url)) },
  },
});
