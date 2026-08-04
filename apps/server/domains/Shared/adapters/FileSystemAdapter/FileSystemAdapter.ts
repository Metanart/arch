import { constants } from 'fs'
import {
  access,
  copyFile,
  cp,
  lstat,
  mkdir,
  rename,
  rm,
  stat,
  statfs,
  unlink,
  writeFile
} from 'fs/promises'
import { join } from 'path'

import { TAppContext } from '@arch/types'
import { AppError, getMessageFromError } from '@arch/utils'

import { walkDirectoryTree } from './walkDirectoryTree/walkDirectoryTree'
import { calculateFileHash } from './calculateFileHash'
import { flattenDirectoryTree } from './flattenDirectoryTree'

import { TFileSystemErrorCode, TNodeJsErrnoException } from './types'

const appContext: TAppContext = {
  domain: 'Global',
  layer: 'FileSystem',
  origin: 'FileSystemService'
}

function isErrnoException(error: unknown): error is TNodeJsErrnoException {
  return typeof error === 'object' && error !== null
}

async function checkFileExists(path: string): Promise<boolean> {
  try {
    const stats = await stat(path)
    return stats.isFile()
  } catch {
    return false
  }
}

async function checkDirectoryExists(path: string): Promise<boolean> {
  try {
    const stats = await stat(path)
    return stats.isDirectory()
  } catch {
    return false
  }
}

async function checkSymlinkExists(path: string): Promise<boolean> {
  try {
    const stats = await lstat(path)
    return stats.isSymbolicLink()
  } catch {
    return false
  }
}

async function deleteFile(path: string): Promise<boolean> {
  try {
    await unlink(path)
    return true
  } catch {
    return false
  }
}

async function checkDirectoryReadable(dirPath: string): Promise<boolean> {
  try {
    await access(dirPath, constants.R_OK)
    return true
  } catch {
    return false
  }
}

async function checkDirectoryWritable(dirPath: string): Promise<boolean> {
  try {
    await access(dirPath, constants.W_OK)
    return true
  } catch {
    return false
  }
}

async function createDir(dirPath: string, recursive = true): Promise<boolean> {
  try {
    await mkdir(dirPath, { recursive })
    return true
  } catch {
    return false
  }
}

async function createFile(
  fileName: string,
  fileExtension: string,
  outputDir: string
): Promise<boolean> {
  const normalizedExtension = fileExtension.startsWith('.') ? fileExtension.slice(1) : fileExtension
  const fullFileName = normalizedExtension ? `${fileName}.${normalizedExtension}` : fileName
  const filePath = join(outputDir, fullFileName)

  try {
    await mkdir(outputDir, { recursive: true })
    await writeFile(filePath, '')
    return true
  } catch {
    return false
  }
}

async function copyFileSafe(
  source: string,
  destination: string,
  overwrite = false
): Promise<boolean> {
  const flags = overwrite ? 0 : constants.COPYFILE_EXCL

  try {
    await copyFile(source, destination, flags)
    return true
  } catch (error: unknown) {
    const message = `Failed to copy "${source}" → "${destination}": ${getMessageFromError(error)}`
    throw new AppError<TFileSystemErrorCode, { source: string; destination: string }>({
      ...appContext,
      code: 'FILE_COPY_FAILED',
      message,
      cause: error,
      details: { source, destination }
    })
  }
}

async function moveFile(source: string, destination: string): Promise<boolean> {
  try {
    await rename(source, destination)
    return true
  } catch (error: unknown) {
    const errorCode = isErrnoException(error) ? error.code : undefined

    if (errorCode !== 'EXDEV') {
      const message = `Failed to move "${source}" → "${destination}": ${getMessageFromError(error)}`

      throw new AppError<TFileSystemErrorCode, { source: string; destination: string }>({
        ...appContext,
        code: 'FILE_MOVE_FAILED',
        message,
        cause: error,
        details: { source, destination }
      })
    }

    // EXDEV: fallback copy + delete (unlink throws so we don't report success if delete fails)
    try {
      await copyFile(source, destination)
      try {
        await unlink(source)
      } catch (deleteError: unknown) {
        const message = `Failed to remove source after copy "${source}" → "${destination}": ${getMessageFromError(
          deleteError
        )}`

        throw new AppError<TFileSystemErrorCode, { source: string; destination: string }>({
          ...appContext,
          code: 'FILE_MOVE_FALLBACK_FAILED',
          message,
          cause: deleteError,
          details: { source, destination }
        })
      }
      return true
    } catch (fallbackError: unknown) {
      if (fallbackError instanceof AppError) {
        throw fallbackError
      }

      const message = `Failed to move "${source}" → "${destination}" via copy+delete: ${getMessageFromError(
        fallbackError
      )}`

      throw new AppError<TFileSystemErrorCode, { source: string; destination: string }>({
        ...appContext,
        code: 'FILE_MOVE_FALLBACK_FAILED',
        message,
        cause: fallbackError,
        details: { source, destination }
      })
    }
  }
}

