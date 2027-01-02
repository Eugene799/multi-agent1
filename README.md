# ForgePilot — Standalone AI Software Factory & 50-Agent Engineering Platform

ForgePilot is an independent, standalone multi-agent AI Software Factory built with **Next.js 15 (App Router)**, **React 19**, **TypeScript**, **Tailwind CSS v4**, **Recharts**, **D3.js Force-Directed DAG Visualization**, and the official **Ollama Cloud SDK (`ollama` -> `https://ollama.com`)**.

From a single natural-language prompt or factory blueprint, ForgePilot plans, architects, builds, verifies, previews, deploys, and self-heals complete digital products and SaaS businesses. Labs can also parse an OpenAPI document and run static security scans on project files.

---

## 1. Platform Agent Census: 50 Named Agents, Auto Router & Swarm Tasks

ForgePilot coordinates **50 Named Persistent Engineering Agents** and **1 `auto` Meta-Router**, plus up to **4 temporary task-scoped swarm tasks**:

### Tier 1 · Core 16 DAG Orchestration Agents (`#1–#16`)
Execute across the 5-wave Directed Acyclic Graph (DAG) build pipeline with deterministic file ownership locks:
1. `product-planner` — Product Planner (Wave 1)
2. `research-agent` — Research Agent (Wave 1)
3. `software-architect` — Software Architect (Wave 2)
4. `ui-ux-designer` — UI/UX Designer (Wave 2)
5. `frontend-engineer` — Frontend Engineer (Wave 3 · deduplicated with `frontend`)
6. `backend-engineer` — Backend Engineer (Wave 3 · deduplicated with `backend`)
7. `database-engineer` — Database Engineer (Wave 3 · deduplicated with `database`)
8. `ai-integration-agent` — AI Integration Agent (Wave 3)
9. `authentication-agent` — Authentication Agent (Wave 3)
10. `content-agent` — Content Agent (Wave 3)
11. `seo-agent` — SEO Agent (Wave 4)
12. `testing-agent` — Testing Agent (Wave 4)
13. `security-agent` — Security Agent (Wave 4 · deduplicated with `security`)
14. `performance-agent` — Performance Agent (Wave 4 · deduplicated with `performance`)
15. `devops-agent` — DevOps Agent (Wave 4 · deduplicated with `devops`)
16. `review-repair-agent` — Review & Repair Agent (Wave 5)

### Tier 2 · 24 Domain & Engineering Specialist Agents (`#17–#40`)
Net-new specialists deduplicated against the Core 16 roster and routed by the **Auto (`auto`)** screen-first meta-router:
17. `fullstack` — Full stack (`Database, API and UI as one working product`)
18. `mobile` — Mobile (`iOS and Android apps with native feel, offline support and push`)
19. `embedded` — Embedded (`Firmware, drivers and devices with tight memory and timing`)
20. `design-eng` — Design eng (`Design systems, motion and the final 10% of polish`)
21. `api` — API (`Public APIs, SDKs, webhooks and third-party integrations`)
22. `desktop` — Desktop (`Electron and Tauri apps with native menus and auto-update`)
23. `extension` — Extension (`Manifest V3 browser extensions with safe permissions`)
24. `game` — Game (`Phaser, PixiJS, Three.js, Godot or Unity games`)
25. `cli` — CLI (`Command-line tools, codemods and dev scripts`)
26. `growth` — Growth (`Funnels, experiments, SEO and activation loops`)
27. `web3` — Web3 (`Solidity with Foundry/Hardhat, wallet frontends and invariants`)
28. `i18n` — i18n (`Locale catalogs, plurals, dates, currencies and RTL`)
29. `sre` — SRE (`SLOs, alerting, runbooks, capacity and incident readiness`)
30. `migration` — Migration (`Framework upgrades, library swaps and zero-downtime DB moves`)
31. `realtime` — Realtime (`WebSockets, SSE, presence, queues and event streams`)
32. `qa` — QA (`Test strategy, browser automation and flaky-test hunting`)
33. `accessibility` — Accessibility (`WCAG 2.2 AA audits: keyboard, screen readers, contrast`)
34. `docs` — Docs (`READMEs, guides, API references and ADRs`)
35. `data-engineering` — Data engineering (`Pipelines, warehouses and data quality checks`)
36. `data-science` — Data science (`Analysis, experiments and models with honest statistics`)
37. `ml-engineering` — ML engineering (`Training, fine-tuning and reproducible evaluations`)
38. `mlops` — MLOps (`Model pipelines, registries, serving and drift monitoring`)
39. `ai-engineering` — AI engineering (`LLM features, RAG, agents and production evals`)
40. `aiops` — AIOps (`Anomaly detection, alert correlation and safe auto-remediation`)

### Tier 3 · 10 Autonomous Lab Specialist Agents (`#41–#50`)
Support the advanced labs tools listed in Section 2. These roster agents are prompt-only unless their tool is wired:
41. `red-team-agent` — Red-Team Adversarial Agent (`deepseek-r1:32b`)
42. `chaos-engineer` — Chaos & Fault-Injection Engineer (`qwen3-coder-next`)
43. `consensus-judge-agent` — Multi-Model Consensus Judge (`qwen3-coder-next`)
44. `frontier-optimizer-agent` — Cost/Latency Frontier Optimizer (`glm-5.3-flash`)
45. `schema-architect-agent` — ER Schema & Migration Architect (`kimi-k2.7-code`)
46. `reverse-engineer-agent` — Legacy & OpenAPI Reverse Engineer (`qwen3-coder-next`)
47. `time-travel-debugger` — Time-Travel Replay & Forensics Agent (`deepseek-v4.1-flash`)
48. `checkpoint-diff-auditor` — Side-by-Side Checkpoint Diff Auditor (`glm-5.3-flash`)
49. `self-healing-agent` — Server4Agent MCP Self-Healing Agent (`kimi-k2.7-code`)
50. `ab-experiment-optimizer` — Autonomous A/B Conversion Optimizer (`gemma4:31b`)

