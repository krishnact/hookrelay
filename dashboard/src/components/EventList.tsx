import { useState, useEffect, useRef, useCallback, type PointerEvent as ReactPointerEvent } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { StatusBadge } from './StatusBadge.tsx';
import { MultiSelectDropdown } from './MultiSelectDropdown.tsx';
import { SavedFiltersMenu, type SavedEventFilter } from './SavedFiltersMenu.tsx';
import { EventColumnsPopover, type CustomEventColumn } from './EventColumnsPopover.tsx';
import { HelpTooltip } from './HelpTooltip.tsx';
import {
  CheckIcon,
  ClockIcon,
  CopyIcon,
  PauseIcon,
  RefreshIcon,
  ReprocessIcon,
  SearchIcon,
  SlidersIcon,
  TrashIcon,
  XIcon,
} from './Icons.tsx';
import {
  computeDatePreset,
  resolveTimeRange,
  type DatePresetId,
  type TimeRangeState,
} from '../utils/timeRange.ts';
import { formatTimestampTime } from '../utils/jsonHighlight.ts';

export type { DatePresetId };

type PayloadOp = 'eq' | 'neq' | 'contains' | 'exists' | 'not_exists' | 'gt' | 'gte' | 'lt' | 'lte';

interface PayloadRule {
  path: string;
  op: PayloadOp;
  value?: string;
}

const EVENT_TABLE_WIDTHS_STORAGE_KEY = 'hookrelay.eventTable.columnWidths.v1';
const EVENT_TABLE_HIDDEN_COLS_KEY = 'hookrelay.eventTable.hiddenColumns.v1';

type EventColumnKey = 'route' | 'eventType' | 'sig' | 'delivery' | 'attempt' | 'duration' | 'received';

const EVENT_COLUMN_META: Record<EventColumnKey, { label: string; defaultWidth: number | null; minWidth: number }> = {
  route: { label: 'Source → Endpoint', defaultWidth: null, minWidth: 140 },
  eventType: { label: 'Event Type', defaultWidth: 100, minWidth: 72 },
  sig: { label: 'Signature', defaultWidth: 36, minWidth: 36 },
  delivery: { label: 'Delivery', defaultWidth: 120, minWidth: 72 },
  attempt: { label: 'Attempt', defaultWidth: 120, minWidth: 72 },
  duration: { label: 'Duration', defaultWidth: 80, minWidth: 64 },
  received: { label: 'Received', defaultWidth: 158, minWidth: 96 },
};

const MAX_COLUMN_WIDTH = 1200;
const CUSTOM_COLUMN_MIN_WIDTH = 64;
const CUSTOM_COLUMN_DEFAULT_WIDTH = 140;

function columnMinWidth(key: string): number {
  if (key in EVENT_COLUMN_META) return EVENT_COLUMN_META[key as EventColumnKey].minWidth;
  return CUSTOM_COLUMN_MIN_WIDTH;
}

function clampColumnWidth(key: string, value: number): number {
  const min = columnMinWidth(key);
  return Math.max(min, Math.min(MAX_COLUMN_WIDTH, Math.round(value)));
}

