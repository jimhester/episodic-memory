import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { parseConversation } from '../src/parser.js';
import { getConversationSourceDirs } from '../src/paths.js';

function writeLines(path: string, lines: unknown[]): void {
  writeFileSync(path, lines.map(line => JSON.stringify(line)).join('\n'), 'utf-8');
}

describe('OMP (Oh My Pi) transcript parser', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-omp-parser-'));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('parses a linear pi-lineage session into ordered exchanges, extracting text and skipping thinking', async () => {
    const transcriptPath = join(testDir, 'omp-linear.jsonl');
    const lines = [
      // L1
      { type: 'session', id: 'omp_sess_linear', timestamp: '2026-01-01T00:00:00Z', cwd: '/work/pi-project' },
      // L2 — root user
      {
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: '2026-01-01T00:00:01Z',
        message: { role: 'user', content: [{ type: 'text', text: 'How does the tree walk work?' }] },
      },
      // L3 — assistant (thinking must be excluded)
      {
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-01-01T00:00:02Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'SECRET internal reasoning about the walk.' },
            { type: 'text', text: 'It follows parentId from leaf to root.' },
          ],
        },
      },
      // L4 — second user turn
      {
        type: 'message',
        id: 'u2',
        parentId: 'a1',
        timestamp: '2026-01-01T00:00:03Z',
        message: { role: 'user', content: [{ type: 'text', text: 'And then reverse it?' }] },
      },
      // L5 — leaf assistant
      {
        type: 'message',
        id: 'a2',
        parentId: 'u2',
        timestamp: '2026-01-01T00:00:04Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Yes, reverse to root->leaf order.' }] },
      },
    ];
    writeLines(transcriptPath, lines);

    const exchanges = await parseConversation(transcriptPath, 'fallback-project', transcriptPath);

    expect(exchanges).toHaveLength(2);
    expect(exchanges[0]).toMatchObject({
      project: 'pi-project',
      harness: 'omp',
      sessionId: 'omp_sess_linear',
      cwd: '/work/pi-project',
      userMessage: 'How does the tree walk work?',
      assistantMessage: 'It follows parentId from leaf to root.',
      timestamp: '2026-01-01T00:00:02Z',
      lineStart: 2,
      lineEnd: 3,
    });
    expect(exchanges[0].assistantMessage).not.toContain('SECRET');
    expect(exchanges[1]).toMatchObject({
      harness: 'omp',
      userMessage: 'And then reverse it?',
      assistantMessage: 'Yes, reverse to root->leaf order.',
      lineStart: 4,
      lineEnd: 5,
    });
  });

  it('follows the active path only, excluding abandoned regenerated branches', async () => {
    const transcriptPath = join(testDir, 'omp-branched.jsonl');
    const lines = [
      // L1
      { type: 'session', id: 'omp_sess_branch', timestamp: '2026-02-01T00:00:00Z', cwd: '/work/branchy' },
      // L2 — root user
      {
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: '2026-02-01T00:00:01Z',
        message: { role: 'user', content: [{ type: 'text', text: 'What is the capital of France?' }] },
      },
      // L3 — ABANDONED assistant answer (regenerated away); shares parent u1
      {
        type: 'message',
        id: 'a1_abandoned',
        parentId: 'u1',
        timestamp: '2026-02-01T00:00:02Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'The capital is BERLIN, definitely.' }] },
      },
      // L4 — SURVIVING assistant answer; also child of u1, appears after the abandoned one
      {
        type: 'message',
        id: 'a1_surviving',
        parentId: 'u1',
        timestamp: '2026-02-01T00:00:03Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'The capital is PARIS.' }] },
      },
      // L5 — user continues from the surviving branch
      {
        type: 'message',
        id: 'u2',
        parentId: 'a1_surviving',
        timestamp: '2026-02-01T00:00:04Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Tell me more.' }] },
      },
      // L6 — leaf (last message in file order): the active leaf
      {
        type: 'message',
        id: 'a2',
        parentId: 'u2',
        timestamp: '2026-02-01T00:00:05Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'PARIS sits on the Seine.' }] },
      },
    ];
    writeLines(transcriptPath, lines);

    const exchanges = await parseConversation(transcriptPath, 'fallback-project', transcriptPath);

    expect(exchanges).toHaveLength(2);
    const joined = exchanges.map(e => e.assistantMessage).join('\n');
    expect(joined).toContain('PARIS');
    expect(joined).not.toContain('BERLIN');
    // The surviving assistant is on line 4, not the abandoned line 3.
    expect(exchanges[0]).toMatchObject({
      userMessage: 'What is the capital of France?',
      assistantMessage: 'The capital is PARIS.',
      lineStart: 2,
      lineEnd: 4,
    });
    expect(exchanges[1]).toMatchObject({
      userMessage: 'Tell me more.',
      assistantMessage: 'PARIS sits on the Seine.',
      lineStart: 5,
      lineEnd: 6,
    });
  });

  it('skips title / session_init / custom line types without breaking parsing', async () => {
    const transcriptPath = join(testDir, 'omp-noise.jsonl');
    const lines = [
      // L1
      { type: 'session', id: 'omp_sess_noise', timestamp: '2026-03-01T00:00:00Z', cwd: '/work/noisy' },
      // L2 — noise
      { type: 'title', title: 'A generated title' },
      // L3 — user
      {
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: '2026-03-01T00:00:01Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Does noise break the parser?' }] },
      },
      // L4 — noise
      { type: 'session_init', foo: 'bar' },
      // L5 — assistant leaf
      {
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-03-01T00:00:02Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'No, noise lines are skipped.' }] },
      },
      // L6 — custom noise after the leaf
      { type: 'some_custom_type', payloadish: { x: 1 } },
    ];
    writeLines(transcriptPath, lines);

    const exchanges = await parseConversation(transcriptPath, 'fallback-project', transcriptPath);

    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]).toMatchObject({
      harness: 'omp',
      sessionId: 'omp_sess_noise',
      userMessage: 'Does noise break the parser?',
      assistantMessage: 'No, noise lines are skipped.',
      lineStart: 3,
      lineEnd: 5,
    });
  });

  it('detects OMP when a title line precedes the session header', async () => {
    // Current OMP writes a padded title record as line 1, before the session header.
    const transcriptPath = join(testDir, 'omp-title-first.jsonl');
    const lines = [
      // L1
      { type: 'title', v: 1, title: 'A generated title', source: 'auto', updatedAt: '2026-04-01T00:00:09Z', pad: '   ' },
      // L2
      { type: 'session', version: 3, id: 'omp_sess_title_first', timestamp: '2026-04-01T00:00:00Z', cwd: '/work/titled' },
      // L3
      { type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-04-01T00:00:00Z', model: 'anthropic/x' },
      // L4 — user
      {
        type: 'message',
        id: 'u1',
        parentId: 'm1',
        timestamp: '2026-04-01T00:00:01Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Is a leading title line OK?' }] },
      },
      // L5 — assistant leaf
      {
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-04-01T00:00:02Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Yes, it is still OMP.' }] },
      },
    ];
    writeLines(transcriptPath, lines);

    const exchanges = await parseConversation(transcriptPath, 'fallback-project', transcriptPath);

    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]).toMatchObject({
      harness: 'omp',
      sessionId: 'omp_sess_title_first',
      project: 'titled',
      userMessage: 'Is a leading title line OK?',
      assistantMessage: 'Yes, it is still OMP.',
      lineStart: 4,
      lineEnd: 5,
    });
  });

  it('walks the parent chain through non-message entries and tool results', async () => {
    // Real OMP chains every entry by parentId: settings changes, custom records,
    // and toolResult messages sit between user and assistant turns.
    const transcriptPath = join(testDir, 'omp-interleaved.jsonl');
    const lines = [
      // L1
      { type: 'session', version: 3, id: 'omp_sess_chain', timestamp: '2026-05-01T00:00:00Z', cwd: '/work/chain' },
      // L2
      { type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-05-01T00:00:00Z', model: 'anthropic/x' },
      // L3
      { type: 'thinking_level_change', id: 't1', parentId: 'm1', timestamp: '2026-05-01T00:00:00Z', thinkingLevel: 'low' },
      // L4 — user
      {
        type: 'message', id: 'u1', parentId: 't1', timestamp: '2026-05-01T00:00:01Z',
        message: { role: 'user', content: [{ type: 'text', text: 'List the files.' }] },
      },
      // L5 — assistant tool call (no text)
      {
        type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-05-01T00:00:02Z',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] },
      },
      // L6
      { type: 'custom', customType: 'tool_execution_start', id: 'x1', parentId: 'a1', timestamp: '2026-05-01T00:00:02Z' },
      // L7 — tool result
      {
        type: 'message', id: 'r1', parentId: 'x1', timestamp: '2026-05-01T00:00:03Z',
        message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'a.txt b.txt' }] },
      },
      // L8 — assistant answer
      {
        type: 'message', id: 'a2', parentId: 'r1', timestamp: '2026-05-01T00:00:04Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'There are two files.' }] },
      },
      // L9 — user follow-up behind another settings change
      { type: 'thinking_level_change', id: 't2', parentId: 'a2', timestamp: '2026-05-01T00:00:05Z', thinkingLevel: 'high' },
      // L10
      {
        type: 'message', id: 'u2', parentId: 't2', timestamp: '2026-05-01T00:00:06Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Thanks.' }] },
      },
      // L11
      {
        type: 'message', id: 'a3', parentId: 'u2', timestamp: '2026-05-01T00:00:07Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'You are welcome.' }] },
      },
    ];
    writeLines(transcriptPath, lines);

    const exchanges = await parseConversation(transcriptPath, 'fallback-project', transcriptPath);

    expect(exchanges).toHaveLength(2);
    expect(exchanges[0]).toMatchObject({
      harness: 'omp',
      userMessage: 'List the files.',
      assistantMessage: 'There are two files.',
      lineStart: 4,
      lineEnd: 8,
    });
    expect(exchanges[0].assistantMessage).not.toContain('a.txt');
    expect(exchanges[1]).toMatchObject({
      userMessage: 'Thanks.',
      assistantMessage: 'You are welcome.',
      lineStart: 10,
      lineEnd: 11,
    });
  });
});

describe('OMP source directory discovery', () => {
  let testDir: string;
  let originalOmpHome: string | undefined;
  let originalTestProjectsDir: string | undefined;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-omp-paths-'));
    originalOmpHome = process.env.OMP_HOME;
    originalTestProjectsDir = process.env.TEST_PROJECTS_DIR;
    delete process.env.TEST_PROJECTS_DIR;
  });

  afterEach(() => {
    if (originalOmpHome === undefined) delete process.env.OMP_HOME;
    else process.env.OMP_HOME = originalOmpHome;
    if (originalTestProjectsDir === undefined) delete process.env.TEST_PROJECTS_DIR;
    else process.env.TEST_PROJECTS_DIR = originalTestProjectsDir;
    rmSync(testDir, { recursive: true, force: true });
  });

  it('includes ~/.omp/agent/sessions (via OMP_HOME) when it exists', () => {
    process.env.OMP_HOME = testDir;
    const sessionsDir = join(testDir, 'agent', 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    expect(getConversationSourceDirs(['omp'])).toEqual([sessionsDir]);
  });
});
