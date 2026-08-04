import { z } from 'zod'

import { STATUS } from '../Shared/enums'

import { TASK_TYPE } from './enums'

const TaskSchema = z.object({
  id: z.string(),
  workflowId: z.string(),
  type: z.enum(TASK_TYPE),
  status: z.enum(STATUS),
  payload: z.unknown(),
  priority: z.number(),
  predictedWeight: z.number(),
  isFinalizer: z.boolean(),
  takenBy: z.string().nullable(),
  leaseUntil: z.date().nullable(),
  attempts: z.number(),
  maxAttempts: z.number(),
  nextRunAt: z.date().nullable(),
  startedAt: z.date().nullable(),
  finishedAt: z.date().nullable(),
  step: z.string().nullable(),
  progressCurrent: z.number(),
  progressTotal: z.number(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  errorDetails: z.unknown()
})

const UpdateTaskBaseSchema = z.object({
  id: z.string(),
  status: z.enum(STATUS).optional(),
  takenBy: z.string().nullable().optional(),
  leaseUntil: z.date().nullable().optional(),
  attempts: z.number().optional(),
  nextRunAt: z.date().nullable().optional(),
  startedAt: z.date().nullable().optional(),
  finishedAt: z.date().nullable().optional(),
  step: z.string().nullable().optional(),
  progressCurrent: z.number().optional(),
  progressTotal: z.number().optional(),
  errorCode: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  errorDetails: z.unknown().optional()
})

const CreateTaskBaseSchema = z.object({
  workflowId: z.string(),
  type: z.enum(TASK_TYPE),
  status: z.enum(STATUS),
  payload: z.unknown(),
  priority: z.number().optional(),
  predictedWeight: z.number().optional(),
  maxAttempts: z.number().optional(),
  nextRunAt: z.date().optional(),
  isFinalizer: z.boolean().optional()
})

export const TaskServerSchema = TaskSchema

export const UpdateTaskServerSchema = UpdateTaskBaseSchema

export const CreateTaskServerSchema = CreateTaskBaseSchema

export type TTaskServerDTO = z.infer<typeof TaskServerSchema>

export type TUpdateTaskServerDTO = z.infer<typeof UpdateTaskServerSchema>

export type TCreateTaskServerDTO = z.infer<typeof CreateTaskServerSchema>
