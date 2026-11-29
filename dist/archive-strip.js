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
export const OMITTED = '<omitted>';
const MEDIA_PLACEHOLDER_RE = /^<(?:image|document|data) omitted: /;
const BASE64_RE = /^[A-Za-z0-9+/=_-]+$/;
/** Cheap substring gate: a line with none of these cannot contain a targeted shape. */
const LINE_MARKERS = ['base64', 'image', 'ignature', 'encrypted_content'];
/** Loose keys (`base64`, `result`) only count when the string is big enough to be a payload. */
const MIN_LOOSE_PAYLOAD_CHARS = 1024;
const MIN_SIGNATURE_CHARS = 64;
function base64Kb(chars) {
    return Math.max(1, Math.round((chars * 0.75) / 1024));
}
function mediaPlaceholder(mediaType, payloadChars) {
    const kind = mediaType.startsWith('image/') ? 'image' : mediaType === 'application/pdf' ? 'document' : 'data';
    return `<${kind} omitted: ${mediaType}, ${base64Kb(payloadChars)} KB>`;
}
/** Image type from the first base64 characters (raw payloads carry no media type). */
function sniffImageType(b64) {
    if (b64.startsWith('iVBOR'))
        return 'image/png';
    if (b64.startsWith('/9j/'))
        return 'image/jpeg';
    if (b64.startsWith('UklGR'))
        return 'image/webp';
    if (b64.startsWith('R0lGOD'))
        return 'image/gif';
    return 'image/png';
}
function mimeOf(value) {
    return typeof value === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(value) ? value : undefined;
}
function stripDataUri(v) {
    if (!v.startsWith('data:image/'))
        return undefined;
    const marker = v.indexOf(';base64,');
    if (marker < 0 || marker > 100)
        return undefined;
    return mediaPlaceholder(v.slice(5, marker), v.length - marker - ';base64,'.length);
}
function isUnstripped(v) {
    return v.length > 0 && !MEDIA_PLACEHOLDER_RE.test(v) && !v.startsWith('blob:');
}
/** Replacement for `o[key]` (a string), or undefined to keep it. */
function stripField(o, key, v, parentType) {
    const uri = stripDataUri(v);
    if (uri !== undefined)
        return uri;
    switch (key) {
        case 'thinkingSignature':
        case 'thoughtSignature':
        case 'encrypted_content':
            return v.length > 0 && v !== OMITTED ? OMITTED : undefined;
        case 'signature':
            return v.length >= MIN_SIGNATURE_CHARS && BASE64_RE.test(v) ? OMITTED : undefined;
        case 'data':
            if (o.type === 'base64' && typeof o.media_type === 'string' && isUnstripped(v)) {
                return mediaPlaceholder(o.media_type, v.length);
            }
            if (o.type === 'image' && isUnstripped(v)) {
                return mediaPlaceholder(mimeOf(o.mimeType) ?? mimeOf(o.mime_type) ?? mimeOf(o.media_type) ?? sniffImageType(v), v.length);
            }
            return undefined;
        case 'base64':
            if (v.length >= MIN_LOOSE_PAYLOAD_CHARS && isUnstripped(v)) {
                const media = mimeOf(o.type) ??
                    mimeOf(o.mimeType) ??
                    mimeOf(o.media_type) ??
                    (parentType === 'pdf' ? 'application/pdf' : parentType === 'image' ? sniffImageType(v) : 'application/octet-stream');
                return mediaPlaceholder(media, v.length);
            }
            return undefined;
        case 'result': {
            const generatedImage = o.type === 'image_generation_end' ||
                (o.type === 'Extension' && typeof o.kind === 'string' && o.kind.startsWith('image_gen'));
            if (generatedImage && v.length >= MIN_LOOSE_PAYLOAD_CHARS && isUnstripped(v)) {
                return mediaPlaceholder(sniffImageType(v), v.length);
            }
            return undefined;
        }
    }
    return undefined;
}
/** Strip targeted payloads under `value` in place; returns true if anything changed. */
function walk(value, parentType) {
    let changed = false;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            const item = value[i];
            if (typeof item === 'string') {
                const uri = stripDataUri(item);
                if (uri !== undefined) {
                    value[i] = uri;
                    changed = true;
                }
            }
            else if (item !== null && typeof item === 'object') {
                if (walk(item, parentType))
                    changed = true;
            }
        }
        return changed;
    }
    if (value !== null && typeof value === 'object') {
        const o = value;
        const type = typeof o.type === 'string' ? o.type : undefined;
        for (const key of Object.keys(o)) {
            const v = o[key];
            if (typeof v === 'string') {
                const replacement = stripField(o, key, v, parentType);
                if (replacement !== undefined) {
                    o[key] = replacement;
                    changed = true;
                }
            }
            else if (v !== null && typeof v === 'object') {
                if (walk(v, type))
                    changed = true;
            }
        }
    }
    return changed;
}
/**
 * Strip one JSONL line. Never changes the number of lines: the result is a
 * single line (JSON.stringify escapes embedded newlines). Unparseable lines and
 * lines with nothing to strip come back unchanged, byte for byte.
 */
export function stripLine(line) {
    if (!LINE_MARKERS.some(marker => line.includes(marker)))
        return line;
    let parsed;
    try {
        parsed = JSON.parse(line);
    }
    catch {
        return line;
    }
    if (parsed === null || typeof parsed !== 'object')
        return line;
    return walk(parsed, undefined) ? JSON.stringify(parsed) : line;
}
