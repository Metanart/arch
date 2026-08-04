import { z } from 'zod'

const ModelBaseSchema = z.object({
  id: z.string(),
  name: z.string(),
  modelDirPath: z.string(),
  archivePath: z.string(),
  sourceId: z.string().nullable(),
  stlCount: z.number().int().nonnegative(),
  imageCount: z.number().int().nonnegative(),
  createdAt: z.date(),
  updatedAt: z.date()
})

const CreateModelBaseSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  modelDirPath: z.string().min(1, 'Model directory path is required'),
  archivePath: z.string().min(1, 'Archive path is required'),
  sourceId: z.string().nullable().optional(),
  stlCount: z.number().int().nonnegative(),
  imageCount: z.number().int().nonnegative()
})

export const ModelServerSchema = ModelBaseSchema
export const CreateModelServerSchema = CreateModelBaseSchema

export type TModelServerDTO = z.infer<typeof ModelServerSchema>
export type TCreateModelServerDTO = z.infer<typeof CreateModelServerSchema>
