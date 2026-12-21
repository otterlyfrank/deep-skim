/**
 * Deep-Skim unit tests (Node 17+ compatible).
 * Run: npm test
 */
import assert from 'node:assert/strict';
import { scorePageText, assessDocumentQuality } from '../src/extraction/quality.js';
import {
  dehyphenateText,
  cleanAcademicPageTexts,
  detectPrintedPageOffset,
  extractTocOutline,
  rebuildReadingOrder,
} from '../src/extraction/pdf.js';
import {
  chunkSourceText,
  computeCoverage,
  extractLocalThesis,
  countExtractedClaims,
  buildScopedReduceMaterial,
  summarizePriorPart,
  buildMapUserPrompt,
} from '../src/generation/multipass.js';
import { parseDeepSkimMarkdown, extractQuestions } from '../src/generation/parser.js';
import {
  parseResearchLenses,
  buildStagedPartPrompt,
  estimateDepth,
  depthBriefMarkdown,
} from '../src/generation/prompt.js';
import {
  parseRecommendedSegments,
  attachLongReadExtracts,
  buildMultiWeekPlan,
  multiWeekPlanMarkdown,
} from '../src/generation/longread.js';
import {
  verifyQuotesInMarkdown,
  findQuoteInSource,
  indexSourcePages,
} from '../src/generation/quotes.js';
import { extractWeekSource } from '../src/generation/projects.js';
import { detectTruncation, checkMissingHeadings } from '../src/generation/llm.js';

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeSyntheticBook(numPages, charsPerPage = 2000) {
  const unit = 'argument mechanism evidence claim distinction ';
  const body = unit.repeat(Math.ceil(charsPerPage / unit.length)).slice(0, charsPerPage);
  return Array.from(
    { length: numPages },
    (_, i) => `<!-- page ${i + 1} -->\n\nPage ${i + 1} content: ${body}`
  ).join('\n\n');
}

// ── Quality & Unicode letter scoring ──

test('scorePageText flags empty / garbage', () => {
  const empty = scorePageText('');
  assert.ok(empty.score < 0.6);
  assert.ok(empty.issues.includes('very_short'));
  const good = scorePageText(
    'This is a reasonable paragraph of native PDF text with enough letters to look real and healthy for extraction quality scoring.'
  );
  assert.ok(good.score > 0.7);
});

test('scorePageText handles Greek and Cyrillic without false low_letter_ratio', () => {
  const greek =
    'Η φιλοσοφία της διαφοράς και της επανάληψης εξετάζει την εμμένεια και τη δομή της σκέψης σε ακαδημαϊκά κείμενα με επαρκές μήκος και σαφήνεια.';
  const cyrillic =
    'Философия различия и повторения рассматривает имманентность и структуру мышления в академических текстах с достаточным объёмом и точностью.';
  const gScore = scorePageText(greek);
  const cScore = scorePageText(cyrillic);
  assert.ok(!gScore.issues.includes('low_letter_ratio'), `Greek flagged: ${gScore.issues}`);
  assert.ok(!cScore.issues.includes('low_letter_ratio'), `Cyrillic flagged: ${cScore.issues}`);
  assert.ok(gScore.score >= 0.85, `Greek score too low: ${gScore.score}`);
  assert.ok(cScore.score >= 0.85, `Cyrillic score too low: ${cScore.score}`);
});

test('assessDocumentQuality aggregates pages', () => {
  const pages = [
    'A full enough paragraph of readable text for scoring.',
    'Another page with substantial content so the average stays high.',
  ];
  const a = assessDocumentQuality(pages);
  assert.ok(['high', 'medium', 'low'].includes(a.quality));
  assert.ok(typeof a.qualityScore === 'number');
  assert.ok(Array.isArray(a.pageScores));
});

// ── Chunking & 100% page coverage ──

test('chunkSourceText respects max chunks and preserves 100% of pages', () => {
  const pages = Array.from({ length: 40 }, (_, i) => `<!-- page ${i + 1} -->\n\n${'word '.repeat(800)}`).join(
    '\n'
  );
  const chunks = chunkSourceText(pages, { chunkChars: 5000, maxChunks: 6 });
  assert.ok(chunks.length >= 1);
  assert.ok(chunks.length <= 6, `got ${chunks.length}`);
  assert.ok(chunks[0].text.length > 0);
  const cov = computeCoverage(pages, chunks);
  assert.equal(cov.coveredPages.length, 40);
  assert.equal(cov.missingPages.length, 0);
  assert.equal(cov.truncated, false);
});

