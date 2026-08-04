import { mkdir } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import StreamZip from 'node-stream-zip'

import { TAppContext } from '@arch/types'
import { AppError } from '@arch/utils'

import { TZipServiceErrorCode } from './types'

const appContext: TAppContext = {
  domain: 'Global',
  layer: 'FileSystem',
  origin: 'ZipService.extract'
}

function createAbortedError(
  archivePath: string,
  outputDirectory: string
): AppError<TZipServiceErrorCode, { archivePath: string; outputDirectory: string }> {
  return new AppError<TZipServiceErrorCode, { archivePath: string; outputDirectory: string }>({
    ...appContext,
    code: 'ZIP_EXTRACT_ABORTED',
    message: 'ZIP extract aborted',
    cause: new Error('Aborted'),
    details: { archivePath, outputDirectory }
  })
}

/**
 * Extracts all the contents of the ZIP archive to the specified directory.
 *
 * With `onProgress` the archive is extracted entry-by-entry and the callback
 * fires after each file entry (directories are created but not counted);
 * without it a single bulk extract call is used.
 */
export async function extract(
  archivePath: string,
  outputDirectory: string,
  options: {
    signal?: AbortSignal
    onProgress?: (current: number, total: number) => void
  } = {}
): Promise<void> {
  if (options.signal?.aborted) throw createAbortedError(archivePath, outputDirectory)

  await mkdir(outputDirectory, { recursive: true })

  const zip = new StreamZip.async({
    file: archivePath,
    storeEntries: true
  })

  const abortHandler = (): void => {
    try {
      void zip.close()
    } catch {
      // ignore
    }
  }
  options.signal?.addEventListener('abort', abortHandler, { once: true })

  try {
    if (!options.onProgress) {
      await zip.extract(null, outputDirectory) // null → extract everything
      return
    }

    const entries = Object.values(await zip.entries())
    const fileEntries = entries.filter((entry) => !entry.isDirectory)
    const total = fileEntries.length
    const resolvedOutput = resolve(outputDirectory)

    for (const entry of entries) {
      if (entry.isDirectory) await mkdir(join(outputDirectory, entry.name), { recursive: true })
    }

    let current = 0
    for (const entry of fileEntries) {
      if (options.signal?.aborted) throw createAbortedError(archivePath, outputDirectory)

      const targetPath = resolve(outputDirectory, entry.name)
      // zip-slip guard: entry names come from the archive and must stay inside outputDirectory
      if (targetPath !== resolvedOutput && !targetPath.startsWith(resolvedOutput + sep)) {
        throw new AppError<TZipServiceErrorCode, { archivePath: string; entryName: string }>({
          ...appContext,
          code: 'ZIP_EXTRACT_FAILED',
          message: `ZIP entry escapes output directory: "${entry.name}"`,
          cause: new Error('Zip slip detected'),
          details: { archivePath, entryName: entry.name }
        })
      }

      await mkdir(dirname(targetPath), { recursive: true })
      await zip.extract(entry.name, targetPath)
      current += 1
      options.onProgress(current, total)
    }
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError<TZipServiceErrorCode, { archivePath: string; outputDirectory: string }>({
      ...appContext,
      code: 'ZIP_EXTRACT_FAILED',
      message: 'ZIP extract failed',
      cause: error instanceof Error ? error : new Error(String(error)),
      details: { archivePath, outputDirectory }
    })
  } finally {
    options.signal?.removeEventListener('abort', abortHandler)
    await zip.close()
  }
}
