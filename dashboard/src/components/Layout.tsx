import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIcon,
  AlertTriangleIcon,
  BarChartIcon,
  ChevronDownIcon,
  ClockIcon,
  KeyIcon,
  PanelLeftIcon,
  PauseIcon,
  PlayIcon,
  PlugIcon,
  RefreshIcon,
  RouterIcon,
  SendIcon,
  SettingsIcon,
  ShieldCheckIcon,
  SlidersIcon,
} from './Icons.tsx';
import { ThemeSelector } from './ThemeSelector.tsx';
import { TimeRangePicker } from './TimeRangePicker.tsx';
import { useRelativeAge } from '../hooks/usePageVisible.ts';
import type { TimeRangeState } from '../utils/timeRange.ts';

import type { AuthUserInfo } from './AccountSettings.tsx';
import type { WorkspaceSummary } from './WorkspaceSettings.tsx';

interface LayoutProps {
  currentPage: string;
  onNavigate: (page: string) => void;
  onOpenAccount?: () => void;
  onOpenWorkspaces?: () => void;
  onLogout?: () => void;
  currentUser?: AuthUserInfo | null;
  authEnabled?: boolean;
  workspaces?: WorkspaceSummary[];
  activeWorkspaceSlug?: string;
  onSwitchWorkspace?: (slug: string) => void;
  onSwitchOrganization?: (orgId: string) => void;
  onStopImpersonation?: () => void;
  sseConnected: boolean;
  updatesPaused: boolean;
  onTogglePause: () => void;
  onManualRefresh: () => void;
  lastRefreshedAt?: number | null;
  systemStatus?: {
    status: string;
    ready: boolean;
    system?: { mode: string; reason?: string | null };
    checks?: {
      spool?: {
        pending_files?: number;
        rejected_files?: number;
        recycle_bin_files?: number;
        recycle_bin_non_empty?: boolean;
        counts_approximate?: boolean;
        warning?: boolean;
        warning_reasons?: string[];
      };
    };
  } | null;
  pageTitle: string;
  pageSubtitle: string;
  timeRange?: TimeRangeState;
  onTimeRangeChange?: (next: TimeRangeState) => void;
  children: React.ReactNode;
}

const NAV_GROUPS = [
  {
    label: 'Monitor',
    items: [
      { id: 'events', label: 'Events', icon: ActivityIcon },
      { id: 'stats', label: 'Analytics', icon: BarChartIcon },
    ],
  },
  {
    label: 'Routing & Automation',
    items: [
      { id: 'sources', label: 'Sources', icon: PlugIcon },
      { id: 'tokens', label: 'Auth Tokens', icon: KeyIcon },
      { id: 'routers', label: 'Routers', icon: RouterIcon },
      { id: 'endpoints', label: 'Endpoints', icon: SendIcon },
      { id: 'playground', label: 'Playground', icon: PlayIcon },
      { id: 'cron', label: 'Cron Jobs', icon: ClockIcon },
    ],
  },
  {
    label: 'Operations',
    items: [
      { id: 'diagnostics', label: 'Diagnostics', icon: AlertTriangleIcon },
    ],
  },
] as const;

const ADMIN_NAV_ITEMS = [
  { id: 'site-admin', label: 'Site Admin', icon: ShieldCheckIcon, siteAdminOnly: true },
] as const;