for (const pageCount of [400, 500, 800]) {
  test(`chunkSourceText preserves 100% page coverage on ${pageCount}-page synthetic book`, () => {
    const book = makeSyntheticBook(pageCount, 2000);

    // Mode 1: bounded maxChunks (12) — dynamically scales chunk size, never drops pages
    const bounded = chunkSourceText(book, { chunkChars: 55_000, maxChunks: 12 });
    assert.ok(bounded.length <= 12, `expected <=12 chunks, got ${bounded.length}`);
    const covBounded = computeCoverage(book, bounded);
    assert.equal(covBounded.coveredPages.length, pageCount);
    assert.equal(covBounded.missingPages.length, 0);
    assert.equal(covBounded.coverageRatio, 1);
    assert.equal(covBounded.truncated, false);

    // Verify no page is split across two chunks
    const seen = new Set();
    for (const c of bounded) {
      for (const p of c.pages) {
        assert.ok(!seen.has(p), `page ${p} duplicated/split across chunks`);
        seen.add(p);
      }
    }

    // Mode 2: hierarchical mode — caps chunk size and emits >maxChunks for hierarchical reduce, still 100%
    const hier = chunkSourceText(book, {
      chunkChars: 55_000,
      maxChunks: 12,
      allowHierarchical: true,
      hardChunkCap: 110_000,
    });
    const covHier = computeCoverage(book, hier);
    assert.equal(covHier.coveredPages.length, pageCount);
    assert.equal(covHier.missingPages.length, 0);
    assert.equal(covHier.truncated, false);
    if (pageCount === 800) {
      assert.ok(hier.length > 12, `800p hierarchical mode should emit >12 chunks, got ${hier.length}`);
    }
  });
}

test('200-page weekly band keeps 100% page coverage across extractWeekSource + chunkSourceText', () => {
  const book = makeSyntheticBook(400, 2000);
  const band = extractWeekSource(book, 1, 200, { maxChars: 2_000_000 });
  assert.equal(band.found, true);
  assert.equal(band.truncated, false);
  assert.equal(band.coveredPages.length, 200);

  const chunks = chunkSourceText(band.text, { chunkChars: 55_000, maxChunks: 6 });
  assert.ok(chunks.length <= 6);
  const cov = computeCoverage(band.text, chunks);
  assert.equal(cov.coveredPages.length, 200);
  assert.equal(cov.missingPages.length, 0);
  assert.equal(cov.truncated, false);
});

// ── Page-range parsing & §9 validation ──

test('parseRecommendedSegments rejects year spans and out-of-bounds ranges', () => {
  const md = `## 9. Recommended Long-Reads
### Segment 1: Interwar crisis (1914–1918)
- **Pages:** 12–19
- **Core message:** Covers claims 1–3 and the 1929–1933 fiscal collapse.
- **Links to claims:** §2 claims 1–3

### Segment 2: Out of bounds
- **Pages:** 450–465
- **Core message:** Should be discarded when totalPages is 200.

### Segment 3: Clamped end
- **Pages:** 195–210
- **Core message:** End should clamp to 200.
`;

  const segs = parseRecommendedSegments(md, { totalPages: 200 });
  assert.equal(segs.length, 2, `expected 2 valid segments, got ${JSON.stringify(segs)}`);
  assert.equal(segs[0].start, 12);
  assert.equal(segs[0].end, 19);
  assert.equal(segs[1].start, 195);
  assert.equal(segs[1].end, 200);

  // Ensure year spans like 1914-1918 or 1929-1933 were never parsed as segments
  assert.ok(!segs.some((s) => s.start === 1914 || s.start === 1929 || s.start === 1));
});

