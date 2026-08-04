/**
 * Builds a minimal valid ZIP (stored, empty content) with an arbitrary entry
 * name — yazl refuses ".." in names, and zip-slip tests need exactly that.
 */
export function buildZipWithEntryName(entryName: string): Buffer {
  const nameBuffer = Buffer.from(entryName, 'utf-8')
  const isDirectory = entryName.endsWith('/')

  const localHeader = Buffer.alloc(30)
  localHeader.writeUInt32LE(0x04034b50, 0) // local file header signature
  localHeader.writeUInt16LE(20, 4) // version needed
  localHeader.writeUInt16LE(nameBuffer.length, 26)

  const centralHeader = Buffer.alloc(46)
  centralHeader.writeUInt32LE(0x02014b50, 0) // central directory signature
  centralHeader.writeUInt16LE(20, 4) // version made by
  centralHeader.writeUInt16LE(20, 6) // version needed
  centralHeader.writeUInt16LE(nameBuffer.length, 28)
  centralHeader.writeUInt32LE(isDirectory ? 0x10 : 0, 38) // external attrs: MS-DOS dir bit
  centralHeader.writeUInt32LE(0, 42) // local header offset

  const centralDirectoryOffset = localHeader.length + nameBuffer.length
  const centralDirectory = Buffer.concat([centralHeader, nameBuffer])

  const endOfCentralDirectory = Buffer.alloc(22)
  endOfCentralDirectory.writeUInt32LE(0x06054b50, 0) // EOCD signature
  endOfCentralDirectory.writeUInt16LE(1, 8) // entries on this disk
  endOfCentralDirectory.writeUInt16LE(1, 10) // entries total
  endOfCentralDirectory.writeUInt32LE(centralDirectory.length, 12)
  endOfCentralDirectory.writeUInt32LE(centralDirectoryOffset, 16)

  return Buffer.concat([localHeader, nameBuffer, centralDirectory, endOfCentralDirectory])
}
