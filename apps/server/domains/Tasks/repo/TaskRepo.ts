import { FindOptionsWhere, In, LessThan, LessThanOrEqual } from 'typeorm'

import {
  STATUS,
  TaskServerSchema,
  TCreateTaskServerDTO,
  TTaskServerDTO,
  TTaskType,
  TUpdateTaskServerDTO
} from '@arch/contracts'
import { AppError } from '@arch/utils'

import { getDataSource } from '@/Shared/database'
import {
  createEntity,
  createEntityBatch,
  findEntities,
  getEntityById,
  removeEntity,
  updateEntity
} from '@/Shared/repo'

import { TaskDependencyEntity } from '../entities/TaskDependencyEntity'
import { TaskEntity } from '../entities/TaskEntity'

async function createTask(taskDto: TCreateTaskServerDTO): Promise<TTaskServerDTO> {
  return createEntity<TaskEntity, TTaskServerDTO>(TaskEntity, TaskServerSchema, taskDto)
}

async function getByIdOrNull(id: string): Promise<TTaskServerDTO | null> {
  return getEntityById<TaskEntity, TTaskServerDTO>(TaskEntity, TaskServerSchema, id)
}

async function getByWorkflowId(workflowId: string): Promise<TTaskServerDTO[]> {
  return findEntities<TaskEntity, TTaskServerDTO>(TaskEntity, TaskServerSchema, { workflowId })
}

async function updateTask(taskDto: TUpdateTaskServerDTO): Promise<TTaskServerDTO> {
  return updateEntity<TaskEntity, TTaskServerDTO>(
    TaskEntity,
    TaskServerSchema,
    { id: taskDto.id },
    taskDto
  )
}

async function removeTask(id: string): Promise<boolean> {
  return removeEntity<TaskEntity>(TaskEntity, { id })
}

async function getPendingRunnable(now: Date): Promise<TTaskServerDTO[]> {
  const taskRepository = getDataSource().getRepository(TaskEntity)
  const entities = await taskRepository.find({
    where: {
      status: STATUS.PENDING,
      nextRunAt: LessThanOrEqual(now)
    },
    order: { priority: 'DESC' }
  })
  return entities.map((entity) => TaskServerSchema.parse(entity))
}

async function tryClaimTask(
  taskId: string,
  workerId: string,
  now: Date,
  leaseDurationMs: number
): Promise<TTaskServerDTO | null> {
  return getDataSource().transaction(async (entityManager) => {
    const taskRepository = entityManager.getRepository(TaskEntity)
    const result = await taskRepository.update(
      { id: taskId, status: STATUS.PENDING },
      {
        takenBy: workerId,
        leaseUntil: new Date(now.getTime() + leaseDurationMs),
        status: STATUS.RUNNING,
        startedAt: now
      }
    )
    if (result.affected !== 1) return null
    const entity = await taskRepository.findOne({ where: { id: taskId } })
    return entity ? TaskServerSchema.parse(entity) : null
  })
}

/**
 * Условное обновление: применяется только если задача всё ещё RUNNING
 * и принадлежит воркеру. Защита от гонки с cancelTask: отмена, успевшая
 * между чтением и записью, не будет затёрта.
 */
async function updateIfOwnedAndRunning(
  taskId: string,
  workerId: string,
  patch: Partial<
    Pick<
      TaskEntity,
      | 'status'
      | 'takenBy'
      | 'leaseUntil'
      | 'attempts'
      | 'nextRunAt'
      | 'finishedAt'
      | 'errorMessage'
      | 'step'
      | 'progressCurrent'
      | 'progressTotal'
    >
  >
): Promise<boolean> {
  const taskRepository = getDataSource().getRepository(TaskEntity)
  const result = await taskRepository.update(
    { id: taskId, takenBy: workerId, status: STATUS.RUNNING },
    patch
  )
  return (result.affected ?? 0) === 1
}

