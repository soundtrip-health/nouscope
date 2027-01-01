import { defineConfig } from "cf/config";

// nouscope.org: assets-only Worker serving the Vite build in dist/.
// Deployed by .github/workflows/deploy.yml on push to main; see docs/deployment.md.
export default defineConfig({
  accountId: "a1d12e094d36f53961949b1a9efca1ff",
  worker: {
    name: "nouscope",
    compatibilityDate: "2026-12-28",
    domains: ["nouscope.org"],
    workersDev: false,
  },
});
