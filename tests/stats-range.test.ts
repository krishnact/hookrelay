import { describe, expect, it } from 'vitest';
import { buildEmptyBuckets, parseStatsRange } from '../src/api/stats-range.js';

describe('stats time range parsing', () => {
  it('defaults to an unbounded last-24h chart window', () => {
    const range = parseStatsRange({});
    expect('error' in range).toBe(false);
    if ('error' in range) return;
    expect(range.bounded).toBe(false);
    expect(range.grain).toBe('hour');
    expect(buildEmptyBuckets(range)).toHaveLength(24);
  });

  it('uses minute buckets for short windows up to 2 hours', () => {
    const range = parseStatsRange({
      from: '2026-12-27T10:55:00.000Z',
      to: '2026-12-27T11:10:00.000Z',
    });
    expect('error' in range).toBe(false);
    if ('error' in range) return;
    expect(range.grain).toBe('minute');
    const buckets = buildEmptyBuckets(range);
    expect(buckets).toHaveLength(16);
    expect(buckets[0].hour).toBe('2026-12-27 10:55');
    expect(buckets[15].hour).toBe('2026-12-27 11:10');
  });

  it('uses 5-minute buckets for windows between 2 and 12 hours', () => {
    const range = parseStatsRange({
      from: '2026-12-27T05:00:00.000Z',
      to: '2026-12-27T11:00:00.000Z',
    });
    expect('error' in range).toBe(false);
    if ('error' in range) return;
    expect(range.grain).toBe('5m');
    const buckets = buildEmptyBuckets(range);
    expect(buckets).toHaveLength(73);
    expect(buckets[0].hour).toBe('2026-12-27 05:00');
    expect(buckets[1].hour).toBe('2026-12-27 05:05');
    expect(buckets[72].hour).toBe('2026-12-27 11:00');
  });

  it('uses hourly buckets for windows up to 48 hours', () => {
    const range = parseStatsRange({
      from: '2026-12-22T00:00:00.000Z',
      to: '2026-12-23T00:00:00.000Z',
    });
    expect('error' in range).toBe(false);
    if ('error' in range) return;
    expect(range.bounded).toBe(true);
    expect(range.grain).toBe('hour');
    expect(buildEmptyBuckets(range).length).toBeGreaterThanOrEqual(24);
  });

  it('uses daily buckets for windows longer than 48 hours', () => {
    const range = parseStatsRange({
      from: '2026-12-16T00:00:00.000Z',
      to: '2026-12-23T00:00:00.000Z',
    });
    expect('error' in range).toBe(false);
    if ('error' in range) return;
    expect(range.grain).toBe('day');
    expect(buildEmptyBuckets(range).every((bucket) => bucket.hour.length === 10)).toBe(true);
  });

  it('rejects inverted or invalid ranges', () => {
    expect(parseStatsRange({ from: 'nope' })).toEqual({ error: 'from and to must be valid ISO timestamps' });
    expect(parseStatsRange({
      from: '2026-12-23T00:00:00.000Z',
      to: '2026-12-22T00:00:00.000Z',
    })).toEqual({ error: 'from must be earlier than to' });
  });
});
