/**
 * Minimal YAML-frontmatter reader/writer.
 *
 * asof-mcp deliberately supports a flat subset only: one `key: value` pair per
 * line, with string / boolean / null scalars. That keeps the on-disk contract
 * readable by humans and keeps the runtime dependency-free.
 */

export type FieldValue = string | boolean | null;
export type Frontmatter = Record<string, FieldValue>;

export class FrontmatterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FrontmatterError';
  }
}

export interface ParsedDocument {
  data: Frontmatter;
  body: string;
  /** True when the file ended with a newline. */
  trailingNewline: boolean;
}

function parseScalar(raw: string): FieldValue {
  const value = raw.trim();
  if (value === '') return '';
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) {
      throw new FrontmatterError(`Unterminated double-quoted value: ${value}`);
    }
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed !== 'string') {
        throw new FrontmatterError(`Expected a string value: ${value}`);
      }
      return parsed;
    } catch {
      throw new FrontmatterError(`Invalid double-quoted value: ${value}`);
    }
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) {
      throw new FrontmatterError(`Unterminated single-quoted value: ${value}`);
    }
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

/**
 * Split a document into its flat frontmatter map and Markdown body.
 * A UTF-8 BOM and CRLF line endings are tolerated.
 */
export function parseDocument(raw: string): ParsedDocument {
  const withoutBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const normalized = withoutBom.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines[0] !== '---') {
    throw new FrontmatterError('Missing opening frontmatter delimiter "---"');
  }
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === '---' || lines[i] === '...') {
      close = i;
      break;
    }
  }
  if (close === -1) {
    throw new FrontmatterError('Missing closing frontmatter delimiter "---"');
  }

  const data: Frontmatter = {};
  for (let i = 1; i < close; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (/^\s/.test(line)) {
      throw new FrontmatterError(`Nested YAML is not supported (line ${i + 1})`);
    }
    const colon = line.indexOf(':');
    if (colon <= 0) {
      throw new FrontmatterError(`Expected "key: value" (line ${i + 1})`);
    }
    const key = line.slice(0, colon).trim();
    if (key === '') {
      throw new FrontmatterError(`Empty key (line ${i + 1})`);
    }
    data[key] = parseScalar(line.slice(colon + 1));
  }

  let body = lines.slice(close + 1).join('\n');
  const trailingNewline = normalized.endsWith('\n');
  if (trailingNewline) body = body.slice(0, -1);
  // One conventional blank line separates the closing delimiter from the body.
  if (body.startsWith('\n')) body = body.slice(1);

  return { data, body, trailingNewline };
}

const UNSAFE_PLAIN = /^[\s\-?:,[\]{}#&*!|>'"%@`]/;
// A colon immediately followed by whitespace or end-of-line is a YAML mapping
// indicator; a value ending in ":" must be quoted even though our own parser
// would read it back unchanged.
const NEEDS_QUOTING = /:(?:\s|$)|\s#|[\n\r\t]|\s$/;

function serializeScalar(value: FieldValue): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === '') return '""';
  if (
    UNSAFE_PLAIN.test(value) ||
    NEEDS_QUOTING.test(value) ||
    value === '~' ||
    value === 'true' ||
    value === 'false' ||
    value === 'null' ||
    /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

export interface SerializeOptions {
  /** Ensure the produced document ends with exactly one newline. Default true. */
  trailingNewline?: boolean;
}

/**
 * Render frontmatter + body. A single blank line sits between the closing
 * delimiter and the body, matching the documented on-disk shape.
 */
export function serializeDocument(
  data: Frontmatter,
  body: string,
  options: SerializeOptions = {},
): string {
  const trailing = options.trailingNewline ?? true;
  const entries = Object.entries(data).map(([key, value]) => `${key}: ${serializeScalar(value)}`);
  let out = `---\n${entries.join('\n')}\n---\n\n${body}`;
  if (trailing) {
    out = out.replace(/\n*$/, '');
    out += '\n';
  }
  return out;
}

export function asString(value: FieldValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asBoolean(value: FieldValue | undefined): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}