### Tier 4 & 5 · Meta-Router & Dynamic Swarm Tasks
- **Auto Meta-Router (`auto`)**: Picks 1 lead engineer + up to 3 supporting engineers with a local keyword router. Named specialist branches (full stack, red team, chaos, consensus, and others) run before the generic screen branch, so Frontend leads only when no higher-priority branch matches.
- **Dynamic Agent Swarm (`#1`)**: Spawns up to 4 temporary task-scoped tasks, runs them one at a time and records each result, then terminates them.

---

## 2. Platform Views & Eight AI Software Factory Modules

1. **1. Dashboard (`01 Command Center`)**:
   - **High-Level Cross-Project Summary Card**: Aggregated total active build time, build success rate from project statuses, and mean build duration across measured builds (`not measured` until three builds have measured times).
   - **Build Success Trends LineChart (Recharts)**: Rolling success rate, verification pass score, and build efficiency (%) over the last 10 executions.
   - **Performance Metrics Table**: Project efficiency scores from checks that ran and elapsed time, plus an estimated multi-agent compute load (an estimate, not a measured billing figure).
   - **Quick Tasks Floating Action Button (FAB) & Header Menu**: One-click batch access to **Run All Pending Builds** and **Audit All Projects** (re-run in-process checks, keep saved sandbox rows, and run a secret scan across every project).
2. **11. AI Software Factory (60 Features · 8 Product Modules · P0–P3 Priorities)**:
   - Complete catalog of all **60 numbered Software Factory features** organized across 8 modules (`01 Command Center` through `08 Marketplace & Admin`) and 4 implementation priority tiers (`P0`–`P3`).
   - **Flagship Self-Directed Project Builder**: Sends a high-level business prompt to the real build path, then records four stages: model build, planned task DAG, verification checks that ran, and the release approval gate.
   - **8 Domain Product & Business Creation Factories (`#6–#13`)**: App Factory, Website Factory, Blog Factory, Funnel Factory, E-commerce Factory, Business Factory, Automation Factory, and AI Agent Factory.
   - **Build Quality Score (`#60`)**: 5-pillar rubric (Completeness, Functionality, Testing, Security, Accessibility) from the saved files and checks that ran.
3. **12. Advanced Engineering Labs (live tools · Agents `#41–#50`)**:
   - **Static security and resilience scans**: 6 static OWASP-style pattern probes (unsafe HTML sinks, interpolated SQL, client secret leak, `eval`/`new Function`, unguarded request JSON, hardcoded credentials) and resilience pattern checks (error handling, timeouts, retry, rate limits, health route, error boundary). These scan files; they do not run live attacks or simulate chaos.
   - **Live multi-model consensus and routing planner**: 3-model code review quorum (`kimi-k2.7-code`, `deepseek-v4.1-flash`, `glm-5.3-flash`) judged by `qwen3-coder-next`, plus a heuristic model routing planner that can apply its recommended models to the saved agents.
   - **ER schema workbench and document ingest**: parses SQL/TypeScript tables, adds columns, writes migration DDL and interface fields, and parses a fetched OpenAPI or repository file-list document.
   - **Time-Travel Debugger and Checkpoint Diff agents (`#47–#48`)**: prompt-only specialist agents. No built-in replay scrubber, branch forking or checkpoint diff tool exists.
   - **Live model self-heal and A/B challenger generation**: sends a selected file and incident or hypothesis to Ollama, checks syntax, and lets the user apply the generated patch; A/B results wait for live traffic and declare no winner or lift.
