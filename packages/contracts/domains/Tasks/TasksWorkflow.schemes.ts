import { z } from 'zod'

import { STATUS } from '../Shared/enums'

import { TaskServerSchema } from './Task.schemes'

const TasksWorkflowSchema = z.object({
  id: z.string(),
  name: z.string(),
  sourceId: z.string().nullable(),
  status: z.enum(STATUS),
  archivePath: z.string().nullable()
})

const TasksWorkflowWithTasksSchema = TasksWorkflowSchema.extend({
  tasks: z.array(TaskServerSchema)
})

const UpdateTasksWorkflowBaseSchema = z.object({
  id: z.string(),
  status: z.enum(STATUS),
  name: z.string().optional(),
  sourceId: z.string().nullable().optional()
})

const CreateTasksWorkflowBaseSchema = z.object({
  status: z.enum(STATUS),
  name: z.string(),
  sourceId: z.string().nullable().optional(),
  archivePath: z.string().nullable().optional()
})

export const TasksWorkflowServerSchema = TasksWorkflowSchema

export const TasksWorkflowWithTasksServerSchema = TasksWorkflowWithTasksSchema

export const UpdateTasksWorkflowServerSchema = UpdateTasksWorkflowBaseSchema

export const CreateTasksWorkflowServerSchema = CreateTasksWorkflowBaseSchema

export type TTasksWorkflowServerDTO = z.infer<typeof TasksWorkflowServerSchema>

export type TTasksWorkflowWithTasksServerDTO = z.infer<typeof TasksWorkflowWithTasksServerSchema>

export type TUpdateTasksWorkflowServerDTO = z.infer<typeof UpdateTasksWorkflowServerSchema>

export type TCreateTasksWorkflowServerDTO = z.infer<typeof CreateTasksWorkflowServerSchema>
