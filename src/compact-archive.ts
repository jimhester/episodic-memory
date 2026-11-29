/**
 * `compact-archive`: convert plain `.jsonl` archive files left by older
 * versions into stripped, zstd-compressed `.jsonl.zst` files.
 *
 * Per file: write the stripped+compressed copy to a temp file, check its line
 * count against the original, stamp the original's mtime, rename into place,
 * repoint `exchanges.archive_path` (one transaction), then delete the original.
 * Each step leaves a state the next step (or a re-run) can finish, so an
 * interrupted run resumes cleanly and a finished archive makes this a no-op.
 *
 * The caller holds the sync lock; nothing else may write the archive meanwhile.
 */
import fs from 'fs';
import path from 'path';
import { Writable } from 'stream';
import type Database from 'better-sqlite3';
import { compressStrippedInto, compressStrippedTo, readArchiveLines, stampMtime } from './archive-io.js';
import { findJsonlFiles } from './paths.js';

export interface CompactOptions {
  archiveDir: string;
  /** Index database whose `archive_path` values are repointed. Required unless `dryRun`. */
  db?: Database.Database;
  /** Compute the compressed sizes but write, repoint and delete nothing. */
  dryRun?: boolean;
  /** Convert at most this many files. */
  limit?: number;
  log?: (message: string) => void;
}

export interface CompactResult {
  /** Plain `.jsonl` archive files found. */
  found: number;
  converted: number;
  failed: Array<{ file: string; error: string }>;
  bytesBefore: number;
  bytesAfter: number;
  rowsRepointed: number;
  staleTempFilesRemoved: number;
}

async function countLines(lines: AsyncIterable<string>): Promise<number> {
  let n = 0;
  for await (const _ of lines) n++;
  return n;
}

async function* tally(lines: AsyncIterable<string>, counter: { lines: number }): AsyncGenerator<string> {
  for await (const line of lines) {
    counter.lines++;
    yield line;
  }
}

function discardSink(counter: { bytes: number }): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      counter.bytes += chunk.length;
      callback();
    },
  });
}

const STALE_TEMP_RE = /\.jsonl(?:\.zst)?\.tmp\.\d+$/;

function removeStaleTempFiles(dir: string): number {
  let removed = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      removed += removeStaleTempFiles(full);
    } else if (STALE_TEMP_RE.test(entry.name)) {
      fs.unlinkSync(full);
      removed++;
    }
  }
  return removed;
}

export async function compactArchive(options: CompactOptions): Promise<CompactResult> {
  const { archiveDir, db, dryRun = false, limit } = options;
  const log = options.log ?? (() => {});
  if (!dryRun && !db) throw new Error('compactArchive needs a database unless dryRun is set');

  const result: CompactResult = {
    found: 0,
    converted: 0,
    failed: [],
    bytesBefore: 0,
    bytesAfter: 0,
    rowsRepointed: 0,
    staleTempFilesRemoved: 0,
  };
  if (!fs.existsSync(archiveDir)) return result;

  if (!dryRun) result.staleTempFilesRemoved = removeStaleTempFiles(archiveDir);

  const files = findJsonlFiles(archiveDir).sort();
  result.found = files.length;

  const repoint = db?.prepare('UPDATE exchanges SET archive_path = ? WHERE archive_path = ?');
  const repointInTransaction = db?.transaction((from: string, to: string) => repoint!.run(to, from).changes);

  for (const relative of files) {
    if (limit !== undefined && result.converted >= limit) break;

    const original = path.join(archiveDir, relative);
    const dest = original + '.zst';
    const temp = `${dest}.tmp.${process.pid}`;

    try {
      const stat = fs.statSync(original);
      const beforeBytes = stat.size;

      if (dryRun) {
        const output = { bytes: 0 };
        await compressStrippedInto(readArchiveLines(original), discardSink(output));
        result.bytesBefore += beforeBytes;
        result.bytesAfter += output.bytes;
      } else {
        // A destination left by an interrupted run is reusable if it has the
        // original's line count; otherwise it is rewritten.
        let reusable = false;
        if (fs.existsSync(dest)) {
          reusable = (await countLines(readArchiveLines(original))) === (await countLines(readArchiveLines(dest)));
        }

        if (!reusable) {
          const input = { lines: 0 };
          try {
            await compressStrippedTo(tally(readArchiveLines(original), input), temp);
            const outputLines = await countLines(readArchiveLines(temp, true));
            if (outputLines !== input.lines) {
              throw new Error(`line count changed (${input.lines} -> ${outputLines}); kept the original`);
            }
            stampMtime(temp, stat);
            fs.renameSync(temp, dest);
          } catch (error) {
            try { fs.unlinkSync(temp); } catch {}
            throw error;
          }
        }

        result.rowsRepointed += repointInTransaction!(original, dest);
        fs.unlinkSync(original);

        result.bytesBefore += beforeBytes;
        result.bytesAfter += fs.statSync(dest).size;
      }
      result.converted++;
    } catch (error) {
      result.failed.push({ file: original, error: error instanceof Error ? error.message : String(error) });
      log(`  FAILED ${relative}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    if (result.converted % 100 === 0) {
      log(`  ${result.converted}/${limit === undefined ? result.found : Math.min(limit, result.found)} files, ${formatBytes(result.bytesBefore)} -> ${formatBytes(result.bytesAfter)}`);
    }
  }

  return result;
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}
