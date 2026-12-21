/**
 * Map-reduce multipass for long sources.
 *
 * Pass A (map): each chunk → substantial claim/quote/model notes (100% page coverage, never drops chunks)
 * Pass A.5 (optional hierarchical reduce): condense >maxMapChunks map cards into section cards
 * Pass B (staged reduce): write §1–2, §3–4, §5–9 with scoped context, then assemble
 */

/** Soft caps so free-tier weekly use stays sane */
export const MULTIPASS_DEFAULTS = {
  enabled: true,
  /** Slightly smaller chunks → more maps → better coverage for substantial reads */
  mapChunkChars: 55_000,
  maxMapChunks: 12,
  /** Upper ceiling per map chunk before switching to hierarchical reduce */
  hardChunkCap: 110_000,
  mapDelayMs: 450,
  maxRetries: 2,
};

function extractPageNumbers(text) {
  const nums = [];
  const re = /<!--\s*page\s+(\d+)\s*-->/gi;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    nums.push(Number(m[1]));
  }
  return [...new Set(nums)].sort((a, b) => a - b);
}

/**
 * Pack whole atomic units (pages or paragraphs) into balanced chunks without ever
 * dropping a unit or splitting across unit boundaries.
 */
function packUnitsBalanced(units, { targetChars, maxBuckets }) {
  const buckets = [];
  const lengths = units.map((u) => u.length);
  let remainingChars = lengths.reduce((a, b) => a + b, 0);

  let buf = [];
  let bufLen = 0;

  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    const uLen = lengths[i];
    const remainingBuckets = maxBuckets != null ? Math.max(1, maxBuckets - buckets.length) : Infinity;
    const dynamicTarget =
      maxBuckets != null
        ? Math.max(targetChars, Math.ceil(remainingChars / remainingBuckets))
        : targetChars;

    if (buf.length > 0 && bufLen + uLen + 1 > dynamicTarget && remainingBuckets > 1) {
      buckets.push(buf.join('\n'));
      buf = [u];
      bufLen = uLen;
    } else {
      buf.push(u);
      bufLen += uLen + (buf.length > 1 ? 1 : 0);
    }
    remainingChars -= uLen;
  }

  if (buf.length > 0) {
    buckets.push(buf.join('\n'));
  }

  return buckets;
}

/**
 * Split source into ordered chunks.
 * - Prefers <!-- page N --> boundaries and NEVER splits inside a page or silently drops chunks.
 * - When allowHierarchical is false (default), scales chunk size cleanly to fit within maxChunks
 *   while preserving 100% of pages.
 * - When allowHierarchical is true and total text exceeds maxChunks * hardChunkCap, caps each
 *   chunk near hardChunkCap and emits >maxChunks chunks so the caller can run hierarchical reduce.
 */
export function chunkSourceText(
  text,
  {
    chunkChars = MULTIPASS_DEFAULTS.mapChunkChars,
    maxChunks = MULTIPASS_DEFAULTS.maxMapChunks,
    allowHierarchical = false,
    hardChunkCap = MULTIPASS_DEFAULTS.hardChunkCap,
  } = {}
) {
  const raw = (text || '').trim();
  if (!raw) return [];

  const safeMaxChunks = Math.max(1, Number(maxChunks) || MULTIPASS_DEFAULTS.maxMapChunks);
  const safeChunkChars = Math.max(1000, Number(chunkChars) || MULTIPASS_DEFAULTS.mapChunkChars);
  const safeHardCap = Math.max(safeChunkChars, Number(hardChunkCap) || MULTIPASS_DEFAULTS.hardChunkCap);

  const pageParts = raw.split(/(?=<!--\s*page\s+\d+\s*-->)/i).filter((p) => p.trim());
  let units;

  if (pageParts.length >= 2) {
    units = pageParts;
  } else {
    // Split plain text cleanly on paragraph boundaries (fallback to line / hard slice for giant paragraphs)
    const paras = raw.split(/\n\n+/).filter((p) => p.trim());
    units = [];
    for (const para of paras) {
      if (para.length <= safeChunkChars) {
        units.push(para);
      } else {
        for (let i = 0; i < para.length; i += safeChunkChars) {
          units.push(para.slice(i, i + safeChunkChars));
        }
      }
    }
    if (!units.length) units = [raw];
  }

  const totalLen = units.reduce((sum, u) => sum + u.length, 0);
  const scaledForMax = Math.ceil(totalLen / safeMaxChunks);
  const useHierarchical = allowHierarchical && scaledForMax > safeHardCap;

  const final = packUnitsBalanced(units, {
    targetChars: useHierarchical ? safeHardCap : Math.max(safeChunkChars, scaledForMax),
    maxBuckets: useHierarchical ? null : safeMaxChunks,
  });

  return final.map((t, i) => {
    const pages = extractPageNumbers(t);
    return {
      index: i + 1,
      total: final.length,
      label:
        pages.length > 0
          ? `chunk ${i + 1}/${final.length} (pp. ${pages[0]}–${pages[pages.length - 1]})`
          : `chunk ${i + 1}/${final.length}`,
      text: t,
      pages,
      pageStart: pages.length ? pages[0] : null,
      pageEnd: pages.length ? pages[pages.length - 1] : null,
    };
  });
}

