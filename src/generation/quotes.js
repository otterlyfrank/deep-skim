/**
 * Programmatic quote verification against extracted source text.
 * Prevents unverified copies-of-copies from passing silently in §3 and weekly syntheses.
 */

/**
 * Normalize text for robust quote comparison:
 * - Rejoin line-break hyphens
 * - Normalize smart/curly quotes and dashes
 * - Collapse whitespace and lowercase
 */
export function normalizeForQuoteMatch(text) {
  return String(text || '')
    .replace(/(\p{L}{2,})-\r?\n[ \t]*(\p{Ll}\p{L}*)/gu, '$1$2')
    .replace(/[“”„‟«»]/g, '"')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[–—−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Split source text into page-indexed normalized chunks.
 */
export function indexSourcePages(sourceText) {
  const raw = String(sourceText || '');
  if (!raw.trim()) return [];

  const re = /<!--\s*page\s+(\d+)\s*-->/gi;
  const markers = [];
  let m;
  while ((m = re.exec(raw)) !== null) {
    markers.push({ page: Number(m[1]), start: m.index + m[0].length, markerStart: m.index });
  }

  if (!markers.length) {
    return [{ page: null, raw, normalized: normalizeForQuoteMatch(raw) }];
  }

  const pages = [];
  for (let i = 0; i < markers.length; i++) {
    const end = i + 1 < markers.length ? markers[i + 1].markerStart : raw.length;
    const body = raw.slice(markers[i].start, end);
    pages.push({
      page: markers[i].page,
      raw: body,
      normalized: normalizeForQuoteMatch(body),
    });
  }
  return pages;
}

function stripQuoteWrappers(quote) {
  return String(quote || '')
    .replace(/^>+\s*/gm, '')
    .trim()
    .replace(/^[“"‘']+/, '')
    .replace(/[”"’']+$/, '')
    .trim();
}

function tokenizeWords(normalized) {
  return normalized
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Match a quote (possibly with light ellipsis … / ...) against normalized text.
 */
function matchExactOrEllipsis(quoteNorm, targetNorm) {
  if (!quoteNorm || !targetNorm) return false;

  // Split on ellipsis markers
  const parts = quoteNorm
    .split(/\s*(?:…|\.\.\.|\[\.\.\.\]|\[…\])\s*/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 6);

  if (!parts.length) {
    return quoteNorm.length >= 6 && targetNorm.includes(quoteNorm);
  }

  if (parts.length === 1) {
    return targetNorm.includes(parts[0]);
  }

  // All segments must appear in order within a reasonable span (600 chars between segments)
  let cursor = 0;
  for (let i = 0; i < parts.length; i++) {
    const idx = targetNorm.indexOf(parts[i], cursor);
    if (idx === -1) return false;
    if (i > 0 && idx - cursor > 600) return false;
    cursor = idx + parts[i].length;
  }
  return true;
}

/**
 * Conservative ordered token-overlap fuzzy match for minor OCR/punctuation variance.
 * Requires >= 85% of quote tokens to appear in order within a tight window.
 */
function fuzzyTokenMatch(quoteNorm, targetNorm) {
  const qTokens = tokenizeWords(quoteNorm);
  if (qTokens.length < 5) return null;
  const tTokens = tokenizeWords(targetNorm);
  if (tTokens.length < qTokens.length) return null;

  const anchorLen = Math.min(3, qTokens.length);
  const maxWindow = Math.ceil(qTokens.length * 1.25) + 4;
  let bestRatio = 0;

  // Scan candidate starts where at least one of the first two quote tokens matches
  for (let i = 0; i <= tTokens.length - anchorLen; i++) {
    if (tTokens[i] !== qTokens[0] && tTokens[i] !== qTokens[1]) continue;
    const end = Math.min(tTokens.length, i + maxWindow);
    let qi = 0;
    let matched = 0;
    for (let ti = i; ti < end && qi < qTokens.length; ti++) {
      // Allow skipping up to 2 quote tokens if an OCR glitch corrupted one
      let foundAt = -1;
      for (let look = 0; look <= 2 && qi + look < qTokens.length; look++) {
        if (tTokens[ti] === qTokens[qi + look]) {
          foundAt = qi + look;
          break;
        }
      }
      if (foundAt !== -1) {
        matched += 1;
        qi = foundAt + 1;
      }
    }
    const ratio = matched / qTokens.length;
    if (ratio > bestRatio) bestRatio = ratio;
    if (bestRatio >= 0.92) break;
  }

  return bestRatio >= 0.85 ? Math.round(bestRatio * 100) / 100 : null;
}

/**
 * Search for a single quote in page-indexed source text.
 */
export function findQuoteInSource(quoteText, indexedPages) {
  const cleaned = stripQuoteWrappers(quoteText);
  const quoteNorm = normalizeForQuoteMatch(cleaned);
  if (quoteNorm.length < 8 || !indexedPages?.length) {
    return { verified: false, matchType: 'none', page: null, endPage: null, similarity: 0 };
  }

  // 1. Exact (or ellipsis-aware) match within a single page
  for (const p of indexedPages) {
    if (matchExactOrEllipsis(quoteNorm, p.normalized)) {
      return { verified: true, matchType: 'exact', page: p.page, endPage: p.page, similarity: 1 };
    }
  }

  // 2. Exact match across adjacent page boundary
  for (let i = 0; i < indexedPages.length - 1; i++) {
    const combined = `${indexedPages[i].normalized} ${indexedPages[i + 1].normalized}`;
    if (matchExactOrEllipsis(quoteNorm, combined)) {
      return {
        verified: true,
        matchType: 'exact',
        page: indexedPages[i].page,
        endPage: indexedPages[i + 1].page,
        similarity: 1,
      };
    }
  }

  // 3. Conservative fuzzy token match for minor OCR/punctuation differences
  let bestFuzzy = null;
  for (const p of indexedPages) {
    const sim = fuzzyTokenMatch(quoteNorm, p.normalized);
    if (sim != null && (!bestFuzzy || sim > bestFuzzy.similarity)) {
      bestFuzzy = { verified: true, matchType: 'fuzzy', page: p.page, endPage: p.page, similarity: sim };
    }
  }
  if (bestFuzzy) return bestFuzzy;

  return { verified: false, matchType: 'none', page: null, endPage: null, similarity: 0 };
}

function formatVerificationBadge(result) {
  if (!result.verified) {
    return '- **Verification:** *[not verified verbatim in source]*';
  }
  const pageLabel =
    result.page != null
      ? result.endPage != null && result.endPage !== result.page
        ? `PDF pp. ${result.page}–${result.endPage}`
        : `PDF p. ${result.page}`
      : 'source text';
  if (result.matchType === 'exact') {
    return `- **Verification:** verified verbatim (${pageLabel})`;
  }
  return `- **Verification:** verified with minor text/OCR variance (${pageLabel})`;
}

/**
 * Verify all blockquote passages in §3 of deep-skim markdown against extracted source text.
 * Annotates each quote with its verified PDF page or [not verified verbatim in source].
 */
export function verifyQuotesInMarkdown(markdown, sourceText) {
  const md = String(markdown || '');
  const src = String(sourceText || '');
  const emptyStats = { total: 0, verified: 0, exact: 0, fuzzy: 0, unverified: 0 };
  if (!md.trim() || !src.trim()) {
    return { markdown: md, stats: emptyStats, details: [] };
  }

  // Locate §3 section
  const secMatch = md.match(
    /((?:^|\n)##\s*3\.[^\n]*\n)([\s\S]*?)(?=\n##\s*\d+\.|\n##\s*Long-read extracts|$)/i
  );
  if (!secMatch) {
    return { markdown: md, stats: emptyStats, details: [] };
  }

  const indexedPages = indexSourcePages(src);
  const sectionStart = secMatch.index + secMatch[1].length;
  const sectionBody = secMatch[2];
  const lines = sectionBody.split('\n');

  const outLines = [];
  const details = [];
  let exact = 0;
  let fuzzy = 0;
  let unverified = 0;

  let i = 0;
  while (i < lines.length) {
    if (/^>\s?/.test(lines[i])) {
      const quoteBlockLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteBlockLines.push(lines[i]);
        i += 1;
      }
      const rawQuote = quoteBlockLines.join('\n');
      const result = findQuoteInSource(rawQuote, indexedPages);
      details.push({ quote: stripQuoteWrappers(rawQuote).slice(0, 140), ...result });
      if (result.verified) {
        if (result.matchType === 'exact') exact += 1;
        else fuzzy += 1;
      } else {
        unverified += 1;
      }

      outLines.push(...quoteBlockLines);

      // Skip any pre-existing verification line if re-running
      const nextNonEmpty = lines[i] === '' ? i + 1 : i;
      if (
        nextNonEmpty < lines.length &&
        /^-\s*\*\*Verification:\*\*/i.test(lines[nextNonEmpty].trim())
      ) {
        if (lines[i] === '') outLines.push('');
        outLines.push(formatVerificationBadge(result));
        i = nextNonEmpty + 1;
      } else {
        if (lines[i] === '') {
          outLines.push('');
          i += 1;
        } else {
          outLines.push('');
        }
        outLines.push(formatVerificationBadge(result));
      }
    } else {
      outLines.push(lines[i]);
      i += 1;
    }
  }

  const updatedSection = outLines.join('\n');
  const updatedMarkdown =
    md.slice(0, sectionStart) + updatedSection + md.slice(sectionStart + sectionBody.length);

  return {
    markdown: updatedMarkdown,
    stats: {
      total: details.length,
      verified: exact + fuzzy,
      exact,
      fuzzy,
      unverified,
    },
    details,
  };
}
