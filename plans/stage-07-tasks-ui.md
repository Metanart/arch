# Stage 7 — Tasks IPC + "Tasks" UI Tab

**Status:** planned
**Depends on:** Stage 5 (pipeline tasks), Stage 6 (scanner produces real traffic)
**Blocks:** nothing hard; Stage 8 polish builds on it

## Goal

Make the queue **visible and controllable**: a "Tasks" tab in the client that
shows workflows with live status/progress and lets the user pause / resume /
cancel / retry. This is the first stage whose deliverable is UI; everything
below follows the existing app patterns (RTK Query over IPC invokers, MUI,
route registration via `TAppRoute`).

End-to-end acceptance: trigger a scan on a Source with several archives, open
the Tasks tab, watch workflows progress in near-real-time, cancel one workflow
mid-flight, retry a failed task — all from the UI.

## Existing patterns this stage follows (do not invent new ones)

- **Channel enums** in `@arch/enums` (`SOURCES_IPC_CHANNELS` style) →
  add `TASKS_IPC_CHANNELS`.
- **Server**: `domains/<X>/ipc/` with one handler file per channel +
  `setup<X>IpcListeners()` registered in `index.ts`; handlers return the
  `IpcResponse<T>` envelope.
- **Bridge**: `domains/Tasks/TasksIpcInvokers.ts` via `createIpcInvoker` /
  `createIpcInvokerWithPayload`, exposed as `window.ipc.Tasks`; extend
  `index.d.ts`.
- **Client**: `domains/Tasks/Root/ipc/TasksIpcApi.ts` — RTK Query `createApi`
  wrapping the invokers (the `SourcesIpcApi` pattern), hooks per endpoint;
  feature folders (`TasksList/{components,containers,pages,routes}`); route
  added to `App/Root/routes.ts` with an MUI icon.

## Design decisions

### 1. Polling, not push (for now)

The bridge has no `ipcRenderer.on` push pattern yet, and building one is a
project of its own. Meanwhile all live data already lands in SQLite (progress
writes are throttled to ~300 ms by the orchestrator). **RTK Query
`pollingInterval` (~1 s) while the Tasks tab is mounted** gives effectively
live UI with zero new infrastructure. Push (webContents.send → bridge
listener → RTK cache patching) is explicitly deferred; the API shape below
doesn't change if/when it arrives.

### 2. Server-side aggregation — the client stays dumb

One heavy endpoint, one light one:

- `GET_WORKFLOWS` → `TWorkflowSummaryDTO[]`: workflow fields + aggregate of
  its tasks computed server-side: `{ total, byStatus: Record<status, number>,
  runningStep?: string, progressCurrent/Total (summed over tasks),
  startedAt/finishedAt }`. Powers the list view without shipping every task.
  Filter param: `{ status?, sourceId?, limit?, offset? }` (maps to the
  existing `listWorkflows`).
- `GET_WORKFLOW_TASKS(workflowId)` → full `TTaskClientDTO[]` for the expanded
  detail view (existing `getWorkflowWithTasks`).

New client-facing schemas in `packages/contracts/domains/Tasks`
(`*ClientDTO` naming, matching the Sources convention): task view needs
`id, type, status, step, progressCurrent/Total, attempts/maxAttempts,
errorMessage, startedAt/finishedAt`; **payload is not sent to the client**
(internal paths, no UI value).

### 3. Control actions and their server gaps

| Channel | Backing call | Notes |
|---|---|---|
| `PAUSE_TASK` | `TaskService.pauseTask` | exists |
| `RESUME_TASK` | `TaskService.resumeTask` + orchestrator poke | exists |
| `CANCEL_TASK` | `TaskService.cancelTask` | exists; see honesty note below |
| `RETRY_TASK` | **new** `TaskService.retryTask` | reset FAILED/CANCELED → PENDING, `attempts = 0`, clear error fields, `nextRunAt = now` |
| `CANCEL_WORKFLOW` | `TasksWorkflowService.cancelWorkflow` | exists |
| `RETRY_WORKFLOW` | **new** `TasksWorkflowService.retryWorkflow` | retry all FAILED/CANCELED tasks of the workflow, recompute status |

Every mutating handler ends with `orchestratorHandle.notifyTasksCreated()`
(stage-6 handle) so resumed/retried tasks start without waiting for the poll
tick.

