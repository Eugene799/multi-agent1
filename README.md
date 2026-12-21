# ForgePilot — Standalone AI Software Factory & 55-Agent Engineering Platform

ForgePilot is an independent, standalone multi-agent AI Software Factory built with **Next.js 15 (App Router)**, **React 19**, **TypeScript**, **Tailwind CSS v4**, **Recharts**, **D3.js Force-Directed DAG Visualization**, and the official **Ollama Cloud SDK (`ollama` -> `https://ollama.com`)**.

From a single natural-language prompt, OpenAPI specification, or factory blueprint, ForgePilot plans, architects, builds, red-teams, verifies, previews, deploys, and self-heals complete digital products and SaaS businesses.

---

## 1. Platform Agent Census: 55 Total Platform Agents

ForgePilot coordinates **50 Named Persistent Engineering Agents**, **1 `auto` Meta-Router**, and **4 Dynamic Ephemeral Swarm Sub-Agent Slots** (**55 Total Agents**):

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
Power the 5 Advanced Autonomous Engineering Suites:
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

### Tier 4 & 5 · Meta-Router (`+1`) & Dynamic Ephemeral Swarm (`+4`)
- **Auto Meta-Router (`auto`)**: Picks 1 lead engineer + up to 3 supporting engineers; enforces the rule that Frontend leads design whenever a job involves a screen.
- **Dynamic Agent Swarm (`#1`)**: Spawns 4 temporary task-scoped sub-agents (`swarm-1..4`), coordinates dependencies, and terminates them on completion.

---

## 2. Twelve Platform Views & Eight AI Software Factory Modules

1. **1. Dashboard (`01 Command Center`)**:
   - **High-Level Cross-Project Summary Card**: Aggregated total active build time, average build success percentage (`100%`), and mean build duration across all projects in state.
   - **Build Success Trends LineChart (Recharts)**: Rolling success rate, verification pass score, and build efficiency (%) over the last 10 executions.
   - **Performance Metrics Table**: Individual project efficiency scores and total multi-agent compute hours consumed.
   - **Quick Tasks Floating Action Button (FAB) & Header Menu**: One-click batch access to **Run All Pending Builds**, **Audit All Projects** (11-point verification + secret scan across every repo), **Run Full-Stack E2E Build**, and **Re-Run 10-Build Benchmark Suite**.
2. **11. AI Software Factory (60 Features · 8 Product Modules · P0–P3 Priorities)**:
   - Complete catalog of all **60 numbered Software Factory features** organized across 8 modules (`01 Command Center` through `08 Marketplace & Admin`) and 4 implementation priority tiers (`P0`–`P3`).
   - **Flagship 11-Stage Self-Directed Project Builder**: Turns a high-level business prompt into a complete SaaS business while enforcing preview approval before production deployment.
   - **8 Domain Product & Business Creation Factories (`#6–#13`)**: App Factory, Website Factory, Blog Factory, Funnel Factory, E-commerce Factory, Business Factory, Automation Factory, and AI Agent Factory.
   - **Build Quality Score (`#60`)**: 6-pillar automated rubric (Completeness, Functionality, Testing, Security, Accessibility, Performance).
3. **12. Advanced Engineering Labs (5 Enterprise Suites · Agents `#41–#50`)**:
   - **Suite 01 · Autonomous Red-Team & Chaos Engineering Lab**: 6 OWASP adversarial probes (SQLi, XSS, JWT `"alg: none"`, mass-assignment, SSRF, secret exfiltration) + `src/lib/security-guard.ts` auto-commit + 4 Chaos Fault-Injection scenarios with 5-phase circuit-breaker timelines.
   - **Suite 02 · Multi-Model Consensus & Cost/Latency Frontier Arena**: 3-model code review quorum (`kimi-k2.7-code`, `deepseek-v4.1-flash`, `glm-5.3-flash`) arbitrated by `qwen3-coder-next` + 50-agent Pareto Frontier Router.
   - **Suite 03 · Visual ER Architecture & Reverse-Engineering Studio**: Interactive Entity-Relationship graph & Drizzle/SQL migration workbench (`src/db/migrations/0002_er_workbench.sql`) + OpenAPI 3.1 / legacy GitHub repo ingestion.
   - **Suite 04 · Time-Travel Debugger & Side-by-Side Checkpoint Diff**: Step-by-step Wave 1–5 DAG scrubber, forensic prompt/response inspector, intermediate wave branch forking, and side-by-side checkpoint diff matrix.
   - **Suite 05 · Server4Agent MCP Self-Healing Loop & Autonomous A/B Optimizer**: Post-deploy runtime exception interceptor (`https://mcp.server4agent.com`) with automated hotfix branch patching and 3-stage canary rollouts (`10% -> 50% -> 100%`), plus a 10,000-visitor cohort A/B experiment simulator with 1-click promotion into `src/app/page.tsx`.
