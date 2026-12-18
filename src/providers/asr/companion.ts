// 预留可选本地伴生服务客户端（Companion Server，127.0.0.1:<port>）
// P0 仅预留健康检查、全片异步任务提交与轮询契约，供 P1 无缝启用（零绕过逻辑）。

import type {
  CompanionJobResponse,
  ExtensionSettings,
  HealthCheckResult,
} from '../../shared/types';
import {
  ProviderError,
  isAbortLike,
  safeReadErrorBody,
  trimTrailingSlash,
} from '../errors';

export interface CompanionClientDeps {
  fetchImpl?: typeof fetch;
}

export interface SubmitCompanionJobInput {
  url?: string;
  videoKey: string;
  language?: string;
  model?: string;
  audioBase64?: string;
  mimeType?: string;
  forwardAsr?: {
    baseUrl: string;
    apiKey: string;
    model: string;
  };
}

export class CompanionClient {
  private readonly config: ExtensionSettings['companion'];
  private readonly fetchImpl: typeof fetch;

  constructor(config: ExtensionSettings['companion'], deps: CompanionClientDeps = {}) {
    this.config = config;
    this.fetchImpl = deps.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  }

  private getBaseUrl(): string {
    const base = trimTrailingSlash(this.config.baseUrl);
    if (!base) {
      throw new ProviderError({
        code: 'COMPANION_UNAVAILABLE',
        message: 'Companion server URL is not configured.',
      });
    }
    return base;
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...(extra ?? {}) };
    if (this.config.apiKey?.trim()) {
      headers.Authorization = `Bearer ${this.config.apiKey.trim()}`;
    }
    return headers;
  }

  public async healthCheck(signal?: AbortSignal): Promise<HealthCheckResult> {
    const start = Date.now();
    try {
      const url = `${this.getBaseUrl()}/health`;
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers: this.buildHeaders(),
        signal,
      });
      if (!res.ok) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          errorCode: 'COMPANION_UNAVAILABLE',
          error: `Companion server returned HTTP ${res.status}.`,
        };
      }
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: 'Companion server is reachable.',
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        errorCode: 'COMPANION_UNAVAILABLE',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public async submitJob(
    input: SubmitCompanionJobInput,
    signal?: AbortSignal,
  ): Promise<CompanionJobResponse> {
    const url = `${this.getBaseUrl()}/v1/jobs`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: this.buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(input),
        signal,
      });
    } catch (err) {
      if (isAbortLike(err)) throw err;
      throw new ProviderError({
        code: 'COMPANION_UNAVAILABLE',
        message: 'Cannot reach local companion server.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    if (!res.ok) {
      const detail = await safeReadErrorBody(res);
      throw new ProviderError({
        code: 'COMPANION_UNAVAILABLE',
        message: `Companion job submission failed (HTTP ${res.status}).`,
        status: res.status,
        retryable: res.status >= 500,
        detail,
      });
    }
    return (await res.json()) as CompanionJobResponse;
  }

  public async pollJob(jobId: string, signal?: AbortSignal): Promise<CompanionJobResponse> {
    const url = `${this.getBaseUrl()}/v1/jobs/${encodeURIComponent(jobId)}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: this.buildHeaders(),
        signal,
      });
    } catch (err) {
      if (isAbortLike(err)) throw err;
      throw new ProviderError({
        code: 'COMPANION_UNAVAILABLE',
        message: 'Cannot poll companion job status.',
        retryable: true,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    if (!res.ok) {
      const detail = await safeReadErrorBody(res);
      throw new ProviderError({
        code: 'COMPANION_UNAVAILABLE',
        message: `Companion job poll failed (HTTP ${res.status}).`,
        status: res.status,
        retryable: res.status >= 500,
        detail,
      });
    }
    return (await res.json()) as CompanionJobResponse;
  }

  public async cancelJob(jobId: string, signal?: AbortSignal): Promise<{ cancelled: boolean }> {
    const url = `${this.getBaseUrl()}/v1/jobs/${encodeURIComponent(jobId)}`;
    try {
      const res = await this.fetchImpl(url, {
        method: 'DELETE',
        headers: this.buildHeaders(),
        signal,
      });
      return { cancelled: res.ok };
    } catch (err) {
      if (isAbortLike(err)) throw err;
      return { cancelled: false };
    }
  }
}

export { CompanionClient as CompanionAsrClient };

export function createCompanionClient(
  config: ExtensionSettings['companion'],
  deps?: CompanionClientDeps,
): CompanionClient {
  return new CompanionClient(config, deps);
}
