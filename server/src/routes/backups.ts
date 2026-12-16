import { Router } from 'express';
import Database from 'better-sqlite3';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { Request, Response } from 'express';
import { requireSuperuser } from '../middleware/auth';
import { recordAudit } from '../utils/audit';
import { listArchives, isArchiveFilename, manifestSidecarPath } from '../backup/archive';
import {
  validateArchive,
  stageArchive,
  restorePaths,
  writeMarker,
  createScratchDir,
  RestoreValidationError,
} from '../backup/restore';
import { BackupCoordinator } from '../backup/scheduler';
import { describeBackupError } from '../backup/failures';
import { DB_SCHEMA_VERSION } from '../db/schema';
import { logger } from '../utils/logger';

export interface BackupRouteDeps {
  dataDir: string;
  backupsDir: string;
  uploadsDir: string;
  coordinator: BackupCoordinator;
  closeAndRestart: () => void;
}

/**
 * Match a user-supplied name against the actual directory listing, which closes
 * off directory traversal by construction rather than by sanitising the string.
 * The listing is filtered to genuine archive filenames first: the backups
 * directory also holds `.building-*` staging directories whilst an archive is
 * being created, and `.manifest.json` sidecars alongside the finished ones,
 * none of which should ever be reachable as `:file` (deleting a staging
 * directory mid-creation would take `fs.unlinkSync` to a directory, for one).
 */
function resolveArchive(backupsDir: string, requested: string): string | null {
  if (!isArchiveFilename(requested)) return null;
  const listing = fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir) : [];
  return listing.find((name) => name === requested) ?? null;
}

/**
 * Wrap an async route handler so a rejected promise can never escape uncaught.
 * Express 4 does not await handlers or catch their rejections, so without this
 * any unexpected error (as opposed to one already turned into a response) would
 * become an unhandled rejection and, on Node's current default behaviour, take
 * the whole process down for every user rather than just failing the one
 * request.
 */
function asyncRoute<P extends Record<string, string> = Record<string, never>>(
  handler: (req: Request<P>, res: Response) => Promise<void>,
) {
  return async (req: Request<P>, res: Response): Promise<void> => {
    try {
      await handler(req, res);
    } catch (err) {
      logger.error('Unexpected error in backups route:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Unexpected error' });
      }
    }
  };
}

export function backupRoutes(db: Database.Database, deps: BackupRouteDeps): Router {
  const router = Router();
  router.use(requireSuperuser);

  const scratchRoot = restorePaths(deps.dataDir).scratchDir;

  // Uploaded archives land under DATA_DIR rather than in the system temporary
  // directory: they are as large as the whole photo tree, and a unit running
  // with `PrivateTmp=yes` would be writing them into a tmpfs sized against RAM.
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        try {
          fs.mkdirSync(scratchRoot, { recursive: true });
          cb(null, scratchRoot);
        } catch (err) {
          cb(err as Error, scratchRoot);
        }
      },
      filename: (_req, _file, cb) => cb(null, `upload-${Date.now()}-${Math.round(Math.random() * 1e9)}.tar.gz`),
    }),
  });

  router.get('/', (_req, res) => {
    res.json(listArchives(deps.backupsDir));
  });

  router.get('/status', (_req, res) => {
    res.json(deps.coordinator.getFailureLog());
  });

  router.post(
    '/',
    asyncRoute(async (req, res) => {
      let result;
      try {
        result = await deps.coordinator.takeBackupNow('manual');
      } catch (err) {
        // The admin who pressed the button needs the reason, not just the
        // generic "Unexpected error" a stray rejection would get.
        logger.error('Manual backup failed:', err);
        res.status(500).json({ error: `Backup failed: ${describeBackupError(err)}` });
        return;
      }
      recordAudit(db, req, { action: 'create', entityType: 'backup', summary: result.filename });
      res.json({ filename: result.filename });
    }),
  );

  router.get('/:file/download', (req, res) => {
    const match = resolveArchive(deps.backupsDir, req.params.file);
    if (!match) {
      res.status(404).json({ error: 'Archive not found' });
      return;
    }
    res.download(path.join(deps.backupsDir, match));
  });

  router.delete('/:file', (req, res) => {
    const match = resolveArchive(deps.backupsDir, req.params.file);
    if (!match) {
      res.status(404).json({ error: 'Archive not found' });
      return;
    }
    const archivePath = path.join(deps.backupsDir, match);
    fs.unlinkSync(archivePath);
    fs.rmSync(manifestSidecarPath(archivePath), { force: true });
    recordAudit(db, req, { action: 'delete', entityType: 'backup', summary: match });
    res.json({ ok: true });
  });

  router.post(
    '/:file/restore',
    asyncRoute<{ file: string }>(async (req, res) => {
      const match = resolveArchive(deps.backupsDir, req.params.file);
      if (!match) {
        res.status(404).json({ error: 'Archive not found' });
        return;
      }
      // Written before the swap, and so almost certainly replaced by the
      // archive's own log: the entry that survives is the one in the snapshot
      // taken just before the restore, which is where somebody looking for
      // "who restored what" will find it.
      recordAudit(db, req, { action: 'restore', entityType: 'backup', summary: match });
      await performRestore(deps, path.join(deps.backupsDir, match), res);
    }),
  );

  router.post(
    '/restore/upload',
    upload.single('archive'),
    asyncRoute(async (req, res) => {
      if (!req.file) {
        res.status(400).json({ error: 'No archive uploaded' });
        return;
      }
      recordAudit(db, req, { action: 'restore', entityType: 'backup', summary: req.file.originalname });
      await performRestore(deps, req.file.path, res, true);
    }),
  );

  return router;
}

