/**
 * PDF text extraction pipeline.
 * Primary: pdf.js native text layer (with two-column reading order & academic cleanup).
 * Fallback (preferred): cloud vision OCR via Gemini API key (no local bridge).
 * Optional advanced: local Unlimited/DeepSeek OCR bridge.
 */

import { assessDocumentQuality, findDiagramHeavyPages } from './quality.js';
import { checkOcrBridge, ocrPdfViaBridge, ocrPagesViaBridge } from './ocr-bridge.js';
import { canUseCloudOcr, ocrPdfPagesViaCloud, ocrPagesViaCloud } from './cloud-ocr.js';

/** Prefer vendored copy under public/pdfjs for offline / PWA; CDN fallback. */
const PDFJS_LOCAL = new URL('../../public/pdfjs/pdf.min.mjs', import.meta.url).href;
const PDFJS_WORKER_LOCAL = new URL('../../public/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
const PDFJS_CDN = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs';
const PDFJS_WORKER_CDN = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';

/** @type {any} */
let pdfjsLib = null;

async function loadPdfJs() {
  if (pdfjsLib) return pdfjsLib;
  try {
    pdfjsLib = await import(/* @vite-ignore */ PDFJS_LOCAL);
    pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_LOCAL;
  } catch (err) {
    console.warn('[Deep-Skim] local pdf.js missing — using CDN', err?.message || err);
    pdfjsLib = await import(/* @vite-ignore */ PDFJS_CDN);
    pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_CDN;
  }
  return pdfjsLib;
}

function yieldToMain() {
  return new Promise((r) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => r());
    else setTimeout(r, 0);
  });
}

/**
 * Load a PDF document from ArrayBuffer.
 */
export async function loadPdf(arrayBuffer) {
  const pdfjs = await loadPdfJs();
  const data = arrayBuffer instanceof ArrayBuffer ? new Uint8Array(arrayBuffer) : arrayBuffer;
  return pdfjs.getDocument({ data, useSystemFonts: true }).promise;
}

/**
 * Extract native text layer from all pages.
 */
export async function extractNativeText(pdf, { onProgress } = {}) {
  const pageTexts = [];
  const numPages = pdf.numPages;

  for (let i = 1; i <= numPages; i++) {
    onProgress?.({
      stage: 'native',
      message: `Extracting text layer… page ${i}/${numPages}`,
      percent: Math.round(((i - 1) / numPages) * 100),
    });
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    const text = rebuildReadingOrder(content);
    pageTexts.push(text);
    if (i % 4 === 0) await yieldToMain();
  }

  onProgress?.({ stage: 'native', message: 'Native extraction complete', percent: 100 });
  return pageTexts;
}

/**
 * Rejoin words hyphenated across line breaks while preserving intentional
 * capitalized compounds and Markdown list bullets.
 */
export function dehyphenateText(text) {
  return String(text || '').replace(/(\p{L}{2,})-\r?\n[ \t]*(\p{Ll}\p{L}*)/gu, '$1$2');
}

