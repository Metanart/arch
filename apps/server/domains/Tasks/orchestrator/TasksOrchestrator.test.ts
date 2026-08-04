import 'reflect-metadata'

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { STATUS, TASK_TYPE, TTasksWorkflowServerDTO, TTaskType } from '@arch/contracts'

import { appEntities, createTestDataSource } from '@/Shared/database'

import { TaskDependencyEntity } from '../entities/TaskDependencyEntity'
import { TaskEntity } from '../entities/TaskEntity'
import { TasksWorkflowEntity } from '../entities/TasksWorkflowEntity'
import { TaskRepo } from '../repo/TaskRepo'
import { TaskDependencyService } from '../services/TaskDependencyService'
import { TaskService } from '../services/TaskService'
import { TasksWorkflowService } from '../services/TasksWorkflowService'
import { ITaskWorkerManager } from '../workers/TaskWorkerManager'

import { TasksOrchestrator } from './TasksOrchestrator'

type TCompletedHandler = (event: {
  taskId: string
  result?: unknown
  durationMs: number
}) => Promise<void>
type TFailedHandler = (event: { taskId: string; error: Error; durationMs: number }) => Promise<void>

/**
 * Управляемый мок пула воркеров: задачи «исполняются», пока тест
 * вручную не завершит их через resolveTask/rejectTask.
 */
class MockWorkerManager implements ITaskWorkerManager {
  dispatched: Array<{ taskId: string; type: TTaskType; payload: unknown }> = []
  private active = new Set<string>()
  private startedFlag = false
  private completedHandlers: TCompletedHandler[] = []
  private failedHandlers: TFailedHandler[] = []

  constructor(private readonly maxWorkers: number) {}

  async start(): Promise<void> {
    this.startedFlag = true
  }

  async stop(): Promise<void> {
    this.startedFlag = false
    this.active.clear()
  }

  hasAvailableWorker(): boolean {
    return this.startedFlag && this.active.size < this.maxWorkers
  }

  getActiveWorkerCount(): number {
    return this.active.size
  }

  getMaxWorkers(): number {
    return this.maxWorkers
  }

  executeTask(input: { taskId: string; type: TTaskType; payload: unknown }): boolean {
    if (!this.hasAvailableWorker()) return false
    this.active.add(input.taskId)
    this.dispatched.push(input)
    return true
  }

  onTaskCompleted(handler: TCompletedHandler): void {
    this.completedHandlers.push(handler)
  }

  onTaskFailed(handler: TFailedHandler): void {
    this.failedHandlers.push(handler)
  }

  onTaskProgress(): void {
    // прогресс появится на этапе 4
  }

  async resolveTask(taskId: string, result?: unknown): Promise<void> {
    this.active.delete(taskId)
    for (const handler of this.completedHandlers) {
      await handler({ taskId, result, durationMs: 1 })
    }
  }

  async rejectTask(taskId: string, error: Error): Promise<void> {
    this.active.delete(taskId)
    for (const handler of this.failedHandlers) {
      await handler({ taskId, error, durationMs: 1 })
    }
  }

  dispatchedIds(): string[] {
    return this.dispatched.map((input) => input.taskId)
  }
}

