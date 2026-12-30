import { useEffect, useState } from 'react';

function readIsVisible(): boolean {
  if (typeof document === 'undefined') return true;
  return document.visibilityState !== 'hidden';
}

/**
 * Tracks whether the browser tab is currently visible using the Page Visibility API.
 * Returns false when the tab is hidden or the browser window is minimized.
 */
export function usePageVisible(): boolean {
  const [visible, setVisible] = useState<boolean>(readIsVisible);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleChange = () => {
      setVisible(readIsVisible());
    };
    document.addEventListener('visibilitychange', handleChange);
    return () => {
      document.removeEventListener('visibilitychange', handleChange);
    };
  }, []);

  return visible;
}

export function formatRelativeAge(timestampMs: number | null | undefined, nowMs: number = Date.now()): string | null {
  if (!timestampMs || !Number.isFinite(timestampMs)) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 3) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}

/**
 * Returns a short relative age string (e.g. "just now", "6s ago", "2m ago")
 * that ticks purely on the client while the tab is visible.
 */
export function useRelativeAge(timestampMs: number | null | undefined): string | null {
  const isPageVisible = usePageVisible();
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!timestampMs || !isPageVisible) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [timestampMs, isPageVisible]);

  return formatRelativeAge(timestampMs, nowMs);
}
