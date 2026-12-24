/**
 * Pooled quota per provider: remaining capacity over time, burn rate and forecast.
 *
 * Past usage comes from the backend's passive history (Claude and Codex); other
 * providers start from the quota loaded on this page and are only projected.
 */

import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ProviderArtwork } from '@/components/common/ProviderArtwork';
import { IconChevronLeft } from '@/components/ui/icons';
import { Select } from '@/components/ui/Select';
import { getAuthFileIcon, getTypeLabel } from '@/features/authFiles/constants';
import { useNow } from '@/hooks/useNow';
import { quotaHistoryApi, type QuotaHistorySample } from '@/services/api/quotaHistory';
import type { ResolvedTheme } from '@/types';
import { getQuotaCacheKey } from '@/utils/quota/identity';
import { normalizeRecentRequestAuthIndex } from '@/utils/recentRequests';
import { DAY_MS, HOUR_MS } from '@/utils/time/durations';
import { QUOTA_TAB_ORDER } from '../constants';
import type { QuotaFileEntry } from '../logic';
import type { QuotaCardState } from '../providers';
import type { QuotaProviderType } from '../providers/types';
import { buildTimelineLane, timelineCells, timelineSpan } from '../quotaTimelineModel';
import {
  buildPoolAccount,
  drainBuckets,
  forecastPool,
  type PoolAccount,
  type PoolPoint,
  type PoolReading,
} from './poolModel';
import styles from './QuotaPools.module.scss';

const HISTORY_MS = 30 * DAY_MS;
/** The backend stores a sample up to a sampling interval after it was observed. */
const HISTORY_OVERLAP_MS = 10 * 60_000;
const DRAIN_BUCKET_MS = 4 * HOUR_MS;
const MAX_PERIOD_HOURS = 14 * 24;
const LOOKBACK_HOURS = [1, 3, 6] as const;
const FUTURE_USAGE = [
  ['same', 1],
  ['half', 0.5],
  ['more', 1.5],
  ['double', 2],
  ['none', 0],
] as const;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

/** Independent pools (Antigravity) and plugin quotas have no single account percentage. */
const UNPOOLED: ReadonlySet<QuotaProviderType> = new Set(['antigravity', 'google-ultra', 'plugin']);

/** Each keeps at least 3:1 against its theme's card surface. */
const PROVIDER_COLORS: Record<'light' | 'dark', Partial<Record<QuotaProviderType, string>>> = {
  dark: { claude: '#e58e6f', codex: '#7c86ff', meta: '#3b8cff', kimi: '#4fb6e8' },
  light: { claude: '#c0603c', codex: '#5560e6', meta: '#1f6fe0', kimi: '#1c7fb0' },
};

/** Quota states carry no load time, so remember when each one first appeared. */
const loadedAt = new WeakMap<object, number>();

type View = 'remaining' | 'drain';

export interface QuotaPoolsProps {
  entries: QuotaFileEntry[];
  quotaFor: (entry: QuotaFileEntry) => QuotaCardState | undefined;
  resolvedTheme: ResolvedTheme;
  connected: boolean;
}