function normalizeRunningLine(line) {
  return String(line || '')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const STANDALONE_FOLIO_RE = /^\s*(?:\d{1,4}|[ivxlcdm]{1,6})\s*$/i;

/**
 * Detect a consistent printed-page to PDF-page offset from page folios
 * (offset = pdfPage - printedPage). Returns null when folios are absent or inconsistent.
 */
export function detectPrintedPageOffset(pageTexts = []) {
  if (!Array.isArray(pageTexts) || pageTexts.length < 4) return null;

  const offsetCounts = new Map();
  let totalFolioPages = 0;

  for (let i = 0; i < pageTexts.length; i++) {
    const pdfPage = i + 1;
    const lines = String(pageTexts[i] || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) continue;

    const candidates = [lines[0], lines[lines.length - 1]];
    let printed = null;
    for (const line of candidates) {
      let m = line.match(/^(\d{1,4})$/);
      if (!m) m = line.match(/^(\d{1,4})\s{2,}\S/);
      if (!m) m = line.match(/\S\s{2,}(\d{1,4})$/);
      if (m) {
        const val = Number(m[1]);
        const off = pdfPage - val;
        if (val >= 1 && val <= pageTexts.length + 50 && off >= -10 && off <= 120) {
          printed = val;
          break;
        }
      }
    }
    if (printed != null) {
      totalFolioPages += 1;
      const off = pdfPage - printed;
      offsetCounts.set(off, (offsetCounts.get(off) || 0) + 1);
    }
  }

  if (totalFolioPages < 3) return null;
  let bestOffset = null;
  let bestCount = 0;
  for (const [off, count] of offsetCounts.entries()) {
    if (count > bestCount) {
      bestOffset = off;
      bestCount = count;
    }
  }

  const minRequired = Math.min(5, Math.max(3, Math.floor(pageTexts.length * 0.25)));
  const confidence = bestCount / totalFolioPages;
  if (bestCount < minRequired || confidence < 0.55) return null;

  return {
    offset: bestOffset,
    confidence: Math.round(confidence * 100) / 100,
    matchedPages: bestCount,
  };
}

/**
 * Clean academic PDF page texts:
 * - Rejoin line-break hyphens
 * - Strip repeated running headers/footers across pages (when >= 6 pages)
 * - Strip isolated page folio lines at top/bottom of pages
 */
export function cleanAcademicPageTexts(pageTexts = []) {
  if (!Array.isArray(pageTexts) || !pageTexts.length) return [];

  const splitPages = pageTexts.map((raw) =>
    String(raw || '')
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
  );

  const repeatedHeaders = new Set();
  const repeatedFooters = new Set();

  if (splitPages.length >= 6) {
    const headerCounts = new Map();
    const footerCounts = new Map();
    for (const lines of splitPages) {
      const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
      if (nonEmpty.length < 3) continue;
      const h = normalizeRunningLine(nonEmpty[0]);
      const f = normalizeRunningLine(nonEmpty[nonEmpty.length - 1]);
      if (h.length >= 3 && h.length <= 90) {
        headerCounts.set(h, (headerCounts.get(h) || 0) + 1);
      }
      if (f.length >= 3 && f.length <= 90) {
        footerCounts.set(f, (footerCounts.get(f) || 0) + 1);
      }
    }
    const threshold = Math.max(4, Math.ceil(splitPages.length * 0.35));
    for (const [k, c] of headerCounts.entries()) {
      if (c >= threshold) repeatedHeaders.add(k);
    }
    for (const [k, c] of footerCounts.entries()) {
      if (c >= threshold) repeatedFooters.add(k);
    }
  }

  return splitPages.map((lines) => {
    const cleaned = [...lines];
    // Find first and last non-empty indices
    const firstIdx = cleaned.findIndex((l) => l.trim().length > 0);
    if (firstIdx !== -1) {
      const nonEmptyCount = cleaned.filter((l) => l.trim().length > 0).length;
      if (nonEmptyCount >= 3) {
        const firstTrim = cleaned[firstIdx].trim();
        if (
          STANDALONE_FOLIO_RE.test(firstTrim) ||
          repeatedHeaders.has(normalizeRunningLine(firstTrim))
        ) {
          cleaned[firstIdx] = '';
        }
      }
    }

    let lastIdx = -1;
    for (let i = cleaned.length - 1; i >= 0; i--) {
      if (cleaned[i].trim().length > 0) {
        lastIdx = i;
        break;
      }
    }
    if (lastIdx !== -1) {
      const nonEmptyCount = cleaned.filter((l) => l.trim().length > 0).length;
      if (nonEmptyCount >= 3) {
        const lastTrim = cleaned[lastIdx].trim();
        if (
          STANDALONE_FOLIO_RE.test(lastTrim) ||
          repeatedFooters.has(normalizeRunningLine(lastTrim))
        ) {
          cleaned[lastIdx] = '';
        }
      }
    }

    const joined = cleaned.join('\n').replace(/^\n+|\n+$/g, '');
    return dehyphenateText(joined);
  });
}

/**
 * Extract a lightweight TOC/outline string from PDF outline metadata or early pages.
 */
export function extractTocOutline(pageTexts = [], pdfOutline = null, { maxChars = 2000 } = {}) {
  if (Array.isArray(pdfOutline) && pdfOutline.length) {
    const lines = [];
    const walk = (nodes, depth = 0) => {
      for (const n of nodes || []) {
        if (lines.length >= 45) return;
        const title = String(n?.title || '').replace(/\s+/g, ' ').trim();
        if (title) {
          lines.push(`${'  '.repeat(Math.min(depth, 3))}- ${title}`);
        }
        if (Array.isArray(n?.items) && n.items.length) {
          walk(n.items, depth + 1);
        }
      }
    };
    walk(pdfOutline);
    if (lines.length) {
      return lines.join('\n').slice(0, maxChars);
    }
  }

  if (!Array.isArray(pageTexts) || !pageTexts.length) return '';
  const scanLimit = Math.min(18, pageTexts.length);
  const tocLines = [];
  let inToc = false;

  for (let i = 0; i < scanLimit; i++) {
    const text = String(pageTexts[i] || '');
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!inToc) {
      const tocIdx = lines.findIndex((l) => /^(?:table\s+of\s+)?contents\b/i.test(l) && l.length < 40);
      if (tocIdx === -1) continue;
      inToc = true;
      for (const l of lines.slice(tocIdx + 1)) {
        if (tocLines.length >= 35) break;
        if (l.length >= 4 && l.length <= 120) tocLines.push(l);
      }
    } else {
      // Continue collecting TOC if next page still looks TOC-like (many lines ending in numbers or chapter labels)
      const tocLike = lines.filter(
        (l) => /\b\d{1,4}\s*$/.test(l) || /^(?:chapter|part|section|appendix|\d+\.|[ivx]+\.)\s+/i.test(l)
      ).length;
      if (lines.length && tocLike / lines.length >= 0.35 && tocLines.length < 35) {
        for (const l of lines) {
          if (tocLines.length >= 35) break;
          if (l.length >= 4 && l.length <= 120) tocLines.push(l);
        }
      } else {
        break;
      }
    }
  }

  return tocLines.join('\n').slice(0, maxChars);
}

