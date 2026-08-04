import { app } from 'electron'
import { resolve } from 'node:path'
import { Worker } from 'node:worker_threads'

import { TTaskType } from '@arch/contracts'
import { TAppContext } from '@arch/types'
import { AppError, createLogger, isNumber, isObject, isString } from '@arch/utils'

import { createDeferredPromise } from '@/Shared/utils'

import {
  TTaskWorkerProgressEvent,
  TTaskWorkerProgressMessage,
  TTaskWorkerRequestByType,
  TTaskWorkerResponse,
  TTaskWorkerResponseByType
} from './types'

const appContext: TAppContext = { domain: 'Tasks', layer: 'Worker', origin: 'TaskWorkerClient' }

const logger = createLogger(appContext)

function resolveTaskWorkerEntryPath(): string {
  if (!app.isReady()) {
    throw new Error('Cannot resolve worker path before app is ready')
  }

  return resolve(app.getAppPath(), 'build', 'main', 'workers', 'task-worker.js')
}

const DEFAULT_REQUEST_TIMEOUT_MS = 5_000

/** timeoutMs = NO_REQUEST_TIMEOUT отключает таймаут запроса — для задач очереди,
 * где зависание обнаруживается через lease/heartbeat, а не через таймаут */
export const NO_REQUEST_TIMEOUT = 0

/**
 * Внутренний формат запроса нетипизированного ядра: тип задачи известен
 * только в рантайме (диспетчеризация payload из БД), контрактную пару
 * type↔payload гарантирует исполнитель на стороне воркера
 */
type TOutgoingWorkerRequest = { requestId: number; type: TTaskType; payload: unknown }

type TPendingRequest = {
  request: TOutgoingWorkerRequest
  promise: Promise<TTaskWorkerResponse>
  resolve: (value: TTaskWorkerResponse) => void
  reject: (error: Error) => void
  timeoutId: NodeJS.Timeout | null
}

export class TaskWorkerClient {
  private isTerminated: boolean = false
  private pendingRequests = new Map<number, TPendingRequest>()
  private lastRequestId: number = 0
  private worker: Worker | null = null
  private progressHandlers: Array<(event: TTaskWorkerProgressEvent) => void> = []

  constructor() {
    this.isTerminated = false
  }

  private ensureWorker(): Worker {
    if (this.isTerminated) {
      throw new AppError({ ...appContext, code: 'WORKER_TERMINATED', message: 'Worker terminated' })
    }

    if (this.worker) return this.worker

    const entryPath = resolveTaskWorkerEntryPath()
    logger.log('Starting worker from', entryPath)

    const worker = new Worker(entryPath)

    worker.on('message', (message) => this.handleWorkerResponse(message))
    worker.on('error', (error) => this.handleWorkerError(error))
    worker.on('exit', (code) => this.handleWorkerExit(code))

    this.worker = worker
    return worker
  }

  private getRequest(requestId: number): TPendingRequest | undefined {
    return this.pendingRequests.get(requestId)
  }

  private deleteRequest(requestId: number) {
    const pendingRequest = this.getRequest(requestId)

    if (!pendingRequest) {
      logger.error('Worker request not found to delete', requestId)
      return
    }

    if (pendingRequest.timeoutId !== null) clearTimeout(pendingRequest.timeoutId)
    return this.pendingRequests.delete(requestId)
  }

  private setRequest(requestId: number, pendingRequest: TPendingRequest) {
    if (this.pendingRequests.has(requestId)) {
      throw new AppError({
        ...appContext,
        code: 'WORKER_REQUEST_ALREADY_SET',
        message: `Worker request already set with id ${requestId}`,
        details: { requestId }
      })
    }

    this.pendingRequests.set(requestId, pendingRequest)

    return this
  }

  /**
   * Типизированная отправка — для вызовов, где тип задачи известен статически
   * (например, scanSource с SCAN_SOURCE)
   */
  public sendRequest<GType extends TTaskType>(
    type: GType,
    payload: TTaskWorkerRequestByType<GType>['payload'],
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS
  ): Promise<TTaskWorkerResponseByType<GType>> {
    return this.sendTaskRequest(type, payload, timeoutMs) as Promise<
      TTaskWorkerResponseByType<GType>
    >
  }