4. **2. New Project (`03 Build Studio`)**: Prompt planner, project type selector, and Quick (`<180s`) vs Standard vs Advanced profile selector.
5. **3. Build Workspace (`04 Workflow & DAG`)**: Interactive **D3.js Force-Directed DAG Task Graph** with zoom/pan/drag, critical-path highlighting, live file lock matrix, and an embedded **sandboxed preview of the generated app**.
6. **4. Agent Control Center (`02 Agent Intelligence`)**: Per-agent model routing, saved system prompt editor, a saved on-demand task timeout (1,000–120,000 ms), session task telemetry, and the interactive **Auto (`auto`) Meta-Router Workbench**.
7. **5. Model Settings (`Ollama Cloud Models`)**: Live connection tester and multi-model benchmark runner against `https://ollama.com` (`glm-5.3-flash`, `kimi-k2.7-code`, `deepseek-v4.1-flash`, `gemma4:31b`, `mistral-large-4`, `gpt-oss:20b`).
8. **6. Build History (`Checkpoints`)**: Checkpoint version creation, a saved checkpoint list with a restore control, retention setting, and JSON export. Restoring an older checkpoint writes its saved files back and saves the result as a new checkpoint version.
9. **7. Project Files (`05 Code Editor`)**: Single-owner file lock inspector, line-diff summary, live patch editor, JSON bundle export, and a split-pane **sandboxed preview of the generated app**.
10. **8. Test Results (`05 Verification Lab`)**: 11-row verification table with real sandbox checks (install, tsc, build, tests, API and database when a sandbox result exists), in-process parse and lint checks, and a controlled fault injector. The Review & Repair button fixes the two controlled demo faults locally; other failed checks go to the saved Review & Repair agent model.
11. **9. Deployment Settings (`06 Deployment Center`)**: Gated preview publication of a finished build to its own **Cloudflare Worker** via `POST /api/deploy`, returning the live `*.workers.dev` URL, using the server-side `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Cloudflare Workers is the only wired target; every other provider path has been removed. Platform owner accounts keep this platform Cloudflare target (`target: "platform"`); every other member publishes through their own connected Cloudflare account with Composio (`target: "composio"`) and selects the Cloudflare account on the Deployment page. The publish builds the checkpoint's `src/app/page.tsx` into a browser app (`lib/forgepilot/preview-build.ts`: TypeScript/JSX transpiled to CommonJS modules, inlined React runtime, fixed utility stylesheet), so the preview URL runs the product instead of listing its source. The React runtime is bundled offline by `scripts/build-preview-runtime.mjs` into `lib/forgepilot/preview-runtime.generated.ts`; rerun it after upgrading React. Publishing also waits for client approval: create a review link under **Deployment → 3. Client review link**, send `/review/<token>` to the client, and wait for them to approve that exact checkpoint. The link freezes the shared build and shows a sandboxed, read-only preview with comments and an approve button. Creating a new link or revoking it closes the old approval, and an edited build needs a fresh approval. Only the token hash is stored; the full URL is shown once when the link is created. Once the build has client approval and the full-stack verification gate passes, **Deployment → 4. Production releases & one-click rollback** releases it to the app's stable production Worker. Each release stores the exact uploaded Worker module and metadata (the last 10 releases are kept). Custom web addresses switch to that production Worker and keep serving it across later releases and rollbacks. Rolling back re-uploads an earlier stored module in one click without rebuilding the app or running database migrations; database changes are not reversed. Viewer accounts can read releases but cannot create or roll them back. **Deployment → 5. Custom web address & HTTPS** connects a domain or subdomain the user owns to the active production release, or to the preview Worker before the first release. The default **CNAME record** option keeps the user's current DNS: ForgePilot creates a Cloudflare for SaaS custom hostname and Worker routes on the platform SaaS zone (`CLOUDFLARE_SAAS_ZONE`, enabled in the Cloudflare dashboard), returns the CNAME target to add at the user's DNS provider, and marks the address live only after both the hostname and its HTTPS certificate are active. The user's name servers, email and other websites do not change, and a CNAME only works on a subdomain such as `app.example.com`; if the user's domain is on Cloudflare the record must be DNS only, not Proxied. The **Cloudflare name servers** option remains available: ForgePilot adds the domain's zone to the Cloudflare account, shows the Cloudflare name servers to set at the registrar when the zone is still pending, attaches the Worker custom domain once the zone is active, and confirms the active HTTPS certificate before marking the address live. Up to five addresses can be connected per app. Each name-server zone is owned by the workspace that added it, so another workspace cannot attach an app to the same zone. Disconnecting a CNAME address removes its Worker routes and custom hostname and leaves the user's DNS untouched; disconnecting a name-server route removes the Cloudflare route and, when the last address for that zone is disconnected, deletes the zone from the Cloudflare account and tells the user to change the name servers back at their registrar. Published (live) addresses get a health check every 15 minutes from the Worker cron: DNS uses DNS-over-HTTPS to confirm the saved CNAME target or Cloudflare name servers, HTTPS confirms a trusted certificate through an HTTPS request, and uptime confirms the site answers without a network error or HTTP 5xx. Each live address shows its last DNS, HTTPS and uptime results, details and check time in the panel. One email goes to `ALERT_EMAIL_TO` (through `RESEND_API_KEY` and subject to the Resend suppression check) when a check newly breaks; it is not repeated until that check recovers and breaks again, and a failed send is retried on the next run.

   **Interactive preview.** The panel (`components/forgepilot/InteractiveProjectPreview.tsx` → `PreviewFrame.tsx`) no longer draws stand-in records: it fetches `GET /api/preview/app?project=<id>`, which compiles the saved checkpoint into one self-contained document, and mounts it with `srcDoc` in a frame carrying `sandbox="allow-scripts allow-forms allow-modals"` and **no** `allow-same-origin`. Because the stylesheet and script are inlined the frame requests nothing, and its origin is opaque: the generated app cannot read this workspace's session cookie, storage or page. No second site is involved, so there is no sandbox host to configure or deploy.
12. **10. App settings & secret keys (`06 Deployment Center`)**: **Deployment → 6. App settings & secret keys** stores per-app settings and secret keys encrypted with AES-256-GCM using `FORGEPILOT_APP_SECRETS_KEY`. Secret key values are write-only and never returned after save; non-secret settings are visible to workspace members. The published app's server-side API runtime loads the decrypted values for each API request over its `PLATFORM` service binding using a token signed with that key, so values never enter the uploaded Worker script, release artifacts, page HTML or browser bundle. Generated API routes read them as `process.env.NAME`. Changes apply on the next API request without a redeploy, including code that reads `process.env` at module load. Secret key values stay hidden in the panel after save. Values that cannot be decrypted with the current key are marked unreadable until a new value is saved.
13. **11. Account Settings (`08 Admin & Readiness`)**: 10-phase architectural readiness report and workspace isolation boundaries.
14. **12. Platform Admin (`09 Admin`)**: Platform owner accounts see an **Admin** tab with platform-wide users, workspaces, projects, deployments, releases, domains, audit activity, service configuration status and revenue (MRR, ARR, plan breakdown, credit-pack sales, refunds and open disputes), enforced server-side by `GET /api/admin/overview`.

---

## 3. Repository Structure

```text
├── app/
│   ├── api/
│   │   ├── deploy/route.ts       # Cloudflare Workers preview publish (verification + client approval gates)
│   │   ├── build/route.ts        # Build pipeline: model generation, template fallback, and full-stack gate
│   │   ├── ollama/route.ts       # Server-side Ollama Cloud SDK adapter & multi-model benchmark API
│   │   └── projects/route.ts     # Durable project, checkpoint, and 50-agent state persistence API
│   ├── globals.css               # Tailwind CSS v4 global stylesheet
│   ├── layout.tsx                # Root application layout & metadata
│   └── page.tsx                  # Primary ForgePilot platform shell (18 tabs, Admin for platform owners)
├── components/forgepilot/
│   ├── AdvancedEngineeringLabsView.tsx # Advanced labs tab: agent census + live security, consensus, schema and model tools
│   ├── AgentsAndModelsView.tsx         # Agents & Models tabs: Agent Control Center, Auto Router & Ollama Cloud Settings
│   ├── BuildWorkspaceView.tsx          # Workspace tab: live DAG execution workspace & preview toggle
│   ├── DagForceDirectedGraph.tsx       # Interactive D3.js Force-Directed DAG Task Graph & Node Inspector
│   ├── DashboardAndNewProjectView.tsx  # Dashboard & Build studio tabs: Command Center, trends, performance table, Quick Tasks FAB
│   ├── FilesAndTestsView.tsx           # Project files & Test results tabs: live code editor, ownership locks & 11-gate verification lab
│   ├── HistoryDeployAccountView.tsx    # Build history, Integrations, Deployment & Settings tabs: checkpoints, Cloudflare Workers deploy & readiness report
│   ├── InteractiveProjectPreview.tsx   # Preview panel: the saved checkpoint, sandboxed, with viewport sizes
│   ├── PreviewFrame.tsx                # Sandboxed srcDoc iframe that runs the generated app with an opaque origin
│   └── SoftwareFactoryView.tsx         # Software factory tab: 60 features, 8 modules, 8 factories & Self-Directed Builder
├── lib/forgepilot/
│   ├── advanced-labs.ts          # Pure logic for the agent census and static lab scanners
│   ├── config.ts                 # 50 Named Persistent Agents (#1–#50), Auto Router, and Ollama Cloud model catalog
│   ├── agent-execution.ts        # Specialist agent execution, auto-routing and project patching
│   ├── engine.ts                 # Core DAG planner, file ownership merge, 11-gate verification, Quick Tasks batch runner
│   ├── engine.test.ts            # Node.js unit & integration test harness (node:test, also run by Bun)
│   ├── ollama-client.ts          # Official Ollama Cloud SDK wrapper (https://ollama.com)
│   ├── labs-real.ts              # Live labs: consensus, competition, self-heal, A/B and URL ingest
│   ├── software-factory.ts       # 60 Software Factory features, 8 domain factories, Self-Directed Builder
│   └── types.ts                  # Strict TypeScript interfaces across all modules
└── .env.example                  # Documented environment variable template (no hardcoded secrets)
```

---

## 4. Environment Variables

Copy `.env.example` to `.env.local` and configure your server-side credentials (never prefix secrets with `NEXT_PUBLIC_`):

| Variable | Default / Target | Purpose |
| :--- | :--- | :--- |
| `OLLAMA_API_KEY` | *(Server-side secret)* | Bearer token for Ollama Cloud (`https://ollama.com/api/chat` & `/api/tags`) |
| `OLLAMA_BASE_URL` | `https://ollama.com` | Ollama Cloud API host |
| `OLLAMA_DEFAULT_MODEL` | `glm-5.3-flash` | Default model for low-latency agent routing |
| `CLOUDFLARE_API_TOKEN` | *(Server-side secret)* | Platform owner Cloudflare API token (Workers Scripts: Edit; for custom web addresses also Zone: Read, Zone: Edit and SSL and Certificates: Read; for CNAME web addresses also DNS: Edit, Workers Routes: Edit and SSL and Certificates: Edit); used by the platform deployment target, releases and custom domains, and verified by `/api/deploy` before any promotion |
| `CLOUDFLARE_ACCOUNT_ID` | *(Account id)* | Platform owner Cloudflare account for platform-target previews, releases and custom domains |
| `COMPOSIO_API_KEY` | *(Worker secret)* | Composio API key for user-owned integrations and Cloudflare deployments through Composio |
| `COMPOSIO_AUTH_CONFIG_GITHUB` | *(Composio auth config id)* | GitHub auth config for the Integrations page (Composio-managed OAuth2) |
| `COMPOSIO_AUTH_CONFIG_VERCEL` | *(Composio auth config id)* | Vercel API-key auth config; members enter their Vercel token when connecting |
| `COMPOSIO_AUTH_CONFIG_NETLIFY` | *(Composio auth config id)* | Netlify MCP toolkit (`netlify_mcp`) auth config; members sign in through Netlify when connecting |
| `COMPOSIO_AUTH_CONFIG_RENDER` | *(Composio auth config id)* | Render API-key auth config; members enter their Render API key when connecting |
| `COMPOSIO_AUTH_CONFIG_SLACK` | *(Composio auth config id)* | Slack auth config for the Integrations page (Composio-managed OAuth2) |
| `COMPOSIO_AUTH_CONFIG_LINEAR` | *(Composio auth config id)* | Linear auth config for the Integrations page (Composio-managed OAuth2) |
| `COMPOSIO_AUTH_CONFIG_GOOGLE_DRIVE` | *(Composio auth config id)* | Google Drive auth config for the Integrations page (Composio-managed OAuth2) |
| `COMPOSIO_AUTH_CONFIG_CLOUDFLARE` | *(Composio auth config id)* | Cloudflare API-token toolkit (`cloudflare_api_key`) auth config created in Composio; members connect their own Cloudflare account with a Cloudflare API token (legacy Global API Key `cloudflare` connections still resolve) |
| `FORGEPILOT_ADMIN_EMAILS` | `eugenemcmillian26@gmail.com` | Optional comma-separated extra platform operator emails; admins and their workspaces get complimentary Pro access and the Admin dashboard |
| `CLOUDFLARE_SAAS_ZONE` | Zone of `APP_URL` | Cloudflare zone in the same account that hosts CNAME custom hostnames; Cloudflare for SaaS must be enabled for it |
| `CLOUDFLARE_CNAME_TARGET` | `customers.<CLOUDFLARE_SAAS_ZONE>` | Optional CNAME target hostname inside the SaaS zone that users point their DNS record to |
| `FORGEPILOT_MAX_CONCURRENCY` | `6` (max `16`) | Concurrent DAG agent execution slots |
| `FORGEPILOT_FAST_BUILD_TARGET_SECONDS` | `180` | Quick-Build SLA target in seconds |
| `FORGEPILOT_APP_SECRETS_KEY` | *(Worker secret)* | AES-256-GCM key for per-app settings and secret keys; set a random value of at least 32 bytes and rotate with `FORGEPILOT_APP_SECRETS_KEY_OLD` and `bun run app-secrets:rotate` |
| `FORGEPILOT_APP_SECRETS_KEY_OLD` | *(Worker secret, temporary)* | Previous key kept as a fallback for saved values and tokens during rotation; remove it after rotation finishes |
| `TURNSTILE_SITE_KEY` | *(Public, Worker secret)* | Cloudflare Turnstile site key for signup, resend-verification and forgot-password |
| `STRIPE_PUBLISHABLE_KEY` | *(Public, plain Worker variable)* | Stripe publishable key (`pk_live_...` or `pk_test_...`); Stripe designs publishable keys to be public and safe in browsers. Plain Worker variable in `wrangler.jsonc` `vars` |
| `TURNSTILE_SECRET_KEY` | *(Worker secret)* | Cloudflare Turnstile secret used to validate tokens; required in production |
| `ACCOUNT_MAIL_HOURLY_CAP` | `60` | Maximum account emails sent per hour before sends pause |

