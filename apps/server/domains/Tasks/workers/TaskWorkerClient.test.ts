import { describe, expect, it, vi } from 'vitest'

import { TaskWorkerClient } from './TaskWorkerClient'

vi.mock('electron', () => ({
  app: {
    isReady: () => true,
    getAppPath: () => 'C:/fake-app-path'
  }
}))

type TClientInternals = {
  handleWorkerResponse(message: unknown): void
  pendingRequests: Map<number, unknown>
}

function internals(client: TaskWorkerClient): TClientInternals {
  return client as unknown as TClientInternals
}

/** Имитация «живого» запроса: прогресс транслируется только для активных requestId */
function seedPendingRequest(client: TaskWorkerClient, requestId: number): void {
  internals(client).pendingRequests.set(requestId, {
    request: { requestId },
    promise: Promise.resolve(),
    resolve: () => null,
    reject: () => null,
    timeoutId: null
  })
}

describe('TaskWorkerClient progress routing', () => {
  it('routes progress messages of an active request to onProgress handlers', () => {
    const client = new TaskWorkerClient()
    const progress = vi.fn()
    client.onProgress(progress)
    seedPendingRequest(client, 5)

    internals(client).handleWorkerResponse({
      requestId: 5,
      type: 'progress',
      payload: { step: 'extract', progressCurrent: 2, progressTotal: 8 }
    })

    expect(progress).toHaveBeenCalledWith({
      requestId: 5,
      step: 'extract',
      progressCurrent: 2,
      progressTotal: 8
    })
  })

  it('drops progress for an unknown (already settled) requestId', () => {
    const client = new TaskWorkerClient()
    const progress = vi.fn()
    client.onProgress(progress)

    internals(client).handleWorkerResponse({
      requestId: 99,
      type: 'progress',
      payload: { step: 'stale' }
    })

    expect(progress).not.toHaveBeenCalled()
  })

  it('sanitizes payload fields of wrong types', () => {
    const client = new TaskWorkerClient()
    const progress = vi.fn()
    client.onProgress(progress)
    seedPendingRequest(client, 1)

    internals(client).handleWorkerResponse({
      requestId: 1,
      type: 'progress',
      payload: { step: 123, progressCurrent: 'not-a-number', progressTotal: 8 }
    })

    expect(progress).toHaveBeenCalledWith({
      requestId: 1,
      step: undefined,
      progressCurrent: undefined,
      progressTotal: 8
    })
  })

  it('a failing progress handler does not break other handlers', () => {
    const client = new TaskWorkerClient()
    const broken = vi.fn(() => {
      throw new Error('handler crashed')
    })
    const healthy = vi.fn()
    client.onProgress(broken)
    client.onProgress(healthy)
    seedPendingRequest(client, 1)

    internals(client).handleWorkerResponse({
      requestId: 1,
      type: 'progress',
      payload: { step: 'x' }
    })

    expect(broken).toHaveBeenCalled()
    expect(healthy).toHaveBeenCalled()
  })

  it('ignores malformed messages without throwing', () => {
    const client = new TaskWorkerClient()
    const progress = vi.fn()
    client.onProgress(progress)

    internals(client).handleWorkerResponse('garbage')
    internals(client).handleWorkerResponse({ type: 'progress' })
    internals(client).handleWorkerResponse({ requestId: 1, type: 'progress', payload: null })

    expect(progress).not.toHaveBeenCalled()
  })
})
