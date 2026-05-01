import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

vi.mock('@xenova/transformers', () => ({
  pipeline: vi.fn(async () => async () => ({ data: new Float32Array([0.1, 0.2]) })),
}));

describe('stdio-safe logging', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes embedding progress to stderr instead of stdout', async () => {
    const { initEmbeddings } = await import('../src/embeddings.js');

    await initEmbeddings();

    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('Loading embedding model (first run may take time)...');
    expect(errorSpy).toHaveBeenCalledWith('Embedding model loaded');
  });

  it('writes database migration progress to stderr instead of stdout', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'episodic-memory-logging-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const db = new Database(dbPath);

    try {
      db.exec(`
        CREATE TABLE exchanges (
          id TEXT PRIMARY KEY,
          project TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          user_message TEXT NOT NULL,
          assistant_message TEXT NOT NULL,
          archive_path TEXT NOT NULL,
          line_start INTEGER NOT NULL,
          line_end INTEGER NOT NULL,
          embedding BLOB
        )
      `);

      const { migrateSchema } = await import('../src/db.js');
      migrateSchema(db);

      expect(logSpy).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith('Migration complete.');
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Migrating schema: adding last_indexed column...')
      );
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