  /**
   * Тип-ослабленная отправка — для диспетчеризации задач очереди, где type
   * и payload приходят из БД и статически не связаны. Новые контракты воркеров
   * расширяются без изменений этого пути.
   */
  public sendTaskRequest(
    type: TTaskType,
    payload: unknown,
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS
  ): Promise<TTaskWorkerResponse> {
    const worker = this.ensureWorker()

    const { promise, resolve, reject } = createDeferredPromise<TTaskWorkerResponse>()

    const requestId = this.lastRequestId++

    const request: TOutgoingWorkerRequest = { requestId, type, payload }

    const rejectOnTimeout = () => {
      this.failPendingRequest(
        requestId,
        new AppError({
          ...appContext,
          code: 'WORKER_REQUEST_TIMEOUT',
          message: `Worker request timed out after ${timeoutMs}ms`,
          details: { request: request, timeoutMs }
        })
      )
    }

    const timeoutId = timeoutMs > 0 ? setTimeout(rejectOnTimeout, timeoutMs) : null

    const newPendingRequest: TPendingRequest = {
      request: request,
      promise,
      resolve,
      reject,
      timeoutId
    }

    try {
      this.setRequest(requestId, newPendingRequest)
      worker.postMessage(request)
    } catch (error) {
      this.deleteRequest(requestId)
      reject(
        new AppError({
          ...appContext,
          code: 'WORKER_REQUEST_SET_FAILED',
          message: 'Worker request set failed',
          details: { request, error }
        })
      )
    }

    return promise
  }

  private isValidResponse(message: unknown): message is TTaskWorkerResponse {
    return (
      isObject(message) &&
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      isNumber((message as any).requestId) &&
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      isString((message as any).type) &&
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      isObject((message as any).payload)
    )
  }

  /**
   * Подписка на промежуточные progress-сообщения воркера
   */
  public onProgress(handler: (event: TTaskWorkerProgressEvent) => void): void {
    this.progressHandlers.push(handler)
  }

  private isProgressMessage(message: unknown): message is TTaskWorkerProgressMessage {
    return (
      isObject(message) &&
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      isNumber((message as any).requestId) &&
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (message as any).type === 'progress' &&
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      isObject((message as any).payload)
    )
  }

  private emitProgress(message: TTaskWorkerProgressMessage): void {
    // Прогресс завершённого/отменённого запроса не транслируем: «хвостовое»
    // сообщение неряшливого исполнителя иначе припишется следующей задаче
    // этого воркера и сбросит её watchdog
    if (!this.pendingRequests.has(message.requestId)) return
    // Поля payload пришли из другого треда — доверяем только после проверки типов
    const payload = message.payload
    const event: TTaskWorkerProgressEvent = {
      requestId: message.requestId,
      step: isString(payload.step) ? payload.step : undefined,
      progressCurrent: isNumber(payload.progressCurrent) ? payload.progressCurrent : undefined,
      progressTotal: isNumber(payload.progressTotal) ? payload.progressTotal : undefined
    }
    for (const handler of this.progressHandlers) {
      try {
        handler(event)
      } catch (error) {
        logger.error('Progress handler failed', error)
      }
    }
  }

  private handleWorkerResponse(message: unknown) {
    // @TODO: Add ZOD schema validation for the response

    if (this.isProgressMessage(message)) {
      this.emitProgress(message)
      return
    }

    if (!this.isValidResponse(message)) {
      logger.error('Worker response is not valid', message)
      return
    }

    const response: TTaskWorkerResponse = message

    if (response.type === 'error') {
      logger.error('Worker response received an error for request with id', response.requestId)
      this.failPendingRequest(
        response.requestId,
        new AppError({
          ...appContext,
          code: 'WORKER_RESPONSE_ERROR',
          message: 'Worker response error',
          details: { response }
        })
      )
      return
    }

    const pendingRequest = this.getRequest(response.requestId)

    if (!pendingRequest) {
      logger.error('Worker response received for unknown request', response)
      return
    }

    this.deleteRequest(response.requestId)
    pendingRequest.resolve(response)
  }

  private failAllPendingRequests(code: number) {
    const error = new AppError({
      ...appContext,
      code: 'WORKER_EXITED',
      message: 'Worker exited',
      details: { code }
    })

    for (const requestId of Array.from(this.pendingRequests.keys())) {
      this.failPendingRequest(requestId, error)
    }
  }

  private failPendingRequest(requestId: number, error: Error) {
    const pendingRequest = this.getRequest(requestId)

    if (!pendingRequest) {
      logger.error('Worker request not found to fail', requestId)
      return
    }

    this.deleteRequest(requestId)
    pendingRequest.reject(error)
  }

  private handleWorkerError(error: Error) {
    logger.error('Worker error', error)
    this.failAllPendingRequests(1)
  }

  private handleWorkerExit(code: number) {
    logger.error('Worker exited with code', code)
    this.failAllPendingRequests(code)
  }

  public async terminate() {
    this.failAllPendingRequests(0)

    const worker = this.worker
    this.worker = null
    this.isTerminated = true

    if (worker) {
      const code = await worker.terminate()
      logger.log('Worker terminated with code', code)
    }
  }
}

export const taskWorkerClient = new TaskWorkerClient()
