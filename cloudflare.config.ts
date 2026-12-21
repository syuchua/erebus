import { bindings, defineConfig, exports } from "@cloudflare/config";

const envObj = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env || {};
const envDomain = envObj.EREBUS_DOMAIN || "";
const customDomains = envDomain
  .split(",")
  .map((d: string) => d.trim())
  .filter(Boolean);
const subrequestLimit = Number(envObj.EREBUS_SUBREQUEST_LIMIT || 0);
const r2BucketName = envObj.EREBUS_R2_BUCKET || "";
const remoteDevBindings = envObj.EREBUS_REMOTE_BINDINGS === "true";

export default defineConfig({
  worker: {
    name: "erebus",
    compatibilityDate: "2026-12-16",
    compatibilityFlags: ["fetch_redirect_error"],
    entrypoint: "./src/index.ts",
    workersDev: true,
    ...(customDomains.length > 0 ? { domains: customDomains } : {}),
    ...(Number.isFinite(subrequestLimit) && subrequestLimit > 0
      ? { limits: { subrequests: Math.floor(subrequestLimit) } }
      : {}),
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "single-page-application",
      runWorkerFirst: [
        "/",
        "/admin",
        "/admin/*",
        "/remote",
        "/remote/*",
        "/.well-known/*",
        "/oauth/*",
        "/auth/*",
        "/api/*",
        "/mcp",
        "/hooks/*",
        "/telegram/*",
        "/health",
      ],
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
      ASSETS: bindings.assets(),
      AI: bindings.ai(remoteDevBindings ? { dev: { remote: true } } : undefined),
      BROWSER: bindings.browser(remoteDevBindings ? { dev: { remote: true } } : undefined),
      ...(r2BucketName ? {
        EREBUS_R2: bindings.r2({
          name: r2BucketName,
          ...(remoteDevBindings ? { dev: { remote: true } } : {}),
        }),
      } : {}),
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
