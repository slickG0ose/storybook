# Client lint covers TypeScript files — task plan

> Spec: [spec.md](spec.md)
> Status: Done in one PR (2026-11-28)

### Task 1 — Lint TS/TSX in the client

**Zone:** client (tooling)
**Status:** Done (2026-11-28)

**Files:** `client/eslint.config.js`, `client/package.json`, `package-lock.json`, `client/src/lib/serverStatus.ts`, `client/src/pages/BookDetail.tsx`

**Done when:** `cd client && npm run lint` lints all 131 files with 0 errors, a probe file with a conditional hook and a missing effect dependency fails lint, and `npm test`, `npx tsc --noEmit` and `npm run build` pass.

### Deferred

- Work through the 41 warnings (`react-hooks/refs`, `set-state-in-effect`, `purity`, `globals`, `react-refresh/only-export-components`) and raise each back to `error`.
- Switch to `typescript-eslint` once it supports TypeScript 7 as a stable peer.