function useQuotaHistory(connected: boolean, now: number) {
  const [samples, setSamples] = useState<QuotaHistorySample[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const received = useRef<QuotaHistorySample[]>([]);
  useEffect(() => {
    if (!connected) return;
    let current = true;
    const oldestMs = now - HISTORY_MS;
    const known = received.current;
    // Only the first load downloads everything; later ones replace the recent tail.
    const sinceMs =
      known.length > 0
        ? Math.max(oldestMs, known[known.length - 1].atMs - HISTORY_OVERLAP_MS)
        : oldestMs;
    quotaHistoryApi
      .list(sinceMs)
      .then((recent) => {
        if (!current) return;
        received.current = [
          ...known.filter((sample) => sample.atMs >= oldestMs && sample.atMs < sinceMs),
          ...recent,
        ];
        setSamples(received.current);
        setUnavailable(false);
      })
      .catch(() => {
        if (current) setUnavailable(true);
      });
    return () => {
      current = false;
    };
  }, [connected, now]);
  return { samples, unavailable };
}

function accountFor(
  entry: QuotaFileEntry,
  quota: QuotaCardState | undefined,
  samples: QuotaHistorySample[],
  now: number
): PoolAccount | null {
  let periodHours = 0;
  const readings: PoolReading[] = [];
  for (const sample of samples) {
    const window = sample.windows[sample.windows.length - 1];
    if (!window) continue;
    periodHours = window.periodHours;
    readings.push({ atMs: sample.atMs, used: window.usedPercent, resetAtMs: window.resetAtMs });
  }
  const lane = buildTimelineLane({
    name: entry.file.name,
    displayName: entry.file.name,
    provider: entry.type,
    quota,
    maxPeriodHours: MAX_PERIOD_HOURS,
  });
  if (quota && lane.anchorMs !== null && lane.periodHours && lane.remaining !== null) {
    if (!loadedAt.has(quota)) loadedAt.set(quota, Math.min(now, Date.now()));
    periodHours = lane.periodHours;
    readings.push({
      atMs: loadedAt.get(quota)!,
      used: 100 - lane.remaining,
      resetAtMs: lane.anchorMs,
    });
  }
  return buildPoolAccount(getQuotaCacheKey(entry.file), periodHours, readings);
}

const lastAtOrBefore = (points: PoolPoint[], atMs: number) =>
  points.filter((point) => point.atMs <= atMs).pop();

const percent = (value: number) => `${Math.round(value)}%`;
const rate = (value: number) => `${value.toFixed(1)}%/h`;

function Segmented<T extends string | number>(props: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className={styles.segmented} role="group" aria-label={props.label}>
      {props.options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === props.value}
          onClick={() => props.onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

interface PoolCardProps {
  provider: QuotaProviderType;
  accounts: PoolAccount[];
  total: number;
  span: { startMs: number; endMs: number; days: number };
  now: number;
  view: View;
  lookback: number;
  futureUsage: number;
  resolvedTheme: ResolvedTheme;
}

function PoolCard(props: PoolCardProps) {
  const { provider, accounts, total, span, now, view, lookback, futureUsage, resolvedTheme } =
    props;
  const { t, i18n } = useTranslation();
  const [hoverMs, setHoverMs] = useState<number | null>(null);

  const pool = useMemo(
    () => forecastPool(accounts, span, now, lookback, futureUsage),
    [accounts, span, now, lookback, futureUsage]
  );
  const buckets = useMemo(
    () => (view === 'drain' ? drainBuckets(accounts, span, now, DRAIN_BUCKET_MS) : []),
    [accounts, span, now, view]
  );

  const projectedRate = pool.burnPerHour * futureUsage;
  const max =
    view === 'remaining'
      ? pool.capacity
      : Math.max(1, projectedRate, ...buckets.map((bucket) => bucket.value)) * 1.1;
  const x = (atMs: number) => ((atMs - span.startMs) / (span.endMs - span.startMs)) * 100;
  const y = (value: number) => 100 - (value / max) * 100;
  const line = (points: PoolPoint[]) =>
    points.map((point, i) => `${i ? 'L' : 'M'}${x(point.atMs)},${y(point.value)}`).join('');
  const area = (points: PoolPoint[]) =>
    points.length > 1
      ? `${line(points)}L${x(points[points.length - 1].atMs)},100L${x(points[0].atMs)},100Z`
      : '';

  const formatInstant = (atMs: number) =>
    new Date(atMs).toLocaleString(i18n.language, {
      weekday: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  const handlePointer = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const fraction = (event.clientX - box.left) / box.width;
    setHoverMs(span.startMs + fraction * (span.endMs - span.startMs));
  };
  const hoverValue = (() => {
    if (hoverMs === null) return null;
    if (view === 'drain') {
      if (hoverMs > now) return rate(projectedRate);
      const bucket = lastAtOrBefore(buckets, hoverMs);
      return bucket ? rate(bucket.value) : null;
    }
    const points = hoverMs <= now ? pool.past : pool.future;
    const point = lastAtOrBefore(points, hoverMs);
    return point ? percent(point.value) : null;
  })();

  const label = getTypeLabel(t, provider);
  const nowVisible = now >= span.startMs && now <= span.endMs;
  const gradientId = `pool-${provider}`;

  return (
    <section
      className={styles.card}
      style={
        {
          '--pool-color':
            PROVIDER_COLORS[resolvedTheme === 'dark' ? 'dark' : 'light'][provider] ??
            'var(--text-primary)',
        } as CSSProperties
      }
      aria-label={label}
    >
      <header className={styles.cardHead}>
        <span className={styles.provider}>
          <ProviderArtwork
            provider={provider}
            src={getAuthFileIcon(provider, resolvedTheme)}
            className={styles.icon}
          >
            <span>{label.slice(0, 1)}</span>
          </ProviderArtwork>
          <strong>{label}</strong>
          <span className={styles.muted}>
            {accounts.length === total
              ? t('quota_pool.accounts', { count: total })
              : t('quota_pool.accounts_partial', { loaded: accounts.length, count: total })}
          </span>
        </span>
      </header>
      <div className={styles.summary}>
        <p className={styles.headline}>
          <strong>{percent(pool.remaining)}</strong>{' '}
          <span className={styles.muted}>
            {t('quota_pool.of_capacity', { value: percent(pool.capacity) })}
          </span>
        </p>
        <dl className={styles.stats}>
          <div>
            <dt>{t('quota_pool.next_reset')}</dt>
            <dd>{pool.nextResetMs === null ? '--' : formatInstant(pool.nextResetMs)}</dd>
          </div>
          <div>
            <dt>{t('quota_pool.empties')}</dt>
            <dd>
              {pool.emptyAtMs === null ? t('quota_pool.lasts') : formatInstant(pool.emptyAtMs)}
            </dd>
          </div>
          <div>
            <dt>{t('quota_pool.burn_last', { hours: lookback })}</dt>
            <dd>{rate(pool.burnPerHour)}</dd>
          </div>
        </dl>
      </div>

      <div className={styles.chart}>
        <div className={styles.axisY} aria-hidden="true">
          {[1, 0.5, 0].map((part) => (
            <span key={part}>
              {view === 'remaining' ? percent(max * part) : (max * part).toFixed(1)}
            </span>
          ))}
        </div>
        <div
          className={styles.plot}
          onPointerMove={handlePointer}
          onPointerLeave={() => setHoverMs(null)}
        >
          <svg
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            role="img"
            aria-label={`${label}: ${percent(pool.remaining)} ${t('quota_pool.of_capacity', {
              value: percent(pool.capacity),
            })}`}
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopColor="var(--pool-color)" stopOpacity="0.28" />
                <stop offset="0.8" stopColor="var(--pool-color)" stopOpacity="0" />
              </linearGradient>
            </defs>
            {timelineCells('weekly', span).map((cell) => (
              <path key={cell.at} className={styles.grid} d={`M${x(cell.at)},0V100`} />
            ))}
            <path className={styles.grid} d="M0,0H100M0,50H100M0,100H100" />
            {view === 'remaining' ? (
              <>
                <path d={area(pool.past)} fill={`url(#${gradientId})`} />
                <path d={area(pool.future)} fill={`url(#${gradientId})`} opacity="0.45" />
                <path className={styles.past} d={line(pool.past)} />
                <path className={styles.future} d={line(pool.future)} />
              </>
            ) : (
              <>
                {buckets.map((bucket) => (
                  <rect
                    key={bucket.atMs}
                    x={x(bucket.atMs) + 0.1}
                    width={Math.max(
                      0,
                      x(Math.min(bucket.atMs + DRAIN_BUCKET_MS, now)) - x(bucket.atMs) - 0.2
                    )}
                    y={y(bucket.value)}
                    height={100 - y(bucket.value)}
                    fill="var(--pool-color)"
                  />
                ))}
                {now < span.endMs && (
                  <path
                    className={styles.future}
                    d={`M${Math.max(0, x(now))},${y(projectedRate)}H100`}
                  />
                )}
              </>
            )}
          </svg>
          {nowVisible && (
            <span className={styles.now} style={{ left: `${x(now)}%` }}>
              <span>{t('quota_pool.now')}</span>
              {view === 'remaining' && <i style={{ top: `${y(pool.remaining)}%` }} />}
            </span>
          )}
          {hoverMs !== null && hoverValue !== null && (
            <span
              className={styles.tooltip}
              data-flip={x(hoverMs) > 75 ? '' : undefined}
              style={{ left: `${x(hoverMs)}%` }}
            >
              <strong>{hoverValue}</strong> {formatInstant(hoverMs)}
            </span>
          )}
        </div>
        <div className={styles.axisX} aria-hidden="true">
          {timelineCells('weekly', span).map((cell) => {
            const date = new Date(cell.at);
            return (
              <span key={cell.at} style={{ flexGrow: cell.durationMs }}>
                <b>{t(`quota_management.weekday_${WEEKDAYS[date.getDay()]}`)}</b> {date.getDate()}
              </span>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export function QuotaPools({ entries, quotaFor, resolvedTheme, connected }: QuotaPoolsProps) {
  const { t, i18n } = useTranslation();
  const now = useNow();
  const { samples, unavailable } = useQuotaHistory(connected, now);
  const [view, setView] = useState<View>('remaining');
  const [lookback, setLookback] = useState<number>(3);
  const [future, setFuture] = useState<string>('same');
  const [offset, setOffset] = useState(0);
  const span = useMemo(() => timelineSpan('weekly', offset, now), [offset, now]);

  const pools = useMemo(() => {
    const byAuth = new Map<string, QuotaHistorySample[]>();
    for (const sample of samples) {
      const account = byAuth.get(sample.authIndex);
      if (account) account.push(sample);
      else byAuth.set(sample.authIndex, [sample]);
    }
    return QUOTA_TAB_ORDER.filter((type) => !UNPOOLED.has(type)).flatMap((type) => {
      const members = entries.filter((entry) => entry.type === type && !entry.file.disabled);
      const accounts = members.flatMap((entry) => {
        const authIndex = normalizeRecentRequestAuthIndex(entry.file.authIndex) ?? '';
        return accountFor(entry, quotaFor(entry), byAuth.get(authIndex) ?? [], now) ?? [];
      });
      return accounts.length > 0 ? [{ type, accounts, total: members.length }] : [];
    });
  }, [entries, quotaFor, samples, now]);

  if (pools.length === 0) return null;

  const futureUsage = FUTURE_USAGE.find(([key]) => key === future)?.[1] ?? 1;
  const day = (atMs: number) =>
    new Date(atMs).toLocaleDateString(i18n.language, { month: 'short', day: 'numeric' });

  return (
    <div className={styles.pools}>
      <div className={styles.toolbar}>
        <Segmented<View>
          label={t('quota_pool.view')}
          value={view}
          options={[
            { value: 'remaining', label: t('quota_pool.remaining') },
            { value: 'drain', label: t('quota_pool.drain') },
          ]}
          onChange={setView}
        />
        <span className={styles.muted}>{t('quota_pool.burn_rate')}</span>
        <Segmented<number>
          label={t('quota_pool.burn_rate')}
          value={lookback}
          options={LOOKBACK_HOURS.map((hours) => ({ value: hours, label: `${hours}h` }))}
          onChange={setLookback}
        />
        <span className={styles.muted}>{t('quota_pool.future')}</span>
        <div className={styles.select}>
          <Select
            value={future}
            options={FUTURE_USAGE.map(([key]) => ({
              value: key,
              label: t(`quota_pool.future_${key}`),
            }))}
            onChange={setFuture}
            ariaLabel={t('quota_pool.future')}
            size="sm"
          />
        </div>
        <span className={styles.range}>
          <button
            type="button"
            onClick={() => setOffset(offset - 1)}
            aria-label={t('quota_management.windows_prev')}
          >
            <IconChevronLeft size={14} />
          </button>
          <span className={styles.muted}>
            {day(span.startMs)} – {day(span.endMs - 1)}
          </span>
          <button
            type="button"
            className={styles.nextRange}
            onClick={() => setOffset(offset + 1)}
            aria-label={t('quota_management.windows_next')}
          >
            <IconChevronLeft size={14} />
          </button>
        </span>
      </div>
      {unavailable && <p className={styles.muted}>{t('quota_pool.history_unavailable')}</p>}
      {pools.map((pool) => (
        <PoolCard
          key={pool.type}
          provider={pool.type}
          accounts={pool.accounts}
          total={pool.total}
          span={span}
          now={now}
          view={view}
          lookback={lookback}
          futureUsage={futureUsage}
          resolvedTheme={resolvedTheme}
        />
      ))}
    </div>
  );
}
