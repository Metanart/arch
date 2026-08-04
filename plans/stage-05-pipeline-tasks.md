# Stage 5 — Real Pipeline Tasks (Archive → Model)

**Status:** planned
**Depends on:** Stage 3 (orchestrator), progress protocol (merged),
Stage 4 (pipeline infrastructure prep: batch DAG edges, dir ops, finalizers,
Models skeleton, path helpers)
**Blocks:** Stage 6 (scanner integration), Stage 7 (Tasks UI)

## Goal

Turn the queue from an empty engine into a working pipeline: a single archive
(`.zip` / `.rar`) travels through a chain of real tasks and ends up as a
normalized model folder in the output directory plus a `Model` row in the DB.

End-to-end acceptance: a manually created workflow for `dragon.zip` produces
`<outputDir>/dragon/` with normalized contents and a persisted model record,
with per-task progress visible in the `tasks` table along the way.

## Pipeline shape (per archive, one workflow)

```
EXTRACT_ARCHIVE ──► NORMALIZE_FILES ──► MOVE_TO_OUTPUT ──► PERSIST_MODEL
                                                                │
                                                          CLEANUP_TEMP
                                                     (also on workflow failure)
```

Dependencies are expressed through the existing `task_dependencies` DAG —
no new mechanism needed. Hashing/dedup (`HASH_ARCHIVE`, `CHECK_DUPLICATE`) and
`TAG_SUGGEST` are deliberately **out of scope** — they extend the DAG later
without API changes.

## Key design decisions

### 1. Deterministic paths instead of result passing

The orchestrator currently discards `event.result`, and the old spec requires
self-contained payloads. Rather than building a result-passing mechanism, all
paths are **precomputed at workflow creation time**:

- `tempDir = join(settings.tempDir, workflowId)` — extraction target;
- `outputDir` candidate derived from the archive name.

Every task payload is therefore fully known up front, and re-running any task
after a crash operates on the same paths (idempotency for free). If a future
task genuinely needs upstream output (e.g. computed hashes), that is the moment
to add a `result` column — not now.

### 2. Two execution lanes: worker tasks vs main-process tasks

`PERSIST_MODEL` writes to the DB, and worker threads must not touch the DB
(TypeORM datasource lives in the main process). Introduce a minimal
**main-process executor registry** in the Tasks domain:

- `TASK_TYPE → { lane: 'worker' | 'main' }` mapping (a simple const map);
- the orchestrator consults the map in `schedule()`: worker-lane tasks go to
  `TaskWorkerManager` as today; main-lane tasks run inline through a
  `MainTaskExecutor` with concurrency 1 (they are short DB writes);
- main-lane tasks do **not** occupy a worker slot; lease/heartbeat covers them
  the same way (they are registered in `inFlightTaskIds`).

This is the only orchestrator change in this stage — keep it small.

### 3. CLEANUP_TEMP as a finalizer

`CLEANUP_TEMP` must run even when the pipeline fails halfway. The generic
finalizer mechanism (`isFinalizer` flag + activation on workflow
`FAILED`/`CANCELED`) is **built in stage 4** — this stage only uses it:

- happy path: `CLEANUP_TEMP` depends on `PERSIST_MODEL` (normal DAG edge);
- failure/cancel path: the workflow builder sets `isFinalizer: true` on
  `CLEANUP_TEMP`; the Tasks domain strips its dependencies and re-activates it
  automatically on terminal workflow transitions.

Cleanup is idempotent by nature (`removeDirectory` of a possibly-missing dir).

### 4. Idempotency contract per task

The orchestrator documents at-least-once semantics; every executor must survive
a re-run:

| Task | Idempotency strategy |
|---|---|
| `EXTRACT_ARCHIVE` | wipe `tempDir` before extracting, then extract fresh |
| `NORMALIZE_FILES` | normalization is a pure rename/restructure inside `tempDir`; running on an already-normalized tree is a no-op |
| `MOVE_TO_OUTPUT` | if target already exists **and** `tempDir` is empty/missing → treat as already done; name conflicts resolved with auto-suffix (`dragon`, `dragon-2`, …) chosen at execution time |
| `PERSIST_MODEL` | upsert by `modelDirPath` (unique), not blind insert |
| `CLEANUP_TEMP` | `rm -rf` on possibly-missing dir |

