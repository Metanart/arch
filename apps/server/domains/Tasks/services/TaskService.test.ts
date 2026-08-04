import 'reflect-metadata'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { STATUS, TASK_TYPE, TTasksWorkflowServerDTO } from '@arch/contracts'

import { appEntities, createTestDataSource } from '@/Shared/database'

import { TaskDependencyEntity } from '../entities/TaskDependencyEntity'
import { TaskEntity } from '../entities/TaskEntity'
import { TasksWorkflowEntity } from '../entities/TasksWorkflowEntity'
import { TaskDependencyRepo } from '../repo/TaskDependencyRepo'
import { TasksWorkflowRepo } from '../repo/TasksWorkflowRepo'

import { TaskDependencyService } from './TaskDependencyService'
import { TaskService } from './TaskService'

const WORKER_ID = 'worker-1'
const LEASE_MS = 30_000

describe('TaskService', () => {
  const service = new TaskService()
  const dependencyService = new TaskDependencyService()
  const dataSource = createTestDataSource(appEntities)
  let workflow: TTasksWorkflowServerDTO

  beforeAll(async () => {
    await dataSource.initialize()
  })

  afterAll(async () => {
    await dataSource.destroy()
  })

  beforeEach(async () => {
    await dataSource.getRepository(TaskDependencyEntity).clear()
    await dataSource.getRepository(TaskEntity).clear()
    await dataSource.getRepository(TasksWorkflowEntity).clear()
    workflow = await TasksWorkflowRepo.create({ name: 'test-workflow', status: STATUS.PENDING })
  })

  describe('createTask', () => {
    it('persists payload as object and applies defaults', async () => {
      const payload = { archivePath: 'C:/models/dragon.zip', nested: { depth: 1 } }
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload
      })

      expect(task.status).toBe(STATUS.PENDING)
      expect(task.payload).toEqual(payload)
      expect(task.priority).toBe(0)
      expect(task.attempts).toBe(0)
      expect(task.maxAttempts).toBe(3)
      expect(task.takenBy).toBeNull()
      expect(task.startedAt).toBeNull()
      expect(task.finishedAt).toBeNull()

      const reloaded = await service.getTaskById(task.id)
      expect(reloaded?.payload).toEqual(payload)
    })

    it('creates dependency rows for dependsOnTaskIds', async () => {
      const first = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      const second = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.NORMALIZE_FILES,
        payload: {},
        dependsOnTaskIds: [first.id]
      })

      const dependencyIds = await TaskDependencyRepo.getDependencyTaskIdsByTaskId(second.id)
      expect(dependencyIds).toEqual([first.id])
      await expect(dependencyService.areDependenciesResolved(second.id)).resolves.toBe(false)
    })
  })

  describe('createTasksBatch', () => {
    it('creates all tasks with their dependencies', async () => {
      const first = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      const batch = await service.createTasksBatch({
        workflowId: workflow.id,
        tasks: [
          { type: TASK_TYPE.NORMALIZE_FILES, payload: { a: 1 }, dependsOnTaskIds: [first.id] },
          { type: TASK_TYPE.CREATE_ARCHIVE, payload: { b: 2 } }
        ]
      })

      expect(batch).toHaveLength(2)
      const allTasks = await service.getTasksByWorkflow(workflow.id)
      expect(allTasks).toHaveLength(3)
      const dependencyIds = await TaskDependencyRepo.getDependencyTaskIdsByTaskId(batch[0]!.id)
      expect(dependencyIds).toEqual([first.id])
    })

    it('resolves dependsOnIndexes to real ids of the same batch (stage-5 pipeline shape: 5-task chain)', async () => {
      const batch = await service.createTasksBatch({
        workflowId: workflow.id,
        tasks: [
          { type: TASK_TYPE.EXTRACT_ARCHIVE, payload: {} },
          { type: TASK_TYPE.NORMALIZE_FILES, payload: {}, dependsOnIndexes: [0] },
          { type: TASK_TYPE.CREATE_ARCHIVE, payload: {}, dependsOnIndexes: [1] },
          { type: TASK_TYPE.SCAN_SOURCE, payload: {}, dependsOnIndexes: [2] },
          { type: TASK_TYPE.MULTIPLY, payload: {}, dependsOnIndexes: [3] }
        ]
      })

      expect(batch).toHaveLength(5)
      const rootDependencyIds = await TaskDependencyRepo.getDependencyTaskIdsByTaskId(batch[0]!.id)
      expect(rootDependencyIds).toEqual([])
      for (let index = 1; index < batch.length; index += 1) {
        const dependencyIds = await TaskDependencyRepo.getDependencyTaskIdsByTaskId(
          batch[index]!.id
        )
        expect(dependencyIds).toEqual([batch[index - 1]!.id])
      }
      await expect(dependencyService.areDependenciesResolved(batch[1]!.id)).resolves.toBe(false)
    })

    it('mixes dependsOnIndexes with external dependsOnTaskIds on one task', async () => {
      const external = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      const batch = await service.createTasksBatch({
        workflowId: workflow.id,
        tasks: [
          { type: TASK_TYPE.NORMALIZE_FILES, payload: {} },
          {
            type: TASK_TYPE.CREATE_ARCHIVE,
            payload: {},
            dependsOnTaskIds: [external.id],
            dependsOnIndexes: [0]
          }
        ]
      })

      const dependencyIds = await TaskDependencyRepo.getDependencyTaskIdsByTaskId(batch[1]!.id)
      expect(dependencyIds.sort()).toEqual([external.id, batch[0]!.id].sort())
    })

    it('rejects forward, self, out-of-range and negative indexes without persisting anything', async () => {
      const invalidIndexCases = [
        { name: 'forward', tasks: [{ dependsOnIndexes: [1] }, {}] },
        { name: 'self', tasks: [{}, { dependsOnIndexes: [1] }] },
        { name: 'out-of-range', tasks: [{}, { dependsOnIndexes: [5] }] },
        { name: 'negative', tasks: [{}, { dependsOnIndexes: [-1] }] }
      ]

      for (const invalidCase of invalidIndexCases) {
        await expect(
          service.createTasksBatch({
            workflowId: workflow.id,
            tasks: invalidCase.tasks.map((taskInput) => ({
              type: TASK_TYPE.MULTIPLY,
              payload: {},
              ...taskInput
            }))
          }),
          `case: ${invalidCase.name}`
        ).rejects.toMatchObject({
          kind: 'AppError',
          code: 'TASK_BATCH_INDEX_INVALID'
        })
      }

      expect(await service.getTasksByWorkflow(workflow.id)).toHaveLength(0)
    })
  })

  describe('claimNextRunnableTask', () => {
    it('claims a pending task: RUNNING, takenBy, leaseUntil, startedAt', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })

      const now = new Date()
      const claimed = await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now,
        leaseDurationMs: LEASE_MS
      })

      expect(claimed?.id).toBe(task.id)
      expect(claimed?.status).toBe(STATUS.RUNNING)
      expect(claimed?.takenBy).toBe(WORKER_ID)
      expect(claimed?.leaseUntil?.getTime()).toBe(now.getTime() + LEASE_MS)
      expect(claimed?.startedAt?.getTime()).toBe(now.getTime())
    })

    it('returns null when there is nothing to claim', async () => {
      const claimed = await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })
      expect(claimed).toBeNull()
    })

    it('skips tasks with unresolved dependencies until they complete', async () => {
      const first = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      const second = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.NORMALIZE_FILES,
        payload: {},
        dependsOnTaskIds: [first.id]
      })

      const claimedFirst = await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })
      expect(claimedFirst?.id).toBe(first.id)

      const claimedWhileBlocked = await service.claimNextRunnableTask({
        workerId: 'worker-2',
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })
      expect(claimedWhileBlocked).toBeNull()

      await service.completeTask({ taskId: first.id, workerId: WORKER_ID, finishedAt: new Date() })

      const claimedSecond = await service.claimNextRunnableTask({
        workerId: 'worker-2',
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })
      expect(claimedSecond?.id).toBe(second.id)
    })

    it('prefers higher priority tasks', async () => {
      await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: { name: 'low' },
        priority: 0
      })
      const urgent = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: { name: 'high' },
        priority: 10
      })

      const claimed = await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })
      expect(claimed?.id).toBe(urgent.id)
    })
  })

  describe('heartbeat', () => {
    it('extends the lease for a running task', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      const claimedAt = new Date()
      await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: claimedAt,
        leaseDurationMs: LEASE_MS
      })

      const heartbeatAt = new Date(claimedAt.getTime() + 10_000)
      await service.heartbeat({
        taskId: task.id,
        workerId: WORKER_ID,
        now: heartbeatAt,
        leaseDurationMs: LEASE_MS
      })

      const reloaded = await service.getTaskById(task.id)
      expect(reloaded?.leaseUntil?.getTime()).toBe(heartbeatAt.getTime() + LEASE_MS)
    })

    it('does not resurrect a canceled task', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })
      await service.cancelTask(task.id)

      await expect(
        service.heartbeat({
          taskId: task.id,
          workerId: WORKER_ID,
          now: new Date(),
          leaseDurationMs: LEASE_MS
        })
      ).rejects.toThrow()

      const reloaded = await service.getTaskById(task.id)
      expect(reloaded?.status).toBe(STATUS.CANCELED)
      expect(reloaded?.leaseUntil).toBeNull()
    })

    it('throws for a worker that does not own the task', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })

      await expect(
        service.heartbeat({
          taskId: task.id,
          workerId: 'worker-2',
          now: new Date(),
          leaseDurationMs: LEASE_MS
        })
      ).rejects.toThrow()
    })
  })

  describe('updateTaskProgress', () => {
    it('writes progress fields and extends the lease', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })

      const progressAt = new Date(Date.now() + 5_000)
      await service.updateTaskProgress({
        taskId: task.id,
        workerId: WORKER_ID,
        now: progressAt,
        leaseDurationMs: LEASE_MS,
        step: 'extract',
        progressCurrent: 42,
        progressTotal: 100
      })

      const reloaded = await service.getTaskById(task.id)
      expect(reloaded?.step).toBe('extract')
      expect(reloaded?.progressCurrent).toBe(42)
      expect(reloaded?.progressTotal).toBe(100)
      expect(reloaded?.leaseUntil?.getTime()).toBe(progressAt.getTime() + LEASE_MS)
    })

    it('refuses to write progress for a canceled task', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })
      await service.cancelTask(task.id)

      await expect(
        service.updateTaskProgress({
          taskId: task.id,
          workerId: WORKER_ID,
          now: new Date(),
          leaseDurationMs: LEASE_MS,
          progressCurrent: 5
        })
      ).rejects.toThrow()

      const reloaded = await service.getTaskById(task.id)
      expect(reloaded?.status).toBe(STATUS.CANCELED)
      expect(reloaded?.progressCurrent).toBe(0)
    })
  })

  describe('completeTask', () => {
    it('does not clobber a cancel that landed while the task was executing', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })
      await service.cancelTask(task.id)

      await expect(
        service.completeTask({ taskId: task.id, workerId: WORKER_ID, finishedAt: new Date() })
      ).rejects.toThrow()

      expect((await service.getTaskById(task.id))?.status).toBe(STATUS.CANCELED)
    })

    it('sets COMPLETED with finishedAt and releases the lease', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })

      const finishedAt = new Date()
      await service.completeTask({ taskId: task.id, workerId: WORKER_ID, finishedAt })

      const reloaded = await service.getTaskById(task.id)
      expect(reloaded?.status).toBe(STATUS.COMPLETED)
      expect(reloaded?.takenBy).toBeNull()
      expect(reloaded?.leaseUntil).toBeNull()
      expect(reloaded?.finishedAt?.getTime()).toBe(finishedAt.getTime())
    })
  })

  describe('failTask', () => {
    it('returns the task to PENDING with backoff while attempts remain', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      const now = new Date()
      await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now,
        leaseDurationMs: LEASE_MS
      })

      await service.failTask({ taskId: task.id, workerId: WORKER_ID, error: 'disk error', now })

      const reloaded = await service.getTaskById(task.id)
      expect(reloaded?.status).toBe(STATUS.PENDING)
      expect(reloaded?.attempts).toBe(1)
      expect(reloaded?.errorMessage).toBe('disk error')
      expect(reloaded?.takenBy).toBeNull()
      expect(reloaded?.finishedAt).toBeNull()
      expect(reloaded?.nextRunAt?.getTime()).toBe(now.getTime() + 2000)

      const claimedTooEarly = await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now,
        leaseDurationMs: LEASE_MS
      })
      expect(claimedTooEarly).toBeNull()

      const claimedAfterBackoff = await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(now.getTime() + 3000),
        leaseDurationMs: LEASE_MS
      })
      expect(claimedAfterBackoff?.id).toBe(task.id)
    })

    it('sets FAILED with finishedAt when attempts are exhausted', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {},
        maxAttempts: 1
      })
      const now = new Date()
      await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now,
        leaseDurationMs: LEASE_MS
      })

      await service.failTask({ taskId: task.id, workerId: WORKER_ID, error: 'fatal', now })

      const reloaded = await service.getTaskById(task.id)
      expect(reloaded?.status).toBe(STATUS.FAILED)
      expect(reloaded?.attempts).toBe(1)
      expect(reloaded?.errorMessage).toBe('fatal')
      expect(reloaded?.nextRunAt).toBeNull()
      expect(reloaded?.finishedAt?.getTime()).toBe(now.getTime())
    })
  })

  describe('requeueRunningTasks / requeueExpiredLeases', () => {
    it('returns running tasks to PENDING and clears the lease', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })

      const requeued = await service.requeueRunningTasks({ now: new Date() })
      expect(requeued).toBe(1)

      const reloaded = await service.getTaskById(task.id)
      expect(reloaded?.status).toBe(STATUS.PENDING)
      expect(reloaded?.takenBy).toBeNull()
      expect(reloaded?.leaseUntil).toBeNull()
    })

    it('requeueExpiredLeases touches only tasks with an expired lease', async () => {
      const expiredTask = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {},
        priority: 10
      })
      const aliveTask = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.NORMALIZE_FILES,
        payload: {}
      })
      await service.claimNextRunnableTask({
        workerId: 'hung-worker',
        now: new Date(),
        leaseDurationMs: 1
      })
      await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })

      // Аренда «зависшего» воркера (1мс) истекает
      await new Promise((resolve) => setTimeout(resolve, 10))

      const requeued = await service.requeueExpiredLeases(new Date())
      expect(requeued).toBe(1)

      expect((await service.getTaskById(expiredTask.id))?.status).toBe(STATUS.PENDING)
      expect((await service.getTaskById(aliveTask.id))?.status).toBe(STATUS.RUNNING)
    })
  })

  describe('pause / resume / cancel', () => {
    it('pauses a pending task and resumes it back to PENDING', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })

      await service.pauseTask(task.id)
      expect((await service.getTaskById(task.id))?.status).toBe(STATUS.PAUSED)

      const claimedWhilePaused = await service.claimNextRunnableTask({
        workerId: WORKER_ID,
        now: new Date(),
        leaseDurationMs: LEASE_MS
      })
      expect(claimedWhilePaused).toBeNull()

      await service.resumeTask(task.id)
      expect((await service.getTaskById(task.id))?.status).toBe(STATUS.PENDING)
    })

    it('rejects resume of a task that is not paused', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })
      await expect(service.resumeTask(task.id)).rejects.toThrow()
    })

    it('cancels a task and records finishedAt', async () => {
      const task = await service.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {}
      })

      await service.cancelTask(task.id)

      const reloaded = await service.getTaskById(task.id)
      expect(reloaded?.status).toBe(STATUS.CANCELED)
      expect(reloaded?.finishedAt).toBeInstanceOf(Date)
    })
  })
})
