# @plitzi/nexus

A type-safe state store with a framework-agnostic core and React / Vue / Next bindings: subscribe to dot-notation
paths, re-render only when that value changes. It is the store Plitzi's SDK, builder and dev tools run on, and an
open-source package of its own (Apache-2.0, website in `website/`). This file is for any agent working here (Claude
Code, OpenCode, Codex…); `CLAUDE.md` only imports it. The public API is documented in `README.md`.

## Where this repo sits

Plitzi is five repos, siblings in one parent folder; the map is in `plitzi-workspace/AGENTS.md` § What Plitzi is.
nexus is consumed by `plitzi-workspace` (apps/sdk, apps/builder, sdk-shared, sdk-elements, sdk-dev-tools, sdk-auth)
and by `plitzi-sdk-server`, from npm — or, while an unpublished change is tried, through a Yarn `portal:../nexus` in
their `resolutions` (check, never assume). With a portal they read this repo's `dist`, so rebuild after any change.

## How we work

Owned by `plitzi-workspace/AGENTS.md` § How we work (read it when you can); in a line each:

- Talk to the maintainer in **Spanish**; code, comments, docs and commits in **English**. Report failures and skipped steps
  as they are.
- **Quality and zero tech debt first**; type-safe (no `any`/`as` without a reason in a comment); **one source of
  truth**; no legacy shims unless asked.
- **Nothing silent**: misuse warns or throws in dev with the fix in the message; never fail quietly.
- **The core stays generic**: no Plitzi-specific behaviour here — a need of the SDK is solved as a general feature or
  in the consumer.
- Shared working tree: never `git stash`/`checkout --`/`restore`/`reset --hard`/`clean`; temp scripts outside the
  repo. **Confirm before deleting** anything not agreed — every export is public API.
- Commit/push/publish only when asked; **the maintainer publishes**. No sub-agents unless the maintainer authorizes them.

## Commands

```bash
yarn test              # vitest run (unit, jsdom)
yarn test:coverage     # keep coverage high (~97% statements); new code comes with its tests
yarn typecheck         # tsc -p tsconfig.app.json --noEmit (tests included)
yarn lint              # eslint ./src
yarn build:dev         # vite build + scripts/generate-exports.mjs (the exports map is generated from dist)
yarn build:prod
cd website && npm run bench        # store benchmark vs Zustand/Jotai/Valtio/Redux… (CLI)
cd website && npm run check:docs   # the website's code samples against the real API
```

## Layout

- `src/` root = the **agnostic core** (zero React): `createStore/`, `async/`, `derived/`, `entities/`, `middleware/`,
  `history/`, `helpers/`, `rsc/`, `advanced/`, `types/`, `env.ts`.
- `src/react/` → `@plitzi/nexus/react`, `src/vue/` → `/vue`, `src/next/` → `/next`. Bindings never leak into a core
  barrel.
- A feature folder has its factory at its root and its hooks in `feature/hooks/` (tests beside what they test).
- Middlewares are named `*Middleware` and the file is named after its export (`persistMiddleware.ts`). `cascade` is a
  decorator, not a middleware. Interception (`beforeChange`, `CANCEL`) is only through middleware — no imperative
  `store.intercept`.
- `examples/` (react, next, astro-6/7, vue, svelte) and `docs/integrations/` are reference code for consumers.

## Rules that go wrong most

