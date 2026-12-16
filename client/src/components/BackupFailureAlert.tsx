import React, { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../App';
import { api } from '../api';
import type { BackupFailure } from '../types';

export const BACKUP_FAILURE_RED = '#c0392b';

/**
 * The red banner for a backup that has failed and not yet been followed by a
 * successful one. Shown on the Backups page itself, and through
 * BackupFailureAlert on every other page, since nobody looks at the Backups
 * page day to day.
 */
export function BackupFailureBanner({ failure, linkToBackups }: { failure: BackupFailure; linkToBackups?: boolean }) {
  return (
    <div
      role="alert"
      style={{
        background: BACKUP_FAILURE_RED,
        color: '#ffffff',
        padding: '10px 14px',
        borderRadius: 6,
        marginBottom: 16,
        fontSize: 14,
        lineHeight: 1.4,
      }}
    >
      <strong>The last {failure.kind} backup failed</strong> at {new Date(failure.at).toLocaleString('en-GB')}:{' '}
      {failure.error}. There has been no successful backup since.
      {linkToBackups && (
        <>
          {' '}
          <Link to="/backups" style={{ color: '#ffffff', fontWeight: 700 }}>
            Go to Backups
          </Link>
        </>
      )}
    </div>
  );
}

/**
 * Checks for an outstanding backup failure whenever an admin moves between
 * pages, and shows the banner if there is one. Nothing is fetched or shown for
 * anyone else, and nothing on the Backups page, which shows its own.
 */
export function BackupFailureAlert() {
  const { user } = useAuth();
  const location = useLocation();
  const [failure, setFailure] = useState<BackupFailure | null>(null);
  const isSuperuser = !!user?.isSuperuser;
  const onBackupsPage = location.pathname === '/backups';

  useEffect(() => {
    if (!isSuperuser || onBackupsPage) return;
    let cancelled = false;
    api
      .getBackupStatus()
      .then((status) => {
        if (!cancelled) setFailure(status.lastFailure);
      })
      // A status check that fails is not itself worth a banner on every page.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [isSuperuser, onBackupsPage, location.pathname]);

  if (!isSuperuser || onBackupsPage || !failure) return null;
  return <BackupFailureBanner failure={failure} linkToBackups />;
}
