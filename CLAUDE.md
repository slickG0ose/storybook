# CLAUDE.md

Guidance for Claude Code sessions working in StoryBook Storefront.

## Project

AI-powered children's book store. React + Express + Claude API. Working storefront with creation workflow being built out. Demo-grade product concept.

**Current focus:** [GitHub Issues](https://github.com/slickG0ose/storybook/issues), grouped by milestone. `docs/backlog.md` is a read-only archive of the pre-migration backlog — don't add items there.

## Layout

| Directory | Stack | Conventions |
|-----------|-------|-------------|
| `client/` | React 19, Vite 8, Tailwind 4, TS | [docs/conventions/client.md](docs/conventions/client.md) |
| `server/` | Express 4, TS, Anthropic SDK | [docs/conventions/server.md](docs/conventions/server.md) |
| `shared/` | Zod schemas, source-only workspace package | [docs/conventions/server.md](docs/conventions/server.md) §wire-shapes |
| `e2e/` | Playwright, TS | [docs/conventions/testing.md](docs/conventions/testing.md) |
| `docs/` | Backlog archive, research notes, conventions | — |

The conventions docs are the source of truth for stack details and patterns; read the one for the zone you're touching. For anything that crosses zones (which page calls which route, what a `@storybook/shared` change touches), read [docs/conventions/call-graph.md](docs/conventions/call-graph.md) before grepping.

Where specific topics live:

- **Spend gates, registration allowlist, admin bootstrap, email normalisation** → `docs/conventions/server.md`
- **Illustration storage, signed media links, R2** → `docs/conventions/data.md` §Illustration storage
- **CI jobs, merge ruleset, deploy** → [docs/conventions/ci.md](docs/conventions/ci.md)

## Branching

Trunk-based off `master`. Short-lived branches, squash-merge PRs. Don't `git commit` on `master`: `.claude/hooks/guard-bash.sh` blocks it, and the ruleset rejects the push anyway.

Branch names are `<type>/<kebab-descriptor>`, with conventional-commit types: `feat/`, `fix/`, `chore/`, `docs/`, `test/`, `refactor/`. Example: `fix/cart-session-leak`. Agent worktree branches add `agent/` in front (`agent/feat/...`); `/start-task` does this for you.

## Build, run, test

```bash
npm run dev                          # client (:5173) + server (:3001)
npm test                             # harness suite (repo root)
cd server && npm test                # Vitest + Supertest
cd client && npm test                # Vitest + RTL
cd e2e && npm test                   # Playwright
```

Local DB is Prisma + SQLite; snapshot/seed/restore conventions are in [docs/conventions/data.md](docs/conventions/data.md). `db:hydrate` is upsert-only and safe; `db:reset` is destructive and needs user confirmation.

## CI

Every PR runs four required checks (harness, server, client, E2E) from `.github/workflows/pr-ci.yml`; a red PR can't merge. The ruleset pins checks by **job name**, so renaming a job without updating the ruleset blocks every PR. Details, the ruleset, and known drift: [docs/conventions/ci.md](docs/conventions/ci.md).

## Server invariants worth keeping in mind

- **Every paid route needs `requireAuth` → `rateLimit(PAID_RATE_LIMITS.<kind>)` → `spendGate(kind)`, plus a `recordUsage()` call on success.** Gating without recording lets spend run away past the monthly ceiling. Full rules and env vars: `docs/conventions/server.md` §Spend gates.
- **Emails are normalised (trim + lowercase) on every write and lookup**, even though prod uses `citext`. Tests opt addresses in with `allowEmail()`, never a bypass flag.

## How work flows (hybrid harness)

Non-trivial work goes architect → developer → reviewer:

| Role | Dispatched via | Produces |
|------|----------------|----------|
| **architect** | `@architect` Agent call (re-dispatch to revise) | `.code-captain/specs/<slug>/spec.md` and `tasks.md` (3–12 ordered tasks) |
| **developer** | `/execute-task <slug> <task>` (preferred) or `@developer` | Code changes, tests run, `Status: Done` per task |
| **reviewer** | Automatically by `/ship` (read-only, pre-merge) | Findings report — never fixes |

`/execute-task` refuses to run without an approved `tasks.md`, so don't route around the spec by prompting the developer directly for chain-sized work.

### When the chain is required

The gate is **risk, not file count**. Use the chain when any of these hold:

- **Data shape change** — Prisma schema, Zod wire shapes in `@storybook/shared`, seed data shape
- **New dependency** in any `package.json`
- **Touches a guardrail** (below)
- **Open design question** — more than one reasonable approach and the choice is costly to undo. If you can state the approach in two sentences and nobody would argue, it isn't open.
- **Work that will outlive the session** — an unattended multi-task chain; `tasks.md` is what lets it resume.

Everything else is edited inline in the main session, whatever its size: state the plan in a few lines first, and use `@developer` only to parallelise or to keep a long job out of context. The Done criteria and `/ship`'s review still apply. If a "small" fix turns out to hit a trigger, stop and route it through the chain from there.

The reviewer's mechanical checks use the project skills in `.claude/skills/` (`dark-mode-parity-check`, `wire-shape-check`, `adr-tracking-check`). Record the plan/spec link and agent ownership in the PR body; `/ship` drafts it.

## Done criteria

A feature is done only when all of these hold:

1. Relevant tests pass (server + client, and e2e if a user-facing flow changed).
2. UI changes are verified in a browser in **both** light and dark mode.
3. No TypeScript errors.
4. If seed data shape changed, the seed loads cleanly.

For #2, a Playwright spec using `forEachTheme` / `expectNoHorizontalOverflow` / `expectTapTargets` (`e2e/tests/mobile/_helpers.ts`) covers the **correctness** half (ADR-009). The **aesthetic** half still needs a human look; say which half a spec claims.

## Guardrails

Confirm with the user before:

- Dropping or replacing `dev.db` (use the `db:reset` flow; the guard hook blocks `rm`)
- Changing seed data shape (breaks existing carts/orders)
- Swapping the Claude model or upgrading SDK major versions
- Adding new paid external APIs (image generation, payments)
- Auth or session changes (the UUID session model is load-bearing)
- Deleting tests rather than fixing them

Safe without asking: UI tweaks, new components, additive routes, new tests, refactoring within a file, dependencies that fit the existing stack (still subject to the chain trigger above).

## Pointers

- **Conventions:** `docs/conventions/{server,client,testing,data,ci,call-graph}.md`; `harness-resolution.md` is an auto-generated snapshot of how `.claude/` resolves
- **Agents:** `.claude/agents/{architect,developer,reviewer}.md`
- **Commands:** `.claude/commands/{start-task,execute-task,ship,create-adr}.md`
- **Decisions (ADRs):** `.code-captain/product/decisions.md`
- **Codebase map:** `AGENTS.md`, `.code-captain/docs/`
- **Research:** `docs/marketing-research.md`, `docs/print-publishing-research.md`
