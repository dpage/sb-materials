import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import * as tar from 'tar';
import { BACKUP_FORMAT_VERSION, BackupKind, BackupManifest } from './manifest';
import { config } from '../config';
import { DB_SCHEMA_VERSION } from '../db/schema';
import { logger } from '../utils/logger';

const FILENAME_RE = /^sb-materials-(scheduled|manual|pre-restore)-(\d{8})-(\d{6})\.tar\.gz$/;

/**
 * True if `filename` is the name of a real archive, as opposed to anything else
 * that might be sitting in the backups directory: a `.building-*` staging
 * directory mid-creation, a `.manifest.json` sidecar, or a stray file somebody
 * dropped there by hand. Callers that resolve a user-supplied name against the
 * directory listing use this so that only genuine archives can ever be reached.
 */
export function isArchiveFilename(filename: string): boolean {
  return FILENAME_RE.test(filename);
}

/**
 * The sidecar holding a copy of an archive's manifest, written next to the
 * archive at creation time. Listing the backups page reads these rather than
 * decompressing every archive to recover a few hundred bytes of JSON from the
 * first tar member: `tar.list` streams the whole gzip stream to EOF regardless
 * of the filter, so with a fortnight of retained archives on disk a single list
 * request would otherwise read several gigabytes and evict the page cache.
 */
export function manifestSidecarPath(archivePath: string): string {
  return `${archivePath}.manifest.json`;
}

export function computeSchemaFingerprint(db: Database.Database): Record<string, string[]> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];

  const fingerprint: Record<string, string[]> = {};
  for (const { name } of tables) {
    const columns = db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[];
    fingerprint[name] = columns.map((c) => c.name).sort();
  }
  return fingerprint;
}