export function Layout({
  currentPage,
  onNavigate,
  onOpenAccount,
  onOpenWorkspaces,
  onLogout,
  currentUser,
  authEnabled,
  workspaces = [],
  activeWorkspaceSlug = 'default',
  onSwitchWorkspace,
  onSwitchOrganization,
  onStopImpersonation,
  sseConnected,
  updatesPaused,
  onTogglePause,
  onManualRefresh,
  lastRefreshedAt,
  systemStatus,
  pageTitle,
  pageSubtitle,
  timeRange,
  onTimeRangeChange,
  children,
}: LayoutProps) {
  const sysMode = systemStatus?.system?.mode;
  const isSystemDown = sysMode === 'draining' || sysMode === 'shutting_down' || systemStatus?.status === 'unhealthy';
  const isLiveConnected = !updatesPaused && sseConnected;
  const feedLabel = updatesPaused
    ? 'Updates paused — click to resume'
    : sseConnected
      ? 'Live · 5s batch — click to pause'
      : 'Feed disconnected — click to pause';
  const canAccessPlatformSettings = !authEnabled || Boolean(currentUser?.is_site_admin_org);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const lastRefreshedLabel = useRelativeAge(lastRefreshedAt);
  const userMenuRef = useRef<HTMLDivElement | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem('hookrelay.sidebarCollapsed') === 'true';
    } catch {
      return false;
    }
  });
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem('hookrelay.collapsedNavGroups');
      return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem('hookrelay.sidebarCollapsed', String(sidebarCollapsed));
    } catch {
      // Ignore storage errors
    }
  }, [sidebarCollapsed]);

  useEffect(() => {
    if (!userMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setUserMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setUserMenuOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [userMenuOpen]);

  const toggleNavGroup = (groupKey: string) => {
    setCollapsedGroups((prev) => {
      const next = { ...prev, [groupKey]: !prev[groupKey] };
      try {
        window.localStorage.setItem('hookrelay.collapsedNavGroups', JSON.stringify(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100dvh' }}>
      {currentUser?.impersonation?.active && (
        <div
          role="alert"
          style={{
            background: 'var(--warning-color, #d97706)',
            color: '#fff',
            padding: '8px 16px',
            fontSize: '13px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            zIndex: 50,
          }}
        >
          <span>
            Impersonating <strong>{currentUser.impersonation.target_organization_name}</strong> (
            <code className="mono">{currentUser.impersonation.target_organization_domain_id}</code>) as{' '}
            <strong>{currentUser.impersonation.target_role}</strong>
            {' · '}expires {new Date(currentUser.impersonation.expires_at).toLocaleTimeString()}
          </span>
          {onStopImpersonation && (
            <button type="button" className="btn btn-secondary btn-xs" onClick={onStopImpersonation}>
              Exit Impersonation
            </button>
          )}
        </div>
      )}
      <div className={`app-shell ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`} style={{ flex: 1 }}>
      <aside className="sidebar" aria-hidden={sidebarCollapsed} inert={sidebarCollapsed}>
        <div className="sidebar-brand">
          <img className="brand-mark" src="/logo.svg" alt="" />
          <div>
            <div className="brand-title">hookrelay</div>
            <div className="brand-subtitle">Webhook Gateway</div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-xs sidebar-collapse-btn"
            onClick={() => setSidebarCollapsed(true)}
            aria-label="Collapse sidebar"
            title="Collapse sidebar"
          >
            <PanelLeftIcon size={15} />
          </button>
        </div>

        {currentUser && (currentUser.organization_name || currentUser.organization_slug || currentUser.organization_domain_id) && (
          <div style={{ padding: '0 12px 8px 12px' }}>
            <span
              style={{
                display: 'block',
                fontSize: '10px',
                textTransform: 'uppercase',
                letterSpacing: '0.06em',
                color: 'var(--text-muted)',
                fontWeight: 600,
                marginBottom: '4px',
              }}
            >
              Organization
            </span>
            {currentUser.memberships && currentUser.memberships.length > 1 && onSwitchOrganization && !currentUser.impersonation?.active ? (
              <select
                aria-label="Active organization"
                className="input"
                value={currentUser.organization_id || ''}
                onChange={(e) => onSwitchOrganization(e.target.value)}
                style={{ width: '100%', padding: '6px 8px', fontSize: '12.5px', fontWeight: 500 }}
              >
                {currentUser.memberships.map((m) => (
                  <option key={m.organization_id} value={m.organization_id}>
                    {m.organization_name} ({m.role})
                  </option>
                ))}
              </select>
            ) : (
              <div
                aria-label="Active organization"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '6px',
                  padding: '6px 8px',
                  fontSize: '12.5px',
                  fontWeight: 600,
                  color: 'var(--text-primary)',
                  background: 'var(--surface-raised, rgba(255, 255, 255, 0.03))',
                  border: '1px solid var(--border-color)',
                  borderRadius: '6px',
                  minWidth: 0,
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {currentUser.organization_name || currentUser.organization_slug || currentUser.organization_domain_id}
                </span>
                {currentUser.organization_domain_id && (
                  <code
                    className="mono"
                    title="Organization domain ID"
                    style={{
                      fontSize: '10.5px',
                      color: 'var(--text-muted)',
                      background: 'var(--hover-bg-muted)',
                      padding: '1px 5px',
                      borderRadius: '4px',
                      flexShrink: 0,
                    }}
                  >
                    {currentUser.organization_domain_id}
                  </code>
                )}
              </div>
            )}
          </div>
        )}

        {workspaces.length > 0 && onSwitchWorkspace && (
          <div
            style={{
              padding: '0 12px 10px 12px',
              borderBottom: '1px solid var(--border-color)',
              marginBottom: '6px',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                marginBottom: '4px',
              }}
            >
              <span
                style={{
                  fontSize: '10px',
                  textTransform: 'uppercase',
                  letterSpacing: '0.06em',
                  color: 'var(--text-muted)',
                  fontWeight: 600,
                }}
              >
                Workspace
              </span>
              {onOpenWorkspaces && (
                <button
                  type="button"
                  onClick={onOpenWorkspaces}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: 'var(--text-muted)',
                    fontSize: '10.5px',
                    cursor: 'pointer',
                    padding: 0,
                  }}
                >
                  Manage
                </button>
              )}
            </div>
            <select
              aria-label="Active workspace"
              className="input"
              value={activeWorkspaceSlug}
              onChange={(e) => onSwitchWorkspace(e.target.value)}
              style={{
                width: '100%',
                padding: '6px 8px',
                fontSize: '12.5px',
                fontWeight: 500,
              }}
            >
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.slug}>
                  {ws.name} ({ws.slug})
                </option>
              ))}
            </select>
          </div>
        )}

        <nav className="sidebar-nav" aria-label="Primary Navigation">
          {NAV_GROUPS.map((group) => {
            const isCollapsed = Boolean(collapsedGroups[group.label]);
            const hasActiveItem = group.items.some((item) => currentPage === item.id);
            return (
              <div key={group.label} className={`nav-group ${isCollapsed ? 'nav-group-collapsed' : ''}`}>
                <button
                  type="button"
                  className="nav-section-toggle"
                  onClick={() => toggleNavGroup(group.label)}
                  aria-expanded={!isCollapsed}
                >
                  <span className="nav-section-label-text">{group.label}</span>
                  {isCollapsed && hasActiveItem && (
                    <span className="nav-section-active-dot" aria-hidden="true" />
                  )}
                  <ChevronDownIcon
                    size={12}
                    className={`nav-section-chevron ${isCollapsed ? 'nav-section-chevron-collapsed' : ''}`}
                  />
                </button>
                {!isCollapsed && (
                  <div className="nav-group-items">
                    {group.items.map((item) => {
                      const Icon = item.icon;
                      const active = currentPage === item.id;
                      const showAlertDot = item.id === 'diagnostics' && isSystemDown;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => onNavigate(item.id)}
                          className={`nav-btn ${active ? 'nav-btn-active' : ''}`}
                          aria-current={active ? 'page' : undefined}
                        >
                          <Icon size={15} />
                          <span style={{ flex: 1, textAlign: 'left' }}>{item.label}</span>
                          {showAlertDot && (
                            <span
                              className="badge-dot"
                              style={{ background: 'var(--error-color)', flexShrink: 0 }}
                              title="Instance returning HTTP 503"
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
          {currentUser?.is_site_admin_org && (() => {
            const adminItems = ADMIN_NAV_ITEMS;
            const isCollapsed = Boolean(collapsedGroups['Administration']);
            const hasActiveItem = adminItems.some((item) => currentPage === item.id);
            return (
              <div className={`nav-group ${isCollapsed ? 'nav-group-collapsed' : ''}`}>
                <button
                  type="button"
                  className="nav-section-toggle"
                  onClick={() => toggleNavGroup('Administration')}
                  aria-expanded={!isCollapsed}
                >
                  <span className="nav-section-label-text">Administration</span>
                  {isCollapsed && hasActiveItem && (
                    <span className="nav-section-active-dot" aria-hidden="true" />
                  )}
                  <ChevronDownIcon
                    size={12}
                    className={`nav-section-chevron ${isCollapsed ? 'nav-section-chevron-collapsed' : ''}`}
                  />
                </button>
                {!isCollapsed && (
                  <div className="nav-group-items">
                    {adminItems.map((item) => {
                      const Icon = item.icon;
                      const active = currentPage === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => onNavigate(item.id)}
                          className={`nav-btn ${active ? 'nav-btn-active' : ''}`}
                          aria-current={active ? 'page' : undefined}
                        >
                          <Icon size={15} />
                          <span style={{ flex: 1, textAlign: 'left' }}>{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })()}
        </nav>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-heading">
            <button
              type="button"
              className="btn btn-ghost btn-xs sidebar-toggle-btn"
              onClick={() => setSidebarCollapsed((prev) => !prev)}
              aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              aria-expanded={!sidebarCollapsed}
              title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            >
              <PanelLeftIcon size={15} />
            </button>
            <div>
              <h1 className="topbar-title">{pageTitle}</h1>
              <p className="topbar-subtitle">{pageSubtitle}</p>
            </div>
          </div>
          <div className="topbar-actions">
            {sidebarCollapsed && currentUser && (currentUser.organization_name || currentUser.organization_domain_id) && (
              <span
                className="badge badge-neutral"
                title={`Active Organization${currentUser.organization_domain_id ? ` (${currentUser.organization_domain_id})` : ''}`}
                style={{ maxWidth: '220px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                <span>{currentUser.organization_name || currentUser.organization_slug}</span>
                {currentUser.organization_domain_id ? (
                  <code className="mono" style={{ opacity: 0.75, marginLeft: '4px' }}>
                    {currentUser.organization_domain_id}
                  </code>
                ) : null}
              </span>
            )}
            {timeRange && onTimeRangeChange && (
              <TimeRangePicker value={timeRange} onChange={onTimeRangeChange} />
            )}
            <ThemeSelector />
            {isSystemDown && (
              <button
                type="button"
                onClick={() => onNavigate('diagnostics')}
                className="badge badge-failed"
                style={{ cursor: 'pointer' }}
                title={systemStatus?.system?.reason || 'Instance returning 503 to load balancers'}
              >
                <span className="badge-dot" />
                {sysMode === 'shutting_down'
                  ? 'Shutting Down (503)'
                  : sysMode === 'draining'
                    ? 'Draining (503)'
                    : 'Unhealthy (503)'}
              </button>
            )}
            {lastRefreshedLabel && (
              <span
                className="mono"
                title={lastRefreshedAt ? `Last refreshed at ${new Date(lastRefreshedAt).toLocaleString()}` : undefined}
                style={{
                  display: 'inline-block',
                  width: '17ch',
                  textAlign: 'right',
                  fontVariantNumeric: 'tabular-nums',
                  fontSize: '11px',
                  color: 'var(--text-muted)',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                Updated {lastRefreshedLabel}
              </span>
            )}
            <div
              className={`topbar-feed-controls ${isLiveConnected ? 'is-connected' : 'is-disconnected'}`}
              role="group"
              aria-label="Live feed controls"
            >
              <button
                type="button"
                className="topbar-feed-btn"
                onClick={onTogglePause}
                aria-label={updatesPaused ? 'Resume live updates' : 'Pause live updates'}
                aria-pressed={updatesPaused}
                title={feedLabel}
              >
                {updatesPaused ? <PlayIcon size={12} /> : <PauseIcon size={12} />}
              </button>
              <span className="topbar-feed-divider" aria-hidden="true" />
              <button
                type="button"
                className="topbar-feed-btn"
                onClick={onManualRefresh}
                aria-label="Refresh data"
                title={isLiveConnected ? 'Live · 5s batch — Refresh now' : 'Refresh data'}
              >
                <RefreshIcon size={12} />
              </button>
            </div>

            <div ref={userMenuRef} className="user-menu">
              <button
                type="button"
                className="input user-menu-trigger"
                aria-haspopup="menu"
                aria-expanded={userMenuOpen}
                aria-label={authEnabled && currentUser ? 'User menu' : 'Settings menu'}
                onClick={() => setUserMenuOpen((prev) => !prev)}
              >
                {authEnabled && currentUser ? (
                  <>
                    <span className="user-menu-name">{currentUser.display_name || currentUser.username}</span>
                    <ChevronDownIcon size={13} />
                  </>
                ) : (
                  <>
                    <SettingsIcon size={13} />
                    <span>Menu</span>
                    <ChevronDownIcon size={13} />
                  </>
                )}
              </button>

              {userMenuOpen && (
                <div className="user-menu-dropdown" role="menu">
                  {authEnabled && currentUser && (
                    <div className="user-menu-header">
                      <div className="user-menu-header-top">
                        <span className="user-menu-header-name">
                          {currentUser.display_name || currentUser.username}
                        </span>
                        <span
                          className={`badge ${currentUser.role === 'admin' ? 'badge-accent' : 'badge-neutral'}`}
                          style={{ fontSize: '10px', padding: '0 6px', flexShrink: 0 }}
                        >
                          {currentUser.is_env_admin ? 'env admin' : currentUser.role}
                        </span>
                      </div>
                      {currentUser.display_name && currentUser.username && (
                        <div className="user-menu-header-sub">{currentUser.username}</div>
                      )}
                      {(currentUser.organization_name || currentUser.organization_domain_id) && (
                        <div className="user-menu-header-org">
                          <span>{currentUser.organization_name || currentUser.organization_slug}</span>
                          {currentUser.organization_domain_id && (
                            <code className="mono">{currentUser.organization_domain_id}</code>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  <button
                    type="button"
                    role="menuitem"
                    className={`theme-dropdown-option ${currentPage === 'settings' ? 'theme-dropdown-option-active' : ''}`}
                    onClick={() => {
                      setUserMenuOpen(false);
                      onNavigate('settings');
                    }}
                  >
                    <span className="theme-dropdown-option-label">
                      <SettingsIcon size={13} />
                      <span>Settings</span>
                    </span>
                  </button>

                  {canAccessPlatformSettings && (
                    <>
                      <div className="user-menu-divider" />
                      <button
                        type="button"
                        role="menuitem"
                        className={`theme-dropdown-option ${currentPage === 'platform' ? 'theme-dropdown-option-active' : ''}`}
                        onClick={() => {
                          setUserMenuOpen(false);
                          onNavigate('platform');
                        }}
                      >
                        <span className="theme-dropdown-option-label">
                          <SlidersIcon size={13} />
                          <span>Platform Settings</span>
                        </span>
                      </button>
                    </>
                  )}

                  {authEnabled && onLogout && (
                    <>
                      <div className="user-menu-divider" />
                      <button
                        type="button"
                        role="menuitem"
                        className="theme-dropdown-option"
                        onClick={() => {
                          setUserMenuOpen(false);
                          onLogout();
                        }}
                      >
                        <span>Sign out</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </header>

        <main className="page-content">
          {currentUser?.must_change_password && (
            <div className="banner banner-warning">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangleIcon size={15} />
                <span>
                  <strong>Password change required:</strong> Please update your temporary password.
                </span>
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={onOpenAccount}
              >
                Change Password
              </button>
            </div>
          )}
          {sysMode === 'draining' && currentPage !== 'diagnostics' && (
            <div className="banner banner-error">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangleIcon size={15} />
                <span>
                  <strong>Instance is in draining mode (HTTP 503).</strong> Load balancers will stop routing new webhooks here.
                  {systemStatus?.system?.reason ? ` Reason: ${systemStatus.system.reason}` : ''}
                </span>
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => onNavigate('diagnostics')}
              >
                Manage
              </button>
            </div>
          )}
          {systemStatus?.checks?.spool?.warning && currentPage !== 'diagnostics' && (
            <div className="banner banner-warning">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangleIcon size={15} />
                <span>
                  <strong>Disk spool warning:</strong>{' '}
                  {Array.isArray(systemStatus.checks.spool.warning_reasons) &&
                  systemStatus.checks.spool.warning_reasons.length > 0
                    ? systemStatus.checks.spool.warning_reasons.join(' ')
                    : `Spool attention required (pending: ${Number(systemStatus.checks.spool.pending_files ?? 0).toLocaleString()}${systemStatus.checks.spool.counts_approximate ? '+' : ''}, rejected: ${Number(systemStatus.checks.spool.rejected_files ?? 0).toLocaleString()}${systemStatus.checks.spool.counts_approximate ? '+' : ''}, recycle bin: ${Number(systemStatus.checks.spool.recycle_bin_files ?? 0).toLocaleString()}${systemStatus.checks.spool.counts_approximate ? '+' : ''}).`}
                </span>
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => onNavigate('diagnostics')}
              >
                Inspect Spool
              </button>
            </div>
          )}
          {children}
        </main>
      </div>
      </div>
    </div>
  );
}
