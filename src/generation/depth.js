/**
 * Scale deep-skim substance to source size and conceptual density.
 * Target: ~200pp book → 10–20 page read; ~500pp → 25–50 page read (soft ceiling, never a padding quota).
 *
 * “Page” here ≈ ~350 words of dense reading notes (~2.2k characters).
 */

/**
 * @param {{ pageCount?: number|null, sourceChars?: number, extractedClaimCount?: number|null }} input
 */
export function estimateDepth({
  pageCount = null,
  sourceChars = 0,
  extractedClaimCount = null,
} = {}) {
  const pages =
    pageCount && pageCount > 0
      ? Number(pageCount)
      : // rough: ~1800–2200 chars extractable text per PDF page
        Math.max(1, Math.round((sourceChars || 0) / 2000));

  // Soft target condensed-reading pages (user-facing scale)
  let targetPagesMin;
  let targetPagesMax;
  if (pages <= 40) {
    targetPagesMin = 4;
    targetPagesMax = 8;
  } else if (pages <= 120) {
    targetPagesMin = 8;
    targetPagesMax = 14;
  } else if (pages <= 250) {
    // ~200pp band
    targetPagesMin = 10;
    targetPagesMax = 20;
  } else if (pages <= 400) {
    targetPagesMin = 18;
    targetPagesMax = 32;
  } else {
    // ~500pp+
    targetPagesMin = 25;
    targetPagesMax = 50;
  }

  const targetPagesMid = Math.round((targetPagesMin + targetPagesMax) / 2);
  // ~350 words/page × 6 chars/word ≈ 2100 chars/page of markdown
  const targetCharsMin = targetPagesMin * 2100;
  const targetCharsMax = targetPagesMax * 2100;
  const targetWordsMin = targetPagesMin * 350;
  const targetWordsMax = targetPagesMax * 350;

  // §2 is the bulk of the “reading” — soft ranges scaled by page count, refined by map density if available
  let topClaims = pages <= 80 ? [5, 12] : pages <= 250 ? [7, 16] : [8, 20];
  const subClaimsPer = pages <= 80 ? [2, 5] : [3, 7];
  let verbatim = pages <= 80 ? [5, 12] : pages <= 250 ? [7, 16] : [8, 20];
  const models = pages <= 80 ? [2, 6] : [3, 8];
  let recallQs = pages <= 80 ? [6, 12] : [8, 14];
  const connectionHooks = [3, 7];
  let densityScaled = false;

  if (typeof extractedClaimCount === 'number' && extractedClaimCount > 0) {
    densityScaled = true;
    const scaledMax = Math.max(4, Math.min(24, Math.round(extractedClaimCount * 0.75)));
    const scaledMin = Math.max(3, Math.min(scaledMax, Math.round(scaledMax * 0.55)));
    topClaims = [scaledMin, scaledMax];
    const scaledQuotesMax = Math.max(4, Math.min(verbatim[1], Math.round(scaledMax * 1.1)));
    const scaledQuotesMin = Math.max(3, Math.min(scaledQuotesMax, Math.round(scaledQuotesMax * 0.55)));
    verbatim = [scaledQuotesMin, scaledQuotesMax];
    const scaledRecallMax = Math.max(5, Math.min(recallQs[1], Math.round(scaledMax * 0.9) + 2));
    const scaledRecallMin = Math.max(4, Math.min(scaledRecallMax, Math.round(scaledRecallMax * 0.6)));
    recallQs = [scaledRecallMin, scaledRecallMax];
  }

  // prose budget for each major claim block in §2 (words)
  const wordsPerClaimBlock = pages <= 120 ? [120, 220] : pages <= 250 ? [150, 320] : [180, 380];

  return {
    sourcePages: pages,
    targetPagesMin,
    targetPagesMax,
    targetPagesMid,
    targetCharsMin,
    targetCharsMax,
    targetWordsMin,
    targetWordsMax,
    topClaimsMin: topClaims[0],
    topClaimsMax: topClaims[1],
    subClaimsMin: subClaimsPer[0],
    subClaimsMax: subClaimsPer[1],
    verbatimMin: verbatim[0],
    verbatimMax: verbatim[1],
    modelsMin: models[0],
    modelsMax: models[1],
    recallMin: recallQs[0],
    recallMax: recallQs[1],
    hooksMin: connectionHooks[0],
    hooksMax: connectionHooks[1],
    wordsPerClaimMin: wordsPerClaimBlock[0],
    wordsPerClaimMax: wordsPerClaimBlock[1],
    densityScaled,
    /** Prefer multi-stage write when target is large */
    useStagedWrite: targetPagesMid >= 10 || pages >= 100,
    /** Optional multi-week project for very long monographs */
    multiWeekSuggested: pages >= 350,
    multiWeekLikely: pages >= 550,
    /** How many core PDF long-read bands to recommend / extract */
    coreLongReadSegments: pages <= 80 ? [1, 2] : pages <= 250 ? [2, 3] : [2, 5],
  };
}

