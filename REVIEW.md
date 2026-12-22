# Review instructions

Failure in LibreChat means: cross-tenant or auth/permission leaks, silent data loss or partial writes without rollback, stale multi-cache client state (`allConversations`, pinned, archive, search, drafts), unguarded concurrency or lifecycle races, broken `librechat.yaml` config compatibility, or adding business logic to legacy `/api` CJS wiring instead of `packages/api`. Those are always Important.

- Every claim about behavior needs an exact `file:line` reference verified against the current head.
- If a bug is part of a broader pattern (sibling callers, parallel entry points, secondary UI surfaces, missing schema fields), grep for siblings and report the pattern once so every case gets fixed together.
- When `client/src/data-provider` or `client/src/utils/drafts.ts` changes, verify multi-cache fan-out (including every page of `allConversations`), optimistic `onMutate`/`onError`/`onSettled` rollback, and cross-tab ownership/liveness guards.
- When `packages/api/src` or `packages/data-schemas/src` changes, verify Mongoose `.lean()` `ObjectId` comparisons, schema field definitions, error vs `null` contracts, and config schema defaults.
- Skip lockfiles, generated files, and formatting or lint rules already enforced by CI (`scripts/static-checks.mts`, ESLint, Prettier).
- Style, naming, and minor readability comments are a Nit. Report five of those at most.
- On re-review rounds, focus strictly on what changed since the previous reviewed head and any regressions introduced by those fixes.
