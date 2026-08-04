# Stage 4 — Pipeline Infrastructure Prep (gap closing for Stage 5)

**Status:** done (2026-08-04) — all sections A–G implemented, DoD checklist complete
**Depends on:** Stage 3 (orchestrator), progress protocol (already merged)
**Blocks:** Stage 5 (pipeline tasks), indirectly Stage 6 (scanner integration)

> Numbering note: the "stage 4 (progress protocol)" referenced by the stage-5
> plan header is already implemented and merged (throttled progress writes,
> watchdog reset on progress). This plan reuses the free slot for the
> infrastructure work discovered while auditing the code against the stage-5
> plan.

## Goal

Close every infrastructure gap that stage 5 would otherwise trip over, so that
stage 5 becomes purely "task types + executors + workflow builder" with no
detours into repos, adapters, or the Tasks domain internals. Also lay the three
small foundations stage 6 already relies on (path normalization, workflow
`archivePath`, Models repo lookups) so they don't force schema/API rework later.

No new task types and no executors in this stage — the queue keeps running
exactly as today.

## Why these gaps exist (audit findings)

1. `TaskRepo.createTasksBatch` accepts `dependsOnTaskIds` — ids of *existing*
   tasks. Tasks inside one batch get ids only after save, so the stage-5
   pipeline DAG (all edges between tasks of the same batch) **cannot be
   expressed** through the current API.
2. `FileSystemAdapter.moveFile` moves single files; its EXDEV fallback uses
   `copyFile` and would fail on a directory. `MOVE_TO_OUTPUT` moves a whole
   folder.
3. There is no recursive-remove helper (`deleteFile` is a bare `unlink`) and no
   free-space check anywhere — `CLEANUP_TEMP` and the stage-5 "check free space
   before extract AND move" requirement have nothing to call.
4. `CLEANUP_TEMP` must run when a workflow fails or is canceled, but
   `recomputeWorkflowStatus` only writes the derived status, and
   `cancelWorkflow` cancels **all** active tasks — a cleanup task would either
   stay blocked behind an unresolved dependency forever or get canceled with
   everything else.
5. `ZipAdapter.extract` extracts everything in a single `zip.extract(null, dir)`
   call — no way to emit per-entry progress on huge archives (stage-5 watchdog
   requirement F).
