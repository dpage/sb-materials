import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createSchema } from '../db/schema';
import { seedData } from '../db/seed';
import { getSetting, setSetting } from '../utils/settings';
import {
  isBackupDue,
  BackupCoordinator,
  BACKUP_LAST_RUN_SETTING,
  BACKUP_ENABLED_SETTING,
  BACKUP_HOUR_SETTING,
  SCHEDULED_RETRY_DELAYS_MINUTES,
} from '../backup/scheduler';
import { listArchives } from '../backup/archive';
import { failureLogPath } from '../backup/failures';

function failCopies() {
  return vi.spyOn(fs, 'cpSync').mockImplementation(() => {
    throw Object.assign(new Error('ENOSPC: no space left on device, copyfile'), { code: 'ENOSPC' });
  });
}

describe('isBackupDue', () => {
  it('is due when now is past the hour and there is no last run', () => {
    expect(isBackupDue(null, 2, new Date('2026-08-13T03:00:00Z'))).toBe(true);
  });

  it('is not due before the scheduled hour', () => {
    expect(isBackupDue(null, 2, new Date('2026-08-13T01:00:00Z'))).toBe(false);
  });

  it("is not due again the same day once last run is after today's due-time", () => {
    expect(isBackupDue('2026-08-13T02:05:00Z', 2, new Date('2026-08-13T03:00:00Z'))).toBe(false);
  });

  it("is due again the next day even if last run was after yesterday's due-time", () => {
    expect(isBackupDue('2026-08-13T02:05:00Z', 2, new Date('2026-08-14T03:00:00Z'))).toBe(true);
  });

  it('is due shortly after boot when the box was off overnight and missed its window', () => {
    expect(isBackupDue('2026-08-11T02:05:00Z', 2, new Date('2026-08-13T09:00:00Z'))).toBe(true);
  });
});

