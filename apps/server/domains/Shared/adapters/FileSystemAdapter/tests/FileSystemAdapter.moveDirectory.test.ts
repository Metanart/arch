import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FileSystemAdapter } from '../FileSystemAdapter'

const renameReject = { current: null as { code: string } | null }
const cpReject = { current: null as Error | null }
const rmReject = { current: null as Error | null }

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  return {
    ...actual,
    rename: (...args: Parameters<typeof actual.rename>): ReturnType<typeof actual.rename> =>
      renameReject.current ? Promise.reject(renameReject.current) : actual.rename(...args),
    cp: (...args: Parameters<typeof actual.cp>): ReturnType<typeof actual.cp> =>
      cpReject.current ? Promise.reject(cpReject.current) : actual.cp(...args),
    rm: (...args: Parameters<typeof actual.rm>): ReturnType<typeof actual.rm> =>
      rmReject.current ? Promise.reject(rmReject.current) : actual.rm(...args)
  }
})

async function createSourceTree(baseDir: string): Promise<string> {
  const source = join(baseDir, 'source')
  await mkdir(join(source, 'nested'), { recursive: true })
  await writeFile(join(source, 'root.txt'), 'root content')
  await writeFile(join(source, 'nested', 'deep.txt'), 'deep content')
  return source
}

async function expectDestinationTree(destination: string): Promise<void> {
  expect((await stat(destination)).isDirectory()).toBe(true)
  expect(await readFile(join(destination, 'root.txt'), 'utf-8')).toBe('root content')
  expect(await readFile(join(destination, 'nested', 'deep.txt'), 'utf-8')).toBe('deep content')
}

describe('FileSystemAdapter.moveDirectory', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'moveDirectory-test-'))
  })

  afterEach(async () => {
    renameReject.current = null
    cpReject.current = null
    rmReject.current = null
    await rm(tempDir, { recursive: true, force: true })
  })

  describe('normal behavior', () => {
    it('moves directory tree to destination and returns true', async () => {
      const source = await createSourceTree(tempDir)
      const destination = join(tempDir, 'dest')

      const result = await FileSystemAdapter.moveDirectory(source, destination)

      expect(result).toBe(true)
      await expect(stat(source)).rejects.toThrow()
      await expectDestinationTree(destination)
    })
  })

  describe('EXDEV fallback', () => {
    it('uses recursive copy + remove when rename throws EXDEV', async () => {
      const source = await createSourceTree(tempDir)
      const destination = join(tempDir, 'dest')

      renameReject.current = { code: 'EXDEV' }

      const result = await FileSystemAdapter.moveDirectory(source, destination)

      expect(result).toBe(true)
      await expect(stat(source)).rejects.toThrow()
      await expectDestinationTree(destination)
    })

    it('throws DIR_MOVE_FALLBACK_FAILED and keeps source when copy succeeds but remove fails', async () => {
      const source = await createSourceTree(tempDir)
      const destination = join(tempDir, 'dest')

      renameReject.current = { code: 'EXDEV' }
      rmReject.current = new Error('Remove failed')

      await expect(FileSystemAdapter.moveDirectory(source, destination)).rejects.toMatchObject({
        kind: 'AppError',
        code: 'DIR_MOVE_FALLBACK_FAILED',
        details: { source, destination }
      })

      // source is intact, destination copy exists too
      expect((await stat(source)).isDirectory()).toBe(true)
      expect(await readFile(join(source, 'nested', 'deep.txt'), 'utf-8')).toBe('deep content')
      await expectDestinationTree(destination)
    })

    it('throws DIR_MOVE_FALLBACK_FAILED when EXDEV copy fails', async () => {
      const source = await createSourceTree(tempDir)
      const destination = join(tempDir, 'dest')

      renameReject.current = { code: 'EXDEV' }
      cpReject.current = new Error('Copy failed')

      await expect(FileSystemAdapter.moveDirectory(source, destination)).rejects.toMatchObject({
        kind: 'AppError',
        code: 'DIR_MOVE_FALLBACK_FAILED',
        details: { source, destination }
      })
    })
  })

  describe('error handling', () => {
    it('throws AppError with DIR_MOVE_FAILED when source does not exist', async () => {
      const source = join(tempDir, 'missing')
      const destination = join(tempDir, 'dest')

      await expect(FileSystemAdapter.moveDirectory(source, destination)).rejects.toMatchObject({
        kind: 'AppError',
        code: 'DIR_MOVE_FAILED',
        details: { source, destination }
      })
    })
  })
})
