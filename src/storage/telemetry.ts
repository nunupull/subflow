import { estimateAsrCostUsd, estimateLlmCostUsd } from '@/core/intelligence/cost-estimator';
import { createEmptyTelemetry, TELEMETRY_STORAGE_KEY } from '@/shared/constants';
import { isRecord } from '@/shared/messages';
import type { LlmUsage, ProviderUsageStat, UsageTelemetry } from '@/shared/types';

let memoryFallbackTelemetry: UsageTelemetry | null = null;
let mutationChain: Promise<UsageTelemetry> = Promise.resolve(createEmptyTelemetry());

function hasChromeLocalStorage(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    Boolean(chrome?.storage?.local) &&
    typeof chrome.storage.local.get === 'function' &&
    typeof chrome.storage.local.set === 'function'
  );
}

function createEmptyProviderStat(): ProviderUsageStat {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    asrSeconds: 0,
    estimatedCostUsd: 0,
    avgLatencyMs: 0,
    errors: 0,
  };
}

function safeNonNegNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function normalizeTelemetry(raw: unknown): UsageTelemetry {
  const base = createEmptyTelemetry();
  if (!isRecord(raw)) return base;

  const byProvider: Record<string, ProviderUsageStat> = {};
  if (isRecord(raw.byProvider)) {
    for (const [key, statRaw] of Object.entries(raw.byProvider)) {
      if (!isRecord(statRaw)) continue;
      byProvider[key] = {
        requests: Math.round(safeNonNegNumber(statRaw.requests)),
        inputTokens: Math.round(safeNonNegNumber(statRaw.inputTokens)),
        outputTokens: Math.round(safeNonNegNumber(statRaw.outputTokens)),
        cachedTokens: Math.round(safeNonNegNumber(statRaw.cachedTokens)),
        asrSeconds: Number(safeNonNegNumber(statRaw.asrSeconds).toFixed(3)),
        estimatedCostUsd: Number(safeNonNegNumber(statRaw.estimatedCostUsd).toFixed(8)),
        avgLatencyMs: Math.round(safeNonNegNumber(statRaw.avgLatencyMs)),
        errors: Math.round(safeNonNegNumber(statRaw.errors)),
      };
    }
  }

  return {
    totalLlmInputTokens: Math.round(safeNonNegNumber(raw.totalLlmInputTokens)),
    totalLlmOutputTokens: Math.round(safeNonNegNumber(raw.totalLlmOutputTokens)),
    totalLlmCachedTokens: Math.round(safeNonNegNumber(raw.totalLlmCachedTokens)),
    totalAsrSeconds: Number(safeNonNegNumber(raw.totalAsrSeconds).toFixed(3)),
    cacheHits: Math.round(safeNonNegNumber(raw.cacheHits)),
    jobsCompleted: Math.round(safeNonNegNumber(raw.jobsCompleted)),
    estimatedCostUsd: Number(safeNonNegNumber(raw.estimatedCostUsd).toFixed(8)),
    byProvider,
    lastResetAt: safeNonNegNumber(raw.lastResetAt, base.lastResetAt),
  };
}

async function readRawTelemetry(): Promise<UsageTelemetry> {
  if (hasChromeLocalStorage()) {
    const stored = await chrome.storage.local.get(TELEMETRY_STORAGE_KEY);
    return normalizeTelemetry(stored[TELEMETRY_STORAGE_KEY]);
  }
  if (!memoryFallbackTelemetry) {
    memoryFallbackTelemetry = createEmptyTelemetry();
  }
  return normalizeTelemetry(memoryFallbackTelemetry);
}

async function writeRawTelemetry(next: UsageTelemetry): Promise<UsageTelemetry> {
  const normalized = normalizeTelemetry(next);
  memoryFallbackTelemetry = normalized;
  if (hasChromeLocalStorage()) {
    await chrome.storage.local.set({ [TELEMETRY_STORAGE_KEY]: normalized });
  }
  return normalized;
}

function enqueueTelemetryMutation(
  mutator: (current: UsageTelemetry) => UsageTelemetry,
): Promise<UsageTelemetry> {
  const nextOp = mutationChain
    .catch(() => createEmptyTelemetry())
    .then(async () => {
      const current = await readRawTelemetry();
      const updated = mutator(current);
      return writeRawTelemetry(updated);
    });
  mutationChain = nextOp;
  return nextOp;
}

export async function getTelemetry(): Promise<UsageTelemetry> {
  await mutationChain.catch(() => {});
  return readRawTelemetry();
}

export async function resetTelemetry(): Promise<UsageTelemetry> {
  return enqueueTelemetryMutation(() => createEmptyTelemetry(Date.now()));
}

export interface RecordLlmTelemetryParams {
  providerId: string;
  model?: string;
  usage?: LlmUsage;
  latencyMs?: number;
  isError?: boolean;
}

