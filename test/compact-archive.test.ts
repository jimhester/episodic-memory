import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync, utimesSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type Database from 'better-sqlite3';
import { initDatabase, insertExchange } from '../src/db.js';
import { parseConversation } from '../src/parser.js';
import { searchConversations, formatResults } from '../src/search.js';
import { formatConversationAsMarkdown } from '../src/show.js';
import { compactArchive } from '../src/compact-archive.js';
import { readArchiveLines, readArchiveText, writeArchiveCopy } from '../src/archive-io.js';
import { syncConversations } from '../src/sync.js';
import { suppressConsole } from './test-utils.js';

const B64 = 'iVBORw0KGgo'.padEnd(60000, 'A');
const SIG = 'CAQSiwsKEAgU'.padEnd(3000, 'x');
const FAKE_EMBEDDING = new Array(384).fill(0.01);

function claudeSession(sessionId: string, topic: string): string {
  const exchange = (n: number) => [
    JSON.stringify({
      type: 'user', uuid: `u${n}`, sessionId, cwd: '/p', timestamp: `2026-01-0${n}T00:00:00.000Z`,
      message: { role: 'user', content: `Question ${n} about ${topic}` },
    }),
    JSON.stringify({
      type: 'user', uuid: `s${n}`, sessionId, timestamp: `2026-01-0${n}T00:00:00.500Z`,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: B64 } }] }] },
    }),
    JSON.stringify({
      type: 'assistant', uuid: `a${n}`, sessionId, timestamp: `2026-01-0${n}T00:00:01.000Z`,
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: SIG }, { type: 'text', text: `Answer ${n} about ${topic}` }] },
    }),
  ].join('\n') + '\n';
  return exchange(1) + exchange(2);
}

