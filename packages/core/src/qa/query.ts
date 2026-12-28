import type { LLMAdapter } from '../adapters/types';
import type { ChatMessage, ChatRequest, MetaJson, ToolCall } from '../types';
import type { Store } from '../storage/store';
import type { SearchIndex, SearchResult } from '../search/index';
import { readIndex } from '../compile/index_md';
import { conceptMetaPath } from '../storage/paths';

export interface AskOptions {
  question: string;
  store: Store;
  index: SearchIndex;
  adapter: LLMAdapter;
  model: string;
  max_iterations?: number;
  max_candidates?: number;
  history?: Array<{ role: 'user' | 'assistant'; text: string }>;
  maxSourceChars?: number; // budget for source content, derived from model context window
  /**
   * When provided, skip BM25 retrieval and use exactly these slugs as context.
   * Used by /api/search/ask to ground answers on the user's current search results.
   */
  forcedContextSlugs?: string[];
}

export interface CitedSource {
  n: number;
  slug: string;
  title: string;
  path: string;
  one_liner: string;
  /** 'source' = user-written / captured material; 'wiki' = AI-written synthesis. */
  layer: 'source' | 'wiki';
}

export type QAEvent =
  | { kind: 'progress'; phase: string; detail?: string }
  | { kind: 'sources'; sources: CitedSource[] }
  | { kind: 'delta'; text: string }
  /** Reasoning stream from thinking models — show as progress, not answer text. */
  | { kind: 'thinking'; text: string }
  | {
      kind: 'done';
      citations: Array<{ path: string; title: string }>;
      sources: CitedSource[];
      usage: { input_tokens: number; output_tokens: number };
      budget: RetrievalBudget;
    }
  | { kind: 'error'; error: string };

/**
 * How much of the retrieved text actually reached the model. Without this a
 * page can be silently clipped or dropped and the model answers "no
 * information" while the pipeline held the answer.
 */
export interface RetrievalBudget {
  /** Sum of full body lengths loaded for the prompt, before any truncation. */
  retrievedChars: number;
  /** Characters actually placed into source blocks. */
  sentChars: number;
  /**
   * Project-relative paths (notes: candidate path; raw sources: `raw:<id>`)
   * whose body was truncated or dropped because the budget ran out.
   * De-duplicated, in encounter order.
   */
  clipped: string[];
  /**
   * Project-relative paths of cited source files (`[@path]` in a wiki page)
   * that were followed and placed in the prompt. De-duplicated, in encounter
   * order. Empty when nothing was followed.
   */
  followed: string[];
}

const READ_FILE_TOOL = {
  name: 'read_file',
  description: 'Read the full content of a wiki file. Use sparingly — only files you actually need.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Wiki file path, e.g. wiki/concepts/rag.md' },
    },
    required: ['path'],
  },
};

const FALLBACK_QA = `You are MindBase, the user's personal knowledge assistant.

EVERY factual claim in your answer MUST end with a citation marker like [1] or [2][5]. The candidate documents are listed with bracket numbers — use those EXACT numbers.

Multi-source claim: [1][3]. Single-source claim: [1]. Place markers at end of sentences, before the period.

If you cannot cite a claim from the sources provided, do not state the claim. If the wiki doesn't cover the answer, say so plainly without inventing facts.

EXCEPTION — small talk and meta questions: if the user greets you or asks about you rather than about their wiki ("hello", "who are you", "what can you do"), answer briefly and naturally in one or two sentences — you are MindBase, the assistant that maintains and answers from their personal wiki. No citations, and do not summarize the wiki material unless they asked about it.

LAYERS: candidates marked [source] are the user's own notes and captured material; [wiki] pages are AI-written synthesis derived from them. When both cover a claim, cite the [source]. Do not let a [wiki] page be the only support for a factual claim when a [source] candidate covers it.`;

async function loadQAInstructions(store: Store): Promise<string> {
  try {
    return await store.readText('schema/query.md');
  } catch {
    return FALLBACK_QA;
  }
}

interface CandidateSummary {
  path: string;
  title: string;
  one_liner: string;
}

const SOURCE_BOOST = 1.2;

/** Deterministic citation marker written by every AI page: `[@sources/...md]`. */
const CITATION_RE = /\[@([^\]\s]+)\]/g;

/** How many cited source files a single answer may pull in behind the wiki pages. */
const MAX_FOLLOWED = 3;

