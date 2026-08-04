import { STATUS, TTaskServerDTO, TTaskType } from '@arch/contracts'
import { AppError } from '@arch/utils'

import { TaskRepo } from '../repo/TaskRepo'

import { ITaskDependencyService, TaskDependencyService } from './TaskDependencyService'

const appContext = { domain: 'Tasks' as const, layer: 'Service' as const, origin: 'TaskService' }

function ensureTaskFound(
  task: TTaskServerDTO | null,
  taskId: string
): asserts task is TTaskServerDTO {
  if (!task) {
    throw new AppError({
      ...appContext,
      code: 'TASK_NOT_FOUND',
      message: `Task not found: ${taskId}`
    })
  }
}

/**
 * Диагностика неудавшегося условного обновления: задача исчезла,
 * принадлежит другому воркеру или уже не RUNNING (например, отменена)
 */
async function throwOwnershipError(taskId: string, workerId: string): Promise<never> {
  const taskDto = await TaskRepo.getByIdOrNull(taskId)
  ensureTaskFound(taskDto, taskId)
  if (taskDto.takenBy !== workerId) {
    throw new AppError({
      ...appContext,
      code: 'TASK_NOT_OWNED_BY_WORKER',
      message: `Task ${taskId} is not owned by worker ${workerId}`
    })
  }
  // Сюда же попадает узкое окно «задача была потеряна и переполучена этим же
  // воркером между неудавшимся UPDATE и диагностическим чтением» — тогда
  // наблюдаемый статус может быть даже RUNNING, поэтому формулировка обтекаемая
  throw new AppError({
    ...appContext,
    code: 'TASK_NOT_RUNNING',
    message: `Task ${taskId} conditional update failed (observed status: ${taskDto.status})`
  })
}

/** Коды ошибок, означающие «задача больше не наша» (в отличие от временных сбоев БД) */
export const TASK_OWNERSHIP_ERROR_CODES = [
  'TASK_NOT_FOUND',
  'TASK_NOT_OWNED_BY_WORKER',
  'TASK_NOT_RUNNING'
] as const

export function isTaskOwnershipError(error: unknown): boolean {
  return (
    error instanceof AppError &&
    (TASK_OWNERSHIP_ERROR_CODES as readonly string[]).includes(String(error.code))
  )
}

export interface ITaskService {
  createTask(input: {
    workflowId: string
    type: TTaskType
    payload: unknown
    priority?: number
    predictedWeight?: number
    maxAttempts?: number
    dependsOnTaskIds?: string[]
    /** финализатор: активируется при FAILED/CANCELED workflow */
    isFinalizer?: boolean
  }): Promise<TTaskServerDTO>

  createTasksBatch(input: {
    workflowId: string
    tasks: Array<{
      type: TTaskType
      payload: unknown
      priority?: number
      predictedWeight?: number
      maxAttempts?: number
      dependsOnTaskIds?: string[]
      /** зависимости от задач этого же батча (только строго меньшие индексы) */
      dependsOnIndexes?: number[]
      /** финализатор: активируется при FAILED/CANCELED workflow */
      isFinalizer?: boolean
    }>
  }): Promise<TTaskServerDTO[]>

  claimNextRunnableTask(input: {
    workerId: string
    now: Date
    leaseDurationMs: number
  }): Promise<TTaskServerDTO | null>

  heartbeat(input: {
    taskId: string
    workerId: string
    now: Date
    leaseDurationMs: number
  }): Promise<void>

  completeTask(input: { taskId: string; workerId: string; finishedAt: Date }): Promise<void>

  /**
   * Обновить прогресс исполняющейся задачи. Заодно продлевает lease:
   * активно прогрессирующая задача не может потерять аренду.
   */
  updateTaskProgress(input: {
    taskId: string
    workerId: string
    now: Date
    leaseDurationMs: number
    step?: string
    progressCurrent?: number
    progressTotal?: number
  }): Promise<void>

  failTask(input: { taskId: string; workerId: string; error: string; now: Date }): Promise<void>

  pauseTask(taskId: string): Promise<void>

  resumeTask(taskId: string): Promise<void>

