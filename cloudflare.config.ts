import { bindings, defineConfig, exports } from "@cloudflare/config";

export default defineConfig({
  worker: {
    name: "erebus",
    compatibilityDate: "2026-12-16",
    compatibilityFlags: ["fetch_redirect_error"],
    entrypoint: "./src/index.ts",
    workersDev: true,
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*", "/mcp", "/telegram/*", "/health"],
    },
    exports: {
      ErebusAgent: exports.durableObject({
        storage: "sqlite",
      }),
    },
    env: {
      EREBUS_AGENT: bindings.durableObject({
        worker: "erebus",
        exportName: "ErebusAgent",
      }),
    },
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
        invocationLogs: true,
      },
      traces: {
        enabled: true,
        headSamplingRate: 1,
      },
    },
  },
});
