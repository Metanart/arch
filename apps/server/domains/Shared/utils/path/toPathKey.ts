import { isWindows } from '../platform/isWindows'

import { normalizeFsPath } from './normalizeFsPath'

/**
 * Ключ сравнения/дедупликации путей: normalizeFsPath + lowercase на win32
 * (файловая система нечувствительна к регистру). Правило стадий 5–6:
 * хранить пути через normalizeFsPath, сравнивать только через toPathKey.
 */
export function toPathKey(fsPath: string): string {
  const normalized = normalizeFsPath(fsPath)
  return isWindows ? normalized.toLowerCase() : normalized
}