function buildLinesFromItems(items) {
  if (!items.length) return [];
  const sorted = [...items].sort((a, b) => {
    const yTol = Math.max(a.h, b.h) * 0.5;
    if (Math.abs(a.y - b.y) > yTol) return b.y - a.y;
    return a.x - b.x;
  });

  const lines = [];
  let current = [];
  let lastY = null;
  let lastH = 12;

  for (const it of sorted) {
    if (lastY == null) {
      current.push(it);
      lastY = it.y;
      lastH = it.h;
      continue;
    }
    const yTol = Math.max(lastH, it.h) * 0.55;
    if (Math.abs(it.y - lastY) > yTol) {
      lines.push(joinLine(current));
      current = [it];
    } else {
      current.push(it);
    }
    lastY = it.y;
    lastH = it.h;
    if (it.hasEOL) {
      lines.push(joinLine(current));
      current = [];
      lastY = null;
    }
  }
  if (current.length) lines.push(joinLine(current));
  return lines.filter(Boolean);
}

function countDistinctLines(items) {
  if (!items.length) return 0;
  const ys = items.map((it) => it.y).sort((a, b) => b - a);
  let count = 1;
  let lastY = ys[0];
  for (let i = 1; i < ys.length; i++) {
    if (Math.abs(ys[i] - lastY) > 6) {
      count += 1;
      lastY = ys[i];
    }
  }
  return count;
}

/**
 * Detect a clean vertical gutter for two-column academic pages.
 * Returns gutter X coordinate or null for single-column pages.
 */
