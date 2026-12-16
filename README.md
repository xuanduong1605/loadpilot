<div align="center">

# Loadpilot

### Adaptive Load Testing and Kubernetes Resource Optimization

**A thesis project combining performance evidence, bounded experiments, and AI assistance.**

</div>

## Overview

Loadpilot is a thesis project exploring **adaptive load testing**, **Kubernetes resource optimization**, and **AI-assisted performance analysis**.

The project centers on two questions: **How much load can an application handle while meeting its performance goals?** and **Which CPU and replica configuration meets those goals with fewer allocated resources?**

It approaches these questions through controlled experiments, reproducible measurements, and comparisons under the same required load. The emphasis is on evidence that engineers can inspect and explain when assessing application capacity and resource tradeoffs.

## Research focus

| Theme | Focus |
| --- | --- |
| Adaptive load testing | Finding an observed capacity interval through bounded load adjustments |
| Resource optimization | Comparing CPU and replica configurations against latency, throughput, and error goals |
| Scenario authoring | Expressing performance goals through reviewed k6 test scenarios |
| Performance evidence | Connecting measurements to their workload, configuration, and observation window |
| AI assistance | Exploring scenario drafting and explanations grounded in experiment evidence |

## Experiment principles

Reproducibility and workload recovery are central to the project. Experiments have explicit scope and resource budgets; configuration comparisons use the same required load. Missing or invalid measurements mean **Insufficient data**.

The optimization scope covers one Kubernetes Deployment/container's CPU and replicas, with memory fixed. Recommendations concern tested configurations, with restoration of the original controlled settings as a core requirement.

AI has an advisory role in scenario authoring and analysis. Deterministic rules govern performance verdicts and execution bounds.

## Technology

| Layer | Technology |
| --- | --- |
| Frontend | Next.js, React, TypeScript |
| Backend | Java, Spring Boot, Spring Security |
| Persistence | PostgreSQL, Flyway |

## Repeatable testing

Use a disposable PostgreSQL database owned by its test user. The integration suite creates a separate
`loadpilot_maintenance_test` schema for the global maintenance lock fixture. Other tests leave durable
recovery records. Never point this suite at an operational database.

On Windows, install Java 21, Maven, Node 24 and k6, then install the validator dependencies with
`npm.cmd --prefix apps/platform/validator ci --ignore-scripts`. Set `TEST_DATABASE_URL` to the disposable
JDBC URL, `TEST_DATABASE_USER` to its owner (for example `loadpilot_test`) and `TEST_DATABASE_PASSWORD`
in the process environment. From the repository root run `./scripts/test-platform.ps1 -Repeat`.
Add `-Offline` if Maven dependencies are cached. The launcher sets absolute native executable paths
and uses `apps/platform/target/native-tmp` on the project drive. Both passes use the same database.

Run `node --test testing/*.test.mjs` and `npm --prefix apps/web run build` before the offline monitor
check. With Playwright Core and Chromium available, run `node testing/browser/run-monitor.cjs`.
Set `PLAYWRIGHT_CORE_PATH` or `CHROME_PATH` for non-default installations. The fixture serves the static
export in memory and intercepts API requests.

## Worker readiness

Use HTTPS for credential renewal. A forwarded HTTP request is rejected even when a proxy connects
to the backend over loopback. An operator using a local tunnel can connect to the direct loopback
API without forwarding headers. Keep the runner namespace, worker origin and CA pinned when renewing.

The optional `EXECUTION_RUNTIME_EVIDENCE_KEYS_FILE` setting names an absolute, non-symlink file of
trusted Ed25519 **public** keys in the same JSON format as `EXECUTION_RUNTIME_EVIDENCE_KEYS_JSON`.
Configure only one key source. Provision the file outside `EXECUTION_RUNTIME_EVIDENCE_DIRECTORY` in
an administrator-controlled directory that the service and receipt publisher cannot write. Initial
configuration requires a restart. Replace the file atomically to rotate public keys without restarting
sessions. The verifier rereads it for each check and refuses admission on missing or invalid keys.
Keep private signing material on the signing host. Receipt publication, signature verification,
current cluster checks and destination approval remain required.

The PodMetrics check on the review page describes current availability. A point sample cannot supply
the maximum over a measurement window. HTTP-only worker results with required resource conditions
remain Insufficient data. A completed run with automatic collection in progress shows Evaluating.
Use a final report for the recorded verdict. Historical interim reports stay unchanged.
