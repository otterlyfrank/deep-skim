/**
 * LLM generation layer — OpenAI-compatible chat API
 * (Gemini free, DeepSeek, Kimi, Ollama, Grok, etc.)
 *
 * Single-pass for short/medium sources; map-reduce multipass (with optional
 * hierarchical reduce for very long books) for long sources.
 */

import {
  buildSystemPrompt,
  buildUserPrompt,
  buildStagedPartPrompt,
  resolvePersonalization,
} from './prompt.js';
import { estimateDepth } from './depth.js';
import { parseDeepSkimMarkdown } from './parser.js';
import { inferProviderId } from './providers.js';
import {
  attachLongReadExtracts,
  buildMultiWeekPlan,
  multiWeekPlanMarkdown,
} from './longread.js';
import { verifyQuotesInMarkdown } from './quotes.js';
import { extractTocOutline } from '../extraction/pdf.js';
import {
  extractWeekSource,
  weekScopeBrief,
  synthesisScopeBrief,
  buildSynthesisMaterial,
} from './projects.js';
import {
  MULTIPASS_DEFAULTS,
  chunkSourceText,
  computeCoverage,
  MAP_SYSTEM_PROMPT,
  HIERARCHICAL_REDUCE_SYSTEM_PROMPT,
  buildMapUserPrompt,
  buildHierarchicalReducePrompt,
  buildReduceUserPrompt,
  buildReduceMaterial,
  buildScopedReduceMaterial,
  summarizePriorPart,
  extractLocalThesis,
  countExtractedClaims,
  headTailSample,
  shouldUseMultipass,
  sleep,
} from './multipass.js';

/**
 * Smart truncate for single-pass context limits:
 * balanced 35% head + 40% sampled middle spine + 25% tail so single-pass notes
 * are not structurally biased solely toward intros and conclusions.
 */
export function prepareTextForContext(text, maxChars = 120_000) {
  if (!text || text.length <= maxChars) {
    return { text: text || '', truncated: false };
  }

  const headSize = Math.floor(maxChars * 0.35);
  const tailSize = Math.floor(maxChars * 0.25);
  const midBudget = Math.max(0, maxChars - headSize - tailSize - 220);

  const head = text.slice(0, headSize);
  const tail = text.slice(-tailSize);
  const mid = text.slice(headSize, text.length - tailSize);

  const chunks = mid.split(/(?=<!--\s*page\s+\d+\s*-->)/i).filter((c) => c.trim());
  let midSample = '';
  if (chunks.length > 2 && midBudget > 0) {
    const sampleCount = Math.min(12, chunks.length);
    const step = Math.max(1, Math.floor(chunks.length / sampleCount));
    const perSlice = Math.max(400, Math.floor(midBudget / sampleCount));
    for (let i = 0; i < chunks.length && midSample.length < midBudget; i += step) {
      midSample += chunks[i].slice(0, perSlice) + '\n\n';
    }
  } else {
    midSample = mid.slice(0, midBudget);
  }

  const assembled =
    head +
    '\n\n<!-- … middle sampled (single-pass context limit) … -->\n\n' +
    midSample +
    '\n\n<!-- … end sample; final pages follow … -->\n\n' +
    tail;

  return { text: assembled.slice(0, maxChars), truncated: true };
}

/**
 * Inspect provider response payload to detect output truncation (token cap hit).
 * Handles OpenAI/DeepSeek/Grok/OpenRouter ('length'), Anthropic ('max_tokens'),
 * Gemini ('MAX_TOKENS'), and Ollama ('length').
 */
export function detectTruncation(data) {
  const rawReason =
    data?.choices?.[0]?.finish_reason ??
    data?.stop_reason ??
    data?.candidates?.[0]?.finishReason ??
    data?.done_reason ??
    null;

  if (rawReason == null) {
    return { truncated: false, finishReason: null };
  }
  const normalized = String(rawReason).trim().toLowerCase();
  const truncated =
    normalized === 'length' ||
    normalized === 'max_tokens' ||
    normalized === 'max_output_tokens' ||
    normalized === 'model_length';

  return { truncated, finishReason: String(rawReason) };
}

/**
 * Verify that expected section headings appear in generated markdown.
 * Returns array of missing heading descriptions.
 */
export function checkMissingHeadings(markdown, expected = []) {
  const text = String(markdown || '');
  const missing = [];
  for (const item of expected) {
    if (!item.pattern.test(text)) {
      missing.push(item.label);
    }
  }
  return missing;
}

/** Per-request timeout (ms). Long skims use several requests; each must finish. */
const REQUEST_TIMEOUT_MS = 4 * 60 * 1000;

function classifyLlmHttpError(status, errText) {
  const t = errText || '';
  if (status === 401 || status === 403) {
    return ' Check your API key in Settings (Save after pasting).';
  }
  if (
    status === 404 ||
    /no longer available to new users|NOT_FOUND|model.*not found/i.test(t)
  ) {
    return ' Model id blocked/wrong. Settings → gemini-3.5-flash or gemini-3.1-flash-lite → Save.';
  }
  if (
    status === 429 ||
    /RESOURCE_EXHAUSTED|rate.?limit|quota|too many requests|exceeded your current quota/i.test(t)
  ) {
    return (
      ' Free-tier quota or rate limit hit (not necessarily “out of money”). ' +
      'Wait 1–5 minutes, switch to gemini-3.1-flash-lite, lower max map passes, or use a multi-week project band. ' +
      'Check AI Studio usage/quota for your key.'
    );
  }
  if (status === 400 && /context|token|too long|maximum|payload/i.test(t)) {
    return ' Context/payload too large — use multi-week project or lower Max source characters / map chunk size.';
  }
  if (status === 500 || status === 503 || status === 502) {
    return ' Provider glitch — wait a minute and retry.';
  }
  return '';
}