4. **2. New Project (`03 Build Studio`)**: Prompt planner, project type selector, and Quick (`<180s`) vs Standard vs Advanced profile selector.
5. **3. Build Workspace (`04 Workflow & DAG`)**: Interactive **D3.js Force-Directed DAG Task Graph** with zoom/pan/drag, critical-path highlighting, live file lock matrix, and an embedded **sandboxed preview of the generated app**.
6. **4. Agent Control Center (`02 Agent Intelligence`)**: Per-agent model routing, system prompt editor, timeout controls, session task telemetry, and the interactive **Auto (`auto`) Meta-Router Workbench**.
7. **5. Model Settings (`Ollama Cloud Models`)**: Live connection tester and multi-model benchmark runner against `https://ollama.com` (`glm-5.3-flash`, `kimi-k2.7-code`, `qwen3-coder-next`, `deepseek-v4.1-flash`, `gemma4:31b`, `deepseek-r1:32b`, `qwen2.5-coder:32b`).
8. **6. Build History (`Checkpoints`)**: Checkpoint creation, retention controls, and rollback recovery.
9. **7. Project Files (`05 Code Editor`)**: Single-owner file lock inspector, AST diff summary, controlled patch simulator, JSON bundle export, and a split-pane **sandboxed preview of the generated app**.
10. **8. Test Results (`05 Verification Lab`)**: 11-point verification gate runner, controlled fault injector, and automated repair loop (`review-repair-agent`).
11. **9. Deployment Settings (`06 Deployment Center`)**: Gated preview publication of a finished build to its own **Cloudflare Worker** via `POST /api/deploy`, returning the live `*.workers.dev` URL, using the server-side `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Cloudflare Workers is the only wired target; every other provider path has been removed. The publish builds the checkpoint's `src/app/page.tsx` into a browser app (`lib/forgepilot/preview-build.ts`: TypeScript/JSX transpiled to CommonJS modules, inlined React runtime, fixed utility stylesheet), so the preview URL runs the product instead of listing its source. The React runtime is bundled offline by `scripts/build-preview-runtime.mjs` into `lib/forgepilot/preview-runtime.generated.ts`; rerun it after upgrading React. Publishing also waits for client approval: create a review link under **Deployment → 4. Client review link**, send `/review/<token>` to the client, and wait for them to approve that exact checkpoint. The link freezes the shared build and shows a sandboxed, read-only preview with comments and an approve button. Creating a new link or revoking it closes the old approval, and an edited build needs a fresh approval. Only the token hash is stored; the full URL is shown once when the link is created. Below the publish gate, **Deployment → 3. Custom web address & HTTPS** connects a domain or subdomain the user owns to the published Worker. ForgePilot adds the domain's zone to the Cloudflare account, shows the Cloudflare name servers to set at the registrar when the zone is still pending, attaches the Worker custom domain once the zone is active, and confirms the active HTTPS certificate before marking the address live. Up to five addresses can be connected per app. Each Cloudflare zone is owned by the workspace that added it, so another workspace cannot attach an app to the same zone. Disconnecting removes the Cloudflare route. When the last address for a zone is disconnected, ForgePilot also deletes that zone from the Cloudflare account and tells the user to change the name servers back at their registrar.

   **Interactive preview.** The panel (`components/forgepilot/InteractiveProjectPreview.tsx` → `PreviewFrame.tsx`) no longer draws stand-in records: it fetches `GET /api/preview/app?project=<id>`, which compiles the saved checkpoint into one self-contained document, and mounts it with `srcDoc` in a frame carrying `sandbox="allow-scripts allow-forms allow-modals"` and **no** `allow-same-origin`. Because the stylesheet and script are inlined the frame requests nothing, and its origin is opaque: the generated app cannot read this workspace's session cookie, storage or page. No second site is involved, so there is no sandbox host to configure or deploy.
12. **10. Account Settings (`08 Admin & Readiness`)**: 10-phase architectural readiness report and workspace isolation boundaries.

---

## 3. Repository Structure

```text
├── app/
│   ├── api/
│   │   ├── deploy/route.ts       # Cloudflare Workers production gate (token verify + handoff)
│   │   ├── e2e-build/route.ts    # 5-stage Full-Stack E2E multi-model build runner endpoint
│   │   ├── ollama/route.ts       # Server-side Ollama Cloud SDK adapter & multi-model benchmark API
│   │   └── projects/route.ts     # Durable project, checkpoint, and 50-agent state persistence API
│   ├── globals.css               # Tailwind CSS v4 global stylesheet
│   ├── layout.tsx                # Root application layout & metadata
│   └── page.tsx                  # Primary 12-screen ForgePilot platform shell
├── components/forgepilot/
│   ├── AdvancedEngineeringLabsView.tsx # View 12: 55-Agent Census + 5 Advanced Autonomous Engineering Suites
│   ├── AgentsAndModelsView.tsx         # Views 4 & 5: Agent Control Center, Auto Router & Ollama Cloud Settings
│   ├── BuildWorkspaceView.tsx          # View 3: Live DAG execution workspace & preview toggle
│   ├── DagForceDirectedGraph.tsx       # Interactive D3.js Force-Directed DAG Task Graph & Node Inspector
│   ├── DashboardAndNewProjectView.tsx  # Views 1 & 2: 01 Command Center, Recharts Trends, Performance Table, Quick Tasks FAB
│   ├── FilesAndTestsView.tsx           # Views 7 & 8: Live Code Editor, Ownership Locks & 11-Gate Verification Lab
│   ├── HistoryDeployAccountView.tsx    # Views 6, 9 & 10: Checkpoints, Cloudflare Workers Deploy & Readiness Report
│   ├── InteractiveProjectPreview.tsx   # Preview panel: the saved checkpoint, sandboxed, with viewport sizes
│   ├── PreviewFrame.tsx                # Cross-site sandboxed iframe that runs the generated app
│   └── SoftwareFactoryView.tsx         # View 11: 60 Features, 8 Modules, 8 Factories & 11-Stage Self-Directed Builder
├── lib/forgepilot/
│   ├── advanced-labs.ts          # Pure logic for 55-Agent Census & all 5 Advanced Engineering Suites
│   ├── config.ts                 # 50 Named Persistent Agents (#1–#50), Auto Router, and Ollama Cloud model catalog
│   ├── e2e-runner.ts             # 5-stage Full-Stack E2E orchestrator (Auto Router -> Ollama Waves 1–4 -> Repair -> Score)
│   ├── engine.ts                 # Core DAG planner, file ownership merge, 11-gate verification, Quick Tasks batch runner
│   ├── engine.test.ts            # 15-suite Node.js unit & integration test harness (node:test)
│   ├── ollama-client.ts          # Official Ollama Cloud SDK wrapper (https://ollama.com)
│   ├── run-e2e-build.ts          # CLI runner for Full-Stack E2E verification
│   ├── software-factory.ts       # 60 Software Factory features, 8 domain factories, 11-stage Self-Directed Builder
│   ├── test-ollama.ts            # CLI multi-model connectivity & benchmark tester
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
| `CLOUDFLARE_API_TOKEN` | *(Server-side secret)* | Cloudflare API token (Workers Scripts: Edit; for custom web addresses also Zone: Read, Zone: Edit and SSL and Certificates: Read); verified by `/api/deploy` before any promotion |
| `CLOUDFLARE_ACCOUNT_ID` | *(Account id)* | Cloudflare account the build previews publish into (required by `/api/deploy`) |
| `FORGEPILOT_MAX_CONCURRENCY` | `6` (max `16`) | Concurrent DAG agent execution slots |
| `FORGEPILOT_FAST_BUILD_TARGET_SECONDS` | `180` | Quick-Build SLA target in seconds |
| `TURNSTILE_SITE_KEY` | *(Public)* | Cloudflare Turnstile site key for signup, resend-verification and forgot-password |
| `TURNSTILE_SECRET_KEY` | *(Worker secret)* | Cloudflare Turnstile secret used to validate tokens; required in production |
| `ACCOUNT_MAIL_HOURLY_CAP` | `60` | Maximum account emails sent per hour before sends pause |