/**
 * Compute exact page coverage across source text and produced chunks.
 */
export function computeCoverage(
  sourceText,
  chunks = null,
  { truncated = false, totalSourcePages = null } = {}
) {
  const sourcePages = extractPageNumbers(sourceText);
  const coveredPages = chunks
    ? [...new Set(chunks.flatMap((c) => (c.pages?.length ? c.pages : extractPageNumbers(c.text))))].sort(
        (a, b) => a - b
      )
    : sourcePages;

  const coveredSet = new Set(coveredPages);
  const expectedPages = sourcePages.length
    ? sourcePages
    : totalSourcePages && totalSourcePages > 0
      ? Array.from({ length: totalSourcePages }, (_, i) => i + 1)
      : [];

  const missingPages = expectedPages.filter((p) => !coveredSet.has(p));
  const totalPages = expectedPages.length || totalSourcePages || coveredPages.length || 0;
  const coverageRatio =
    totalPages > 0 ? Math.round((coveredPages.length / totalPages) * 1000) / 1000 : truncated ? 0 : 1;
  const isTruncated = Boolean(truncated || missingPages.length > 0);

  let summary;
  if (totalPages > 0 && missingPages.length === 0 && !truncated) {
    const lo = coveredPages[0];
    const hi = coveredPages[coveredPages.length - 1];
    summary = `Full coverage: ${coveredPages.length}/${totalPages} pages (100%, PDF pp. ${lo}–${hi}; truncated: no)`;
  } else if (totalPages > 0) {
    const pct = Math.round(coverageRatio * 100);
    const missPreview =
      missingPages.length > 8
        ? `${missingPages.slice(0, 6).join(', ')} … (${missingPages.length} pages)`
        : missingPages.join(', ');
    summary = `Partial coverage: ${coveredPages.length}/${totalPages} pages (${pct}%; truncated: yes${missPreview ? `; missing PDF pp.: ${missPreview}` : ''})`;
  } else {
    summary = isTruncated
      ? 'Partial coverage (source truncated for model context)'
      : 'Full coverage (no page markers in source; truncated: no)';
  }

  return {
    totalPages,
    coveredPages,
    missingPages,
    coverageRatio,
    truncated: isTruncated,
    summary,
  };
}

export const MAP_SYSTEM_PROMPT = `You extract a **substantial map card** from ONE chunk of a longer work for later condensed-reading merge.

This is not a blurb. Preserve argumentative flesh so a later stage can write a 10–50 page condensed reading.

Rules:
1. Claims only — no topic labels, no fluff.
2. Ground every point in THIS chunk. Mark (inference) when needed.
3. Verbatim quotes must be exact (light ellipsis … ok). Prefer **high-signal** quotes with exact \`<!-- page N -->\` PDF page cues.
4. Reconstruct mechanisms: how arguments move, not only conclusions.
5. If TOC/index/bibliography noise, say so and extract little.
6. Markdown only. No preamble.

Exact headings:

## Chunk map
- **Position:** opening / early / mid / late / end (best guess)
- **Local thesis:** 2–3 sentences for this chunk
- **Argumentative heat:** what is being fought for or against here

## Core claims in this chunk
For each claim (aim **4–10** if dense; fewer if thin or transitional):

### C[n]. [Full claim sentence]
- **Mechanism:** how the author gets here (2–5 sentences)
- **Supports:** evidence, cases, authorities, distinctions
- **Implications / limits:** what follows; what is assumed
- **Links:** how this continues or revises earlier moves (if visible)

## Verbatim candidates
Select **3–8** high-signal quotes when the chunk allows:

> "exact quote"

- **Why it matters:** 2–3 sentences
- **Cue:** PDF page number from \`<!-- page N -->\` (plus section if visible)

## Mental models / frameworks
- **Name:** … | **Elements:** … | **Dynamics:** … | **Used to explain:** …

## Distinctions / definitions worth keeping
- term — definition/use in this chunk

## Local narrative of the chunk
A short continuous reconstruction (150–300 words) of what this chunk *does* argumentatively — not a theme list.

## Gaps / what this chunk cannot settle
- …`;

