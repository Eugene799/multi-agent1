# ForgePilot — Standalone 16-Agent AI Coding Platform

ForgePilot is an independent, standalone multi-agent coding platform designed to coordinate up to 16 specialized AI engineering agents from a single prompt to build full-stack web applications, marketing websites, blogs, sales funnels, SaaS starters, AI applications, and business operations systems.

## Project Boundary & Isolation
ForgePilot is an independent software repository with its own architecture, configuration, durable state, and product identity. It has **zero** connection to or dependency on NEXUS FORGE.

## Core Architecture
1. **Prompt & Scope Planner**: Accepts a single natural-language specification, project type, and build profile (`Quick Build <180s`, `Standard Build`, `Advanced Build`).
2. **DAG Orchestrator & Task Planner**: Decomposes requests into a Directed Acyclic Graph (DAG) of tasks with explicit prerequisites, concurrency slots (up to 16), acceptance criteria, and file ownership boundaries.
3. **16 Specialized Agents**:
   - `product-planner` — Product Planner
   - `research-agent` — Research Agent
   - `software-architect` — Software Architect
   - `ui-ux-designer` — UI/UX Designer
   - `frontend-engineer` — Frontend Engineer
   - `backend-engineer` — Backend Engineer
   - `database-engineer` — Database Engineer
   - `ai-integration-agent` — AI Integration Agent
   - `authentication-agent` — Authentication Agent
   - `content-agent` — Content Agent
   - `seo-agent` — SEO Agent
   - `testing-agent` — Testing Agent
   - `security-agent` — Security Agent
   - `performance-agent` — Performance Agent
   - `devops-agent` — DevOps Agent
   - `review-repair-agent` — Review & Repair Agent
4. **Ollama Cloud Provider Adapter (`/api/ollama/*`)**: Server-side integration with `https://ollama.com/v1` using bearer authentication (`OLLAMA_API_KEY`). Keeps credentials strictly server-side, records latency and token usage metadata, and supports per-agent model routing.
5. **Code & File Merge Engine**: Generates structured project file trees, enforces path ownership per agent, detects conflicting edits, and merges compatible patches safely without exposing secrets in client files.
6. **11-Point Verification & Auto-Repair Pipeline**: Runs dependency checks, TypeScript validation, ESLint, production build checks, unit tests, route checks, API checks, database schema checks, secret scanning, security review, and responsive layout checks, with automated patch synthesis via the Review & Repair Agent.

## Environment Variables
See `.env.example` for full documentation:
- `OLLAMA_API_KEY`: Server-side API key for Ollama Cloud (`https://ollama.com/v1`).
- `OLLAMA_BASE_URL`: Defaults to `https://ollama.com/v1`.
- `FORGEPILOT_MAX_CONCURRENCY`: Configurable concurrent agent execution slots (default `6`, max `16`).
- `FORGEPILOT_FAST_BUILD_TARGET_SECONDS`: Fast-build SLA target in seconds (`180`).

## Development & Build Instructions
- **Install dependencies**: `npm install`
- **Run development server (port 3000)**: `npm run dev`
- **Run unit test suite**: `npx --yes tsx --test lib/forgepilot/engine.test.ts`
- **Run linter**: `npm run lint`
- **Production build**: `npm run build`

## Build Phases & Roadmap Checklist
- [x] Phase 0 — Independent repository, modular TypeScript foundation, central config
- [x] Phase 1 — Multi-Agent Platform UI (10 functional views with real state)
- [x] Phase 2 — Server-side Ollama Cloud integration (`https://ollama.com/v1`) and per-agent model routing
- [x] Phase 3 — 16-agent DAG task orchestration engine with concurrency control
- [x] Phase 4 — Coding engine, structured file generation, ownership locks, and conflict merge
- [x] Phase 5 — Under-180-second fast-build pipeline and benchmark runner (10 representative Quick Builds)
- [x] Phase 6 — 11-step testing, security scanning, and automatic repair pipeline
- [x] Phase 7 — Live application preview, downloadable source export, and gated deployment
- [x] Phase 8 — Persistent build history, project memory, checkpoints, and recovery
- [x] Phase 9 — Product readiness audit and deferred billing architecture
