# Stage 6 — Scanner ↔ Queue Integration

**Status:** planned
**Depends on:** Stage 5 (pipeline tasks, `ArchiveWorkflowService`, Models domain)
**Blocks:** Stage 7 (Tasks UI benefits from real traffic)

## Goal

Close the loop: **adding a Source → scan → pipeline workflows appear in the
queue → archives get processed without user involvement.** The scanner stops
being a dead-end logger and becomes the queue's producer.

End-to-end acceptance: point a Source at a folder with N archives, trigger a
scan, and watch N workflows execute to completion; a second scan of the same
folder creates zero new workflows.

## Current state (what this stage replaces)

- `scanSource.ts` calls `taskWorkerClient.sendRequest(SCAN_SOURCE)` directly,
  logs the resulting tree, and **discards it** — violates the project rule
  "heavy operations only through the queue" for the downstream work, and does
  nothing useful.
- The scan is fired as a **side effect of the `getAllSources` IPC call** —
  every listing of sources re-scans everything, fire-and-forget. This is
  placeholder wiring and must be removed.
- `SourceEntity` has no scan bookkeeping (`lastScanAt`, scan state).
- `notifyTasksCreated()` on the orchestrator has no production caller
  (the stage-3 `@TODO` this stage closes).

## Design decisions

### 1. The directory walk itself stays a direct worker call

Per the old spec (and it holds up): scanning is fast I/O, not heavy CPU work.
`SCAN_SOURCE` continues to run via `taskWorkerClient` outside the queue.
What changes is what happens with the result: found archives become pipeline
workflows via the stage-5 `ArchiveWorkflowService`.

### 2. Deduplication — two cheap checks, no hashing

Hashing is out of scope until `HASH_ARCHIVE` lands. Path-level dedup:

1. **Already processed:** a `models` row exists with this `archivePath`
   (stage-5 `ModelRepo` gets a `getByArchivePathOrNull`).
2. **Already in flight:** an active (`PENDING`/`RUNNING`/`PAUSED`) workflow
   exists for this archive. To make this queryable, add a nullable
   **`archivePath` column to `TasksWorkflowEntity`** (+ index), set by
   `ArchiveWorkflowService`. (`synchronize: true` handles the schema change.)

Archives failing both checks are skipped and counted as "known".
A workflow in `FAILED`/`CANCELED` state does **not** block re-scanning —
re-scan is the natural retry path for failed archives.

### 3. Scan lifecycle owned by `SourcesService`

`scanSource(sourceId)` becomes a real service method:

1. Guard: in-memory `Set<sourceId>` of scans in progress — concurrent scan of
   the same source is rejected with a distinct error (spec's "не редактировать
   Source пока сканируется" arrives in a later CRUD stage; the guard is the
   minimal version).
2. Walk the tree via worker (`SCAN_SOURCE`), filter files by extension:
   `.zip`, `.rar` → archive candidates. Images/other files are counted for the
   report but **not persisted** — image-to-model linking belongs to the Models
   library work, not here.
3. Dedup each candidate (checks above), create one pipeline workflow per new
   archive — **sequentially**, not `Promise.all` (better-sqlite3 single
   transaction limitation; each workflow creation is already one transaction).
4. Poke the orchestrator **once** after the batch: `notifyTasksCreated()`.
5. Update `lastScanAt` on the Source; return a scan report.