export const HIERARCHICAL_REDUCE_SYSTEM_PROMPT = `You condense a sequential batch of **chunk map cards** from a very long book into ONE unified **section map card** for final synthesis.

Rules:
1. Preserve every distinct high-signal claim, mechanism, distinction, and mental model; merge duplicates.
2. Keep exact verbatim quotes unchanged with their PDF page cues — never paraphrase or invent quotes.
3. Preserve early → late argumentative progression across the batch.
4. Use the same map card headings (## Chunk map, ## Core claims in this chunk, ## Verbatim candidates, ## Mental models / frameworks, ## Distinctions / definitions worth keeping, ## Local narrative of the chunk, ## Gaps / what this chunk cannot settle).
5. Markdown only. No preamble.`;

export function buildHierarchicalReducePrompt({ batch, batchIndex, totalBatches, meta }) {
  const labels = batch.map((m) => m.label).join(', ');
  return `Condense sequential map cards (${labels}) into Section Map ${batchIndex}/${totalBatches} for "${meta.title || meta.filename || 'unknown'}".

## Input map cards
${formatMapsBlock(batch)}

Output one unified section map card preserving distinct claims, mechanisms, mental models, and exact verbatim quotes with PDF page cues.`;
}

/**
 * Extract the Local thesis field from a completed map card to pass as context to the next chunk.
 */
