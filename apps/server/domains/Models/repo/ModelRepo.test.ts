import 'reflect-metadata'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { appEntities, createTestDataSource } from '@/Shared/database'

import { ModelEntity } from '../entities/ModelEntity'

import { ModelRepo } from './ModelRepo'

describe('ModelRepo', () => {
  const dataSource = createTestDataSource(appEntities)

  beforeAll(async () => {
    await dataSource.initialize()
  })

  afterAll(async () => {
    await dataSource.destroy()
  })

  beforeEach(async () => {
    await dataSource.getRepository(ModelEntity).clear()
  })

  const baseInput = {
    name: 'Dragon',
    modelDirPath: 'D:\\output\\dragon',
    archivePath: 'D:\\sources\\dragon.zip',
    stlCount: 3,
    imageCount: 2
  }

  describe('upsertByModelDirPath', () => {
    it('inserts a new row with defaults applied', async () => {
      const model = await ModelRepo.upsertByModelDirPath(baseInput)

      expect(model.id).toBeTruthy()
      expect(model.name).toBe('Dragon')
      expect(model.modelDirPath).toBe(baseInput.modelDirPath)
      expect(model.archivePath).toBe(baseInput.archivePath)
      expect(model.sourceId).toBeNull()
      expect(model.stlCount).toBe(3)
      expect(model.imageCount).toBe(2)
      expect(model.createdAt).toBeInstanceOf(Date)
      expect(model.updatedAt).toBeInstanceOf(Date)
    })

    it('updates the existing row on repeated call — still one row', async () => {
      const first = await ModelRepo.upsertByModelDirPath(baseInput)
      const second = await ModelRepo.upsertByModelDirPath({
        ...baseInput,
        name: 'Dragon v2',
        stlCount: 5
      })

      expect(second.id).toBe(first.id)
      expect(second.name).toBe('Dragon v2')
      expect(second.stlCount).toBe(5)

      const all = await ModelRepo.getAll()
      expect(all).toHaveLength(1)
    })
  })

  describe('getByArchivePathOrNull', () => {
    it('returns the model on exact archivePath match', async () => {
      const created = await ModelRepo.upsertByModelDirPath(baseInput)

      const found = await ModelRepo.getByArchivePathOrNull(baseInput.archivePath)

      expect(found?.id).toBe(created.id)
    })

    it.runIf(process.platform === 'win32')(
      'matches despite casing/separator differences on win32 (toPathKey fallback)',
      async () => {
        const created = await ModelRepo.upsertByModelDirPath(baseInput)

        const found = await ModelRepo.getByArchivePathOrNull('d:/SOURCES/Dragon.zip')

        expect(found?.id).toBe(created.id)
        expect(found?.name).toBe(created.name)
      }
    )

    it('returns null when no model has this archivePath', async () => {
      await ModelRepo.upsertByModelDirPath(baseInput)

      const found = await ModelRepo.getByArchivePathOrNull('D:\\sources\\unknown.zip')

      expect(found).toBeNull()
    })
  })

  describe('getByIdOrNull', () => {
    it('returns the model by id and null for a missing id', async () => {
      const created = await ModelRepo.upsertByModelDirPath(baseInput)

      expect((await ModelRepo.getByIdOrNull(created.id))?.modelDirPath).toBe(baseInput.modelDirPath)
      expect(await ModelRepo.getByIdOrNull('00000000-0000-0000-0000-000000000000')).toBeNull()
    })
  })
})
