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
import path from 'path';
import zlib from 'zlib';
import { Readable } from 'stream';
import { pipeline } from 'stream';
import { pipeline as pipelineAsync } from 'stream/promises';
import { stripLine } from './archive-strip.js';
export const PLAIN_EXT = '.jsonl';
export const COMPRESSED_EXT = '.jsonl.zst';
/**
 * zstd level for archive writes. High enough to take most of the win on JSON,
 * low enough that sync re-compressing a growing transcript stays quick.
 */
const ZSTD_LEVEL = 12;
/** 128 MiB match window (log2 = 27): the decoder's default maximum, so no opt-in needed on read. */
const ZSTD_WINDOW_LOG = 27;
const ARCHIVE_SUFFIX_RE = /\.jsonl(?:\.zst)?$/;
export function isCompressedArchive(filePath) {
    return filePath.endsWith(COMPRESSED_EXT);
}
/** True for `<name>.jsonl` and `<name>.jsonl.zst`. */
export function isArchiveFileName(name) {
    return ARCHIVE_SUFFIX_RE.test(name);
}
/**
 * Sidecar summary for an archive file: `<name>.jsonl.zst` and `<name>.jsonl`
 * both map to `<name>-summary.txt`. Only the file-name suffix is rewritten,
 * so directories that merely contain ".jsonl" are left alone.
 */
export function summaryPathFor(archivePath) {
    return archivePath.replace(ARCHIVE_SUFFIX_RE, '-summary.txt');
}
/**
 * Archive path to use for a transcript whose plain-named archive location is
 * `plainPath` (`<...>.jsonl`): the compressed `.jsonl.zst`, unless only a
 * legacy plain file exists there (not yet compacted). Reusing the legacy path
 * keeps one archive file, one set of index rows and one summary per
 * conversation during the transition.
 */
export function resolveArchivePath(plainPath) {
    if (!plainPath.endsWith(PLAIN_EXT))
        return plainPath;
    const compressed = plainPath + '.zst';
    if (fs.existsSync(compressed))
        return compressed;
    if (fs.existsSync(plainPath))
        return plainPath;
    return compressed;
}
/**
 * Existing file to read for a user- or agent-supplied archive path. A
 * `<name>.jsonl` path that has since been compacted (old search results, notes)
 * resolves to its `<name>.jsonl.zst`; anything else is returned unchanged.
 */
export function resolveExistingArchivePath(filePath) {
    if (filePath.endsWith(PLAIN_EXT) && !fs.existsSync(filePath) && fs.existsSync(filePath + '.zst')) {
        return filePath + '.zst';
    }
    return filePath;
}
/**
 * Path that exchange ids are hashed from: the archive path without the
 * compression suffix. Compacting `<name>.jsonl` into `<name>.jsonl.zst` keeps
 * every id, so re-indexing a migrated file replaces its rows (INSERT OR
 * REPLACE) instead of duplicating them.
 */
export function exchangeIdPath(archivePath) {
    return isCompressedArchive(archivePath) ? archivePath.slice(0, -'.zst'.length) : archivePath;
}
/**
 * Byte stream of the decoded content of an archive (or plain transcript) file.
 * Compression is inferred from the `.zst` suffix; pass `compressed` for a
 * compressed file under another name (a temp file being verified).
 */
export function openArchiveStream(filePath, compressed = isCompressedArchive(filePath)) {
    const raw = fs.createReadStream(filePath);
    if (!compressed)
        return raw;
    // pipeline forwards read/decode errors to the decoder and closes the file
    // when the consumer stops early (destroying the decoder destroys `raw` too).
    const decoder = zlib.createZstdDecompress();
    pipeline(raw, decoder, () => { });
    return decoder;
}
/** Entire decoded content of an archive file as a UTF-8 string. */
export function readArchiveText(filePath) {
    const raw = fs.readFileSync(filePath);
    return (isCompressedArchive(filePath) ? zlib.zstdDecompressSync(raw) : raw).toString('utf-8');
}
/**
 * Split a byte stream into lines exactly like `readline` (line breaks are
 * `\n`, `\r\n` and lone `\r`; a trailing break does not add an empty line).
 * Line numbers computed by the parsers therefore agree between the original
 * transcript and its archived copy. Lines are decoded whole, so multi-byte
 * characters cannot be split across chunks.
 */