Plain (non-secret) Worker variables live in `wrangler.jsonc` under `vars` (`APP_URL` and `STRIPE_PUBLISHABLE_KEY`), so a normal deploy keeps them. Set secret values as Worker secrets with `wrangler secret put NAME`, and keep secrets out of `vars`.

### Local Composio auth configs

`npm run dev` runs `scripts/dev.mjs`. The launcher removes inherited
`COMPOSIO_AUTH_CONFIG_*` values before it starts Next.js, so Next.js reads the
eight Composio auth config IDs from `.env.local` (and from
`.env.development.local`, `.env.development` or `.env` when present). Other
environment variables keep Next.js's normal precedence.

In Freebuff, `.env.local` is generated from project settings (Settings →
Project settings → Secrets), and hand edits are replaced. To remove a stale
value:

1. Open Settings → Project settings → Secrets.
2. Replace the stale `COMPOSIO_AUTH_CONFIG_CLOUDFLARE` entry with the current
   Cloudflare auth config ID.
3. Add the other seven `COMPOSIO_AUTH_CONFIG_*` values (`GITHUB`, `VERCEL`,
   `NETLIFY`, `RENDER`, `SLACK`, `LINEAR`, `GOOGLE_DRIVE`).
4. Let `.env.local` regenerate, then restart `npm run dev`.

