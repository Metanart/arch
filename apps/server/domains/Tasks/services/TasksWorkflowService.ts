import {
  STATUS,
  TTaskServerDTO,
  TTasksWorkflowServerDTO,
  TTasksWorkflowStatus,
  TTasksWorkflowWithTasksServerDTO
} from '@arch/contracts'
import { AppError } from '@arch/utils'

import { TaskRepo } from '../repo/TaskRepo'
import { TasksWorkflowRepo } from '../repo/TasksWorkflowRepo'

const appContext = {
  domain: 'Tasks' as const,
  layer: 'Service' as const,
  origin: 'TasksWorkflowService'
}

export interface ITasksWorkflowService {
  /**
   * Создать новый workflow
   */
  createWorkflow(input: {
    name: string
    sourceId?: string | null
    /** нормализованный путь исходного архива (дедуп сканера, stage 6) */
    archivePath?: string | null
  }): Promise<TTasksWorkflowServerDTO>

  /**
   * Получить workflow по id
   */
  getWorkflowById(workflowId: string): Promise<TTasksWorkflowServerDTO | null>

  /**
   * Получить workflow вместе с задачами
   */
  getWorkflowWithTasks(workflowId: string): Promise<TTasksWorkflowWithTasksServerDTO | null>

  /**
   * Получить все workflow
   */
  listWorkflows(input?: {
    status?: TTasksWorkflowStatus
    sourceId?: string
    limit?: number
    offset?: number
  }): Promise<TTasksWorkflowServerDTO[]>

  /**
   * Обновить статус workflow
   */
  updateWorkflowStatus(workflowId: string, status: TTasksWorkflowStatus): Promise<void>

  /**
   * Пересчитать статус workflow по статусам его задач
   * (вызывается оркестратором после завершения/фейла задач)
   */
  recomputeWorkflowStatus(workflowId: string): Promise<TTasksWorkflowStatus>

  /**
   * Отменить workflow: переводит все незавершённые задачи в CANCELED
   */
  cancelWorkflow(workflowId: string): Promise<void>

  /**
   * Удалить workflow (каскадно удаляет задачи)
   */
  deleteWorkflow(workflowId: string): Promise<void>
}

function ensureWorkflowFound(
  workflow: TTasksWorkflowServerDTO | null,
  workflowId: string
): asserts workflow is TTasksWorkflowServerDTO {
  if (!workflow) {
    throw new AppError({
      ...appContext,
      code: 'WORKFLOW_NOT_FOUND',
      message: `Workflow not found: ${workflowId}`
    })
  }
}

/**
 * Правила пересчёта статуса workflow по задачам:
 * - нет задач или все COMPLETED -> COMPLETED
 * - есть терминально FAILED -> FAILED
 * - есть RUNNING -> RUNNING
 * - иначе -> PENDING
 * CANCELED workflow не пересчитывается.
 */
function deriveWorkflowStatus(tasks: TTaskServerDTO[]): TTasksWorkflowStatus {
  if (tasks.length === 0) return STATUS.COMPLETED
  if (tasks.some((task) => task.status === STATUS.FAILED)) return STATUS.FAILED
  if (tasks.every((task) => task.status === STATUS.COMPLETED || task.status === STATUS.CANCELED)) {
    return STATUS.COMPLETED
  }
  if (tasks.some((task) => task.status === STATUS.RUNNING)) return STATUS.RUNNING
  return STATUS.PENDING
}

export class TasksWorkflowService implements ITasksWorkflowService {
  async createWorkflow(input: {
    name: string
    sourceId?: string | null
    archivePath?: string | null
  }): Promise<TTasksWorkflowServerDTO> {
    return TasksWorkflowRepo.create({
      name: input.name,
      sourceId: input.sourceId ?? null,
      archivePath: input.archivePath ?? null,
      status: STATUS.PENDING
    })
  }

  async getWorkflowById(workflowId: string): Promise<TTasksWorkflowServerDTO | null> {
    return TasksWorkflowRepo.getByIdOrNull(workflowId)
  }

  async getWorkflowWithTasks(workflowId: string): Promise<TTasksWorkflowWithTasksServerDTO | null> {
    return TasksWorkflowRepo.getByIdWithTasks(workflowId)
  }

  async listWorkflows(input?: {
    status?: TTasksWorkflowStatus
    sourceId?: string
    limit?: number
    offset?: number
  }): Promise<TTasksWorkflowServerDTO[]> {
    return TasksWorkflowRepo.getAllFiltered(input ?? {})
  }

  async updateWorkflowStatus(workflowId: string, status: TTasksWorkflowStatus): Promise<void> {
    await TasksWorkflowRepo.update({ id: workflowId, status })
  }

  async recomputeWorkflowStatus(workflowId: string): Promise<TTasksWorkflowStatus> {
    const workflow = await TasksWorkflowRepo.getByIdOrNull(workflowId)
    ensureWorkflowFound(workflow, workflowId)
    if (workflow.status === STATUS.CANCELED) return workflow.status
    const tasks = await TaskRepo.getByWorkflowId(workflowId)
    const derivedStatus = deriveWorkflowStatus(tasks)
    if (derivedStatus !== workflow.status) {
      await TasksWorkflowRepo.update({ id: workflowId, status: derivedStatus })
    }
    // Активируем на каждом FAILED-пересчёте, а не только на переходе:
    // идемпотентно, и закрывает окно «упали между записью статуса и активацией»
    if (derivedStatus === STATUS.FAILED) {
      await TaskRepo.activateFinalizersByWorkflowId(workflowId, new Date())
    }
    return derivedStatus
  }

  async cancelWorkflow(workflowId: string): Promise<void> {
    const workflow = await TasksWorkflowRepo.getByIdOrNull(workflowId)
    ensureWorkflowFound(workflow, workflowId)
    // Финализаторы не отменяются, а активируются — уборка должна пройти
    // и после отмены. Завершившийся позже финализатор статус не изменит:
    // recomputeWorkflowStatus не пересчитывает CANCELED workflow
    await TaskRepo.cancelActiveTasksByWorkflowId(workflowId, new Date())
    await TaskRepo.activateFinalizersByWorkflowId(workflowId, new Date())
    await TasksWorkflowRepo.update({ id: workflowId, status: STATUS.CANCELED })
  }

  async deleteWorkflow(workflowId: string): Promise<void> {
    const workflow = await TasksWorkflowRepo.getByIdOrNull(workflowId)
    ensureWorkflowFound(workflow, workflowId)
    const tasks = await TaskRepo.getByWorkflowId(workflowId)
    const hasRunningTasks = tasks.some((task) => task.status === STATUS.RUNNING)
    if (hasRunningTasks) {
      throw new AppError({
        ...appContext,
        code: 'WORKFLOW_HAS_RUNNING_TASKS',
        message: `Workflow ${workflowId} has running tasks and cannot be deleted`
      })
    }
    await TasksWorkflowRepo.remove(workflowId)
  }
}
