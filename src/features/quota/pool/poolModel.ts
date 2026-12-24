/**
 * Pooled quota math: past usage, burn rate and projection for one provider.
 *
 * Every percentage is per account, so a pool of seven accounts holds 700%.
 * Pure functions; `now` is always passed in.
 */

import { HOUR_MS } from '@/utils/time/durations';

const MINUTE_MS = 60_000;
const SPAN_DAYS = 14;
const PAST_DAYS = 3;
const FUTURE_GRID_MS = 2 * HOUR_MS;
/** Finer than a chart pixel is wide, so long histories need no point per reading. */
const PAST_GRID_MS = 30 * MINUTE_MS;
/** Relative reset headers make the same reset wobble between readings. */
const RESET_JITTER_MS = 10 * MINUTE_MS;
/** Below this, a measured rate is mostly rounding noise. */
const MIN_MEASURED_MS = 15 * MINUTE_MS;

export interface PoolReading {
  atMs: number;
  /** Percent used, 0..100. */
  used: number;
  resetAtMs: number;
}

export interface PoolAccount {
  key: string;
  periodMs: number;
  /** Oldest first, never empty; the last one is the current state. */
  readings: PoolReading[];
}

export interface PoolPoint {
  atMs: number;
  value: number;
}

export interface PoolForecast {
  capacity: number;
  remaining: number;
  burnPerHour: number;
  past: PoolPoint[];
  future: PoolPoint[];
  /** First instant the projection reaches zero inside the visible span. */
  emptyAtMs: number | null;
}

const clamp = (value: number) => Math.min(100, Math.max(0, value));

const sameWindow = (a: PoolReading, b: PoolReading) =>
  Math.abs(a.resetAtMs - b.resetAtMs) < RESET_JITTER_MS;

/** Merge readings, dropping out-of-order duplicates; null when there are none. */
export function buildPoolAccount(
  key: string,
  periodHours: number,
  readings: PoolReading[]
): PoolAccount | null {
  if (readings.length === 0 || !(periodHours > 0)) return null;
  const sorted = [...readings]
    .sort((a, b) => a.atMs - b.atMs)
    .map((reading) => ({ ...reading, used: clamp(reading.used) }));
  return { key, periodMs: periodHours * HOUR_MS, readings: sorted };
}

/** Percent used at a past instant; before the first reading, the first known value. */
export function usedAt(account: PoolAccount, atMs: number): number {
  const { readings } = account;
  let low = 0;
  let high = readings.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (readings[middle].atMs <= atMs) low = middle + 1;
    else high = middle;
  }
  const index = low - 1;
  if (index < 0) return readings[0].used;
  const current = readings[index];
  if (atMs >= current.resetAtMs) return 0;
  const next = readings[index + 1];
  if (!next || !sameWindow(current, next)) return current.used;
  const progress = (atMs - current.atMs) / (next.atMs - current.atMs);
  return current.used + (next.used - current.used) * progress;
}

/** Percent consumed between two past instants, spreading each increase over its interval. */
export function consumedBetween(account: PoolAccount, fromMs: number, toMs: number): number {
  let total = 0;
  for (let index = 1; index < account.readings.length; index += 1) {
    const previous = account.readings[index - 1];
    const next = account.readings[index];
    const continuing = sameWindow(previous, next);
    const delta = continuing ? next.used - previous.used : next.used;
    const startMs = continuing
      ? previous.atMs
      : Math.min(next.atMs, Math.max(previous.atMs, previous.resetAtMs));
    if (delta <= 0) continue;
    if (next.atMs <= startMs) {
      if (next.atMs > fromMs && next.atMs <= toMs) total += delta;
      continue;
    }
    const overlap = Math.min(toMs, next.atMs) - Math.max(fromMs, startMs);
    if (overlap > 0) total += (delta * overlap) / (next.atMs - startMs);
  }
  return total;
}

/** Measured over the lookback, or the current window's average without enough history. */
export function burnPerHour(account: PoolAccount, lookbackHours: number, now: number): number {
  const fromMs = Math.max(now - lookbackHours * HOUR_MS, account.readings[0].atMs);
  if (now - fromMs >= MIN_MEASURED_MS) {
    return (consumedBetween(account, fromMs, now) * HOUR_MS) / (now - fromMs);
  }
  const { resetAtMs } = account.readings[account.readings.length - 1];
  const openedMs = resetAtMs - account.periodMs;
  return (usedAt(account, now) * HOUR_MS) / Math.max(HOUR_MS, now - openedMs);
}

function nextReset(account: PoolAccount, now: number): number {
  const { resetAtMs } = account.readings[account.readings.length - 1];
  if (resetAtMs > now) return resetAtMs;
  return resetAtMs + (Math.floor((now - resetAtMs) / account.periodMs) + 1) * account.periodMs;
}