Outside Freebuff, replace the stale line in `.env.local` and add the other
seven IDs there. The live Worker does not read `.env.local`; set the same eight
values as Worker secrets on the `multi-agent1` Worker.

---

## 5. Local Development & Verification Commands

```bash
# 1. Install dependencies
npm install

# 2. Run the unit & architectural test suite (Bun)
# Tests ignore project secrets from the shell. FORGEPILOT_TEST_DATABASE_URL and
# FOUNDING_RECORDS_TEST_DATABASE_URL opt test runs into a local Postgres server.
npm test

# 3. Verify all 100 Founding 100 generated apps (npm test + tsc per app)
bun scripts/check-founding-apps.ts

# 4. Run ESLint verification
npm run lint

# 5. Build production bundle (next build, then the Workers bundle via postbuild)
npm run build

# Build only the Cloudflare Worker output (.open-next/worker.js)
npm run build:worker

# 6. Run Playwright browser E2E tests (needs Playwright Chromium and its system libraries)
npm run test:e2e

# 7. Start the development server on http://localhost:3000
# Reads COMPOSIO_AUTH_CONFIG_* from .env.local instead of inherited shell values.
npm run dev

# 8. Optional live UI check on https://network-x-ai.win (browser-only fake sign-in and test project)
npm run live-ui:check
```

`scripts/live-ui-check.ts` (`npm run live-ui:check`) is optional. It opens
`https://network-x-ai.win` in Playwright, signs in through the page with a fake
browser-only account and one fake test project, and checks Build studio prompt
autofill, the Agents error notices, and Advanced labs. The browser answers or
blocks every `/api` request itself, drops Cloudflare RUM telemetry, and blocks
WebSocket connections, so no write request reaches production. It
prints one `PASS` or `FAIL` line per check, exits non-zero on a failure, and
accepts another base URL as the first argument and `--headed` to show the
browser. It needs Playwright Chromium and its system libraries
(`bunx playwright install chromium` and `bunx playwright install-deps chromium`) and is
not part of CI or deploy.

---

## 6. Deploying to Cloudflare Workers

Cloudflare Pages only serves a static Next.js export, so this app deploys as a Worker via
`@opennextjs/cloudflare`. `wrangler.jsonc` holds the bindings; `open-next.config.ts` the adapter config.

```bash
# Build and run the Worker locally on http://localhost:8787
npm run preview

# Deploy, then run the read-only post-deploy check (needs CLOUDFLARE_API_TOKEN)
npm run deploy

# Run the read-only post-deploy check alone (GET requests only)
npm run deploy:check
```

`scripts/post-deploy-check.ts` sends only GET requests and reads the local `wrangler.jsonc`.
It confirms `GET /api/health` answers HTTP 200 with `status: "ok"` and no warnings, the
newest Worker version is the one served at 100% by the newest deployment,
`DATABASE_URL`, `OLLAMA_API_KEY` and `FORGEPILOT_VERIFY_TOKEN` are still secret
(`secret_text`) bindings, `STRIPE_PUBLISHABLE_KEY` is still a plain `plain_text` Worker
binding, not a secret, and its value matches `vars.STRIPE_PUBLISHABLE_KEY` in
`wrangler.jsonc`. `npm run deploy` runs this check after each deploy, so a failed check
makes the deploy command exit non-zero. The check needs `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID`. Pass a base URL as the first argument, or set
`FORGEPILOT_BASE_URL`; without either it uses `vars.APP_URL` from `wrangler.jsonc`, then
`https://network-x-ai.win`. Pass `--worker <name>` to check another Worker (default
`CLOUDFLARE_WORKER_NAME`, then `multi-agent1`). It prints one `PASS` or `FAIL` line per
check, exits non-zero on a failure, and never prints a token or a binding value.

Workers have no writable filesystem, so the SQLite fallback is unavailable there: `DATABASE_URL`
must be set, pointing at hosted Postgres (use the Supabase pooler with `?sslmode=require`).
Set it as a **Worker runtime secret** for the `multi-agent1` production Worker, not only as a Cloudflare build/deployment variable. For CLI deployments, set the secret on the same account and Worker with `npx wrangler secret put DATABASE_URL` before deploying. Keep database credentials out of plaintext `vars` and build logs.

To read the raw fields from a deployment, open `https://<worker-host>/api/health`: `databaseUrlConfigured: false` means the runtime binding is missing; `databaseUrlConfigured: true` and `database: "postgres"` means the binding is visible and a degraded status indicates a database connection issue. The current health diagnostic is only present in deployments containing the latest database-binding fix.