describe('TasksOrchestrator', () => {
  const dataSource = createTestDataSource(appEntities)
  const taskService = new TaskService(new TaskDependencyService())
  const workflowService = new TasksWorkflowService()
  let workerManager: MockWorkerManager
  let orchestrator: TasksOrchestrator
  let workflow: TTasksWorkflowServerDTO

  function makeOrchestrator(
    maxWorkers: number,
    options: {
      pollIntervalMs?: number
      heartbeatIntervalMs?: number
      leaseDurationMs?: number
    } = {}
  ): TasksOrchestrator {
    workerManager = new MockWorkerManager(maxWorkers)
    orchestrator = new TasksOrchestrator(taskService, workflowService, workerManager, {
      pollIntervalMs: options.pollIntervalMs ?? 50,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 60_000,
      leaseDurationMs: options.leaseDurationMs ?? 60_000,
      workerId: 'orchestrator:test'
    })
    return orchestrator
  }

  async function createTask(input: {
    dependsOnTaskIds?: string[]
    maxAttempts?: number
    payload?: unknown
  }) {
    return taskService.createTask({
      workflowId: workflow.id,
      type: TASK_TYPE.EXTRACT_ARCHIVE,
      payload: input.payload ?? {},
      maxAttempts: input.maxAttempts,
      dependsOnTaskIds: input.dependsOnTaskIds
    })
  }

  beforeAll(async () => {
    await dataSource.initialize()
  })

  beforeEach(async () => {
    await dataSource.getRepository(TaskDependencyEntity).clear()
    await dataSource.getRepository(TaskEntity).clear()
    await dataSource.getRepository(TasksWorkflowEntity).clear()
    workflow = await workflowService.createWorkflow({ name: 'test-workflow' })
  })

  afterEach(async () => {
    await orchestrator?.stop()
  })

  it('executes a DAG of tasks respecting dependencies and worker limits', async () => {
    const taskA = await createTask({})
    const taskB = await createTask({ dependsOnTaskIds: [taskA.id] })
    const taskC = await createTask({})

    await makeOrchestrator(2).start()

    // A и C уходят в работу сразу, B заблокирована зависимостью
    await vi.waitFor(() => expect(workerManager.dispatchedIds()).toHaveLength(2), {
      timeout: 2000
    })
    expect(workerManager.dispatchedIds()).toEqual(expect.arrayContaining([taskA.id, taskC.id]))

    await workerManager.resolveTask(taskA.id)

    await vi.waitFor(() => expect(workerManager.dispatchedIds()).toContain(taskB.id), {
      timeout: 2000
    })

    await workerManager.resolveTask(taskB.id)
    await workerManager.resolveTask(taskC.id)

    await vi.waitFor(
      async () => {
        const tasks = await taskService.getTasksByWorkflow(workflow.id)
        expect(tasks.every((task) => task.status === STATUS.COMPLETED)).toBe(true)
        const workflowAfter = await workflowService.getWorkflowById(workflow.id)
        expect(workflowAfter?.status).toBe(STATUS.COMPLETED)
      },
      { timeout: 2000 }
    )
  })

  it('never dispatches the same task twice under concurrent scheduling', async () => {
    // Последовательно: SQLite не умеет конкурентные транзакции
    const tasks = [
      await createTask({}),
      await createTask({}),
      await createTask({}),
      await createTask({}),
      await createTask({})
    ]

    await makeOrchestrator(2).start()
    // Конкурентные пинки планировщика
    orchestrator.notifyTasksCreated()
    void orchestrator.schedule()
    orchestrator.notifyTasksCreated()

    // Постепенно резолвим всё, что диспетчеризовано
    await vi.waitFor(
      async () => {
        for (const input of [...workerManager.dispatched]) {
          const taskDto = await taskService.getTaskById(input.taskId)
          if (taskDto?.status === STATUS.RUNNING) {
            await workerManager.resolveTask(input.taskId)
          }
        }
        const allTasks = await taskService.getTasksByWorkflow(workflow.id)
        expect(allTasks.every((task) => task.status === STATUS.COMPLETED)).toBe(true)
      },
      { timeout: 3000 }
    )

    const dispatchedIds = workerManager.dispatchedIds()
    expect(dispatchedIds).toHaveLength(tasks.length)
    expect(new Set(dispatchedIds).size).toBe(tasks.length)
  })

  it('returns a failed task to the queue with backoff while attempts remain', async () => {
    const task = await createTask({ maxAttempts: 3 })

    await makeOrchestrator(1).start()
    await vi.waitFor(() => expect(workerManager.dispatchedIds()).toContain(task.id), {
      timeout: 2000
    })

    await workerManager.rejectTask(task.id, new Error('transient failure'))

    await vi.waitFor(
      async () => {
        const taskAfter = await taskService.getTaskById(task.id)
        expect(taskAfter?.status).toBe(STATUS.PENDING)
        expect(taskAfter?.attempts).toBe(1)
        expect(taskAfter?.errorMessage).toBe('transient failure')
        expect(taskAfter?.nextRunAt!.getTime()).toBeGreaterThan(Date.now())
      },
      { timeout: 2000 }
    )
  })

  it('marks task FAILED and workflow FAILED when attempts are exhausted', async () => {
    const task = await createTask({ maxAttempts: 1 })

    await makeOrchestrator(1).start()
    await vi.waitFor(() => expect(workerManager.dispatchedIds()).toContain(task.id), {
      timeout: 2000
    })

    await workerManager.rejectTask(task.id, new Error('fatal failure'))

    await vi.waitFor(
      async () => {
        const taskAfter = await taskService.getTaskById(task.id)
        expect(taskAfter?.status).toBe(STATUS.FAILED)
        const workflowAfter = await workflowService.getWorkflowById(workflow.id)
        expect(workflowAfter?.status).toBe(STATUS.FAILED)
      },
      { timeout: 2000 }
    )
  })

  it('requeues orphaned RUNNING tasks on start and re-executes them', async () => {
    const task = await createTask({})
    const deadWorkerClaim = await taskService.claimNextRunnableTask({
      workerId: 'dead-worker',
      now: new Date(),
      leaseDurationMs: 60_000
    })
    expect(deadWorkerClaim?.id).toBe(task.id)

    await makeOrchestrator(1).start()

    await vi.waitFor(
      async () => {
        expect(workerManager.dispatchedIds()).toContain(task.id)
        const taskAfter = await taskService.getTaskById(task.id)
        expect(taskAfter?.status).toBe(STATUS.RUNNING)
        expect(taskAfter?.takenBy).toBe('orchestrator:test')
      },
      { timeout: 2000 }
    )
  })

  it('discards the result of a task canceled mid-flight and keeps running', async () => {
    const task = await createTask({})

    await makeOrchestrator(1).start()
    await vi.waitFor(() => expect(workerManager.dispatchedIds()).toContain(task.id), {
      timeout: 2000
    })

    await taskService.cancelTask(task.id)
    await workerManager.resolveTask(task.id)

    const taskAfter = await taskService.getTaskById(task.id)
    expect(taskAfter?.status).toBe(STATUS.CANCELED)

    // Оркестратор жив: новая задача уходит в работу и завершается
    const nextTask = await createTask({})
    orchestrator.notifyTasksCreated()
    await vi.waitFor(() => expect(workerManager.dispatchedIds()).toContain(nextTask.id), {
      timeout: 2000
    })
    await workerManager.resolveTask(nextTask.id)
    await vi.waitFor(
      async () => {
        const nextTaskAfter = await taskService.getTaskById(nextTask.id)
        expect(nextTaskAfter?.status).toBe(STATUS.COMPLETED)
      },
      { timeout: 2000 }
    )
  })

  it('extends leases of in-flight tasks via heartbeat', async () => {
    const task = await createTask({})

    await makeOrchestrator(1, { heartbeatIntervalMs: 30, leaseDurationMs: 60_000 }).start()
    await vi.waitFor(() => expect(workerManager.dispatchedIds()).toContain(task.id), {
      timeout: 2000
    })

    const initialLease = (await taskService.getTaskById(task.id))?.leaseUntil
    expect(initialLease).not.toBeNull()

    await vi.waitFor(
      async () => {
        const taskAfter = await taskService.getTaskById(task.id)
        expect(taskAfter?.leaseUntil!.getTime()).toBeGreaterThan(initialLease!.getTime())
      },
      { timeout: 2000 }
    )
  })

  it('requeues in-flight tasks on graceful stop', async () => {
    const task = await createTask({})

    await makeOrchestrator(1).start()
    await vi.waitFor(() => expect(workerManager.dispatchedIds()).toContain(task.id), {
      timeout: 2000
    })

    await orchestrator.stop()

    const taskAfter = await taskService.getTaskById(task.id)
    expect(taskAfter?.status).toBe(STATUS.PENDING)
    expect(taskAfter?.takenBy).toBeNull()
    expect(taskAfter?.leaseUntil).toBeNull()
  })

  it('picks up tasks whose retry backoff has elapsed via the poll timer', async () => {
    // Задача с nextRunAt в будущем создаётся ДО старта оркестратора,
    // чтобы её не успел схватить начальный schedule
    const task = await taskService.createTask({
      workflowId: workflow.id,
      type: TASK_TYPE.EXTRACT_ARCHIVE,
      payload: {}
    })
    await TaskRepo.update({ id: task.id, nextRunAt: new Date(Date.now() + 100) })

    await makeOrchestrator(1, { pollIntervalMs: 25 }).start()
    expect(workerManager.dispatchedIds()).toHaveLength(0)

    await vi.waitFor(() => expect(workerManager.dispatchedIds()).toContain(task.id), {
      timeout: 2000
    })
  })

  it('does not double-handle events after a stop/start cycle', async () => {
    const completeSpy = vi.spyOn(taskService, 'completeTask')

    await makeOrchestrator(1).start()
    await orchestrator.stop()
    await orchestrator.start()

    const task = await createTask({})
    orchestrator.notifyTasksCreated()
    await vi.waitFor(() => expect(workerManager.dispatchedIds()).toContain(task.id), {
      timeout: 2000
    })

    await workerManager.resolveTask(task.id)

    await vi.waitFor(
      async () => {
        const taskAfter = await taskService.getTaskById(task.id)
        expect(taskAfter?.status).toBe(STATUS.COMPLETED)
      },
      { timeout: 2000 }
    )
    expect(completeSpy).toHaveBeenCalledTimes(1)
    completeSpy.mockRestore()
  })
})
