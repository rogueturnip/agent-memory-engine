import { defineConfig } from "tsdown";

/** One ESM bundle per public entry point, with type declarations. Dependencies stay external. */
export default defineConfig({
  entry: {
    index: "src/index.ts",
    "migrations/index": "src/migrations/index.ts",
    "mastra/index": "src/mastra/index.ts",
    "embedders/local": "src/embedders/local.ts",
    "testing/index": "src/testing/index.ts",
    "testing/models": "src/testing/models.ts",
  },
  format: "esm",
  platform: "node",
  target: "node22",
  dts: true,
  sourcemap: true,
  clean: true,
  outExtensions: () => ({ js: ".js", dts: ".d.ts" }),
});
