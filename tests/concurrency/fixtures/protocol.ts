import type { WagerPayload } from '../../../src/modules/wagering/application/wager-request';
import type { SubmissionResponse } from '../../../src/modules/wagering/application/processing-result';

export interface WorkItem { input: WagerPayload; key: string; withholdResponse?: boolean }
export type WorkResult = { ok: true; response: SubmissionResponse } | { ok: false; code: string };
export type WorkerCommand =
  | { type: 'prepare'; id: string; batchId: string; items: WorkItem[] }
  | { type: 'release'; id: string; batchId: string }
  | { type: 'stop' };
export type WorkerReply =
  | { type: 'ready'; pid: number; databasePid: number }
  | { type: 'armed'; id: string; pid: number; count: number }
  | { type: 'completed'; id: string; pid: number; results: WorkResult[] }
  | { type: 'committed'; id: string; pid: number }
  | { type: 'fatal'; id?: string; code: string };