export async function recordLlmUsage(params: RecordLlmTelemetryParams): Promise<UsageTelemetry> {
  const providerKey = params.providerId.trim() || 'unknown-llm';
  const inputTokens = Math.max(0, Math.round(params.usage?.inputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(params.usage?.outputTokens ?? 0));
  const cachedTokens = Math.min(
    inputTokens,
    Math.max(0, Math.round(params.usage?.cachedInputTokens ?? 0)),
  );

  const callCost = params.isError
    ? 0
    : estimateLlmCostUsd({
        providerId: providerKey,
        model: params.model,
        inputTokens,
        outputTokens,
        cachedInputTokens: cachedTokens,
      });

  return enqueueTelemetryMutation((cur) => {
    const prevStat = cur.byProvider[providerKey] ?? createEmptyProviderStat();
    const nextRequests = prevStat.requests + 1;
    const avgLatencyMs =
      typeof params.latencyMs === 'number' && Number.isFinite(params.latencyMs) && params.latencyMs >= 0
        ? Math.round((prevStat.avgLatencyMs * prevStat.requests + params.latencyMs) / nextRequests)
        : prevStat.avgLatencyMs;

    const nextStat: ProviderUsageStat = {
      ...prevStat,
      requests: nextRequests,
      inputTokens: prevStat.inputTokens + inputTokens,
      outputTokens: prevStat.outputTokens + outputTokens,
      cachedTokens: prevStat.cachedTokens + cachedTokens,
      estimatedCostUsd: Number((prevStat.estimatedCostUsd + callCost).toFixed(8)),
      avgLatencyMs,
      errors: prevStat.errors + (params.isError ? 1 : 0),
    };

    return {
      ...cur,
      totalLlmInputTokens: cur.totalLlmInputTokens + inputTokens,
      totalLlmOutputTokens: cur.totalLlmOutputTokens + outputTokens,
      totalLlmCachedTokens: cur.totalLlmCachedTokens + cachedTokens,
      estimatedCostUsd: Number((cur.estimatedCostUsd + callCost).toFixed(8)),
      byProvider: {
        ...cur.byProvider,
        [providerKey]: nextStat,
      },
    };
  });
}

export interface RecordAsrTelemetryParams {
  providerId: string;
  model?: string;
  durationSeconds: number;
  minBillableSeconds?: number;
  latencyMs?: number;
  isError?: boolean;
}

export async function recordAsrUsage(params: RecordAsrTelemetryParams): Promise<UsageTelemetry> {
  const providerKey = params.providerId.trim() || 'unknown-asr';
  const durationSeconds =
    Number.isFinite(params.durationSeconds) && params.durationSeconds > 0
      ? params.durationSeconds
      : 0;

  const callCost = params.isError
    ? 0
    : estimateAsrCostUsd({
        providerId: providerKey,
        model: params.model,
        durationSeconds,
        minBillableSeconds: params.minBillableSeconds,
      });

  return enqueueTelemetryMutation((cur) => {
    const prevStat = cur.byProvider[providerKey] ?? createEmptyProviderStat();
    const nextRequests = prevStat.requests + 1;
    const avgLatencyMs =
      typeof params.latencyMs === 'number' && Number.isFinite(params.latencyMs) && params.latencyMs >= 0
        ? Math.round((prevStat.avgLatencyMs * prevStat.requests + params.latencyMs) / nextRequests)
        : prevStat.avgLatencyMs;

    const nextStat: ProviderUsageStat = {
      ...prevStat,
      requests: nextRequests,
      asrSeconds: Number((prevStat.asrSeconds + durationSeconds).toFixed(3)),
      estimatedCostUsd: Number((prevStat.estimatedCostUsd + callCost).toFixed(8)),
      avgLatencyMs,
      errors: prevStat.errors + (params.isError ? 1 : 0),
    };

    return {
      ...cur,
      totalAsrSeconds: Number((cur.totalAsrSeconds + durationSeconds).toFixed(3)),
      estimatedCostUsd: Number((cur.estimatedCostUsd + callCost).toFixed(8)),
      byProvider: {
        ...cur.byProvider,
        [providerKey]: nextStat,
      },
    };
  });
}

export async function recordCacheHit(count = 1): Promise<UsageTelemetry> {
  const delta = Math.max(1, Math.round(count));
  return enqueueTelemetryMutation((cur) => ({
    ...cur,
    cacheHits: cur.cacheHits + delta,
  }));
}

export async function recordJobCompleted(count = 1): Promise<UsageTelemetry> {
  const delta = Math.max(1, Math.round(count));
  return enqueueTelemetryMutation((cur) => ({
    ...cur,
    jobsCompleted: cur.jobsCompleted + delta,
  }));
}