Server work in this stage is deliberately small: the two `retry*` methods
(+ tests), the aggregation mapper, and the IPC handler layer.

### 4. UI honesty about cancellation semantics

Soft-cancel (CANCELING state, interrupting a running worker) is stage 8.
Until then `CANCEL_TASK` on a RUNNING task flips the DB row to CANCELED while
the worker keeps executing invisibly and its result is discarded. The UI must
not pretend otherwise — show CANCELED immediately (that *is* the DB truth) and
tolerate the workflow finishing its invisible work; no "cancelling…" spinner
that nothing will ever resolve.

### 5. UI scope (MVP per old spec, trimmed)

- **Workflow list** (table or cards): name, source, status chip, aggregate
  progress bar, current step, started/duration, actions
  (Cancel / Retry when applicable).
- **Expandable row → task list**: per-task type, status chip, step,
  progress bar ("N of M" when total known, indeterminate otherwise),
  attempts (`2/3`), error message on FAILED (tooltip/collapsible), actions
  (Pause / Resume / Cancel / Retry by status).
- **Status filter** (All / Active / Completed / Failed) mapped to the
  `GET_WORKFLOWS` filter param.
- Empty state ("no tasks yet — add a Source and scan it").

**Not** in MVP: search, per-source filter UI, worker-load indicators, log
viewer, bulk actions, drawer with dependency timeline (old spec's "позже"
list stays later).

## Work breakdown

1. **Enums**: `TASKS_IPC_CHANNELS` (6 channels above) in `@arch/enums`.
2. **Contracts**: `TWorkflowSummary` schema; Tasks client DTOs; keep server
   DTOs untouched.
3. **Server**: `retryTask` / `retryWorkflow` (+ unit tests, including
   "retry resets attempts and error, claim picks it up");
   `buildWorkflowSummary` mapper (+ test); `domains/Tasks/ipc/` handlers +
   `setupTasksIpcListeners()` in `index.ts`.
4. **Bridge**: `TasksIpcInvokers` + `index.d.ts` + expose in `index.ts`.
5. **Client**: `TasksIpcApi` (RTK Query, polling, cache invalidation on
   mutations); `TasksList` feature (page, route, container, presentational
   components); route + nav registration.
6. **Manual E2E pass** with real pipeline traffic (scan → watch → control).

## Testing

- Server: unit tests for `retryTask`/`retryWorkflow` (status matrix: retry of
  COMPLETED/RUNNING/PENDING → error; FAILED/CANCELED → PENDING with reset
  counters), aggregation mapper (mixed-status workflow → correct summary),
  IPC handlers happy/error paths (existing `addIpcListener` test pattern).
- Client: no test infra exists in the repo — do not introduce one in this
  stage; rely on typecheck + manual E2E. (If a client test harness is ever
  added, `TasksIpcApi` transform logic is the first candidate.)
- Regression: full server suite green.

## Risks / open points

1. **Polling cost**: `GET_WORKFLOWS` aggregates tasks per workflow on every
   poll. With `limit` defaulting to ~50 and the O(n) mapper this is trivial;
   the stage-3 perf TODO on `claimNextRunnableTask` remains the real hotspot,
   untouched here.
2. **Retry vs dependencies**: retrying a single mid-DAG task whose dependents
   already FAILED leaves the workflow FAILED until dependents are retried too —
   `RETRY_WORKFLOW` (all failed/canceled at once) is the primary UX; per-task
   retry is the power-user escape hatch. Document in UI copy.
3. **Time formatting/duration** on client: derive from `startedAt/finishedAt`;
   no server clock guarantees needed (single machine).

## Out of scope

- Push updates (webContents.send infra).
- Soft-cancel / CANCELING state (stage 8).
- Search, bulk actions, logs, worker-load widgets, filter presets.
- Notifications ("task X finished") — post-MVP.

## Definition of done

- [ ] Tasks tab lists workflows with live (polled) status, step and progress.
- [ ] Expanding a workflow shows its tasks with per-task progress and errors.
- [ ] Pause / Resume / Cancel / Retry work from the UI and take effect within
      one poll interval (resume/retry start without waiting via the handle poke).
- [ ] Status filter works.
- [ ] `retryTask` / `retryWorkflow` covered by unit tests; full suite green;
      typecheck server/client/bridge clean; lint clean.
