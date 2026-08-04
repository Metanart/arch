import { TaskDependencyService } from '../services/TaskDependencyService'
import { TaskService } from '../services/TaskService'
import { TasksWorkflowService } from '../services/TasksWorkflowService'
import { TaskWorkerManager } from '../workers/TaskWorkerManager'

import {
  ITasksOrchestrator,
  TasksOrchestrator,
  TTasksOrchestratorOptions
} from './TasksOrchestrator'

export function createTasksOrchestrator(
  options: TTasksOrchestratorOptions & { maxWorkers?: number; taskTimeoutMs?: number } = {}
): ITasksOrchestrator {
  const { maxWorkers, taskTimeoutMs, ...orchestratorOptions } = options
  const taskService = new TaskService(new TaskDependencyService())
  const workflowService = new TasksWorkflowService()
  const workerManager = new TaskWorkerManager({ maxWorkers, taskTimeoutMs })
  return new TasksOrchestrator(taskService, workflowService, workerManager, orchestratorOptions)
}
