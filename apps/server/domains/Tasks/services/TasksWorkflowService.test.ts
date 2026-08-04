import 'reflect-metadata'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { STATUS, TASK_TYPE } from '@arch/contracts'

import { appEntities, createTestDataSource } from '@/Shared/database'

import { TaskDependencyEntity } from '../entities/TaskDependencyEntity'
import { TaskEntity } from '../entities/TaskEntity'
import { TasksWorkflowEntity } from '../entities/TasksWorkflowEntity'

import { TaskService } from './TaskService'
import { TasksWorkflowService } from './TasksWorkflowService'

const WORKER_ID = 'worker-1'
const LEASE_MS = 30_000

describe('TasksWorkflowService', () => {
  const service = new TasksWorkflowService()
  const taskService = new TaskService()
  const dataSource = createTestDataSource(appEntities)

  beforeAll(async () => {
    await dataSource.initialize()
  })

  afterAll(async () => {
    await dataSource.destroy()
  })

  beforeEach(async () => {
    await dataSource.getRepository(TaskDependencyEntity).clear()
    await dataSource.getRepository(TaskEntity).clear()
    await dataSource.getRepository(TasksWorkflowEntity).clear()
  })

  async function createWorkflowWithTask(name = 'wf') {
    const workflow = await service.createWorkflow({ name })
    const task = await taskService.createTask({
      workflowId: workflow.id,
      type: TASK_TYPE.EXTRACT_ARCHIVE,
      payload: {}
    })
    return { workflow, task }
  }

  async function claimTask() {
    return taskService.claimNextRunnableTask({
      workerId: WORKER_ID,
      now: new Date(),
      leaseDurationMs: LEASE_MS
    })
  }

  describe('createWorkflow / getWorkflowById', () => {
    it('creates a PENDING workflow and finds it by id', async () => {
      const workflow = await service.createWorkflow({ name: 'process dragon.zip' })

      expect(workflow.status).toBe(STATUS.PENDING)
      expect(workflow.sourceId).toBeNull()

      const found = await service.getWorkflowById(workflow.id)
      expect(found?.name).toBe('process dragon.zip')
    })

    it('returns null for an unknown workflow id', async () => {
      await expect(service.getWorkflowById('missing-id')).resolves.toBeNull()
    })
  })

  describe('getWorkflowWithTasks', () => {
    it('returns the workflow together with its tasks', async () => {
      const { workflow, task } = await createWorkflowWithTask()

      const withTasks = await service.getWorkflowWithTasks(workflow.id)
      expect(withTasks?.tasks).toHaveLength(1)
      expect(withTasks?.tasks[0]?.id).toBe(task.id)
    })
  })

  describe('listWorkflows', () => {
    it('filters by status', async () => {
      const first = await service.createWorkflow({ name: 'first' })
      await service.createWorkflow({ name: 'second' })
      await service.updateWorkflowStatus(first.id, STATUS.RUNNING)

      const running = await service.listWorkflows({ status: STATUS.RUNNING })
      expect(running).toHaveLength(1)
      expect(running[0]?.id).toBe(first.id)

      const all = await service.listWorkflows()
      expect(all).toHaveLength(2)
    })

    it('supports limit and offset', async () => {
      await service.createWorkflow({ name: 'a' })
      await service.createWorkflow({ name: 'b' })
      await service.createWorkflow({ name: 'c' })

      const page = await service.listWorkflows({ limit: 2 })
      expect(page).toHaveLength(2)

      const rest = await service.listWorkflows({ limit: 2, offset: 2 })
      expect(rest).toHaveLength(1)
    })
  })

  describe('recomputeWorkflowStatus', () => {
    it('derives RUNNING when a task is running', async () => {
      const { workflow } = await createWorkflowWithTask()
      await claimTask()

      const status = await service.recomputeWorkflowStatus(workflow.id)
      expect(status).toBe(STATUS.RUNNING)
      expect((await service.getWorkflowById(workflow.id))?.status).toBe(STATUS.RUNNING)
    })

    it('derives COMPLETED when all tasks are completed', async () => {
      const { workflow } = await createWorkflowWithTask()
      const claimed = await claimTask()
      await taskService.completeTask({
        taskId: claimed!.id,
        workerId: WORKER_ID,
        finishedAt: new Date()
      })

      const status = await service.recomputeWorkflowStatus(workflow.id)
      expect(status).toBe(STATUS.COMPLETED)
    })

    it('derives FAILED when a task has terminally failed', async () => {
      const workflow = await service.createWorkflow({ name: 'wf' })
      await taskService.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {},
        maxAttempts: 1
      })
      const claimed = await claimTask()
      await taskService.failTask({
        taskId: claimed!.id,
        workerId: WORKER_ID,
        error: 'boom',
        now: new Date()
      })

      const status = await service.recomputeWorkflowStatus(workflow.id)
      expect(status).toBe(STATUS.FAILED)
    })

    it('derives PENDING when a failed task still has retries left', async () => {
      const { workflow } = await createWorkflowWithTask()
      const claimed = await claimTask()
      await taskService.failTask({
        taskId: claimed!.id,
        workerId: WORKER_ID,
        error: 'transient',
        now: new Date()
      })

      const status = await service.recomputeWorkflowStatus(workflow.id)
      expect(status).toBe(STATUS.PENDING)
    })

    it('does not recompute a CANCELED workflow', async () => {
      const { workflow } = await createWorkflowWithTask()
      await service.cancelWorkflow(workflow.id)

      const status = await service.recomputeWorkflowStatus(workflow.id)
      expect(status).toBe(STATUS.CANCELED)
    })
  })

  describe('cancelWorkflow', () => {
    it('cancels active tasks but leaves completed ones untouched', async () => {
      const workflow = await service.createWorkflow({ name: 'wf' })
      const doneTask = await taskService.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.EXTRACT_ARCHIVE,
        payload: {},
        priority: 10
      })
      const pendingTask = await taskService.createTask({
        workflowId: workflow.id,
        type: TASK_TYPE.NORMALIZE_FILES,
        payload: {}
      })
      const claimed = await claimTask()
      await taskService.completeTask({
        taskId: claimed!.id,
        workerId: WORKER_ID,
        finishedAt: new Date()
      })

      await service.cancelWorkflow(workflow.id)

      expect((await service.getWorkflowById(workflow.id))?.status).toBe(STATUS.CANCELED)
      expect((await taskService.getTaskById(doneTask.id))?.status).toBe(STATUS.COMPLETED)
      expect((await taskService.getTaskById(pendingTask.id))?.status).toBe(STATUS.CANCELED)
    })

    it('throws for an unknown workflow', async () => {
      await expect(service.cancelWorkflow('missing-id')).rejects.toThrow(/not found/)
    })
  })

  describe('deleteWorkflow', () => {
    it('deletes a workflow and cascades to its tasks', async () => {
      const { workflow, task } = await createWorkflowWithTask()

      await service.deleteWorkflow(workflow.id)

      await expect(service.getWorkflowById(workflow.id)).resolves.toBeNull()
      await expect(taskService.getTaskById(task.id)).resolves.toBeNull()
    })

    it('refuses to delete a workflow with running tasks', async () => {
      const { workflow } = await createWorkflowWithTask()
      await claimTask()

      await expect(service.deleteWorkflow(workflow.id)).rejects.toThrow(/running tasks/)
    })
  })
})