function detectTwoColumnGutter(enriched) {
  if (enriched.length < 12) return null;

  let minX = Infinity;
  let maxX = -Infinity;
  for (const it of enriched) {
    if (it.x < minX) minX = it.x;
    if (it.x1 > maxX) maxX = it.x1;
  }
  const span = maxX - minX;
  if (span < 200) return null;

  let bestGutter = null;
  let bestScore = Infinity;

  const steps = 24;
  for (let s = 0; s <= steps; s++) {
    const g = minX + span * (0.38 + (0.24 * s) / steps);
    let crossing = 0;
    const left = [];
    const right = [];
    for (const it of enriched) {
      if (it.x < g - 4 && it.x1 > g + 4) {
        crossing += 1;
      } else if (it.x1 <= g + 4) {
        left.push(it);
      } else {
        right.push(it);
      }
    }
    const crossRatio = crossing / enriched.length;
    if (crossRatio > 0.18) continue;
    if (left.length < enriched.length * 0.25 || right.length < enriched.length * 0.25) continue;

    // Require genuine vertical overlap between left and right columns
    const leftMinY = Math.min(...left.map((it) => it.y));
    const leftMaxY = Math.max(...left.map((it) => it.y));
    const rightMinY = Math.min(...right.map((it) => it.y));
    const rightMaxY = Math.max(...right.map((it) => it.y));
    const overlap = Math.min(leftMaxY, rightMaxY) - Math.max(leftMinY, rightMinY);
    const totalY = Math.max(leftMaxY, rightMaxY) - Math.min(leftMinY, rightMinY);
    if (totalY <= 0 || overlap / totalY < 0.35) continue;
    if (countDistinctLines(left) < 4 || countDistinctLines(right) < 4) continue;

    // Prefer minimal crossings and centered balance
    const balancePenalty = Math.abs(left.length - right.length) / enriched.length;
    const score = crossRatio * 3 + balancePenalty * 0.5;
    if (score < bestScore) {
      bestScore = score;
      bestGutter = g;
    }
  }

  return bestGutter;
}

/**
 * Rebuild approximate reading order from pdf.js text items.
 * Handles two-column academic articles cleanly without harming single-column layouts.
 */
export function rebuildReadingOrder(textContent) {
  const items = (textContent?.items || []).filter((it) => it.str != null && it.str.trim().length > 0);
  if (!items.length) return '';

  // transform: [scaleX, skewY, skewX, scaleY, tx, ty]
  const enriched = items.map((it) => {
    const t = it.transform || [1, 0, 0, 1, 0, 0];
    const h = Math.abs(t[3]) || it.height || 10;
    const x = t[4];
    const w = typeof it.width === 'number' && it.width > 0 ? it.width : it.str.length * (h * 0.48);
    return {
      str: it.str,
      x,
      x1: x + w,
      y: t[5],
      h,
      hasEOL: !!it.hasEOL,
    };
  });

  const gutter = detectTwoColumnGutter(enriched);
  if (gutter == null) {
    return buildLinesFromItems(enriched).join('\n');
  }

  const leftItems = [];
  const rightItems = [];
  const spanning = [];
  for (const it of enriched) {
    if (it.x < gutter - 4 && it.x1 > gutter + 4) {
      spanning.push(it);
    } else if (it.x1 <= gutter + 4) {
      leftItems.push(it);
    } else {
      rightItems.push(it);
    }
  }

  const colYs = [...leftItems, ...rightItems].map((it) => it.y);
  const colTopY = Math.max(...colYs);
  const colBottomY = Math.min(...colYs);

  const headerItems = [];
  const footerItems = [];
  for (const it of spanning) {
    if (it.y > colTopY + it.h * 0.5) {
      headerItems.push(it);
    } else if (it.y < colBottomY - it.h * 0.5) {
      footerItems.push(it);
    } else if ((it.x + it.x1) / 2 < gutter) {
      leftItems.push(it);
    } else {
      rightItems.push(it);
    }
  }

  const blocks = [
    buildLinesFromItems(headerItems).join('\n'),
    buildLinesFromItems(leftItems).join('\n'),
    buildLinesFromItems(rightItems).join('\n'),
    buildLinesFromItems(footerItems).join('\n'),
  ].filter(Boolean);

  return blocks.join('\n');
}

