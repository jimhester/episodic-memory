import type Database from 'better-sqlite3';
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
    failed: Array<{
        file: string;
        error: string;
    }>;
    bytesBefore: number;
    bytesAfter: number;
    rowsRepointed: number;
    staleTempFilesRemoved: number;
}
export declare function compactArchive(options: CompactOptions): Promise<CompactResult>;
export declare function formatBytes(bytes: number): string;
