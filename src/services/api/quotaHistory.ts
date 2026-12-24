/**
 * Recorded quota samples. Only the prox backend serves this endpoint.
 */

import { apiClient } from './client';

export interface QuotaHistorySample {
  atMs: number;
  authIndex: string;
  windows: { name: string; periodHours: number; usedPercent: number; resetAtMs: number }[];
}

interface RawSample {
  at: number;
  auth_index: string;
  windows: { name: string; length_seconds: number; used_percent: number; reset_at: number }[];
}

export const quotaHistoryApi = {
  list: async (sinceMs: number): Promise<QuotaHistorySample[]> => {
    const data = await apiClient.get<{ samples?: RawSample[] }>('/observability/quota-history', {
      params: { since: Math.floor(sinceMs / 1000) },
    });
    return (data?.samples ?? []).map((sample) => ({
      atMs: sample.at * 1000,
      authIndex: sample.auth_index,
      windows: sample.windows.map((window) => ({
        name: window.name,
        periodHours: window.length_seconds / 3600,
        usedPercent: window.used_percent,
        resetAtMs: window.reset_at * 1000,
      })),
    }));
  },
};