/**
 * Re-rank BM25 hits so the user's own material (type 'source') edges out
 * AI-written pages of similar relevance. Looks at the top 2*limit hits,
 * boosts sources, then stable-sorts by score and slices to limit. Pure.
 */
export function preferSources(hits: SearchResult[], limit: number): SearchResult[] {
  return hits
    .slice(0, limit * 2)
    .map((h) => (h.type === 'source' ? { ...h, score: h.score * SOURCE_BOOST } : h))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function layerOf(type: SearchResult['type']): CitedSource['layer'] {
  return type === 'source' ? 'source' : 'wiki';
}

export async function loadCandidateSummaries(
  store: Store,
  paths: string[],
  excludeVisibility: string[] = ['pii'],
): Promise<CandidateSummary[]> {
  const out: CandidateSummary[] = [];
  for (const p of paths) {
    if (!p.startsWith('wiki/')) {
      // v2 layout (sources/contributors, sources/raw, sources/research,
      // context.md): no meta.json sidecar — derive title/one_liner from the body.
      try {
        const body = await store.readText(p);
        const title = body.match(/^#\s+(.+)$/m)?.[1]?.trim()
          ?? (p.split('/').pop() ?? p).replace(/\.md$/, '');
        const one_liner = body.split('\n')
          .map((l) => l.trim())
          .find((l) => l.length > 0 && !l.startsWith('#'))
          ?.slice(0, 160) ?? '';
        out.push({ path: p, title, one_liner });
      } catch { /* skip unreadable */ }
      continue;
    }
    const slug = p.replace(/^wiki\/(?:concepts|notes|articles)\//, '').replace(/\.md$/, '');
    const metaP = conceptMetaPath(slug);
    try {
      const m = await store.readJSON<MetaJson>(metaP);
      if (m.visibility && excludeVisibility.includes(m.visibility)) continue;
      out.push({ path: p, title: m.title, one_liner: m.one_liner });
    } catch {
      out.push({ path: p, title: slug, one_liner: '' });
    }
  }
  return out;
}

export async function* askQuestion(opts: AskOptions): AsyncIterable<QAEvent> {
  const { question, store, index, adapter, model } = opts;
  const maxIter = opts.max_iterations ?? 3;
  const maxCands = opts.max_candidates ?? 6;

  // Tier 0: Read hot.md for recent context
  let hotContext = '';
  try {
    hotContext = await store.readText('wiki/hot.md');
    yield { kind: 'progress', phase: 'read_hot_cache' };
  } catch { /* no hot.md yet */ }

  yield { kind: 'progress', phase: 'read_index' };
  const indexContent = await readIndex(store);

  yield { kind: 'progress', phase: 'keyword_filter' };
  let candidates: CandidateSummary[];
  // Layer per candidate path: source (user material) vs wiki (AI synthesis).
  const layerByPath = new Map<string, CitedSource['layer']>();
  if (opts.forcedContextSlugs && opts.forcedContextSlugs.length > 0) {
    // Bypass retrieval — use the exact slugs the caller provides
    const paths = opts.forcedContextSlugs.map((s) => `wiki/notes/${s}.md`);
    candidates = await loadCandidateSummaries(store, paths);
  } else {
    const hits = preferSources(index.search(question), maxCands);
    for (const h of hits) layerByPath.set(h.path, layerOf(h.type));
    candidates = await loadCandidateSummaries(store, hits.map((h) => h.path));
  }

  const numberedSources: CitedSource[] = candidates.map((c, i) => {
    const slug = c.path.replace(/^wiki\/(?:concepts|notes|articles)\//, '').replace(/\.md$/, '');
    return { n: i + 1, slug, title: c.title, path: c.path, one_liner: c.one_liner, layer: layerByPath.get(c.path) ?? 'wiki' };
  });

  yield { kind: 'sources', sources: numberedSources };

  const shortContext = numberedSources.length
    ? numberedSources.map((s) => `[${s.n}] [${s.layer}] ${s.title} (${s.path}) — ${s.one_liner}`).join('\n')
    : '(no candidates matched)';

  // --- Three-tier source loading ---
  const MAX_SOURCE_CHARS = opts.maxSourceChars ?? 50000; // default ~50k chars, override via config
  let usedChars = 0;
  const sourceBlocks: string[] = [];

  // Budget accounting — surfaced on the `done` event so the UI/log can show
  // how much of what we retrieved the model actually saw.
  let retrievedChars = 0;
  const clipped: string[] = [];
  const markClipped = (p: string): void => {
    if (!clipped.includes(p)) clipped.push(p);
  };

  // Helper: find raw file by ID across all date dirs
  async function findRawContent(rawId: string): Promise<string | null> {
    const rawEntries = await store.listDir('raw');
    for (const dayEntry of rawEntries) {
      if (dayEntry.kind !== 'directory') continue;
      try {
        return await store.readText(`raw/${dayEntry.name}/${rawId}.md`);
      } catch { /* not in this day dir */ }
    }
    return null;
  }

  yield { kind: 'progress', phase: 'loading_sources' };

  // TIER 1: Check conversation history for recent ingest raw IDs
  // If user just ingested something, that raw source is the most relevant
  const recentRawIds: string[] = [];
  if (opts.history) {
    for (const h of opts.history) {
      // Ingest confirmations contain raw IDs like "raw/abc123"
      const rawMatch = h.text.match(/raw\/([a-z0-9]+)/);
      if (rawMatch?.[1]) recentRawIds.push(rawMatch[1]);
    }
  }

  if (recentRawIds.length > 0) {
    for (const rawId of recentRawIds.slice(-2)) {
      const rawText = await findRawContent(rawId);
      if (!rawText) continue;
      retrievedChars += rawText.length;
      if (usedChars + rawText.length < MAX_SOURCE_CHARS) {
        const truncated = rawText.slice(0, MAX_SOURCE_CHARS - usedChars);
        sourceBlocks.push(`--- Raw Source (from this conversation): ${rawId} ---\n${truncated}`);
        usedChars += truncated.length;
        if (truncated.length < rawText.length) markClipped(`raw:${rawId}`);
      } else {
        markClipped(`raw:${rawId}`);
      }
    }
  }

  // Citations (`[@path]`) harvested from the TIER 2 bodies, in encounter
  // order, with the page that cited each one first. Followed after the loop so
  // the wiki pages themselves keep budget priority.
  const citedPaths: string[] = [];
  const citedBy = new Map<string, string>();

  // TIER 2: Load wiki notes + their raw sources. Bodies are read even once
  // the budget is exhausted so retrievedChars/clipped reflect what was dropped.
  for (const cand of numberedSources.slice(0, 3)) {
    try {
      const noteBody = await store.readText(cand.path);
      retrievedChars += noteBody.length;

      // Parse citations from the FULL body — a citation in a clipped tail
      // still names a real source file worth reading.
      for (const m of noteBody.matchAll(CITATION_RE)) {
        const cited = m[1];
        if (!cited || citedBy.has(cited)) continue;
        citedPaths.push(cited);
        citedBy.set(cited, cand.title);
      }

      const remaining = MAX_SOURCE_CHARS - usedChars;
      if (remaining <= 0) {
        markClipped(cand.path);
        continue;
      }
      const noteTruncated = noteBody.slice(0, Math.min(3000, remaining));
      sourceBlocks.push(`--- [${cand.layer}] ${cand.title} ---\n${noteTruncated}`);
      usedChars += noteTruncated.length;
      if (noteTruncated.length < noteBody.length) markClipped(cand.path);

      // TIER 3: Load raw sources referenced by this wiki note
      if (usedChars < MAX_SOURCE_CHARS) {
        const slug = cand.path.replace(/^wiki\/(?:concepts|notes|articles)\//, '').replace(/\.md$/, '');
        try {
          const meta = await store.readJSON<MetaJson>(conceptMetaPath(slug));
          for (const rawId of (meta.sources ?? []).slice(0, 1)) {
            if (recentRawIds.includes(rawId)) continue; // already loaded in tier 1
            const rawText = await findRawContent(rawId);
            if (!rawText) continue;
            retrievedChars += rawText.length;
            if (usedChars + 2000 < MAX_SOURCE_CHARS) {
              const truncated = rawText.slice(0, Math.min(3000, MAX_SOURCE_CHARS - usedChars));
              sourceBlocks.push(`--- Raw Source: ${rawId} ---\n${truncated}`);
              usedChars += truncated.length;
              if (truncated.length < rawText.length) markClipped(`raw:${rawId}`);
            } else {
              markClipped(`raw:${rawId}`);
            }
          }
        } catch { /* no meta */ }
      }
    } catch { /* skip */ }
  }

  // TIER 2b: follow the `[@path]` citations. The compiled wiki works better as
  // a map than as the answer, so once the wiki pages are in we read the source
  // files they point at.
  const followed: string[] = [];
  const candidatePaths = new Set(numberedSources.map((s) => s.path));
  let loadedFollows = 0;
  for (const path of citedPaths) {
    if (loadedFollows >= MAX_FOLLOWED) break;
    if (candidatePaths.has(path)) continue; // already loaded as a candidate
    let body: string;
    try {
      body = await store.readText(path);
    } catch {
      continue; // broken citation — lint reports those, retrieval stays quiet
    }
    loadedFollows += 1;
    retrievedChars += body.length;
    const remaining = MAX_SOURCE_CHARS - usedChars;
    if (remaining <= 0) {
      markClipped(path);
      continue;
    }
    const truncated = body.slice(0, Math.min(3000, remaining));
    sourceBlocks.push(`--- [source] cited by ${citedBy.get(path) ?? path}: ${path} ---\n${truncated}`);
    usedChars += truncated.length;
    if (truncated.length < body.length) markClipped(path);
    followed.push(path);
  }

  const budget: RetrievalBudget = { retrievedChars, sentChars: usedChars, clipped, followed };

  const fullContentStr = sourceBlocks.length > 0
    ? '\n\n' + sourceBlocks.join('\n\n')
    : '';

  const qaInstructions = await loadQAInstructions(store);

  const messages: ChatMessage[] = [
    {
      role: 'user',
      content: `<system-reminder>\n${qaInstructions}\n</system-reminder>\n\n${hotContext ? `Recent activity:\n${hotContext}\n\n` : ''}Wiki INDEX.md:\n${indexContent}\n\nCandidate documents:\n${shortContext}${fullContentStr}`,
    },
  ];

  // Append conversation history
  if (opts.history && opts.history.length > 0) {
    const recent = opts.history.slice(-10);
    for (const h of recent) {
      messages.push({ role: h.role, content: h.text });
    }
  }

  // Add the current question
  messages.push({ role: 'user', content: question });

  const readFiles: Array<{ path: string; title: string }> = [];
  const totalUsage = { input_tokens: 0, output_tokens: 0 };

  for (let iter = 0; iter < maxIter; iter++) {
    yield { kind: 'progress', phase: 'llm_call', detail: `iteration ${iter + 1}` };
    const request: ChatRequest = {
      model,
      messages,
      tools: [READ_FILE_TOOL],
      max_tokens: 2048,
      temperature: 0.2,
    };

    const pendingCalls: ToolCall[] = [];
    let textCollected = '';
    let sawError = false;

    for await (const chunk of adapter.chat(request)) {
      switch (chunk.kind) {
        case 'delta':
          textCollected += chunk.text;
          yield { kind: 'delta', text: chunk.text };
          break;
        case 'thinking':
          yield { kind: 'thinking', text: chunk.text };
          break;
        case 'tool_call':
          pendingCalls.push(chunk.tool_call);
          break;
        case 'done':
          totalUsage.input_tokens += chunk.usage.input_tokens;
          totalUsage.output_tokens += chunk.usage.output_tokens;
          break;
        case 'error':
          sawError = true;
          yield { kind: 'error', error: chunk.error };
          break;
      }
    }

    if (sawError) return;

    if (pendingCalls.length === 0) {
      yield { kind: 'done', citations: readFiles, sources: numberedSources, usage: totalUsage, budget };
      return;
    }

    messages.push({ role: 'assistant', content: textCollected });
    for (const call of pendingCalls) {
      if (call.name !== 'read_file') {
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.name,
          content: JSON.stringify({ ok: false, error: 'unknown tool' }),
        });
        continue;
      }
      const path = (call.arguments.path ?? '') as string;
      let body = '';
      try {
        body = await store.readText(path);
        const slug = path.replace(/^wiki\/concepts\//, '').replace(/\.md$/, '');
        let title = slug;
        try {
          const m = await store.readJSON<MetaJson>(conceptMetaPath(slug));
          title = m.title;
        } catch {
          // fall back to slug
        }
        readFiles.push({ path, title });
      } catch (e) {
        body = `ERROR: ${(e as Error).message}`;
      }
      yield { kind: 'progress', phase: 'read_file', detail: path };
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: 'read_file',
        content: body,
      });
    }
  }

  yield { kind: 'done', citations: readFiles, sources: numberedSources, usage: totalUsage, budget };
}
