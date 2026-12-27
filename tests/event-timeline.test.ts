import { describe, it, expect } from 'vitest';
import {
  buildEventTimelineItems,
  formatStepDuration,
} from '../dashboard/src/components/EventTimeline.tsx';

describe('EventTimeline', () => {
  it('omits Transformation step when no transform is configured or ran and includes route label on attempts', () => {
    const items = buildEventTimelineItems('2026-12-27T00:00:00.000Z', 'ldapipush', [
      {
        id: 'del_plain',
        status: 'failed',
        created_at: '2026-12-27T00:00:00.045Z',
        router_name: 'default',
        endpoint_name: 'SBE',
        has_router_transform: false,
        has_endpoint_transform: false,
        attempt_history: [
          {
            id: 'att_1',
            attempt: 1,
            status: 'failed',
            request_method: 'POST',
            request_url: 'https://example.test',
            request_headers: {},
            request_body: '{}',
            response_status: 400,
            response_headers: {},
            response_body: 'bad',
            error: null,
            duration_ms: 128,
            attempted_at: '2026-12-27T00:00:00.200Z',
          },
        ],
      },
    ]);

    expect(items.map((i) => i.kind)).toEqual(['reception', 'attempt']);
    expect(items[1].subtitle).toBe('default → SBE · 400');
    expect(items[1].durationMs).toBe(128);
  });

  it('shows Transformation step with stage label and elapsed time when transform exists or failed', () => {
    const items = buildEventTimelineItems('2026-12-27T00:00:00.000Z', 'ldapipush', [
      {
        id: 'del_tx',
        status: 'success',
        created_at: '2026-12-27T00:00:00.032Z',
        router_name: 'ld-api-router',
        endpoint_name: 'SBE',
        has_router_transform: true,
        has_endpoint_transform: true,
        attempt_history: [
          {
            id: 'att_2',
            attempt: 1,
            status: 'success',
            request_method: 'POST',
            request_url: 'https://example.test',
            request_headers: {},
            request_body: '{}',
            response_status: 200,
            response_headers: {},
            response_body: 'ok',
            error: null,
            duration_ms: 75,
            attempted_at: '2026-12-27T00:00:00.120Z',
          },
        ],
      },
      {
        id: 'del_fail',
        status: 'transform_failed',
        created_at: '2026-12-27T00:00:00.015Z',
        router_name: 'default',
        endpoint_name: 'Orders',
        transform_failed_stage: 'router',
        attempt_history: [],
      },
    ]);

    expect(items.map((i) => i.kind)).toEqual(['reception', 'transform', 'attempt', 'transform']);
    expect(items[1].title).toBe('Transformation (router + endpoint)');
    expect(items[1].durationMs).toBe(32);
    expect(items[2].durationMs).toBe(75);
    expect(items[3].tone).toBe('error');
    expect(items[3].durationMs).toBe(15);
  });

  it('formats durations cleanly across ms, seconds, and minutes', () => {
    expect(formatStepDuration(null)).toBeNull();
    expect(formatStepDuration(-1)).toBeNull();
    expect(formatStepDuration(42.4)).toBe('42 ms');
    expect(formatStepDuration(1250)).toBe('1.25 s');
    expect(formatStepDuration(14500)).toBe('14.5 s');
    expect(formatStepDuration(125000)).toBe('2m 5s');
  });
});
