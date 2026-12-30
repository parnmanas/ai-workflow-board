import type { AutoSkipReason } from '../../entities/AutoProjectState';

/** 부른 쪽의 잘못이나 지금 할 수 없는 일 — `status` 는 REST 의 HTTP 상태, `code` 는 화면이 문장을 고르는 값이다. */
export class AutoRunError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly skip?: AutoSkipReason) {
    super(message);
    this.name = 'AutoRunError';
  }
}