function codexSession(): string {
  return [
    { timestamp: '2026-02-01T00:00:00Z', type: 'session_meta', payload: { id: '019aaaaa-0000-7000-8000-000000000001', cwd: '/p', timestamp: '2026-02-01T00:00:00Z' } },
    { timestamp: '2026-02-01T00:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'codex question about zstd' }, { type: 'input_image', image_url: `data:image/png;base64,${B64}` }] } },
    { timestamp: '2026-02-01T00:00:02Z', type: 'response_item', payload: { type: 'reasoning', summary: [], encrypted_content: 'gAAAAABp' + SIG } },
    { timestamp: '2026-02-01T00:00:03Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'codex answer about zstd' }] } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n';
}

function countLinesSync(path: string): number {
  return readFileSync(path, 'utf-8').split('\n').length - 1;
}

describe('compact-archive', () => {
  let testDir: string;
  let archiveDir: string;
  let db: Database.Database;
  let restoreConsole: () => void;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-compact-'));
    archiveDir = join(testDir, 'archive');
    mkdirSync(archiveDir, { recursive: true });
    mkdirSync(join(testDir, 'config'), { recursive: true });
    process.env.TEST_ARCHIVE_DIR = archiveDir;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = join(testDir, 'config');
    process.env.TEST_DB_PATH = join(testDir, 'test.db');
    restoreConsole = suppressConsole();
    db = initDatabase();
  });

  afterEach(() => {
    restoreConsole();
    try { db.close(); } catch {}
    delete process.env.TEST_ARCHIVE_DIR;
    delete process.env.EPISODIC_MEMORY_CONFIG_DIR;
    delete process.env.TEST_DB_PATH;
    rmSync(testDir, { recursive: true, force: true });
  });

  /** Put a plain legacy archive file in place, index it the old way and give it a summary. */
  async function seedLegacy(project: string, name: string, content: string, mtime: Date) {
    mkdirSync(join(archiveDir, project), { recursive: true });
    const archivePath = join(archiveDir, project, `${name}.jsonl`);
    writeFileSync(archivePath, content);
    utimesSync(archivePath, mtime, mtime);
    writeFileSync(join(archiveDir, project, `${name}-summary.txt`), `Summary of ${name}`);
    const exchanges = await parseConversation(archivePath, project, archivePath);
    for (const exchange of exchanges) insertExchange(db, exchange, FAKE_EMBEDDING);
    return { archivePath, exchanges };
  }

  function rows() {
    return db.prepare('SELECT id, archive_path, line_start, line_end FROM exchanges ORDER BY archive_path, line_start').all() as
      Array<{ id: string; archive_path: string; line_start: number; line_end: number }>;
  }

  it('converts legacy files, repoints the index, keeps ids, summaries, mtimes and line numbers', async () => {
    const mtime = new Date('2026-03-04T05:06:07.000Z');
    const claude = await seedLegacy('proj-a', 'sess-1', claudeSession('sess-1', 'warp drives'), mtime);
    await seedLegacy('proj-a/nested', 'sub-1', claudeSession('sub-1', 'subagent chatter'), mtime);
    await seedLegacy('proj-b', 'rollout-1', codexSession(), mtime);
    const before = rows();
    const originalBytes = statSync(claude.archivePath).size;
    const originalLines = countLinesSync(claude.archivePath);
    expect(before.length).toBeGreaterThan(0);

    const result = await compactArchive({ archiveDir, db });

    expect(result.found).toBe(3);
    expect(result.converted).toBe(3);
    expect(result.failed).toEqual([]);
    expect(result.bytesAfter).toBeLessThan(result.bytesBefore / 10);
    expect(result.rowsRepointed).toBe(before.length);

    const zst = claude.archivePath + '.zst';
    expect(existsSync(claude.archivePath)).toBe(false);
    expect(existsSync(zst)).toBe(true);
    expect(statSync(zst).size).toBeLessThan(originalBytes / 10);
    expect(Math.abs(statSync(zst).mtimeMs - mtime.getTime())).toBeLessThan(2);
    expect(readFileSync(join(archiveDir, 'proj-a', 'sess-1-summary.txt'), 'utf-8')).toBe('Summary of sess-1');
    expect(existsSync(join(archiveDir, 'proj-a', 'sess-1-summary.txt.zst'))).toBe(false);

    // Same ids and line ranges; only the path changed.
    const after = rows();
    expect(after.map(r => [r.id, r.line_start, r.line_end])).toEqual(before.map(r => [r.id, r.line_start, r.line_end]));
    expect(after.every(r => r.archive_path.endsWith('.jsonl.zst'))).toBe(true);

    // Content: payloads gone, everything else (and the line count) intact.
    const text = readArchiveText(zst);
    expect(text).not.toContain(B64.slice(0, 200));
    expect(text).toContain('<image omitted: image/png, 44 KB>');
    expect(text).toContain('Answer 2 about warp drives');
    expect(text.split('\n').length - 1).toBe(originalLines);
    expect(readdirSync(join(archiveDir, 'proj-b')).sort()).toEqual(['rollout-1-summary.txt', 'rollout-1.jsonl.zst']);
    const codex = readArchiveText(join(archiveDir, 'proj-b', 'rollout-1.jsonl.zst'));
    expect(codex).toContain('<image omitted: image/png, 44 KB>');
    expect(codex).toContain('"encrypted_content":"<omitted>"');
  });

  it('keeps search and show working on the compacted archive', async () => {
    await seedLegacy('proj-a', 'sess-1', claudeSession('sess-1', 'warp drives'), new Date('2026-03-04T05:06:07Z'));
    await compactArchive({ archiveDir, db });
    db.close();

    const results = await searchConversations('warp drives', { mode: 'text', limit: 5 });
    expect(results.length).toBeGreaterThan(0);
    const archivePath = results[0].exchange.archivePath;
    expect(archivePath).toBe(join(archiveDir, 'proj-a', 'sess-1.jsonl.zst'));
    expect(results[0].summary).toBe('Summary of sess-1');

    const formatted = await formatResults(results);
    expect(formatted).toContain(`in ${archivePath}`);
    expect(formatted).toMatch(/\([\d.]+KB, 6 lines\)/);

    const markdown = formatConversationAsMarkdown(readArchiveText(archivePath));
    expect(markdown).toContain('Question 1 about warp drives');
    expect(markdown).toContain('Answer 2 about warp drives');
    db = initDatabase();
  });

  it('dry run reports sizes and changes nothing', async () => {
    const legacy = await seedLegacy('proj-a', 'sess-1', claudeSession('sess-1', 'warp drives'), new Date('2026-03-04T05:06:07Z'));
    const original = readFileSync(legacy.archivePath);
    const before = rows();

    const result = await compactArchive({ archiveDir, dryRun: true });

    expect(result.converted).toBe(1);
    expect(result.bytesBefore).toBe(original.length);
    expect(result.bytesAfter).toBeGreaterThan(0);
    expect(result.bytesAfter).toBeLessThan(result.bytesBefore / 10);
    expect(readFileSync(legacy.archivePath)).toEqual(original);
    expect(existsSync(legacy.archivePath + '.zst')).toBe(false);
    expect(rows()).toEqual(before);
  });

  it('is idempotent: a second run finds nothing to do', async () => {
    await seedLegacy('proj-a', 'sess-1', claudeSession('sess-1', 'warp drives'), new Date('2026-03-04T05:06:07Z'));
    await compactArchive({ archiveDir, db });
    const rowsAfterFirst = rows();

    const second = await compactArchive({ archiveDir, db });

    expect(second).toMatchObject({ found: 0, converted: 0, failed: [], bytesBefore: 0, bytesAfter: 0, rowsRepointed: 0 });
    expect(rows()).toEqual(rowsAfterFirst);
  });

  it('honours --limit and resumes with the rest on the next run', async () => {
    const when = new Date('2026-03-04T05:06:07Z');
    await seedLegacy('p', 'one', claudeSession('one', 'alpha'), when);
    await seedLegacy('p', 'two', claudeSession('two', 'beta'), when);
    await seedLegacy('p', 'three', claudeSession('three', 'gamma'), when);

    const first = await compactArchive({ archiveDir, db, limit: 2 });
    expect(first.converted).toBe(2);
    expect(readdirSync(join(archiveDir, 'p')).filter(f => f.endsWith('.jsonl'))).toHaveLength(1);

    const second = await compactArchive({ archiveDir, db });
    expect(second.converted).toBe(1);
    expect(readdirSync(join(archiveDir, 'p')).filter(f => f.endsWith('.jsonl'))).toHaveLength(0);
    expect(rows().every(r => r.archive_path.endsWith('.jsonl.zst'))).toBe(true);
  });

  it('resumes a run interrupted after the rename but before the index update and delete', async () => {
    const legacy = await seedLegacy('proj-a', 'sess-1', claudeSession('sess-1', 'warp drives'), new Date('2026-03-04T05:06:07Z'));
    await writeArchiveCopy(legacy.archivePath, legacy.archivePath + '.zst'); // what the interrupted run left
    expect(rows().every(r => r.archive_path === legacy.archivePath)).toBe(true);

    const result = await compactArchive({ archiveDir, db });

    expect(result.converted).toBe(1);
    expect(result.rowsRepointed).toBeGreaterThan(0);
    expect(existsSync(legacy.archivePath)).toBe(false);
    expect(rows().every(r => r.archive_path === legacy.archivePath + '.zst')).toBe(true);
  });

  it('rewrites a leftover destination whose line count is wrong and removes stale temp files', async () => {
    const legacy = await seedLegacy('proj-a', 'sess-1', claudeSession('sess-1', 'warp drives'), new Date('2026-03-04T05:06:07Z'));
    const partial = join(testDir, 'partial.jsonl');
    writeFileSync(partial, '{"only":"one line"}\n');
    await writeArchiveCopy(partial, legacy.archivePath + '.zst');
    const staleTemp = legacy.archivePath + '.zst.tmp.99999';
    writeFileSync(staleTemp, 'garbage');

    const result = await compactArchive({ archiveDir, db });

    expect(result.failed).toEqual([]);
    expect(result.staleTempFilesRemoved).toBe(1);
    expect(existsSync(staleTemp)).toBe(false);
    const lines: string[] = [];
    for await (const line of readArchiveLines(legacy.archivePath + '.zst')) lines.push(line);
    expect(lines).toHaveLength(6);
  });

  it('keeps one archive file per conversation when sync runs before and after compaction', async () => {
    const when = new Date('2026-03-04T05:06:07Z');
    const sourceDir = join(testDir, 'source');
    mkdirSync(join(sourceDir, 'proj-a'), { recursive: true });
    const content = claudeSession('sess-1', 'warp drives');
    writeFileSync(join(sourceDir, 'proj-a', 'sess-1.jsonl'), content);
    utimesSync(join(sourceDir, 'proj-a', 'sess-1.jsonl'), when, when);
    const legacy = await seedLegacy('proj-a', 'sess-1', content, new Date('2026-01-01T00:00:00Z'));

    // Before compaction the legacy file is still the conversation's archive file.
    await syncConversations(sourceDir, archiveDir, { skipIndex: true, skipSummaries: true });
    expect(readdirSync(join(archiveDir, 'proj-a')).filter(f => f.startsWith('sess-1.'))).toEqual(['sess-1.jsonl']);

    await compactArchive({ archiveDir, db });
    const rowsAfterCompaction = rows();

    // After it, sync recognises the .zst copy as current and writes nothing new.
    const result = await syncConversations(sourceDir, archiveDir, { skipIndex: true, skipSummaries: true });
    expect(result.copied).toBe(0);
    expect(readdirSync(join(archiveDir, 'proj-a')).filter(f => f.startsWith('sess-1.'))).toEqual(['sess-1.jsonl.zst']);
    expect(rows()).toEqual(rowsAfterCompaction);

    // A newer source refreshes the compressed copy in place.
    const later = new Date('2026-04-01T00:00:00Z');
    writeFileSync(join(sourceDir, 'proj-a', 'sess-1.jsonl'), content + claudeSession('sess-1', 'extra').split('\n').slice(0, 3).join('\n') + '\n');
    utimesSync(join(sourceDir, 'proj-a', 'sess-1.jsonl'), later, later);
    const refreshed = await syncConversations(sourceDir, archiveDir, { skipIndex: true, skipSummaries: true });
    expect(refreshed.copied).toBe(1);
    expect(readdirSync(join(archiveDir, 'proj-a')).filter(f => f.startsWith('sess-1.'))).toEqual(['sess-1.jsonl.zst']);
    expect(readArchiveText(legacy.archivePath + '.zst').split('\n').length - 1).toBe(9);
  });
});
