import { resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

import { normalizeFsPath } from '../normalizeFsPath'
import { toPathKey } from '../toPathKey'

const isWin32 = process.platform === 'win32'

describe('normalizeFsPath', () => {
  it('makes a relative path absolute against cwd', () => {
    const result = normalizeFsPath('some/relative/dir')

    expect(result).toBe(resolve(process.cwd(), 'some', 'relative', 'dir'))
  })

  it('collapses "." and ".." segments', () => {
    const base = resolve('base')

    expect(normalizeFsPath(`${base}${sep}sub${sep}..${sep}.${sep}file.txt`)).toBe(
      `${base}${sep}file.txt`
    )
  })

  it('normalizes mixed separators to the platform separator', () => {
    const base = resolve('base')
    const mixed = isWin32 ? `${base}/sub\\deep` : `${base}/sub/deep`

    expect(normalizeFsPath(mixed)).toBe(`${base}${sep}sub${sep}deep`)
  })

  it('keeps character casing intact', () => {
    const upper = resolve('MiXeD', 'CaSe')

    expect(normalizeFsPath(upper)).toBe(upper)
  })
})

describe('toPathKey', () => {
  it('equals normalizeFsPath modulo casing', () => {
    const input = 'some/relative/dir'

    expect(toPathKey(input)).toBe(
      isWin32 ? normalizeFsPath(input).toLowerCase() : normalizeFsPath(input)
    )
  })

  it.runIf(isWin32)('lowercases on win32 so differently-cased paths collide', () => {
    const upper = 'C:\\Models\\ARCHIVE\\Set.zip'
    const lower = 'c:\\models\\archive\\set.zip'

    expect(toPathKey(upper)).toBe(toPathKey(lower))
    expect(toPathKey(upper)).toBe('c:\\models\\archive\\set.zip')
  })

  it.runIf(isWin32)('produces the same key for mixed separators and ".." hops on win32', () => {
    const direct = 'C:\\models\\archive'
    const roundabout = 'C:/models/tmp/../ARCHIVE'

    expect(toPathKey(roundabout)).toBe(toPathKey(direct))
  })

  it.runIf(!isWin32)('preserves casing on non-win32 platforms', () => {
    const upper = resolve('Models', 'ARCHIVE')

    expect(toPathKey(upper)).toBe(upper)
  })
})
