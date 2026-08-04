import { TAppContext } from '@arch/types'
import { createLogger } from '@arch/utils'

import { isTaskOwnershipError, ITaskService } from '../services/TaskService'
import { ITasksWorkflowService } from '../services/TasksWorkflowService'
import { ITaskWorkerManager } from '../workers/TaskWorkerManager'

const appContext: TAppContext = {
  domain: 'Tasks',
  layer: 'Service',
  origin: 'TasksOrchestrator'
}

const logger = createLogger(appContext)

export type TTasksOrchestratorOptions = {
  /** Период фонового тика планировщика (подбирает задачи после ретраев/рекавери) */
  pollIntervalMs?: number
  /** Длительность аренды задачи воркером */
  leaseDurationMs?: number
  /** Период продления аренды исполняющихся задач */
  heartbeatIntervalMs?: number
  /** Идентификатор владельца задач в БД */
  workerId?: string
}

const DEFAULT_POLL_INTERVAL_MS = 1_000
const DEFAULT_LEASE_DURATION_MS = 60_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000

/**
 * Семантика исполнения — at-least-once: при graceful stop незавершённые
 * задачи возвращаются в очередь, даже если работа фактически успела
 * завершиться (событие завершения могло гоняться с остановкой).
 * Исполнители задач обязаны быть идемпотентными.
 */
export interface ITasksOrchestrator {
  start(): Promise<void>

  stop(): Promise<void>

  /**
   * Раздать готовые задачи свободным воркерам.
   * Безопасен для конкурентного вызова (single-flight).
   */
  schedule(): Promise<void>

  /**
   * Сигнал «в очереди появились новые задачи» — запускает schedule без ожидания тика.
   * @TODO(этап 6): дёргать из создателей задач (сканер, IPC-хендлеры);
   * пока новые задачи подбираются poll-тиком с задержкой до pollIntervalMs
   */
  notifyTasksCreated(): void
}

export class TasksOrchestrator implements ITasksOrchestrator {
  private readonly pollIntervalMs: number
  private readonly leaseDurationMs: number
  private readonly heartbeatIntervalMs: number
  private readonly workerId: string

  private pollTimer: NodeJS.Timeout | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private readonly inFlightTaskIds = new Set<string>()
  private scheduling = false
  private scheduleRequested = false
  private started = false
  private handlersRegistered = false

  constructor(
    private readonly taskService: ITaskService,
    private readonly workflowService: ITasksWorkflowService,
    private readonly workerManager: ITaskWorkerManager,
    options: TTasksOrchestratorOptions = {}
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.leaseDurationMs = options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    // Осознанный компромисс: один workerId на все in-flight задачи. Если lease
    // истечёт у ещё исполняющейся задачи и её переполучит этот же процесс,
    // ownership-check не отличит «зомби»-исполнение от нового — завершение зомби
    // будет принято. При однопроцессной архитектуре и документированной
    // at-least-once семантике это приемлемо; закрывается per-dispatch токеном
    // в takenBy, если когда-нибудь понадобится строже.
    this.workerId = options.workerId ?? `orchestrator:${process.pid}`
  }

  async start(): Promise<void> {
    if (this.started) return
    logger.log('Starting orchestrator', this.workerId)

    // Приложение однопроцессное: все RUNNING-задачи в БД на старте — сироты
    // прошлого запуска, возвращаем их в очередь не дожидаясь истечения lease
    const requeued = await this.taskService.requeueRunningTasks({ now: new Date() })
    if (requeued > 0) logger.log('Requeued orphaned running tasks', requeued)

    await this.workerManager.start()
    // Регистрируем строго один раз: менеджер не чистит подписки на stop,
    // повторная регистрация при рестарте задвоила бы обработку событий
    if (!this.handlersRegistered) {
      this.handlersRegistered = true
      this.workerManager.onTaskCompleted(async (event) => this.handleTaskCompleted(event.taskId))
      this.workerManager.onTaskFailed(async (event) =>
        this.handleTaskFailed(event.taskId, event.error)
      )
    }

    this.started = true
    this.pollTimer = setInterval(() => {
      void this.pollTick()
    }, this.pollIntervalMs)
    this.heartbeatTimer = setInterval(() => {
      void this.heartbeatInFlightTasks()
    }, this.heartbeatIntervalMs)

    await this.schedule()
  }

