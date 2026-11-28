# Client lint covers TypeScript files

> Status: Draft, for owner review in the PR
> Last updated: 2026-11-28
> Backlog: [#129 — client npm run lint checks one file](https://github.com/slickG0ose/storybook/issues/129)

## Problem

`client/eslint.config.js` only matches `**/*.{js,jsx}`. The client is TypeScript, so `npm run lint` lints one file (the config itself) and the "Client tests" required check passes without having run `react-hooks` on any component.

## Size-gate triggers

- **New dependency:** `@babel/eslint-parser` and its peer `@babel/core` (client devDependencies).
- **Open design question:** which parser reads the TS files. Decided below.

## Decision: Babel's parser, not typescript-eslint

#129 assumed `typescript-eslint`. It cannot install here today:

- Every `typescript-eslint` release (latest 8.74.0, and its canaries) declares `typescript >=4.8.4 <6.1.0` as a required peer. The client and server are on `typescript ^7.0.2`, so `npm install` fails with ERESOLVE.
- Forcing it past the peer check would not help. TypeScript 7's package exposes no compiler API at its main entry (`lib/version.cjs` only), and `@typescript-eslint/typescript-estree` calls `require('typescript')` to parse.
- `typescript-eslint` ships an experimental "tsgo" backend, but it needs a TypeScript **7.1** pre-release aliased as `@typescript/native`. Pinning a pre-release compiler for lint is a worse trade than the one below.
- A second, lint-only TypeScript 6 copy cannot be scoped to the lint packages with npm workspaces: `overrides` does not apply to the peer, and a root-level TS 6 would also become the compiler that `e2e` resolves.

`@babel/eslint-parser` (with `parserOpts.plugins: ['typescript', 'jsx']`) parses TS/TSX syntax with no TypeScript dependency. The rules #129 cares about (`react-hooks`, `react-refresh`, ESLint core) need syntax and scope, not types. `no-undef` and `no-unused-vars` are off for TS files: `tsc --noEmit` (strict, `noUnusedLocals`) already gates both, and without types they misread type-only names.

**Revisit when** `typescript-eslint` supports TypeScript 7 as a stable peer. Swapping the parser is a one-block change in the config and would add type-aware rules.

## Rule levels

- `react-hooks/rules-of-hooks`: error (0 findings).
- `react-hooks/exhaustive-deps`: raised from the preset's `warn` to `error` for all files, because a warning does not fail CI. 1 finding, in `BookDetail.tsx`, disabled on that line with the reason (the missing `fetchBook` reads only deps already listed).
- `no-useless-assignment`: 1 real finding in `lib/serverStatus.ts`, fixed.
- Warn for now, so they print on every run but do not gate (41 findings in code written before linting): `react-hooks/refs` (20), `react-hooks/set-state-in-effect` (7), `react-hooks/purity` (2), `react-hooks/globals` (2, both in tests), `react-refresh/only-export-components` (10, context files exporting their `useX` hook). These are React Compiler readiness and dev-only fast-refresh rules; fixing them means reworking `useNarration`, `AuthContext`, `BookSpread` and others, which is out of scope for a config change.
- Every other rule in the presets stays at its preset level.

Deferred: work through the 41 warnings and raise each rule back to `error`. Not yet filed as an issue.
