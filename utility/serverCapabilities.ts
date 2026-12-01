/**
 * What this server can do that an older one would silently do differently, listed by `server_info`
 * so a client can refuse instead of guessing from a version number. Dependency-free:
 * the CLI and the startup graph both import it.
 */

/** `restore_backup_archive` restores an archive sent as its multipart `payload`. */
export const RESTORE_BACKUP_ARCHIVE_CAPABILITY = 'restore_backup_archive';

export const SERVER_CAPABILITIES: readonly string[] = Object.freeze([RESTORE_BACKUP_ARCHIVE_CAPABILITY]);
