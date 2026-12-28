import { Router } from 'express';
import { askQuestion, slugify, AUTO_SAVE_REGEX } from '@mindbase/core';
import type { MetaJson, QAEvent } from '@mindbase/core';
import { appendFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import type { ServerContext } from '../context';
import { projectRoot as makeProjectRoot, detectLayoutVersion } from '../context';
import { applyActions } from '../ops/executors';

type DoneEvent = Extract<QAEvent, { kind: 'done' }>;

/**
 * Append one `query` line to logs/<date>.md for a completed ask so the op log
 * records reads, not just filed answers. Best-effort: never throws.
 */
async function logQuery(root: string, question: string, done: DoneEvent): Promise<void> {
  try {
    const now = new Date();
    const date = now.toISOString().slice(0, 10);
    const time = now.toISOString().slice(11, 16);
    const q = question.replace(/\s+/g, ' ').trim().slice(0, 80).replace(/"/g, "'");
    const { sentChars, retrievedChars, followed } = done.budget;
    // `sources` = pages placed in the prompt; `citations` = the subset the
    // answer actually pointed at. Both matter: read-but-uncited is the
    // signal that retrieval found it and the model ignored it.
    const read = done.sources.slice(0, 6).map((c) => c.path).join(', ');
    const tail = read ? ` read: ${read}` : '';
    const line = `## [${date} ${time}] query | "${q}" read=${done.sources.length} cited=${done.citations.length} sent=${sentChars}/${retrievedChars} chars followed=${followed.length}${tail}\n`;
    const logFile = join(root, 'logs', `${date}.md`);
    await mkdir(dirname(logFile), { recursive: true });
    await appendFile(logFile, line, 'utf-8');
  } catch { /* logging must never break the answer */ }
}

export function askRoutes(ctx: ServerContext): Router {
  const router = Router();

  router.post('/', async (req, res) => {
    const { question, history } = req.body as {
      question: string;
      history?: Array<{ role: 'user' | 'assistant'; text: string }>;
    };
    if (!question?.trim()) {
      res.status(400).json({ ok: false, error: 'question is required' });
      return;
    }

    // Set up SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    let fullText = '';

    try {
      const adapter = ctx.getAdapter();
      for await (const event of askQuestion({
        question,
        store: ctx.store,
        index: ctx.searchIndex,
        adapter,
        model: ctx.config.model,
        history,
        maxSourceChars: ctx.config.maxContextChars,
      })) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
        if (event.kind === 'delta') {
          fullText += event.text;
        } else if (event.kind === 'done') {
          await logQuery(makeProjectRoot(ctx.dataDir, ctx.currentProjectId), question, event);
        }
      }

      // Auto-save if enabled and LLM suggested it
      if (ctx.config.autoSave) {
        const match = fullText.match(AUTO_SAVE_REGEX);
        if (match?.[1]) {
          const title = match[1].trim();
          const content = fullText.replace(AUTO_SAVE_REGEX, '').trimEnd();
          const slug = slugify(title);

          // v2 layout: file the answer back as a research page (Karpathy's
          // file-answer-back), not into the v1 wiki/notes tree.
          const root = makeProjectRoot(ctx.dataDir, ctx.currentProjectId);
          if ((await detectLayoutVersion(root)) === 'v2') {
            const result = await applyActions(root, [
              { kind: 'create_research_page', slug, markdown: `# ${title}\n\n${content}\n` },
            ]);
            const savedPath = result.applied[0];
            if (savedPath) {
              const now = new Date();
              const date = now.toISOString().slice(0, 10);
              const logFile = join(root, 'logs', `${date}.md`);
              await mkdir(dirname(logFile), { recursive: true });
              await appendFile(logFile, `## [${date} ${now.toISOString().slice(11, 16)}] query | filed "${title}" -> ${savedPath}\n`, 'utf-8');
              await ctx.reindexWiki();
              res.write(`data: ${JSON.stringify({ kind: 'auto_saved', title, path: savedPath })}\n\n`);
            }
            res.end();
            return;
          }

          const mdPath = `wiki/notes/${slug}.md`;
          const metaPath = `wiki/notes/${slug}.meta.json`;

          await ctx.store.writeText(mdPath, `# ${title}\n\n${content}\n`);
          const meta: MetaJson = {
            id: `note-${slug}`,
            type: 'concept',
            title,
            created: new Date().toISOString(),
            updated: new Date().toISOString(),
            sources: [],
            related: [],
            one_liner: title,
            word_count: content.split(/\s+/).length,
            compile_version: 1,
            edit_state: 'auto',
            last_human_edit: null,
          };
          await ctx.store.writeJSON(metaPath, meta);

          // Update INDEX.md
          let indexBody = '';
          try {
            indexBody = await ctx.store.readText('wiki/INDEX.md');
          } catch {
            indexBody = '# MindBase Wiki Index\n\n';
          }
          if (!indexBody.includes(`${slug}.md`)) {
            indexBody = `${indexBody.trimEnd()}\n- [${title}](${mdPath}) — ${title}\n`;
            await ctx.store.writeText('wiki/INDEX.md', indexBody);
          }

          await ctx.reindexWiki();

          // Notify client that auto-save happened
          res.write(`data: ${JSON.stringify({ kind: 'auto_saved', title, path: mdPath })}\n\n`);
        }
      }
    } catch (e) {
      res.write(`data: ${JSON.stringify({ kind: 'error', error: (e as Error).message })}\n\n`);
    }

    res.end();
  });

  return router;
}
