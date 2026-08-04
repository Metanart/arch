import { TTaskType } from '@arch/contracts'

import { NO_REQUEST_TIMEOUT, TaskWorkerClient } from './TaskWorkerClient'

type TTaskInput = { taskId: string; type: TTaskType; payload: unknown }
type TBusyEntry = { taskId: string; startMs: number; watchdogId: NodeJS.Timeout | null }

export interface ITaskWorkerManager {
  /**
   * Запустить пул воркеров
   */
  start(): Promise<void>

  /**
   * Остановить пул воркеров
   */
  stop(): Promise<void>

  /**
   * Проверить есть ли свободный воркер
   */
  hasAvailableWorker(): boolean

  /**
   * Получить количество активных воркеров
   */
  getActiveWorkerCount(): number

  /**
   * Получить максимальное количество воркеров
   */
  getMaxWorkers(): number

  /**
   * Отправить задачу на выполнение.
   * Возвращает false, если пул не запущен или нет свободного воркера —
   * очередь живёт в БД, менеджер задачи не буферизует.
   */
  executeTask(input: { taskId: string; type: TTaskType; payload: unknown }): boolean

  /**
   * Подписаться на событие успешного выполнения задачи
   */
  onTaskCompleted(
    handler: (event: { taskId: string; result?: unknown; durationMs: number }) => Promise<void>
  ): void

  /**
   * Подписаться на событие ошибки выполнения задачи
   */
  onTaskFailed(
    handler: (event: { taskId: string; error: Error; durationMs: number }) => Promise<void>
  ): void

  /**
   * Подписаться на прогресс выполнения задачи
   */
  onTaskProgress(
    handler: (event: {
      taskId: string
      step?: string
      progressCurrent?: number
      progressTotal?: number
    }) => Promise<void>
  ): void
}

const DEFAULT_MAX_WORKERS = 4

/**
 * Страховка от намертво зависшего worker-треда: lease/heartbeat ловит только
 * падение всего процесса, а бесконечный цикл внутри воркера — нет (heartbeat
 * продлевал бы аренду вечно). По истечении таймаута воркер терминируется
 * и заменяется свежим, задача получает fail (и уйдёт в ретрай).
 *
 * @TODO(этап 4): фиксированный таймаут убьёт легитимно долгую задачу
 * (распаковка огромного архива может идти дольше 10 минут). Когда появится
 * протокол прогресса — сбрасывать watchdog на каждом progress-событии:
 * зависшая задача — это молчащая задача, а не медленная.
 */
const DEFAULT_TASK_TIMEOUT_MS = 10 * 60_000

type TCompletedHandler = (event: {
  taskId: string
  result?: unknown
  durationMs: number
}) => Promise<void>
type TFailedHandler = (event: { taskId: string; error: Error; durationMs: number }) => Promise<void>
type TProgressHandler = (event: {
  taskId: string
  step?: string
  progressCurrent?: number
  progressTotal?: number
}) => Promise<void>

export class TaskWorkerManager implements ITaskWorkerManager {
  private readonly maxWorkers: number
  private readonly taskTimeoutMs: number
  private workers: TaskWorkerClient[] = []
  private busy = new Map<TaskWorkerClient, TBusyEntry>()
  private completedHandlers: TCompletedHandler[] = []
  private failedHandlers: TFailedHandler[] = []
  private progressHandlers: TProgressHandler[] = []
  private started = false

  constructor(options: { maxWorkers?: number; taskTimeoutMs?: number } = {}) {
    this.maxWorkers = options.maxWorkers ?? DEFAULT_MAX_WORKERS
    this.taskTimeoutMs = options.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS
  }

  async start(): Promise<void> {
    if (this.started) return
    this.workers = Array.from({ length: this.maxWorkers }, () => this.createWorkerClient())
    this.started = true
  }

  private createWorkerClient(): TaskWorkerClient {
    const worker = new TaskWorkerClient()
    worker.onProgress((event) => this.handleWorkerProgress(worker, event))
    return worker
  }

  /**
   * Прогресс воркера: сбросить watchdog (живая задача — не зависшая,
   * даже если медленная) и транслировать событие наружу с taskId
   */
  private handleWorkerProgress(
    worker: TaskWorkerClient,
    event: { step?: string; progressCurrent?: number; progressTotal?: number }
  ): void {
    const entry = this.busy.get(worker)
    if (!entry) return
    if (entry.watchdogId) {
      clearTimeout(entry.watchdogId)
      entry.watchdogId =
        this.taskTimeoutMs > 0
          ? setTimeout(() => this.handleTaskTimeout(worker), this.taskTimeoutMs)
          : null
    }
    this.emitProgress({
      taskId: entry.taskId,
      step: event.step,
      progressCurrent: event.progressCurrent,
      progressTotal: event.progressTotal
    })
  }

