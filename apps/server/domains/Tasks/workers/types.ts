import { TTaskWorkerContracts, TTaskWorkerProgressMessage } from './contracts'

export type TTaskWorkerRequest = TTaskWorkerContracts['request']
export type TTaskWorkerResponse = TTaskWorkerContracts['response']

export type { TTaskWorkerProgressMessage }

export type TTaskWorkerProgressEvent = {
  requestId: number
  step?: string
  progressCurrent?: number
  progressTotal?: number
}

export type TTaskWorkerRequestByType<GTaskType> = Extract<TTaskWorkerRequest, { type: GTaskType }>

export type TTaskWorkerResponseByType<GTaskType> = Extract<TTaskWorkerResponse, { type: GTaskType }>
