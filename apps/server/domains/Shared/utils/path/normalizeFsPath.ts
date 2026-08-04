import { resolve } from 'node:path'

/**
 * Каноничная форма пути для хранения/отображения: абсолютный + нормализованный
 * (сепараторы платформы, без `.`/`..`). Регистр сохраняется.
 */
export function normalizeFsPath(fsPath: string): string {
  return resolve(fsPath)
}
