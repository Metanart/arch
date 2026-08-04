import { STATUS } from '@arch/contracts'
import { AppError } from '@arch/utils'

import { TaskDependencyRepo } from '../repo/TaskDependencyRepo'
import { TaskRepo } from '../repo/TaskRepo'

const appContext = {
  domain: 'Tasks' as const,
  layer: 'Service' as const,
  origin: 'TaskDependencyService'
}

export interface ITaskDependencyService {
  /**
   * Добавить зависимость между задачами
   * taskId зависит от dependsOnTaskId
   */
  addDependency(input: { taskId: string; dependsOnTaskId: string }): Promise<void>

  /**
   * Добавить несколько зависимостей сразу
   */
  addDependencies(
    dependencies: Array<{
      taskId: string
      dependsOnTaskId: string
    }>
  ): Promise<void>

  /**
   * Получить задачи, от которых зависит указанная задача
   */
  getDependencies(taskId: string): Promise<string[]>

  /**
   * Получить задачи, которые зависят от указанной задачи
   */
  getDependents(taskId: string): Promise<string[]>

  /**
   * Проверить, разрешены ли зависимости задачи
   * (все dependsOnTask имеют status = COMPLETED)
   */
  areDependenciesResolved(taskId: string): Promise<boolean>

  /**
   * Получить незавершённые зависимости задачи
   */
  getUnresolvedDependencies(taskId: string): Promise<string[]>

  /**
   * Удалить зависимость
   * Возвращает false, если такой зависимости не было
   */
  removeDependency(input: { taskId: string; dependsOnTaskId: string }): Promise<boolean>

  /**
   * Удалить все зависимости задачи
   * Возвращает количество удалённых зависимостей
   */
  removeAllDependencies(taskId: string): Promise<number>
}

/**
 * Проверяет, достижима ли задача targetTaskId из задачи startTaskId
 * по существующим рёбрам зависимостей (DFS). Используется для защиты от циклов.
 */
async function isReachable(startTaskId: string, targetTaskId: string): Promise<boolean> {
  const visited = new Set<string>()
  const stack = [startTaskId]
  while (stack.length > 0) {
    const currentTaskId = stack.pop()!
    if (currentTaskId === targetTaskId) return true
    if (visited.has(currentTaskId)) continue
    visited.add(currentTaskId)
    const dependencyTaskIds = await TaskDependencyRepo.getDependencyTaskIdsByTaskId(currentTaskId)
    stack.push(...dependencyTaskIds)
  }
  return false
}

async function ensureDependencyIsValid(taskId: string, dependsOnTaskId: string): Promise<void> {
  if (taskId === dependsOnTaskId) {
    throw new AppError({
      ...appContext,
      code: 'TASK_DEPENDENCY_SELF',
      message: `Task ${taskId} cannot depend on itself`
    })
  }
  const createsCycle = await isReachable(dependsOnTaskId, taskId)
  if (createsCycle) {
    throw new AppError({
      ...appContext,
      code: 'TASK_DEPENDENCY_CYCLE',
      message: `Dependency ${taskId} -> ${dependsOnTaskId} would create a cycle`
    })
  }
}

export class TaskDependencyService implements ITaskDependencyService {
  async addDependency(input: { taskId: string; dependsOnTaskId: string }): Promise<void> {
    await ensureDependencyIsValid(input.taskId, input.dependsOnTaskId)
    await TaskDependencyRepo.create({
      taskId: input.taskId,
      dependsOnTaskId: input.dependsOnTaskId
    })
  }

  async addDependencies(
    dependencies: Array<{ taskId: string; dependsOnTaskId: string }>
  ): Promise<void> {
    for (const dependency of dependencies) {
      await this.addDependency(dependency)
    }
  }

  async getDependencies(taskId: string): Promise<string[]> {
    return TaskDependencyRepo.getDependencyTaskIdsByTaskId(taskId)
  }

  async getDependents(taskId: string): Promise<string[]> {
    return TaskDependencyRepo.getDependentTaskIdsByDependsOnTaskId(taskId)
  }

  async areDependenciesResolved(taskId: string): Promise<boolean> {
    const unresolved = await this.getUnresolvedDependencies(taskId)
    return unresolved.length === 0
  }

  async getUnresolvedDependencies(taskId: string): Promise<string[]> {
    const dependencyTaskIds = await TaskDependencyRepo.getDependencyTaskIdsByTaskId(taskId)
    if (dependencyTaskIds.length === 0) return []
    const unresolvedTaskIds: string[] = []
    for (const dependencyTaskId of dependencyTaskIds) {
      const taskDto = await TaskRepo.getByIdOrNull(dependencyTaskId)
      if (!taskDto || taskDto.status !== STATUS.COMPLETED) {
        unresolvedTaskIds.push(dependencyTaskId)
      }
    }
    return unresolvedTaskIds
  }

  async removeDependency(input: { taskId: string; dependsOnTaskId: string }): Promise<boolean> {
    return TaskDependencyRepo.removeByPair(input.taskId, input.dependsOnTaskId)
  }

  async removeAllDependencies(taskId: string): Promise<number> {
    return TaskDependencyRepo.removeAllByTaskId(taskId)
  }
}