export function extractLocalThesis(mapContent) {
  const text = String(mapContent || '');
  const m = text.match(/-\s*\*\*Local thesis:\*\*\s*(.+?)(?=\n-\s*\*\*|\n##\s|$)/is);
  if (!m) return '';
  return m[1].replace(/\s+/g, ' ').trim().slice(0, 450);
}

/**
 * Count distinct claim headings (### C1. ... or ### 1. ...) extracted across map cards.
 */
export function countExtractedClaims(maps = []) {
  let count = 0;
  for (const m of maps || []) {
    const matches = String(m?.content || '').match(/^###\s*(?:C\d+|\d+)\./gm);
    if (matches) count += matches.length;
  }
  return count;
}

export function buildMapUserPrompt({
  chunk,
  meta,
  depth = null,
  tocOutline = '',
  priorThesis = '',
}) {
  const depthLine = depth
    ? `Later condensed-reading guide: up to ~${depth.targetPagesMin}–${depth.targetPagesMax} pages of notes for the whole work — capture genuine argumentative density without padding.`
    : `Make this map dense enough to feed a substantial condensed reading of the whole work.`;

  const tocBlock = tocOutline
    ? `\n## Document outline / TOC (orientation only)\n${tocOutline}\n`
    : '';
  const priorBlock = priorThesis
    ? `\n## Previous chunk's local thesis (for continuity)\n> ${priorThesis}\n`
    : '';

  return `Map this chunk for later merge into a **substantial condensed reading** (not an abstract).

${depthLine}

## Document
- Filename: ${meta.filename || 'unknown'}
- Title hint: ${meta.title || 'unknown'}
- Page count: ${meta.pageCount ?? 'unknown'}
- Chunk: ${chunk.label} (${chunk.index} of ${chunk.total})
- Chunk characters: ${chunk.text.length}
${tocBlock}${priorBlock}
## Chunk text
---
${chunk.text}
---

Output only the map card with the required headings. Cite PDF page numbers from \`<!-- page N -->\` markers for quotes and key moves.`;
}

export function formatMapsBlock(maps) {
  return maps
    .map((m, i) => `### Map ${i + 1}/${maps.length} (${m.label || `chunk ${i + 1}`})\n${m.content}`)
    .join('\n\n---\n\n');
}

export function figuresBlock(figures = []) {
  if (!figures.length) return '(No figure captions provided.)';
  return figures
    .map(
      (f, i) =>
        `- Figure ${i + 1}${f.page != null ? ` (p.${f.page})` : ''}: ${f.caption || f.note || 'image'}`
    )
    .join('\n');
}

/**
 * Extract one or more ## sections from a map card by heading regex.
 */
export function extractMapSections(mapContent, headingRegexes = []) {
  const lines = String(mapContent || '').split('\n');
  const out = [];
  let keep = false;

  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      keep = headingRegexes.some((re) => re.test(line));
    }
    if (keep) out.push(line);
  }
  return out.join('\n').trim();
}

/**
 * Build a stage-scoped material bundle for stagedCondensedWrite (Parts A, B, C)
 * to prevent redundant context bloat across calls.
 */
export function buildScopedReduceMaterial({
  part,
  maps,
  figures = [],
  headTail = '',
  sourceChars = 0,
  chunkCount = 0,
  coverage = null,
  tocOutline = '',
}) {
  const covLine = coverage?.summary || `Chunks mapped: ${chunkCount}; source chars: ${sourceChars}`;
  const tocBlock = tocOutline ? `\n## Document TOC / outline\n${tocOutline}\n` : '';

  if (part === 'A') {
    // Part A (§1–§2): needs claims, mechanisms, distinctions, narratives, gaps — omit bulky quote banks
    const slimMaps = maps.map((m, i) => {
      const kept = extractMapSections(m.content, [
        /^##\s*Chunk map/i,
        /^##\s*Core claims/i,
        /^##\s*Distinctions/i,
        /^##\s*Local narrative/i,
        /^##\s*Gaps/i,
      ]);
      return { label: m.label || `chunk ${i + 1}`, content: kept || m.content };
    });
    return `## Coverage
- ${covLine}
- Chunks mapped: ${chunkCount}
- Source characters: ${sourceChars}
${tocBlock}
## Figures
${figuresBlock(figures)}

## Map cards (claims, mechanisms & narrative)
${formatMapsBlock(slimMaps)}

## Raw head/tail sample
${headTail || '(none)'}`;
  }

  if (part === 'B') {
    // Part B (§3–§4): needs verbatim quote banks, mental models, distinctions, and chunk orientation
    const slimMaps = maps.map((m, i) => {
      const kept = extractMapSections(m.content, [
        /^##\s*Chunk map/i,
        /^##\s*Verbatim candidates/i,
        /^##\s*Mental models/i,
        /^##\s*Distinctions/i,
      ]);
      return { label: m.label || `chunk ${i + 1}`, content: kept || m.content };
    });
    return `## Coverage
- ${covLine}
- Chunks mapped: ${chunkCount}

## Figures
${figuresBlock(figures)}

## Map cards (verbatim candidates, mental models & definitions)
${formatMapsBlock(slimMaps)}`;
  }

  // Part C (§5–§9): needs chunk orientation, claim headings, gaps, and TOC — not full quote prose
  const slimMaps = maps.map((m, i) => {
    const chunkAndGaps = extractMapSections(m.content, [
      /^##\s*Chunk map/i,
      /^##\s*Gaps/i,
    ]);
    const claimTitles = (String(m.content || '').match(/^###\s*(?:C\d+|\d+)\.[^\n]+/gm) || []).join('\n');
    const combined = [chunkAndGaps, claimTitles ? `## Claim headlines\n${claimTitles}` : '']
      .filter(Boolean)
      .join('\n\n');
    return { label: m.label || `chunk ${i + 1}`, content: combined || m.content.slice(0, 2000) };
  });
  return `## Coverage
- ${covLine}
- Chunks mapped: ${chunkCount}
${tocBlock}
## Map digest (chunk theses, claim headlines & gaps)
${formatMapsBlock(slimMaps)}`;
}

/**
 * Compact prior-part summary so Part B and Part C stay consistent with earlier parts
 * without re-sending 10k+ words of full prose.
 */
export function summarizePriorPart(markdown, { forPart }) {
  const md = String(markdown || '').trim();
  if (!md) return '';

  const titleLine = md.match(/^#\s+[^\n]+/m)?.[0] || '';
  const sec1 = md.match(/(?:^|\n)##\s*1\.[^\n]*[\s\S]*?(?=\n##\s*\d+\.|$)/i)?.[0]?.trim() || '';

  if (forPart === 'B') {
    const claimHeadings = (md.match(/^###\s+[IVXLCDM\d]+\.[^\n]+/gm) || []).join('\n');
    return [
      titleLine,
      sec1,
      claimHeadings ? `## §2 Claim headings already written (link §3 quotes to these)\n${claimHeadings}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  // forPart === 'C': include §1, §2 claim headings + Stakes lines, and §4 mental model names
  const claimLines = [];
  const lines = md.split('\n');
  for (const line of lines) {
    if (/^###\s+[IVXLCDM\d]+\./.test(line) || /^\*\*Stakes:\*\*/i.test(line.trim())) {
      claimLines.push(line.trim());
    }
  }
  const modelLines = [];
  const sec4 = md.match(/(?:^|\n)##\s*4\.[^\n]*[\s\S]*?(?=\n##\s*\d+\.|$)/i)?.[0] || '';
  for (const line of sec4.split('\n')) {
    if (/^-\s*\*\*(?:Name|What it is used to explain|Failure modes)/i.test(line.trim()) || /^###\s+/.test(line)) {
      modelLines.push(line.trim());
    }
  }

  return [
    titleLine,
    sec1,
    claimLines.length ? `## §2 Claim spine already written\n${claimLines.join('\n')}` : '',
    modelLines.length ? `## §4 Mental models already written\n${modelLines.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Single-shot reduce (fallback / short multipass).
 */
export function buildReduceUserPrompt({
  meta,
  maps,
  figures = [],
  sourceChars,
  chunkCount,
  headTailSample = '',
  depth,
  coverage = null,
}) {
  const truncatedLine = coverage
    ? coverage.summary
    : 'Coverage unknown — report any gaps honestly in §1 and §8';

  return `You have **map cards** covering a long source in ${chunkCount} sequential chunks (source ~${sourceChars.toLocaleString()} characters). Produce a **substantial condensed reading** — full structured deep-skim §1–§9 — by synthesizing the maps.

This should feel like a careful reading (soft guide: up to **${depth.targetPagesMin}–${depth.targetPagesMax} pages** if source density warrants; never pad thin material).

## Document metadata
- Filename: ${meta.filename || 'unknown'}
- Title hint: ${meta.title || 'unknown'}
- Page count: ${meta.pageCount ?? 'unknown'}
- Extraction method: ${meta.method || 'native'}
- Extraction quality: ${meta.quality || 'unknown'}
- Multipass: YES — maps are the compressed full-source proxy
- Coverage: ${truncatedLine}

## Figure / image notes
${figuresBlock(figures)}

## Map cards (primary evidence)
${formatMapsBlock(maps)}

## Optional raw head/tail sample
---
${headTailSample || '(none)'}
---

## Multipass reduce rules
1. §2 is the bulk: full claim blocks with stakes/mechanism/supports/limits across the whole spine.
2. Prefer verbatim from map quote banks; never invent quotes.
3. Deduplicate; keep strongest specific forms; preserve order early→late when possible.
4. Use the depth guide as soft targets/upper bounds — never pad thin sources.
5. Exact §1–§9 headings. For §9, use exact PDF page numbers from \`<!-- page N -->\` markers. Markdown only.

Begin the substantial condensed reading now.`;
}

export function headTailSample(text, budget = 20_000) {
  const t = text || '';
  if (t.length <= budget) return t;
  const head = Math.floor(budget * 0.6);
  const tail = budget - head - 80;
  return (
    t.slice(0, head) +
    '\n\n<!-- … middle omitted in raw sample; see map cards … -->\n\n' +
    t.slice(-tail)
  );
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function shouldUseMultipass(sourceText, settings = {}) {
  if (settings.multipassEnabled === false) return false;
  const maxChars = settings.maxContextChars || 120_000;
  return (sourceText || '').length > maxChars;
}

/**
 * Material bundle for staged reduce prompts (full bundle, backward-compatible).
 */
export function buildReduceMaterial({
  maps,
  figures,
  headTail,
  sourceChars,
  chunkCount,
  coverage = null,
}) {
  return `## Coverage
- ${coverage?.summary || `Chunks mapped: ${chunkCount}`}
- Chunks mapped: ${chunkCount}
- Source characters: ${sourceChars}

## Figures
${figuresBlock(figures)}

## Map cards
${formatMapsBlock(maps)}

## Raw head/tail sample
${headTail || '(none)'}`;
}