The deployed Worker also runs a Cron Trigger every 15 minutes (`triggers.crons` in
`wrangler.jsonc`). It dispatches the verify workflow, so the periodic sandbox refresh does
not depend on GitHub's scheduler, which drops scheduled runs under load. The same cron
also deletes unverified accounts older than 7 days, together with each empty personal
workspace, in bounded batches, and checks up to 25 published custom web addresses at a
time (oldest check first) for DNS, HTTPS and uptime, emailing newly broken checks to
`ALERT_EMAIL_TO`. `wrangler.jsonc` enables `global_fetch_strictly_public` so the cron can
fetch custom hostnames in its own zone through Cloudflare's public front door instead of
failing with same-zone Worker fetch error 1042; the flag applies to every global `fetch()`
in the platform Worker. Client review links are stored in `project_review_links`
and their comments in `project_review_comments`; custom web addresses are stored in
`project_domains` and their zone owners in `domain_zones`; production releases are stored in
`project_releases`; per-app settings and secret keys are stored encrypted in
`project_app_settings`. CNAME addresses also store their Cloudflare for SaaS hostname id and
their Worker route id, and their removal deletes those Cloudflare resources without touching
the user's DNS. Deleting a workspace or account removes all of these, together with the
project's preview and production Workers. `/api/health` reports the last cleanup in
`unverifiedAccountCleanup` and adds a warning when it has never recorded a run, failed or
last ran more than 30 minutes ago.
Keep `GITHUB_ACTIONS_TOKEN` set as a Worker secret: the cron and the save path both use it.
To rotate `GITHUB_ACTIONS_TOKEN`:

1. In GitHub, create a fine-grained personal access token owned by `Eugene799` with access
   only to `Eugene799/multi-agent1` and repository permission **Actions: Read and write**
   (`Metadata: Read-only` is added automatically). Pick a long expiration.
2. In Freebuff, open **Settings → Project settings → Secrets** and replace
   `GITHUB_ACTIONS_TOKEN` with the new token. The workspace loads the new value on the next
   message and regenerates `.env.local`.
3. Set the same value as the Cloudflare Worker secret on `multi-agent1`:
   `npx wrangler secret put GITHUB_ACTIONS_TOKEN --name multi-agent1`.
4. Check `GET /api/health`: `outsideCheckReason` must be `null` and `verifyCron.outcome` must
   be `sent` after the next 15-minute cron. An expired or revoked token sets
   `verifyCron.reason` to `GitHub answered 401 — Bad credentials` and `outsideCheckReason`
   to `GitHub answered 401, so the last outside check was not read.`

Keep `FORGEPILOT_VERIFY_TOKEN` the same in two places: as a Worker secret on the `multi-agent1`
Worker and as a GitHub Actions repository secret. When you change it on the Worker, set the
same value in the GitHub repository secret. A mismatch makes the preview check fail with
HTTP 401, so pending publishes stay pending.

Per-app settings and secret keys under **Deployment → 6. App settings & secret keys** are
encrypted with AES-256-GCM keyed by `FORGEPILOT_APP_SECRETS_KEY` before they enter
`project_app_settings`. Make a random key of at least 32 bytes (for example
`openssl rand -base64 32`) and set it as a Worker secret named
`FORGEPILOT_APP_SECRETS_KEY`; keep it stable. Secret key values are write-only and never
returned after save, while non-secret settings are visible to workspace members. A published
Worker's API runtime calls `/api/deploy/app-env` over its `PLATFORM` service binding with a
per-project token signed with that key, and reads the values as `process.env.NAME`. The route
accepts only the internal `platform.internal` service-binding host, so a token cannot be
redeemed from a public origin. Values never enter the uploaded Worker script, release
metadata, page HTML or browser bundle. Changes apply on the next API request without a
redeploy, including code that reads `process.env` at module load, and rollbacks keep working
because stored release artifacts hold only the signed token. Publishing warns when API routes
cannot load settings because `FORGEPILOT_APP_SECRETS_KEY` is not configured. Existing
published apps need one new publish or release to include the loader. Deleting an app,
workspace or account removes its saved settings.

### Rotating `FORGEPILOT_APP_SECRETS_KEY`

Rotate the key without downtime by keeping the previous key as a fallback:

1. Generate a new random key of at least 32 bytes. Set it as the Worker secret
   `FORGEPILOT_APP_SECRETS_KEY`, and set the previous key as
   `FORGEPILOT_APP_SECRETS_KEY_OLD`. While both are set, saved values decrypt with the
   new key first and then the old key, and the app environment route accepts tokens
   signed with either key. New saves and new publishes always use the new key.
   `FORGEPILOT_APP_SECRETS_KEY_FALLBACK` is accepted as an alias for
   `FORGEPILOT_APP_SECRETS_KEY_OLD`.
2. Run the rotation script with the same two keys, `DATABASE_URL` and the platform
   `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`:
   `FORGEPILOT_APP_SECRETS_KEY=<new> FORGEPILOT_APP_SECRETS_KEY_OLD=<old> bun run app-secrets:rotate`.
   It decrypts every saved value with either key, re-encrypts values still on the old
   key with the new key, reissues the signed app token in every stored production
   release artifact (including releases kept for rollback), and re-uploads active
   production Workers that carry an app token. Pass `--skip-worker-upload` to change
   the database only. The script reports unreadable values, corrupt release modules or
   failed uploads and exits non-zero; keep the old key fallback until it finishes
   cleanly.
3. Publish each active preview Worker again so its script carries a token signed with
   the new key. Preview Workers are not stored in the database, so the script cannot
   update them. They keep working with the old token while the fallback key is set.
4. Remove `FORGEPILOT_APP_SECRETS_KEY_OLD` after the rotation script finishes cleanly
   and every preview Worker has been published again. Without the old fallback key, a
   different primary key makes old saved values unreadable and invalidates old tokens.

CNAME custom web addresses use Cloudflare for SaaS. In the Cloudflare dashboard, enable
Cloudflare for SaaS on the zone named by `CLOUDFLARE_SAAS_ZONE` (default: the zone of
`APP_URL`), keep that zone active in `CLOUDFLARE_ACCOUNT_ID`, and give the API token Zone:
Read, DNS: Edit, Workers Routes: Edit and SSL and Certificates: Edit (plus the existing
Workers Scripts: Edit, Zone: Edit and SSL and Certificates: Read). ForgePilot creates the
fallback origin and CNAME target records in that zone the first time a CNAME address is
connected. Users add one DNS-only CNAME record for the subdomain they choose and keep their
name servers, email and other websites unchanged; a connection is marked live only when the
custom hostname and certificate are both active.