describe('BackupCoordinator', () => {
  let db: Database.Database;
  let tmpDir: string;
  let backupsDir: string;
  let uploadsDir: string;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('journal_mode = WAL');
    createSchema(db);
    seedData(db);

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-scheduler-test-'));
    backupsDir = path.join(tmpDir, 'backups');
    uploadsDir = path.join(tmpDir, 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('takeBackupNow creates an archive and prunes retention', async () => {
    setSetting(db, 'backup.keep', '1');
    const coordinator = new BackupCoordinator(db, backupsDir, uploadsDir);

    await coordinator.takeBackupNow('manual');
    await coordinator.takeBackupNow('manual');

    const listing = await listArchives(backupsDir);
    expect(listing).toHaveLength(1);
  });

  it('tick takes a scheduled backup and records last_run when due', async () => {
    setSetting(db, BACKUP_HOUR_SETTING, '2');
    const coordinator = new BackupCoordinator(db, backupsDir, uploadsDir);

    await coordinator.tick(new Date('2026-08-13T03:00:00Z'));

    const listing = await listArchives(backupsDir);
    expect(listing).toHaveLength(1);
    expect(listing[0].kind).toBe('scheduled');
    expect(getSetting(db, BACKUP_LAST_RUN_SETTING, '')).toBe('2026-08-13T03:00:00.000Z');
  });

  it('tick does nothing when backups are disabled', async () => {
    setSetting(db, BACKUP_ENABLED_SETTING, 'false');
    setSetting(db, BACKUP_HOUR_SETTING, '2');
    const coordinator = new BackupCoordinator(db, backupsDir, uploadsDir);

    await coordinator.tick(new Date('2026-08-13T03:00:00Z'));

    expect(await listArchives(backupsDir)).toHaveLength(0);
  });

  it('tick does nothing when not yet due', async () => {
    setSetting(db, BACKUP_HOUR_SETTING, '2');
    const coordinator = new BackupCoordinator(db, backupsDir, uploadsDir);

    await coordinator.tick(new Date('2026-08-13T01:00:00Z'));

    expect(await listArchives(backupsDir)).toHaveLength(0);
  });

  it('serialises a manual backup against a concurrent scheduled tick so only one runs at a time', async () => {
    setSetting(db, BACKUP_HOUR_SETTING, '2');
    const coordinator = new BackupCoordinator(db, backupsDir, uploadsDir);

    const [manual] = await Promise.all([
      coordinator.takeBackupNow('manual'),
      coordinator.tick(new Date('2026-08-13T03:00:00Z')),
    ]);

    expect(manual.filename).toContain('manual');
    const listing = await listArchives(backupsDir);
    expect(listing.length).toBeGreaterThanOrEqual(1);
    expect(listing.length).toBeLessThanOrEqual(2);
  });

  it('records a failed backup, persists it, and clears it on the next success', async () => {
    const coordinator = new BackupCoordinator(db, backupsDir, uploadsDir);
    const cpSync = failCopies();

    await expect(coordinator.takeBackupNow('manual')).rejects.toThrow('ENOSPC');

    const failure = coordinator.getFailureLog().lastFailure;
    expect(failure).toMatchObject({ kind: 'manual', error: 'No space left on device' });
    // Persisted, so a restart still shows it and still honours the retry limit.
    expect(new BackupCoordinator(db, backupsDir, uploadsDir).getFailureLog().lastFailure).toEqual(failure);

    cpSync.mockRestore();
    await coordinator.takeBackupNow('manual');

    expect(coordinator.getFailureLog().lastFailure).toBeNull();
    expect(coordinator.getFailureLog().history).toEqual([failure]);
    const persisted = JSON.parse(fs.readFileSync(failureLogPath(backupsDir), 'utf-8'));
    expect(persisted.lastFailure).toBeNull();
  });

  it('retries a failing scheduled backup on a back-off, then gives up until the next day', async () => {
    setSetting(db, BACKUP_HOUR_SETTING, '2');
    const coordinator = new BackupCoordinator(db, backupsDir, uploadsDir);
    const cpSync = failCopies();
    const attempts = () => cpSync.mock.calls.length;
    const at = (iso: string) => coordinator.tick(new Date(iso)).catch(() => undefined);

    expect(SCHEDULED_RETRY_DELAYS_MINUTES).toEqual([15, 60, 180]);

    await at('2026-08-13T02:00:00Z');
    expect(attempts()).toBe(1);
    await at('2026-08-13T02:05:00Z');
    await at('2026-08-13T02:10:00Z');
    expect(attempts()).toBe(1);

    await at('2026-08-13T02:15:00Z');
    expect(attempts()).toBe(2);
    await at('2026-08-13T03:10:00Z');
    expect(attempts()).toBe(2);

    await at('2026-08-13T03:15:00Z');
    expect(attempts()).toBe(3);
    await at('2026-08-13T06:15:00Z');
    expect(attempts()).toBe(4);

    // Out of retries: nothing more today, however many ticks go by.
    for (let hour = 7; hour < 24; hour++) {
      await at(`2026-08-13T${String(hour).padStart(2, '0')}:00:00Z`);
    }
    expect(attempts()).toBe(4);
    expect(getSetting(db, BACKUP_LAST_RUN_SETTING, '')).toBe('');

    // A fresh day starts a fresh set of attempts, and a success records the run.
    cpSync.mockRestore();
    await at('2026-08-14T02:00:00Z');
    expect(getSetting(db, BACKUP_LAST_RUN_SETTING, '')).toBe('2026-08-14T02:00:00.000Z');
    expect(coordinator.getFailureLog().lastFailure).toBeNull();
  });

  it('does not let failed manual backups use up the scheduled retries', async () => {
    // Midnight, so that the manual attempts below, taken at the real time,
    // always fall after today's scheduled hour.
    setSetting(db, BACKUP_HOUR_SETTING, '0');
    const coordinator = new BackupCoordinator(db, backupsDir, uploadsDir);
    const cpSync = failCopies();
    for (let i = 0; i < 5; i++) {
      await coordinator.takeBackupNow('manual').catch(() => undefined);
    }
    cpSync.mockRestore();

    await coordinator.tick(new Date());

    expect(await listArchives(backupsDir)).toHaveLength(1);
  });
});