function joinLine(items) {
  if (!items.length) return '';
  let out = items[0].str;
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1];
    const cur = items[i];
    const prevRight = prev.x1 ?? prev.x + prev.str.length * (prev.h * 0.45);
    const gap = cur.x - prevRight;
    // crude space insertion when items are separated
    if (gap > prev.h * 0.15 || (!prev.str.endsWith(' ') && !cur.str.startsWith(' '))) {
      // only add space if neither side has whitespace at boundary
      if (!/\s$/.test(out) && !/^\s/.test(cur.str)) out += ' ';
    }
    out += cur.str;
  }
  return out.replace(/[ \t]+/g, ' ').trim();
}

/**
 * Render a page to PNG blob (for figure capture / selective OCR).
 */
export async function renderPageToBlob(pdf, pageNumber, { scale = 1.5 } = {}) {
  const page = await pdf.getPage(pageNumber);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport }).promise;
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), 'image/png');
  });
}

/**
 * Sample key pages as figures (cover + sparse mid-doc pages with low text).
 */
export async function extractKeyFigures(pdf, pageScores, { maxFigures = 6, onProgress } = {}) {
  const candidates = new Set([0]); // cover / first page
  const diagramPages = findDiagramHeavyPages(pageScores);
  for (const p of diagramPages.slice(0, maxFigures - 1)) candidates.add(p);
  // midpoint page
  if (pdf.numPages > 4) candidates.add(Math.floor(pdf.numPages / 2));

  const figures = [];
  const list = [...candidates].sort((a, b) => a - b).slice(0, maxFigures);
  for (let i = 0; i < list.length; i++) {
    const pageIndex = list[i];
    onProgress?.({
      stage: 'figures',
      message: `Capturing figure page ${pageIndex + 1}…`,
      percent: Math.round((i / list.length) * 100),
    });
    try {
      const blob = await renderPageToBlob(pdf, pageIndex + 1, { scale: 1.25 });
      figures.push({
        figureId: `p${pageIndex + 1}`,
        page: pageIndex + 1,
        caption: `Page ${pageIndex + 1} render`,
        blob,
      });
    } catch {
      // non-fatal
    }
  }
  return figures;
}

/**
 * Full extraction pipeline with quality-gated OCR fallback.
 */