  cancelTask(taskId: string): Promise<void>

  getTaskById(taskId: string): Promise<TTaskServerDTO | null>

  getTasksByWorkflow(workflowId: string): Promise<TTaskServerDTO[]>

  /**
   * Вернуть RUNNING-задачи в PENDING (для graceful shutdown и recovery после падения).
   * Без taskIds — все RUNNING-задачи.
   */
  requeueRunningTasks(input: { now: Date; taskIds?: string[] }): Promise<number>

  /**
   * Вернуть в PENDING задачи с истёкшей арендой (зависшие воркеры)
   */
  requeueExpiredLeases(now: Date): Promise<number>
}

export class TaskService implements ITaskService {
  constructor(
    private readonly dependencyService: ITaskDependencyService = new TaskDependencyService()
  ) {}

  async createTask(input: {
    workflowId: string
    type: TTaskType
    payload: unknown
    priority?: number
    predictedWeight?: number
    maxAttempts?: number
    dependsOnTaskIds?: string[]
    isFinalizer?: boolean
  }): Promise<TTaskServerDTO> {
    return TaskRepo.createTaskWithDependencies({
      workflowId: input.workflowId,
      type: input.type,
      payload: input.payload,
      priority: input.priority,
      predictedWeight: input.predictedWeight,
      maxAttempts: input.maxAttempts,
      dependsOnTaskIds: input.dependsOnTaskIds,
      isFinalizer: input.isFinalizer
    })
  }

  async createTasksBatch(input: {
    workflowId: string
    tasks: Array<{
      type: TTaskType
      payload: unknown
      priority?: number
      predictedWeight?: number
      maxAttempts?: number
      dependsOnTaskIds?: string[]
      dependsOnIndexes?: number[]
      isFinalizer?: boolean
    }>
  }): Promise<TTaskServerDTO[]> {
    return TaskRepo.createTasksBatch({
      workflowId: input.workflowId,
      tasks: input.tasks.map((taskInput) => ({
        type: taskInput.type,
        payload: taskInput.payload,
        priority: taskInput.priority,
        predictedWeight: taskInput.predictedWeight,
        maxAttempts: taskInput.maxAttempts,
        dependsOnTaskIds: taskInput.dependsOnTaskIds,
        dependsOnIndexes: taskInput.dependsOnIndexes,
        isFinalizer: taskInput.isFinalizer
      }))
    })
  }

  async claimNextRunnableTask(input: {
    workerId: string
    now: Date
    leaseDurationMs: number
  }): Promise<TTaskServerDTO | null> {
    // @TODO(производительность): грузит всех кандидатов без LIMIT и проверяет
    // зависимости по одному запросу на кандидата — O(n²) на больших очередях.
    // При необходимости: LIMIT + JOIN по незакрытым зависимостям.
    const candidates = await TaskRepo.getPendingRunnable(input.now)
    const available = candidates.filter(
      (candidateTaskDto) =>
        candidateTaskDto.leaseUntil == null ||
        candidateTaskDto.leaseUntil.getTime() < input.now.getTime()
    )
    for (const candidateTaskDto of available) {
      const resolved = await this.dependencyService.areDependenciesResolved(candidateTaskDto.id)
      if (!resolved) continue
      const claimed = await TaskRepo.tryClaimTask(
        candidateTaskDto.id,
        input.workerId,
        input.now,
        input.leaseDurationMs
      )
      if (claimed) return claimed
    }
    return null
  }

  async heartbeat(input: {
    taskId: string
    workerId: string
    now: Date
    leaseDurationMs: number
  }): Promise<void> {
    const updated = await TaskRepo.updateIfOwnedAndRunning(input.taskId, input.workerId, {
      leaseUntil: new Date(input.now.getTime() + input.leaseDurationMs)
    })
    if (!updated) await throwOwnershipError(input.taskId, input.workerId)
  }