New `SourceEntity` columns: `lastScanAt: datetime | null`. Scan state stays
in-memory (a crashed scan should not leave a Source stuck in "scanning" in
the DB; the old spec's persistent scan status becomes unnecessary).

### 4. Scan report (returned, not yet displayed)

```ts
type TScanReport = {
  sourceId: string
  startedAt / finishedAt: Date
  filesSeen: number
  archivesFound: number       // total matching extensions
  workflowsCreated: number    // new
  known: number               // deduped
  errors: Array<{ path: string; message: string }>
}
```

Returned by the service and over IPC; logged server-side. UI consumption is
stage 7+. Walk errors (EACCES/ENOENT) must not abort the scan — verify
`walkDirectoryTree` behavior and wrap per-entry failures into `errors[]`.

### 5. Orchestrator wiring without circular imports

The orchestrator instance lives in `index.ts`; `SourcesService` must not
import it directly (Sources → Tasks/orchestrator → ... is fine dependency-wise,
but the *instance* is bootstrap-owned). Add a tiny handle module in the Tasks
domain:

```ts
// Tasks/orchestrator/orchestratorHandle.ts
setActiveOrchestrator(o: ITasksOrchestrator | null)
notifyTasksCreated(): void   // no-op when unset — tests/dev without orchestrator stay green
```

`index.ts` registers the instance on start (and unregisters on stop);
`SourcesService` calls the handle. Stage 7 IPC handlers reuse the same handle.

### 6. IPC surface cleanup

- **Remove** the scan side effect from `getAllSources`.
- New explicit channel `sources:scan` → `SourcesService.scanSource(sourceId)`,
  returning the scan report (registered in `SourcesIpcListeners`, mirrored in
  the bridge + client API by the existing Sources IPC pattern).
- Auto-scan-on-add (spec: "первый скан после создания Source") — include only
  if a Source-creation IPC already exists at implementation time; otherwise
  note it for the Sources CRUD stage. No global auto-scan setting yet.

## Work breakdown

1. **Contracts:** `TScanReport` schema; `archivePath` in the TasksWorkflow
   schemas (nullable).
2. **Tasks domain:** `archivePath` column + index on `TasksWorkflowEntity`;
   `TasksWorkflowRepo.hasActiveByArchivePath(path)`; orchestrator handle
   module; register handle in `index.ts`.
3. **Models domain:** `ModelRepo.getByArchivePathOrNull`.
4. **Sources domain:** rewrite `scanSource.ts` (lifecycle above); extension
   filter helper; `lastScanAt` column; in-progress guard.
5. **IPC/bridge/client:** `sources:scan` channel end-to-end; remove the
   `getAllSources` side effect.
6. **Bootstrap:** orchestrator handle registration.

## Testing

Unit:

- extension filter (zip/rar in, images/other out, case-insensitive);
- dedup decision table: model exists / active workflow / failed workflow /
  fresh → skip, skip, create, create;
- concurrent scan guard: second scan of same source rejected, different
  source allowed;
- scan report numbers add up (`archivesFound = workflowsCreated + known`).

Integration (in-memory DB + fixture directory tree with real zip/rar fixtures,
worker call mocked to return the walked tree — or walk a scratchpad dir
directly):

- scan → N workflows with correct DAG per archive, orchestrator handle poked
  exactly once;
- second scan → zero new workflows, all counted as known;
- archive of a FAILED workflow → re-created on next scan;
- walk error on one subdirectory → scan completes, error recorded in report.

## Risks / open points

1. **`SCAN_SOURCE` result size** — the full tree crosses the thread boundary
   as one message; fine for MVP folder sizes, revisit if trees get huge
   (stream per-directory later).
2. **Path normalization** — dedup compares paths as strings; normalize
   (absolute, `path.normalize`, case handling on Windows) in one shared helper
   before storing/comparing `archivePath` anywhere (workflow, model, dedup).
   Windows is case-insensitive: store normalized-lowercase for comparison.
3. **Scan of a Source with thousands of archives** — sequential workflow
   creation is O(n) transactions; acceptable for MVP, and `createTasksBatch`
   already minimizes per-workflow cost.

## Out of scope

- Image→model linking and previews (Models library work).
- Sources CRUD hardening (edit/delete guards while scanning) — separate stage
  per the old spec's "Этап 1".
- Scheduled/watch-mode scanning, ignore-lists, depth limits (post-MVP).
- Scan progress reporting to UI (stage 7).

## Definition of done

- [ ] `getAllSources` no longer triggers scans; explicit `sources:scan` works
      end-to-end from the client.
- [ ] Scan of a fixture Source creates one pipeline workflow per new archive
      and pokes the orchestrator once.
- [ ] Re-scan is a no-op (dedup by model + active workflow).
- [ ] Failed archives are retried on re-scan.
- [ ] Scan report returned over IPC with accurate counters.
- [ ] Full suite green, typecheck (server/client/bridge) clean, lint clean.
