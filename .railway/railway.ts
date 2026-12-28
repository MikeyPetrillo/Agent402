// Railway Infrastructure as Code for the web, facilitator and worker services.
// Their settings live on the services themselves (Railway stops reading
// Config as Code files on 2027-01-01, and the repo no longer carries one);
// this file declares the same settings so a plan can show any drift.
//
// Applied by hand, never from CI. The owner runbook is
// docs/railway-iac-migration.md: check no service reads Config as Code,
// type-check, plan, confirm no deletes, apply outside a CI run, verify /health.
//
// A named partial, so this file owns only the services it declares: every
// other service, database and variable in the environment is left alone
// when it is missing from here. Variables are unmanaged, so no service
// variable is declared, changed or deleted. Each service keeps the source it
// has now: the web service and the facilitator build from this repository's
// main branch (a service declared without `source` would be disconnected from
// it), and the worker, deployed by upload, declares none. Domains are not
// declared: they stay on the service, and the plan must show none of them.
import { defineRailway, github, project, service } from "railway/iac";
import type { IntentServiceConfig } from "railway/iac";

export const partial = "agent402";

// Every service runs one replica in this region.
export const REGION = "us-west2";

// The web service, agent402.tools. `RAILPACK` is the label the service holds;
// Railway builds with the root Dockerfile whenever there is one, so it does.
// The new container answers /health/ready before the old one stops, and the
// two overlap for a minute.
export const webConfig = {
  source: github("MikeyPetrillo/Agent402", { branch: "main" }),
  build: {
    builder: "RAILPACK",
  },
  deploy: {
    healthcheckPath: "/health/ready",
    // Three times the longest hold a started process may keep
    // (READY_HOLD_MAX_MS, src/health-ready.js), so a slow boot has room too.
    healthcheckTimeout: 180,
    restartPolicyType: "ON_FAILURE",
    restartPolicyMaxRetries: 5,
    multiRegionConfig: { [REGION]: { numReplicas: 1 } },
    overlapSeconds: 60,
  },
} satisfies IntentServiceConfig;

// Self-hosted Stellar facilitator. Redeploys only when its own tree or
// Dockerfile changes (watch patterns).
export const facilitatorConfig = {
  source: github("MikeyPetrillo/Agent402", { branch: "main" }),
  build: {
    builder: "DOCKERFILE",
    dockerfilePath: "Dockerfile.facilitator",
    watchPatterns: ["facilitator/**", "Dockerfile.facilitator"],
  },
  deploy: {
    healthcheckPath: "/health",
    healthcheckTimeout: 60,
    restartPolicyType: "ON_FAILURE",
    restartPolicyMaxRetries: 5,
    multiRegionConfig: { [REGION]: { numReplicas: 1 } },
  },
} satisfies IntentServiceConfig;

// Background worker image. It sleeps when idle (set on the service today;
// left out, the apply would turn it off).
export const workerConfig = {
  build: {
    builder: "DOCKERFILE",
    dockerfilePath: "Dockerfile.worker",
  },
  deploy: {
    healthcheckPath: "/health",
    healthcheckTimeout: 90,
    restartPolicyType: "ON_FAILURE",
    restartPolicyMaxRetries: 5,
    multiRegionConfig: { [REGION]: { numReplicas: 1 } },
    sleepApplication: true,
  },
} satisfies IntentServiceConfig;

export default defineRailway(() => {
  const web = service("agent402", webConfig);
  const facilitator = service("agent402-facilitator", facilitatorConfig);
  const worker = service("agent402-worker", workerConfig);
  // Variables stay owned by Railway: this file neither declares nor deletes
  // any service variable.
  return project("agent402", { resources: [web, facilitator, worker], variables: { managed: false } });
});
