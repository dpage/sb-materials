import Database from 'better-sqlite3';
import { getSetting, setSetting } from '../utils/settings';
import { createArchive, pruneRetention } from './archive';
import { BackupKind, BackupManifest } from './manifest';
import {
  BackupFailureLog,
  describeBackupError,
  readFailureLog,
  withFailure,
  withSuccess,
  writeFailureLog,
} from './failures';

export const BACKUP_ENABLED_SETTING = 'backup.enabled';
export const BACKUP_HOUR_SETTING = 'backup.hour';
export const BACKUP_KEEP_SETTING = 'backup.keep';
export const BACKUP_LAST_RUN_SETTING = 'backup.last_run';

export const DEFAULT_BACKUP_HOUR = 2;
export const DEFAULT_BACKUP_KEEP = 14;

/**
 * How long to wait before each retry of a failed scheduled backup, after which
 * it gives up until the next day's scheduled hour. Every attempt copies the
 * whole uploads directory to staging, several gigabytes, so retrying on every
 * five-minute tick turns a full disk into hundreds of large, doomed copies a
 * day. Three retries spread over about four hours still ride out something
 * transient (another job briefly filling the disk, say), and anything that
 * outlasts them needs a person, whom the failure banner has already told.
 * "Take backup now" is never limited by this.
 */
export const SCHEDULED_RETRY_DELAYS_MINUTES = [15, 60, 180];

/**
 * Read a whole-number setting, falling back to the default for anything that is
 * not one. The API validates both of these on the way in, so this is defence in
 * depth against a hand-edited or corrupted `app_settings` row: a NaN retention
 * count would reach `pruneRetention`'s `group.slice()` and behave as `slice(0)`,
 * deleting every scheduled and manual archive, and a NaN hour would silently
 * stop scheduled backups happening at all.
 */
function readIntSetting(db: Database.Database, key: string, fallback: number): number {
  const parsed = parseInt(getSetting(db, key, String(fallback)), 10);
  return Number.isInteger(parsed) ? parsed : fallback;
}

function dueTimeToday(hour: number, now: Date): Date {
  const due = new Date(now);
  due.setUTCHours(hour, 0, 0, 0);
  return due;
}

export function isBackupDue(lastRunIso: string | null, hour: number, now: Date): boolean {
  const due = dueTimeToday(hour, now);
  if (now < due) return false;
  if (!lastRunIso) return true;
  return new Date(lastRunIso) < due;
}

export class BackupCoordinator {
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;
  private failureLog: BackupFailureLog;

  constructor(
    private db: Database.Database,
    private backupsDir: string,
    private uploadsDir: string,
  ) {
    this.failureLog = readFailureLog(backupsDir);
  }

  getFailureLog(): BackupFailureLog {
    return this.failureLog;
  }

  async takeBackupNow(kind: BackupKind): Promise<{ filename: string; path: string; manifest: BackupManifest }> {
    return this.enqueue(() => this.run(kind));
  }

  async tick(now: Date = new Date()): Promise<void> {
    if (this.busy) return;

    const enabled = getSetting(this.db, BACKUP_ENABLED_SETTING, 'true') === 'true';
    if (!enabled) return;

    const hour = readIntSetting(this.db, BACKUP_HOUR_SETTING, DEFAULT_BACKUP_HOUR);
    const lastRun = getSetting(this.db, BACKUP_LAST_RUN_SETTING, '');
    if (!isBackupDue(lastRun || null, hour, now)) return;
    if (!this.scheduledRetryAllowed(hour, now)) return;

    await this.enqueue(async () => {
      await this.run('scheduled', now);
      setSetting(this.db, BACKUP_LAST_RUN_SETTING, now.toISOString());
    });
  }

  /**
   * Whether a scheduled backup that is due may be attempted now, given how many
   * scheduled attempts have already failed since today's scheduled hour.
   */
  private scheduledRetryAllowed(hour: number, now: Date): boolean {
    const due = dueTimeToday(hour, now).getTime();
    const failedToday = this.failureLog.history.filter(
      (f) => f.kind === 'scheduled' && new Date(f.at).getTime() >= due,
    );
    if (failedToday.length === 0) return true;
    if (failedToday.length > SCHEDULED_RETRY_DELAYS_MINUTES.length) return false;

    // History is newest first.
    const lastAttempt = new Date(failedToday[0].at).getTime();
    const wait = SCHEDULED_RETRY_DELAYS_MINUTES[failedToday.length - 1] * 60 * 1000;
    return now.getTime() >= lastAttempt + wait;
  }

  private async run(kind: BackupKind, now: Date = new Date()) {
    let result;
    try {
      result = await createArchive({
        db: this.db,
        backupsDir: this.backupsDir,
        uploadsDir: this.uploadsDir,
        kind,
        now,
      });
    } catch (err) {
      this.failureLog = withFailure(
        this.failureLog,
        { at: now.toISOString(), kind, error: describeBackupError(err) },
        now,
      );
      writeFailureLog(this.backupsDir, this.failureLog);
      throw err;
    }

    const keep = readIntSetting(this.db, BACKUP_KEEP_SETTING, DEFAULT_BACKUP_KEEP);
    pruneRetention(this.backupsDir, keep);

    const before = this.failureLog;
    this.failureLog = withSuccess(before, now);
    // Nothing to write on the usual run of successes, which keeps the file from
    // appearing at all on an installation whose backups have never failed.
    if (before.lastFailure !== null || before.history.length !== this.failureLog.history.length) {
      writeFailureLog(this.backupsDir, this.failureLog);
    }
    return result;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    this.busy = true;
    const result = this.queue.then(fn);
    this.queue = result.then(
      () => {
        this.busy = false;
      },
      () => {
        this.busy = false;
      },
    );
    return result;
  }
}
