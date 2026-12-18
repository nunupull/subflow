// LLM 单次请求硬超时与外部 AbortSignal 竞态守卫（零 DOM / 零 chrome.* 依赖）

import { ProviderError, isAbortLike } from '../errors';

export const DEFAULT_LLM_COMPLETE_TIMEOUT_MS = 25_000;
export const DEFAULT_LLM_HEALTHCHECK_TIMEOUT_MS = 12_000;

export function createLlmTimeoutError(detail?: string): ProviderError {
  return new ProviderError({
    code: 'NETWORK_ERROR',
    message: 'LLM 请求超时',
    retryable: true,
    ...(detail ? { detail } : {}),
  });
}

export function isTimeoutAbortReason(reason: unknown): boolean {
  if (!reason) return false;
  if (reason instanceof ProviderError && reason.message.includes('超时')) {
    return true;
  }
  if (typeof DOMException !== 'undefined' && reason instanceof DOMException) {
    if (reason.name === 'TimeoutError') return true;
  }
  if (reason instanceof Error) {
    if (reason.name === 'TimeoutError') return true;
    if (/timeout|timed?\s*out|超时/i.test(reason.message)) return true;
  }
  if (typeof reason === 'string' && /timeout|timed?\s*out|超时/i.test(reason)) {
    return true;
  }
  return false;
}

export interface HardTimeoutGuardParams<T> {
  timeoutMs: number;
  callerSignal?: AbortSignal;
  networkErrorMessage: string;
  run: (signal: AbortSignal) => Promise<T>;
}

/**
 * 在硬超时（默认 complete 25s / healthCheck 12s）与调用方传入的 AbortSignal 之间取最先触发者：
 * - 若因超时触发（内部计时器到期，或调用方传入了更短的 TimeoutError signal），统一抛出
 *   `ProviderError({ code: 'NETWORK_ERROR', message: 'LLM 请求超时', retryable: true })`
 * - 若因用户主动取消（常规 AbortError）触发，保持抛出 AbortError 供上层静默中止
 */
export async function executeWithLlmHardTimeout<T>(
  params: HardTimeoutGuardParams<T>,
): Promise<T> {
  const { callerSignal, networkErrorMessage, run } = params;
  const effectiveTimeoutMs =
    Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? params.timeoutMs
      : DEFAULT_LLM_COMPLETE_TIMEOUT_MS;

  if (callerSignal?.aborted) {
    if (isTimeoutAbortReason(callerSignal.reason)) {
      throw createLlmTimeoutError();
    }
    throw new DOMException('Aborted', 'AbortError');
  }

  const controller = new AbortController();
  let timedOut = false;
  let callerCancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;

  const guardPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = createLlmTimeoutError(`Exceeded ${effectiveTimeoutMs}ms hard timeout`);
      controller.abort(err);
      reject(err);
    }, effectiveTimeoutMs);

    if (callerSignal) {
      onCallerAbort = () => {
        if (timer !== undefined) clearTimeout(timer);
        if (isTimeoutAbortReason(callerSignal.reason)) {
          timedOut = true;
          const err = createLlmTimeoutError('Caller timeout signal triggered');
          controller.abort(err);
          reject(err);
        } else {
          callerCancelled = true;
          const abortErr = new DOMException('Aborted', 'AbortError');
          controller.abort(abortErr);
          reject(abortErr);
        }
      };
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  });

  try {
    return await Promise.race([run(controller.signal), guardPromise]);
  } catch (err) {
    if (timedOut || isTimeoutAbortReason(callerSignal?.reason)) {
      throw createLlmTimeoutError(err instanceof Error ? err.message : undefined);
    }
    if (callerCancelled) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (err instanceof ProviderError) {
      throw err;
    }
    if (isAbortLike(err)) {
      throw err;
    }
    if (isTimeoutAbortReason(err)) {
      throw createLlmTimeoutError(err instanceof Error ? err.message : undefined);
    }
    throw new ProviderError({
      code: 'NETWORK_ERROR',
      message: networkErrorMessage,
      retryable: true,
      detail: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}