- **Hot paths stay free when nothing observes.** Change listeners, interceptors and wakes are guarded by a length
  check; notification loops are indexed `for` loops with the length cached (a `forEach` once doubled the `hot` bench;
  on Node 24 it measures the same, but the loops stay as they are). Run the benchmark before and after any change to
  `createStore/` and say the numbers. CI holds it too: a pull request against its base, a push to main and a release
  against the version npm has. `.github/workflows/bench.yml` measures nexus's cases in turns — the base, then the
  head —, judges each by the median of its turns' head ÷ base, measures again in four more turns what that finds
  slower, and fails only what all seven find slower past a case's tolerance (`website/src/components/Benchmark/bench/
  tolerances.json`, twice its measured noise) — tightened when a case steadies, never loosened to let a change through.
  The same job builds both sides and holds each public entry's compressed size (`node scripts/entrySizes.mjs`, compared
  by `scripts/entrySizesCompare.mjs`): past the larger of 5% and 512 B of gzip it fails — a module pulled into a barrel
  by accident is kilobytes at once.
- **The core's tests run in Node, the bindings' in jsdom** (`vite.config.ts`, two projects): a core test that needs
  `window` is named in `DOM_TESTS`, never the whole suite moved back.
- **`getState()` never returns the live object.** Single-segment writes mutate in place because every snapshot is a
  clone; multi-segment writes stay immutable with structural sharing. Do not break either side of that invariant.
- **The codegen writer (`new Function`) has a recursive fallback** for CSP without `unsafe-eval`; tests cover both and
  injection. Numeric segments (array indexes) always take the recursive, array-preserving writer.
- **Who is woken, and in what order, is held by a reference** (`src/createStore/againstReference.test.ts`): random
  programs with fixed seeds on the store and on the same rules written the slow way. A change to `createStore/` that is
  only about speed passes it untouched; one that means to change the wakes changes the reference with it, and the
  CHANGELOG says so. For a larger change, raise the number of programs while working on it.
- **Unsubscribing during a notification must not skip a sibling** (`Subscribers` tombstones, then compacts).
- **A frame or an allocation per write is paid by every write.** `Subscribers.tell` and `PathTrie.walkChanged` take what
  they pass on as an argument, not in a closure, and `setState` calls them itself: each frame between it and a listener
  is that much less a listener can write from inside another's (`src/abuse.test.ts`).
- **`setState` has one ending**, which a write to a key and one to a nested path both run into. V8 counts a call by how
  far into the function it leaves: with a `return` halfway, the commonest write was optimised after nearly three times
  the calls, and the gate's short cases (`wide`) measured 60% slower on CI while the long ones (`churn`) did not move.
- **Paths are woken in the order they were subscribed to**, whatever the tree's; a path is looked up as its turn comes,
  since a listener told before it may have dropped it or subscribed below.
- **`isDev` comes from `src/env.ts`** (the replaceable `process.env.NODE_ENV` first, the guard in the `catch`) — never
  `import.meta.env`, never `typeof process` in front. Dev-only behaviour disappears in consumers' production builds
  (Plitzi's CI builds prod), so test both modes.
- **Contexts are shared across copies** (`src/react/sharedContext.ts`, `Symbol.for('@plitzi/nexus.contexts.v1')`): an
  app and a plugin built apart each bundle nexus and must see the same providers. A new context goes through it.
- **A `StoreProvider` without `inherit` is isolated**; overriding one key is `inherit="live"`, a diverging draft is
  `'snapshot'`.
- Middlewares do not cascade to child stores (persist would re-hydrate every child, history would record N times).
- For large maps edited per item, `createEntityStore` (O(1), per-id wakes), not `setState('items.<id>…')`.
- **Build:** `formats: ['es']` only (a CJS pass overwrote the `.mjs`); only `index.*` files are entries, so a new
  public subpath is a folder with an `index.ts`, with named re-exports (`export *` alone is tree-shaken away under
  `sideEffects: false`). `dist` is emptied only in production builds — after moving files, `rm -rf dist` before
  `build:dev`.

## Finishing a change

Every change to nexus comes with:

1. Unit tests (edge cases included: abuse, re-entrancy, StrictMode, SSR where it applies).
2. The `plitzi-workspace` e2e that exercises it, covered or updated (nexus has no e2e of its own; they live in
   `plitzi-workspace/e2e`).
3. A `CHANGELOG.md` entry and the version bump in `package.json` (`vX.Y.Z` commits). Entries explain the behaviour
   change in prose — what was wrong or missing, what it does now, what covers it. The version's section is also what
   its GitHub release says: `ci.yml`'s last job writes it there once npm has the package (`scripts/releaseNotes.mjs`),
   and a tag whose version has no section publishes nothing.
4. `yarn typecheck`, `yarn lint`, `yarn test` green; `yarn build:dev` if a consumer reads the portal; README / website
   samples updated when the API changes (`npm run check:docs`).

## Code style

Same conventions as `plitzi-workspace` (`AGENTS.md` § Code Style there): Prettier 120 columns, single quotes, no
trailing commas, `arrowParens: avoid`; strict type-checked ESLint; `import type` for types; braces always; a blank
line after an `if` block and before `return`; comments only for a non-obvious WHY (the invariants above are exactly
those comments — keep them).