6. Path handling for dedup (stage 6, risk #2) must be normalized from the very
   first row written, or already-persisted `archivePath` values will need
   migration.

## Work breakdown

### A. Batch DAG edges (`Tasks/repo`, `Tasks/services`) — DONE

Extend `createTasksBatch` task input with **intra-batch references**:

```ts
{
  type, payload, priority?, predictedWeight?, maxAttempts?,
  dependsOnTaskIds?: string[]   // external tasks (unchanged)
  dependsOnIndexes?: number[]   // tasks earlier in this same batch
}
```

- `dependsOnIndexes` may only reference **strictly smaller indexes** — cycles
  are impossible by construction, no DFS check needed inside the batch;
  out-of-range or forward references → `AppError`, transaction rolls back;
- resolution happens inside the existing single transaction: after
  `createEntityBatch` returns saved tasks, indexes map to real ids and merge
  with `dependsOnTaskIds` into one dependency insert;
- `TaskService.createTasksBatch` passes the field through unchanged.

Implemented as specified; index validation runs **before** the transaction
starts (same guarantee — nothing persisted — without a wasted transaction).
Error code: `TASK_BATCH_INDEX_INVALID`.

### B. Directory operations + free space (`Shared/adapters/FileSystemAdapter`) — DONE

1. `moveDirectory(source, destination)` — `rename` first; on `EXDEV` fall back
   to `fs.cp(source, destination, { recursive: true })` + recursive remove of
   the source (remove failure after successful copy → distinct error code, do
   not report success). Error codes mirror `moveFile`
   (`DIR_MOVE_FAILED` / `DIR_MOVE_FALLBACK_FAILED`).
2. `removeDirectory(dirPath)` — `rm(dirPath, { recursive: true, force: true })`;
   missing dir → success (this is the idempotency contract `CLEANUP_TEMP`
   builds on).
3. `getFreeSpace(dirPath)` — `fs.statfs` (`bavail * bsize`); returns bytes.
   Callers (stage-5 executors) compare against archive/tree size themselves.

Implemented with two additions beyond the original spec (post-review):

- **existing destination is forbidden** in `moveDirectory` (checked up front) —
  otherwise rename fails while the EXDEV `cp` fallback would silently merge,
  i.e. behavior would depend on whether source/destination share a volume;
  the fallback also passes `force: false, errorOnExist: true` as a race guard;
- **partial destination cleanup**: when the fallback `cp` fails midway, the
  partial tree is removed best-effort (safe — the destination is known not to
  have existed before the call).
- extra error codes: `DIR_REMOVE_FAILED`, `FREE_SPACE_FAILED`.

### C. Per-entry ZIP extraction progress (`Shared/adapters/ZipAdapter`) — DONE

Extend `extract` options with an optional callback:

```ts
extract(archivePath, outputDirectory, {
  signal?, onProgress?: (current: number, total: number) => void
})
```

- when `onProgress` is provided: read `entries()`, extract entry-by-entry,
  invoke the callback per file entry (directories are created, not counted);
- when omitted: keep the current single-call fast path (`zip.extract(null, …)`);
- abort semantics unchanged (`signal` closes the zip).

Implemented; notes from the review pass:

- per-entry mode builds target paths itself, so a **zip-slip guard**
  (`ensureEntryInsideOutput`) is applied to both directory and file entries;
  node-stream-zip rejects malicious names at parse already — the guard is the
  second line of defense (covered by tests with a hand-crafted zip,
  `test/helpers/buildZipWithEntryName.ts`);
- abort mid-entry is reported as `ZIP_EXTRACT_ABORTED` (checked in the catch),
  not wrapped as `ZIP_EXTRACT_FAILED`;
- fixed a latent bug (also in `listContents`): a rejecting `zip.close()` in
  `finally` masked the in-flight error, letting a plain `Error` escape instead
  of `AppError`; `listContents` also now wraps failures into
  `ZIP_LIST_CONTENTS_FAILED`.

`UnrarAdapter.extract` runs the CLI in quiet mode and yields no parseable
progress — **documented limitation**. The stage-5 `EXTRACT_ARCHIVE` executor
must emit timer-based step progress ("extracting…") while the CLI runs so the
watchdog reset keeps long rar extractions alive. No adapter change here.

### D. Workflow finalizer mechanism (`Tasks` domain) — DONE

Generic "run-on-terminal-workflow" support, payload/type-agnostic (the Tasks
domain must not know what `CLEANUP_TEMP` is):

1. `TaskEntity.isFinalizer: boolean` (default `false`) + contracts
   (`TaskSchema`, create inputs, batch input) + passthrough in repo/service.
2. **Failure path:** when `recomputeWorkflowStatus` transitions a workflow to
   `FAILED`, activate the workflow's finalizer tasks: for each non-terminal
   finalizer — remove its dependencies, set `status = PENDING`,
   `nextRunAt = now`. Activation is idempotent (already-PENDING finalizer with
   no deps is a no-op).
3. **Cancel path:** `cancelWorkflow` cancels active **non-finalizer** tasks,
   then activates finalizers the same way (including resurrecting a finalizer
   that was still `PENDING`-blocked). The workflow goes to `CANCELED` as today;
   a finalizer completing later doesn't change that (`recomputeWorkflowStatus`
   already short-circuits on `CANCELED`).
4. Status derivation needs no change: a `FAILED` task keeps the workflow
   `FAILED` regardless of the finalizer's progress, and on the happy path the
   finalizer is an ordinary DAG node (`CLEANUP_TEMP` depends on
   `PERSIST_MODEL`).
5. Pickup: the orchestrator calls `recomputeWorkflowStatus` from
   `handleTaskCompleted/Failed` and then `schedule()` — an activated finalizer
   is claimed in that same pass. Finalizers activated by `cancelWorkflow`
   (called outside the orchestrator) are picked up by the poll tick — up to
   `pollIntervalMs` (1 s) latency, acceptable; the stage-6 orchestrator handle
   will remove even that.

Implementation notes:

