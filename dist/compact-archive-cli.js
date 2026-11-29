#!/usr/bin/env node
import { compactArchive, formatBytes } from './compact-archive.js';
import { initDatabase } from './db.js';
import { getArchiveDir } from './paths.js';
import { getSyncLockPath } from './logging.js';
import { acquireFileLock, readLockHolder, releaseFileLock } from './file-lock.js';
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
    console.log(`
Usage: episodic-memory compact-archive [--dry-run] [--limit N]

Convert plain .jsonl files in the conversation archive to stripped,
zstd-compressed .jsonl.zst files (image data and opaque reasoning blobs are
replaced by short placeholders; line numbers are unchanged). Index entries are
repointed at the new files and the originals are deleted. Safe to re-run or
interrupt: finished files are skipped and half-done ones are resumed.

OPTIONS:
  --dry-run    Compute the compressed sizes but change nothing. Takes about as
               long as a real run, minus the disk writes.
  --limit N    Convert at most N files this run.
  --help, -h   Show this help
`);
    process.exit(0);
}
const dryRun = args.includes('--dry-run');
let limit;
const limitIndex = args.indexOf('--limit');
if (limitIndex !== -1) {
    limit = Number.parseInt(args[limitIndex + 1] ?? '', 10);
    if (!Number.isInteger(limit) || limit < 1) {
        console.error('Invalid --limit value: expected a positive integer.');
        process.exit(2);
    }
}
// Same lock as sync-cli and index-cli: nothing else may write the archive or
// the index while files are being swapped.
const lockPath = getSyncLockPath();
const lock = acquireFileLock(lockPath);
if (!lock) {
    const holder = readLockHolder(lockPath);
    console.error(`episodic-memory: sync or indexing is running (${holder !== null ? `pid ${holder}` : 'another process'}); try again when it finishes`);
    process.exit(1);
}
let released = false;
const releaseOnce = () => {
    if (released)
        return;
    released = true;
    releaseFileLock(lock);
};
process.on('exit', releaseOnce);
process.on('SIGINT', () => { releaseOnce(); process.exit(130); });
process.on('SIGTERM', () => { releaseOnce(); process.exit(143); });
process.on('SIGHUP', () => { releaseOnce(); process.exit(129); });
async function main() {
    const archiveDir = getArchiveDir();
    console.log(`${dryRun ? 'Dry run: ' : ''}compacting ${archiveDir}`);
    const db = dryRun ? undefined : initDatabase();
    try {
        const result = await compactArchive({ archiveDir, db, dryRun, limit, log: console.log });
        if (result.staleTempFilesRemoved > 0) {
            console.log(`Removed ${result.staleTempFilesRemoved} leftover temp file(s) from an interrupted run.`);
        }
        const ratio = result.bytesAfter > 0 ? (result.bytesBefore / result.bytesAfter).toFixed(1) : 'n/a';
        console.log(`\n${dryRun ? 'Would convert' : 'Converted'} ${result.converted} of ${result.found} plain .jsonl file(s).`);
        console.log(`Size: ${formatBytes(result.bytesBefore)} -> ${formatBytes(result.bytesAfter)} (${ratio}x smaller)`);
        if (!dryRun)
            console.log(`Index rows repointed: ${result.rowsRepointed}`);
        if (result.failed.length > 0) {
            console.log(`\n${result.failed.length} file(s) failed and were left as they were:`);
            for (const failure of result.failed)
                console.log(`  ${failure.file}: ${failure.error}`);
            process.exitCode = 1;
        }
    }
    finally {
        db?.close();
    }
}
main().catch(error => {
    console.error('Error compacting archive:', error);
    process.exit(1);
});