---

## 5. Local Development & Verification Commands

```bash
# 1. Install dependencies
npm install

# 2. Run the 15-suite unit & architectural test harness
npx --yes tsx --test lib/forgepilot/engine.test.ts

# 3. Execute a live 5-stage Full-Stack E2E Build via CLI
npx --yes tsx lib/forgepilot/run-e2e-build.ts

# 4. Run ESLint verification
npm run lint

# 5. Build production bundle (next build, then the Workers bundle via postbuild)
npm run build

# Build only the Cloudflare Worker output (.open-next/worker.js)
npm run build:worker

# 6. Start the development server on http://localhost:3000
npm run dev
```

---

## 6. Deploying to Cloudflare Workers

Cloudflare Pages only serves a static Next.js export, so this app deploys as a Worker via
`@opennextjs/cloudflare`. `wrangler.jsonc` holds the bindings; `open-next.config.ts` the adapter config.

```bash
# Build and run the Worker locally on http://localhost:8787
npm run preview

# Deploy (needs CLOUDFLARE_API_TOKEN in the environment)
npm run deploy
```

Workers have no writable filesystem, so the SQLite fallback is unavailable there: `DATABASE_URL`
must be set, pointing at hosted Postgres (use the Supabase pooler with `?sslmode=require`).
Set it as a **Worker runtime secret** for the `multi-agent1` production Worker, not only as a Cloudflare build/deployment variable. For CLI deployments, set the secret on the same account and Worker with `npx wrangler secret put DATABASE_URL` before deploying. Keep database credentials out of plaintext `vars` and build logs.

