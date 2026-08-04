export type TFileSystemErrorCode =
  | 'FILE_COPY_FAILED'
  | 'FILE_MOVE_FAILED'
  | 'FILE_MOVE_FALLBACK_FAILED'
  | 'FILE_HASH_FAILED'
  | 'DIR_MOVE_FAILED'
  | 'DIR_MOVE_FALLBACK_FAILED'
  | 'DIR_REMOVE_FAILED'
  | 'FREE_SPACE_FAILED'

export type TNodeJsErrnoException = {
  code?: string
  message?: string
}
