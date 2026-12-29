import { EventEmitter } from 'node:events';

export type SystemMode = 'up' | 'draining' | 'recovery' | 'shutting_down';

export interface SystemStateSnapshot {
  mode: SystemMode;
  accepting_traffic: boolean;
  recovery_mode: boolean;
  reason: string | null;
  updated_at: string | null;
  started_at: string;
}

export const systemStateEvents = new EventEmitter();

class SystemStateManager {
  private mode: SystemMode = 'up';
  private reason: string | null = null;
  private updatedAt: string | null = null;
  private startedAt: string = new Date().toISOString();

  getState(): SystemStateSnapshot {
    return {
      mode: this.mode,
      accepting_traffic: this.mode === 'up',
      recovery_mode: this.mode === 'recovery',
      reason: this.reason,
      updated_at: this.updatedAt,
      started_at: this.startedAt,
    };
  }

  isReady(): boolean {
    return this.mode === 'up';
  }

  isDraining(): boolean {
    return this.mode === 'draining' || this.mode === 'shutting_down';
  }

  isRecovery(): boolean {
    return this.mode === 'recovery';
  }

  private emitChange(previous: SystemMode): void {
    if (this.mode !== previous) {
      systemStateEvents.emit('mode:changed', this.getState(), previous);
    }
  }

  markDraining(reason?: string | null): SystemStateSnapshot {
    // Once shutting down, never revert back to draining.
    if (this.mode === 'shutting_down') {
      return this.getState();
    }
    const previous = this.mode;
    this.mode = 'draining';
    const trimmed = reason?.trim();
    this.reason = trimmed ? trimmed : 'Manual drain requested';
    this.updatedAt = new Date().toISOString();
    this.emitChange(previous);
    return this.getState();
  }

  markRecovery(reason?: string | null): SystemStateSnapshot {
    // Once shutting down, never revert back to recovery.
    if (this.mode === 'shutting_down') {
      return this.getState();
    }
    const previous = this.mode;
    this.mode = 'recovery';
    const trimmed = reason?.trim();
    this.reason = trimmed ? trimmed : 'Recovery mode enabled';
    this.updatedAt = new Date().toISOString();
    this.emitChange(previous);
    return this.getState();
  }

  markUp(): SystemStateSnapshot {
    // Once shutting down, refusing to re-open traffic.
    if (this.mode === 'shutting_down') {
      return this.getState();
    }
    const previous = this.mode;
    this.mode = 'up';
    this.reason = null;
    this.updatedAt = new Date().toISOString();
    this.emitChange(previous);
    return this.getState();
  }

  markShuttingDown(reason?: string | null): SystemStateSnapshot {
    const previous = this.mode;
    this.mode = 'shutting_down';
    const trimmed = reason?.trim();
    this.reason = trimmed ? trimmed : 'Graceful shutdown in progress';
    this.updatedAt = new Date().toISOString();
    this.emitChange(previous);
    return this.getState();
  }

  reset(): void {
    const previous = this.mode;
    this.mode = 'up';
    this.reason = null;
    this.updatedAt = null;
    this.startedAt = new Date().toISOString();
    this.emitChange(previous);
  }
}

export const systemState = new SystemStateManager();