async function moveDirectory(source: string, destination: string): Promise<boolean> {
  // Uniform overwrite semantics for both paths: rename fails on an existing
  // destination while recursive cp would silently merge into it — forbid up front
  const destinationExists = await lstat(destination).then(
    () => true,
    () => false
  )
  if (destinationExists) {
    throw new AppError<TFileSystemErrorCode, { source: string; destination: string }>({
      ...appContext,
      code: 'DIR_MOVE_FAILED',
      message: `Failed to move directory "${source}" → "${destination}": destination already exists`,
      cause: new Error('Destination already exists'),
      details: { source, destination }
    })
  }

  try {
    await rename(source, destination)
    return true
  } catch (error: unknown) {
    const errorCode = isErrnoException(error) ? error.code : undefined

    if (errorCode !== 'EXDEV') {
      const message = `Failed to move directory "${source}" → "${destination}": ${getMessageFromError(error)}`

      throw new AppError<TFileSystemErrorCode, { source: string; destination: string }>({
        ...appContext,
        code: 'DIR_MOVE_FAILED',
        message,
        cause: error,
        details: { source, destination }
      })
    }

    // EXDEV: fallback recursive copy + remove of the source (remove failure
    // after successful copy must not be reported as success)
    try {
      await cp(source, destination, { recursive: true, force: false, errorOnExist: true })
      try {
        await rm(source, { recursive: true, force: true })
      } catch (removeError: unknown) {
        const message = `Failed to remove source after copy "${source}" → "${destination}": ${getMessageFromError(
          removeError
        )}`

        throw new AppError<TFileSystemErrorCode, { source: string; destination: string }>({
          ...appContext,
          code: 'DIR_MOVE_FALLBACK_FAILED',
          message,
          cause: removeError,
          details: { source, destination }
        })
      }
      return true
    } catch (fallbackError: unknown) {
      if (fallbackError instanceof AppError) {
        throw fallbackError
      }

      // copy failed midway: the destination did not exist before us (checked above),
      // so the partial tree is ours — clean it up best-effort
      await rm(destination, { recursive: true, force: true }).catch(() => undefined)

      const message = `Failed to move directory "${source}" → "${destination}" via copy+remove: ${getMessageFromError(
        fallbackError
      )}`

      throw new AppError<TFileSystemErrorCode, { source: string; destination: string }>({
        ...appContext,
        code: 'DIR_MOVE_FALLBACK_FAILED',
        message,
        cause: fallbackError,
        details: { source, destination }
      })
    }
  }
}

/** Missing directory counts as success — CLEANUP_TEMP relies on idempotent removal */
async function removeDirectory(dirPath: string): Promise<boolean> {
  try {
    await rm(dirPath, { recursive: true, force: true })
    return true
  } catch (error: unknown) {
    const message = `Failed to remove directory "${dirPath}": ${getMessageFromError(error)}`

    throw new AppError<TFileSystemErrorCode, { dirPath: string }>({
      ...appContext,
      code: 'DIR_REMOVE_FAILED',
      message,
      cause: error,
      details: { dirPath }
    })
  }
}

/** Available bytes on the volume containing dirPath (best-effort, see statfs caveats) */
async function getFreeSpace(dirPath: string): Promise<number> {
  try {
    const stats = await statfs(dirPath)
    return stats.bavail * stats.bsize
  } catch (error: unknown) {
    const message = `Failed to get free space for "${dirPath}": ${getMessageFromError(error)}`

    throw new AppError<TFileSystemErrorCode, { dirPath: string }>({
      ...appContext,
      code: 'FREE_SPACE_FAILED',
      message,
      cause: error,
      details: { dirPath }
    })
  }
}

export const FileSystemAdapter = {
  checkFileExists,
  checkDirectoryExists,
  checkSymlinkExists,
  checkDirectoryReadable,
  checkDirectoryWritable,
  calculateFileHash,
  walkDirectoryTree,
  flattenDirectoryTree,
  copyFileSafe,
  createDir,
  createFile,
  deleteFile,
  moveFile,
  moveDirectory,
  removeDirectory,
  getFreeSpace
}
