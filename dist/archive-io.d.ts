/**
 * Archive file I/O.
 *
 * Archived transcripts are stored as `<name>.jsonl.zst`: the harness transcript
 * with search-useless payloads stripped (see archive-strip.ts), one JSONL line
 * at a time, then zstd-compressed. Plain `<name>.jsonl` archive files from
 * older versions stay readable until `compact-archive` has converted them.
 *
 * Everything that reads or derives a path from an archive file goes through
 * this module so the two formats stay interchangeable.
 */
import fs from 'fs';
import { Readable, Writable } from 'stream';
export declare const PLAIN_EXT = ".jsonl";
export declare const COMPRESSED_EXT = ".jsonl.zst";
export declare function isCompressedArchive(filePath: string): boolean;
/** True for `<name>.jsonl` and `<name>.jsonl.zst`. */
export declare function isArchiveFileName(name: string): boolean;
/**
 * Sidecar summary for an archive file: `<name>.jsonl.zst` and `<name>.jsonl`
 * both map to `<name>-summary.txt`. Only the file-name suffix is rewritten,
 * so directories that merely contain ".jsonl" are left alone.
 */
export declare function summaryPathFor(archivePath: string): string;
/**
 * Archive path to use for a transcript whose plain-named archive location is
 * `plainPath` (`<...>.jsonl`): the compressed `.jsonl.zst`, unless only a
 * legacy plain file exists there (not yet compacted). Reusing the legacy path
 * keeps one archive file, one set of index rows and one summary per
 * conversation during the transition.
 */
export declare function resolveArchivePath(plainPath: string): string;
/**
 * Existing file to read for a user- or agent-supplied archive path. A
 * `<name>.jsonl` path that has since been compacted (old search results, notes)
 * resolves to its `<name>.jsonl.zst`; anything else is returned unchanged.
 */
export declare function resolveExistingArchivePath(filePath: string): string;
/**
 * Path that exchange ids are hashed from: the archive path without the
 * compression suffix. Compacting `<name>.jsonl` into `<name>.jsonl.zst` keeps
 * every id, so re-indexing a migrated file replaces its rows (INSERT OR
 * REPLACE) instead of duplicating them.
 */
export declare function exchangeIdPath(archivePath: string): string;
/**
 * Byte stream of the decoded content of an archive (or plain transcript) file.
 * Compression is inferred from the `.zst` suffix; pass `compressed` for a
 * compressed file under another name (a temp file being verified).
 */
export declare function openArchiveStream(filePath: string, compressed?: boolean): Readable;
/** Entire decoded content of an archive file as a UTF-8 string. */
export declare function readArchiveText(filePath: string): string;
/**
 * Split a byte stream into lines exactly like `readline` (line breaks are
 * `\n`, `\r\n` and lone `\r`; a trailing break does not add an empty line).
 * Line numbers computed by the parsers therefore agree between the original
 * transcript and its archived copy. Lines are decoded whole, so multi-byte
 * characters cannot be split across chunks.
 */
export declare function splitLines(source: AsyncIterable<Buffer | string>): AsyncGenerator<string>;
/** Stream the lines of an archive (or plain transcript) file, decompressing transparently. */
export declare function readArchiveLines(filePath: string, compressed?: boolean): AsyncGenerator<string>;
/**
 * Stamp `target` with the mtime to give an archive copy of the file `srcStat` describes. Harnesses without
 * per-message timestamps (Cursor agent transcripts) fall back to file mtime,
 * and the skip-if-current check compares dest to source mtimes. Round up to the
 * next whole millisecond — utimes can't always represent the source's
 * sub-millisecond precision, and a dest mtime even fractionally older would
 * defeat that check on every subsequent sync.
 */
export declare function stampMtime(target: string, srcStat: fs.Stats): void;
/**
 * Write the archive copy of `src` at `dest`, atomically (temp file + rename)
 * with `src`'s mtime. A `.jsonl.zst` destination gets the stripped, compressed
 * form; any other destination (a legacy plain archive file) gets a byte copy.
 * Line count and order are identical to `src` either way.
 */
export declare function writeArchiveCopy(src: string, dest: string): Promise<void>;
/** Strip + compress `lines` into `sink`. */
export declare function compressStrippedInto(lines: AsyncIterable<string>, sink: Writable): Promise<void>;
/** Strip + compress `lines` into the file at `target` (no temp/rename; callers own atomicity). */
export declare function compressStrippedTo(lines: AsyncIterable<string>, target: string): Promise<void>;
/**
 * Copy `src` into the archive at `dest` unless `dest` already exists and is at
 * least as new. Returns whether a copy was written.
 */
export declare function copyToArchiveIfNewer(src: string, dest: string): Promise<boolean>;
