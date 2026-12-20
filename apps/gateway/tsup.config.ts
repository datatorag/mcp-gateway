import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";
import { latestMigrationIn } from "./src/gateway/migration-guard";

// The newest migration in the journal this image is built from, embedded for
// the startup migration guard (server.ts). The image ships no migrations
// folder, so the expectation travels in the bundle.
const latestMigration = latestMigrationIn(
  fileURLToPath(new URL("../../packages/db/drizzle", import.meta.url))
);

export default defineConfig({
  // tokens: the provider-token commands (SCRUM-442), run in the container as
  // `node dist/tokens.js <command>`; the image ships dist/ and no tsx.
  // access-zero-diff: the read-only comparison of today's access decisions
  // with the rules before the access view, `node dist/access-zero-diff.js`.
  entry: {
    server: "server.ts",
    tokens: "src/gateway/token-crypto-cli.ts",
    "access-zero-diff": "src/gateway/access/zero-diff-cli.ts",
  },
  format: ["esm"],
  clean: true,
  define: {
    __LATEST_MIGRATION__: JSON.stringify(JSON.stringify(latestMigration)),
  },
});
