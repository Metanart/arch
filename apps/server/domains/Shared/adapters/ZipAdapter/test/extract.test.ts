import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { archive } from '../archive'
import { extract } from '../extract'

import { buildZipWithEntryName } from './helpers/buildZipWithEntryName'

async function listTree(dirPath: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(dirPath, { withFileTypes: true })
  const paths: string[] = []
  for (const entry of entries) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      paths.push(...(await listTree(join(dirPath, entry.name), relativePath)))
    } else {
      paths.push(relativePath)
    }
  }
  return paths.sort()
}

describe('extract (integration)', () => {
  let tempDir: string
  let inputDir: string
  let zipPath: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'extract-test-'))
    inputDir = join(tempDir, 'input')
    zipPath = join(tempDir, 'archive.zip')
    await mkdir(inputDir, { recursive: true })
    await writeFile(join(inputDir, 'a.txt'), 'content a')
    await mkdir(join(inputDir, 'sub'), { recursive: true })
    await writeFile(join(inputDir, 'sub', 'b.txt'), 'content b')
    await writeFile(join(inputDir, 'sub', 'c.txt'), 'content c')
    await archive(inputDir, zipPath)
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it('extracts everything without onProgress (bulk path)', async () => {
    const outputDir = join(tempDir, 'out-bulk')

    await extract(zipPath, outputDir)

    expect(await listTree(outputDir)).toEqual(['a.txt', 'sub/b.txt', 'sub/c.txt'])
    expect(await readFile(join(outputDir, 'sub', 'b.txt'), 'utf-8')).toBe('content b')
  })

  it('with onProgress: calls back once per file entry and produces an identical tree', async () => {
    const bulkDir = join(tempDir, 'out-bulk')
    const progressDir = join(tempDir, 'out-progress')
    const onProgress = vi.fn()

    await extract(zipPath, bulkDir)
    await extract(zipPath, progressDir, { onProgress })

    expect(onProgress).toHaveBeenCalledTimes(3)
    expect(onProgress.mock.calls).toEqual([
      [1, 3],
      [2, 3],
      [3, 3]
    ])
    expect(await listTree(progressDir)).toEqual(await listTree(bulkDir))
    expect(await readFile(join(progressDir, 'a.txt'), 'utf-8')).toBe('content a')
    expect(await readFile(join(progressDir, 'sub', 'c.txt'), 'utf-8')).toBe('content c')
  })

  it('throws AppError with ZIP_EXTRACT_ABORTED when signal is already aborted', async () => {
    const outputDir = join(tempDir, 'out-aborted')
    const controller = new AbortController()
    controller.abort()

    await expect(extract(zipPath, outputDir, { signal: controller.signal })).rejects.toMatchObject({
      kind: 'AppError',
      code: 'ZIP_EXTRACT_ABORTED',
      details: { archivePath: zipPath, outputDirectory: outputDir }
    })
  })

  it('with onProgress: rejects a file entry escaping the output directory (zip slip)', async () => {
    const maliciousZip = join(tempDir, 'slip-file.zip')
    const outputDir = join(tempDir, 'out-slip', 'inner')
    await writeFile(maliciousZip, buildZipWithEntryName('../evil.txt'))

    // node-stream-zip rejects malicious names at parse; our guard is the second line
    await expect(extract(maliciousZip, outputDir, { onProgress: vi.fn() })).rejects.toMatchObject({
      kind: 'AppError',
      code: 'ZIP_EXTRACT_FAILED',
      details: { archivePath: maliciousZip, outputDirectory: outputDir }
    })

    // nothing escaped outside outputDir
    await expect(stat(join(tempDir, 'out-slip', 'evil.txt'))).rejects.toThrow()
  })

  it('with onProgress: rejects a directory entry escaping the output directory (zip slip)', async () => {
    const maliciousZip = join(tempDir, 'slip-dir.zip')
    const outputDir = join(tempDir, 'out-slip', 'inner')
    await writeFile(maliciousZip, buildZipWithEntryName('../evil-dir/'))

    await expect(extract(maliciousZip, outputDir, { onProgress: vi.fn() })).rejects.toMatchObject({
      kind: 'AppError',
      code: 'ZIP_EXTRACT_FAILED',
      details: { archivePath: maliciousZip, outputDirectory: outputDir }
    })

    await expect(stat(join(tempDir, 'out-slip', 'evil-dir'))).rejects.toThrow()
  })

  it('with onProgress: stops on abort raised from the progress callback', async () => {
    const outputDir = join(tempDir, 'out-abort-mid')
    const controller = new AbortController()
    const onProgress = vi.fn(() => controller.abort())

    await expect(
      extract(zipPath, outputDir, { signal: controller.signal, onProgress })
    ).rejects.toMatchObject({
      kind: 'AppError',
      code: 'ZIP_EXTRACT_ABORTED'
    })

    expect(onProgress).toHaveBeenCalledTimes(1)
  })
})
