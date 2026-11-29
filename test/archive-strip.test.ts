import { describe, it, expect } from 'vitest';
import { stripLine, OMITTED } from '../src/archive-strip.js';

// ~3 KB of base64-looking text: 4000 chars => 3000 bytes => "3 KB".
const B64 = 'iVBORw0KGgo'.padEnd(4000, 'A');
const SIG = 'CAQSiwsKEAgU'.padEnd(2000, 'x');

function strip(value: unknown): unknown {
  return JSON.parse(stripLine(JSON.stringify(value)));
}

/** Walk a parsed JSON value by keys/indexes. */
function at(value: unknown, ...pathParts: Array<string | number>): unknown {
  let current: unknown = value;
  for (const part of pathParts) {
    current = (current as Record<string | number, unknown>)[part];
  }
  return current;
}

describe('stripLine: image payloads', () => {
  it('replaces data:image URIs anywhere (Codex input_image)', () => {
    const out = strip({
      type: 'response_item',
      payload: {
        type: 'message',
        content: [
          { type: 'input_text', text: 'look at this' },
          { type: 'input_image', image_url: `data:image/png;base64,${B64}` },
        ],
      },
    });
    expect(at(out, 'payload', 'content', 0, 'text')).toBe('look at this');
    expect(at(out, 'payload', 'content', 1, 'image_url')).toBe('<image omitted: image/png, 3 KB>');
  });

  it('replaces data URIs held in arrays of strings', () => {
    const out = strip({ images: [`data:image/jpeg;base64,${B64}`, 'plain'] });
    expect(at(out, 'images')).toEqual(['<image omitted: image/jpeg, 3 KB>', 'plain']);
  });

  it('replaces base64 source data of image and document blocks (Claude)', () => {
    const out = strip({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: B64 } },
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: B64 } },
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: B64 } }],
          },
        ],
      },
    });
    expect(at(out, 'message', 'content', 0, 'source')).toEqual({
      type: 'base64',
      media_type: 'image/jpeg',
      data: '<image omitted: image/jpeg, 3 KB>',
    });
    expect(at(out, 'message', 'content', 1, 'source', 'data')).toBe('<document omitted: application/pdf, 3 KB>');
    expect(at(out, 'message', 'content', 2, 'content', 0, 'source', 'data')).toBe('<image omitted: image/png, 3 KB>');
  });

  it('replaces Claude toolUseResult.file.base64 for images and pdfs', () => {
    const out = strip({
      type: 'user',
      toolUseResult: {
        type: 'image',
        file: { base64: B64, type: 'image/png', originalSize: 243331 },
      },
    });
    expect(at(out, 'toolUseResult', 'file')).toEqual({
      base64: '<image omitted: image/png, 3 KB>',
      type: 'image/png',
      originalSize: 243331,
    });

    const pdf = strip({ toolUseResult: { type: 'pdf', file: { filePath: '/a.pdf', base64: B64 } } });
    expect(at(pdf, 'toolUseResult', 'file', 'base64')).toBe('<document omitted: application/pdf, 3 KB>');
    expect(at(pdf, 'toolUseResult', 'file', 'filePath')).toBe('/a.pdf');
  });

  it('replaces MCP-style image content {type:"image", data, mimeType} but keeps blob: references', () => {
    const out = strip({
      type: 'message',
      message: {
        role: 'toolResult',
        content: [
          { type: 'image', data: B64, mimeType: 'image/webp' },
          { type: 'image', data: 'blob:sha256:' + 'ab'.repeat(32), mimeType: 'image/png' },
        ],
      },
    });
    expect(at(out, 'message', 'content', 0, 'data')).toBe('<image omitted: image/webp, 3 KB>');
    expect(at(out, 'message', 'content', 1, 'data')).toBe('blob:sha256:' + 'ab'.repeat(32));
  });

  it('replaces Codex generated-image results (raw base64) with a sniffed type', () => {
    const ended = strip({
      type: 'event_msg',
      payload: { type: 'image_generation_end', status: 'completed', result: B64, saved_path: '/x.png' },
    });
    expect(at(ended, 'payload', 'result')).toBe('<image omitted: image/png, 3 KB>');
    expect(at(ended, 'payload', 'saved_path')).toBe('/x.png');

    const item = strip({
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: { type: 'Extension', kind: 'image_gen.generation', result: '/9j/' + B64 },
      },
    });
    expect(at(item, 'payload', 'item', 'result')).toBe('<image omitted: image/jpeg, 3 KB>');
  });

  it('leaves unrelated `result` strings alone', () => {
    const value = { type: 'event_msg', payload: { type: 'exec_command_end', result: B64 } };
    const line = JSON.stringify(value);
    expect(stripLine(line)).toBe(line);
  });
});