After deploying a code change, check `https://<worker-host>/api/health`. `databaseUrlConfigured: false` means the runtime binding is missing; `databaseUrlConfigured: true` and `database: "postgres"` means the binding is visible and a degraded status indicates a database connection issue. The current health diagnostic is only present in deployments containing the latest database-binding fix.

The deployed Worker also runs a Cron Trigger every 15 minutes (`triggers.crons` in
`wrangler.jsonc`). It dispatches the verify workflow, so the periodic sandbox refresh does
not depend on GitHub's scheduler, which drops scheduled runs under load. The same cron
also deletes unverified accounts older than 7 days, together with each empty personal
workspace, in bounded batches. Client review links are stored in `project_review_links`
and their comments in `project_review_comments`; custom web addresses are stored in
`project_domains` and their zone owners in `domain_zones`. Deleting a workspace or account
removes all of these. `/api/health` reports the last cleanup in
`unverifiedAccountCleanup` and adds a warning when it has never recorded a run, failed or
last ran more than 30 minutes ago.
Keep `GITHUB_ACTIONS_TOKEN` set as a Worker secret: the cron and the save path both use it.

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
`customer.subscription.created`, `customer.subscription.updated`,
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

Signup, verification resend and forgot-password use Cloudflare Turnstile when `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` are set; public production hosts refuse these email actions when the secret is missing, while local loopback requests skip the check. Account mail (verification, password reset and invites) also stops at a global hourly cap (`ACCOUNT_MAIL_HOURLY_CAP`, default 60) and a six-per-hour ceiling per address; when the cap is full, signup is turned away before the account is made and existing links stay valid.

Account security and team basics live in the Account page. **Two-step sign-in** adds an
authenticator-app code (TOTP) after the password and shows ten single-use recovery codes once;
turning it off asks for the password again. **Team** lists members, lets an owner or admin
invite an email as admin, member or viewer, shows pending invites and lets them revoke an
invite. Invite links expire after 7 days and are mailed through Resend when it is set up; the
invite reply also includes the link so it can be copied when mail is off. The person who
accepts must sign in with the invited email address. Accounts that belong to more than one
workspace can switch the active workspace from the Team section.