  async stop(): Promise<void> {
    if (!this.started) return
    for (const entry of this.busy.values()) {
      if (entry.watchdogId) clearTimeout(entry.watchdogId)
    }
    await Promise.all(this.workers.map((w) => w.terminate()))
    this.workers = []
    this.busy.clear()
    this.started = false
  }

  hasAvailableWorker(): boolean {
    return this.started && this.busy.size < this.workers.length
  }

  getActiveWorkerCount(): number {
    return this.busy.size
  }

  getMaxWorkers(): number {
    return this.maxWorkers
  }

  executeTask(input: { taskId: string; type: TTaskType; payload: unknown }): boolean {
    if (!this.started || !this.hasAvailableWorker()) {
      return false
    }
    return this.runOnIdleWorker(input)
  }

  onTaskCompleted(
    handler: (event: { taskId: string; result?: unknown; durationMs: number }) => Promise<void>
  ): void {
    this.completedHandlers.push(handler)
  }

  onTaskFailed(
    handler: (event: { taskId: string; error: Error; durationMs: number }) => Promise<void>
  ): void {
    this.failedHandlers.push(handler)
  }

  onTaskProgress(
    handler: (event: {
      taskId: string
      step?: string
      progressCurrent?: number
      progressTotal?: number
    }) => Promise<void>
  ): void {
    this.progressHandlers.push(handler)
  }

  private getIdleWorker(): TaskWorkerClient | undefined {
    return this.workers.find((w) => !this.busy.has(w))
  }

  private runOnIdleWorker(input: TTaskInput): boolean {
    const worker = this.getIdleWorker()
    if (!worker) return false
    const startMs = Date.now()
    const watchdogId =
      this.taskTimeoutMs > 0
        ? setTimeout(() => this.handleTaskTimeout(worker), this.taskTimeoutMs)
        : null
    this.busy.set(worker, { taskId: input.taskId, startMs, watchdogId })
    worker
      .sendRequest(
        input.type,
        input.payload as unknown as { value: number } | { dirPath: string },
        NO_REQUEST_TIMEOUT
      )
      .then((response) => {
        const entry = this.releaseWorker(worker, input.taskId)
        if (!entry) return
        const result =
          'payload' in response ? (response as { payload: unknown }).payload : undefined
        this.emitCompleted({
          taskId: entry.taskId,
          result,
          durationMs: Date.now() - startMs
        })
      })
      .catch((error) => {
        const entry = this.releaseWorker(worker, input.taskId)
        if (!entry) return
        this.emitFailed({
          taskId: entry.taskId,
          error: error instanceof Error ? error : new Error(String(error)),
          durationMs: Date.now() - startMs
        })
      })
    return true
  }

  /**
   * Снять занятость воркера; null — если задача уже обработана watchdog'ом
   */
  private releaseWorker(worker: TaskWorkerClient, taskId: string): TBusyEntry | null {
    const entry = this.busy.get(worker)
    if (!entry || entry.taskId !== taskId) return null
    if (entry.watchdogId) clearTimeout(entry.watchdogId)
    this.busy.delete(worker)
    return entry
  }

  private handleTaskTimeout(worker: TaskWorkerClient): void {
    const entry = this.busy.get(worker)
    if (!entry) return
    this.busy.delete(worker)
    // Зависший воркер терминируем и заменяем свежим, чтобы пул не деградировал
    const workerIndex = this.workers.indexOf(worker)
    if (workerIndex >= 0) this.workers[workerIndex] = this.createWorkerClient()
    void worker.terminate().catch(() => null)
    this.emitFailed({
      taskId: entry.taskId,
      error: new Error(`Task execution exceeded ${this.taskTimeoutMs}ms, worker terminated`),
      durationMs: Date.now() - entry.startMs
    })
  }

  private emitCompleted(event: { taskId: string; result?: unknown; durationMs: number }): void {
    for (const h of this.completedHandlers) {
      h(event).catch(() => null)
    }
  }

  private emitFailed(event: { taskId: string; error: Error; durationMs: number }): void {
    for (const h of this.failedHandlers) {
      h(event).catch(() => null)
    }
  }

  private emitProgress(event: {
    taskId: string
    step?: string
    progressCurrent?: number
    progressTotal?: number
  }): void {
    for (const h of this.progressHandlers) {
      h(event).catch(() => null)
    }
  }
}