/**
 * Call OpenAI-compatible /v1/chat/completions
 */
export async function chatCompletion({
  baseUrl,
  apiKey = '',
  model,
  messages,
  temperature = 0.25,
  maxTokens = 16384,
  onProgress,
  retries = 2,
  timeoutMs = REQUEST_TIMEOUT_MS,
  tokenFieldMode = 'both', // 'both' | 'max_tokens' | 'max_completion_tokens' | 'none'
}) {
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  onProgress?.({
    stage: 'llm',
    message: `Calling ${model}… (up to ${Math.round(timeoutMs / 60000)} min per step)`,
  });

  const headers = {
    'Content-Type': 'application/json',
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const providerId = inferProviderId(baseUrl);
  if (providerId === 'openrouter') {
    headers['HTTP-Referer'] = typeof location !== 'undefined' ? location.origin : 'http://localhost';
    headers['X-Title'] = 'Deep-Skim';
  }

  const body = {
    model,
    messages,
    temperature,
    stream: false,
  };
  if (maxTokens && tokenFieldMode !== 'none') {
    if (tokenFieldMode === 'both' || tokenFieldMode === 'max_tokens') {
      body.max_tokens = maxTokens;
    }
    if (tokenFieldMode === 'both' || tokenFieldMode === 'max_completion_tokens') {
      body.max_completion_tokens = maxTokens;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err?.name === 'AbortError') {
      throw new Error(
        `LLM request timed out after ${Math.round(timeoutMs / 1000)}s. ` +
          `Often free-tier slowness or a hung call — retry, use a smaller week band, or flash-lite. ` +
          `If this happens immediately, check network/API status.`
      );
    }
    const msg = err?.message || String(err);
    if (/Failed to fetch|NetworkError|CORS/i.test(msg)) {
      throw new Error(
        `Network/CORS error reaching ${baseUrl}. Cloud providers sometimes block browser calls. ` +
          `Try again, or run a local OpenAI-compatible proxy (see docs/llm-setup.md). Original: ${msg}`
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    // Safe token-field fallback: drop only the rejected field first instead of dropping maxTokens to 0
    if (
      res.status === 400 &&
      /max_completion_tokens|max_tokens|unknown field|unsupported/i.test(errText) &&
      maxTokens &&
      tokenFieldMode !== 'none'
    ) {
      let nextMode = null;
      if (tokenFieldMode === 'both') {
        if (/max_completion_tokens/i.test(errText) && !/use.*max_completion_tokens/i.test(errText)) {
          nextMode = 'max_tokens';
        } else if (/max_tokens/i.test(errText)) {
          nextMode = 'max_completion_tokens';
        } else {
          nextMode = 'max_tokens';
        }
      } else if (tokenFieldMode === 'max_tokens') {
        nextMode = 'max_completion_tokens';
      } else if (tokenFieldMode === 'max_completion_tokens') {
        nextMode = 'none';
      }

      if (nextMode) {
        onProgress?.({
          stage: 'llm',
          message:
            nextMode === 'none'
              ? 'Retrying without explicit token cap (provider rejected both max_tokens and max_completion_tokens)…'
              : `Retrying with ${nextMode} only (provider quirk)…`,
        });
        return chatCompletion({
          baseUrl,
          apiKey,
          model,
          messages,
          temperature,
          maxTokens,
          onProgress,
          retries,
          timeoutMs,
          tokenFieldMode: nextMode,
        });
      }
    }
    if (
      (res.status === 429 || /RESOURCE_EXHAUSTED|rate.?limit|quota/i.test(errText)) &&
      retries > 0
    ) {
      const wait = 8000 * (3 - retries + 1);
      onProgress?.({
        stage: 'llm',
        message: `Quota/rate limit — waiting ${Math.round(wait / 1000)}s then retry (${retries} left)…`,
      });
      await sleep(wait);
      return chatCompletion({
        baseUrl,
        apiKey,
        model,
        messages,
        temperature,
        maxTokens,
        onProgress,
        retries: retries - 1,
        timeoutMs,
        tokenFieldMode,
      });
    }
    const hint = classifyLlmHttpError(res.status, errText);
    throw new Error(`LLM error ${res.status}: ${errText.slice(0, 450)}${hint}`);
  }

  onProgress?.({ stage: 'llm', message: `Reading response from ${model}…` });
  const data = await res.json();
  const content =
    data.choices?.[0]?.message?.content ||
    data.message?.content ||
    data.response ||
    '';

  if (!content) {
    throw new Error(
      'LLM returned empty content (filter, safety, or truncated). Retry, shorten the band, or switch model.'
    );
  }

  const { truncated, finishReason } = detectTruncation(data);
  return { content, raw: data, model: data.model || model, finishReason, truncated };
}

/**
 * Continue a truncated completion once so cut-off responses are not silently accepted.
 */
async function continueIfTruncated({
  result,
  settings,
  systemPrompt,
  userPrompt,
  maxTokens = 16384,
  temperature = 0.25,
  onProgress,
  label = 'response',
}) {
  if (!result.truncated) {
    return { content: result.content, model: result.model, truncated: false, warning: null };
  }

  onProgress?.({
    stage: 'llm',
    message: `${label} hit token limit (${result.finishReason || 'length'}) — requesting continuation…`,
  });

  try {
    const cont = await chatCompletion({
      baseUrl: settings.llmBaseUrl,
      apiKey: settings.llmApiKey,
      model: settings.llmModel,
      temperature,
      maxTokens: Math.min(maxTokens, 8192),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
        { role: 'assistant', content: result.content },
        {
          role: 'user',
          content:
            'Your previous response reached the output token limit and was cut off. Continue seamlessly from the exact point you stopped without repeating earlier text, and complete all remaining required headings for this part.',
        },
      ],
      retries: MULTIPASS_DEFAULTS.maxRetries,
    });

    const merged = `${result.content.trimEnd()}\n\n${cont.content.trim()}`;
    if (cont.truncated) {
      const warning = `${label} reached output token limit (${cont.finishReason || 'length'}) even after continuation.`;
      return { content: merged, model: result.model || cont.model, truncated: true, warning };
    }
    return { content: merged, model: result.model || cont.model, truncated: false, warning: null };
  } catch (err) {
    const warning = `${label} was truncated (${result.finishReason || 'length'}) and continuation failed: ${err?.message || err}`;
    return { content: result.content, model: result.model, truncated: true, warning };
  }
}

function assertLlmConfigured(settings) {
  if (!settings.llmBaseUrl) {
    throw new Error('No LLM base URL configured. Open Settings and choose a provider.');
  }
  const providerId = settings.llmProvider || inferProviderId(settings.llmBaseUrl);
  if (providerId !== 'ollama' && providerId !== 'custom' && !settings.llmApiKey?.trim()) {
    throw new Error(
      `API key required for ${providerId}. Open Settings → paste your key (stored only in this browser).`
    );
  }
  return providerId;
}

function docMeta(document, extraction) {
  return {
    filename: document.name,
    title: document.title || extraction.title,
    pageCount: document.pageCount ?? extraction.pageCount,
    method: extraction.method,
    quality: extraction.quality,
  };
}

/**
 * Verify §3 quotes against source, attach local long-read extracts + optional multi-week plan; re-parse.
 */
function finalizeMarkdown(
  markdown,
  source,
  meta,
  depth,
  { skipMultiWeekPlan = false, truncationWarnings = [] } = {}
) {
  let md = markdown || '';

  // Programmatically verify §3 quotes against extracted source text
  const quoteCheck = verifyQuotesInMarkdown(md, source);
  md = quoteCheck.markdown;

  // Surface any unresolved truncation warnings visibly inside §8 (or at end)
  if (truncationWarnings.length) {
    const warnBlock =
      `> **Generation truncation warning:** ${truncationWarnings.join(' ')}`;
    if (/^##\s*8\.\s*What Remains/im.test(md)) {
      md = md.replace(/(^##\s*8\.\s*What Remains[^\n]*\n)/im, `$1\n${warnBlock}\n\n`);
    } else {
      md += `\n\n${warnBlock}`;
    }
  }

  let plan = null;
  if (!skipMultiWeekPlan) {
    plan = buildMultiWeekPlan({
      pageCount: meta.pageCount,
      sourceChars: (source || '').length,
    });
    if (plan && depth?.multiWeekSuggested && !/Multi-week reading strategy/i.test(md)) {
      if (/^##\s*8\.\s*What Remains/im.test(md)) {
        md = md.replace(
          /(^##\s*8\.\s*What Remains Unclear[^\n]*\n)/im,
          `$1\n${multiWeekPlanMarkdown(plan)}\n\n`
        );
      } else {
        md += `\n\n${multiWeekPlanMarkdown(plan)}`;
      }
    }
  }

  const maxSeg = depth?.coreLongReadSegments?.[1] || 4;
  const { markdown: withLong, segments, longReads } = attachLongReadExtracts(md, source, {
    maxSegments: maxSeg,
    totalPages: meta.pageCount || null,
  });
  const parsed = parseDeepSkimMarkdown(withLong);
  return {
    title: parsed.title,
    markdown: withLong,
    sections: parsed.sections,
    questions: parsed.questions,
    longReadSegments: segments,
    longReads,
    multiWeek: plan,
    quoteVerification: quoteCheck.stats,
    truncationWarnings,
  };
}

/**
 * Staged write A/B/C so output can reach book-scale condensed-reading length
 * without blowing a single completion window, while trimming redundant context across stages.
 */
async function stagedCondensedWrite({
  settings,
  meta,
  depth,
  materialLabel,
  material,
  scopedMaterials = null,
  onProgress,
  progressStart = 10,
  progressEnd = 95,
  modeLabel = 'staged',
  scopeBrief = '',
}) {
  const span = progressEnd - progressStart;
  const systemPrompt = buildSystemPrompt(settings);
  const truncationWarnings = [];

  const call = async (part, priorParts, pct) => {
    onProgress?.({
      stage: 'write',
      message: `${modeLabel}: writing part ${part} (substantial)…`,
      percent: pct,
    });
    const partMaterial = scopedMaterials?.[part] || material;
    const user = buildStagedPartPrompt({
      part,
      meta,
      depth,
      materialLabel,
      material: partMaterial,
      priorParts,
      scopeBrief,
      settings,
    });
    const rawResult = await chatCompletion({
      baseUrl: settings.llmBaseUrl,
      apiKey: settings.llmApiKey,
      model: settings.llmModel,
      temperature: 0.25,
      maxTokens: 16384,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: user },
      ],
      retries: MULTIPASS_DEFAULTS.maxRetries,
    });
    const done = await continueIfTruncated({
      result: rawResult,
      settings,
      systemPrompt,
      userPrompt: user,
      maxTokens: 16384,
      temperature: 0.25,
      onProgress,
      label: `${modeLabel} part ${part}`,
    });
    if (done.warning) truncationWarnings.push(done.warning);
    return { content: done.content.trim(), model: done.model, truncated: done.truncated };
  };

  const a = await call('A', '', progressStart + span * 0.2);
  await sleep(settings.mapDelayMs ?? MULTIPASS_DEFAULTS.mapDelayMs);

  // Pass compact Part A outline (title + §1 + §2 claim headings) instead of full Part A prose
  const priorForB = summarizePriorPart(a.content, { forPart: 'B' }) || a.content;
  const b = await call('B', priorForB, progressStart + span * 0.55);
  await sleep(settings.mapDelayMs ?? MULTIPASS_DEFAULTS.mapDelayMs);

  // Pass compact A+B spine (§1 + §2 claim headings/stakes + §4 model labels) instead of full prose
  const priorForC =
    summarizePriorPart(`${a.content}\n\n${b.content}`, { forPart: 'C' }) ||
    `${priorForB}\n\n${b.content}`;
  const c = await call('C', priorForC, progressStart + span * 0.85);

  // Assemble cleanly without duplicate sections:
  // If Part A accidentally started §3+, trim from §3 onward before appending Part B.
  let partA = a.content;
  if (/^##\s*3\./m.test(partA) && /^##\s*3\./m.test(b.content)) {
    partA = partA.replace(/\n##\s*3\.[\s\S]*$/m, '').trimEnd();
  }
  // If Part B accidentally started §5+, trim from §5 onward before appending Part C.
  let partB = b.content;
  if (/^##\s*5\./m.test(partB) && /^##\s*5\./m.test(c.content)) {
    partB = partB.replace(/\n##\s*5\.[\s\S]*$/m, '').trimEnd();
  }

  let markdown = [partA, partB, c.content].filter(Boolean).join('\n\n');

  // Normalize accidental duplicate H1s from later parts
  markdown = markdown.replace(/\n# [^\n]+\n/g, (m, offset) => (offset > 80 ? '\n' : m));

  return {
    markdown,
    model: a.model || b.model || c.model,
    truncationWarnings,
  };
}

/**
 * Single-pass deep-skim (short/medium sources, or multipass disabled).
 * Uses staged A/B/C write when depth target is large.
 */
async function generateDeepSkimSingle({
  extraction,
  document,
  settings,
  onProgress,
  providerId,
  scopeBrief = '',
  weekScope = null,
  longReadSource = null,
  weekTruncated = false,
}) {
  const maxChars = settings.maxContextChars || 120_000;
  const source = extraction.markdown || extraction.text || '';
  const attachSource = longReadSource || source;
  const { text, truncated: windowTruncated } = prepareTextForContext(source, maxChars);
  const truncated = Boolean(windowTruncated || weekTruncated);
  const coverage = computeCoverage(source, null, {
    truncated,
    totalSourcePages: document.pageCount ?? extraction.pageCount,
  });
  const meta = docMeta(document, extraction);
  const depthPages =
    weekScope != null
      ? weekScope.end - weekScope.start + 1
      : meta.pageCount;
  const depth = estimateDepth({
    pageCount: depthPages,
    sourceChars: source.length,
  });
  if (weekScope) {
    if (depthPages >= 80) depth.useStagedWrite = true;
  }

  const figureNote =
    (extraction.figures || []).length === 0
      ? ''
      : `\n\nFigures:\n${(extraction.figures || [])
          .map((f, i) => `- ${i + 1}: ${f.caption || f.note || 'image'}`)
          .join('\n')}`;

  const material = `## Coverage\n- ${coverage.summary}\n\n## Extracted text${truncated ? ' (context-window sampled)' : ''}\n---\n${text}\n---${figureNote}`;

  if (!depth.useStagedWrite) {
    onProgress?.({
      stage: 'llm',
      message: `Deep-skim (single-pass) via ${providerId} · ${settings.llmModel}…`,
      percent: 15,
    });
    const systemPrompt = buildSystemPrompt(settings);
    const user = buildUserPrompt({
      meta,
      text,
      figures: extraction.figures || [],
      truncated,
      depth,
      sourceChars: source.length,
      scopeBrief,
      settings,
      coverage,
    });
    const rawResult = await chatCompletion({
      baseUrl: settings.llmBaseUrl,
      apiKey: settings.llmApiKey,
      model: settings.llmModel,
      maxTokens: 16384,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: user },
      ],
      onProgress,
      retries: MULTIPASS_DEFAULTS.maxRetries,
    });
    const done = await continueIfTruncated({
      result: rawResult,
      settings,
      systemPrompt,
      userPrompt: user,
      maxTokens: 16384,
      temperature: 0.25,
      onProgress,
      label: 'Single-pass skim',
    });
    const truncationWarnings = done.warning ? [done.warning] : [];
    onProgress?.({ stage: 'llm', message: 'Verifying quotes & attaching long-reads…', percent: 92 });
    const final = finalizeMarkdown(done.content, attachSource, meta, depth, {
      skipMultiWeekPlan: !!weekScope,
      truncationWarnings,
    });
    onProgress?.({ stage: 'llm', message: 'Deep-skim complete', percent: 100 });
    return {
      ...final,
      model: done.model,
      truncated,
      coverage,
      multipass: false,
      mapChunks: 0,
      depth,
      weekScope,
    };
  }

  onProgress?.({
    stage: 'llm',
    message: `Substantial skim (~${depth.targetPagesMin}–${depth.targetPagesMax}p guide) · staged write…`,
    percent: 8,
  });

  const { markdown, model, truncationWarnings } = await stagedCondensedWrite({
    settings,
    meta,
    depth,
    materialLabel: truncated ? 'sampled extract' : 'full extract in window',
    material,
    onProgress,
    modeLabel: weekScope
      ? `Week ${weekScope.week} staged · ${providerId}`
      : `Single-pass staged · ${providerId}`,
    scopeBrief,
  });

  onProgress?.({ stage: 'llm', message: 'Verifying quotes & attaching long-reads…', percent: 96 });
  const final = finalizeMarkdown(markdown, attachSource, meta, depth, {
    skipMultiWeekPlan: !!weekScope,
    truncationWarnings,
  });
  onProgress?.({ stage: 'llm', message: 'Substantial deep-skim complete', percent: 100 });

  return {
    ...final,
    model: `${model} · staged×3`,
    truncated,
    coverage,
    multipass: false,
    mapChunks: 0,
    depth,
    weekScope,
  };
}

/**
 * Intermediate hierarchical reduce: condense >maxMapChunks map cards into
 * sequential section map cards so 100% of a very long book reaches final synthesis.
 */
async function condenseMapCards({
  maps,
  targetCount,
  settings,
  meta,
  onProgress,
  mapDelayMs,
}) {
  const batchSize = Math.max(2, Math.ceil(maps.length / Math.max(2, targetCount)));
  const batches = [];
  for (let i = 0; i < maps.length; i += batchSize) {
    batches.push(maps.slice(i, i + batchSize));
  }

  const condensed = [];
  const warnings = [];
  for (let i = 0; i < batches.length; i++) {
    onProgress?.({
      stage: 'reduce',
      message: `Hierarchical reduce: section ${i + 1}/${batches.length} (${batches[i].length} map cards)…`,
      percent: Math.round(62 + ((i + 0.5) / batches.length) * 10),
    });
    const res = await chatCompletion({
      baseUrl: settings.llmBaseUrl,
      apiKey: settings.llmApiKey,
      model: settings.llmModel,
      temperature: 0.2,
      maxTokens: 8192,
      messages: [
        { role: 'system', content: HIERARCHICAL_REDUCE_SYSTEM_PROMPT },
        {
          role: 'user',
          content: buildHierarchicalReducePrompt({
            batch: batches[i],
            batchIndex: i + 1,
            totalBatches: batches.length,
            meta,
          }),
        },
      ],
      retries: MULTIPASS_DEFAULTS.maxRetries,
    });
    let content = res.content;
    if (res.truncated) {
      warnings.push(`Hierarchical section card ${i + 1}/${batches.length} reached token limit (${res.finishReason || 'length'}).`);
      content += '\n\n> *[Section map card truncated at output token limit]*';
    }
    const firstLabel = batches[i][0]?.label || `section ${i + 1}`;
    const lastLabel = batches[i][batches[i].length - 1]?.label || '';
    condensed.push({
      label:
        batches[i].length > 1
          ? `section ${i + 1}/${batches.length} (${firstLabel} → ${lastLabel})`
          : firstLabel,
      content,
    });
    if (i < batches.length - 1 && mapDelayMs > 0) {
      await sleep(mapDelayMs);
    }
  }
  return { maps: condensed, warnings };
}

/**
 * Map-reduce multipass for long books + optional hierarchical reduce + staged substantial reduce.
 */
async function generateDeepSkimMultipass({
  extraction,
  document,
  settings,
  onProgress,
  providerId,
  scopeBrief = '',
  weekScope = null,
  longReadSource = null,
  weekTruncated = false,
}) {
  const source = extraction.markdown || extraction.text || '';
  const attachSource = longReadSource || source;
  const mapChunkChars = settings.mapChunkChars || MULTIPASS_DEFAULTS.mapChunkChars;
  const maxMapChunks = weekScope
    ? Math.min(6, settings.maxMapChunks || MULTIPASS_DEFAULTS.maxMapChunks)
    : settings.maxMapChunks || MULTIPASS_DEFAULTS.maxMapChunks;
  const mapDelayMs = settings.mapDelayMs ?? MULTIPASS_DEFAULTS.mapDelayMs;

  // Never drop pages: allow hierarchical chunking when source exceeds maxMapChunks * hardChunkCap
  const chunks = chunkSourceText(source, {
    chunkChars: mapChunkChars,
    maxChunks: maxMapChunks,
    allowHierarchical: true,
    hardChunkCap: settings.hardChunkCap || MULTIPASS_DEFAULTS.hardChunkCap,
  });

  if (chunks.length <= 1) {
    return generateDeepSkimSingle({
      extraction,
      document,
      settings,
      onProgress,
      providerId,
      scopeBrief,
      weekScope,
      longReadSource: attachSource,
      weekTruncated,
    });
  }

  const coverage = computeCoverage(source, chunks, {
    truncated: weekTruncated,
    totalSourcePages: weekScope ? weekScope.end - weekScope.start + 1 : document.pageCount ?? extraction.pageCount,
  });

  const meta = docMeta(document, extraction);
  const depthPages =
    weekScope != null ? weekScope.end - weekScope.start + 1 : meta.pageCount;
  const initialDepth = estimateDepth({
    pageCount: depthPages,
    sourceChars: source.length,
  });

  const tocOutline =
    extraction.tocOutline ||
    extractTocOutline(
      extraction.pageTexts || source.split(/(?=<!--\s*page\s+\d+\s*-->)/i)
    );

  const maps = [];
  const truncationWarnings = [];
  const mapSpan = chunks.length > maxMapChunks ? 62 : 70;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const pct = Math.round(((i + 0.5) / chunks.length) * mapSpan);
    onProgress?.({
      stage: 'map',
      message: `Multipass map ${chunk.label} · dense card · ${providerId}…`,
      percent: pct,
    });

    const priorThesis = i > 0 ? extractLocalThesis(maps[i - 1].content) : '';
    const mapRes = await chatCompletion({
      baseUrl: settings.llmBaseUrl,
      apiKey: settings.llmApiKey,
      model: settings.llmModel,
      temperature: 0.2,
      maxTokens: 8192,
      messages: [
        { role: 'system', content: MAP_SYSTEM_PROMPT },
        {
          role: 'user',
          content:
            (scopeBrief ? scopeBrief + '\n\n' : '') +
            buildMapUserPrompt({
              chunk,
              meta,
              depth: initialDepth,
              tocOutline,
              priorThesis,
            }),
        },
      ],
      retries: MULTIPASS_DEFAULTS.maxRetries,
    });

    let mapContent = mapRes.content;
    if (mapRes.truncated) {
      truncationWarnings.push(
        `Map card ${chunk.label} reached token limit (${mapRes.finishReason || 'length'}).`,
      );
      mapContent += '\n\n> *[Map card truncated at output token limit]*';
    }
    maps.push({ label: chunk.label, content: mapContent });

    if (i < chunks.length - 1 && mapDelayMs > 0) {
      await sleep(mapDelayMs);
    }
  }

  // Scale depth softly from distinct claims actually extracted across the map pass
  const extractedClaimCount = countExtractedClaims(maps);
  const depth = estimateDepth({
    pageCount: depthPages,
    sourceChars: source.length,
    extractedClaimCount: extractedClaimCount > 0 ? extractedClaimCount : null,
  });

  // Intermediate hierarchical reduce when a very long work produced >maxMapChunks map cards
  let reduceMaps = maps;
  let hierarchicalPasses = 0;
  if (maps.length > maxMapChunks) {
    const condensed = await condenseMapCards({
      maps,
      targetCount: Math.min(8, maxMapChunks),
      settings,
      meta,
      onProgress,
      mapDelayMs,
    });
    reduceMaps = condensed.maps;
    hierarchicalPasses = reduceMaps.length;
    truncationWarnings.push(...condensed.warnings);
  }

  const headTail = headTailSample(source, 16_000);
  const material = buildReduceMaterial({
    maps: reduceMaps,
    figures: extraction.figures || [],
    headTail,
    sourceChars: source.length,
    chunkCount: chunks.length,
    coverage,
  });

  const scopedMaterials = {
    A: buildScopedReduceMaterial({
      part: 'A',
      maps: reduceMaps,
      figures: extraction.figures || [],
      headTail,
      sourceChars: source.length,
      chunkCount: chunks.length,
      coverage,
      tocOutline,
    }),
    B: buildScopedReduceMaterial({
      part: 'B',
      maps: reduceMaps,
      figures: extraction.figures || [],
      headTail: '',
      sourceChars: source.length,
      chunkCount: chunks.length,
      coverage,
      tocOutline,
    }),
    C: buildScopedReduceMaterial({
      part: 'C',
      maps: reduceMaps,
      figures: extraction.figures || [],
      headTail: '',
      sourceChars: source.length,
      chunkCount: chunks.length,
      coverage,
      tocOutline,
    }),
  };

  onProgress?.({
    stage: 'reduce',
    message: `Substantial reduce (~${depth.targetPagesMin}–${depth.targetPagesMax}p guide) · ${reduceMaps.length} cards…`,
    percent: 72,
  });

  let markdown;
  let model;

  if (depth.useStagedWrite || weekScope) {
    const out = await stagedCondensedWrite({
      settings,
      meta,
      depth,
      materialLabel: hierarchicalPasses
        ? `${reduceMaps.length} hierarchical section cards from ${chunks.length} full-coverage maps`
        : 'map cards covering this band',
      material,
      scopedMaterials,
      onProgress,
      progressStart: 72,
      progressEnd: 96,
      modeLabel: weekScope
        ? `Week ${weekScope.week} reduce · ${providerId}`
        : `Multipass reduce · ${providerId}`,
      scopeBrief,
    });
    markdown = out.markdown;
    truncationWarnings.push(...(out.truncationWarnings || []));
    const hierSuffix = hierarchicalPasses ? ` · hier×${hierarchicalPasses}` : '';
    model = `${out.model} · multipass×${chunks.length}${hierSuffix} · staged×3`;
  } else {
    const systemPrompt = buildSystemPrompt(settings);
    const reduceUser =
      (scopeBrief ? scopeBrief + '\n\n' : '') +
      buildReduceUserPrompt({
        meta,
        maps: reduceMaps,
        figures: extraction.figures || [],
        sourceChars: source.length,
        chunkCount: chunks.length,
        headTailSample: headTail,
        depth,
        coverage,
      });
    const out = await chatCompletion({
      baseUrl: settings.llmBaseUrl,
      apiKey: settings.llmApiKey,
      model: settings.llmModel,
      temperature: 0.25,
      maxTokens: 16384,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: reduceUser },
      ],
      retries: MULTIPASS_DEFAULTS.maxRetries,
    });
    const done = await continueIfTruncated({
      result: out,
      settings,
      systemPrompt,
      userPrompt: reduceUser,
      maxTokens: 16384,
      temperature: 0.25,
      onProgress,
      label: 'Multipass reduce',
    });
    markdown = done.content;
    if (done.warning) truncationWarnings.push(done.warning);
    model = `${done.model} · multipass×${chunks.length}`;
  }

  onProgress?.({
    stage: 'llm',
    message: 'Verifying §3 quotes & attaching core long-read extracts…',
    percent: 97,
  });
  const final = finalizeMarkdown(markdown, attachSource, meta, depth, {
    skipMultiWeekPlan: !!weekScope,
    truncationWarnings,
  });
  onProgress?.({
    stage: 'llm',
    message: `Substantial multipass complete (${chunks.length} maps, ${Math.round(coverage.coverageRatio * 100)}% coverage)`,
    percent: 100,
  });

  return {
    ...final,
    model,
    truncated: coverage.truncated,
    coverage,
    multipass: true,
    mapChunks: chunks.length,
    hierarchicalPasses,
    sourceChars: source.length,
    depth,
    weekScope,
  };
}

/**
 * Generate a full deep-skim from extraction + metadata.
 * Auto multipass when source exceeds maxContextChars (unless disabled).
 *
 * @param {object} [weekScope] multi-week band: { week, totalWeeks, start, end, focus, projectTitle, pages }
 * @param {object} [synthesis] { weeks: [{week,start,end,focus,markdown}], projectTitle, pages }
 */
export async function generateDeepSkim({
  extraction,
  document,
  settings,
  onProgress,
  weekScope = null,
  synthesis = null,
}) {
  const providerId = assertLlmConfigured(settings);
  const fullSource = extraction.markdown || extraction.text || '';

  // ── Synthesis of weekly skims (no full PDF re-send; §3 quotes verified against fullSource) ──
  if (synthesis?.weeks?.length) {
    const material = buildSynthesisMaterial(synthesis.weeks);
    const scopeBrief = synthesisScopeBrief({
      projectTitle: synthesis.projectTitle,
      pages: synthesis.pages,
      weeks: synthesis.weeks.length,
    });
    const meta = {
      ...docMeta(document, extraction),
      pageCount: synthesis.pages || document.pageCount,
      title: `${document.title || document.name} — Full synthesis`,
    };
    const depth = estimateDepth({
      pageCount: synthesis.pages || document.pageCount,
      sourceChars: material.length,
    });
    depth.useStagedWrite = true;

    onProgress?.({
      stage: 'plan',
      message: `Synthesis from ${synthesis.weeks.length} weekly skims (token-efficient)…`,
      percent: 5,
    });

    const { markdown, model, truncationWarnings } = await stagedCondensedWrite({
      settings,
      meta,
      depth,
      materialLabel: 'completed weekly deep-skims',
      material,
      onProgress,
      modeLabel: `Synthesis · ${providerId}`,
      scopeBrief,
    });

    // Verify §3 quotes & re-pull §9 long-reads from full source extraction
    onProgress?.({ stage: 'llm', message: 'Verifying synthesis quotes & attaching long-reads…', percent: 96 });
    const final = finalizeMarkdown(markdown, fullSource, meta, depth, {
      truncationWarnings,
    });
    return {
      ...final,
      model: `${model} · synthesis×${synthesis.weeks.length}`,
      truncated: false,
      multipass: false,
      mapChunks: 0,
      depth,
      weekScope: null,
      isSynthesis: true,
    };
  }

  // ── Week-scoped band (only this week's pages → saves tokens) ──
  let source = fullSource;
  let scopedExtraction = extraction;
  let scopeBrief = '';
  let activeWeekScope = null;
  let weekTruncated = false;

  if (weekScope?.start != null && weekScope?.end != null) {
    onProgress?.({
      stage: 'plan',
      message: `Week ${weekScope.week}/${weekScope.totalWeeks}: extracting pp. ${weekScope.start}–${weekScope.end} only…`,
      percent: 3,
    });
    // Allow full band extraction when multipass is enabled (multipass handles any band length without dropping pages)
    const bandCap =
      settings.multipassEnabled === false
        ? (settings.maxContextChars || 120_000) * 3
        : 2_000_000;
    const band = extractWeekSource(fullSource, weekScope.start, weekScope.end, {
      maxChars: bandCap,
    });
    if (!band.found || !band.text.trim()) {
      throw new Error(
        band.note ||
          `Could not extract pages ${weekScope.start}–${weekScope.end}. Re-extract the PDF with page markers.`
      );
    }
    source = band.text;
    weekTruncated = Boolean(band.truncated);
    scopedExtraction = {
      ...extraction,
      text: band.text,
      markdown: band.text,
    };
    activeWeekScope = weekScope;
    scopeBrief = weekScopeBrief({
      projectTitle: weekScope.projectTitle,
      week: weekScope.week,
      totalWeeks: weekScope.totalWeeks,
      start: weekScope.start,
      end: weekScope.end,
      focus: weekScope.focus,
      pages: weekScope.pages || document.pageCount,
    });
    onProgress?.({
      stage: 'plan',
      message: `Week band ready (${band.charCount.toLocaleString()} chars · ${band.mode}) — generating…`,
      percent: 6,
    });
  }

  const multipass = shouldUseMultipass(source, settings);

  const runOpts = {
    extraction: scopedExtraction,
    document,
    settings,
    onProgress,
    providerId,
    scopeBrief,
    weekScope: activeWeekScope,
    longReadSource: fullSource,
    weekTruncated,
  };

  if (multipass) {
    onProgress?.({
      stage: 'plan',
      message: `Source band (${source.length.toLocaleString()} chars) — multipass map→reduce…`,
      percent: 8,
    });
    return generateDeepSkimMultipass(runOpts);
  }

  return generateDeepSkimSingle(runOpts);
}

/**
 * Probe LLM endpoint health / list models (best-effort).
 */
export async function checkLlm(baseUrl, apiKey = '') {
  if (!baseUrl) return { ok: false, reason: 'No LLM base URL' };
  const providerId = inferProviderId(baseUrl);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (providerId === 'openrouter') {
      headers['HTTP-Referer'] = typeof location !== 'undefined' ? location.origin : 'http://localhost';
      headers['X-Title'] = 'Deep-Skim';
    }

    const modelsUrl = `${baseUrl.replace(/\/$/, '')}/models`;
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(modelsUrl, { headers, signal: controller.signal });
      if (res.ok) {
        const data = await res.json();
        const models = (data.data || data.models || [])
          .map((m) => m.id || m.name)
          .filter(Boolean);
        return {
          ok: true,
          models,
          message: `${providerId} endpoint reachable`,
          providerId,
        };
      }
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          reason: 'Unauthorized — paste a valid API key and Save',
          providerId,
        };
      }
      if (apiKey && res.status === 404) {
        return {
          ok: true,
          models: [],
          message: 'Endpoint responded (models list unavailable; chat may still work)',
          providerId,
        };
      }
      return { ok: false, reason: `HTTP ${res.status}`, providerId };
    } finally {
      clearTimeout(t);
    }
  } catch (err) {
    try {
      const ollamaBase = baseUrl.replace(/\/v1\/?$/, '');
      const res2 = await fetch(`${ollamaBase}/api/tags`);
      if (res2.ok) {
        const data = await res2.json();
        const models = (data.models || []).map((m) => m.name);
        return { ok: true, models, message: 'Ollama reachable', providerId: 'ollama' };
      }
    } catch {
      /* ignore */
    }
    return {
      ok: false,
      reason: err.name === 'AbortError' ? 'timeout' : err.message,
      providerId,
    };
  }
}

