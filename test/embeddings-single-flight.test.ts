import { describe, it, expect, vi } from 'vitest';

// A shared HTTP server answers several MCP sessions at once, so their first
// searches can ask for the embedding model concurrently. Each load holds a full
// copy of the model, so concurrent callers must share one load.
// The load stays pending until the test opens this gate, so every caller
// arrives while the first load is in flight.
let openGate!: () => void;
const gate = new Promise<void>((resolve) => {
  openGate = resolve;
});
const pipeline = vi.fn(async () => {
  await gate;
  return async () => ({ data: new Float32Array([0.5]) });
});

vi.mock('@huggingface/transformers', () => ({
  env: {},
  pipeline,
}));

import { generateEmbedding, initEmbeddings } from '../src/embeddings.js';

describe('embeddings — concurrent first use', () => {
  it('loads the model once for concurrent callers', async () => {
    const calls = Promise.all([initEmbeddings(), generateEmbedding('a'), generateEmbedding('b')]);
    // Run every pending microtask so all three callers reach the loader
    // before it completes.
    await new Promise((resolve) => setImmediate(resolve));
    openGate();
    await calls;
    expect(pipeline).toHaveBeenCalledTimes(1);
  });
});