## Work breakdown

### A. Contracts (`packages/contracts`)

1. Extend `TASK_TYPE` with `MOVE_TO_OUTPUT`, `PERSIST_MODEL`, `CLEANUP_TEMP`
   (`EXTRACT_ARCHIVE`, `NORMALIZE_FILES`, `CREATE_ARCHIVE` already exist).
2. Zod schemas for each task payload (used by executors to parse the untyped
   `payload` off the DB — the queue itself stays payload-agnostic):
   - `ExtractArchivePayload { archivePath, tempDir }`
   - `NormalizeFilesPayload { tempDir }`
   - `MoveToOutputPayload { tempDir, outputRoot, preferredName }`
   - `PersistModelPayload { workflowId, sourceId?, archivePath, modelDirPath? }`
     (modelDirPath resolved by re-deriving the auto-suffixed name — see risk #2)
   - `CleanupTempPayload { tempDir }`
3. All paths entering payloads (and `workflow.archivePath` / model rows) are
   normalized via the stage-4 `normalizeFsPath` helper; comparisons use
   `toPathKey` only.

### B. Models domain — ✅ done in stage 4

`ModelSchema` contract, `ModelEntity`, and `ModelRepo` (`upsertByModelDirPath`,
`getByIdOrNull`, `getAll`, `getByArchivePathOrNull`) land in stage 4.
`PERSIST_MODEL` executor calls the repo directly; no service layer yet —
a proper Models domain grows in later stages (library UI).

### C. Worker executors (`apps/server/domains/Tasks/workers`)

Extend `contracts.ts` + `taskWorker.ts` switch with real handlers:

1. **`EXTRACT_ARCHIVE`** — pick adapter by extension: `ZipAdapter.extract` /
   `UnrarAdapter.extract`. Before extracting: `isPasswordProtected` (rar) →
   fail fast with a distinct error message (no retry value — but `maxAttempts`
   already caps the damage). Zip: per-entry progress via the stage-4
   `onProgress` callback. Rar: the quiet CLI yields no parseable progress —
   emit **timer-based step progress** (`step: 'extract'`) while the CLI runs
   so the watchdog reset keeps long extractions alive.
2. **`NORMALIZE_FILES`** — reuse `FileSystemAdapter.walkDirectoryTree` with
   **explicit permissive predicates** (the defaults whitelist
   `zip|rar|jpg|jpeg|png|webp|stl` and would silently drop other model files —
   pdf instructions, txt, etc.); MVP normalization: flatten single-child
   wrapper dirs, kebab-case dir names, collect `stlCount` / `imageCount` while
   walking (written into a `manifest.json` inside `tempDir` so `PERSIST_MODEL`
   can read counts without a result-passing mechanism). Emit progress per N
   files.
3. **`MOVE_TO_OUTPUT`** — move `tempDir` content to
   `<outputRoot>/<preferredName>` with auto-suffix on conflict; cross-device
   safe via the stage-4 `FileSystemAdapter.moveDirectory` (rename +
   recursive-copy fallback). Free-space check via `getFreeSpace` before
   moving; fail with clear error if insufficient.
4. **`CLEANUP_TEMP`** — stage-4 `FileSystemAdapter.removeDirectory`
   (tolerates missing dir).

All executors: parse payload with the Zod schema first; malformed payload →
immediate fail (no retry will fix it — document that `maxAttempts: 1` is set
for such validation errors at workflow creation).

### D. Main-process executor

- `MainTaskExecutor` with a `TASK_TYPE → handler` registry; stage 5 registers
  only `PERSIST_MODEL`: read `manifest.json` from... — **careful**: by
  PERSIST_MODEL time `tempDir` is already moved; manifest travels with the
  files to `modelDirPath` and is deleted after reading (or kept as metadata —
  keep it, it is cheap and debuggable).
- Orchestrator: lane check in `schedule()` + `runMainTask()` that mirrors the
  worker path (complete/fail → recompute → schedule), sharing the existing
  handlers.

### E. Workflow builder (`apps/server/domains/Tasks/services`)

`ArchiveWorkflowService.createArchiveProcessingWorkflow({ archivePath, sourceId? })`:

- reads `outputDir` / `tempDir` from `SettingsRepo`;
- creates the workflow + all 5 tasks **in one `createTasksBatch` call**
  (single transaction — avoids the better-sqlite3 concurrent-transaction
  hazard noted in stage 3); the DAG edges above are expressed via the stage-4
  **`dependsOnIndexes`** (intra-batch references);
- sets `isFinalizer: true` on `CLEANUP_TEMP` and fills
  `workflow.archivePath` (normalized — stage-4 column + helper);
- sets `predictedWeight` from archive size (fields exist; scheduler ignores
  them until stage 8 — recorded now for future calibration);
- returns the workflow DTO. Stage 6 will call this from the scanner;
  until then it is reachable from tests (and manual dev invocation).

### F. Watchdog / progress integration

- Executors emit progress at least once per step so slow archives survive the
  10-minute watchdog (reset-on-progress is already merged);
- `EXTRACT_ARCHIVE` on huge archives must emit per-entry or per-chunk progress —
  verify with the biggest fixture available.

## Testing

Unit (worker executors are plain functions — test without threads):

- extract: zip + rar fixtures (fixtures already exist under
  `Shared/adapters/*/test`), password-protected rar → distinct failure;
- normalize: wrapper-dir flattening, kebab-case, manifest counts;
- move: happy path, name-conflict auto-suffix, re-run idempotency
  (target exists + tempDir gone → success no-op);
- persist: upsert twice → one row; manifest read;
- cleanup: missing dir → success.

Integration (real in-memory DB + real FS in scratchpad temp, mocked worker
manager replaced by **real executors invoked in-process**):

- full pipeline: fixture zip → model dir in fake `outputDir` + `models` row,
  workflow `COMPLETED`;
- failure mid-pipeline (corrupt archive) → workflow `FAILED`, `CLEANUP_TEMP`
  still ran, temp dir gone;
- crash simulation: re-run `EXTRACT_ARCHIVE` after partial extract → clean
  result (idempotency).

## Risks / open points

1. **better-sqlite3 single-transaction limit** — all multi-row creation goes
   through `createTasksBatch` (one transaction); nothing else changed.
2. **Auto-suffix vs precomputed payload**: `MOVE_TO_OUTPUT` decides the final
   dir name at execution time, but `PERSIST_MODEL` needs it. Solved via
   `manifest.json` traveling with the files (MOVE writes the final path into
   the manifest it moves).
3. **Huge archives** — extraction must stream (adapters already do); never
   read whole files into memory; free-space check before extract AND move.
4. **rar CLI dependency** (`resolvePathToExecutable`) — if the unrar binary is
   missing, fail the task with a clear error, don't crash the worker.

## Out of scope (explicitly)

- Hashing / duplicate detection (`HASH_ARCHIVE`, `CHECK_DUPLICATE`) — next DAG
  extension, needs a `result` strategy decision.
- Tag/category suggestion.
- Scanner → queue integration (stage 6) and any UI (stage 7).
- Weighted scheduling / cpu-io tokens (stage 8); `predictedWeight` is recorded
  but unused.

## Definition of done

- [ ] All new task types executable end-to-end via a manually created workflow.
- [ ] Integration test: fixture archive → normalized model dir + DB row.
- [ ] Failure path test: cleanup runs, workflow FAILED, temp removed.
- [ ] Re-run idempotency test for every executor.
- [ ] Progress rows visible in `tasks` table during pipeline run.
- [ ] Full suite green, typecheck (server/client/bridge) clean, lint clean.
