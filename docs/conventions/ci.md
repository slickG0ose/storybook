# CI and merge protection

Moved out of `CLAUDE.md` on 2026-12-03. Reference material: read it when a PR is blocked, a check is renamed, or the ruleset is in question.

`.github/workflows/pr-ci.yml` runs on every PR. Four jobs — the three test jobs start together, E2E waits on two of them:

| Job | Covers |
|-----|--------|
| Harness tests | `guard-bash` hook behavior + the `.claude/` resolution snapshot |
| Server tests | Vitest + Supertest |
| Client tests | Vitest + RTL, plus typecheck, lint, and build |
| E2E | Playwright (uploads a report artifact on failure) |

Other workflows: `codeql.yml` (security scanning), `deploy-pages.yml` (client → GitHub Pages, on push to `master` touching `client/**`, `shared/**` or the lockfile, plus manual `workflow_dispatch`), `deploy.yml` (placeholder), `keep-warm.yml` (pings the Render server's `/api/health` every 10 min so the free instance doesn't sleep; best-effort, see its header, #207).

**All four jobs are required status checks** — a red PR cannot merge. `strict_required_status_checks_policy` is `false`, so a branch does **not** have to be rebased onto the latest `master` before merging.

The ruleset pins each check by its **job name**, so renaming a job in `pr-ci.yml` renames the check GitHub waits for. Rename one without updating the ruleset and every PR sits blocked on a check that will never report. The harness job was renamed in #66 (`Harness tests (.claude/ schema + references + hook behavior)` → `Harness tests (guard-bash behavior + resolution snapshot)`). **Re-read 2026-09-02: the pinned name did follow** — all four ruleset contexts match the four `name:` fields in `pr-ci.yml` exactly. Re-check with `gh api repos/slickG0ose/storybook/rulesets/16755005 --jq '.rules[]|select(.type=="required_status_checks").parameters.required_status_checks[].context'` against `grep -n '^    name:' .github/workflows/pr-ci.yml`.

Note the E2E job declares `needs: [server-tests, client-tests]`. When either dependency fails, E2E is *skipped* rather than failed — but the failing dependency is itself required, so a skipped E2E can never wave a PR through.

**Merge protection on `master` is a repository *ruleset* (`develop-policy`), not classic branch protection** — `gh api repos/.../branches/master/protection` returns 404 even though the branch is protected. Read it with `gh api repos/slickG0ose/storybook/rulesets`. It enforces: PR required, the four status checks above, no force-push, no deletion, Copilot review on push, and CodeQL gating at `errors` / `high_or_higher`.

One thing it deliberately does **not** enforce: **approving reviews** (`required_approving_review_count: 0`). GitHub forbids approving your own PR, so on a solo repo any non-zero value deadlocks every merge. Copilot review is the practical substitute.

**Drift watch (re-audited 2026-11-13, [#227](https://github.com/slickG0ose/storybook/issues/227), carried over from the closed #36):** both claims below are still live, and the window has widened.

- **Copilot review is configured but not firing.** The ruleset carries `copilot_code_review` with `review_on_push: true`, yet no PR since #65 (2026-06-11) has drawn one — none of the last 30 merged PRs (through #226) drew one — the only reviews are CodeQL's `github-advanced-security`. The stated substitute for approvals is not operating, so `required_approving_review_count: 0` currently means *no review gate at all*. This is a delivery failure, not a config gap: flipping settings will not fix it.
- **`allowed_merge_methods` is still `["merge", "squash", "rebase"]`.** Squash-only remains convention here, not enforcement, though nothing has landed as a merge commit since #54.

Correcting an earlier note: **reading the ruleset does not need admin.** `gh api repos/slickG0ose/storybook/rulesets` and `.../rulesets/16755005` both return in full with an ordinary token — only *writing* it does. Re-audit freely; the write is the part that waits on the owner.

Server deploy is Render, auto-deploying on push to `master` via `render.yaml`. Client CORS is locked to `CORS_ORIGIN` (set in the Blueprint); unset in production means every origin is allowed plus a startup warning. See [docs/deploy-spike-render.md](../../docs/deploy-spike-render.md).