export function archiveFilename(kind: BackupKind, date: Date): string {
  const iso = date.toISOString();
  const stamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return `sb-materials-${kind}-${stamp}.tar.gz`;
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export async function createArchive(params: {
  db: Database.Database;
  backupsDir: string;
  uploadsDir: string;
  kind: BackupKind;
  now?: Date;
}): Promise<{ filename: string; path: string; manifest: BackupManifest }> {
  const { db, backupsDir, uploadsDir, kind } = params;
  const now = params.now ?? new Date();
  fs.mkdirSync(backupsDir, { recursive: true });

  const stagingRoot = fs.mkdtempSync(path.join(backupsDir, '.building-'));
  try {
    const dbStagingPath = path.join(stagingRoot, 'sb-materials.db');
    await db.backup(dbStagingPath);

    const uploadsStagingPath = path.join(stagingRoot, 'uploads');
    if (fs.existsSync(uploadsDir)) {
      fs.cpSync(uploadsDir, uploadsStagingPath, { recursive: true });
    } else {
      fs.mkdirSync(uploadsStagingPath, { recursive: true });
    }

    const reportCount = (db.prepare('SELECT COUNT(*) as n FROM reports').get() as { n: number }).n;
    const photoCount = (db.prepare('SELECT COUNT(*) as n FROM report_photos').get() as { n: number }).n;
    const collectionNoteCount = (db.prepare('SELECT COUNT(*) as n FROM collection_notes').get() as { n: number }).n;

    const manifest: BackupManifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      appVersion: config.appVersion,
      createdAt: now.toISOString(),
      kind,
      dbSchemaVersion: DB_SCHEMA_VERSION,
      schemaFingerprint: computeSchemaFingerprint(db),
      reportCount,
      photoCount,
      collectionNoteCount,
      dbSha256: sha256File(dbStagingPath),
    };
    fs.writeFileSync(path.join(stagingRoot, 'manifest.json'), JSON.stringify(manifest, null, 2));

    const filename = archiveFilename(kind, now);
    const destPath = path.join(backupsDir, filename);
    try {
      await tar.create({ gzip: true, file: destPath, cwd: stagingRoot }, [
        'manifest.json',
        'sb-materials.db',
        'uploads',
      ]);

      // Written from the in-memory manifest rather than read back out of the tar,
      // and written after the archive itself so that a sidecar always implies a
      // complete archive rather than the other way round.
      fs.writeFileSync(manifestSidecarPath(destPath), JSON.stringify(manifest, null, 2));
    } catch (err) {
      // A half-written archive has a perfectly good archive filename, so left
      // behind it would be listed, offered for restore, and counted towards
      // retention, pushing out genuine archives in its place.
      removeArchive(destPath);
      throw err;
    }

    return { filename, path: destPath, manifest };
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
}

/**
 * Remove an archive and its sidecar, as cleanup after a failure: a removal
 * that itself fails is logged rather than thrown, so that it can never hide
 * the error that made the cleanup necessary.
 */
function removeArchive(archivePath: string): void {
  for (const target of [archivePath, manifestSidecarPath(archivePath)]) {
    try {
      fs.rmSync(target, { force: true });
    } catch (err) {
      logger.error(`Could not remove ${target} after a failed backup:`, err);
    }
  }
}

/**
 * Remove whatever an interrupted or failed backup left behind: `.building-*`
 * staging directories, and archives with no manifest sidecar. The sidecar is
 * written only once its archive is complete, and has been since the first
 * release that could create archives at all, so an archive without one is
 * always a partial one. Run at startup, before anything can be creating an
 * archive.
 */
export function sweepIncompleteBackups(backupsDir: string): string[] {
  if (!fs.existsSync(backupsDir)) return [];

  const removed: string[] = [];
  for (const filename of fs.readdirSync(backupsDir)) {
    const target = path.join(backupsDir, filename);
    if (filename.startsWith('.building-')) {
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(filename);
    } else if (FILENAME_RE.test(filename) && !fs.existsSync(manifestSidecarPath(target))) {
      fs.rmSync(target, { force: true });
      removed.push(filename);
    }
  }
  return removed;
}

export interface ArchiveListing {
  filename: string;
  kind: BackupKind;
  createdAt: string;
  sizeBytes: number;
  reportCount: number | null;
  photoCount: number | null;
  collectionNoteCount: number | null;
}

/**
 * Read an archive's manifest from its sidecar. A missing or unreadable sidecar
 * is not an error: the listing simply degrades to unknown counts, exactly as it
 * already does for an archive whose contents cannot be read.
 */
function readManifestSidecar(archivePath: string): BackupManifest | null {
  try {
    return JSON.parse(fs.readFileSync(manifestSidecarPath(archivePath), 'utf-8')) as BackupManifest;
  } catch {
    return null;
  }
}

export function listArchives(backupsDir: string): ArchiveListing[] {
  if (!fs.existsSync(backupsDir)) return [];

  const out: ArchiveListing[] = [];
  for (const filename of fs.readdirSync(backupsDir)) {
    const match = filename.match(FILENAME_RE);
    if (!match) continue;
    const [, kind, ymd, hms] = match;
    const createdAt = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}T${hms.slice(0, 2)}:${hms.slice(2, 4)}:${hms.slice(4, 6)}Z`;
    const archivePath = path.join(backupsDir, filename);
    const stat = fs.statSync(archivePath);
    const manifest = readManifestSidecar(archivePath);

    out.push({
      filename,
      kind: kind as BackupKind,
      createdAt,
      sizeBytes: stat.size,
      reportCount: manifest?.reportCount ?? null,
      photoCount: manifest?.photoCount ?? null,
      collectionNoteCount: manifest?.collectionNoteCount ?? null,
    });
  }

  out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return out;
}

export function pruneRetention(backupsDir: string, keep: number): string[] {
  const removed: string[] = [];

  const all = fs
    .readdirSync(backupsDir)
    .map((filename) => {
      const match = filename.match(FILENAME_RE);
      if (!match) return null;
      const [, kind, ymd, hms] = match;
      return { filename, kind: kind as BackupKind, sortKey: `${ymd}${hms}` };
    })
    .filter((x): x is { filename: string; kind: BackupKind; sortKey: string } => x !== null)
    .sort((a, b) => (a.sortKey < b.sortKey ? 1 : a.sortKey > b.sortKey ? -1 : 0));

  const pruneGroup = (group: typeof all, limit: number) => {
    for (const archive of group.slice(limit)) {
      const archivePath = path.join(backupsDir, archive.filename);
      fs.unlinkSync(archivePath);
      // The sidecar goes with the archive it describes, or the backups directory
      // slowly fills up with orphaned manifests for archives that no longer exist.
      fs.rmSync(manifestSidecarPath(archivePath), { force: true });
      removed.push(archive.filename);
    }
  };

  pruneGroup(
    all.filter((a) => a.kind !== 'pre-restore'),
    keep,
  );
  pruneGroup(
    all.filter((a) => a.kind === 'pre-restore'),
    3,
  );

  return removed;
}
