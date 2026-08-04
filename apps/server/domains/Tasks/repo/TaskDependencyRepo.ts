import {
  TaskDependencyServerSchema,
  TCreateTaskDependencyServerDTO,
  TTaskDependencyServerDTO,
  TUpdateTaskDependencyServerDTO
} from '@arch/contracts'

import { getDataSource } from '@/Shared/database'
import { createEntity, findEntities, findEntity, removeEntity, updateEntity } from '@/Shared/repo'

import { TaskDependencyEntity } from '../entities/TaskDependencyEntity'

async function createTaskDependency(
  taskDependencyDto: TCreateTaskDependencyServerDTO
): Promise<TTaskDependencyServerDTO> {
  return createEntity<TaskDependencyEntity, TTaskDependencyServerDTO>(
    TaskDependencyEntity,
    TaskDependencyServerSchema,
    taskDependencyDto
  )
}

async function getAllTaskDependencies(): Promise<TTaskDependencyServerDTO[]> {
  return findEntities<TaskDependencyEntity, TTaskDependencyServerDTO>(
    TaskDependencyEntity,
    TaskDependencyServerSchema
  )
}

async function getTaskDependencyById(id: string): Promise<TTaskDependencyServerDTO> {
  return findEntity<TaskDependencyEntity, TTaskDependencyServerDTO>(
    TaskDependencyEntity,
    TaskDependencyServerSchema,
    { id }
  )
}

async function updateTaskDependency(
  taskDependencyDto: TUpdateTaskDependencyServerDTO
): Promise<TTaskDependencyServerDTO> {
  return updateEntity<TaskDependencyEntity, TTaskDependencyServerDTO>(
    TaskDependencyEntity,
    TaskDependencyServerSchema,
    { id: taskDependencyDto.id },
    taskDependencyDto
  )
}

async function removeTaskDependency(id: string): Promise<boolean> {
  return removeEntity<TaskDependencyEntity>(TaskDependencyEntity, { id })
}

async function getDependencyTaskIdsByTaskId(taskId: string): Promise<string[]> {
  const taskDependencyRepository = getDataSource().getRepository(TaskDependencyEntity)
  const dependencyRows = await taskDependencyRepository.find({ where: { taskId } })
  return dependencyRows.map((dependencyRow) => dependencyRow.dependsOnTaskId)
}

async function getDependentTaskIdsByDependsOnTaskId(dependsOnTaskId: string): Promise<string[]> {
  const taskDependencyRepository = getDataSource().getRepository(TaskDependencyEntity)
  const dependencyRows = await taskDependencyRepository.find({ where: { dependsOnTaskId } })
  return dependencyRows.map((dependencyRow) => dependencyRow.taskId)
}

async function createTaskDependenciesBatch(
  dependencies: Array<{ taskId: string; dependsOnTaskId: string }>
): Promise<void> {
  if (dependencies.length === 0) return
  const taskDependencyRepository = getDataSource().getRepository(TaskDependencyEntity)
  await taskDependencyRepository.save(taskDependencyRepository.create(dependencies))
}

async function removeTaskDependencyByPair(
  taskId: string,
  dependsOnTaskId: string
): Promise<boolean> {
  const taskDependencyRepository = getDataSource().getRepository(TaskDependencyEntity)
  const result = await taskDependencyRepository.delete({ taskId, dependsOnTaskId })
  return (result.affected ?? 0) > 0
}

async function removeAllTaskDependenciesByTaskId(taskId: string): Promise<number> {
  const taskDependencyRepository = getDataSource().getRepository(TaskDependencyEntity)
  const result = await taskDependencyRepository.delete({ taskId })
  return result.affected ?? 0
}

export const TaskDependencyRepo = {
  create: createTaskDependency,
  createBatch: createTaskDependenciesBatch,
  getAll: getAllTaskDependencies,
  getById: getTaskDependencyById,
  getDependencyTaskIdsByTaskId,
  getDependentTaskIdsByDependsOnTaskId,
  update: updateTaskDependency,
  remove: removeTaskDependency,
  removeByPair: removeTaskDependencyByPair,
  removeAllByTaskId: removeAllTaskDependenciesByTaskId
}