function projectedRemaining(account: PoolAccount, rate: number, now: number, atMs: number): number {
  const resetMs = nextReset(account, now);
  if (atMs < resetMs) {
    return clamp(100 - usedAt(account, now) - (rate * (atMs - now)) / HOUR_MS);
  }
  const intoWindow = (atMs - resetMs) % account.periodMs;
  return clamp(100 - (rate * intoWindow) / HOUR_MS);
}

function gridTimes(fromMs: number, toMs: number, stepMs: number, jumps: number[]): number[] {
  if (toMs < fromMs) return [];
  const times = new Set([fromMs, toMs]);
  for (let at = fromMs + stepMs; at < toMs; at += stepMs) times.add(at);
  for (const jump of jumps) {
    // Two points per reset draw a vertical step instead of a slope.
    for (const at of [jump - 1, jump]) if (at > fromMs && at < toMs) times.add(at);
  }
  return [...times].sort((a, b) => a - b);
}

/** Two weeks from three days ago, so recent usage stays visible beside the forecast. */
export function poolSpan(
  offsetWeeks: number,
  now: number
): { startMs: number; endMs: number; days: number } {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - PAST_DAYS + offsetWeeks * 7);
  const startMs = date.getTime();
  date.setDate(date.getDate() + SPAN_DAYS);
  return { startMs, endMs: date.getTime(), days: SPAN_DAYS };
}

export function poolRemaining(accounts: PoolAccount[], now: number): number {
  return accounts.reduce((total, account) => total + 100 - usedAt(account, now), 0);
}

export function forecastPool(
  accounts: PoolAccount[],
  span: { startMs: number; endMs: number },
  now: number,
  lookbackHours: number,
  futureUsage: number
): PoolForecast {
  const rates = accounts.map((account) => burnPerHour(account, lookbackHours, now));
  const sum = (valueOf: (account: PoolAccount, index: number) => number) =>
    accounts.reduce((total, account, index) => total + valueOf(account, index), 0);

  // Start where every account with history has been observed; earlier totals would be guesses.
  const starts = accounts
    .filter((account) => account.readings.length > 1)
    .map((account) => account.readings[0].atMs);
  const pastStart = starts.length > 0 ? Math.max(span.startMs, ...starts) : Infinity;
  const pastJumps = accounts.flatMap((account) =>
    account.readings.flatMap((reading, index) => {
      const next = account.readings[index + 1];
      if (next && sameWindow(reading, next)) return [];
      return next ? [reading.resetAtMs, next.atMs] : [reading.resetAtMs];
    })
  );
  const pastEnd = Math.min(now, span.endMs);
  const past = gridTimes(pastStart, pastEnd, PAST_GRID_MS, pastJumps).map((atMs) => ({
    atMs,
    value: sum((account) => 100 - usedAt(account, atMs)),
  }));

  const futureStart = Math.max(now, span.startMs);
  const futureJumps = accounts.flatMap((account, index) => {
    const rate = rates[index] * futureUsage;
    const runsOutAt = (fromMs: number, left: number) => fromMs + (left / rate) * HOUR_MS;
    // Including when each account runs out keeps the empty time exact, not rounded to the grid.
    const jumps = [runsOutAt(now, 100 - usedAt(account, now))];
    for (let at = nextReset(account, now); at < span.endMs; at += account.periodMs) {
      jumps.push(at, runsOutAt(at, 100));
    }
    return jumps;
  });
  const future = gridTimes(futureStart, span.endMs, FUTURE_GRID_MS, futureJumps).map((atMs) => ({
    atMs,
    value: sum((account, index) =>
      projectedRemaining(account, rates[index] * futureUsage, now, atMs)
    ),
  }));

  return {
    capacity: accounts.length * 100,
    remaining: poolRemaining(accounts, now),
    burnPerHour: rates.reduce((total, rate) => total + rate, 0),
    past,
    future,
    emptyAtMs: future.find((point) => point.value < 0.5)?.atMs ?? null,
  };
}

/** Each rise of a curve: quota a reset or an adjustment gave back. */
export function poolRefills(points: PoolPoint[]): { atMs: number; from: number; to: number }[] {
  const refills: { atMs: number; from: number; to: number }[] = [];
  let from: number | null = null;
  points.forEach((point, index) => {
    const next = points[index + 1];
    if (next && next.value > point.value) {
      from ??= point.value;
    } else if (from !== null) {
      if (point.value - from >= 1) refills.push({ atMs: point.atMs, from, to: point.value });
      from = null;
    }
  });
  return refills;
}

/** Measured pool drain per bucket, as percent per hour. */
export function drainBuckets(
  accounts: PoolAccount[],
  span: { startMs: number; endMs: number },
  now: number,
  bucketMs: number
): PoolPoint[] {
  const buckets: PoolPoint[] = [];
  for (let at = span.startMs; at < Math.min(now, span.endMs); at += bucketMs) {
    const end = Math.min(at + bucketMs, now);
    const consumed = accounts.reduce(
      (total, account) => total + consumedBetween(account, at, end),
      0
    );
    buckets.push({ atMs: at, value: (consumed * HOUR_MS) / (end - at) });
  }
  return buckets;
}