/**
 * Demo / offline stub when no LLM is available.
 * @param {{ document: object, extraction: object, settings?: object }} args
 */
export function generateStubDeepSkim({ document, extraction, settings = {} }) {
  const title = document.title || document.name || 'Untitled';
  const sample = (extraction.text || '').slice(0, 600).replace(/\n+/g, ' ');
  const { lenses } = resolvePersonalization(settings);
  const hookBlock = (lenses.length ? lenses : resolvePersonalization({}).lenses)
    .slice(0, 3)
    .map(
      (hook) =>
        `- **Hook:** ${hook}\n  - **Tension or resonance:** After real generation, ask how this lens contacts (or fails to contact) the source.\n  - **Open question for the reader:** What does this text do to your working model of “${hook}”?`
    )
    .join('\n');
  const markdown = `# ${title}

## 1. Title + Bibliographic Note
- **Title:** ${title}
- **Author(s):** Unknown / not extractable
- **Year / Edition / Source cues:** Not available offline
- **Genre / form:** Unknown
- **Length signal:** ~${document.pageCount ?? '?'} pages
- **Extraction confidence:** ${extraction.quality || 'unknown'} — stub mode (no LLM connected)
- **One-sentence thesis:** *[Connect a local LLM in Settings to generate a real deep-skim.]* Source opens with: “${sample.slice(0, 180)}…”

## 2. Hierarchical Outline + Core Claims
- **I. [Stub]** Configure Ollama or an OpenAI-compatible endpoint, then re-run generation.
  - **I.a** Extracted text is stored locally and ready (${(extraction.text || '').length} characters).
  - **I.b** Method: ${extraction.method || 'native'}; quality: ${extraction.quality || 'n/a'}.

## 3. 4–6 Verbatim High-Signal Passages
> “${sample.slice(0, 280) || 'No text extracted.'}…”

- **Why it matters:** Placeholder excerpt from the start of the extracted text.
- **Location cue:** opening pages

## 4. Mental Models & Diagrammatic Structure
- **Name / label:** Pending full generation
- **Nodes / elements:** —
- **Relations / dynamics:** —
- **What it is used to explain:** Run generation with a live model to reconstruct conceptual structure.
- **Figure reference:** ${(extraction.figures || []).map((f) => f.caption).join('; ') || 'none'}

## 5. Active-Recall Questions
**Q1.** What is the central problem this text appears to address (based on the opening)?
**A1.** Re-read the bibliographic thesis after a real generation; stub cannot answer reliably.

**Q2.** Which extraction method was used for this document?
**A2.** ${extraction.method || 'native'} (quality: ${extraction.quality || 'unknown'}).

**Q3.** Why might OCR be required for this PDF?
**A3.** If native text quality is low or pages are image-only / diagram-heavy.

**Q4.** What local data is stored for this document?
**A4.** PDF bytes, extracted markdown/text, figure renders, and any generated summaries in IndexedDB.

**Q5.** What should you do next to obtain a real deep-skim?
**A5.** Open Settings → Use free Gemini (or Ollama for private), paste key if needed, then Generate deep-skim.

## 6. Connections to Existing Knowledge
**Personalization placeholder — seed for later editing.**

${hookBlock}

> *Reader note: replace or extend these hooks with your own notes after review. Edit lenses anytime in Settings → Research lenses.*

## 7. Dual-Pressure Stress Test

### 7a. If the central claims are wrong
- Stub only: re-run after connecting a model; use this section to pressure-test real claims.

### 7b. If the central claims are correct
- Stub only: once generated, force renegotiation of biases here deliberately.

## 8. What Remains Unclear / Worth Full Reading
- Full deep-skim not yet generated (offline stub).
- Extraction is local and ready for generation.
- Explicit recommendation: **Promote to full reading list** if this is ASAP material — with rationale: real summary pending LLM.
`;

  return parseDeepSkimMarkdown(markdown);
}

export { shouldUseMultipass, chunkSourceText } from './multipass.js';