test('attachLongReadExtracts pulls matching PDF pages and respects resilient §9 heading', () => {
  const src = makeSyntheticBook(30, 300);
  const md = `# Test Book

## 8. What Remains Unclear / Worth Full Reading
- Needs full read.

## 9. Recommended Source Passages
### Segment 1: Core thesis
- **Pages:** 5–7
- **Core message:** Key argument.
`;
  const out = attachLongReadExtracts(md, src, { maxSegments: 3 });
  assert.equal(out.segments.length, 1);
  assert.equal(out.segments[0].start, 5);
  assert.equal(out.segments[0].end, 7);
  assert.equal(out.longReads[0].found, true);
  assert.match(out.longReads[0].text, /<!-- page 5 -->/);
  assert.match(out.longReads[0].text, /<!-- page 7 -->/);
  // Should not duplicate §9 heading
  assert.equal((out.markdown.match(/^##\s*9\./gm) || []).length, 1);
});

// ── Programmatic quote verification ──

test('verifyQuotesInMarkdown verifies exact, hyphenated, ellipsis, cross-page, and flags unverified quotes', () => {
  const source = [
    '<!-- page 14 -->',
    'Immanence is not a secondary prop-\nerty of being; it is the very plane on which concepts are constructed and tested.',
    '<!-- page 15 -->',
    'Without empirical constraints, speculative metaphysics drifts into ungrounded abstraction.',
  ].join('\n\n');

  const md = `# Sample

## 3. Verbatim High-Signal Passages

> “Immanence is not a secondary property of being; it is the very plane on which concepts are constructed”

- **Why it matters:** Establishes the core thesis.

> "Immanence is not a secondary property … concepts are constructed and tested."

- **Why it matters:** Ellipsis form.

> "concepts are constructed and tested. Without empirical constraints, speculative metaphysics drifts"

- **Why it matters:** Spans pages 14–15.

> "This completely invented quote never appears anywhere in the book."

- **Why it matters:** Fabricated copy-of-a-copy.

## 4. Mental Models & Diagrammatic Structure
Model here.
`;

  const res = verifyQuotesInMarkdown(md, source);
  assert.equal(res.stats.total, 4);
  assert.equal(res.stats.verified, 3);
  assert.equal(res.stats.unverified, 1);
  assert.match(res.markdown, /verified verbatim \(PDF p\. 14\)/);
  assert.match(res.markdown, /verified verbatim \(PDF pp\. 14–15\)/);
  assert.match(res.markdown, /\[not verified verbatim in source\]/);
});

test('findQuoteInSource supports conservative fuzzy match for minor OCR variance', () => {
  const pages = indexSourcePages(
    '<!-- page 9 -->\nThe federal balance between local autarky and global market exchange requires durable institutional mediation.'
  );
  const res = findQuoteInSource(
    'The federal balance between local autarky and gl0bal market exchange requires durable institutional mediation.',
    pages
  );
  assert.equal(res.verified, true);
  assert.equal(res.matchType, 'fuzzy');
  assert.equal(res.page, 9);
});

// ── PDF academic text cleanup & two-column reading order ──

test('dehyphenateText rejoins line-break hyphens safely', () => {
  const input = 'This is a philoso-\nphical argu-\nment about Self-\nGovernment and:\n- bullet item';
  const out = dehyphenateText(input);
  assert.match(out, /philosophical argument/);
  assert.match(out, /Self-\nGovernment/);
  assert.match(out, /- bullet item/);
});

test('detectPrintedPageOffset and cleanAcademicPageTexts handle running heads and folios', () => {
  const rawPages = Array.from({ length: 10 }, (_, i) => {
    const pdfPage = i + 1;
    if (pdfPage <= 3) return `Front matter page ${pdfPage}\nSome preface text.`;
    const printed = pdfPage - 3;
    return [
      'DIFFERENCE AND REPETITION',
      'First body paragraph of the page with real philosophical content.',
      'Second body paragraph continuing the argument cleanly.',
      String(printed),
    ].join('\n');
  });

  const offset = detectPrintedPageOffset(rawPages);
  assert.ok(offset, 'expected offset to be detected');
  assert.equal(offset.offset, 3);
  assert.ok(offset.confidence >= 0.8);

  const cleaned = cleanAcademicPageTexts(rawPages);
  // Running head and standalone folio should be stripped from body pages
  assert.ok(!cleaned[5].includes('DIFFERENCE AND REPETITION'));
  assert.ok(!/^3$/m.test(cleaned[5]));
  assert.match(cleaned[5], /First body paragraph/);
});

test('rebuildReadingOrder handles two-column academic pages without interleaving', () => {
  // Construct synthetic pdf.js textContent with full-width title + two columns (x=50..250 and x=310..510)
  const items = [
    { str: 'Journal Article Title Spanning Both Columns', transform: [1, 0, 0, 14, 120, 760], width: 320, height: 14 },
  ];
  const ys = [700, 680, 660, 640, 620, 600, 580];
  ys.forEach((y, idx) => {
    items.push({ str: `Left line ${idx + 1}`, transform: [1, 0, 0, 10, 50, y], width: 180, height: 10 });
    items.push({ str: `Right line ${idx + 1}`, transform: [1, 0, 0, 10, 320, y], width: 180, height: 10 });
  });

  const text = rebuildReadingOrder({ items });
  const lines = text.split('\n');
  assert.equal(lines[0], 'Journal Article Title Spanning Both Columns');
  const leftEndIdx = lines.indexOf('Left line 7');
  const rightStartIdx = lines.indexOf('Right line 1');
  assert.ok(leftEndIdx > 0 && rightStartIdx > leftEndIdx, `columns interleaved: ${lines.join(' | ')}`);
});

test('extractTocOutline reads PDF outline metadata and fallback Contents pages', () => {
  const fromMeta = extractTocOutline([], [
    { title: 'Introduction', items: [] },
    { title: 'Chapter 1: Immanence', items: [{ title: '1.1 Plane of Immanence', items: [] }] },
  ]);
  assert.match(fromMeta, /- Introduction/);
  assert.match(fromMeta, /  - 1\.1 Plane of Immanence/);

  const fromPages = extractTocOutline([
    'Title Page',
    'Table of Contents\nChapter 1: Foundations 1\nChapter 2: Mechanisms 45',
  ]);
  assert.match(fromPages, /Chapter 1: Foundations 1/);
});

// ── Truncation detection ──

test('detectTruncation recognizes OpenAI, Anthropic, Gemini, and Ollama token-cap reasons', () => {
  assert.deepEqual(detectTruncation({ choices: [{ finish_reason: 'length' }] }), {
    truncated: true,
    finishReason: 'length',
  });
  assert.deepEqual(detectTruncation({ stop_reason: 'max_tokens' }), {
    truncated: true,
    finishReason: 'max_tokens',
  });
  assert.deepEqual(detectTruncation({ candidates: [{ finishReason: 'MAX_TOKENS' }] }), {
    truncated: true,
    finishReason: 'MAX_TOKENS',
  });
  assert.deepEqual(detectTruncation({ done_reason: 'length' }), {
    truncated: true,
    finishReason: 'length',
  });
  assert.equal(detectTruncation({ choices: [{ finish_reason: 'stop' }] }).truncated, false);
  assert.equal(detectTruncation({ stop_reason: 'end_turn' }).truncated, false);
});

test('checkMissingHeadings detects absent required sections', () => {
  const missing = checkMissingHeadings('## 1. Title\n## 2. Hierarchical Outline', [
    { label: '§1', pattern: /^##\s*1\./m },
    { label: '§3', pattern: /^##\s*3\./m },
  ]);
  assert.deepEqual(missing, ['§3']);
});

// ── Depth scaling, map context, scoped reduce & minor cleanups ──

test('estimateDepth supports density scaling and soft-target framing', () => {
  const base = estimateDepth({ pageCount: 400 });
  assert.equal(base.densityScaled, false);
  assert.equal(base.multiWeekSuggested, true);

  // Thin/repetitive 400p book with only 8 distinct extracted claims should not force 12–20 claims
  const thin = estimateDepth({ pageCount: 400, extractedClaimCount: 8 });
  assert.equal(thin.densityScaled, true);
  assert.ok(thin.topClaimsMax <= 8, `expected <=8 claims, got ${thin.topClaimsMax}`);
  assert.ok(thin.topClaimsMin <= thin.topClaimsMax);

  const brief = depthBriefMarkdown(thin);
  assert.match(brief, /soft targets/i);
  assert.match(brief, /Never pad/i);
});

test('extractLocalThesis, countExtractedClaims, and map context injection work cleanly', () => {
  const sampleMap = `## Chunk map
- **Position:** early
- **Local thesis:** The author rejects transcendental idealism in favor of genetic difference.
- **Argumentative heat:** Anti-Hegelian polemic.

## Core claims in this chunk
### C1. Difference is primary over identity.
### C2. Repetition is not generality.

## Verbatim candidates
> "Difference is not diversity."
`;
  assert.match(extractLocalThesis(sampleMap), /rejects transcendental idealism/);
  assert.equal(countExtractedClaims([{ content: sampleMap }]), 2);

  const mapPrompt = buildMapUserPrompt({
    chunk: { index: 2, total: 5, label: 'chunk 2/5 (pp. 41–80)', text: '<!-- page 41 -->\nText' },
    meta: { title: 'Test', pageCount: 200 },
    tocOutline: '- Ch 1: Intro',
    priorThesis: extractLocalThesis(sampleMap),
  });
  assert.match(mapPrompt, /Document outline \/ TOC/);
  assert.match(mapPrompt, /Previous chunk's local thesis/);

  // Scoped reduce trims verbatim banks from Part A and trims local narratives from Part B
  const partA = buildScopedReduceMaterial({
    part: 'A',
    maps: [{ label: 'chunk 1', content: sampleMap }],
    chunkCount: 1,
    sourceChars: 5000,
  });
  const partB = buildScopedReduceMaterial({
    part: 'B',
    maps: [{ label: 'chunk 1', content: sampleMap }],
    chunkCount: 1,
    sourceChars: 5000,
  });
  assert.ok(!partA.includes('Difference is not diversity.'));
  assert.ok(partB.includes('Difference is not diversity.'));
  assert.ok(!partB.includes('### C1.'));
});

test('multiWeekPlanMarkdown uses ### heading so it does not break §8 section parsing', () => {
  const plan = buildMultiWeekPlan({ pageCount: 500 });
  const planMd = multiWeekPlanMarkdown(plan);
  assert.match(planMd, /^### Multi-week reading strategy/m);
  assert.ok(!/^## Multi-week/m.test(planMd));

  const md = `# Big Book

## 8. What Remains Unclear / Worth Full Reading
${planMd}

- Final recommendation: Star.
`;
  const parsed = parseDeepSkimMarkdown(md);
  assert.equal(parsed.sections.length, 1);
  assert.equal(parsed.sections[0].id, 'unclear');
});

test('buildStagedPartPrompt Part C aligns §9 range count with depth.coreLongReadSegments', () => {
  const depthShort = estimateDepth({ pageCount: 50 }); // [1, 2]
  const promptShort = buildStagedPartPrompt({
    part: 'C',
    meta: { title: 'Short', pageCount: 50 },
    depth: depthShort,
    materialLabel: 'extract',
    material: 'text',
  });
  assert.match(promptShort, /\*\*1–2 concrete PDF page ranges\*\*/);

  const depthLong = estimateDepth({ pageCount: 400 }); // [2, 5]
  const promptLong = buildStagedPartPrompt({
    part: 'C',
    meta: { title: 'Long', pageCount: 400 },
    depth: depthLong,
    materialLabel: 'extract',
    material: 'text',
  });
  assert.match(promptLong, /\*\*2–5 concrete PDF page ranges\*\*/);
});

// ── Parser & lenses ──

test('parseDeepSkimMarkdown extracts sections and title', () => {
  const md = `# Sample Title

## 1. Title & Bibliographic Note
Body one.

## 2. Hierarchical Outline + Core Claims
Claims here.

## 5. Active-Recall Questions
**Q1.** What is the claim?
**A1.** Something true.
`;
  const parsed = parseDeepSkimMarkdown(md);
  assert.equal(parsed.title, 'Sample Title');
  assert.ok(parsed.sections.length >= 2);
  const qs = extractQuestions(md);
  assert.ok(qs.length >= 1);
  assert.match(qs[0].question, /claim/i);
});

test('summarizePriorPart keeps Part B/C context compact', () => {
  const partA = `# Book
## 1. Title + Bibliographic Note
- **Title:** Book

## 2. Hierarchical Outline + Core Claims
### I. First major claim.
**Stakes:** Central to chapter 1.
${'Very long prose explanation. '.repeat(200)}
`;
  const forB = summarizePriorPart(partA, { forPart: 'B' });
  assert.ok(forB.includes('### I. First major claim.'));
  assert.ok(forB.length < partA.length * 0.3);
});

test('parseResearchLenses dedupes and splits', () => {
  const lenses = parseResearchLenses('history\nhistory\nmethod, praxis');
  assert.deepEqual(lenses, ['history', 'method', 'praxis']);
});

let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log(`ok - ${t.name}`);
  } catch (err) {
    failed += 1;
    console.error(`not ok - ${t.name}`);
    console.error(err);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