export async function* splitLines(source) {
    let parts = [];
    let skipLeadingLf = false; // previous chunk ended in \r
    for await (const chunk of source) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk;
        let start = 0;
        if (skipLeadingLf) {
            skipLeadingLf = false;
            if (buf.length > 0 && buf[0] === 0x0a)
                start = 1;
        }
        const hasCr = buf.includes(0x0d);
        let i = start;
        while (i < buf.length) {
            let end;
            if (hasCr) {
                end = i;
                while (end < buf.length && buf[end] !== 0x0a && buf[end] !== 0x0d)
                    end++;
                if (end === buf.length)
                    break;
            }
            else {
                end = buf.indexOf(0x0a, i);
                if (end === -1)
                    break;
            }
            parts.push(buf.subarray(start, end));
            yield (parts.length === 1 ? parts[0] : Buffer.concat(parts)).toString('utf-8');
            parts = [];
            let next = end + 1;
            if (buf[end] === 0x0d) {
                if (next < buf.length) {
                    if (buf[next] === 0x0a)
                        next++;
                }
                else {
                    skipLeadingLf = true;
                }
            }
            start = i = next;
        }
        if (start < buf.length)
            parts.push(buf.subarray(start));
    }
    if (parts.length > 0) {
        yield (parts.length === 1 ? parts[0] : Buffer.concat(parts)).toString('utf-8');
    }
}
/** Stream the lines of an archive (or plain transcript) file, decompressing transparently. */
export function readArchiveLines(filePath, compressed) {
    return splitLines(openArchiveStream(filePath, compressed));
}
const WRITE_BATCH_CHARS = 1 << 20;
async function* strippedBatches(lines) {
    let batch = [];
    let size = 0;
    for await (const line of lines) {
        const out = stripLine(line);
        batch.push(out);
        size += out.length + 1;
        if (size >= WRITE_BATCH_CHARS) {
            yield batch.join('\n') + '\n';
            batch = [];
            size = 0;
        }
    }
    if (batch.length > 0)
        yield batch.join('\n') + '\n';
}
function tempPathFor(dest) {
    return `${dest}.tmp.${process.pid}`;
}
/**
 * Stamp `target` with the mtime to give an archive copy of the file `srcStat` describes. Harnesses without
 * per-message timestamps (Cursor agent transcripts) fall back to file mtime,
 * and the skip-if-current check compares dest to source mtimes. Round up to the
 * next whole millisecond — utimes can't always represent the source's
 * sub-millisecond precision, and a dest mtime even fractionally older would
 * defeat that check on every subsequent sync.
 */
export function stampMtime(target, srcStat) {
    fs.utimesSync(target, srcStat.atimeMs / 1000, Math.ceil(srcStat.mtimeMs) / 1000);
}
/**
 * Write the archive copy of `src` at `dest`, atomically (temp file + rename)
 * with `src`'s mtime. A `.jsonl.zst` destination gets the stripped, compressed
 * form; any other destination (a legacy plain archive file) gets a byte copy.
 * Line count and order are identical to `src` either way.
 */
export async function writeArchiveCopy(src, dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const temp = tempPathFor(dest);
    try {
        if (isCompressedArchive(dest)) {
            await compressStrippedTo(readArchiveLines(src), temp);
        }
        else {
            fs.copyFileSync(src, temp);
        }
        stampMtime(temp, fs.statSync(src));
        fs.renameSync(temp, dest); // atomic on the same filesystem
    }
    catch (err) {
        try {
            fs.unlinkSync(temp);
        }
        catch { }
        throw err;
    }
}
/** Strip + compress `lines` into `sink`. */
export async function compressStrippedInto(lines, sink) {
    const compress = zlib.createZstdCompress({
        params: {
            [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL,
            [zlib.constants.ZSTD_c_windowLog]: ZSTD_WINDOW_LOG,
            [zlib.constants.ZSTD_c_checksumFlag]: 1,
        },
    });
    await pipelineAsync(Readable.from(strippedBatches(lines), { objectMode: true }), compress, sink);
}
/** Strip + compress `lines` into the file at `target` (no temp/rename; callers own atomicity). */
export function compressStrippedTo(lines, target) {
    return compressStrippedInto(lines, fs.createWriteStream(target));
}
/**
 * Copy `src` into the archive at `dest` unless `dest` already exists and is at
 * least as new. Returns whether a copy was written.
 */
export async function copyToArchiveIfNewer(src, dest) {
    if (fs.existsSync(dest) && fs.statSync(dest).mtimeMs >= fs.statSync(src).mtimeMs) {
        return false;
    }
    await writeArchiveCopy(src, dest);
    return true;
}
