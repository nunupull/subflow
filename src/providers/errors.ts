// Provider 统一错误封装与 HTTP/URL 辅助（仅依赖标准 Fetch / URL API）

import type { ErrorCode, JobError } from '../shared/types';

export class ProviderError extends Error {
  public readonly code: ErrorCode;
  public readonly status?: number;
  public readonly retryable: boolean;
  public readonly retryAfterMs?: number;
  public readonly detail?: string;

  constructor(params: {
    code: ErrorCode;
    message: string;
    status?: number;
    retryable?: boolean;
    retryAfterMs?: number;
    detail?: string;
  }) {
    super(params.message);
    this.name = 'ProviderError';
    this.code = params.code;
    this.status = params.status;
    this.retryable = params.retryable ?? false;
    this.retryAfterMs = params.retryAfterMs;
    this.detail = params.detail;
  }

  public toJobError(): JobError {
    return {
      code: this.code,
      message: this.message,
      detail: this.detail,
      retryable: this.retryable,
    };
  }
}

export function isLocalEndpoint(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.hostname === '127.0.0.1' ||
      u.hostname === 'localhost' ||
      u.hostname === '::1' ||
      u.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

export function trimTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function parseRetryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number.parseFloat(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

export async function safeReadErrorBody(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (!text) return '';
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      if (typeof parsed.error === 'string') return parsed.error.slice(0, 400);
      if (parsed.error && typeof parsed.error.message === 'string') {
        return parsed.error.message.slice(0, 400);
      }
      if (typeof parsed.message === 'string') return parsed.message.slice(0, 400);
    } catch {
      // plain text body
    }
    return text.slice(0, 400);
  } catch {
    return '';
  }
}

export function mapLlmHttpError(response: Response, detail: string): ProviderError {
  const status = response.status;
  const retryAfterMs = parseRetryAfterMs(response.headers);
  if (status === 401 || status === 403) {
    return new ProviderError({
      code: 'LLM_AUTH_FAILED',
      message: `LLM authentication failed (HTTP ${status})`,
      status,
      retryable: false,
      detail,
    });
  }
  if (status === 429) {
    return new ProviderError({
      code: 'LLM_RATE_LIMITED',
      message: 'LLM rate limit exceeded (HTTP 429)',
      status,
      retryable: true,
      retryAfterMs,
      detail,
    });
  }
  return new ProviderError({
    code: 'LLM_ERROR',
    message: `LLM request failed (HTTP ${status})`,
    status,
    retryable: status >= 500 || status === 408,
    retryAfterMs,
    detail,
  });
}

export function mapAsrHttpError(response: Response, detail: string): ProviderError {
  const status = response.status;
  const retryAfterMs = parseRetryAfterMs(response.headers);
  if (status === 401 || status === 403) {
    return new ProviderError({
      code: 'ASR_AUTH_FAILED',
      message: `ASR authentication failed (HTTP ${status})`,
      status,
      retryable: false,
      detail,
    });
  }
  if (status === 413) {
    return new ProviderError({
      code: 'ASR_FILE_TOO_LARGE',
      message: 'Audio chunk exceeds provider size limit (HTTP 413)',
      status,
      retryable: false,
      detail,
    });
  }
  if (status === 429) {
    return new ProviderError({
      code: 'ASR_RATE_LIMITED',
      message: 'ASR rate limit exceeded (HTTP 429)',
      status,
      retryable: true,
      retryAfterMs,
      detail,
    });
  }
  return new ProviderError({
    code: 'ASR_ERROR',
    message: `ASR request failed (HTTP ${status})`,
    status,
    retryable: status >= 500 || status === 408,
    retryAfterMs,
    detail,
  });
}

export function isAbortLike(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  return false;
}

export function toBlob(audio: Blob | Uint8Array, mimeType = 'audio/wav'): Blob {
  if (audio instanceof Blob) return audio;
  const copy = audio.buffer.slice(
    audio.byteOffset,
    audio.byteOffset + audio.byteLength,
  ) as ArrayBuffer;
  return new Blob([copy], { type: mimeType });
}
