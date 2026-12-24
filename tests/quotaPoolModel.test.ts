import { describe, expect, test } from 'bun:test';
import {
  buildPoolAccount,
  burnPerHour,
  consumedBetween,
  forecastPool,
  usedAt,
  type PoolReading,
} from '@/features/quota/pool/poolModel';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;
const account = (key: string, readings: PoolReading[]) => buildPoolAccount(key, 168, readings)!;

describe('quota pool model', () => {
  const steady = account('a', [
    { atMs: NOW - 4 * HOUR, used: 20, resetAtMs: NOW + DAY },
    { atMs: NOW, used: 28, resetAtMs: NOW + DAY },
  ]);

  test('interpolates usage inside one window and measures its burn', () => {
    expect(usedAt(steady, NOW - 2 * HOUR)).toBe(24);
    expect(consumedBetween(steady, NOW - HOUR, NOW)).toBeCloseTo(2);
    expect(burnPerHour(steady, 3, NOW)).toBeCloseTo(2);
  });

  test('a reset refills the account without counting as negative burn', () => {
    const reset = account('r', [
      { atMs: NOW - 4 * HOUR, used: 90, resetAtMs: NOW - 2 * HOUR },
      { atMs: NOW, used: 4, resetAtMs: NOW + 7 * DAY },
    ]);
    expect(usedAt(reset, NOW - HOUR)).toBe(0);
    expect(consumedBetween(reset, NOW - 4 * HOUR, NOW)).toBeCloseTo(4);
  });

  test('uses the window average when there is a single fresh reading', () => {
    const fresh = account('f', [{ atMs: NOW, used: 48, resetAtMs: NOW + 5 * DAY }]);
    expect(burnPerHour(fresh, 3, NOW)).toBeCloseTo(1);
  });

  test('a long history draws a bounded number of points', () => {
    const readings = Array.from({ length: 14 * 24 * 60 }, (_, minute) => ({
      atMs: NOW - 14 * DAY + minute * 60_000,
      used: (minute / (14 * 24 * 60)) * 100,
      resetAtMs: NOW + DAY,
    }));
    const span = { startMs: NOW - 14 * DAY, endMs: NOW };
    const { past } = forecastPool([account('long', readings)], span, NOW, 3, 1);
    expect(past.length).toBeLessThan(1000);
    expect(past.find((point) => point.atMs === NOW - 7 * DAY)!.value).toBeCloseTo(50);
  });

  test('pools accounts, refills each at its own reset and reports when it empties', () => {
    const other = account('b', [
      { atMs: NOW - 4 * HOUR, used: 50, resetAtMs: NOW + 3 * DAY },
      { atMs: NOW, used: 50, resetAtMs: NOW + 3 * DAY },
    ]);
    const span = { startMs: NOW - DAY, endMs: NOW + 13 * DAY };
    const pool = forecastPool([steady, other], span, NOW, 3, 1);
    expect(pool.capacity).toBe(200);
    expect(pool.remaining).toBe(122);
    expect(pool.nextResetMs).toBe(NOW + DAY);
    expect(pool.past[0].atMs).toBe(NOW - 4 * HOUR);
    const at = (ms: number) => pool.future.find((point) => point.atMs === ms)!.value;
    expect(at(NOW + DAY - 1)).toBeCloseTo(100 - 28 - 48 + 50, 2);
    expect(at(NOW + DAY)).toBe(150);
    expect(pool.emptyAtMs).toBeNull();

    const alone = forecastPool([steady], span, NOW, 3, 2);
    expect(alone.emptyAtMs).toBeGreaterThan(NOW + 17 * HOUR);
    expect(alone.emptyAtMs).toBeLessThan(NOW + 21 * HOUR);
    expect(forecastPool([steady], span, NOW, 3, 0).emptyAtMs).toBeNull();
  });
});
