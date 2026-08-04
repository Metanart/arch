import {
  CreateModelServerSchema,
  ModelServerSchema,
  TCreateModelServerDTO,
  TModelServerDTO
} from '@arch/contracts'

import { getDataSource } from '@/Shared/database'
import { findEntities, getEntityById } from '@/Shared/repo'
import { toPathKey } from '@/Shared/utils'

import { ModelEntity } from '../entities/ModelEntity'

/**
 * Идемпотентная запись модели: `modelDirPath` уникален, повторный вызов
 * обновляет существующую строку (ретраи PERSIST_MODEL не плодят дублей).
 * Полная замена, не patch: незаданный `sourceId` затирает существующую связь.
 */
async function upsertModelByModelDirPath(
  modelDto: TCreateModelServerDTO
): Promise<TModelServerDTO> {
  const parsedDto = CreateModelServerSchema.parse(modelDto)
  return getDataSource().transaction(async (entityManager) => {
    const modelRepository = entityManager.getRepository(ModelEntity)
    const payload = { ...parsedDto, sourceId: parsedDto.sourceId ?? null }
    const existing = await modelRepository.findOne({
      where: { modelDirPath: parsedDto.modelDirPath }
    })
    const entity = existing
      ? modelRepository.merge(existing, payload)
      : modelRepository.create(payload)
    const saved = await modelRepository.save(entity)
    return ModelServerSchema.parse(saved)
  })
}

async function getModelByIdOrNull(id: string): Promise<TModelServerDTO | null> {
  return getEntityById<ModelEntity, TModelServerDTO>(ModelEntity, ModelServerSchema, id)
}

async function getAllModels(): Promise<TModelServerDTO[]> {
  return findEntities<ModelEntity, TModelServerDTO>(ModelEntity, ModelServerSchema)
}

/**
 * Поиск по пути архива той же семантикой, что и
 * `TasksWorkflowRepo.hasActiveByArchivePath`: сравнение через `toPathKey`
 * (регистр/сепараторы не влияют — оба дедуп-лукапа stage 6 отвечают одинаково).
 * Двухступенчато: дешёвый точный матч, при промахе — сравнение ключей.
 */
async function getModelByArchivePathOrNull(archivePath: string): Promise<TModelServerDTO | null> {
  const modelRepository = getDataSource().getRepository(ModelEntity)
  const exactMatch = await modelRepository.findOne({ where: { archivePath } })
  if (exactMatch) return ModelServerSchema.parse(exactMatch)

  const pathKey = toPathKey(archivePath)
  const candidates = await modelRepository.find({ select: ['id', 'archivePath'] })
  const matched = candidates.find((candidate) => toPathKey(candidate.archivePath) === pathKey)
  if (!matched) return null
  const entity = await modelRepository.findOne({ where: { id: matched.id } })
  return entity ? ModelServerSchema.parse(entity) : null
}

export const ModelRepo = {
  upsertByModelDirPath: upsertModelByModelDirPath,
  getByIdOrNull: getModelByIdOrNull,
  getAll: getAllModels,
  getByArchivePathOrNull: getModelByArchivePathOrNull
}
