import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync, utimesSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import readline from 'readline';
import { Readable } from 'stream';
import zlib from 'zlib';
import {
  copyToArchiveIfNewer,
  exchangeIdPath,
  isArchiveFileName,
  readArchiveLines,
  readArchiveText,
  resolveArchivePath,
  resolveExistingArchivePath,
  splitLines,
  summaryPathFor,
  writeArchiveCopy,
} from '../src/archive-io.js';
import { findArchiveFiles } from '../src/paths.js';
import { shouldSkipConversation } from '../src/sync.js';
import { parseConversation } from '../src/parser.js';

const B64 = 'iVBORw0KGgo'.padEnd(5000, 'A');

async function collect(iterable: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

async function readlineLines(content: Buffer): Promise<string[]> {
  const rl = readline.createInterface({ input: Readable.from([content]), crlfDelay: Infinity });
  return collect(rl);
}

describe('splitLines', () => {
  const samples: Record<string, string> = {
    'plain': 'a\nb\nc\n',
    'no trailing newline': 'a\nb\nc',
    'blank lines': 'a\n\n\nb\n',
    'crlf': 'a\r\nb\r\n',
    'lone cr': 'a\rb\rc',
    'mixed': 'a\r\nb\rc\nd\r\r\ne',
    'multibyte': 'héllo wörld ✓\n日本語\n😀\n',
    'empty': '',
    'only newline': '\n',
  };

  for (const [name, text] of Object.entries(samples)) {
    it(`matches readline for ${name}, for every chunking`, async () => {
      const bytes = Buffer.from(text, 'utf-8');
      const expected = await readlineLines(bytes);
      for (let size = 1; size <= Math.max(1, bytes.length); size++) {
        const chunks: Buffer[] = [];
        for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
        expect(await collect(splitLines(Readable.from(chunks)))).toEqual(expected);
      }
    });
  }
});

describe('archive path helpers', () => {
  it('maps .jsonl and .jsonl.zst to the same -summary.txt', () => {
    expect(summaryPathFor('/a/proj/s1.jsonl')).toBe('/a/proj/s1-summary.txt');
    expect(summaryPathFor('/a/proj/s1.jsonl.zst')).toBe('/a/proj/s1-summary.txt');
  });

  it('rewrites only the file-name suffix', () => {
    expect(summaryPathFor('/a/x.jsonl.d/s1.jsonl.zst')).toBe('/a/x.jsonl.d/s1-summary.txt');
  });

  it('recognises archive file names', () => {
    expect(isArchiveFileName('a.jsonl')).toBe(true);
    expect(isArchiveFileName('a.jsonl.zst')).toBe(true);
    expect(isArchiveFileName('a-summary.txt')).toBe(false);
    expect(isArchiveFileName('a.jsonl.zst.tmp.123')).toBe(false);
  });

  it('hashes exchange ids from the pre-compression path', () => {
    expect(exchangeIdPath('/a/s.jsonl.zst')).toBe('/a/s.jsonl');
    expect(exchangeIdPath('/a/s.jsonl')).toBe('/a/s.jsonl');
  });
});

describe('archive files on disk', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'em-archive-io-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function lines(): string[] {
    return [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: B64 } }] },
      }),
      '',
      'this line is not json but mentions base64 and signature',
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: B64 }] } }),
    ];
  }

  it('round-trips through write and read: stripped, same line count and order', async () => {
    const src = join(dir, 'src.jsonl');
    writeFileSync(src, lines().join('\n') + '\n');
    const dest = join(dir, 'out', 'src.jsonl.zst');

    await writeArchiveCopy(src, dest);

    const back = await collect(readArchiveLines(dest));
    expect(back).toHaveLength(5);
    expect(JSON.parse(back[0]).message.content).toBe('hello');
    expect(JSON.parse(back[1]).message.content[0].source.data).toBe('<image omitted: image/png, 4 KB>');
    expect(back[2]).toBe('');
    expect(back[3]).toBe('this line is not json but mentions base64 and signature');
    expect(JSON.parse(back[4]).message.content[0].signature).toBe('<omitted>');
    expect(readArchiveText(dest)).toBe(back.join('\n') + '\n');
    expect(statSync(dest).size).toBeLessThan(statSync(src).size);
  });

  it('writes a valid zstd stream and leaves no temp file behind', async () => {
    const src = join(dir, 'src.jsonl');
    writeFileSync(src, lines().join('\n') + '\n');
    const dest = join(dir, 'src.jsonl.zst');
    await writeArchiveCopy(src, dest);
    expect(zlib.zstdDecompressSync(readFileSync(dest)).toString('utf-8').split('\n')).toHaveLength(6);
    expect(readdirSync(dir).filter(f => f.includes('.tmp.'))).toEqual([]);
  });

  it('preserves the source mtime (rounded up to a whole millisecond)', async () => {
    const src = join(dir, 'src.jsonl');
    writeFileSync(src, lines().join('\n') + '\n');
    const when = new Date('2026-01-02T03:04:05.678Z');
    utimesSync(src, when, when);
    const dest = join(dir, 'src.jsonl.zst');

    await writeArchiveCopy(src, dest);

    expect(statSync(dest).mtimeMs).toBeGreaterThanOrEqual(statSync(src).mtimeMs);
    expect(statSync(dest).mtimeMs - statSync(src).mtimeMs).toBeLessThan(2);
  });

  it('counts a final line without a trailing newline and CRLF lines the same', async () => {
    const src = join(dir, 'crlf.jsonl');
    writeFileSync(src, '{"a":1}\r\n{"b":2}\r\n{"c":3}');
    const dest = join(dir, 'crlf.jsonl.zst');
    await writeArchiveCopy(src, dest);
    expect(await collect(readArchiveLines(dest))).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('copies byte for byte into a legacy plain destination', async () => {
    const src = join(dir, 'src.jsonl');
    writeFileSync(src, lines().join('\n') + '\n');
    const dest = join(dir, 'legacy.jsonl');
    await writeArchiveCopy(src, dest);
    expect(readFileSync(dest)).toEqual(readFileSync(src));
    expect(readArchiveText(dest)).toBe(readFileSync(src, 'utf-8'));
  });

  it('copyToArchiveIfNewer skips an up-to-date destination and refreshes a stale one', async () => {
    const src = join(dir, 'src.jsonl');
    writeFileSync(src, '{"n":1}\n');
    const dest = join(dir, 'src.jsonl.zst');

    expect(await copyToArchiveIfNewer(src, dest)).toBe(true);
    expect(await copyToArchiveIfNewer(src, dest)).toBe(false);

    writeFileSync(src, '{"n":1}\n{"n":2}\n');
    const future = new Date(Date.now() + 5000);
    utimesSync(src, future, future);
    expect(await copyToArchiveIfNewer(src, dest)).toBe(true);
    expect(await collect(readArchiveLines(dest))).toEqual(['{"n":1}', '{"n":2}']);
  });

  it('resolveArchivePath prefers .zst, falls back to a legacy .jsonl, defaults to .zst', () => {
    const plain = join(dir, 's.jsonl');
    expect(resolveArchivePath(plain)).toBe(plain + '.zst');
    writeFileSync(plain, '{}\n');
    expect(resolveArchivePath(plain)).toBe(plain);
    writeFileSync(plain + '.zst', '');
    expect(resolveArchivePath(plain)).toBe(plain + '.zst');
  });

  it('resolveExistingArchivePath maps a compacted .jsonl name to its .jsonl.zst', () => {
    const plain = join(dir, 's.jsonl');
    expect(resolveExistingArchivePath(plain)).toBe(plain); // nothing exists: unchanged
    writeFileSync(plain + '.zst', '');
    expect(resolveExistingArchivePath(plain)).toBe(plain + '.zst');
    writeFileSync(plain, '{}\n');
    expect(resolveExistingArchivePath(plain)).toBe(plain); // plain file still there: it wins
  });

  it('findArchiveFiles lists .jsonl.zst and legacy .jsonl, not summaries or temp files', () => {
    mkdirSync(join(dir, 'proj', 'nested'), { recursive: true });
    for (const f of ['proj/a.jsonl.zst', 'proj/b.jsonl', 'proj/a-summary.txt', 'proj/c.jsonl.zst.tmp.1', 'proj/nested/d.jsonl.zst']) {
      writeFileSync(join(dir, f), '');
    }
    expect(findArchiveFiles(join(dir, 'proj')).sort()).toEqual(['a.jsonl.zst', 'b.jsonl', 'nested/d.jsonl.zst']);
  });

  it('shouldSkipConversation sees exclusion markers inside a compressed archive', async () => {
    const marked = join(dir, 'marked.jsonl');
    writeFileSync(marked, '{"type":"user","message":{"role":"user","content":"<INSTRUCTIONS-TO-EPISODIC-MEMORY>DO NOT INDEX THIS CHAT</INSTRUCTIONS-TO-EPISODIC-MEMORY>"}}\n');
    const clean = join(dir, 'clean.jsonl');
    writeFileSync(clean, '{"type":"user","message":{"role":"user","content":"hi"}}\n');
    await writeArchiveCopy(marked, marked + '.zst');
    await writeArchiveCopy(clean, clean + '.zst');

    expect(await shouldSkipConversation(marked + '.zst')).toBe(true);
    expect(await shouldSkipConversation(clean + '.zst')).toBe(false);
  });

  it('shouldSkipConversation fails closed on a corrupt compressed archive', async () => {
    const bad = join(dir, 'bad.jsonl.zst');
    writeFileSync(bad, 'definitely not zstd');
    expect(await shouldSkipConversation(bad)).toBe(true);
  });

  it('parses a compressed archive to the same exchanges as the source, with the same ids as the plain path', async () => {
    const src = join(dir, 'session.jsonl');
    const exchange = (n: number) => [
      JSON.stringify({ type: 'user', uuid: `u${n}`, sessionId: 's', timestamp: `2026-01-0${n}T00:00:00Z`, message: { role: 'user', content: `question ${n}` } }),
      JSON.stringify({ type: 'assistant', uuid: `a${n}`, sessionId: 's', timestamp: `2026-01-0${n}T00:00:01Z`, message: { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: B64 }, { type: 'text', text: `answer ${n}` }] } }),
    ].join('\n') + '\n';
    writeFileSync(src, exchange(1) + exchange(2));
    const zst = src + '.zst';
    await writeArchiveCopy(src, zst);

    const fromSource = await parseConversation(src, 'proj', zst);
    const fromArchive = await parseConversation(zst, 'proj', zst);
    const legacyIds = (await parseConversation(src, 'proj', src)).map(e => e.id);

    expect(fromArchive).toEqual(fromSource);
    expect(fromArchive.map(e => [e.lineStart, e.lineEnd])).toEqual([[1, 2], [3, 4]]);
    expect(fromArchive.map(e => e.id)).toEqual(legacyIds);
    expect(existsSync(zst)).toBe(true);
  });
});
