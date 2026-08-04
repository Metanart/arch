import 'reflect-metadata'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { STATUS, TASK_TYPE, TTaskServerDTO, TTasksWorkflowServerDTO } from '@arch/contracts'

import { appEntities, createTestDataSource } from '@/Shared/database'

import { TaskDependencyEntity } from '../entities/TaskDependencyEntity'
import { TaskEntity } from '../entities/TaskEntity'
import { TasksWorkflowEntity } from '../entities/TasksWorkflowEntity'
import { TasksWorkflowRepo } from '../repo/TasksWorkflowRepo'

import { TaskDependencyService } from './TaskDependencyService'
import { TaskService } from './TaskService'

describe('TaskDependencyService', () => {
  const service = new TaskDependencyService()
  const taskService = new TaskService()
  const dataSource = createTestDataSource(appEntities)
  let workflow: TTasksWorkflowServerDTO
  let taskA: TTaskServerDTO
  let taskB: TTaskServerDTO
  let taskC: TTaskServerDTO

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
    workflow = await TasksWorkflowRepo.create({ name: 'test-workflow', status: STATUS.PENDING })
    taskA = await taskService.createTask({
      workflowId: workflow.id,
      type: TASK_TYPE.EXTRACT_ARCHIVE,
      payload: {}
    })
    taskB = await taskService.createTask({
      workflowId: workflow.id,
      type: TASK_TYPE.NORMALIZE_FILES,
      payload: {}
    })
    taskC = await taskService.createTask({
      workflowId: workflow.id,
      type: TASK_TYPE.CREATE_ARCHIVE,
      payload: {}
    })
  })

  it('adds a dependency and reads it back in both directions', async () => {
    await service.addDependency({ taskId: taskB.id, dependsOnTaskId: taskA.id })

    await expect(service.getDependencies(taskB.id)).resolves.toEqual([taskA.id])
    await expect(service.getDependents(taskA.id)).resolves.toEqual([taskB.id])
  })

  it('rejects a self-dependency', async () => {
    await expect(
      service.addDependency({ taskId: taskA.id, dependsOnTaskId: taskA.id })
    ).rejects.toThrow(/cannot depend on itself/)
  })

  it('rejects a dependency that would create a cycle', async () => {
    await service.addDependency({ taskId: taskB.id, dependsOnTaskId: taskA.id })
    await service.addDependency({ taskId: taskC.id, dependsOnTaskId: taskB.id })

    await expect(
      service.addDependency({ taskId: taskA.id, dependsOnTaskId: taskC.id })
    ).rejects.toThrow(/cycle/)
  })

  it('reports unresolved dependencies until they complete', async () => {
    await service.addDependencies([
      { taskId: taskC.id, dependsOnTaskId: taskA.id },
      { taskId: taskC.id, dependsOnTaskId: taskB.id }
    ])

    await expect(service.areDependenciesResolved(taskC.id)).resolves.toBe(false)
    await expect(service.getUnresolvedDependencies(taskC.id)).resolves.toEqual(
      expect.arrayContaining([taskA.id, taskB.id])
    )

    const claimInput = { workerId: 'worker-1', now: new Date(), leaseDurationMs: 30_000 }
    const claimedA = await taskService.claimNextRunnableTask(claimInput)
    await taskService.completeTask({
      taskId: claimedA!.id,
      workerId: 'worker-1',
      finishedAt: new Date()
    })

    const unresolvedAfterFirst = await service.getUnresolvedDependencies(taskC.id)
    expect(unresolvedAfterFirst).toHaveLength(1)

    const claimedB = await taskService.claimNextRunnableTask(claimInput)
    await taskService.completeTask({
      taskId: claimedB!.id,
      workerId: 'worker-1',
      finishedAt: new Date()
    })

    await expect(service.areDependenciesResolved(taskC.id)).resolves.toBe(true)
    await expect(service.getUnresolvedDependencies(taskC.id)).resolves.toEqual([])
  })

  it('cascade-deletes dependency rows when the dependency task is removed', async () => {
    await service.addDependency({ taskId: taskB.id, dependsOnTaskId: taskA.id })
    await dataSource.getRepository(TaskEntity).delete({ id: taskA.id })

    await expect(service.areDependenciesResolved(taskB.id)).resolves.toBe(true)
    // Зависимость удалилась каскадом вместе с задачей — проверяем, что связей не осталось
    await expect(service.getDependencies(taskB.id)).resolves.toEqual([])
  })

  it('removes a single dependency', async () => {
    await service.addDependencies([
      { taskId: taskC.id, dependsOnTaskId: taskA.id },
      { taskId: taskC.id, dependsOnTaskId: taskB.id }
    ])

    await expect(
      service.removeDependency({ taskId: taskC.id, dependsOnTaskId: taskA.id })
    ).resolves.toBe(true)

    await expect(service.getDependencies(taskC.id)).resolves.toEqual([taskB.id])
  })

  it('returns false when removing a nonexistent dependency', async () => {
    await expect(
      service.removeDependency({ taskId: taskC.id, dependsOnTaskId: taskA.id })
    ).resolves.toBe(false)
  })

  it('removes all dependencies of a task', async () => {
    await service.addDependencies([
      { taskId: taskC.id, dependsOnTaskId: taskA.id },
      { taskId: taskC.id, dependsOnTaskId: taskB.id }
    ])

    await expect(service.removeAllDependencies(taskC.id)).resolves.toBe(2)

    await expect(service.getDependencies(taskC.id)).resolves.toEqual([])
    await expect(service.areDependenciesResolved(taskC.id)).resolves.toBe(true)
  })
})