export async function extractDocument(arrayBuffer, {
  filename = 'document.pdf',
  settings = {},
  forceOcr = false,
  onProgress,
} = {}) {
  onProgress?.({ stage: 'load', message: 'Loading PDF…', percent: 0 });
  const pdf = await loadPdf(arrayBuffer);
  const pageCount = pdf.numPages;

  // Meta from PDF info dictionary
  let title = filename.replace(/\.pdf$/i, '');
  try {
    const info = await pdf.getMetadata();
    if (info?.info?.Title) title = info.info.Title;
  } catch {
    /* ignore */
  }

  let pdfOutline = null;
  try {
    if (typeof pdf.getOutline === 'function') {
      pdfOutline = await pdf.getOutline();
    }
  } catch {
    /* ignore */
  }

  onProgress?.({ stage: 'native', message: 'Extracting native text layer…', percent: 5 });
  const rawNativePages = await extractNativeText(pdf, { onProgress });
  const pageOffset = detectPrintedPageOffset(rawNativePages);
  const nativePages = cleanAcademicPageTexts(rawNativePages);
  const assessment = assessDocumentQuality(nativePages);
  const tocOutline = extractTocOutline(nativePages, pdfOutline);

  let pageTexts = nativePages;
  let method = 'native';
  let markdown = pagesToMarkdown(nativePages);
  let ocrFigures = [];
  /** @type {{ pagesOcrd?: number, totalPages?: number } | null} */
  let ocrSample = null;

  const ocrUrl = settings.ocrBridgeUrl;
  const ocrProvider = settings.ocrProvider || 'auto';
  // auto | gemini | local | none  (unlimited-ocr / deepseek-ocr map to local)
  const shouldOcr =
    forceOcr ||
    (assessment.needsOcr && ocrProvider !== 'none');

  /** @type {boolean} */
  let ocrAttempted = false;

  if (shouldOcr) {
    const preferLocal =
      ocrProvider === 'local' ||
      ocrProvider === 'unlimited-ocr' ||
      ocrProvider === 'deepseek-ocr';
    const preferCloud =
      ocrProvider === 'gemini' ||
      ocrProvider === 'cloud' ||
      ocrProvider === 'auto';

    // 1) Cloud Gemini vision (default for auto) — no localhost setup
    const tryCloud = preferCloud && canUseCloudOcr(settings) && !preferLocal;
    // 2) Local bridge only if explicit local provider, or auto after cloud unavailable
    const tryLocal =
      preferLocal ||
      (ocrProvider === 'auto' && !tryCloud) ||
      (ocrProvider === 'auto' && tryCloud === false);

    let done = false;

    if (tryCloud) {
      ocrAttempted = true;
      try {
        const fullOcr = forceOcr || assessment.quality === 'low';
        if (fullOcr) {
          onProgress?.({
            stage: 'ocr',
            message: 'Cloud OCR via Gemini (no local bridge)…',
            percent: 38,
          });
          const result = await ocrPdfPagesViaCloud(pdf, settings, {
            onProgress,
            renderPageToBlob,
            scale: 1.55,
          });
          if (result.markdown && result.markdown.trim().length > 20) {
            markdown = result.markdown;
            pageTexts = result.pageTexts;
            method = result.method || 'gemini-vision';
            ocrSample = {
              pagesOcrd: result.pagesOcrd,
              totalPages: result.totalPages,
            };
            if (result.pagesOcrd < result.totalPages) {
              onProgress?.({
                stage: 'ocr',
                message: `Cloud OCR sampled ${result.pagesOcrd} of ${result.totalPages} pages (free-tier cap)`,
                percent: 70,
              });
            }
            done = true;
          }
        } else if (assessment.quality === 'medium') {
          const weak = findDiagramHeavyPages(assessment.pageScores);
          if (weak.length) {
            onProgress?.({
              stage: 'ocr',
              message: 'Cloud OCR on weak pages (Gemini)…',
              percent: 42,
            });
            const pageBlobs = [];
            for (const idx of weak.slice(0, Math.min(24, weak.length))) {
              const blob = await renderPageToBlob(pdf, idx + 1, { scale: 1.65 });
              pageBlobs.push({ pageIndex: idx, blob });
            }
            const ocrPages = await ocrPagesViaCloud(pageBlobs, settings, { onProgress });
            const merged = [...nativePages];
            for (const op of ocrPages) {
              if (op.markdown && op.markdown.trim().length > (merged[op.pageIndex] || '').length) {
                merged[op.pageIndex] = op.markdown;
              }
            }
            pageTexts = merged;
            markdown = pagesToMarkdown(merged);
            method = 'hybrid-gemini';
            done = true;
          }
        }
      } catch (err) {
        console.warn('Cloud OCR failed:', err);
        onProgress?.({
          stage: 'ocr',
          message: `Cloud OCR failed (${err.message}); trying other options…`,
          percent: 55,
        });
      }
    }

    // Optional local bridge (advanced / offline vision models)
    if (!done && (preferLocal || ocrProvider === 'auto') && ocrUrl) {
      const ocrToken = settings.ocrBridgeToken || '';
      const health = await checkOcrBridge(ocrUrl, { token: ocrToken });
      if (health.ok) {
        ocrAttempted = true;
        try {
          const fullOcr = forceOcr || assessment.quality === 'low';
          if (fullOcr) {
            onProgress?.({ stage: 'ocr', message: 'Local OCR bridge…', percent: 40 });
            const provider =
              ocrProvider === 'auto' || ocrProvider === 'local'
                ? 'unlimited-ocr'
                : ocrProvider;
            const result = await ocrPdfViaBridge(ocrUrl, arrayBuffer, {
              provider,
              filename,
              onProgress,
              token: ocrToken,
            });
            if (result.markdown && result.markdown.trim().length > markdown.trim().length * 0.5) {
              markdown = result.markdown;
              pageTexts = result.pageMarkdowns.length
                ? result.pageMarkdowns
                : markdown.split(/\n(?=<!--\s*page)/i);
              method = result.method || provider;
              ocrFigures = result.figures || [];
              done = true;
            }
          } else if (assessment.quality === 'medium') {
            const weak = findDiagramHeavyPages(assessment.pageScores);
            if (weak.length) {
              onProgress?.({ stage: 'ocr', message: 'Local selective OCR…', percent: 45 });
              const pageBlobs = [];
              for (const idx of weak.slice(0, 20)) {
                const blob = await renderPageToBlob(pdf, idx + 1, { scale: 1.75 });
                pageBlobs.push({ pageIndex: idx, blob });
              }
              const provider =
                ocrProvider === 'auto' || ocrProvider === 'local'
                  ? 'deepseek-ocr'
                  : ocrProvider;
              const ocrPages = await ocrPagesViaBridge(ocrUrl, pageBlobs, {
                provider,
                onProgress,
                token: ocrToken,
              });
              const merged = [...nativePages];
              for (const op of ocrPages) {
                if (
                  op.markdown &&
                  op.markdown.trim().length > (merged[op.pageIndex] || '').length
                ) {
                  merged[op.pageIndex] = op.markdown;
                }
              }
              pageTexts = merged;
              markdown = pagesToMarkdown(merged);
              method = 'hybrid-local';
              done = true;
            }
          }
        } catch (err) {
          console.warn('OCR bridge failed, keeping native extraction:', err);
          onProgress?.({
            stage: 'ocr',
            message: `Local OCR failed (${err.message}); using native text`,
            percent: 70,
          });
        }
      }
    }

    if (!done && shouldOcr) {
      const why = !canUseCloudOcr(settings)
        ? 'add Gemini API key in Settings for cloud OCR'
        : 'using native text';
      onProgress?.({
        stage: 'ocr',
        message: `OCR skipped or unavailable — ${why}`,
        percent: 70,
      });
    }
  }

  // Re-assess after possible OCR
  const finalAssessment =
    method === 'native' ? assessment : assessDocumentQuality(pageTexts);

  onProgress?.({ stage: 'figures', message: 'Capturing key figures…', percent: 85 });
  const figures = await extractKeyFigures(pdf, finalAssessment.pageScores, {
    maxFigures: 6,
    onProgress,
  });

  // Merge OCR-reported figures metadata
  for (const f of ocrFigures) {
    figures.push({
      figureId: f.id || f.figureId || `ocr-${figures.length}`,
      page: f.page,
      caption: f.caption || f.note || 'OCR figure',
      blob: null,
    });
  }

  onProgress?.({ stage: 'done', message: 'Extraction complete', percent: 100 });

  return {
    title,
    pageCount,
    pageTexts,
    text: pageTexts.join('\n\n'),
    markdown,
    method,
    quality: finalAssessment.quality,
    qualityScore: finalAssessment.qualityScore,
    pageOffset,
    tocOutline,
    stats: {
      ...(finalAssessment.stats || {}),
      ...(ocrSample
        ? {
            ocrPagesSampled: ocrSample.pagesOcrd,
            ocrPagesTotal: ocrSample.totalPages,
            ocrSampleNote:
              ocrSample.pagesOcrd < ocrSample.totalPages
                ? `Cloud OCR sampled ${ocrSample.pagesOcrd} of ${ocrSample.totalPages} pages (Settings → cloud OCR max pages)`
                : null,
          }
        : {}),
    },
    figures: figures.map(({ figureId, page, caption }) => ({ figureId, page, caption })),
    figureBlobs: figures.filter((f) => f.blob),
    needsOcr: assessment.needsOcr,
    ocrAttempted,
  };
}

export function pagesToMarkdown(pageTexts) {
  return pageTexts
    .map((t, i) => `<!-- page ${i + 1} -->\n\n${(t || '').trim()}`)
    .join('\n\n---\n\n');
}

export { loadPdfJs, checkOcrBridge };
