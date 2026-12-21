/**
 * Dependency-free lexical ranking for mixed English / CJK content.
 *
 * - English / other alphabetic runs become lower-cased word tokens.
 * - Han runs become overlapping bigrams for queries; indexed documents also
 *   carry Han unigrams so that single-character queries still match.
 * - BM25 supplies term-frequency saturation, IDF and length normalization.
 * - Snapshots are multiplied by `stateWeight`; notes decay with age using a
 *   half-life measured from the frontmatter `created` timestamp.
 */

const HAN_RUN = /^(\p{Script=Han}+)$/u;
const HAN_SEGMENT_SPLIT = /(\p{Script=Han}+)/u;
const WORD_TOKEN = /[\p{L}\p{N}_]+/gu;

export interface TokenizeOptions {
  /** Include Han unigrams (used when indexing documents, not queries). */
  includeHanUnigrams?: boolean;
}

export function tokenize(text: string, options: TokenizeOptions = {}): string[] {
  const tokens: string[] = [];
  const lower = text.toLowerCase();
  for (const segment of lower.split(HAN_SEGMENT_SPLIT)) {
    if (segment === '') continue;
    if (HAN_RUN.test(segment)) {
      const chars = Array.from(segment);
      if (options.includeHanUnigrams) {
        for (const ch of chars) tokens.push(ch);
      }
      if (chars.length === 1) {
        if (!options.includeHanUnigrams) tokens.push(chars[0] as string);
      } else {
        for (let i = 0; i < chars.length - 1; i += 1) {
          tokens.push((chars[i] as string) + (chars[i + 1] as string));
        }
      }
    } else {
      for (const match of segment.matchAll(WORD_TOKEN)) {
        tokens.push(match[0]);
      }
    }
  }
  return tokens;
}

export type Layer = 'state' | 'notes';

export interface SearchDocument {
  id: string;
  layer: Layer;
  title: string;
  tags: string[];
  domain?: string;
  body: string;
  /** ISO timestamp shown to callers: created for notes, verified_at for state. */
  date: string;
  /** Epoch ms parsed from the same frontmatter field; drives note decay. */
  dateMs: number;
}

export interface RankOptions {
  stateWeight: number;
  /** Half-life in days for note decay. 0 disables decay. */
  notesHalfLifeDays: number;
  nowMs: number;
}

export interface RankedDocument {
  doc: SearchDocument;
  score: number;
}

const K1 = 1.2;
const B = 0.75;
const TITLE_WEIGHT = 3;
const TAG_WEIGHT = 2;
const BODY_WEIGHT = 1;

interface PreparedDoc {
  doc: SearchDocument;
  tf: Map<string, number>;
  length: number;
}

function addTokens(target: Map<string, number>, tokens: string[], weight: number): number {
  for (const token of tokens) {
    target.set(token, (target.get(token) ?? 0) + weight);
  }
  return tokens.length * weight;
}

function prepare(doc: SearchDocument): PreparedDoc {
  const tf = new Map<string, number>();
  let length = 0;
  length += addTokens(tf, tokenize(doc.title, { includeHanUnigrams: true }), TITLE_WEIGHT);
  // A snapshot's domain is already its title and was counted at TITLE_WEIGHT.
  // Do not feed it into the tag field a second time: that silently made a
  // snapshot's domain worth title(3) + domain(2) = 5x while notes' titles
  // stayed at 3x.
  length += addTokens(tf, tokenize(doc.tags.join(' '), { includeHanUnigrams: true }), TAG_WEIGHT);
  length += addTokens(tf, tokenize(doc.body, { includeHanUnigrams: true }), BODY_WEIGHT);
  return { doc, tf, length };
}

export function rankDocuments(documents: SearchDocument[], query: string, options: RankOptions): RankedDocument[] {
  const queryTokens = [...new Set(tokenize(query))];
  if (queryTokens.length === 0 || documents.length === 0) return [];

  const prepared = documents.map(prepare);
  const total = prepared.length;
  const avgLength = prepared.reduce((sum, item) => sum + item.length, 0) / total || 1;

  const df = new Map<string, number>();
  for (const term of queryTokens) {
    let count = 0;
    for (const item of prepared) {
      if (item.tf.has(term)) count += 1;
    }
    df.set(term, count);
  }

  const ranked: RankedDocument[] = [];
  for (const item of prepared) {
    let bm25 = 0;
    for (const term of queryTokens) {
      const tf = item.tf.get(term) ?? 0;
      if (tf === 0) continue;
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (total - docFreq + 0.5) / (docFreq + 0.5));
      const norm = tf * (K1 + 1) / (tf + K1 * (1 - B + B * (item.length / avgLength)));
      bm25 += idf * norm;
    }
    if (bm25 <= 0) continue;

    let multiplier = 1;
    if (item.doc.layer === 'state') {
      multiplier = options.stateWeight;
    } else if (options.notesHalfLifeDays > 0) {
      const ageDays = Math.max(0, options.nowMs - item.doc.dateMs) / 86_400_000;
      multiplier = Math.pow(0.5, ageDays / options.notesHalfLifeDays);
    }
    const score = bm25 * multiplier;
    if (score > 0) ranked.push({ doc: item.doc, score });
  }

  ranked.sort((a, b) => (b.score - a.score) || (a.doc.id < b.doc.id ? -1 : a.doc.id > b.doc.id ? 1 : 0));
  return ranked;
}

/** Build a short plain-text excerpt around the first query hit in the body. */
export function makeSnippet(body: string, query: string, maxChars = 200): string {
  const lowerBody = body.toLowerCase();
  const lowerQuery = query.trim().toLowerCase();
  const candidates = [lowerQuery, ...tokenize(query)].filter((c) => c.length > 0);
  let hit = -1;
  for (const candidate of candidates) {
    const index = lowerBody.indexOf(candidate);
    if (index !== -1 && (hit === -1 || index < hit)) hit = index;
  }
  const chars = Array.from(body);
  let start = 0;
  if (hit !== -1) {
    // indexOf returns UTF-16 code units; convert the prefix to code points so
    // the window is cut consistently on astral characters too. The hit sits
    // at ~25% of the window, so it is inside the excerpt for any maxChars >= 1.
    const hitCharIndex = Array.from(body.slice(0, hit)).length;
    start = Math.max(0, hitCharIndex - Math.floor(maxChars / 4));
  }
  const end = Math.min(chars.length, start + maxChars);
  let excerpt = chars.slice(start, end).join('').replace(/\s+/g, ' ').trim();
  if (start > 0) excerpt = `…${excerpt}`;
  if (end < chars.length) excerpt = `${excerpt}…`;
  return excerpt;
}