async function performRestore(
  deps: BackupRouteDeps,
  archivePath: string,
  res: Response,
  cleanupSourceAfter = false,
): Promise<void> {
  const paths = restorePaths(deps.dataDir);

  if (fs.existsSync(paths.markerPath)) {
    if (cleanupSourceAfter) fs.rmSync(archivePath, { force: true });
    res
      .status(409)
      .json({ error: 'A previous restore did not finish cleanly; restart the service before trying again' });
    return;
  }

  let scratchDir: string | null = null;
  let markerWritten = false;
  try {
    const manifest = await validateArchive(archivePath, DB_SCHEMA_VERSION, paths.scratchDir);

    // Copy the archive to a scratch location outside `backupsDir` before taking
    // the pre-restore snapshot below. `takeBackupNow` unconditionally prunes
    // `backupsDir` down to the current `backup.keep` setting as a side effect of
    // creating any archive, including this one, so if the on-disk archive being
    // restored is already beyond that limit (e.g. `keep` was lowered after it
    // was created), pruning would delete it out from under `stageArchive` below.
    // An uploaded archive already lives outside `backupsDir` (in the restore
    // scratch directory via multer), so this can never bite the upload path,
    // but copying unconditionally keeps both paths on one code path.
    scratchDir = createScratchDir(paths.scratchDir, 'source-');
    const scratchPath = path.join(scratchDir, 'archive.tar.gz');
    fs.copyFileSync(archivePath, scratchPath);

    await deps.coordinator.takeBackupNow('pre-restore');

    await stageArchive(scratchPath, paths.stagingDir);
    if (cleanupSourceAfter) fs.rmSync(archivePath, { force: true });

    writeMarker(paths.markerPath, { stagingDir: paths.stagingDir, createdAt: new Date().toISOString() });
    markerWritten = true;

    // Restart only once the response has actually been flushed to the socket.
    // `res.json` merely hands the body to Express, so exiting on the next tick
    // could tear the connection down before the client ever sees the 200 and
    // leave it staring at a dropped request instead of its "restarting" state.
    res.on('finish', () => {
      try {
        deps.closeAndRestart();
      } catch (err) {
        logger.error('Failed to restart after restore:', err);
      }
    });

    res.json({ ok: true, manifest });
  } catch (err) {
    if (cleanupSourceAfter) fs.rmSync(archivePath, { force: true });
    if (err instanceof RestoreValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    // Anything else is unexpected (e.g. disk full mid-extract, a failed fsync
    // or rename while writing the marker). The data itself stays safe here —
    // no marker gets written, so a retry or restart just picks the restore back
    // up — but an uncaught throw from an async Express handler becomes an
    // unhandled rejection with no global handler installed, which takes the
    // whole multi-user process down. Log it and fail just this request instead.
    logger.error('Unexpected error during restore:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Restore failed unexpectedly' });
    }
  } finally {
    if (scratchDir) fs.rmSync(scratchDir, { recursive: true, force: true });
    // Without a marker nothing will ever come back for the staged copy: startup
    // recovery keys off the marker, and by design there is no marker until the
    // restore is committed to going ahead. That copy is the size of the entire
    // photo tree, so a failure between staging and the marker would otherwise
    // silently double the space uploads takes, and go on being copied into
    // every backup thereafter. On the success path the marker exists and the
    // staged copy is exactly what the pending restore still needs.
    if (!markerWritten) fs.rmSync(paths.stagingDir, { recursive: true, force: true });
  }
}
