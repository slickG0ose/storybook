import js from '@eslint/js'
import globals from 'globals'
import babelParser from '@babel/eslint-parser'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{js,jsx,ts,tsx}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      // A missing effect dependency is the bug class #129 exists to catch, so it gates CI
      // rather than printing a warning that nothing reads.
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  {
    // ESLint's own parser cannot read TypeScript (#129). typescript-eslint is the usual
    // answer, but every release so far needs the TypeScript 5–6 compiler API, and this
    // package is on TypeScript 7, which no longer ships one. Babel's parser reads TS/TSX
    // syntax without type information, which is all these rules need.
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: babelParser,
      parserOptions: {
        requireConfigFile: false,
        babelOptions: {
          babelrc: false,
          configFile: false,
          parserOpts: { plugins: ['typescript', 'jsx'] },
        },
      },
    },
    rules: {
      // tsc covers both (strict + noUnusedLocals), and without type information these
      // two misread type-only names.
      'no-undef': 'off',
      'no-unused-vars': 'off',
      // These fire on code that predates linting (30-odd places, mostly React Compiler
      // readiness and dev-only fast refresh, not runtime bugs). Warn, so they stay visible
      // on every run, until they are worked through. Every other react-hooks rule gates.
      'react-hooks/refs': 'warn',
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/purity': 'warn',
      'react-hooks/globals': 'warn',
      'react-refresh/only-export-components': 'warn',
    },
  },
])