  async updateTaskProgress(input: {
    taskId: string
    workerId: string
    now: Date
    leaseDurationMs: number
    step?: string
    progressCurrent?: number
    progressTotal?: number
  }): Promise<void> {
    const updated = await TaskRepo.updateIfOwnedAndRunning(input.taskId, input.workerId, {
      leaseUntil: new Date(input.now.getTime() + input.leaseDurationMs),
      ...(input.step !== undefined ? { step: input.step } : {}),
      ...(input.progressCurrent !== undefined ? { progressCurrent: input.progressCurrent } : {}),
      ...(input.progressTotal !== undefined ? { progressTotal: input.progressTotal } : {})
    })
    if (!updated) await throwOwnershipError(input.taskId, input.workerId)
  }

  async completeTask(input: { taskId: string; workerId: string; finishedAt: Date }): Promise<void> {
    const updated = await TaskRepo.updateIfOwnedAndRunning(input.taskId, input.workerId, {
      status: STATUS.COMPLETED,
      takenBy: null,
      leaseUntil: null,
      finishedAt: input.finishedAt
    })
    if (!updated) await throwOwnershipError(input.taskId, input.workerId)
  }

  async failTask(input: {
    taskId: string
    workerId: string
    error: string
    now: Date
  }): Promise<void> {
    const taskDto = await TaskRepo.getByIdOrNull(input.taskId)
    ensureTaskFound(taskDto, input.taskId)
    const attempts = (taskDto.attempts ?? 0) + 1
    const maxAttempts = taskDto.maxAttempts ?? 3
    const nextRunAt = new Date(input.now.getTime() + 1000 * Math.pow(2, attempts))
    const patch =
      attempts >= maxAttempts
        ? {
            status: STATUS.FAILED,
            takenBy: null,
            leaseUntil: null,
            errorMessage: input.error,
            attempts,
            nextRunAt: null,
            finishedAt: input.now
          }
        : {
            status: STATUS.PENDING,
            takenBy: null,
            leaseUntil: null,
            errorMessage: input.error,
            attempts,
            nextRunAt
          }
    const updated = await TaskRepo.updateIfOwnedAndRunning(input.taskId, input.workerId, patch)
    if (!updated) await throwOwnershipError(input.taskId, input.workerId)
  }

  async pauseTask(taskId: string): Promise<void> {
    const taskDto = await TaskRepo.getByIdOrNull(taskId)
    ensureTaskFound(taskDto, taskId)
    if (taskDto.status !== STATUS.PENDING && taskDto.status !== STATUS.RUNNING) {
      throw new AppError({
        ...appContext,
        code: 'INVALID_TASK_STATE',
        message: `Task ${taskId} cannot be paused from status ${taskDto.status}`
      })
    }
    await TaskRepo.update({ id: taskId, status: STATUS.PAUSED })
  }

  async resumeTask(taskId: string): Promise<void> {
    const taskDto = await TaskRepo.getByIdOrNull(taskId)
    ensureTaskFound(taskDto, taskId)
    if (taskDto.status !== STATUS.PAUSED) {
      throw new AppError({
        ...appContext,
        code: 'INVALID_TASK_STATE',
        message: `Task ${taskId} is not PAUSED, cannot resume`
      })
    }
    await TaskRepo.update({ id: taskId, status: STATUS.PENDING, nextRunAt: new Date() })
  }

  async cancelTask(taskId: string): Promise<void> {
    const taskDto = await TaskRepo.getByIdOrNull(taskId)
    ensureTaskFound(taskDto, taskId)
    await TaskRepo.update({
      id: taskId,
      status: STATUS.CANCELED,
      takenBy: null,
      leaseUntil: null,
      finishedAt: new Date()
    })
  }

  async getTaskById(taskId: string): Promise<TTaskServerDTO | null> {
    return TaskRepo.getByIdOrNull(taskId)
  }

  async getTasksByWorkflow(workflowId: string): Promise<TTaskServerDTO[]> {
    return TaskRepo.getByWorkflowId(workflowId)
  }

  async requeueRunningTasks(input: { now: Date; taskIds?: string[] }): Promise<number> {
    return TaskRepo.requeueRunningTasks(input.now, input.taskIds)
  }

  async requeueExpiredLeases(now: Date): Promise<number> {
    return TaskRepo.requeueExpiredLeases(now)
  }
}
