/**
 * Payload stripping for archived transcripts.
 *
 * About three quarters of the raw transcript bytes are base64 images and
 * opaque reasoning blobs that search never indexes and `show` never renders.
 * `stripLine` replaces exactly those known fields with short placeholders so
 * the archive keeps every line (parsers index by line number) but not the bulk.
 *
 * Only known shapes are touched; base64-looking strings elsewhere are left
 * alone. A line that fails to parse, or holds nothing to strip, is returned
 * verbatim.
 *
 * Shapes covered (found in real Claude, Codex, OMP and opencode transcripts):
 *   image data
 *     - any string `data:image/<type>;base64,<payload>` (Codex `input_image.image_url`, ...)
 *     - `{type:"base64", media_type, data}` (Claude `source` of image/document blocks)
 *     - `{type:"image", data, mimeType}` (MCP image content as stored by Codex and OMP;
 *       `blob:` references are already tiny and kept)
 *     - `{base64, type:"image/png"}` / pdf `{file:{base64}}` (Claude `toolUseResult.file`)
 *     - Codex generated images: `payload.result` of `image_generation_end` and `item.result`
 *       of an `image_gen.*` Extension item (raw base64, no data: prefix)
 *   opaque reasoning state (replaced by "<omitted>")
 *     - `signature` (Claude/OMP thinking blocks, OMP Anthropic compaction), `thinkingSignature`,
 *       `thoughtSignature` (Gemini tool calls), Codex/OMP `encrypted_content`
 */
export declare const OMITTED = "<omitted>";
/**
 * Strip one JSONL line. Never changes the number of lines: the result is a
 * single line (JSON.stringify escapes embedded newlines). Unparseable lines and
 * lines with nothing to strip come back unchanged, byte for byte.
 */
export declare function stripLine(line: string): string;