function loadSavedColumnWidths(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(EVENT_TABLE_WIDTHS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if ((key in EVENT_COLUMN_META || key.startsWith('custom:')) && typeof value === 'number' && Number.isFinite(value) && value > 0) {
        out[key] = clampColumnWidth(key, value);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function saveColumnWidths(widths: Record<string, number>): void {
  try {
    if (Object.keys(widths).length === 0) {
      window.localStorage.removeItem(EVENT_TABLE_WIDTHS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(EVENT_TABLE_WIDTHS_STORAGE_KEY, JSON.stringify(widths));
    }
  } catch {
    // Ignore storage quota or privacy errors
  }
}

function loadHiddenLocalColumnIds(): Set<string> {
  try {
    const raw = window.localStorage.getItem(EVENT_TABLE_HIDDEN_COLS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function saveHiddenLocalColumnIds(ids: Set<string>): void {
  try {
    if (ids.size === 0) window.localStorage.removeItem(EVENT_TABLE_HIDDEN_COLS_KEY);
    else window.localStorage.setItem(EVENT_TABLE_HIDDEN_COLS_KEY, JSON.stringify([...ids]));
  } catch {
    // Ignore storage errors
  }
}

function customColSpecificity(col: CustomEventColumn): number {
  let score = 0;
  if (col.organization_id) score += 4;
  if (col.source_name) score += 2;
  if (col.event_type) score += 1;
  return score;
}

const PAYLOAD_OPS: { id: PayloadOp; label: string }[] = [
  { id: 'eq', label: '=' },
  { id: 'neq', label: '≠' },
  { id: 'contains', label: 'contains' },
  { id: 'exists', label: 'exists' },
  { id: 'not_exists', label: 'not exists' },
  { id: 'gt', label: '>' },
  { id: 'gte', label: '≥' },
  { id: 'lt', label: '<' },
  { id: 'lte', label: '≤' },
];

function formatPayloadRule(rule: PayloadRule): string {
  const opLabel = PAYLOAD_OPS.find((o) => o.id === rule.op)?.label ?? rule.op;
  if (rule.op === 'exists' || rule.op === 'not_exists') {
    return `${rule.path} ${opLabel}`;
  }
  return `${rule.path} ${opLabel} "${rule.value ?? ''}"`;
}

function parseEventDate(value: unknown): Date | null {
  if (value == null || value === '') return null;
  const raw =
    typeof value === 'string' && !value.includes('T')
      ? `${value.replace(' ', 'T')}Z`
      : value;
  const parsed = new Date(raw as string | number | Date);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatClock(date: Date): { timeStr: string; dateStr: string } {
  return {
    timeStr: formatTimestampTime(date),
    dateStr: date.toLocaleDateString([], {
      month: 'short',
      day: 'numeric',
    }),
  };
}

function formatElapsed(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(' ');
}

function endpointLabel(endpoint: { name?: string | null; url?: string | null }): string {
  const name = endpoint.name?.trim();
  if (name) return name;
  const url = endpoint.url?.trim();
  if (!url) return 'Endpoint';
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return url;
  }
}

export interface EventFilterState {
  search: string;
  selectedSources: string[];
  selectedEndpoints: string[];
  selectedStatuses: string[];
  eventType: string;
  datePreset: DatePresetId;
  fromLocal: string;
  toLocal: string;
  fromIso: string;
  toIso: string;
  payloadRules: PayloadRule[];
  filtersExpanded: boolean;
}

export const DEFAULT_EVENT_FILTER_STATE: EventFilterState = {
  search: '',
  selectedSources: [],
  selectedEndpoints: [],
  selectedStatuses: [],
  eventType: '',
  datePreset: 'all',
  fromLocal: '',
  toLocal: '',
  fromIso: '',
  toIso: '',
  payloadRules: [],
  filtersExpanded: false,
};

export const EVENT_PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;

interface EventListProps {
  events: any[];
  total: number;
  page: number;
  perPage: number;
  sources: any[];
  endpoints: any[];
  showOrganization?: boolean;
  isSiteAdmin?: boolean;
  activeOrganizationId?: string;
  onOpenColumnSettings?: () => void;
  initialFilterState?: EventFilterState;
  timeRange?: TimeRangeState;
  onTimeRangeChange?: (range: TimeRangeState) => void;
  onFilterStateChange?: (state: EventFilterState) => void;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
  onFilterChange: (filters: any) => void;
  onSelectEvent: (id: string) => void;
  onEventsChanged?: () => void;
}

const STATUS_OPTIONS = [
  { value: 'success', label: 'Delivered' },
  { value: 'pending', label: 'Pending' },
  { value: 'retrying', label: 'Retrying' },
  { value: 'failed', label: 'Failed' },
  { value: 'dead', label: 'Dead Letter' },
  { value: 'transform_failed', label: 'Transform Failed' },
];

export function EventList({
  events,
  total,
  page,
  perPage,
  sources,
  endpoints,
  showOrganization = false,
  isSiteAdmin = false,
  activeOrganizationId,
  onOpenColumnSettings,
  initialFilterState,
  timeRange,
  onTimeRangeChange,
  onFilterStateChange,
  onPageChange,
  onPageSizeChange,
  onFilterChange,
  onSelectEvent,
  onEventsChanged,
}: EventListProps) {
  const init = initialFilterState ?? DEFAULT_EVENT_FILTER_STATE;
  const [search, setSearch] = useState(init.search);
  const [selectedSources, setSelectedSources] = useState<string[]>(init.selectedSources);
  const [selectedEndpoints, setSelectedEndpoints] = useState<string[]>(init.selectedEndpoints);
  const [selectedStatuses, setSelectedStatuses] = useState<string[]>(init.selectedStatuses);
  const [eventType, setEventType] = useState(init.eventType);
  const [datePreset, setDatePreset] = useState<DatePresetId>(init.datePreset);
  const [fromLocal, setFromLocal] = useState(init.fromLocal);
  const [toLocal, setToLocal] = useState(init.toLocal);
  const [fromIso, setFromIso] = useState(init.fromIso);
  const [toIso, setToIso] = useState(init.toIso);
  const [payloadRules, setPayloadRules] = useState<PayloadRule[]>(init.payloadRules);
  const [payloadPathDraft, setPayloadPathDraft] = useState('');
  const [payloadOpDraft, setPayloadOpDraft] = useState<PayloadOp>('eq');
  const [payloadValueDraft, setPayloadValueDraft] = useState('');
  const [filtersExpanded, setFiltersExpanded] = useState(init.filtersExpanded);

  // Selection state (supports explicit IDs across pages AND "all matching current filters")
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [selectAllMatching, setSelectAllMatching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pageInput, setPageInput] = useState(String(page));

  const headerCheckboxRef = useRef<HTMLInputElement | null>(null);
  const filterEffectMountedRef = useRef(false);

  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const invalidDateRange = Boolean(fromIso && toIso && Date.parse(fromIso) > Date.parse(toIso));
  const serializedPayloadFilter = payloadRules.length > 0 ? JSON.stringify(payloadRules) : '';
  const sourceParam = selectedSources.join(',');
  const endpointParam = selectedEndpoints.join(',');
  const statusParam = selectedStatuses.join(',');

  useEffect(() => {
    setPageInput(String(page));
  }, [page]);

  // Persist UI filter state in parent so returning from Event Detail or other tabs restores it
  useEffect(() => {
    onFilterStateChange?.({
      search,
      selectedSources,
      selectedEndpoints,
      selectedStatuses,
      eventType,
      datePreset,
      fromLocal,
      toLocal,
      fromIso,
      toIso,
      payloadRules,
      filtersExpanded,
    });
  }, [
    search,
    selectedSources,
    selectedEndpoints,
    selectedStatuses,
    eventType,
    datePreset,
    fromLocal,
    toLocal,
    fromIso,
    toIso,
    payloadRules,
    filtersExpanded,
    onFilterStateChange,
  ]);

  const [colWidths, setColWidths] = useState<Record<string, number>>(() => loadSavedColumnWidths());
  const [resizingCol, setResizingCol] = useState<string | null>(null);
  const colWidthsRef = useRef(colWidths);
  colWidthsRef.current = colWidths;
  const activeResizeCleanupRef = useRef<(() => void) | null>(null);

  const [customColumns, setCustomColumns] = useState<CustomEventColumn[]>([]);
  const [hiddenLocalColIds, setHiddenLocalColIds] = useState<Set<string>>(() => loadHiddenLocalColumnIds());
  const [columnsMenuOpen, setColumnsMenuOpen] = useState(false);
  const columnsMenuWrapRef = useRef<HTMLDivElement | null>(null);

  const loadCustomColumns = useCallback(async () => {
    try {
      const res = await api.getEventColumns();
      setCustomColumns(Array.isArray(res?.columns) ? res.columns : []);
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    loadCustomColumns();
  }, [loadCustomColumns, activeOrganizationId]);

  useEffect(() => {
    if (!columnsMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setColumnsMenuOpen(false);
    };
    const onClickOutside = (e: MouseEvent) => {
      if (columnsMenuWrapRef.current && !columnsMenuWrapRef.current.contains(e.target as Node)) {
        setColumnsMenuOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onClickOutside);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onClickOutside);
    };
  }, [columnsMenuOpen]);

  const handleToggleCustomColumn = async (col: CustomEventColumn, nextVisible: boolean) => {
    const canPersist = isSiteAdmin || (col.organization_id !== null && col.organization_id === activeOrganizationId);
    if (!canPersist) {
      setHiddenLocalColIds((prev) => {
        const next = new Set(prev);
        if (nextVisible) next.delete(col.id);
        else next.add(col.id);
        saveHiddenLocalColumnIds(next);
        return next;
      });
      return;
    }
    try {
      await api.updateEventColumn(col.id, { enabled: nextVisible });
      if (nextVisible && hiddenLocalColIds.has(col.id)) {
        const nextHidden = new Set(hiddenLocalColIds);
        nextHidden.delete(col.id);
        setHiddenLocalColIds(nextHidden);
        saveHiddenLocalColumnIds(nextHidden);
      }
      await loadCustomColumns();
      onEventsChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to update column visibility.' });
    }
  };

  // Deduplicate enabled custom columns by column_key and match against active filters.
  const visibleCustomColumns: CustomEventColumn[] = (() => {
    const byKey = new Map<string, CustomEventColumn>();
    const activeSources = new Set(selectedSources.map((s) => s.toLowerCase()));
    const activeEventType = eventType.trim().toLowerCase();
    for (const col of customColumns) {
      if (!col.enabled || hiddenLocalColIds.has(col.id)) continue;
      if (activeSources.size > 0 && col.source_name && !activeSources.has(col.source_name.toLowerCase())) continue;
      if (activeEventType && col.event_type && col.event_type.toLowerCase() !== activeEventType) continue;
      const prev = byKey.get(col.column_key);
      if (!prev || customColSpecificity(col) >= customColSpecificity(prev)) {
        byKey.set(col.column_key, col);
      }
    }
    return [...byKey.values()];
  })();

  useEffect(() => {
    return () => {
      activeResizeCleanupRef.current?.();
    };
  }, []);

  const getColumnWidth = (key: string, fallback: number | null = null): number | null => {
    if (key in colWidths) return colWidths[key];
    if (key in EVENT_COLUMN_META) return EVENT_COLUMN_META[key as EventColumnKey].defaultWidth;
    return fallback;
  };

  const hasCustomColWidths = Object.keys(colWidths).length > 0;

  const customColsTotalWidth = visibleCustomColumns.reduce(
    (sum, col) => sum + (getColumnWidth(`custom:${col.column_key}`, col.default_width ?? CUSTOM_COLUMN_DEFAULT_WIDTH) ?? CUSTOM_COLUMN_DEFAULT_WIDTH),
    0,
  );

  const minTableWidth =
    36 +
    40 +
    (colWidths.route ?? EVENT_COLUMN_META.route.minWidth) +
    (getColumnWidth('eventType') ?? 100) +
    customColsTotalWidth +
    (getColumnWidth('sig') ?? 36) +
    (getColumnWidth('delivery') ?? 120) +
    (getColumnWidth('attempt') ?? 120) +
    (getColumnWidth('duration') ?? 80) +
    (getColumnWidth('received') ?? 158);

  const resetColumnWidth = (key: string) => {
    setColWidths((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      saveColumnWidths(next);
      return next;
    });
  };

  const resetAllColumnWidths = () => {
    setColWidths({});
    saveColumnWidths({});
  };

  const startColumnResize = (key: string, defaultFallback: number | null, event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    activeResizeCleanupRef.current?.();

    const th = event.currentTarget.parentElement;
    const measuredWidth = th ? th.getBoundingClientRect().width : (defaultFallback ?? 160);
    const startWidth = colWidthsRef.current[key] ?? measuredWidth;
    const startX = event.clientX;
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    setResizingCol(key);

    let latestWidth = clampColumnWidth(key, startWidth);
    const onPointerMove = (moveEvent: PointerEvent) => {
      const delta = moveEvent.clientX - startX;
      latestWidth = clampColumnWidth(key, startWidth + delta);
      setColWidths((prev) => ({ ...prev, [key]: latestWidth }));
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      setResizingCol(null);
      activeResizeCleanupRef.current = null;
    };

    const onPointerUp = () => {
      cleanup();
      setColWidths((prev) => {
        const next = { ...prev, [key]: latestWidth };
        saveColumnWidths(next);
        return next;
      });
    };

    activeResizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
  };

  const renderResizeHandle = (key: string, label: string, defaultFallback: number | null = null) => (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize ${label} column`}
      title="Drag to resize · Double-click to reset"
      className={`col-resize-handle${resizingCol === key ? ' is-resizing' : ''}`}
      onPointerDown={(e) => startColumnResize(key, defaultFallback, e)}
      onDoubleClick={(e) => {
        e.stopPropagation();
        resetColumnWidth(key);
      }}
    />
  );

  useEffect(() => {
    if (!filterEffectMountedRef.current) {
      filterEffectMountedRef.current = true;
      return;
    }
    // Clear selection when filter criteria change so bulk actions never target stale results
    setSelectedIds(new Set());
    setSelectAllMatching(false);

    if (invalidDateRange) return;
    const handler = setTimeout(() => {
      onFilterChange({
        search: search.trim(),
        source: sourceParam,
        endpoint_id: endpointParam,
        status: statusParam,
        event_type: eventType,
        from: fromIso,
        to: toIso,
        payload_filter: serializedPayloadFilter,
      });
    }, 250);

    return () => clearTimeout(handler);
  }, [search, sourceParam, endpointParam, statusParam, eventType, fromIso, toIso, serializedPayloadFilter, invalidDateRange]);

  const currentFilters = () => {
    const f: Record<string, any> = {};
    if (search.trim()) f.search = search.trim();
    if (selectedSources.length > 0) f.source = selectedSources;
    if (selectedEndpoints.length > 0) f.endpoint_id = selectedEndpoints;
    if (selectedStatuses.length > 0) f.status = selectedStatuses;
    if (eventType.trim()) f.event_type = eventType.trim();
    if (fromIso) f.from = fromIso;
    if (toIso) f.to = toIso;
    if (payloadRules.length > 0) f.payload_filter = payloadRules;
    return f;
  };

  const hasFilters = Boolean(
    search ||
      selectedSources.length > 0 ||
      selectedEndpoints.length > 0 ||
      selectedStatuses.length > 0 ||
      eventType ||
      payloadRules.length > 0,
  );
  const advancedFilterCount = payloadRules.length;

  const addPayloadRule = () => {
    const path = payloadPathDraft.trim();
    if (!path) return;
    const needsValue = payloadOpDraft !== 'exists' && payloadOpDraft !== 'not_exists';
    if (needsValue && !payloadValueDraft.trim()) return;
    const rule: PayloadRule = needsValue
      ? { path, op: payloadOpDraft, value: payloadValueDraft.trim() }
      : { path, op: payloadOpDraft };
    setPayloadRules((prev) => [...prev, rule]);
    setPayloadPathDraft('');
    setPayloadValueDraft('');
    onPageChange(1);
  };

  const removePayloadRule = (index: number) => {
    setPayloadRules((prev) => prev.filter((_, idx) => idx !== index));
    onPageChange(1);
  };

  useEffect(() => {
    if (!timeRange) return;
    const resolved = resolveTimeRange(timeRange);
    setDatePreset(resolved.preset);
    setFromLocal(resolved.fromLocal);
    setToLocal(resolved.toLocal);
    setFromIso(resolved.fromIso);
    setToIso(resolved.toIso);
  }, [timeRange]);

  const visibleIds = events.map((ev) => ev.id as string);
  const visibleSelectedCount = selectAllMatching
    ? visibleIds.length
    : visibleIds.filter((id) => selectedIds.has(id)).length;
  const allVisibleSelected = visibleIds.length > 0 && visibleSelectedCount === visibleIds.length;
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected;
  const effectiveSelectedCount = selectAllMatching ? total : selectedIds.size;
  const hasSelection = effectiveSelectedCount > 0;

  useEffect(() => {
    if (headerCheckboxRef.current) {
      headerCheckboxRef.current.indeterminate = someVisibleSelected;
    }
  }, [someVisibleSelected]);

  const clearSelection = () => {
    setSelectedIds(new Set());
    setSelectAllMatching(false);
  };

  const clearFilters = () => {
    setSearch('');
    setSelectedSources([]);
    setSelectedEndpoints([]);
    setSelectedStatuses([]);
    setEventType('');
    setPayloadRules([]);
    setPayloadPathDraft('');
    setPayloadValueDraft('');
    clearSelection();
    onPageChange(1);
  };

  const toggleSelectAllVisible = () => {
    if (selectAllMatching || allVisibleSelected) {
      if (selectAllMatching) {
        clearSelection();
      } else {
        setSelectedIds((prev) => {
          const next = new Set(prev);
          for (const id of visibleIds) next.delete(id);
          return next;
        });
      }
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of visibleIds) next.add(id);
        return next;
      });
    }
  };

  const toggleRow = (id: string) => {
    if (selectAllMatching) {
      // Drop from all-matching down to explicit current page minus this row
      const next = new Set(visibleIds);
      next.delete(id);
      setSelectAllMatching(false);
      setSelectedIds(next);
      return;
    }
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const buildPayload = () =>
    selectAllMatching
      ? { all_matching: true, filters: currentFilters() }
      : { ids: [...selectedIds] };

  const handleReprocessTransformFailed = async (scope: 'all' | 'selected' = 'all') => {
    const payload =
      scope === 'selected' && hasSelection
        ? buildPayload()
        : {};
    const ok = window.confirm(
      scope === 'selected' && hasSelection
        ? `Reprocess Transform Failed deliveries for ${effectiveSelectedCount.toLocaleString()} selected event(s)? Original timestamps are kept.`
        : 'Reprocess all payloads parked as Transform Failed? Original timestamps are kept.',
    );
    if (!ok) return;
    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.reprocessTransformFailedEvents(payload);
      setFeedback({
        type: 'success',
        message: `Requeued ${Number(res.requeued ?? 0).toLocaleString()} parked delivery(ies). ${Number(res.still_failed ?? 0).toLocaleString()} still failed, ${Number(res.dropped ?? 0).toLocaleString()} dropped.`,
      });
      if (scope === 'selected') clearSelection();
      onEventsChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to reprocess Transform Failed payloads.' });
    } finally {
      setBusy(false);
    }
  };

  const handleBulkRetry = async () => {
    if (!hasSelection) return;
    if (selectAllMatching || effectiveSelectedCount > 20) {
      const ok = window.confirm(
        `Retry ${effectiveSelectedCount.toLocaleString()} selected event(s) immediately? Backoff timers will be cleared and workers will be woken right away.`,
      );
      if (!ok) return;
    }

    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.bulkRetryEvents(buildPayload());
      setFeedback({
        type: 'success',
        message: `Queued ${res.total_queued.toLocaleString()} delivery(ies) for immediate retry across ${res.matched_events.toLocaleString()} event(s) (${res.requeued_deliveries} requeued, ${res.created_deliveries} newly created).`,
      });
      clearSelection();
      onEventsChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to retry selected events.' });
    } finally {
      setBusy(false);
    }
  };

  const handleBulkStopProcessing = async () => {
    if (!hasSelection) return;
    const ok = window.confirm(
      `Remove ${effectiveSelectedCount.toLocaleString()} selected event(s) from further processing?\n\nPending and retrying deliveries will be marked as dead (event payloads are kept for audit and can still be retried later).`,
    );
    if (!ok) return;

    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.bulkCancelEvents({ ...buildPayload(), mode: 'mark_dead' });
      const skippedNote =
        res.skipped_in_flight > 0 ? ` (${res.skipped_in_flight} currently in-flight skipped)` : '';
      setFeedback({
        type: 'success',
        message: `Stopped processing ${res.affected_deliveries.toLocaleString()} pending/retrying delivery(ies) across ${res.affected_events.toLocaleString()} event(s)${skippedNote}.`,
      });
      clearSelection();
      onEventsChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to stop processing selected events.' });
    } finally {
      setBusy(false);
    }
  };

  const handleBulkDeleteEvents = async () => {
    if (!hasSelection) return;
    const ok = window.confirm(
      `Permanently DELETE ${effectiveSelectedCount.toLocaleString()} selected event(s) and all their delivery records? This cannot be undone.`,
    );
    if (!ok) return;

    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.bulkCancelEvents({ ...buildPayload(), mode: 'delete_events' });
      setFeedback({
        type: 'success',
        message: `Permanently deleted ${res.affected_events.toLocaleString()} event(s).`,
      });
      clearSelection();
      onEventsChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to delete selected events.' });
    } finally {
      setBusy(false);
    }
  };

  const currentFilterState: EventFilterState = {
    search,
    selectedSources,
    selectedEndpoints,
    selectedStatuses,
    eventType,
    datePreset,
    fromLocal,
    toLocal,
    fromIso,
    toIso,
    payloadRules,
    filtersExpanded,
  };

  const handleCopyEventId = async (id: string) => {
    const ok = await copyToClipboard(id);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } else {
      setFeedback({ type: 'error', message: 'Could not copy event ID. Please copy it manually.' });
    }
  };

  const loadSavedFilter = (flt: SavedEventFilter) => {
    const st = flt.state;
    setSearch(st.search ?? '');
    setSelectedSources(Array.isArray(st.selectedSources) ? st.selectedSources : []);
    setSelectedEndpoints(Array.isArray(st.selectedEndpoints) ? st.selectedEndpoints : []);
    setSelectedStatuses(Array.isArray(st.selectedStatuses) ? st.selectedStatuses : []);
    setEventType(st.eventType ?? '');

    // Recompute relative date presets (e.g. "Yesterday", "Last 24h") at load time
    const preset = st.datePreset ?? 'all';
    const nextRange: TimeRangeState =
      preset !== 'all' && preset !== 'custom'
        ? { preset, ...computeDatePreset(preset) }
        : {
            preset,
            fromLocal: st.fromLocal ?? '',
            toLocal: st.toLocal ?? '',
            fromIso: st.fromIso ?? '',
            toIso: st.toIso ?? '',
          };
    const resolved = resolveTimeRange(nextRange);
    setDatePreset(resolved.preset);
    setFromLocal(resolved.fromLocal);
    setToLocal(resolved.toLocal);
    setFromIso(resolved.fromIso);
    setToIso(resolved.toIso);
    onTimeRangeChange?.(resolved);

    const rules = Array.isArray(st.payloadRules) ? st.payloadRules : [];
    setPayloadRules(rules);
    setFiltersExpanded(Boolean(st.filtersExpanded || rules.length > 0));
    clearSelection();
    onPageChange(1);
    setFeedback({ type: 'success', message: `Loaded filter "${flt.name}".` });
  };

  const jumpToPage = () => {
    const requestedPage = Number(pageInput);
    if (!Number.isInteger(requestedPage)) {
      setPageInput(String(page));
      return;
    }
    onPageChange(Math.min(totalPages, Math.max(1, requestedPage)));
  };

  return (
    <div className="card animate-fade-in">
      <div className="card-header event-list-header">
        <div className="event-list-heading">
          <h2 className="card-title">Event Log</h2>
          <HelpTooltip
            label="Event Log"
            text="Select events to retry immediately or remove from processing. Click a row to inspect event details."
          />
        </div>
        <div className="filter-bar event-list-filter-bar">
          <div style={{ position: 'relative' }}>
            <SearchIcon
              size={13}
              style={{
                position: 'absolute',
                left: '10px',
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-muted)',
                pointerEvents: 'none',
              }}
            />
            <input
              type="text"
              className="input"
              style={{ paddingLeft: '30px' }}
              placeholder="Search body, query, type, or ID..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                onPageChange(1);
              }}
            />
          </div>

          <MultiSelectDropdown
            placeholder="All Sources"
            pluralLabel="Sources"
            ariaLabel="Filter by sources"
            options={sources.map((s: any) => ({
              value: s.name,
              label: s.name,
              sublabel: s.provider,
            }))}
            selected={selectedSources}
            onChange={(next) => {
              setSelectedSources(next);
              onPageChange(1);
            }}
          />

          <MultiSelectDropdown
            placeholder="All Endpoints"
            pluralLabel="Endpoints"
            ariaLabel="Filter by endpoints"
            options={endpoints.map((ep: any) => ({
              value: ep.id,
              label: ep.name?.trim()
                ? ep.name.trim()
                : (() => {
                    try {
                      const u = new URL(ep.url);
                      return `${u.host}${u.pathname === '/' ? '' : u.pathname}`;
                    } catch {
                      return ep.url;
                    }
                  })(),
              sublabel: ep.url,
            }))}
            selected={selectedEndpoints}
            onChange={(next) => {
              setSelectedEndpoints(next);
              onPageChange(1);
            }}
          />

          <MultiSelectDropdown
            placeholder="All Statuses"
            pluralLabel="Statuses"
            ariaLabel="Filter by statuses"
            options={STATUS_OPTIONS}
            selected={selectedStatuses}
            onChange={(next) => {
              setSelectedStatuses(next);
              onPageChange(1);
            }}
          />

          <input
            type="text"
            className="input mono"
            style={{ fontSize: '12px' }}
            placeholder="Event type filter..."
            value={eventType}
            onChange={(e) => {
              setEventType(e.target.value);
              onPageChange(1);
            }}
          />

          <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
            <button
              type="button"
              className={`btn btn-sm ${filtersExpanded || advancedFilterCount > 0 ? 'btn-secondary' : 'btn-ghost'}`}
              style={
                advancedFilterCount > 0
                  ? { borderColor: 'var(--accent-border)', color: 'var(--accent-text)' }
                  : undefined
              }
              onClick={() => setFiltersExpanded((prev) => !prev)}
            >
              <ClockIcon size={12} />
              More{advancedFilterCount > 0 ? ` (${advancedFilterCount})` : ''}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={clearFilters}
              disabled={!hasFilters}
            >
              <XIcon size={12} />
              Clear
            </button>
          </div>
        </div>
        <div className="event-list-actions">
          <SavedFiltersMenu
            currentState={currentFilterState}
            hasActiveFilters={hasFilters}
            onLoad={loadSavedFilter}
            onFeedback={setFeedback}
          />
          <div ref={columnsMenuWrapRef} style={{ position: 'relative' }}>
            <button
              type="button"
              className={`btn btn-secondary btn-sm${columnsMenuOpen ? ' active' : ''}`}
              aria-label="Customize columns"
              aria-expanded={columnsMenuOpen}
              title="Customize custom payload columns"
              onClick={() => setColumnsMenuOpen((v) => !v)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
            >
              <SlidersIcon size={14} />
              {visibleCustomColumns.length > 0 && (
                <span className="mono" style={{ fontSize: '11px' }}>{visibleCustomColumns.length}</span>
              )}
            </button>
            {columnsMenuOpen && (
              <EventColumnsPopover
                columns={customColumns}
                hiddenLocalIds={hiddenLocalColIds}
                sources={sources}
                isSiteAdmin={isSiteAdmin}
                activeOrganizationId={activeOrganizationId}
                onToggle={handleToggleCustomColumn}
                onChanged={() => {
                  loadCustomColumns();
                  onEventsChanged?.();
                }}
                onOpenSettings={onOpenColumnSettings}
                onClose={() => setColumnsMenuOpen(false)}
              />
            )}
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-label="Reprocess Transform Failed"
            title="Reprocess Transform Failed"
            onClick={() => handleReprocessTransformFailed('all')}
            disabled={busy}
          >
            <ReprocessIcon size={15} />
          </button>
          <span className="badge badge-neutral mono">{total.toLocaleString()} total</span>
        </div>
      </div>

      {feedback && (
        <div style={{ padding: '10px 18px 0' }}>
          <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
            <span>{feedback.message}</span>
            <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
              <XIcon size={14} />
            </button>
          </div>
        </div>
      )}

      {(filtersExpanded || advancedFilterCount > 0) && (
        <div className="event-advanced-filters">
        {/* Active advanced filter chips (visible even when drawer is collapsed) */}
        {!filtersExpanded && advancedFilterCount > 0 && (
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px', alignItems: 'center' }}>
            {payloadRules.map((rule, idx) => (
              <span
                key={`chip-${rule.path}-${rule.op}-${idx}`}
                className="badge badge-accent mono"
                style={{ fontSize: '11px', gap: '6px', paddingRight: '5px' }}
              >
                {formatPayloadRule(rule)}
                <button
                  type="button"
                  onClick={() => removePayloadRule(idx)}
                  aria-label={`Remove filter ${rule.path}`}
                  style={{ background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', display: 'inline-flex', padding: 0, opacity: 0.8 }}
                >
                  <XIcon size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Collapsible payload field filters */}
        {filtersExpanded && (
          <div
            style={{
              marginTop: '10px',
              paddingTop: '10px',
              borderTop: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
          {/* PostgreSQL JSONB Payload Field Filters */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '11.5px', fontWeight: 500, color: 'var(--text-muted)' }}>
                Payload field:
              </span>
              <input
                type="text"
                className="input mono"
                style={{ width: '210px', padding: '4px 8px', fontSize: '11.5px' }}
                placeholder="e.g. data.object.currency"
                value={payloadPathDraft}
                onChange={(e) => setPayloadPathDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addPayloadRule();
                  }
                }}
              />
              <select
                className="input mono"
                style={{ width: '110px', padding: '4px 8px', fontSize: '11.5px' }}
                value={payloadOpDraft}
                onChange={(e) => setPayloadOpDraft(e.target.value as PayloadOp)}
                aria-label="Payload filter operator"
              >
                {PAYLOAD_OPS.map((op) => (
                  <option key={op.id} value={op.id}>
                    {op.label}
                  </option>
                ))}
              </select>
              {payloadOpDraft !== 'exists' && payloadOpDraft !== 'not_exists' && (
                <input
                  type="text"
                  className="input mono"
                  style={{ width: '160px', padding: '4px 8px', fontSize: '11.5px' }}
                  placeholder="value (e.g. usd)"
                  value={payloadValueDraft}
                  onChange={(e) => setPayloadValueDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addPayloadRule();
                    }
                  }}
                />
              )}
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={addPayloadRule}
                disabled={
                  !payloadPathDraft.trim() ||
                  (payloadOpDraft !== 'exists' &&
                    payloadOpDraft !== 'not_exists' &&
                    !payloadValueDraft.trim())
                }
              >
                + Add filter
              </button>
            </div>

            {payloadRules.length > 0 && (
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                {payloadRules.map((rule, idx) => (
                  <span
                    key={`${rule.path}-${rule.op}-${idx}`}
                    className="badge badge-accent mono"
                    style={{ fontSize: '11px', gap: '6px', paddingRight: '5px' }}
                  >
                    {formatPayloadRule(rule)}
                    <button
                      type="button"
                      onClick={() => removePayloadRule(idx)}
                      aria-label={`Remove filter ${rule.path}`}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: 'inherit',
                        cursor: 'pointer',
                        display: 'inline-flex',
                        padding: 0,
                        opacity: 0.8,
                      }}
                    >
                      <XIcon size={11} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
          </div>
        )}
        </div>
      )}

      {/* Bulk Action Bar */}
      {hasSelection && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            padding: '10px 18px',
            background: 'var(--accent-soft)',
            borderBottom: '1px solid var(--accent-border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '12.5px' }}>
            <strong style={{ color: 'var(--accent-text-strong)' }}>
              {selectAllMatching
                ? `All ${total.toLocaleString()} matching events selected`
                : `${effectiveSelectedCount.toLocaleString()} selected`}
            </strong>

            {!selectAllMatching && allVisibleSelected && total > events.length && (
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                style={{ borderColor: 'var(--accent-border)', color: 'var(--accent-text)' }}
                onClick={() => setSelectAllMatching(true)}
                disabled={busy}
              >
                Select all {total.toLocaleString()} matching current filters
              </button>
            )}

            {selectAllMatching && (
              <span style={{ fontSize: '11.5px', color: 'var(--accent-text)' }}>
                Includes off-page events matching the active filter
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-primary btn-xs"
              onClick={handleBulkRetry}
              disabled={busy}
            >
              <RefreshIcon size={12} />
              Retry Now
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => handleReprocessTransformFailed('selected')}
              disabled={busy}
            >
              <ReprocessIcon size={12} />
              Reprocess Transform Failed
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              style={{ borderColor: 'var(--error-border)', color: 'var(--error-text-strong)' }}
              onClick={handleBulkStopProcessing}
              disabled={busy}
            >
              <PauseIcon size={12} />
              Stop Processing
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              style={{ borderColor: 'var(--error-border)', color: 'var(--error-text)' }}
              onClick={handleBulkDeleteEvents}
              disabled={busy}
            >
              <TrashIcon size={12} />
              Delete Events
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={clearSelection}
              disabled={busy}
            >
              <XIcon size={12} />
              Clear
            </button>
          </div>
        </div>
      )}

      {/* Direct shortcut when filtered results exceed the current page */}
      {!hasSelection && hasFilters && total > events.length && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            padding: '7px 18px',
            background: 'var(--surface-2)',
            borderBottom: '1px solid var(--border-color)',
            fontSize: '12px',
            color: 'var(--text-secondary)',
          }}
        >
          <span>
            Showing {events.length} of <strong className="mono">{total.toLocaleString()}</strong> filtered events.
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            onClick={() => setSelectAllMatching(true)}
          >
            Select all {total.toLocaleString()} matching events
          </button>
        </div>
      )}

      <div className="event-pagination">
        <div className="event-pagination-summary">
          <label className="event-page-size">
            Rows per page
            <select
              className="input"
              aria-label="Rows per page"
              value={perPage}
              onChange={(event) => onPageSizeChange(Number(event.target.value))}
            >
              {EVENT_PAGE_SIZE_OPTIONS.map((size) => (
                <option key={size} value={size}>{size}</option>
              ))}
            </select>
          </label>
          <span>
            Showing <strong>{total === 0 ? 0 : (page - 1) * perPage + 1}–{Math.min(page * perPage, total)}</strong> of{' '}
            <strong>{total.toLocaleString()}</strong>
          </span>
        </div>
        <div className="event-page-controls" aria-label="Event pages">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-label="First page"
            disabled={page <= 1}
            onClick={() => onPageChange(1)}
          >
            First
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-label="Previous page"
            disabled={page <= 1}
            onClick={() => onPageChange(page - 1)}
          >
            Previous
          </button>
          <label className="event-page-jump">
            Page
            <input
              className="input"
              type="number"
              inputMode="numeric"
              min={1}
              max={totalPages}
              aria-label="Jump to page"
              value={pageInput}
              onChange={(event) => setPageInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') jumpToPage();
              }}
            />
            <span>of {totalPages}</span>
          </label>
          <button type="button" className="btn btn-secondary btn-sm" onClick={jumpToPage}>
            Go
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-label="Next page"
            disabled={page >= totalPages}
            onClick={() => onPageChange(page + 1)}
          >
            Next
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            aria-label="Last page"
            disabled={page >= totalPages}
            onClick={() => onPageChange(totalPages)}
          >
            Last
          </button>
          {hasCustomColWidths ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              title="Reset event table column widths to defaults"
              onClick={resetAllColumnWidths}
            >
              Reset columns
            </button>
          ) : null}
        </div>
      </div>

      <div className="table-wrap">
        <table
          className={`data-table event-log-table${resizingCol ? ' is-resizing-columns' : ''}`}
          style={{
            minWidth: hasCustomColWidths ? `${minTableWidth}px` : undefined,
            width: hasCustomColWidths && colWidths.route !== undefined ? `${minTableWidth}px` : '100%',
          }}
        >
          <colgroup>
            <col style={{ width: '36px' }} />
            <col style={{ width: '40px' }} />
            <col style={getColumnWidth('route') !== null ? { width: `${getColumnWidth('route')}px` } : undefined} />
            <col style={{ width: `${getColumnWidth('eventType')}px` }} />
            {visibleCustomColumns.map((col) => {
              const key = `custom:${col.column_key}`;
              const width = getColumnWidth(key, col.default_width ?? CUSTOM_COLUMN_DEFAULT_WIDTH) ?? CUSTOM_COLUMN_DEFAULT_WIDTH;
              return <col key={key} style={{ width: `${width}px` }} />;
            })}
            <col style={{ width: `${getColumnWidth('sig')}px` }} />
            <col style={{ width: `${getColumnWidth('delivery')}px` }} />
            <col style={{ width: `${getColumnWidth('attempt')}px` }} />
            <col style={{ width: `${getColumnWidth('duration')}px` }} />
            <col style={{ width: `${getColumnWidth('received')}px` }} />
          </colgroup>
          <thead>
            <tr>
              <th style={{ width: '36px', paddingRight: '4px' }}>
                <input
                  ref={headerCheckboxRef}
                  type="checkbox"
                  aria-label="Select all events on this page"
                  checked={allVisibleSelected}
                  disabled={events.length === 0 || busy}
                  onChange={toggleSelectAllVisible}
                  style={{ cursor: 'pointer', accentColor: 'var(--accent-color)' }}
                />
              </th>
              <th style={{ width: '40px' }} aria-label="Copy event ID" />
              <th className="resizable-th">
                <span>Source → Endpoint</span>
                {renderResizeHandle('route', EVENT_COLUMN_META.route.label, null)}
              </th>
              <th className="resizable-th">
                <span>Event Type</span>
                {renderResizeHandle('eventType', EVENT_COLUMN_META.eventType.label, EVENT_COLUMN_META.eventType.defaultWidth)}
              </th>
              {visibleCustomColumns.map((col) => {
                const key = `custom:${col.column_key}`;
                return (
                  <th key={key} className="resizable-th" title={`Payload path: ${col.payload_path}`}>
                    <span>{col.label}</span>
                    {renderResizeHandle(key, col.label, col.default_width ?? CUSTOM_COLUMN_DEFAULT_WIDTH)}
                  </th>
                );
              })}
              <th className="resizable-th" title="Signature" aria-label="Signature" style={{ textAlign: 'center' }}>
                <span>Sig</span>
                {renderResizeHandle('sig', EVENT_COLUMN_META.sig.label, EVENT_COLUMN_META.sig.defaultWidth)}
              </th>
              <th className="resizable-th">
                <span>Delivery</span>
                {renderResizeHandle('delivery', EVENT_COLUMN_META.delivery.label, EVENT_COLUMN_META.delivery.defaultWidth)}
              </th>
              <th className="resizable-th">
                <span>Attempt</span>
                {renderResizeHandle('attempt', EVENT_COLUMN_META.attempt.label, EVENT_COLUMN_META.attempt.defaultWidth)}
              </th>
              <th className="resizable-th">
                <span>Duration</span>
                {renderResizeHandle('duration', EVENT_COLUMN_META.duration.label, EVENT_COLUMN_META.duration.defaultWidth)}
              </th>
              <th className="resizable-th" style={{ textAlign: 'right' }}>
                <span>Received</span>
                {renderResizeHandle('received', EVENT_COLUMN_META.received.label, EVENT_COLUMN_META.received.defaultWidth)}
              </th>
            </tr>
          </thead>
          <tbody>
            {events.length === 0 ? (
              <tr>
                <td colSpan={9 + visibleCustomColumns.length}>
                  <div className="empty-state">
                    <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>
                      {hasFilters ? 'No events match your current filters' : 'No webhook events received yet'}
                    </span>
                    <span style={{ fontSize: '12px' }}>
                      {hasFilters
                        ? 'Try adjusting or clearing the search filters above.'
                        : 'Send a POST request to /webhook/:domain_id/:workspace/:source to see events appear here.'}
                    </span>
                  </div>
                </td>
              </tr>
            ) : (
              events.map((ev: any) => {
                const isSelected = selectAllMatching || selectedIds.has(ev.id);

                let overallStatus: 'pending' | 'success' | 'failed' | 'retrying' | 'dead' | 'transform_failed' = 'pending';
                if (
                  ev.success_count > 0 &&
                  ev.failed_count === 0 &&
                  (ev.transform_failed_count ?? 0) === 0 &&
                  (ev.pending_count ?? 0) === 0
                ) {
                  overallStatus = 'success';
                } else if (
                  (ev.transform_failed_count ?? 0) > 0 &&
                  (ev.pending_count ?? 0) === 0 &&
                  ev.failed_count === 0
                ) {
                  overallStatus = 'transform_failed';
                } else if (ev.dead_count > 0 && ev.dead_count === ev.failed_count && ev.success_count === 0 && (ev.pending_count ?? 0) === 0 && (ev.transform_failed_count ?? 0) === 0) {
                  overallStatus = 'dead';
                } else if (ev.failed_count > 0) {
                  overallStatus = 'failed';
                }

                const receivedDate = parseEventDate(ev.received_at);
                const receivedClock = receivedDate ? formatClock(receivedDate) : null;
                const lastAttemptDate = parseEventDate(ev.last_attempt_at);
                const nextAttemptDate = parseEventDate(ev.next_attempt_at);
                const lastAttemptClock = lastAttemptDate ? formatClock(lastAttemptDate) : null;
                const lastAttemptLabel = lastAttemptClock
                  ? `${lastAttemptClock.timeStr} ${lastAttemptClock.dateStr}`
                  : 'No attempt yet';
                const failedAttempt =
                  overallStatus === 'dead' ||
                  overallStatus === 'transform_failed' ||
                  (overallStatus === 'failed' && (ev.retrying_count ?? 0) === 0);
                const attemptDate = failedAttempt
                  ? lastAttemptDate
                  : nextAttemptDate ?? lastAttemptDate;
                const attemptClock = attemptDate ? formatClock(attemptDate) : null;
                const endpoints = Array.isArray(ev.endpoints) ? ev.endpoints : [];
                const endpointText =
                  endpoints.length === 0
                    ? '—'
                    : endpoints.length === 1
                      ? endpointLabel(endpoints[0])
                      : `${endpointLabel(endpoints[0])} +${endpoints.length - 1}`;
                const endpointTitle = endpoints.map(endpointLabel).join(', ');
                const signatureTitle =
                  ev.signature_valid === 1 ? 'Valid' : ev.signature_valid === 0 ? 'Invalid' : 'Unchecked';
                const signatureClass =
                  ev.signature_valid === 1
                    ? 'sig-dot sig-dot-valid'
                    : ev.signature_valid === 0
                      ? 'sig-dot sig-dot-invalid'
                      : 'sig-dot sig-dot-unchecked';

                return (
                  <tr
                    key={ev.id}
                    className="clickable"
                    onClick={() => onSelectEvent(ev.id)}
                    style={isSelected ? { background: 'var(--accent-soft)' } : undefined}
                  >
                    <td
                      style={{ width: '36px', paddingRight: '4px' }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        aria-label={`Select event ${ev.id}`}
                        checked={isSelected}
                        disabled={busy}
                        onChange={() => toggleRow(ev.id)}
                        style={{ cursor: 'pointer', accentColor: 'var(--accent-color)' }}
                      />
                    </td>
                    <td
                      style={{ width: '44px', paddingRight: '4px' }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs"
                        title={`Copy event ID ${ev.id}`}
                        aria-label={`Copy event ID ${ev.id}`}
                        onClick={() => void handleCopyEventId(ev.id)}
                      >
                        {copiedId === ev.id ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                      </button>
                    </td>
                    <td>
                      <span className="route-cell" title={`${ev.source_name} → ${endpointTitle || '—'}`}>
                        {showOrganization && ev.organization_domain_id && (
                          <span
                            className="badge badge-accent mono"
                            style={{ fontSize: '10.5px' }}
                            title={`${ev.organization_name || ev.organization_slug} (${ev.organization_domain_id})${ev.workspace_slug && ev.workspace_slug !== 'default' ? ` / ${ev.workspace_slug}` : ''}`}
                          >
                            {ev.organization_domain_id}
                            {ev.workspace_slug && ev.workspace_slug !== 'default' ? `/${ev.workspace_slug}` : ''}
                          </span>
                        )}
                        <span className="badge badge-neutral">{ev.source_name}</span>
                        <span className="route-arrow">→</span>
                        <span className="route-endpoint">{endpointText}</span>
                      </span>
                    </td>
                    <td>
                      {ev.event_type ? (
                        <span className="mono" style={{ fontSize: '12px', color: 'var(--text-primary)' }}>
                          {ev.event_type}
                        </span>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>—</span>
                      )}
                    </td>
                    {visibleCustomColumns.map((col) => {
                      const rawVal = ev.custom_fields?.[col.column_key];
                      return (
                        <td key={`custom:${col.column_key}`} title={rawVal ?? undefined}>
                          {rawVal !== undefined && rawVal !== null && rawVal !== '' ? (
                            <span className="mono" style={{ fontSize: '12px', color: 'var(--text-primary)' }}>
                              {rawVal}
                            </span>
                          ) : (
                            <span style={{ color: 'var(--text-muted)' }}>—</span>
                          )}
                        </td>
                      );
                    })}
                    <td style={{ textAlign: 'center' }}>
                      <span className={signatureClass} title={signatureTitle} aria-label={signatureTitle} />
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <StatusBadge status={overallStatus} />
                        <span className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                          {ev.success_count}/{ev.delivery_count}
                        </span>
                      </div>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {attemptClock ? (
                        <span
                          className="attempt-time"
                          data-tooltip={`Last attempt: ${lastAttemptLabel}`}
                          title={`Last attempt: ${lastAttemptLabel}`}
                        >
                          <span
                            className="mono"
                            style={{
                              fontSize: '12px',
                              color: failedAttempt ? 'var(--error-text)' : 'var(--text-secondary)',
                            }}
                          >
                            {attemptClock.timeStr}
                          </span>
                        </span>
                      ) : (
                        <span
                          className="attempt-time"
                          data-tooltip={`Last attempt: ${lastAttemptLabel}`}
                          title={`Last attempt: ${lastAttemptLabel}`}
                          style={{ color: 'var(--text-muted)' }}
                        >
                          —
                        </span>
                      )}
                    </td>
                    <td>
                      <span className="mono" style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                        {formatElapsed(ev.duration_ms)}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {receivedClock ? (
                        <>
                          <span className="mono" style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                            {receivedClock.timeStr}
                          </span>
                          <span style={{ fontSize: '11px', color: 'var(--text-muted)', marginLeft: '6px' }}>
                            {receivedClock.dateStr}
                          </span>
                        </>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>—</span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

    </div>
  );
}