describe('stripLine: reasoning payloads', () => {
  it('omits thinking signatures, thinkingSignature, thoughtSignature and encrypted_content', () => {
    const out = strip({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: SIG },
          { type: 'thinking', thinking: 'hmm', thinkingSignature: SIG },
          { type: 'toolCall', name: 'eval', thoughtSignature: SIG },
        ],
      },
      payload: { type: 'reasoning', summary: [], encrypted_content: 'gAAAAABp' + SIG },
    });
    expect(at(out, 'message', 'content', 0)).toEqual({ type: 'thinking', thinking: 'hmm', signature: OMITTED });
    expect(at(out, 'message', 'content', 1, 'thinkingSignature')).toBe(OMITTED);
    expect(at(out, 'message', 'content', 2, 'thoughtSignature')).toBe(OMITTED);
    expect(at(out, 'payload', 'encrypted_content')).toBe(OMITTED);
  });

  it('only treats `signature` as opaque when it looks like an encoded blob', () => {
    const line = JSON.stringify({ type: 'x', input: { signature: 'function add(a, b) { return a + b; }' } });
    expect(stripLine(line)).toBe(line);
    const short = JSON.stringify({ type: 'x', signature: 'abc' });
    expect(stripLine(short)).toBe(short);
  });

  it('omits nested encrypted_content (compaction history, provider payloads)', () => {
    const out = strip({
      type: 'compacted',
      payload: { replacement_history: [{ type: 'compaction', encrypted_content: 'gAAAAABp' + SIG }] },
    });
    expect(at(out, 'payload', 'replacement_history', 0, 'encrypted_content')).toBe(OMITTED);
  });
});

describe('stripLine: invariants', () => {
  it('returns lines with nothing to strip byte for byte (no re-serialisation)', () => {
    const line = '{"type":"user",  "message":{"role":"user","content":"an image of base64"}}';
    expect(stripLine(line)).toBe(line);
    expect(stripLine('')).toBe('');
  });

  it('keeps unparseable lines verbatim even when they mention targeted keys', () => {
    const broken = `{"type":"image","data":"${B64}`; // truncated JSON
    expect(stripLine(broken)).toBe(broken);
    expect(stripLine('not json base64 signature')).toBe('not json base64 signature');
  });

  it('always yields a single line', () => {
    const out = stripLine(JSON.stringify({ text: 'a\nb', image_url: `data:image/png;base64,${B64}` }));
    expect(out).not.toContain('\n');
  });

  it('is idempotent', () => {
    const once = stripLine(JSON.stringify({
      a: `data:image/png;base64,${B64}`,
      b: { type: 'base64', media_type: 'image/png', data: B64 },
      c: { type: 'thinking', signature: SIG },
      d: { type: 'image', data: B64, mimeType: 'image/png' },
      e: { base64: B64, type: 'image/png' },
    }));
    expect(stripLine(once)).toBe(once);
  });

  it('preserves every other field', () => {
    const value = {
      type: 'user',
      uuid: 'u1',
      n: 1.5,
      nested: { list: [1, 'two', null, true], emptyObj: {} },
      message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: B64 } }] },
    };
    const expected = structuredClone(value);
    expected.message.content[0].source.data = '<image omitted: image/png, 3 KB>';
    expect(strip(value)).toEqual(expected);
  });
});
