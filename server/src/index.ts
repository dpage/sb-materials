import express from 'express';
import session from 'express-session';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import Database from 'better-sqlite3';
import SqliteStore from 'better-sqlite3-session-store';

import { config } from './config';
import { logger } from './utils/logger';
import { createSchema, migratePhotoSubdirs } from './db/schema';
import { seedData, ensureReferenceData } from './db/seed';
import { migrateRefined } from './db/migrate-refined';
import { csrfProtection } from './middleware/csrf';
import { authRoutes } from './routes/auth';
import { userRoutes } from './routes/users';
import { customerRoutes } from './routes/customers';
import { lookupRoutes } from './routes/lookups';
import { reportRoutes } from './routes/reports';
import { photoRoutes } from './routes/photos';
import { pdfRoutes } from './routes/pdf';
import { collectionNoteRoutes } from './routes/collection-notes';
import { salesRoutes } from './routes/sales';
import { settingsRoutes } from './routes/settings';
import { appInfoRoutes } from './routes/app-info';
import { backupRoutes } from './routes/backups';
import { travelRoutes } from './routes/travel';
import { expenseRoutes } from './routes/expenses';
import { auditRoutes } from './routes/audit';
import { BackupCoordinator } from './backup/scheduler';
import { sweepIncompleteBackups } from './backup/archive';
import { recoverInterruptedRestore } from './backup/restore';

// Complete any restore that was interrupted by a crash. This MUST run before
// anything else touches the data directory: applySwap's crash-recovery logic
// classifies each item (the database, uploads/) by whether a staged copy is
// still present versus already swapped in, and that classification is only
// valid if nothing else has created or recreated sb-materials.db or uploads/
// first. Creating an empty uploads/ (or opening/creating the database) ahead
// of this call would make an interrupted restore look "already complete" and
// cause applySwap's final cleanup to delete the one remaining copy of the
// data. recoverInterruptedRestore is safe to call even when config.dataDir
// itself does not exist yet (it just finds no marker and returns 'none').
//
// A throw from here would otherwise become an uncaught top-level exception, and
// since restore depends on the unit being configured `Restart=always`, that
// would be a boot loop printing a bare stack trace with nothing to say that a
// restore is stuck halfway. Recovering from a failed recovery is not something
// to be clever about: say plainly what is wrong and where, and stop.
try {
  const recovery = recoverInterruptedRestore(config.dataDir);
  if (recovery.status === 'completed') {
    // Note that this is the ordinary path, not an exceptional one: every
    // restore applies its swap at the next startup, so this line appears after
    // each one and should read as routine to whoever is watching the logs.
    logger.info('Applied a pending restore');
    if (recovery.quarantinedAt) {
      logger.error(
        `Restore recovery quarantined pre-existing data at ${recovery.quarantinedAt} rather than deleting it, ` +
          'because it could not confirm the data had been superseded. It may be the only remaining copy: see ' +
          'BACKUP-RESTORE-DESIGN.md for what this means and how to recover it, and delete the directory once ' +
          'you are satisfied it is not needed.',
      );
    }
  }
} catch (err) {
  logger.error(`Failed to complete a pending restore in ${config.dataDir}:`, err);
  logger.error(
    'The data directory is in a half-restored state and the application will not start until it is sorted out ' +
      'by hand. See BACKUP-RESTORE-DESIGN.md; the pre-restore snapshot in the backups directory holds the data ' +
      'as it was before the restore began.',
  );
  process.exit(1);
}

// Ensure data directory exists
if (!fs.existsSync(config.dataDir)) {
  fs.mkdirSync(config.dataDir, { recursive: true });
}
if (!fs.existsSync(config.uploadsDir)) {
  fs.mkdirSync(config.uploadsDir, { recursive: true });
}
if (!fs.existsSync(config.backupsDir)) {
  fs.mkdirSync(config.backupsDir, { recursive: true });
}
// Nothing can be creating an archive yet, so anything half-built in the
// backups directory is left over from an attempt that failed or was killed.
for (const leftover of sweepIncompleteBackups(config.backupsDir)) {
  logger.info(`Removed incomplete backup ${leftover}`);
}

// Initialize database
const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

createSchema(db);
seedData(db);
migrateRefined(db);
ensureReferenceData(db);
migratePhotoSubdirs(db, config.uploadsDir);

// Initialize Express
const app = express();

// Session store
const SessionStore = SqliteStore(session);
const sessionDb = new Database(path.join(config.dataDir, 'sessions.db'));

app.use(
  cors({
    origin: process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : ['http://localhost:5173'],
    credentials: true,
  }),
);
app.use(express.json({ limit: '50mb' }));

app.use(
  session({
    store: new SessionStore({
      client: sessionDb,
      expired: { clear: true, intervalMs: 900000 },
    }),
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
      httpOnly: true,
      sameSite: 'lax',
    },
  }),
);

// CSRF protection for API routes
app.use('/api', csrfProtection);

// API routes
app.use(
  '/api/app-info',
  appInfoRoutes({
    testDeployment: config.isTestDeployment,
    deploymentLabel: config.deploymentLabel,
    appVersion: config.appVersion,
  }),
);
app.use('/api/auth', authRoutes(db));
app.use('/api/users', userRoutes(db));
app.use('/api/customers', customerRoutes(db));
app.use('/api/lookups', lookupRoutes(db));
app.use('/api/reports', reportRoutes(db));
app.use('/api/photos', photoRoutes(db));
app.use('/api/pdf', pdfRoutes(db));
app.use('/api/collection-notes', collectionNoteRoutes(db));
app.use('/api/sales', salesRoutes(db));
app.use('/api/travel', travelRoutes(db));
app.use('/api/expenses', expenseRoutes(db));
app.use('/api/audit', auditRoutes(db));
app.use('/api/settings', settingsRoutes(db));

const backupCoordinator = new BackupCoordinator(db, config.backupsDir, config.uploadsDir);
app.use(
  '/api/backups',
  backupRoutes(db, {
    dataDir: config.dataDir,
    backupsDir: config.backupsDir,
    uploadsDir: config.uploadsDir,
    coordinator: backupCoordinator,
    closeAndRestart: () => {
      db.close();
      sessionDb.close();
      process.exit(0);
    },
  }),
);

const BACKUP_TICK_INTERVAL_MS = 5 * 60 * 1000;
setInterval(() => {
  backupCoordinator.tick().catch((err) => logger.error('Scheduled backup failed:', err));
}, BACKUP_TICK_INTERVAL_MS);

// Serve static frontend in production
const clientDist = path.join(__dirname, '../../client/dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

const server = app.listen(config.port, () => {
  logger.info(`SB Materials server running on port ${config.port}`);
  logger.info(`Data directory: ${config.dataDir}`);
  if (config.isTestDeployment) {
    logger.info(`TEST deployment: the UI is badged "${config.deploymentLabel}" and PDFs are watermarked`);
  }
});

process.on('SIGTERM', () => {
  server.close(() => {
    db.close();
    sessionDb.close();
    process.exit(0);
  });
});