- activation lives in `TaskRepo.activateFinalizersByWorkflowId(workflowId, now)`
  — dependency delete + status update in one transaction (risk #2); touches
  only `PENDING`/`PAUSED` finalizers (`RUNNING` is already executing, terminal
  ones stay put), also resets `takenBy`/`leaseUntil`;
- `recomputeWorkflowStatus` activates on **every** FAILED recompute, not only
  on the transition — idempotent, and closes the crash window between the
  status write and activation;
- `cancelActiveTasksByWorkflowId` now skips finalizers (`isFinalizer: false`
  in the WHERE).

### E. Path normalization helper (`Shared/utils`) — DONE

- `normalizeFsPath(path)` — absolute + `path.normalize`;
- `toPathKey(path)` — `normalizeFsPath` + lowercase on win32 (the platform's
  case-insensitivity); **the** comparison/dedup key for stage 6.

Rule recorded for stages 5–6: store display paths normalized, compare only via
`toPathKey`.

### F. Models domain skeleton + workflow `archivePath` (prep for stages 5–6) — DONE

Moved here from stage-5 section B so the stage-5 `PERSIST_MODEL` executor and
the stage-6 dedup land on a ready surface:

1. Contracts: `ModelSchema` (`id`, `name`, `modelDirPath`, `archivePath`,
   `sourceId?`, `stlCount`, `imageCount`, `createdAt`, `updatedAt`) + create
   schema.
2. `ModelEntity` (pattern: `SourceEntity`) — unique index on `modelDirPath`,
   plain index on `archivePath`; register in `appEntities`
   (`synchronize: true` handles the schema).
3. `ModelRepo`: `upsertByModelDirPath`, `getByIdOrNull`, `getAll`,
   `getByArchivePathOrNull`. No service layer (per stage-5 decision).
4. `TasksWorkflowEntity.archivePath: string | null` + index, mirrored in the
   workflow schemas and `createWorkflow` input;
   `TasksWorkflowRepo.hasActiveByArchivePath(pathKey)` (checks
   `PENDING`/`RUNNING`/`PAUSED`). Stage 6 item 2 becomes a no-op.

Implementation notes:

- `hasActiveByArchivePath` compares stored paths via `toPathKey` in JS (loads
  active workflows with non-null `archivePath` only) — robust to casing/
  separator differences regardless of what exact form was persisted, and
  avoids platform-dependent SQL collation;
- `ModelRepo.getByArchivePathOrNull` follows the same `toPathKey` semantics
  (post-review): cheap exact `findOne` first, on miss a key comparison over
  the `archivePath` column — both stage-6 dedup lookups answer consistently;
- `TasksWorkflowRepo` create-mapper writes `archivePath: null` explicitly:
  the response schema requires the key, and `save` returns only assigned
  fields;
- `ModelRepo.upsertByModelDirPath` validates input via
  `CreateModelServerSchema` and runs find-or-create+merge in one transaction.

### G. Minor cleanup (`Tasks/workers`) — DONE

Remove the hardcoded payload cast in `TaskWorkerManager.runOnIdleWorker`
(`payload as { value: number } | { dirPath: string }`) — dispatch payload as
`unknown` through a type-relaxed send path. Stage 5 then extends the worker
contracts union mechanically without touching the manager.

Implemented as `TaskWorkerClient.sendTaskRequest(type, payload: unknown)` —
the untyped core; the typed `sendRequest<GType>` is now a thin wrapper over it
(kept for statically-typed callers like `scanSource`). This also removed the
long-standing `@TODO` cast in `makeRequest` and the pending-request generics.

## Testing

Unit:

- `createTasksBatch`: intra-batch edges resolved to real ids; forward/self/
  out-of-range index → error + nothing persisted (transaction rollback);
  mixed `dependsOnIndexes` + `dependsOnTaskIds`;
- `moveDirectory`: happy rename; EXDEV fallback (mock `rename` throwing
  `EXDEV`); copy-succeeded-remove-failed → error, source intact;
- `removeDirectory`: existing tree removed; missing dir → success;
- `getFreeSpace`: returns a positive number for the scratchpad dir;
- `ZipAdapter.extract` with `onProgress`: fixture zip → callback called once
  per file entry with correct `total`, extracted tree identical to the
  no-callback path;
- path helpers: relative→absolute, separators, win32 casing in `toPathKey`;
- `ModelRepo.upsertByModelDirPath`: insert, then update — one row;
  `getByArchivePathOrNull` hit/miss;
- `hasActiveByArchivePath`: active vs FAILED/CANCELED/COMPLETED workflows.

Integration (in-memory DB, mocked worker manager — same harness as
`TasksOrchestrator.test.ts`):

- workflow with a finalizer: mid-pipeline task terminally fails → workflow
  `FAILED`, finalizer's deps stripped, finalizer executed by the orchestrator,
  workflow stays `FAILED`;
- `cancelWorkflow`: non-finalizer tasks `CANCELED`, finalizer runs to
  completion, workflow stays `CANCELED`;
- happy path unchanged: finalizer as a normal DAG tail, workflow `COMPLETED`;
- finalizer activation idempotency: double `recomputeWorkflowStatus` on a
  `FAILED` workflow doesn't duplicate activation or flip statuses.

## Risks / open points

1. **`fs.cp` maturity** — recursive copy is stable since Node 16.7 but flagged
   experimental in some versions; the Electron runtime in use ships a recent
   Node, verify once in a smoke test (fixture dir across the fallback path).
   *Resolved: the EXDEV fallback path (real `fs.cp` over a fixture tree) is
   exercised by `FileSystemAdapter.moveDirectory.test.ts`.*
2. **Finalizer activation vs concurrent claim** — activation touches tasks that
   are by definition not RUNNING (deps unresolved or CANCELED), so no race with
   `updateIfOwnedAndRunning`; the dependency delete + status update should
   still share one transaction for atomicity.
3. **`statfs` on network drives** may report optimistic numbers; free-space
   checks are best-effort guards, not hard guarantees — document at call sites
   (stage 5).
4. **`synchronize: true`** applies all schema additions (`isFinalizer`,
   `archivePath`, `models`) automatically in dev; real migrations remain a
   pre-release task (existing project-wide note).

## Impact on the stage-5 plan

- Section B (Models domain) — **done here**, drop from stage 5.
- Section E (workflow builder) — uses `dependsOnIndexes`; the "one
  `createTasksBatch` call" decision now actually works. Builder also sets
  `isFinalizer: true` on `CLEANUP_TEMP` and fills `workflow.archivePath`.
- Design decision #3 (CLEANUP_TEMP finalizer) — mechanism is generic and lives
  here; stage 5 only flags the task.
- Executors get ready-made `moveDirectory` / `removeDirectory` /
  `getFreeSpace` / zip `onProgress`; `NORMALIZE_FILES` must pass **explicit
  permissive predicates** to `walkDirectoryTree` (defaults whitelist
  `zip|rar|jpg|jpeg|png|webp|stl` and would silently drop other model files) —
  noted here because it's a behavioral trap, fixed at the call site in stage 5.

## Out of scope

- New task types, executors, `MainTaskExecutor`, `ArchiveWorkflowService` —
  stage 5.
- Scanner integration, orchestrator handle, scan report — stage 6.
- Any UI — stage 7.
- Hashing/dedup by content, `result` column, weighted scheduling — later
  stages.

## Definition of done

- [x] Pipeline DAG for 5 tasks expressible in one `createTasksBatch` call
      (covered by a test building exactly the stage-5 shape — a 5-task chain
      on existing task types; stage-5 types don't exist yet).
- [x] `moveDirectory` / `removeDirectory` / `getFreeSpace` in
      `FileSystemAdapter` with tests, including EXDEV fallback.
- [x] Zip extraction reports per-entry progress via `onProgress`.
- [x] Finalizer tasks run on workflow `FAILED` and `CANCELED`, verified by
      integration tests; happy path untouched.
- [x] `toPathKey` / `normalizeFsPath` helpers in `Shared/utils` with win32
      tests (exported via `Shared/utils/public-api.ts`).
- [x] `models` table + `ModelRepo` (incl. `getByArchivePathOrNull`) and
      `TasksWorkflowEntity.archivePath` + `hasActiveByArchivePath` ready for
      stages 5–6.
- [x] Worker manager payload cast removed.
- [x] Full suite green, typecheck (server/client/bridge) clean, lint clean.