async function requeueRunningTasks(now: Date, taskIds?: string[]): Promise<number> {
  const taskRepository = getDataSource().getRepository(TaskEntity)
  const where: FindOptionsWhere<TaskEntity> = { status: STATUS.RUNNING }
  if (taskIds) {
    if (taskIds.length === 0) return 0
    where.id = In(taskIds)
  }
  const result = await taskRepository.update(where, {
    status: STATUS.PENDING,
    takenBy: null,
    leaseUntil: null,
    nextRunAt: now
  })
  return result.affected ?? 0
}

async function requeueExpiredLeases(now: Date): Promise<number> {
  const taskRepository = getDataSource().getRepository(TaskEntity)
  const result = await taskRepository.update(
    { status: STATUS.RUNNING, leaseUntil: LessThan(now) },
    {
      status: STATUS.PENDING,
      takenBy: null,
      leaseUntil: null,
      nextRunAt: now
    }
  )
  return result.affected ?? 0
}

/** Отменяет активные задачи workflow, кроме финализаторов — их отмена
 * оставила бы temp-каталоги неубранными (финализаторы активируются отдельно) */
async function cancelActiveTasksByWorkflowId(
  workflowId: string,
  canceledAt: Date
): Promise<number> {
  const taskRepository = getDataSource().getRepository(TaskEntity)
  const result = await taskRepository.update(
    {
      workflowId,
      isFinalizer: false,
      status: In([STATUS.PENDING, STATUS.RUNNING, STATUS.PAUSED])
    },
    {
      status: STATUS.CANCELED,
      takenBy: null,
      leaseUntil: null,
      finishedAt: canceledAt
    }
  )
  return result.affected ?? 0
}

/**
 * Активация финализаторов workflow: снять зависимости и перевести в PENDING,
 * чтобы планировщик забрал их немедленно. Затрагивает только PENDING/PAUSED
 * финализаторы (RUNNING уже исполняется, терминальные не трогаем) — повторный
 * вызов идемпотентен. Снятие зависимостей и смена статуса — одна транзакция.
 */
async function activateFinalizersByWorkflowId(workflowId: string, now: Date): Promise<number> {
  return getDataSource().transaction(async (entityManager) => {
    const taskRepository = entityManager.getRepository(TaskEntity)
    const taskDependencyRepository = entityManager.getRepository(TaskDependencyEntity)
    const finalizers = await taskRepository.find({
      select: ['id'],
      where: {
        workflowId,
        isFinalizer: true,
        status: In([STATUS.PENDING, STATUS.PAUSED])
      }
    })
    if (finalizers.length === 0) return 0
    const finalizerIds = finalizers.map((finalizer) => finalizer.id)
    await taskDependencyRepository.delete({ taskId: In(finalizerIds) })
    await taskRepository.update(
      { id: In(finalizerIds) },
      { status: STATUS.PENDING, takenBy: null, leaseUntil: null, nextRunAt: now }
    )
    return finalizerIds.length
  })
}

type CreateTaskWithDependenciesInput = {
  workflowId: string
  type: TTaskType
  payload: unknown
  priority?: number
  predictedWeight?: number
  maxAttempts?: number
  dependsOnTaskIds?: string[]
  isFinalizer?: boolean
}

async function createTaskWithDependencies(
  input: CreateTaskWithDependenciesInput
): Promise<TTaskServerDTO> {
  return getDataSource().transaction(async (entityManager) => {
    const taskRepository = entityManager.getRepository(TaskEntity)
    const taskDependencyRepository = entityManager.getRepository(TaskDependencyEntity)
    const taskPayload = {
      workflowId: input.workflowId,
      type: input.type,
      status: STATUS.PENDING,
      payload: input.payload,
      priority: input.priority ?? 0,
      predictedWeight: input.predictedWeight ?? 0,
      maxAttempts: input.maxAttempts ?? 3,
      isFinalizer: input.isFinalizer ?? false,
      nextRunAt: new Date()
    }
    const savedTask = await taskRepository.save(taskRepository.create(taskPayload))
    const dependencyPayloads = (input.dependsOnTaskIds ?? []).map((dependsOnTaskId) => ({
      taskId: savedTask.id,
      dependsOnTaskId
    }))
    if (dependencyPayloads.length > 0) {
      await taskDependencyRepository.save(taskDependencyRepository.create(dependencyPayloads))
    }
    return TaskServerSchema.parse(savedTask)
  })
}

