import 'reflect-metadata'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { STATUS, TTasksWorkflowStatus } from '@arch/contracts'

import { appEntities, createTestDataSource } from '@/Shared/database'
import { toPathKey } from '@/Shared/utils'

import { TaskEntity } from '../entities/TaskEntity'
import { TasksWorkflowEntity } from '../entities/TasksWorkflowEntity'

import { TasksWorkflowRepo } from './TasksWorkflowRepo'

const ARCHIVE_PATH = 'D:\\sources\\dragon.zip'

describe('TasksWorkflowRepo.hasActiveByArchivePath', () => {
  const dataSource = createTestDataSource(appEntities)

  beforeAll(async () => {
    await dataSource.initialize()
  })

  afterAll(async () => {
    await dataSource.destroy()
  })

  beforeEach(async () => {
    await dataSource.getRepository(TaskEntity).clear()
    await dataSource.getRepository(TasksWorkflowEntity).clear()
  })

  async function createWorkflowWithStatus(
    status: TTasksWorkflowStatus,
    archivePath: string | null = ARCHIVE_PATH
  ): Promise<void> {
    await TasksWorkflowRepo.create({ name: `wf-${status}`, status, archivePath })
  }

  it.each([[STATUS.PENDING], [STATUS.RUNNING], [STATUS.PAUSED]])(
    'returns true for an active workflow (%s)',
    async (status) => {
      await createWorkflowWithStatus(status)

      await expect(TasksWorkflowRepo.hasActiveByArchivePath(toPathKey(ARCHIVE_PATH))).resolves.toBe(
        true
      )
    }
  )

  it.each([[STATUS.COMPLETED], [STATUS.FAILED], [STATUS.CANCELED]])(
    'returns false when the only workflow is terminal (%s)',
    async (status) => {
      await createWorkflowWithStatus(status)

      await expect(TasksWorkflowRepo.hasActiveByArchivePath(toPathKey(ARCHIVE_PATH))).resolves.toBe(
        false
      )
    }
  )

  it('returns false for a different archive and for workflows without archivePath', async () => {
    await createWorkflowWithStatus(STATUS.RUNNING, null)
    await createWorkflowWithStatus(STATUS.RUNNING, 'D:\\sources\\other.zip')

    await expect(TasksWorkflowRepo.hasActiveByArchivePath(toPathKey(ARCHIVE_PATH))).resolves.toBe(
      false
    )
  })

  it('matches regardless of stored casing/separators (comparison via toPathKey)', async () => {
    await createWorkflowWithStatus(STATUS.PENDING, 'D:/Sources/DRAGON.zip')

    const expected = process.platform === 'win32'
    await expect(TasksWorkflowRepo.hasActiveByArchivePath(toPathKey(ARCHIVE_PATH))).resolves.toBe(
      expected
    )
  })
})