/**
 * Injected into system/user prompts so the model aims for real substance without padding.
 */
export function depthBriefMarkdown(depth) {
  const d = depth;
  const densityNote = d.densityScaled
    ? ' (density-scaled from map-pass claims)'
    : '';
  return `### Condensed-reading depth guide (soft targets / upper bounds${densityNote})

This is **not** an abstract executive summary. It is a **substantial condensed reading** —
a structured substitute for a careful multi-hour skim that the reader can *study*.

These counts are **soft targets and upper bounds, not padding quotas**. If the source is thin,
repetitive, or narrow in scope, emit fewer claims/quotes/questions and note why briefly in §1 or §8
rather than stretching thin material to hit a number.

| Signal | Soft target (up to upper bound) |
|--------|---------------------------------|
| Source scale | ~${d.sourcePages} pages (est.) |
| Condensed reading length | **up to ${d.targetPagesMin}–${d.targetPagesMax} pages** of dense notes (~${d.targetWordsMin}–${d.targetWordsMax} words) |
| §2 top-level claims | **${d.topClaimsMin}–${d.topClaimsMax}** (each a distinct, real argument) |
| Sub-claims per top claim | **${d.subClaimsMin}–${d.subClaimsMax}** with mechanism / evidence / implication |
| Prose under each top claim | **${d.wordsPerClaimMin}–${d.wordsPerClaimMax} words** (short paragraphs + bullets OK) |
| Verbatim passages (§3) | **${d.verbatimMin}–${d.verbatimMax}** exact quotes with why + PDF page cue |
| Mental models (§4) | **${d.modelsMin}–${d.modelsMax}** fully specified |
| Active-recall (§5) | **${d.recallMin}–${d.recallMax}** Q/A pairs with **full model answers** (not one-liners) |
| Knowledge hooks (§6) | **${d.hooksMin}–${d.hooksMax}** hooks, each with real tension (not slogans) |
| Core long-read bands (§9) | **${d.coreLongReadSegments[0]}–${d.coreLongReadSegments[1]}** concrete PDF page ranges (4–15pp each) to sit with in the PDF |
| Multi-week plan | ${d.multiWeekSuggested ? (d.multiWeekLikely ? '**Recommended** (very long work)' : 'Optional — offer in §8') : 'Not needed at this scale'} |

**Substance rules**
- Prefer **argument reconstruction** over abstraction: premises → moves → conclusions.
- Include **distinctions, definitions, mechanisms, case evidence, and counter-moves** when present in the source.
- Name **proper terms** from the text; define once; keep using them.
- **Never pad to hit a count:** fewer sharp, source-grounded claims beat padded filler.
- Never invent quotes or page numbers; expand with grounded paraphrase only where quotes are unavailable.`;
}
