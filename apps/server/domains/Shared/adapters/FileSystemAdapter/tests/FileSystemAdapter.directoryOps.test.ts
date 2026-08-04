import { mkdir, mkdtemp, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { FileSystemAdapter } from '../FileSystemAdapter'

describe('FileSystemAdapter.removeDirectory / getFreeSpace', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'directoryOps-test-'))
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  describe('removeDirectory', () => {
    it('removes an existing directory tree and returns true', async () => {
      const target = join(tempDir, 'target')
      await mkdir(join(target, 'nested'), { recursive: true })
      await writeFile(join(target, 'nested', 'file.txt'), 'x')

      const result = await FileSystemAdapter.removeDirectory(target)

      expect(result).toBe(true)
      await expect(stat(target)).rejects.toThrow()
    })

    it('returns true for a missing directory (idempotency contract)', async () => {
      const missing = join(tempDir, 'does-not-exist')

      const result = await FileSystemAdapter.removeDirectory(missing)

      expect(result).toBe(true)
    })
  })

  describe('getFreeSpace', () => {
    it('returns a positive number of bytes for an existing directory', async () => {
      const freeSpace = await FileSystemAdapter.getFreeSpace(tempDir)

      expect(typeof freeSpace).toBe('number')
      expect(Number.isFinite(freeSpace)).toBe(true)
      expect(freeSpace).toBeGreaterThan(0)
    })

    it('throws AppError with FREE_SPACE_FAILED for a missing path', async () => {
      const missing = join(tempDir, 'does-not-exist')

      await expect(FileSystemAdapter.getFreeSpace(missing)).rejects.toMatchObject({
        kind: 'AppError',
        code: 'FREE_SPACE_FAILED',
        details: { dirPath: missing }
      })
    })
  })
})