  async stop(): Promise<void> {
    if (!this.started) return
    logger.log('Stopping orchestrator')
    this.started = false

    if (this.pollTimer) clearInterval(this.pollTimer)
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.pollTimer = null
    this.heartbeatTimer = null

    const inFlightSnapshot = Array.from(this.inFlightTaskIds)
    this.inFlightTaskIds.clear()

    await this.workerManager.stop()

    // Незавершённые задачи возвращаем в очередь — после рестарта
    // они уйдут в работу сразу, а не через recovery
    if (inFlightSnapshot.length > 0) {
      const requeued = await this.taskService.requeueRunningTasks({
        now: new Date(),
        taskIds: inFlightSnapshot
      })
      logger.log('Requeued in-flight tasks on shutdown', requeued)
    }
  }

  async schedule(): Promise<void> {
    if (!this.started) return
    if (this.scheduling) {
      this.scheduleRequested = true
      return
    }
    this.scheduling = true
    try {
      do {
        this.scheduleRequested = false
        // Ошибка одной итерации не должна терять запрошенный повтор (do/while продолжится)
        try {
          while (this.started && this.workerManager.hasAvailableWorker()) {
            const taskDto = await this.taskService.claimNextRunnableTask({
              workerId: this.workerId,
              now: new Date(),
              leaseDurationMs: this.leaseDurationMs
            })
            if (!taskDto) break
            this.inFlightTaskIds.add(taskDto.id)
            const dispatched = this.workerManager.executeTask({
              taskId: taskDto.id,
              type: taskDto.type,
              payload: taskDto.payload
            })
            if (!dispatched) {
              this.inFlightTaskIds.delete(taskDto.id)
              await this.taskService.requeueRunningTasks({ now: new Date(), taskIds: [taskDto.id] })
              break
            }
          }
        } catch (error) {
          logger.error('Scheduling iteration failed', error)
        }
      } while (this.scheduleRequested)
    } finally {
      this.scheduling = false
    }
  }

  notifyTasksCreated(): void {
    void this.schedule()
  }

  private async pollTick(): Promise<void> {
    if (!this.started) return
    try {
      // Задачи зависших воркеров (heartbeat перестал продлевать lease) — обратно в очередь
      const requeued = await this.taskService.requeueExpiredLeases(new Date())
      if (requeued > 0) logger.warn('Requeued tasks with expired leases', requeued)
    } catch (error) {
      logger.error('Expired lease recovery failed', error)
    }
    await this.schedule()
  }

  private async heartbeatInFlightTasks(): Promise<void> {
    if (!this.started) return
    const now = new Date()
    for (const taskId of Array.from(this.inFlightTaskIds)) {
      try {
        await this.taskService.heartbeat({
          taskId,
          workerId: this.workerId,
          now,
          leaseDurationMs: this.leaseDurationMs
        })
      } catch (error) {
        if (isTaskOwnershipError(error)) {
          // Задача уже не наша (отменена/переотдана) — перестаём её продлевать
          this.inFlightTaskIds.delete(taskId)
        } else {
          // Временный сбой БД — задачу не бросаем, продлим на следующем тике
          logger.warn('Heartbeat failed transiently for task', taskId, error)
        }
      }
    }
  }

  private async handleTaskCompleted(taskId: string): Promise<void> {
    this.inFlightTaskIds.delete(taskId)
    if (!this.started) return
    try {
      // event.result сознательно не сохраняется: персист результатов появится
      // вместе с реальными задачами конвейера (этап 5)
      await this.taskService.completeTask({
        taskId,
        workerId: this.workerId,
        finishedAt: new Date()
      })
    } catch (error) {
      // Задача была отменена или переотдана, пока исполнялась — результат отбрасываем
      logger.warn('Discarding result of task no longer owned', taskId, error)
    }
    await this.recomputeWorkflowStatusSafe(taskId)
    void this.schedule()
  }

  private async handleTaskFailed(taskId: string, error: Error): Promise<void> {
    this.inFlightTaskIds.delete(taskId)
    if (!this.started) return
    try {
      await this.taskService.failTask({
        taskId,
        workerId: this.workerId,
        error: error.message,
        now: new Date()
      })
    } catch (failError) {
      logger.warn('Discarding failure of task no longer owned', taskId, failError)
    }
    await this.recomputeWorkflowStatusSafe(taskId)
    void this.schedule()
  }

  private async recomputeWorkflowStatusSafe(taskId: string): Promise<void> {
    try {
      const taskDto = await this.taskService.getTaskById(taskId)
      if (!taskDto) return
      await this.workflowService.recomputeWorkflowStatus(taskDto.workflowId)
    } catch (error) {
      logger.error('Workflow status recompute failed for task', taskId, error)
    }
  }
}