Locally, `npm run preview` reads `.dev.vars` (gitignored; template in `.dev.vars.example`).
The database layer opens one Postgres connection per query or transaction because Workers forbid
reusing I/O across requests; moving to Hyperdrive later only changes the connection string.

Paid plans use Stripe Checkout and the Stripe Customer Portal. Put your Stripe secret key in
`STRIPE_SECRET_KEY` (a project secret or `.env.local`) and run `bun run billing:setup` with a
test key, or `bun run billing:setup -- --live` with a live key. The script creates or reuses
the ForgePilot Basic ($5), Plus ($15), Starter ($29) and Pro ($99) products with recurring
monthly USD prices, the 10-credit ($10), 50-credit ($50) and 150-credit ($150) one-time credit
pack products, and Stripe's SaaS business-use tax code (`txcd_10103001`, required by
Managed Payments), sets up the webhook at `https://network-x-ai.win/api/billing/webhook` for
`checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`checkout.session.expired`, `customer.subscription.created`, `customer.subscription.updated`,
`customer.subscription.deleted`, `invoice.paid`, `charge.refunded`,
`charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`,
`charge.dispute.funds_withdrawn` and `charge.dispute.funds_reinstated`, configures the
Customer Portal (card update, cancel and
plan switching), and uploads `STRIPE_SECRET_KEY`, the four plan prices
(`STRIPE_PRICE_BASIC`, `STRIPE_PRICE_PLUS`, `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_PRO`), the
three credit pack prices (`STRIPE_PRICE_CREDITS_10`, `STRIPE_PRICE_CREDITS_50`,
`STRIPE_PRICE_CREDITS_150`) and `STRIPE_WEBHOOK_SECRET` to the Worker with
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Add `--skip-worker-secrets` to leave the
Worker secrets alone. Checkout and plan changes read the Stripe Price first and refuse a price
that is not that exact monthly USD amount, so the plan shown in the app always matches the
bill. Customers with an active plan switch between plans in the Account page; Stripe charges
or credits the prorated difference. Until the Worker secrets exist, the Account page shows the
plan limits and marks paid plans as not active. A Stripe test key works only in local
development: on the live site a test key cannot open Checkout, change plans, use
the billing portal, buy credits, publish previews or activate plans and credit packs from
webhooks, and test-card plans and credits do not grant limits. The Account page shows a Test
mode warning. Each model-backed app build costs one credit. Paid plans and credit packs charge
the same rate: $1 per build credit. Paid plans include monthly build
credits that reset each billing period, and unused plan credits do not carry over. When the
monthly credits run out, the workspace owner can buy a one-time credit pack; pack credits
carry over and are spent after monthly plan credits. Plan credits and pack credits live in
`workspace_credits`, one row per workspace and Stripe mode, so test-mode credits are never
spendable on a live key. Credit packs are credited once per Checkout Session by the webhook or
by the return-page sync. A refund or open dispute of a credit-pack payment revokes those
credits (partial refunds and disputes proportionally). Inquiry warnings do not revoke credits,
and a won or reinstated dispute restores the credits it took. Credits and limits live in `lib/forgepilot/plans.ts`; `/api/build`
requires an active paid plan and spends one credit, and `POST /api/deploy` enforces the live
preview limit. There is no free plan: Basic is $5 for 5 credits and 3 live previews each
month, Plus is $15 for 15 and 6, Starter is $29 for 29 and 10, and Pro is $99 for 99 and 20.
Credit packs can be bought only on an active plan, and pack credits need an active plan to spend.

**Live billing health check.** The Worker cron runs a live billing check once a day, and the
Admin dashboard shows its last result with a **Run billing check** button
(`GET` and `POST /api/admin/billing/health`, platform admins only). The check confirms the Stripe
key and account can accept charges, all seven plan and credit-pack prices are active and match
the app, the default Customer Portal has the required options and all four plan switches, and
the Stripe webhook endpoint at `/api/billing/webhook` is enabled with every billing event. It
also creates one Basic Checkout session, expires it at once, and waits for Stripe's expired-session
notice to be received and processed by the app. No card form opens, no card is charged and no
workspace or plan changes. The output never shows Stripe keys, price IDs, portal or endpoint IDs,
session IDs or event IDs. `/api/health` includes `billingHealth` and warns when billing settings
are missing, the check has never run, failed, is stale (older than 26 hours) or used a different
Stripe mode. After this change is deployed, run `bun run billing:setup -- --live` again so the live
webhook endpoint also subscribes to `checkout.session.expired`; the setup script recreates the
endpoint and uploads its new signing secret to the Worker.

**Founding 100.** The **Founding 100** tab offers 100 different apps, each ready for ForgePilot to build. The first 100 signed-in subscribers can each claim one different app for free: no paid plan and no build credit are needed. Every app needs bring-your-own integration keys. The claim form asks for the subscriber's own key for each integration the chosen app uses, and the server refuses the claim when any key is missing. Before it reserves a slot, the server checks each key with its provider, and a key the provider rejects or cannot confirm stops the claim without using a slot. Keys are stored as encrypted app secret keys in `project_app_settings`, are not written into project files, and are never returned after the claim. The server builds the app with the deterministic ForgePilot Founding 100 generator, saves it in the subscriber workspace, records `founding.app_claimed` in the audit log without key values, and marks the claim ready. The project, its encrypted keys and the ready claim are saved in one database transaction; if any step fails, all three roll back and the free slot is released, so no saved project or key is left behind. Each app has its own working page, sample records, fields, workflow statuses, API routes, types, tests and README, and the catalog uses ten layouts (tracker, inbox queue, planning board, calculator, draft studio, directory, intake portal, KPI dashboard, showcase and notes checklist), so no two delivered apps are the same starter template. Delivered apps include Tailwind CSS setup so they render styled when run standalone, and their task graph points only to files that exist in the delivered app. Each app's main action calls `POST /api/actions` on the server. That route requires the declared BYOK keys and makes a real provider request for each one on the server, not only a key check. For example, OpenAI and Anthropic write drafts, Stripe creates a customer, Resend sends an email, Slack and Discord post messages, Notion and Airtable create records, GitHub and Linear create issues, Twilio sends an SMS, Cloudinary uploads an image, Algolia indexes the record and Supabase Storage stores it; the delivered app README lists the action for every key. The route returns the saved record or draft plus a short provider status. A missing or rejected key returns an error and no record. The route never returns a key value. In the sandbox preview, the page falls back to a browser-only record or draft when the app server or its keys are unavailable, and marks the result as local. The published app always requires the server action and its saved keys. A separate server-side integration status route reads the same keys: `GET` reports only whether each key is set, and `POST` tests each provider connection for the **Test keys** button. Each app also includes an optional PostgreSQL schema in `src/db/schema.ts` and `drizzle/0001_initial.sql`. When `DATABASE_URL` is set, the workspace loads and changes records and its working notes through `/api/records` (`GET` lists records and notes, `POST` saves a record, `PATCH` changes status or notes, `DELETE` removes a record, `PUT` restores sample rows and notes) and stores them in PostgreSQL. When `DATABASE_URL` is not set, the workspace keeps records and notes in local browser state and the records route reports browser storage. The workspace footer shows which storage is active. Claims live in `founding_claims`: the 100-slot cap, one claim each for a subscriber and workspace, and one subscriber for each app are enforced together. A building claim older than 15 minutes is released so a crashed build cannot hold a slot or app forever. `GET /api/founding` lists the catalog and remaining slots; `POST /api/founding/claim` claims and builds one app. Set `FORGEPILOT_APP_SECRETS_KEY` so BYOK keys can be encrypted.

Signup, verification resend and forgot-password use Cloudflare Turnstile when `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are set; public production hosts refuse these email actions when the secret is missing, while local loopback requests skip the check. Account mail (verification, password reset and invites) also stops at a global hourly cap (`ACCOUNT_MAIL_HOURLY_CAP`, default 60) and a six-per-hour ceiling per address; when the cap is full, signup is turned away before the account is made and existing links stay valid.