type CreateTasksBatchTaskInput = {
  type: TTaskType
  payload: unknown
  priority?: number
  predictedWeight?: number
  maxAttempts?: number
  isFinalizer?: boolean
  dependsOnTaskIds?: string[]
  /**
   * Зависимости от задач этого же батча по индексу. Разрешены только строго
   * меньшие индексы — циклы невозможны по построению.
   */
  dependsOnIndexes?: number[]
}

type CreateTasksBatchInput = {
  workflowId: string
  tasks: CreateTasksBatchTaskInput[]
}

function ensureBatchIndexesValid(tasks: CreateTasksBatchTaskInput[]): void {
  tasks.forEach((taskInput, taskIndex) => {
    for (const dependsOnIndex of taskInput.dependsOnIndexes ?? []) {
      const isValid =
        Number.isInteger(dependsOnIndex) && dependsOnIndex >= 0 && dependsOnIndex < taskIndex
      if (!isValid) {
        throw new AppError({
          domain: 'Tasks',
          layer: 'Database',
          origin: 'TaskRepo',
          code: 'TASK_BATCH_INDEX_INVALID',
          message: `Task at index ${taskIndex} depends on invalid batch index ${dependsOnIndex} (only strictly smaller indexes are allowed)`,
          details: { taskIndex, dependsOnIndex }
        })
      }
    }
  })
}

async function createTasksBatch(input: CreateTasksBatchInput): Promise<TTaskServerDTO[]> {
  // до транзакции: невалидный вход не должен ничего персистить
  ensureBatchIndexesValid(input.tasks)
  const now = new Date()
  const taskRows: Array<Partial<TaskEntity>> = input.tasks.map((taskInput) => ({
    workflowId: input.workflowId,
    type: taskInput.type,
    status: STATUS.PENDING,
    payload: taskInput.payload,
    priority: taskInput.priority ?? 0,
    predictedWeight: taskInput.predictedWeight ?? 0,
    maxAttempts: taskInput.maxAttempts ?? 3,
    isFinalizer: taskInput.isFinalizer ?? false,
    nextRunAt: now
  }))
  return getDataSource().transaction(async (entityManager) => {
    const savedTasks = await createEntityBatch<TaskEntity, TTaskServerDTO>(
      TaskEntity,
      TaskServerSchema,
      taskRows,
      entityManager
    )
    const taskDependencyRepository = entityManager.getRepository(TaskDependencyEntity)
    const dependencyPayloads: Array<{ taskId: string; dependsOnTaskId: string }> = []
    input.tasks.forEach((taskInput, index) => {
      const taskId = savedTasks[index]!.id
      for (const dependsOnTaskId of taskInput.dependsOnTaskIds ?? []) {
        dependencyPayloads.push({ taskId, dependsOnTaskId })
      }
      // интра-батчевые рёбра: индексы валидированы выше, после сохранения
      // резолвятся в реальные id того же батча
      for (const dependsOnIndex of taskInput.dependsOnIndexes ?? []) {
        dependencyPayloads.push({ taskId, dependsOnTaskId: savedTasks[dependsOnIndex]!.id })
      }
    })
    if (dependencyPayloads.length > 0) {
      await taskDependencyRepository.save(taskDependencyRepository.create(dependencyPayloads))
    }
    return savedTasks
  })
}

export const TaskRepo = {
  create: createTask,
  getByIdOrNull,
  getByWorkflowId,
  getPendingRunnable,
  tryClaimTask,
  updateIfOwnedAndRunning,
  requeueRunningTasks,
  requeueExpiredLeases,
  cancelActiveTasksByWorkflowId,
  activateFinalizersByWorkflowId,
  createTaskWithDependencies,
  createTasksBatch,
  update: updateTask,
  remove: removeTask
}
