import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { acquireFileLock, releaseFileLock, type FileLockHandle } from '../src/file-lock.js';
import { readArchiveText } from '../src/archive-io.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const COMPACT_CLI = join(REPO_ROOT, 'dist', 'compact-archive-cli.js');
const DISPATCHER = join(REPO_ROOT, 'cli', 'episodic-memory.js');

describe('compact-archive CLI', () => {
  let testDir: string;
  let archiveDir: string;
  let envOverrides: Record<string, string>;
  let lockPath: string;
  let heldLock: FileLockHandle | null = null;

  function run(script: string, args: string[]) {
    const env = { ...process.env, ...envOverrides };
    delete env.EPISODIC_MEMORY_DB_PATH;
    const result = spawnSync(process.execPath, [script, ...args], { env, timeout: 120_000, encoding: 'utf-8' });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-compact-cli-'));
    archiveDir = join(testDir, 'archive');
    mkdirSync(join(archiveDir, 'proj'), { recursive: true });
    mkdirSync(join(testDir, 'config', 'logs'), { recursive: true });
    envOverrides = {
      TEST_ARCHIVE_DIR: archiveDir,
      TEST_DB_PATH: join(testDir, 'test.db'),
      EPISODIC_MEMORY_CONFIG_DIR: join(testDir, 'config'),
    };
    lockPath = join(testDir, 'config', 'logs', 'episodic-memory-sync.lock');
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo'.padEnd(30000, 'A') } };
    writeFileSync(
      join(archiveDir, 'proj', 'one.jsonl'),
      [
        { type: 'user', message: { role: 'user', content: 'hello there' } },
        { type: 'user', message: { role: 'user', content: [image] } },
      ].map(l => JSON.stringify(l)).join('\n') + '\n'
    );
  });

  afterEach(() => {
    if (heldLock) {
      releaseFileLock(heldLock);
      heldLock = null;
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('is reachable through the episodic-memory dispatcher', () => {
    const result = run(DISPATCHER, ['compact-archive', '--help']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('compact-archive');
    expect(result.stdout).toContain('--dry-run');
  });

  it('--dry-run reports sizes and changes nothing', () => {
    const result = run(COMPACT_CLI, ['--dry-run']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Would convert 1 of 1 plain \.jsonl file/);
    expect(result.stdout).toMatch(/Size: [\d.]+ (KB|B) -> [\d.]+ (KB|B)/);
    expect(readdirSync(join(archiveDir, 'proj'))).toEqual(['one.jsonl']);
    expect(existsSync(join(testDir, 'test.db'))).toBe(false);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('converts the archive, prints before/after bytes and releases the lock', () => {
    const result = run(COMPACT_CLI, []);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Converted 1 of 1 plain \.jsonl file/);
    expect(result.stdout).toMatch(/Size: [\d.]+ KB -> [\d.]+ B /);
    expect(readdirSync(join(archiveDir, 'proj'))).toEqual(['one.jsonl.zst']);
    expect(readArchiveText(join(archiveDir, 'proj', 'one.jsonl.zst'))).toContain('<image omitted: image/png, 22 KB>');
    expect(existsSync(lockPath)).toBe(false);

    const again = run(COMPACT_CLI, []);
    expect(again.status).toBe(0);
    expect(again.stdout).toMatch(/Converted 0 of 0/);
  });

  it('refuses to run while the sync lock is held', () => {
    heldLock = acquireFileLock(lockPath);
    expect(heldLock).not.toBeNull();

    const result = run(COMPACT_CLI, []);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`pid ${process.pid}`);
    expect(readdirSync(join(archiveDir, 'proj'))).toEqual(['one.jsonl']);
  });

  it('rejects a bad --limit', () => {
    const result = run(COMPACT_CLI, ['--limit', 'many']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Invalid --limit');
  });
});