Account security and team basics live in the Account page. **Two-step sign-in** adds an
authenticator-app code (TOTP) after the password and shows ten single-use recovery codes once;
turning it off asks for the password again. **Team** lists members, lets an owner or admin
invite an email as admin, member or viewer, shows pending invites and lets them revoke an
invite. Invite links expire after 7 days and are mailed through Resend when it is set up; the
invite reply also includes the link so it can be copied when mail is off. The person who
accepts must sign in with the invited email address. Accounts that belong to more than one
workspace can switch the active workspace from the Team section.

## 7. Composio Cloudflare Deployments, Owner Access & Admin Dashboard

**User Cloudflare deployments through Composio.** Members connect their own
Cloudflare account with **Connect Cloudflare** in **Deployment → 2. Cloudflare
Workers Production Gate**, then use **Reconnect Cloudflare** on that page to
enter a new token. On success, Reconnect adds the new connection and removes the
old one. The app returns to the Deployment page with a note that Cloudflare was
reconnected or that the reconnect failed. The token needs Workers Scripts:
Edit and Account Settings: Read; the
Deployment page shows these permissions and short token steps beside the
button. Set `COMPOSIO_API_KEY` and
`COMPOSIO_AUTH_CONFIG_CLOUDFLARE` as Worker secrets. For local development,
`npm run dev` reads the auth config IDs from `.env.local` (see section 4).
Create a custom auth
config for Composio's `cloudflare_api_key` toolkit (API key scheme, field
`Cloudflare API Token`) and set its id in the second value. `POST /api/deploy`
with `target: "composio"` resolves the signed-in member's active Composio
Cloudflare connection by a workspace- and member-scoped Composio user id, lists
the Cloudflare accounts in that connection, and deploys the preview Worker to
the selected account with the `CLOUDFLARE_API_KEY_DEPLOY_WORKER_SCRIPT` tool.
Legacy connections under Composio's `cloudflare` toolkit (Global API Key) still
resolve and use `CLOUDFLARE_DEPLOY_WORKER_SCRIPT`. It enables the
Worker's `workers.dev` subdomain and reads the account subdomain through the
Composio REST proxy. Preview listing, deletion and stale-preview sweeps cover
the platform account and the signed-in member's Composio-connected Cloudflare
accounts. Connections made by other workspace members are not included.
Publish claims and replays are separated by target. Workers deployed to a
member's own Cloudflare account have no `PLATFORM` service binding, so their
API runtime calls `/api/deploy/app-env` and `/api/deploy/db` on the public
`APP_URL` origin with the same signed project token; the app-env route refuses
any other public host. Production releases and custom web addresses stay on the
platform Cloudflare account.

**Platform owner access.** `eugenemcmillian26@gmail.com` is always a platform
owner, and `FORGEPILOT_ADMIN_EMAILS` adds more operator addresses. The owner
workspace gets complimentary Pro access: builds spend no credits and stay
unlimited, the preview limit is Pro's, billing shows a complimentary note, and
the Deployment page defaults to the platform Cloudflare target. The owner
account exists as soon as it signs up; no paid plan is needed. The deploy route
enforces this server-side: an explicit `target: "platform"` request from a
non-admin workspace gets HTTP 403, and a non-admin request without a target
defaults to Composio instead of the platform Cloudflare account.

**Admin dashboard.** Owner/operator accounts see the **Admin** tab in the
sidebar. It loads `GET /api/admin/overview`, which checks both the session flag
and the server allowlist, then reads users, workspaces, memberships, projects,
deployments, billing rows, credit purchases, disputes, releases, domains, active
sessions, Founding 100 claims and recent audit events. The Founding 100 claims
table shows each claim's slot, app, workspace, status and time, plus the slots
left. An operator can free a building claim with **Free slot**, which calls
`POST /api/admin/founding/claims` and frees the slot and app without waiting for
the 15-minute expiry; ready claims are never removed. The request includes the
user ID and claim time shown in the table, so a stale request cannot free a newer
claim in the same slot. Revenue shows the configured Stripe mode only
(live or test rows never mix): MRR, ARR, paying workspaces, plan breakdown,
credit-pack gross/refunded/net sales, refunds, revoked credits, open disputes
and recent purchases. Service configuration is shown as booleans and missing
variable names, never secret values.

**Atom.com sign-in promo.** The sign-in screen shows an Atom.com domain
promotion section with the hero image at `public/atom-domains-hero.webp`, the
benefits list and buttons linking to `https://www.atom.com/rm/0AIWo64LAP`.
