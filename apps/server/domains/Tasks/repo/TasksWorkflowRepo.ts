import { FindOptionsWhere, In, IsNull, Not } from 'typeorm'

import {
  STATUS,
  TasksWorkflowServerSchema,
  TasksWorkflowWithTasksServerSchema,
  TCreateTasksWorkflowServerDTO,
  TTasksWorkflowServerDTO,
  TTasksWorkflowStatus,
  TTasksWorkflowWithTasksServerDTO,
  TUpdateTasksWorkflowServerDTO
} from '@arch/contracts'
import { AppError } from '@arch/utils'

import { getDataSource } from '@/Shared/database'
import { createEntity, removeEntity, updateEntity } from '@/Shared/repo'
import { toPathKey } from '@/Shared/utils'

import { TasksWorkflowEntity } from '../entities/TasksWorkflowEntity'

function mapCreateDtoToEntityPayload(dto: TCreateTasksWorkflowServerDTO): {
  name: string
  status: TCreateTasksWorkflowServerDTO['status']
  archivePath: string | null
  source?: { id: string }
} {
  const { sourceId, ...rest } = dto
  return {
    ...rest,
    // явный null: схема ответа требует ключ, а save возвращает только заданные поля
    archivePath: dto.archivePath ?? null,
    ...(sourceId != null ? { source: { id: sourceId } } : {})
  }
}

async function createTasksWorkflow(
  tasksWorkflowDto: TCreateTasksWorkflowServerDTO
): Promise<TTasksWorkflowServerDTO> {
  return createEntity<TasksWorkflowEntity, TTasksWorkflowServerDTO>(
    TasksWorkflowEntity,
    TasksWorkflowServerSchema,
    mapCreateDtoToEntityPayload(tasksWorkflowDto)
  )
}

async function getAllTasksWorkflows(): Promise<TTasksWorkflowServerDTO[]> {
  const tasksWorkflowRepository = getDataSource().getRepository(TasksWorkflowEntity)
  const entities = await tasksWorkflowRepository.find({ relations: ['source'] })
  return entities.map((entity) => TasksWorkflowServerSchema.parse(entity))
}

async function getTasksWorkflowById(id: string): Promise<TTasksWorkflowServerDTO> {
  const tasksWorkflowRepository = getDataSource().getRepository(TasksWorkflowEntity)
  const entity = await tasksWorkflowRepository.findOne({ where: { id }, relations: ['source'] })
  if (!entity) {
    throw new AppError({
      domain: 'Tasks',
      layer: 'Database',
      origin: 'getTasksWorkflowById',
      message: 'Workflow not found',
      code: 'DB_ENTITY_NOT_FOUND'
    })
  }
  return TasksWorkflowServerSchema.parse(entity)
}

function mapUpdateDtoToEntityPayload(dto: TUpdateTasksWorkflowServerDTO): {
  status: TUpdateTasksWorkflowServerDTO['status']
  name?: string
  source?: { id: string } | null
} {
  const { sourceId, ...rest } = dto
  return {
    ...rest,
    ...(sourceId !== undefined ? { source: sourceId != null ? { id: sourceId } : null } : {})
  }
}

async function updateTasksWorkflow(
  tasksWorkflowDto: TUpdateTasksWorkflowServerDTO
): Promise<TTasksWorkflowServerDTO> {
  return updateEntity<TasksWorkflowEntity, TTasksWorkflowServerDTO>(
    TasksWorkflowEntity,
    TasksWorkflowServerSchema,
    { id: tasksWorkflowDto.id },
    mapUpdateDtoToEntityPayload(tasksWorkflowDto)
  )
}

async function removeTasksWorkflow(id: string): Promise<boolean> {
  return removeEntity<TasksWorkflowEntity>(TasksWorkflowEntity, { id })
}

async function getTasksWorkflowByIdOrNull(id: string): Promise<TTasksWorkflowServerDTO | null> {
  const tasksWorkflowRepository = getDataSource().getRepository(TasksWorkflowEntity)
  const entity = await tasksWorkflowRepository.findOne({ where: { id }, relations: ['source'] })
  return entity ? TasksWorkflowServerSchema.parse(entity) : null
}

async function getAllTasksWorkflowsFiltered(filter: {
  status?: TTasksWorkflowStatus
  sourceId?: string
  limit?: number
  offset?: number
}): Promise<TTasksWorkflowServerDTO[]> {
  const tasksWorkflowRepository = getDataSource().getRepository(TasksWorkflowEntity)
  const where: FindOptionsWhere<TasksWorkflowEntity> = {}
  if (filter.status !== undefined) where.status = filter.status
  if (filter.sourceId !== undefined) where.sourceId = filter.sourceId
  const entities = await tasksWorkflowRepository.find({
    where,
    relations: ['source'],
    take: filter.limit,
    skip: filter.offset
  })
  return entities.map((entity) => TasksWorkflowServerSchema.parse(entity))
}

async function getTasksWorkflowByIdWithTasks(
  id: string
): Promise<TTasksWorkflowWithTasksServerDTO | null> {
  const tasksWorkflowRepository = getDataSource().getRepository(TasksWorkflowEntity)
  const entity = await tasksWorkflowRepository.findOne({
    where: { id },
    relations: ['source', 'tasks']
  })
  if (!entity) return null
  return TasksWorkflowWithTasksServerSchema.parse(entity)
}

/**
 * Есть ли активный (PENDING/RUNNING/PAUSED) workflow по этому архиву.
 * `pathKey` — результат `toPathKey`; сравнение хранимых путей идёт тоже
 * через `toPathKey`, поэтому регистр/сепараторы не влияют (дедуп stage 6).
 */
async function hasActiveTasksWorkflowByArchivePath(pathKey: string): Promise<boolean> {
  const tasksWorkflowRepository = getDataSource().getRepository(TasksWorkflowEntity)
  const entities = await tasksWorkflowRepository.find({
    select: ['archivePath'],
    where: {
      status: In([STATUS.PENDING, STATUS.RUNNING, STATUS.PAUSED]),
      archivePath: Not(IsNull())
    }
  })
  return entities.some(
    (entity) => entity.archivePath != null && toPathKey(entity.archivePath) === pathKey
  )
}

export const TasksWorkflowRepo = {
  create: createTasksWorkflow,
  hasActiveByArchivePath: hasActiveTasksWorkflowByArchivePath,
  getAll: getAllTasksWorkflows,
  getAllFiltered: getAllTasksWorkflowsFiltered,
  getById: getTasksWorkflowById,
  getByIdOrNull: getTasksWorkflowByIdOrNull,
  getByIdWithTasks: getTasksWorkflowByIdWithTasks,
  update: updateTasksWorkflow,
  remove: removeTasksWorkflow
}
