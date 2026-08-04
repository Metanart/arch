import { beforeEach, describe, expect, it, vi } from 'vitest'

import { TASK_TYPE } from '@arch/contracts'

import { TaskWorkerManager } from './TaskWorkerManager'

type TProgressEmitter = (event: {
  requestId: number
  step?: string
  progressCurrent?: number
  progressTotal?: number
}) => void

const mockSendRequest = vi.hoisted(() => vi.fn())
const mockTerminate = vi.hoisted(() => vi.fn())
const mockConstructor = vi.hoisted(() => vi.fn())
// Прогресс-колбэки, зарегистрированные менеджером — по одному на воркера,
// в порядке создания воркеров
const progressEmitters = vi.hoisted(() => [] as TProgressEmitter[])

vi.mock('./TaskWorkerClient', () => {
  class MockTaskWorkerClient {
    sendTaskRequest = mockSendRequest
    terminate = mockTerminate
    onProgress = (handler: TProgressEmitter) => {
      progressEmitters.push(handler)
    }
    constructor() {
      mockConstructor()
    }
  }
  return { TaskWorkerClient: MockTaskWorkerClient, NO_REQUEST_TIMEOUT: 0 }
})

describe('TaskWorkerManager', () => {
  const maxWorkers = 2
  let manager: TaskWorkerManager

  beforeEach(() => {
    vi.clearAllMocks()
    progressEmitters.length = 0
    mockTerminate.mockResolvedValue(undefined)
    manager = new TaskWorkerManager({ maxWorkers })
  })

  describe('start/stop', () => {
    it('creates maxWorkers TaskWorkerClient instances on start', async () => {
      await manager.start()
      expect(mockConstructor).toHaveBeenCalledTimes(maxWorkers)
    })

    it('calls terminate on each worker on stop', async () => {
      await manager.start()
      await manager.stop()
      expect(mockTerminate).toHaveBeenCalledTimes(maxWorkers)
    })

    it('is idempotent: start twice does not create more workers', async () => {
      await manager.start()
      await manager.start()
      expect(mockConstructor).toHaveBeenCalledTimes(maxWorkers)
    })

    it('is idempotent: stop when not started is safe', async () => {
      await manager.stop()
      expect(mockTerminate).not.toHaveBeenCalled()
    })
  })

  describe('pool state', () => {
    it('getMaxWorkers returns constructor value', () => {
      expect(manager.getMaxWorkers()).toBe(maxWorkers)
    })

    it('hasAvailableWorker is false when not started', () => {
      expect(manager.hasAvailableWorker()).toBe(false)
    })

    it('hasAvailableWorker is true after start when no tasks running', async () => {
      await manager.start()
      expect(manager.hasAvailableWorker()).toBe(true)
    })

    it('getActiveWorkerCount is 0 when no tasks running', async () => {
      await manager.start()
      expect(manager.getActiveWorkerCount()).toBe(0)
    })
  })

  describe('executeTask', () => {
    it('dispatches to a worker and emits onTaskCompleted when sendRequest resolves', async () => {
      await manager.start()
      const completed = vi.fn().mockResolvedValue(undefined)
      manager.onTaskCompleted(completed)

      mockSendRequest.mockResolvedValueOnce({
        requestId: 1,
        type: TASK_TYPE.MULTIPLY,
        payload: { result: 10 }
      })

      const dispatched = manager.executeTask({
        taskId: 't1',
        type: TASK_TYPE.MULTIPLY,
        payload: { value: 5 }
      })
      expect(dispatched).toBe(true)

      await vi.waitFor(
        () => {
          expect(mockSendRequest).toHaveBeenCalledWith(TASK_TYPE.MULTIPLY, { value: 5 }, 0)
          expect(completed).toHaveBeenCalledWith(
            expect.objectContaining({
              taskId: 't1',
              result: { result: 10 },
              durationMs: expect.any(Number)
            })
          )
        },
        { timeout: 500 }
      )
    })

    it('emits onTaskFailed when sendRequest rejects', async () => {
      await manager.start()
      const failed = vi.fn().mockResolvedValue(undefined)
      manager.onTaskFailed(failed)
      const err = new Error('worker error')
      mockSendRequest.mockRejectedValueOnce(err)

      manager.executeTask({
        taskId: 't2',
        type: TASK_TYPE.MULTIPLY,
        payload: { value: 1 }
      })

      await vi.waitFor(
        () => {
          expect(failed).toHaveBeenCalledWith(
            expect.objectContaining({
              taskId: 't2',
              error: err,
              durationMs: expect.any(Number)
            })
          )
        },
        { timeout: 500 }
      )
    })

    it('returns false when all workers are busy and true again after a worker frees', async () => {
      await manager.start()
      const completed = vi.fn().mockResolvedValue(undefined)
      manager.onTaskCompleted(completed)

      let resolveFirst: (v: unknown) => void
      let resolveSecond: (v: unknown) => void
      const firstPromise = new Promise<unknown>((resolve) => {
        resolveFirst = resolve
      })
      const secondPromise = new Promise<unknown>((resolve) => {
        resolveSecond = resolve
      })
      mockSendRequest
        .mockReturnValueOnce(firstPromise)
        .mockReturnValueOnce(secondPromise)
        .mockResolvedValueOnce({ requestId: 3, type: TASK_TYPE.MULTIPLY, payload: { result: 4 } })

      expect(
        manager.executeTask({ taskId: 't3', type: TASK_TYPE.MULTIPLY, payload: { value: 2 } })
      ).toBe(true)
      expect(
        manager.executeTask({ taskId: 't4', type: TASK_TYPE.MULTIPLY, payload: { value: 2 } })
      ).toBe(true)
      expect(
        manager.executeTask({ taskId: 't5', type: TASK_TYPE.MULTIPLY, payload: { value: 2 } })
      ).toBe(false)
      expect(manager.hasAvailableWorker()).toBe(false)

      resolveFirst!({ requestId: 1, type: TASK_TYPE.MULTIPLY, payload: { result: 4 } })
      resolveSecond!({ requestId: 2, type: TASK_TYPE.MULTIPLY, payload: { result: 4 } })

      await vi.waitFor(
        () => {
          expect(completed).toHaveBeenCalledTimes(2)
          expect(manager.hasAvailableWorker()).toBe(true)
        },
        { timeout: 500 }
      )

      expect(
        manager.executeTask({ taskId: 't5', type: TASK_TYPE.MULTIPLY, payload: { value: 2 } })
      ).toBe(true)
      await vi.waitFor(
        () => {
          expect(completed).toHaveBeenCalledTimes(3)
        },
        { timeout: 500 }
      )
    })

    it('executeTask when not started returns false', () => {
      expect(
        manager.executeTask({ taskId: 't0', type: TASK_TYPE.MULTIPLY, payload: { value: 1 } })
      ).toBe(false)
      expect(mockSendRequest).not.toHaveBeenCalled()
    })
  })

  describe('progress', () => {
    it('correlates worker progress to the running taskId and emits onTaskProgress', async () => {
      await manager.start()
      const progress = vi.fn().mockResolvedValue(undefined)
      manager.onTaskProgress(progress)

      mockSendRequest.mockReturnValueOnce(new Promise(() => null))
      manager.executeTask({ taskId: 'p1', type: TASK_TYPE.MULTIPLY, payload: { value: 1 } })

      // Первый диспатч уходит первому воркеру — его эмиттер под индексом 0
      progressEmitters[0]!({ requestId: 0, step: 'unpack', progressCurrent: 3, progressTotal: 10 })

      await vi.waitFor(
        () => {
          expect(progress).toHaveBeenCalledWith({
            taskId: 'p1',
            step: 'unpack',
            progressCurrent: 3,
            progressTotal: 10
          })
        },
        { timeout: 500 }
      )
    })

    it('ignores progress from an idle worker', async () => {
      await manager.start()
      const progress = vi.fn().mockResolvedValue(undefined)
      manager.onTaskProgress(progress)

      // Никто не занят — прогресс не с чем коррелировать
      progressEmitters[1]!({ requestId: 0, step: 'unpack' })

      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(progress).not.toHaveBeenCalled()
    })

    it('resets the watchdog on progress: a slow but alive task survives, a silent one dies', async () => {
      // Широкие тайминги (200/50), чтобы event-loop-фризы на нагруженном
      // CI-раннере не роняли тест ложно
      const watchdogManager = new TaskWorkerManager({ maxWorkers: 1, taskTimeoutMs: 200 })
      await watchdogManager.start()
      const failed = vi.fn().mockResolvedValue(undefined)
      watchdogManager.onTaskFailed(failed)

      mockSendRequest.mockReturnValueOnce(new Promise(() => null))
      watchdogManager.executeTask({
        taskId: 'slow',
        type: TASK_TYPE.MULTIPLY,
        payload: { value: 1 }
      })

      // Шлём прогресс каждые 50мс — задача живёт заметно дольше taskTimeoutMs
      const progressInterval = setInterval(() => {
        progressEmitters[0]!({ requestId: 0, progressCurrent: 1 })
      }, 50)
      await new Promise((resolve) => setTimeout(resolve, 600))
      expect(failed).not.toHaveBeenCalled()

      // Замолчали — watchdog добивает
      clearInterval(progressInterval)
      await vi.waitFor(
        () => {
          expect(failed).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'slow' }))
        },
        { timeout: 1000 }
      )

      await watchdogManager.stop()
    })
  })

  describe('task timeout watchdog', () => {
    it('terminates a hung worker, replaces it and emits onTaskFailed', async () => {
      const watchdogManager = new TaskWorkerManager({ maxWorkers: 1, taskTimeoutMs: 30 })
      await watchdogManager.start()
      const failed = vi.fn().mockResolvedValue(undefined)
      watchdogManager.onTaskFailed(failed)

      // Запрос, который никогда не завершится — «зависший» воркер
      mockSendRequest.mockReturnValueOnce(new Promise(() => null))

      expect(
        watchdogManager.executeTask({
          taskId: 'hung',
          type: TASK_TYPE.MULTIPLY,
          payload: { value: 1 }
        })
      ).toBe(true)
      expect(watchdogManager.hasAvailableWorker()).toBe(false)

      await vi.waitFor(
        () => {
          expect(failed).toHaveBeenCalledWith(
            expect.objectContaining({
              taskId: 'hung',
              error: expect.objectContaining({ message: expect.stringContaining('exceeded') })
            })
          )
          expect(mockTerminate).toHaveBeenCalledTimes(1)
          // Воркер заменён свежим — пул снова доступен
          expect(watchdogManager.hasAvailableWorker()).toBe(true)
        },
        { timeout: 1000 }
      )

      await watchdogManager.stop()
    })
  })

  describe('event handlers', () => {
    it('invokes all onTaskCompleted handlers', async () => {
      await manager.start()
      const h1 = vi.fn().mockResolvedValue(undefined)
      const h2 = vi.fn().mockResolvedValue(undefined)
      manager.onTaskCompleted(h1)
      manager.onTaskCompleted(h2)
      mockSendRequest.mockResolvedValueOnce({
        requestId: 1,
        type: TASK_TYPE.MULTIPLY,
        payload: { result: 0 }
      })

      manager.executeTask({ taskId: 't6', type: TASK_TYPE.MULTIPLY, payload: { value: 0 } })

      await vi.waitFor(
        () => {
          expect(h1).toHaveBeenCalledOnce()
          expect(h2).toHaveBeenCalledOnce()
        },
        { timeout: 500 }
      )
    })
  })
})
