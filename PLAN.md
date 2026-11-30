# ForgePilot — Professional Dashboard & Production Hardening

## Goal and users

ForgePilot is an AI software factory: a 50-agent roster turns a prompt into a planned,
generated and verified codebase. The people using it are solo founders and small
engineering leads running several builds at once.

This work makes the command center the operational heart of the product: one screen that
tells you whether the factory is healthy, which build needs attention, and what to do next.
"Working" means a real database holds the platform state, the API validates it, the UI reads
and writes through that API, and every failure is visible and recoverable.

**Design brief.** For the build operator watching a fleet of agent runs. The dashboard's one
job: *show fleet health and the next action*. Mood: precise, industrial, calm. Direction:
industrial editorial — warm paper canvas, ink sidebar, a single molten accent, mono numerals,
hairline rules. Memorable moment: the SLA meters and the "live forge rail" accent line that
ties the sidebar, KPI band and active build together.

## Scope

In scope (Phase 1, this run):
- Design tokens, self-hosted Inter + JetBrains Mono, and a new application shell with grouped
  navigation, a real mobile drawer, breadcrumb, and live save status.
- Rebuilt command center: KPI band with SLA meters, build-activity chart, active-build panel
  with real progress, recent builds table, fleet readiness, efficiency table.
- Durable state in SQLite (`node:sqlite`) with schema migrations, transactional writes,
  first-run seeding, and payload validation on the server.
- Honest loading skeleton, load-failure screen with retry, and save-failure feedback.

Out of scope for now: redesigning the other ten screens beyond shared tokens, accounts/auth,
hosted Postgres, billing, and CI deployment. Demo projects stay as first-run seed data.

## Architecture

- **Next.js 15 App Router + React 19 + TypeScript** — existing stack; client shell, server API.
- **Tailwind CSS v4** — tokens defined once in `app/globals.css` via `@theme`; no one-off hex.
- **`next/font/local`** — Inter (text) and JetBrains Mono (data) served from the app, no
  third-party font CDN.
- **SQLite through `node:sqlite`** — real relational store with no native dependency.
  Tables: `projects(id, name, status, profile, updated_at, data)`, `agents(id, data)`,
  `settings(key, value)`, `meta(key, value)` with `PRAGMA user_version` migrations.
  Path: `FORGEPILOT_DB_PATH` or `data/forgepilot.db` (falls back to the OS temp dir when the
  project directory is read-only, as on serverless hosts).
- **API** — `GET /api/projects` returns the state; `POST /api/projects` validates and replaces
  it in one transaction. Invalid payloads return `400` with issue details; storage failures
  return `503`. No state file on disk any more.
- **Rules ownership** — name/prompt/form validation stays in the client form; shape,
  uniqueness, enum and size rules are enforced again server-side (never trusted from the UI).
- **Routes** — single-page shell with a tab route state; API route handlers as above.
- **Secrets** — `OLLAMA_API_KEY`, `DEPLOYMENT_PROVIDER_TOKEN` stay server-side, read from env.

## Risks and assumptions

- SQLite on a serverless host is ephemeral; Phase 4 moves to hosted Postgres using
  `DATABASE_URL`. The store interface is already isolated behind `lib/forgepilot/store.ts`.
- Seed data (`createInitialProjects`) is realistic sample content, not live customer data. It is
  inserted only when the database is empty and the UI still has an empty state.
- No authentication exists yet; every visitor sees the same workspace. Phase 3 adds accounts.
- Assumed: the product stays light-theme only until it has a theme toggle; tokens are ready
  for a dark set.

## Phase 1: Production-grade command center

Goal: a credible, fast, accessible dashboard backed by a validated SQLite API.

- [ ] Design tokens, self-hosted fonts, root layout metadata.
- [ ] Application shell with grouped navigation, mobile drawer and save status.
- [ ] Rebuilt command center with KPI band, activity chart, active build and recent builds.
- [ ] SQLite store with migrations, transactions and seed-on-empty.
- [ ] Server-side payload validation and hardened `/api/projects`.
- [ ] Loading skeleton, load-error retry, save-failure feedback, empty workspace state.
- [ ] Verified with engine tests, production build, API round-trip and browser checks.

Acceptance: opening the app shows a coherent, responsive command center; creating or changing a
build persists to SQLite (survives a server restart); stopping the API surfaces a retryable error
instead of silent data loss.

## Phase 2: Consistency across the remaining screens

Goal: every operational screen matches the command center's quality.
- [ ] Apply the shared card/table/button language to workspace, agents, models, files, tests,
      history, deployment, factory and labs screens.
- [ ] Empty, loading and error states on each screen.
- Acceptance: no screen shows the old ad-hoc styling; all states checked in the browser.

## Phase 3: Accounts and workspace isolation

Goal: each team's builds, agents and settings are private.
- [ ] Authentication and session, workspace membership, role-checked mutations.
- [ ] Row-level scoping in the store and audit log of changes.
- Acceptance: a second account cannot read the first account's projects.

## Phase 4: Hosted database and deployment

Goal: state survives deploys and scales beyond one instance.
- [ ] Postgres adapter behind the same store interface, migrations, backups and env setup.
- [ ] Health endpoint, structured logging, error monitoring; deploy preview verified.
- Acceptance: data written in production preview persists across a redeploy.
