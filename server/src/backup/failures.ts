import fs from 'fs';
import path from 'path';
import { BackupKind } from './manifest';
import { logger } from '../utils/logger';

export interface BackupFailure {
  // When the attempt started, which is also the timestamp its archive would
  // have carried in its filename had it succeeded.
  at: string;
  kind: BackupKind;
  error: string;
}

export interface BackupFailureLog {
  // The failure an admin still needs to know about: set by every failed
  // attempt and cleared by the next successful one, of any kind.
  lastFailure: BackupFailure | null;
  // Every recent failed attempt, newest first, so the backups list can show
  // where an archive is missing rather than quietly skipping over the gap.
  history: BackupFailure[];
}

// Kept beside the archives rather than in `app_settings`: the database travels
// inside every archive, so a restore would otherwise bring back whatever
// failure was current when that archive was taken, and `app_settings` is
// readable by every logged-in user through the settings API.
const FAILURE_LOG_FILENAME = 'backup-failures.json';

// Failures are kept for a month, and no more than this many of them, which
// with the scheduled retry limit is still a week or more of a backup failing
// on every attempt.
const MAX_HISTORY = 60;
const HISTORY_DAYS = 30;

const ERROR_DESCRIPTIONS: Record<string, string> = {
  ENOSPC: 'No space left on device',
  EDQUOT: 'Disk quota exceeded',
  EIO: 'Input/output error',
  EROFS: 'Read-only file system',
  EACCES: 'Permission denied',
  EPERM: 'Operation not permitted',
  EMFILE: 'Too many open files',
  ENOMEM: 'Out of memory',
};

const MAX_ERROR_LENGTH = 200;

/**
 * A short, readable reason for a failed backup. Filesystem errors are named by
 * their code, since Node's own message for them carries the syscall and a full
 * path (`ENOSPC: no space left on device, write`), which is noise on a banner.
 */
export function describeBackupError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code && ERROR_DESCRIPTIONS[code]) return ERROR_DESCRIPTIONS[code];
  const message = err instanceof Error ? err.message : String(err);
  const firstLine = message.split('\n')[0].trim() || 'Unknown error';
  return firstLine.length > MAX_ERROR_LENGTH ? `${firstLine.slice(0, MAX_ERROR_LENGTH - 1)}…` : firstLine;
}

export function failureLogPath(backupsDir: string): string {
  return path.join(backupsDir, FAILURE_LOG_FILENAME);
}

export function readFailureLog(backupsDir: string): BackupFailureLog {
  try {
    const parsed = JSON.parse(fs.readFileSync(failureLogPath(backupsDir), 'utf-8')) as Partial<BackupFailureLog>;
    return {
      lastFailure: parsed.lastFailure ?? null,
      history: Array.isArray(parsed.history) ? parsed.history : [],
    };
  } catch {
    return { lastFailure: null, history: [] };
  }
}

/**
 * Best effort: this is most likely to be called when the disk is full, and a
 * failure to persist the log must never mask the backup failure being logged.
 * The coordinator keeps its own copy in memory, so the banner and the retry
 * limit still hold until the next restart even if this write is lost.
 */
export function writeFailureLog(backupsDir: string, log: BackupFailureLog): void {
  const target = failureLogPath(backupsDir);
  const temp = `${target}.tmp`;
  try {
    fs.mkdirSync(backupsDir, { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(log, null, 2));
    fs.renameSync(temp, target);
  } catch (err) {
    logger.error('Could not save the backup failure log:', err);
    fs.rmSync(temp, { force: true });
  }
}

function recent(history: BackupFailure[], now: Date): BackupFailure[] {
  const cutoff = now.getTime() - HISTORY_DAYS * 24 * 60 * 60 * 1000;
  return history.filter((f) => new Date(f.at).getTime() >= cutoff).slice(0, MAX_HISTORY);
}

export function withFailure(log: BackupFailureLog, failure: BackupFailure, now: Date): BackupFailureLog {
  return { lastFailure: failure, history: recent([failure, ...log.history], now) };
}

/** A successful backup clears the current failure, but not the history. */
export function withSuccess(log: BackupFailureLog, now: Date): BackupFailureLog {
  return { lastFailure: null, history: recent(log.history, now) };
}
