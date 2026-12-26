/**
 * Advanced MIX Editor — Virtualized Multi-Cursor & Column-Block Code Editor
 * Clean-room plain Vanilla ES Module text editor supporting syntax tokenization,
 * virtualized rendering for large INI files, multi-cursor editing, Alt+Drag
 * rectangular column selections with virtual space, regex search/replace,
 * coalesced undo/redo history, IME composition, and bidirectional draft sync.
 */

import { escapeHtml } from '../core/ui.js';
import {
    buildIniLineContext,
    tokenizeIniLine,
    transformTextCase
} from './ini_highlighter.js';

const _CED_TAB_SIZE = 4;
const _CED_DEFAULT_LINE_HEIGHT = 20;
const _CED_DEFAULT_CHAR_WIDTH = 7.2;
const _CED_DEFAULT_PAD_X = 10;
const _CED_DEFAULT_PAD_Y = 4;
const _CED_OVERSCAN_ROWS = 12;
const _CED_MAX_UNDO_STEPS = 100;
const _CED_MAX_UNDO_BYTES = 64 * 1024 * 1024;
const _CED_COALESCE_MS = 500;
const _CED_MAX_SEARCH_MATCHES = 100000;
const _CED_LARGE_DOC_LINES = 4000;
const _CED_SECTION_DEBOUNCE_MS = 180;
const _CED_MAX_COLUMN_ROWS = 100000;
const _CED_WORD_CHAR_RE = /[A-Za-z0-9_]/;
const _CED_WS_CHAR_RE = /[ \t]/;

/* ==========================================================================
   PURE LINE, COLUMN & POSITION HELPERS
   ========================================================================== */

function _cedNormalizeNewlines(raw) {
    if (raw === null || raw === undefined) return '';
    return String(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function _cedSplitLines(raw) {
    const normalized = _cedNormalizeNewlines(raw);
    return normalized.split('\n');
}

function _cedClamp(val, min, max) {
    if (val < min) return min;
    if (val > max) return max;
    return val;
}

function _cedComparePos(aLine, aCol, bLine, bCol) {
    if (aLine !== bLine) return aLine < bLine ? -1 : 1;
    if (aCol !== bCol) return aCol < bCol ? -1 : 1;
    return 0;
}

function _cedSelBounds(sel) {
    if (_cedComparePos(sel.anchorLine, sel.anchorCol, sel.activeLine, sel.activeCol) <= 0) {
        return {
            startLine: sel.anchorLine,
            startCol: sel.anchorCol,
            endLine: sel.activeLine,
            endCol: sel.activeCol,
            reversed: false
        };
    }
    return {
        startLine: sel.activeLine,
        startCol: sel.activeCol,
        endLine: sel.anchorLine,
        endCol: sel.anchorCol,
        reversed: true
    };
}

function _cedSelIsEmpty(sel) {
    return sel.anchorLine === sel.activeLine && sel.anchorCol === sel.activeCol;
}

function _cedCloneSel(sel) {
    return {
        anchorLine: sel.anchorLine,
        anchorCol: sel.anchorCol,
        activeLine: sel.activeLine,
        activeCol: sel.activeCol,
        desiredVisCol: sel.desiredVisCol === undefined ? null : sel.desiredVisCol
    };
}

function _cedCloneSelections(list) {
    const out = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
        out[i] = _cedCloneSel(list[i]);
    }
    return out;
}

function _cedCharToVisCol(line, charCol, tabSize = _CED_TAB_SIZE) {
    const len = line.length;
    const limit = Math.min(Math.max(0, charCol), len);
    let vis = 0;
    for (let i = 0; i < limit; i++) {
        if (line.charCodeAt(i) === 9) {
            vis += tabSize - (vis % tabSize);
        } else {
            vis += 1;
        }
    }
    if (charCol > len) {
        vis += charCol - len;
    }
    return vis;
}

function _cedVisColToCharCol(line, targetVisCol, allowVirtual = false, tabSize = _CED_TAB_SIZE) {
    const target = Math.max(0, Math.round(targetVisCol));
    const len = line.length;
    let vis = 0;
    for (let i = 0; i < len; i++) {
        const step = line.charCodeAt(i) === 9 ? (tabSize - (vis % tabSize)) : 1;
        if (target < vis + step) {
            return (target - vis >= step / 2) ? (i + 1) : i;
        }
        vis += step;
    }
    if (allowVirtual && target > vis) {
        return len + (target - vis);
    }
    return len;
}

function _cedLineVisLen(line, tabSize = _CED_TAB_SIZE) {
    if (!line) return 0;
    if (line.indexOf('\t') === -1) return line.length;
    return _cedCharToVisCol(line, line.length, tabSize);
}

function _cedDetectIndentUnit(lines) {
    let tabLines = 0;
    let spaceLines = 0;
    const limit = Math.min(lines.length, 500);
    for (let i = 0; i < limit; i++) {
        const ln = lines[i];
        if (!ln) continue;
        const c0 = ln.charCodeAt(0);
        if (c0 === 9) {
            tabLines += 1;
        } else if (c0 === 32 && ln.length >= 2 && ln.charCodeAt(1) === 32) {
            spaceLines += 1;
        }
    }
    return tabLines > spaceLines ? '\t' : '    ';
}

function _cedCharCategory(ch) {
    if (!ch) return 'none';
    if (_CED_WORD_CHAR_RE.test(ch)) return 'word';
    if (_CED_WS_CHAR_RE.test(ch)) return 'ws';
    return 'punct';
}

function _cedWordRangeAt(line, col) {
    const len = line.length;
    if (len === 0) return { start: 0, end: 0 };
    let idx = _cedClamp(col, 0, len);
    if (idx === len || !_CED_WORD_CHAR_RE.test(line[idx])) {
        if (idx > 0 && _CED_WORD_CHAR_RE.test(line[idx - 1])) {
            idx -= 1;
        } else if (idx === len) {
            idx = len - 1;
        }
    }
    const cat = _cedCharCategory(line[idx]);
    let start = idx;
    let end = idx + 1;
    while (start > 0 && _cedCharCategory(line[start - 1]) === cat) start -= 1;
    while (end < len && _cedCharCategory(line[end]) === cat) end += 1;
    return { start, end };
}

function _cedStepWordLeft(lines, lineIdx, col) {
    let l = lineIdx;
    let c = Math.min(col, lines[l].length);
    if (c === 0) {
        if (l === 0) return { line: 0, col: 0 };
        l -= 1;
        return { line: l, col: lines[l].length };
    }
    const text = lines[l];
    while (c > 0 && _CED_WS_CHAR_RE.test(text[c - 1])) c -= 1;
    if (c === 0) return { line: l, col: 0 };
    const cat = _cedCharCategory(text[c - 1]);
    while (c > 0 && _cedCharCategory(text[c - 1]) === cat) c -= 1;
    return { line: l, col: c };
}

function _cedStepWordRight(lines, lineIdx, col) {
    let l = lineIdx;
    const text = lines[l];
    let c = Math.min(col, text.length);
    if (c >= text.length) {
        if (l >= lines.length - 1) return { line: l, col: text.length };
        return { line: l + 1, col: 0 };
    }
    const cat = _cedCharCategory(text[c]);
    while (c < text.length && _cedCharCategory(text[c]) === cat) c += 1;
    while (c < text.length && _CED_WS_CHAR_RE.test(text[c])) c += 1;
    return { line: l, col: c };
}

function _cedFirstNonWsCol(line) {
    let i = 0;
    while (i < line.length && _CED_WS_CHAR_RE.test(line[i])) i += 1;
    return i;
}

function _cedLeadingWs(line) {
    const idx = _cedFirstNonWsCol(line);
    return idx > 0 ? line.slice(0, idx) : '';
}

function _cedEscapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function _cedExpandRegexReplacement(template, matchArr, fullText, matchOffset) {
    let out = '';
    const n = template.length;
    let i = 0;
    while (i < n) {
        const ch = template[i];
        if (ch === '\\' && i + 1 < n) {
            const nxt = template[i + 1];
            if (nxt === 'n') { out += '\n'; i += 2; continue; }
            if (nxt === 'r') { out += '\r'; i += 2; continue; }
            if (nxt === 't') { out += '\t'; i += 2; continue; }
            if (nxt === '\\') { out += '\\'; i += 2; continue; }
            out += ch + nxt;
            i += 2;
            continue;
        }
        if (ch === '$' && i + 1 < n) {
            const nxt = template[i + 1];
            if (nxt === '$') { out += '$'; i += 2; continue; }
            if (nxt === '&') { out += matchArr[0] || ''; i += 2; continue; }
            if (nxt === '`') { out += fullText.slice(0, matchOffset); i += 2; continue; }
            if (nxt === "'") { out += fullText.slice(matchOffset + (matchArr[0] || '').length); i += 2; continue; }
            if (nxt >= '0' && nxt <= '9') {
                const two = (i + 2 < n && template[i + 2] >= '0' && template[i + 2] <= '9')
                    ? parseInt(template.slice(i + 1, i + 3), 10)
                    : -1;
                if (two >= 10 && two < matchArr.length) {
                    out += matchArr[two] === undefined ? '' : matchArr[two];
                    i += 3;
                    continue;
                }
                const one = parseInt(nxt, 10);
                if (one >= 1 && one < matchArr.length) {
                    out += matchArr[one] === undefined ? '' : matchArr[one];
                    i += 2;
                    continue;
                }
            }
        }
        out += ch;
        i += 1;
    }
    return out;
}

function _cedBuildLineOffsets(lines) {
    const offsets = new Int32Array(lines.length);
    let pos = 0;
    for (let i = 0; i < lines.length; i++) {
        offsets[i] = pos;
        pos += lines[i].length + 1;
    }
    return offsets;
}

function _cedOffsetToPos(offsets, lines, offset) {
    const n = lines.length;
    if (offset <= 0 || n === 0) return { line: 0, col: 0 };
    let lo = 0;
    let hi = n - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const start = offsets[mid];
        const end = start + lines[mid].length;
        if (offset < start) {
            hi = mid - 1;
        } else if (offset > end) {
            lo = mid + 1;
        } else {
            return { line: mid, col: offset - start };
        }
    }
    const last = n - 1;
    return { line: last, col: lines[last].length };
}

function _cedPosToOffset(offsets, lines, line, col) {
    const l = _cedClamp(line, 0, lines.length - 1);
    const c = _cedClamp(col, 0, lines[l].length);
    return offsets[l] + c;
}

function _cedEstimateDiffBytes(prevLines, nextLines) {
    if (!prevLines) {
        let total = nextLines.length * 16;
        for (let i = 0; i < nextLines.length; i++) {
            total += nextLines[i].length * 2;
        }
        return total;
    }
    let bytes = Math.abs(nextLines.length - prevLines.length) * 16 + 256;
    const minLen = Math.min(prevLines.length, nextLines.length);
    let head = 0;
    while (head < minLen && prevLines[head] === nextLines[head]) head += 1;
    let prevTail = prevLines.length - 1;
    let nextTail = nextLines.length - 1;
    while (prevTail >= head && nextTail >= head && prevLines[prevTail] === nextLines[nextTail]) {
        prevTail -= 1;
        nextTail -= 1;
    }
    for (let i = head; i <= nextTail; i++) {
        bytes += nextLines[i].length * 2 + 16;
    }
    return Math.max(256, bytes);
}

function _cedTotalChars(lines) {
    let total = Math.max(0, lines.length - 1);
    for (let i = 0; i < lines.length; i++) {
        total += lines[i].length;
    }
    return total;
}

function _cedSectionsSignature(sections) {
    if (!Array.isArray(sections) || sections.length === 0) return '';
    let out = `${sections.length}|`;
    for (let i = 0; i < sections.length; i++) {
        const s = sections[i];
        out += `${s.lineIndex}:${s.name}:${s.parent || ''};`;
    }
    return out;
}

function _cedMergeSelections(rawList, primaryIdx, preserveVirtual) {
    if (!rawList || rawList.length === 0) {
        return {
            selections: [{ anchorLine: 0, anchorCol: 0, activeLine: 0, activeCol: 0, desiredVisCol: null }],
            primaryIndex: 0
        };
    }
    if (preserveVirtual) {
        return {
            selections: rawList,
            primaryIndex: _cedClamp(primaryIdx, 0, rawList.length - 1)
        };
    }
    const tagged = rawList.map((sel, idx) => ({
        sel,
        b: _cedSelBounds(sel),
        isPrimary: idx === primaryIdx
    }));
    tagged.sort((x, y) => {
        const cmpS = _cedComparePos(x.b.startLine, x.b.startCol, y.b.startLine, y.b.startCol);
        if (cmpS !== 0) return cmpS;
        return _cedComparePos(x.b.endLine, x.b.endCol, y.b.endLine, y.b.endCol);
    });

    const merged = [];
    let nextPrimary = 0;
    for (let i = 0; i < tagged.length; i++) {
        const cur = tagged[i];
        if (merged.length === 0) {
            if (cur.isPrimary) nextPrimary = 0;
            merged.push(cur);
            continue;
        }
        const prev = merged[merged.length - 1];
        const cmp = _cedComparePos(cur.b.startLine, cur.b.startCol, prev.b.endLine, prev.b.endCol);
        const bothEmpty = _cedSelIsEmpty(prev.sel) && _cedSelIsEmpty(cur.sel);
        const overlaps = cmp < 0 || (cmp === 0 && (bothEmpty || (!_cedSelIsEmpty(prev.sel) && !_cedSelIsEmpty(cur.sel))));
        if (overlaps) {
            const endCmp = _cedComparePos(cur.b.endLine, cur.b.endCol, prev.b.endLine, prev.b.endCol);
            const endLine = endCmp > 0 ? cur.b.endLine : prev.b.endLine;
            const endCol = endCmp > 0 ? cur.b.endCol : prev.b.endCol;
            const reversed = cur.isPrimary ? cur.b.reversed : prev.b.reversed;
            prev.b = {
                startLine: prev.b.startLine,
                startCol: prev.b.startCol,
                endLine,
                endCol,
                reversed
            };
            prev.sel = reversed
                ? { anchorLine: endLine, anchorCol: endCol, activeLine: prev.b.startLine, activeCol: prev.b.startCol, desiredVisCol: null }
                : { anchorLine: prev.b.startLine, anchorCol: prev.b.startCol, activeLine: endLine, activeCol: endCol, desiredVisCol: null };
            if (cur.isPrimary) {
                prev.isPrimary = true;
                nextPrimary = merged.length - 1;
            }
        } else {
            if (cur.isPrimary) nextPrimary = merged.length;
            merged.push(cur);
        }
    }
    return {
        selections: merged.map((m) => m.sel),
        primaryIndex: nextPrimary
    };
}

/**
 * Apply sorted, non-overlapping edits across `lines` in a single linear pass.
 * Each edit: { startLine, startCol, endLine, endCol, text, selectInserted?, padVirtual? }.
 * Returns { lines, results: Array<{ startLine, startCol, endLine, endCol }> }.
 */
function _cedApplyBatchEdits(lines, edits) {
    if (!edits || edits.length === 0) {
        return { lines: lines.slice(), results: [] };
    }
    const ordered = edits
        .map((ed, origIdx) => ({ ed, origIdx }))
        .sort((a, b) => {
            const c = _cedComparePos(a.ed.startLine, a.ed.startCol, b.ed.startLine, b.ed.startCol);
            if (c !== 0) return c;
            return _cedComparePos(a.ed.endLine, a.ed.endCol, b.ed.endLine, b.ed.endCol);
        });

    const outLines = [];
    const results = new Array(edits.length);
    let srcLine = 0;
    let srcCol = 0;
    let activePrefix = '';
    let hasActivePrefix = false;

    for (let i = 0; i < ordered.length; i++) {
        const { ed, origIdx } = ordered[i];
        const sLine = _cedClamp(ed.startLine, 0, lines.length - 1);
        const eLine = _cedClamp(ed.endLine, sLine, lines.length - 1);
        const sLineText = lines[sLine];
        const eLineText = lines[eLine];
        const sCol = Math.max(0, ed.startCol);
        const eCol = Math.max(0, ed.endCol);

        if (sLine > srcLine) {
            if (hasActivePrefix) {
                outLines.push(activePrefix + lines[srcLine].slice(srcCol));
                hasActivePrefix = false;
                activePrefix = '';
                srcLine += 1;
            }
            while (srcLine < sLine) {
                outLines.push(lines[srcLine]);
                srcLine += 1;
            }
            srcCol = 0;
        }

        const clampedSCol = Math.min(sCol, sLineText.length);
        let between = sLineText.slice(srcCol, clampedSCol);
        if (sCol > sLineText.length && ed.padVirtual !== false) {
            between += ' '.repeat(sCol - sLineText.length);
        }

        const prefix = hasActivePrefix ? (activePrefix + between) : between;
        const resStartLine = outLines.length;
        const resStartCol = prefix.length;

        const repl = _cedNormalizeNewlines(ed.text);
        if (repl.indexOf('\n') === -1) {
            activePrefix = prefix + repl;
            hasActivePrefix = true;
            results[origIdx] = {
                startLine: resStartLine,
                startCol: resStartCol,
                endLine: resStartLine,
                endCol: activePrefix.length
            };
        } else {
            const parts = repl.split('\n');
            outLines.push(prefix + parts[0]);
            for (let p = 1; p < parts.length - 1; p++) {
                outLines.push(parts[p]);
            }
            activePrefix = parts[parts.length - 1];
            hasActivePrefix = true;
            results[origIdx] = {
                startLine: resStartLine,
                startCol: resStartCol,
                endLine: outLines.length,
                endCol: activePrefix.length
            };
        }

        srcLine = eLine;
        srcCol = Math.min(eCol, eLineText.length);
    }

    if (hasActivePrefix) {
        outLines.push(activePrefix + lines[srcLine].slice(srcCol));
        srcLine += 1;
    }
    while (srcLine < lines.length) {
        outLines.push(lines[srcLine]);
        srcLine += 1;
    }
    if (outLines.length === 0) {
        outLines.push('');
    }
    return { lines: outLines, results };
}

/**
 * Render one syntax-tokenized line merged cleanly with zero or more search
 * match slices without breaking token span boundaries.
 */
function _cedRenderLineHtml(line, useIniSyntax, isOpaque, lineMatches, activeMatchIndex) {
    if (!line) return '';

    let tokens;
    if (useIniSyntax) {
        tokens = tokenizeIniLine(line, !!isOpaque);
        if (!Array.isArray(tokens) || tokens.length === 0) {
            tokens = [{ cls: null, start: 0, end: line.length }];
        }
    } else {
        tokens = [{ cls: null, start: 0, end: line.length }];
    }

    const hasMatches = Array.isArray(lineMatches) && lineMatches.length > 0;
    if (!hasMatches) {
        let html = '';
        for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];
            if (tok.end <= tok.start) continue;
            const text = escapeHtml(line.slice(tok.start, tok.end));
            html += tok.cls ? `<span class="${tok.cls}">${text}</span>` : text;
        }
        return html;
    }

    let html = '';
    let mIdx = 0;
    const mLen = lineMatches.length;

    for (let t = 0; t < tokens.length; t++) {
        const tok = tokens[t];
        let pos = tok.start;
        const tokEnd = tok.end;
        if (tokEnd <= pos) continue;

        while (mIdx < mLen && lineMatches[mIdx].end <= pos) {
            mIdx += 1;
        }

        let k = mIdx;
        while (pos < tokEnd && k < mLen) {
            const m = lineMatches[k];
            if (m.start >= tokEnd) break;
            if (m.start > pos) {
                const seg = escapeHtml(line.slice(pos, m.start));
                html += tok.cls ? `<span class="${tok.cls}">${seg}</span>` : seg;
                pos = m.start;
            }
            const segEnd = Math.min(tokEnd, m.end);
            if (segEnd > pos) {
                const inner = escapeHtml(line.slice(pos, segEnd));
                const styled = tok.cls ? `<span class="${tok.cls}">${inner}</span>` : inner;
                const activeCls = m.matchIndex === activeMatchIndex ? ' active' : '';
                html += `<mark class="text-match${activeCls}" data-match-idx="${m.matchIndex}">${styled}</mark>`;
                pos = segEnd;
            }
            if (m.end <= tokEnd) {
                k += 1;
            } else {
                break;
            }
        }
        mIdx = k;

        if (pos < tokEnd) {
            const tail = escapeHtml(line.slice(pos, tokEnd));
            html += tok.cls ? `<span class="${tok.cls}">${tail}</span>` : tail;
        }
    }
    return html;
}

/* ==========================================================================
   DOM WRAPPED-LINE CARET & HIT-TEST HELPERS
   ========================================================================== */

function _cedFindTextPoint(lineEl, targetCharOffset) {
    const walker = document.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT, null);
    let remaining = Math.max(0, targetCharOffset);
    let node = walker.nextNode();
    let lastNode = null;
    while (node) {
        const len = node.nodeValue ? node.nodeValue.length : 0;
        if (remaining <= len) {
            return { node, offset: remaining };
        }
        remaining -= len;
        lastNode = node;
        node = walker.nextNode();
    }
    if (lastNode) {
        return { node: lastNode, offset: lastNode.nodeValue ? lastNode.nodeValue.length : 0 };
    }
    return { node: lineEl, offset: 0 };
}

function _cedMeasureWrappedCharRect(lineEl, charOffset, lineHeight) {
    const lineRect = lineEl.getBoundingClientRect();
    const textLen = lineEl.textContent ? lineEl.textContent.length : 0;
    if (textLen === 0) {
        return { left: lineRect.left, top: lineRect.top, height: lineHeight };
    }
    const clamped = _cedClamp(charOffset, 0, textLen);
    try {
        const range = document.createRange();
        const pt = _cedFindTextPoint(lineEl, clamped);
        range.setStart(pt.node, pt.offset);
        range.setEnd(pt.node, pt.offset);
        const rects = range.getClientRects();
        if (rects && rects.length > 0) {
            const r = rects[rects.length - 1];
            return { left: r.left, top: r.top, height: r.height || lineHeight };
        }
        if (clamped > 0) {
            const prevPt = _cedFindTextPoint(lineEl, clamped - 1);
            range.setStart(prevPt.node, prevPt.offset);
            range.setEnd(pt.node, pt.offset);
            const pr = range.getClientRects();
            if (pr && pr.length > 0) {
                const last = pr[pr.length - 1];
                return { left: last.right, top: last.top, height: last.height || lineHeight };
            }
        }
    } catch (_) {}
    return { left: lineRect.left, top: lineRect.top, height: lineHeight };
}

function _cedHitTestWrappedLine(lineEl, lineText, clientX, clientY) {
    if (!lineEl || !lineText) return 0;

    // Prefer native browser caret hit-testing when available.
    try {
        let hitNode = null;
        let hitOffset = 0;
        if (typeof document.caretRangeFromPoint === 'function') {
            const r = document.caretRangeFromPoint(clientX, clientY);
            if (r && lineEl.contains(r.startContainer)) {
                hitNode = r.startContainer;
                hitOffset = r.startOffset;
            }
        } else if (typeof document.caretPositionFromPoint === 'function') {
            const p = document.caretPositionFromPoint(clientX, clientY);
            if (p && lineEl.contains(p.offsetNode)) {
                hitNode = p.offsetNode;
                hitOffset = p.offset;
            }
        }
        if (hitNode) {
            const range = document.createRange();
            range.setStart(lineEl, 0);
            range.setEnd(hitNode, hitOffset);
            return _cedClamp(range.toString().length, 0, lineText.length);
        }
    } catch (_) {}

    // Binary-search fallback when caret APIs are unavailable.
    let bestCol = 0;
    let bestDist = Infinity;
    for (let c = 0; c <= lineText.length; c++) {
        const cr = _cedMeasureWrappedCharRect(lineEl, c, _CED_DEFAULT_LINE_HEIGHT);
        const dy = clientY < cr.top ? (cr.top - clientY) : (clientY > cr.top + cr.height ? (clientY - (cr.top + cr.height)) : 0);
        const dx = Math.abs(clientX - cr.left);
        const score = dy * 10000 + dx;
        if (score < bestDist) {
            bestDist = score;
            bestCol = c;
        }
    }
    return bestCol;
}

/* ==========================================================================
   MAIN EDITOR FACTORY
   ========================================================================== */

export function createCodeEditor(hostEl, options = {}) {
    if (!hostEl) {
        throw new Error('createCodeEditor requires a host element.');
    }

    const opts = options && typeof options === 'object' ? options : {};
    const mode = (opts.mode === 'pip' || opts.mode === 'modal') ? opts.mode : 'docked';

    let lines = _cedSplitLines(opts.text || '');
    if (lines.length === 0) lines = [''];

    let readOnly = Boolean(opts.readOnly);
    let wordWrap = Boolean(opts.wordWrap);
    let useIniSyntax = opts.useIniSyntax !== false;
    let indentUnit = _cedDetectIndentUnit(lines);

    let editRev = 0;
    let cleanRev = 0;
    let cleanChars = _cedTotalChars(lines);
    let cleanSnapshot = cleanChars <= 1024 * 1024 ? lines.join('\n') : null;
    let lastDirty = false;
    let zoomPct = _cedClamp(Math.round(Number(opts.zoomPct) || 100), 50, 300);

    let selections = [{ anchorLine: 0, anchorCol: 0, activeLine: 0, activeCol: 0, desiredVisCol: null }];
    let primaryIndex = 0;
    let columnBlock = null; // { anchorLine, anchorVisCol, activeLine, activeVisCol }

    let undoStack = [];
    let redoStack = [];
    let undoTotalBytes = 0;
    let lastUndoGroup = null;
    let lastUndoTs = 0;

    let sections = [];
    let opaqueMask = new Uint8Array(lines.length);
    let lastSectionsSig = '';
    let sectionTimer = null;

    let searchState = {
        query: '',
        regex: false,
        caseSensitive: false,
        wholeWord: false,
        inSelection: false,
        scopeRanges: null, // frozen [{ startOffset, endOffset }] when inSelection is active
        matches: [],       // [{ startOffset, endOffset, startLine, startCol, endLine, endCol, matchText, groups }]
        matchesByLine: new Map(),
        activeIndex: -1,
        error: null
    };

    let maxVisCols = 0;
    let maxVisLineIdx = 0;
    let metrics = {
        lineHeight: _CED_DEFAULT_LINE_HEIGHT,
        charWidth: _CED_DEFAULT_CHAR_WIDTH,
        padX: _CED_DEFAULT_PAD_X,
        padY: _CED_DEFAULT_PAD_Y
    };

    let disposed = false;
    let isComposing = false;
    let renderRaf = null;
    let blinkTimer = null;
    let lastGutterDigits = 0;
    let activeDragCleanup = null;
    let autoScrollRaf = null;
    let resizeObserver = null;
    let altHeld = false;
    let inColumnDrag = false;
    let selDropTarget = null; // { line, col, copy, insideSrc } | null

    // Wrapped-mode estimated line height cache
    let wrapHeights = null;
    let wrapPrefix = null;
    let wrapMeasuredWidth = 0;

    const rootEl = document.createElement('div');
    rootEl.className = 'ced-root';
    if (readOnly) rootEl.classList.add('is-readonly');
    if (wordWrap) rootEl.classList.add('is-wrap');
    rootEl.setAttribute('data-ced-mode', mode);

    const gutterEl = document.createElement('div');
    gutterEl.className = 'ced-gutter';
    gutterEl.setAttribute('aria-hidden', 'true');
    gutterEl.style.pointerEvents = 'auto';

    const gutterInnerEl = document.createElement('div');
    gutterInnerEl.style.position = 'relative';
    gutterInnerEl.style.width = '100%';
    gutterEl.appendChild(gutterInnerEl);

    const viewportEl = document.createElement('div');
    viewportEl.className = 'ced-viewport';
    viewportEl.tabIndex = -1;
    viewportEl.style.position = 'relative';
    if (mode === 'docked') {
        viewportEl.style.overscrollBehavior = 'auto';
    }

    const spacerEl = document.createElement('div');
    spacerEl.className = 'ced-spacer';
    spacerEl.style.position = 'relative';

    const selLayerEl = document.createElement('div');
    selLayerEl.className = 'ced-sel-layer';
    selLayerEl.setAttribute('aria-hidden', 'true');
    selLayerEl.style.position = 'absolute';
    selLayerEl.style.inset = '0';
    selLayerEl.style.pointerEvents = 'none';

    const linesEl = document.createElement('div');
    linesEl.className = 'ced-lines';
    linesEl.style.position = 'absolute';
    linesEl.style.left = '0';
    linesEl.style.right = '0';

    const caretLayerEl = document.createElement('div');
    caretLayerEl.className = 'ced-caret-layer';
    caretLayerEl.setAttribute('aria-hidden', 'true');
    caretLayerEl.style.position = 'absolute';
    caretLayerEl.style.inset = '0';
    caretLayerEl.style.pointerEvents = 'none';

    const sinkEl = document.createElement('textarea');
    sinkEl.className = 'ced-input-sink';
    sinkEl.setAttribute('autocapitalize', 'off');
    sinkEl.setAttribute('autocomplete', 'off');
    sinkEl.setAttribute('autocorrect', 'off');
    sinkEl.setAttribute('spellcheck', 'false');
    sinkEl.setAttribute('wrap', 'off');
    sinkEl.setAttribute('aria-label', typeof opts.ariaLabel === 'string' && opts.ariaLabel ? opts.ariaLabel : 'Code editor');
    if (readOnly) sinkEl.readOnly = true;

    spacerEl.appendChild(selLayerEl);
    spacerEl.appendChild(linesEl);
    spacerEl.appendChild(caretLayerEl);
    viewportEl.appendChild(spacerEl);
    viewportEl.appendChild(sinkEl);
    rootEl.appendChild(gutterEl);
    rootEl.appendChild(viewportEl);

    hostEl.innerHTML = '';
    hostEl.appendChild(rootEl);

    /* ----------------------------------------------------------------------
       METRICS, MAX WIDTH & WRAPPED HEIGHT PREFIX CACHE
       ---------------------------------------------------------------------- */

    function _recomputeMaxVisCols() {
        let best = 0;
        let bestIdx = 0;
        for (let i = 0; i < lines.length; i++) {
            const v = _cedLineVisLen(lines[i], _CED_TAB_SIZE);
            if (v > best) {
                best = v;
                bestIdx = i;
            }
        }
        maxVisCols = best;
        maxVisLineIdx = bestIdx;
    }

    function _measureMetrics() {
        if (disposed || typeof document === 'undefined' || !document.contains(rootEl)) return;
        try {
            const padProbe = document.createElement('div');
            padProbe.className = 'ced-line';
            padProbe.style.visibility = 'hidden';
            padProbe.style.pointerEvents = 'none';
            linesEl.appendChild(padProbe);
            const pcs = window.getComputedStyle(padProbe);
            const px = parseFloat(pcs.paddingLeft);
            const lh = parseFloat(pcs.lineHeight);
            padProbe.remove();

            if (Number.isFinite(px) && px >= 0) {
                metrics.padX = px;
            }
            if (Number.isFinite(lh) && lh >= 8 && lh <= 80) {
                metrics.lineHeight = Math.round(lh);
            }

            const probe = document.createElement('span');
            probe.className = 'ced-line';
            probe.style.position = 'absolute';
            probe.style.visibility = 'hidden';
            probe.style.pointerEvents = 'none';
            probe.style.whiteSpace = 'pre';
            probe.style.padding = '0';
            probe.style.margin = '0';
            probe.style.left = '0';
            probe.style.right = 'auto';
            probe.style.minWidth = '0';
            probe.style.width = 'auto';
            probe.style.height = 'auto';
            probe.textContent = 'M'.repeat(100);
            linesEl.appendChild(probe);
            const pr = probe.getBoundingClientRect();
            probe.remove();

            if (pr.width > 10) {
                metrics.charWidth = pr.width / 100;
            }
            if (!(Number.isFinite(lh) && lh >= 8 && lh <= 80) && pr.height >= 8 && pr.height <= 80) {
                metrics.lineHeight = Math.round(pr.height);
            }
        } catch (_) {}
    }

    function _applyZoomPct(nextPct, { notify = true, render = true } = {}) {
        const clamped = _cedClamp(Math.round(Number(nextPct) || 100), 50, 300);
        const changed = clamped !== zoomPct;
        const prevLh = Math.max(1, metrics.lineHeight || 20);
        const prevTopLine = !wordWrap ? (viewportEl.scrollTop / prevLh) : 0;
        const prevScrollRatio = wordWrap && viewportEl.scrollHeight > viewportEl.clientHeight
            ? viewportEl.scrollTop / Math.max(1, viewportEl.scrollHeight - viewportEl.clientHeight)
            : 0;

        zoomPct = clamped;
        const fontSizePx = Number((12.5 * zoomPct / 100).toFixed(2));
        const lineHeightPx = Math.max(10, Math.round(20 * zoomPct / 100));
        rootEl.style.setProperty('--ced-font-size', `${fontSizePx}px`);
        rootEl.style.setProperty('--ced-line-h', `${lineHeightPx}px`);
        lastGutterDigits = -1;

        if (render && !disposed) {
            _measureMetrics();
            _updateGutterWidth();
            if (wordWrap) _invalidateWrapCache();
            _renderNow();
            if (!wordWrap) {
                const nextMax = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight);
                viewportEl.scrollTop = _cedClamp(Math.round(prevTopLine * metrics.lineHeight), 0, nextMax);
            } else if (viewportEl.scrollHeight > viewportEl.clientHeight) {
                const nextMax = viewportEl.scrollHeight - viewportEl.clientHeight;
                viewportEl.scrollTop = _cedClamp(Math.round(prevScrollRatio * nextMax), 0, nextMax);
            }
            _renderNow();
        }
        if (notify && changed && typeof opts.onZoomChange === 'function') {
            opts.onZoomChange(zoomPct);
        }
        return zoomPct;
    }

    function _updateGutterWidth() {
        const digits = Math.max(3, String(lines.length).length);
        if (digits === lastGutterDigits) return;
        lastGutterDigits = digits;
        const w = Math.max(40, Math.round(digits * metrics.charWidth + 18));
        rootEl.style.setProperty('--ced-gutter-w', `${w}px`);
        gutterEl.style.width = `${w}px`;
        gutterEl.style.minWidth = `${w}px`;
    }

    function _syncColumnModeClass() {
        rootEl.classList.toggle('is-column-mode', !wordWrap && (altHeld || inColumnDrag));
    }

    function _invalidateWrapCache() {
        wrapHeights = null;
        wrapPrefix = null;
    }

    function _ensureWrapCache() {
        const contentW = Math.max(80, (viewportEl.clientWidth || 320) - metrics.padX * 2);
        if (wrapHeights && wrapHeights.length === lines.length && Math.abs(contentW - wrapMeasuredWidth) < 2) {
            return;
        }
        wrapMeasuredWidth = contentW;
        const colsPerRow = Math.max(8, Math.floor(contentW / Math.max(4, metrics.charWidth)));
        const n = lines.length;
        wrapHeights = new Float32Array(n);
        wrapPrefix = new Float64Array(n + 1);
        let acc = 0;
        for (let i = 0; i < n; i++) {
            const vlen = _cedLineVisLen(lines[i], _CED_TAB_SIZE);
            const rows = vlen <= colsPerRow ? 1 : Math.ceil(vlen / colsPerRow);
            const h = rows * metrics.lineHeight;
            wrapHeights[i] = h;
            wrapPrefix[i] = acc;
            acc += h;
        }
        wrapPrefix[n] = acc;
    }

    function _wrapLineAtY(y) {
        _ensureWrapCache();
        const n = lines.length;
        if (y <= 0 || n <= 1) return 0;
        if (y >= wrapPrefix[n]) return n - 1;
        let lo = 0;
        let hi = n - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const top = wrapPrefix[mid];
            const bot = wrapPrefix[mid + 1];
            if (y < top) hi = mid - 1;
            else if (y >= bot) lo = mid + 1;
            else return mid;
        }
        return _cedClamp(lo, 0, n - 1);
    }

    function _rebuildWrapPrefixFrom(startIdx) {
        if (!wrapHeights || !wrapPrefix) return;
        let acc = wrapPrefix[startIdx];
        for (let i = startIdx; i < lines.length; i++) {
            wrapPrefix[i] = acc;
            acc += wrapHeights[i];
        }
        wrapPrefix[lines.length] = acc;
    }

    /* ----------------------------------------------------------------------
       SYNTAX SECTION CONTEXT & DIRTY TRACKING
       ---------------------------------------------------------------------- */

    function _rebuildSyntaxContext(emitCallback = true) {
        if (sectionTimer !== null) {
            clearTimeout(sectionTimer);
            sectionTimer = null;
        }
        if (!useIniSyntax) {
            sections = [];
            opaqueMask = new Uint8Array(lines.length);
            if (emitCallback && lastSectionsSig !== '') {
                lastSectionsSig = '';
                if (typeof opts.onSectionsChange === 'function') {
                    try { opts.onSectionsChange([]); } catch (_) {}
                }
            }
            return;
        }
        const ctx = buildIniLineContext(lines);
        sections = (ctx && Array.isArray(ctx.sections)) ? ctx.sections : [];
        opaqueMask = (ctx && ctx.opaqueMask instanceof Uint8Array && ctx.opaqueMask.length === lines.length)
            ? ctx.opaqueMask
            : new Uint8Array(lines.length);
        const sig = _cedSectionsSignature(sections);
        if (sig !== lastSectionsSig) {
            lastSectionsSig = sig;
            if (emitCallback && typeof opts.onSectionsChange === 'function') {
                try { opts.onSectionsChange(sections.slice()); } catch (_) {}
            }
        }
    }

    function _scheduleSyntaxContext(immediate = false) {
        if (!useIniSyntax) return;
        if (immediate || lines.length <= _CED_LARGE_DOC_LINES) {
            _rebuildSyntaxContext(true);
            return;
        }
        if (opaqueMask.length !== lines.length) {
            opaqueMask = new Uint8Array(lines.length);
        }
        if (sectionTimer !== null) {
            clearTimeout(sectionTimer);
        }
        sectionTimer = setTimeout(() => {
            sectionTimer = null;
            if (!disposed) {
                _rebuildSyntaxContext(true);
                _scheduleRender();
            }
        }, _CED_SECTION_DEBOUNCE_MS);
    }

    function _computeIsDirty() {
        if (typeof opts.getExternalDirtyBaseline === 'function') {
            try {
                const base = opts.getExternalDirtyBaseline();
                if (typeof base === 'string') {
                    return _cedNormalizeNewlines(base) !== lines.join('\n');
                }
            } catch (_) {}
        }
        if (editRev === cleanRev) return false;
        if (cleanSnapshot !== null) {
            const curChars = _cedTotalChars(lines);
            if (curChars === cleanChars && lines.join('\n') === cleanSnapshot) {
                return false;
            }
        }
        return true;
    }

    function _notifyDirtyIfChanged(force = false) {
        const dirty = _computeIsDirty();
        if (force || dirty !== lastDirty) {
            lastDirty = dirty;
            if (typeof opts.onDirtyChange === 'function') {
                try { opts.onDirtyChange(dirty); } catch (_) {}
            }
        }
        return dirty;
    }

    function _getCursorInfoSnapshot() {
        const pri = selections[_cedClamp(primaryIndex, 0, selections.length - 1)] || selections[0];
        let selectedChars = 0;
        let hasSelection = false;
        const touchedLines = new Set();

        for (let i = 0; i < selections.length; i++) {
            const sel = selections[i];
            const b = _cedSelBounds(sel);
            if (b.startLine !== b.endLine || b.startCol !== b.endCol) {
                hasSelection = true;
                if (b.startLine === b.endLine) {
                    const lineLen = lines[b.startLine].length;
                    const s = Math.min(b.startCol, lineLen);
                    const e = Math.min(b.endCol, lineLen);
                    selectedChars += Math.max(0, e - s);
                    touchedLines.add(b.startLine);
                } else {
                    selectedChars += Math.max(0, lines[b.startLine].length - Math.min(b.startCol, lines[b.startLine].length)) + 1;
                    for (let r = b.startLine + 1; r < b.endLine; r++) {
                        selectedChars += lines[r].length + 1;
                    }
                    selectedChars += Math.min(b.endCol, lines[b.endLine].length);
                    const endRow = (b.endCol === 0 && b.endLine > b.startLine) ? b.endLine - 1 : b.endLine;
                    for (let r = b.startLine; r <= endRow; r++) touchedLines.add(r);
                }
            }
        }

        const isColSel = columnBlock !== null;
        const columnRows = isColSel ? (Math.abs(columnBlock.activeLine - columnBlock.anchorLine) + 1) : 0;
        const columnCols = isColSel ? Math.abs(columnBlock.activeVisCol - columnBlock.anchorVisCol) : 0;
        const priLineText = lines[pri.activeLine] || '';
        const colDisplay = _cedCharToVisCol(priLineText, pri.activeCol, _CED_TAB_SIZE) + 1;

        return {
            line: pri.activeLine + 1,
            col: colDisplay,
            charCol: pri.activeCol + 1,
            cursorCount: selections.length,
            isColumnSelection: isColSel,
            columnRows,
            columnCols,
            selectedChars,
            selectedLines: touchedLines.size,
            hasSelection
        };
    }

    function _notifyCursor() {
        if (typeof opts.onCursorChange === 'function') {
            try { opts.onCursorChange(_getCursorInfoSnapshot()); } catch (_) {}
        }
    }

    function _notifyChange(reason = 'edit') {
        const dirty = _notifyDirtyIfChanged(false);
        if (typeof opts.onChange === 'function') {
            try {
                opts.onChange({
                    reason,
                    lineCount: lines.length,
                    dirty,
                    canUndo: undoStack.length > 0,
                    canRedo: redoStack.length > 0
                });
            } catch (_) {}
        }
    }

    function _resetCaretBlink() {
        rootEl.classList.add('is-typing');
        if (blinkTimer !== null) clearTimeout(blinkTimer);
        blinkTimer = setTimeout(() => {
            blinkTimer = null;
            if (!disposed) rootEl.classList.remove('is-typing');
        }, 450);
    }

    /* ----------------------------------------------------------------------
       UNDO / REDO HISTORY STACK
       ---------------------------------------------------------------------- */

    function _trimUndoBudget() {
        while (undoStack.length > _CED_MAX_UNDO_STEPS || (undoStack.length > 1 && undoTotalBytes > _CED_MAX_UNDO_BYTES)) {
            const dropped = undoStack.shift();
            undoTotalBytes = Math.max(0, undoTotalBytes - (dropped ? dropped.bytes : 0));
        }
    }

    function _pushUndoSnapshot(group = null) {
        const now = Date.now();
        const canCoalesce = group !== null
            && group === lastUndoGroup
            && undoStack.length > 0
            && (now - lastUndoTs) <= _CED_COALESCE_MS;

        if (canCoalesce) {
            lastUndoTs = now;
            redoStack = [];
            return;
        }

        const prevLines = undoStack.length > 0 ? undoStack[undoStack.length - 1].lines : null;
        const snap = {
            lines: lines.slice(),
            selections: _cedCloneSelections(selections),
            primaryIndex,
            columnBlock: columnBlock ? Object.assign({}, columnBlock) : null,
            rev: editRev,
            bytes: _cedEstimateDiffBytes(prevLines, lines)
        };
        undoStack.push(snap);
        undoTotalBytes += snap.bytes;
        redoStack = [];
        lastUndoGroup = group;
        lastUndoTs = now;
        _trimUndoBudget();
    }

    function _breakUndoCoalesce() {
        lastUndoGroup = null;
        lastUndoTs = 0;
    }

    function _restoreSnapshot(snap) {
        lines = snap.lines.slice();
        if (lines.length === 0) lines = [''];
        selections = _cedCloneSelections(snap.selections);
        primaryIndex = _cedClamp(snap.primaryIndex, 0, selections.length - 1);
        columnBlock = snap.columnBlock ? Object.assign({}, snap.columnBlock) : null;
        editRev = snap.rev;
        _breakUndoCoalesce();
        _recomputeMaxVisCols();
        _invalidateWrapCache();
        _scheduleSyntaxContext(true);
        if (searchState.query) {
            _recomputeSearchMatches(false);
        }
        _ensurePrimaryCaretVisible();
        _renderNow();
        _notifyCursor();
        _notifyChange('history');
    }

    /* ----------------------------------------------------------------------
       SEARCH & REPLACE ENGINE
       ---------------------------------------------------------------------- */

    function _compileSearchRegex(stateObj) {
        const raw = stateObj.query;
        if (!raw) return { re: null, error: null };
        let pattern = stateObj.regex ? raw : _cedEscapeRegExp(raw);
        if (stateObj.wholeWord) {
            pattern = `(?<![A-Za-z0-9_])(?:${pattern})(?![A-Za-z0-9_])`;
        }
        const flags = stateObj.caseSensitive ? 'gm' : 'gim';
        try {
            return { re: new RegExp(pattern, flags), error: null };
        } catch (err) {
            return { re: null, error: err && err.message ? err.message : 'Invalid regular expression' };
        }
    }

    function _captureSelectionScopeRanges() {
        const offsets = _cedBuildLineOffsets(lines);
        const ranges = [];
        for (let i = 0; i < selections.length; i++) {
            const b = _cedSelBounds(selections[i]);
            if (b.startLine === b.endLine && b.startCol === b.endCol) continue;
            const s = _cedPosToOffset(offsets, lines, b.startLine, b.startCol);
            const e = _cedPosToOffset(offsets, lines, b.endLine, b.endCol);
            if (e > s) ranges.push({ startOffset: s, endOffset: e });
        }
        return ranges;
    }

    function _recomputeSearchMatches(snapActiveToCursor = true) {
        searchState.matches = [];
        searchState.matchesByLine = new Map();
        searchState.error = null;

        if (!searchState.query) {
            searchState.activeIndex = -1;
            return { total: 0, activeIndex: -1, error: null };
        }

        const { re, error } = _compileSearchRegex(searchState);
        if (error || !re) {
            searchState.activeIndex = -1;
            searchState.error = error;
            return { total: 0, activeIndex: -1, error };
        }

        const fullText = lines.join('\n');
        const offsets = _cedBuildLineOffsets(lines);
        const scopes = searchState.inSelection
            ? (searchState.scopeRanges || [])
            : [{ startOffset: 0, endOffset: fullText.length }];

        const matches = [];
        const byLine = new Map();

        for (let sc = 0; sc < scopes.length && matches.length < _CED_MAX_SEARCH_MATCHES; sc++) {
            const scopeStart = _cedClamp(scopes[sc].startOffset, 0, fullText.length);
            const scopeEnd = _cedClamp(scopes[sc].endOffset, scopeStart, fullText.length);
            if (scopeEnd <= scopeStart && !searchState.regex) continue;

            re.lastIndex = scopeStart;
            let m;
            while ((m = re.exec(fullText)) !== null) {
                const startOff = m.index;
                const mText = m[0] || '';
                const endOff = startOff + mText.length;

                if (startOff >= scopeEnd && (mText.length > 0 || startOff > scopeEnd)) break;
                if (endOff > scopeEnd) {
                    if (mText.length === 0) break;
                    re.lastIndex = startOff + 1;
                    continue;
                }

                const sPos = _cedOffsetToPos(offsets, lines, startOff);
                const ePos = _cedOffsetToPos(offsets, lines, endOff);
                const matchIndex = matches.length;
                matches.push({
                    startOffset: startOff,
                    endOffset: endOff,
                    startLine: sPos.line,
                    startCol: sPos.col,
                    endLine: ePos.line,
                    endCol: ePos.col,
                    matchArr: searchState.regex ? m.slice() : null
                });

                if (endOff > startOff) {
                    for (let r = sPos.line; r <= ePos.line; r++) {
                        const segStart = r === sPos.line ? sPos.col : 0;
                        const segEnd = r === ePos.line ? ePos.col : lines[r].length;
                        if (segEnd > segStart) {
                            let arr = byLine.get(r);
                            if (!arr) {
                                arr = [];
                                byLine.set(r, arr);
                            }
                            arr.push({ start: segStart, end: segEnd, matchIndex });
                        }
                    }
                }

                if (matches.length >= _CED_MAX_SEARCH_MATCHES) break;
                if (mText.length === 0) {
                    if (startOff >= fullText.length) break;
                    re.lastIndex = startOff + 1;
                }
            }
        }

        searchState.matches = matches;
        searchState.matchesByLine = byLine;

        if (matches.length === 0) {
            searchState.activeIndex = -1;
        } else if (snapActiveToCursor) {
            const pri = selections[primaryIndex] || selections[0];
            const pb = _cedSelBounds(pri);
            const curOff = _cedPosToOffset(offsets, lines, pb.startLine, pb.startCol);
            let found = 0;
            for (let i = 0; i < matches.length; i++) {
                if (matches[i].startOffset >= curOff) {
                    found = i;
                    break;
                }
            }
            searchState.activeIndex = found;
        } else {
            searchState.activeIndex = _cedClamp(searchState.activeIndex, 0, matches.length - 1);
        }

        return {
            total: matches.length,
            activeIndex: searchState.activeIndex,
            error: null
        };
    }

    function _selectSearchMatch(idx) {
        const list = searchState.matches;
        if (!list.length) {
            searchState.activeIndex = -1;
            return { total: 0, activeIndex: -1 };
        }
        const safeIdx = ((idx % list.length) + list.length) % list.length;
        searchState.activeIndex = safeIdx;
        const m = list[safeIdx];
        columnBlock = null;
        selections = [{
            anchorLine: m.startLine,
            anchorCol: m.startCol,
            activeLine: m.endLine,
            activeCol: m.endCol,
            desiredVisCol: null
        }];
        primaryIndex = 0;
        _breakUndoCoalesce();
        _scrollLineIntoView(m.startLine, m.startCol, true);
        _renderNow();
        _notifyCursor();
        return { total: list.length, activeIndex: safeIdx };
    }

    /* ----------------------------------------------------------------------
       VIRTUALIZED RENDERING
       ---------------------------------------------------------------------- */

    function _positionInputSink() {
        const pri = selections[primaryIndex] || selections[0];
        if (!pri) return;
        const vpW = viewportEl.clientWidth || 300;
        const vpH = viewportEl.clientHeight || 200;
        let topPx = metrics.padY + pri.activeLine * metrics.lineHeight;
        let leftPx = metrics.padX;

        if (wordWrap) {
            const lineNode = linesEl.querySelector(`.ced-line[data-line="${pri.activeLine}"]`);
            if (lineNode) {
                const vpRect = viewportEl.getBoundingClientRect();
                const cr = _cedMeasureWrappedCharRect(lineNode, pri.activeCol, metrics.lineHeight);
                leftPx = cr.left - vpRect.left + viewportEl.scrollLeft;
                topPx = cr.top - vpRect.top + viewportEl.scrollTop;
            }
        } else {
            const vis = _cedCharToVisCol(lines[pri.activeLine] || '', pri.activeCol, _CED_TAB_SIZE);
            leftPx = metrics.padX + vis * metrics.charWidth;
        }

        const clampedLeft = _cedClamp(leftPx, viewportEl.scrollLeft, viewportEl.scrollLeft + Math.max(0, vpW - 4));
        const clampedTop = _cedClamp(topPx, viewportEl.scrollTop, viewportEl.scrollTop + Math.max(0, vpH - metrics.lineHeight));
        sinkEl.style.left = `${Math.round(clampedLeft)}px`;
        sinkEl.style.top = `${Math.round(clampedTop)}px`;
        sinkEl.style.height = `${metrics.lineHeight}px`;
    }

    function _renderNoWrap() {
        const lh = metrics.lineHeight;
        const cw = metrics.charWidth;
        const padX = metrics.padX;
        const padY = metrics.padY;
        const vpH = viewportEl.clientHeight || 320;
        const vpW = viewportEl.clientWidth || 400;
        const scrollTop = viewportEl.scrollTop;

        const totalH = Math.max(vpH, padY * 2 + lines.length * lh);
        const totalW = Math.max(vpW, Math.ceil(padX * 2 + maxVisCols * cw + 56));
        spacerEl.style.height = `${totalH}px`;
        spacerEl.style.width = `${totalW}px`;
        gutterInnerEl.style.height = `${totalH}px`;
        gutterEl.scrollTop = scrollTop;

        const first = _cedClamp(Math.floor((scrollTop - padY) / lh) - _CED_OVERSCAN_ROWS, 0, lines.length - 1);
        const last = _cedClamp(Math.ceil((scrollTop + vpH - padY) / lh) + _CED_OVERSCAN_ROWS, first, lines.length - 1);

        const activeLines = new Set();
        for (let i = 0; i < selections.length; i++) {
            activeLines.add(selections[i].activeLine);
        }

        linesEl.style.position = 'absolute';
        linesEl.style.top = '0px';
        linesEl.style.height = `${totalH}px`;
        linesEl.style.width = `${totalW}px`;

        let linesHtml = '';
        let gutterHtml = '';
        const byLine = searchState.matchesByLine;
        const activeMatch = searchState.activeIndex;

        for (let r = first; r <= last; r++) {
            const isAct = activeLines.has(r);
            const actCls = isAct ? ' is-active' : '';
            const lineMatches = byLine.size > 0 ? byLine.get(r) : null;
            const isOpaque = useIniSyntax && opaqueMask[r] === 1;
            const inner = _cedRenderLineHtml(lines[r], useIniSyntax, isOpaque, lineMatches, activeMatch);
            const rowTop = padY + r * lh;
            linesHtml += `<div class="ced-line${actCls}" data-line="${r}" style="top:${rowTop}px;height:${lh}px;line-height:${lh}px">${inner}</div>`;
            gutterHtml += `<div class="ced-gutter-row${actCls}" data-line="${r}" style="top:${rowTop}px;height:${lh}px;line-height:${lh}px">${r + 1}</div>`;
        }
        linesEl.innerHTML = linesHtml;
        gutterInnerEl.innerHTML = gutterHtml;

        // Render visible selection rectangles
        let selHtml = '';
        const colCls = columnBlock !== null ? ' is-column' : '';
        for (let i = 0; i < selections.length; i++) {
            const sel = selections[i];
            const b = _cedSelBounds(sel);
            if (b.endLine < first || b.startLine > last) continue;
            if (b.startLine === b.endLine && b.startCol === b.endCol) continue;

            const rStart = Math.max(first, b.startLine);
            const rEnd = Math.min(last, b.endLine);
            for (let r = rStart; r <= rEnd; r++) {
                const lnText = lines[r];
                const cStart = r === b.startLine ? b.startCol : 0;
                const cEnd = r === b.endLine ? b.endCol : lnText.length;
                const vStart = _cedCharToVisCol(lnText, cStart, _CED_TAB_SIZE);
                let vEnd = _cedCharToVisCol(lnText, cEnd, _CED_TAB_SIZE);
                let widthPx = (vEnd - vStart) * cw;
                if (r < b.endLine && columnBlock === null) {
                    widthPx = Math.max(widthPx + cw * 0.55, cw * 0.55);
                }
                if (widthPx <= 0.25) continue;
                const x = padX + vStart * cw;
                const y = padY + r * lh;
                selHtml += `<div class="ced-sel-rect${colCls}" style="left:${x.toFixed(2)}px;top:${y}px;width:${widthPx.toFixed(2)}px;height:${lh}px"></div>`;
            }
        }
        selLayerEl.innerHTML = selHtml;

        // Render visible carets
        let caretHtml = '';
        for (let i = 0; i < selections.length; i++) {
            const sel = selections[i];
            if (sel.activeLine < first || sel.activeLine > last) continue;
            const vis = _cedCharToVisCol(lines[sel.activeLine] || '', sel.activeCol, _CED_TAB_SIZE);
            const x = padX + vis * cw;
            const y = padY + sel.activeLine * lh;
            const secCls = i === primaryIndex ? '' : ' is-secondary';
            caretHtml += `<div class="ced-caret${secCls}" style="left:${x.toFixed(2)}px;top:${y}px;height:${lh}px"></div>`;
        }
        if (selDropTarget && selDropTarget.line >= first && selDropTarget.line <= last) {
            const dLine = lines[selDropTarget.line] || '';
            const dVis = _cedCharToVisCol(dLine, Math.min(selDropTarget.col, dLine.length), _CED_TAB_SIZE);
            const dx = padX + dVis * cw;
            const dy = padY + selDropTarget.line * lh;
            const dropCls = (selDropTarget.copy ? ' is-copy' : '')
                + (selDropTarget.insideSrc && !selDropTarget.copy ? ' is-inside-sel' : '');
            caretHtml += `<div class="ced-drop-caret${dropCls}" style="left:${dx.toFixed(2)}px;top:${dy}px;height:${lh}px"></div>`;
        }
        caretLayerEl.innerHTML = caretHtml;
        _positionInputSink();
    }

    function _renderWrapped() {
        _ensureWrapCache();
        const lh = metrics.lineHeight;
        const padY = metrics.padY;
        const vpH = viewportEl.clientHeight || 320;
        const scrollTop = viewportEl.scrollTop;

        const first = Math.max(0, _wrapLineAtY(scrollTop - padY) - _CED_OVERSCAN_ROWS);
        const last = Math.min(lines.length - 1, _wrapLineAtY(scrollTop + vpH - padY) + _CED_OVERSCAN_ROWS);

        const activeLines = new Set();
        for (let i = 0; i < selections.length; i++) {
            activeLines.add(selections[i].activeLine);
        }

        const topOffset = padY + wrapPrefix[first];
        linesEl.style.position = 'absolute';
        linesEl.style.top = `${topOffset}px`;
        linesEl.style.height = 'auto';
        linesEl.style.width = '100%';
        spacerEl.style.width = '100%';

        let linesHtml = '';
        const byLine = searchState.matchesByLine;
        const activeMatch = searchState.activeIndex;
        for (let r = first; r <= last; r++) {
            const actCls = activeLines.has(r) ? ' is-active' : '';
            const lineMatches = byLine.size > 0 ? byLine.get(r) : null;
            const isOpaque = useIniSyntax && opaqueMask[r] === 1;
            const inner = _cedRenderLineHtml(lines[r], useIniSyntax, isOpaque, lineMatches, activeMatch);
            linesHtml += `<div class="ced-line${actCls}" data-line="${r}" style="min-height:${lh}px;line-height:${lh}px">${inner}</div>`;
        }
        linesEl.innerHTML = linesHtml;

        // Sync measured wrapped row heights for pixel-aligned gutter numbers.
        const lineNodes = linesEl.children;
        let dirtyFrom = -1;
        for (let i = 0; i < lineNodes.length; i++) {
            const r = first + i;
            const measured = lineNodes[i].getBoundingClientRect().height || lh;
            if (Math.abs(measured - wrapHeights[r]) > 0.5) {
                wrapHeights[r] = measured;
                if (dirtyFrom === -1) dirtyFrom = r;
            }
        }
        if (dirtyFrom !== -1) {
            _rebuildWrapPrefixFrom(dirtyFrom);
        }

        const totalH = Math.max(vpH, Math.ceil(padY * 2 + wrapPrefix[lines.length]));
        spacerEl.style.height = `${totalH}px`;
        gutterInnerEl.style.height = `${totalH}px`;
        gutterEl.scrollTop = scrollTop;

        let gutterHtml = '';
        for (let i = 0; i < lineNodes.length; i++) {
            const r = first + i;
            const actCls = activeLines.has(r) ? ' is-active' : '';
            const rowTop = padY + wrapPrefix[r];
            const rowH = wrapHeights[r];
            gutterHtml += `<div class="ced-gutter-row${actCls}" data-line="${r}" style="top:${rowTop}px;height:${rowH}px;line-height:${lh}px">${r + 1}</div>`;
        }
        gutterInnerEl.innerHTML = gutterHtml;

        // Compute DOM selection rects & carets for visible wrapped lines.
        const vpRect = viewportEl.getBoundingClientRect();
        const ox = viewportEl.scrollLeft - vpRect.left;
        const oy = viewportEl.scrollTop - vpRect.top;

        let selHtml = '';
        const colCls = columnBlock !== null ? ' is-column' : '';
        for (let i = 0; i < selections.length; i++) {
            const b = _cedSelBounds(selections[i]);
            if (b.endLine < first || b.startLine > last) continue;
            if (b.startLine === b.endLine && b.startCol === b.endCol) continue;

            const rStart = Math.max(first, b.startLine);
            const rEnd = Math.min(last, b.endLine);
            for (let r = rStart; r <= rEnd; r++) {
                const node = lineNodes[r - first];
                if (!node) continue;
                const lnLen = lines[r].length;
                const cStart = r === b.startLine ? Math.min(b.startCol, lnLen) : 0;
                const cEnd = r === b.endLine ? Math.min(b.endCol, lnLen) : lnLen;
                if (lnLen === 0) {
                    if (r < b.endLine) {
                        const nr = node.getBoundingClientRect();
                        selHtml += `<div class="ced-sel-rect${colCls}" style="left:${(nr.left + ox).toFixed(2)}px;top:${(nr.top + oy).toFixed(2)}px;width:${(metrics.charWidth * 0.6).toFixed(2)}px;height:${lh}px"></div>`;
                    }
                    continue;
                }
                try {
                    const range = document.createRange();
                    const sp = _cedFindTextPoint(node, cStart);
                    const ep = _cedFindTextPoint(node, cEnd);
                    range.setStart(sp.node, sp.offset);
                    range.setEnd(ep.node, ep.offset);
                    const rects = range.getClientRects();
                    for (let k = 0; k < rects.length; k++) {
                        const cr = rects[k];
                        const w = Math.max(cr.width, (r < b.endLine && k === rects.length - 1) ? metrics.charWidth * 0.5 : 0);
                        if (w <= 0.25) continue;
                        selHtml += `<div class="ced-sel-rect${colCls}" style="left:${(cr.left + ox).toFixed(2)}px;top:${(cr.top + oy).toFixed(2)}px;width:${w.toFixed(2)}px;height:${(cr.height || lh).toFixed(2)}px"></div>`;
                    }
                } catch (_) {}
            }
        }
        selLayerEl.innerHTML = selHtml;

        let caretHtml = '';
        for (let i = 0; i < selections.length; i++) {
            const sel = selections[i];
            if (sel.activeLine < first || sel.activeLine > last) continue;
            const node = lineNodes[sel.activeLine - first];
            if (!node) continue;
            const cr = _cedMeasureWrappedCharRect(node, Math.min(sel.activeCol, lines[sel.activeLine].length), lh);
            const secCls = i === primaryIndex ? '' : ' is-secondary';
            caretHtml += `<div class="ced-caret${secCls}" style="left:${(cr.left + ox).toFixed(2)}px;top:${(cr.top + oy).toFixed(2)}px;height:${(cr.height || lh).toFixed(2)}px"></div>`;
        }
        if (selDropTarget && selDropTarget.line >= first && selDropTarget.line <= last) {
            const dNode = lineNodes[selDropTarget.line - first];
            if (dNode) {
                const dLineLen = (lines[selDropTarget.line] || '').length;
                const dcr = _cedMeasureWrappedCharRect(dNode, Math.min(selDropTarget.col, dLineLen), lh);
                const dropCls = (selDropTarget.copy ? ' is-copy' : '')
                    + (selDropTarget.insideSrc && !selDropTarget.copy ? ' is-inside-sel' : '');
                caretHtml += `<div class="ced-drop-caret${dropCls}" style="left:${(dcr.left + ox).toFixed(2)}px;top:${(dcr.top + oy).toFixed(2)}px;height:${(dcr.height || lh).toFixed(2)}px"></div>`;
            }
        }
        caretLayerEl.innerHTML = caretHtml;
        _positionInputSink();
    }

    function _renderNow() {
        if (disposed) return;
        if (renderRaf !== null) {
            cancelAnimationFrame(renderRaf);
            renderRaf = null;
        }
        _updateGutterWidth();
        if (wordWrap) {
            _renderWrapped();
        } else {
            _renderNoWrap();
        }
    }

    function _scheduleRender() {
        if (disposed || renderRaf !== null) return;
        if (typeof requestAnimationFrame !== 'function') {
            _renderNow();
            return;
        }
        renderRaf = requestAnimationFrame(() => {
            renderRaf = null;
            _renderNow();
        });
    }

    function _scrollLineIntoView(lineIdx, charCol = 0, center = false) {
        const l = _cedClamp(lineIdx, 0, lines.length - 1);
        const vpH = viewportEl.clientHeight || 320;
        const vpW = viewportEl.clientWidth || 400;
        const lh = metrics.lineHeight;

        let lineTop;
        let lineH = lh;
        if (wordWrap) {
            _ensureWrapCache();
            lineTop = metrics.padY + wrapPrefix[l];
            lineH = wrapHeights[l];
        } else {
            lineTop = metrics.padY + l * lh;
        }

        if (center) {
            viewportEl.scrollTop = Math.max(0, Math.round(lineTop - vpH / 2 + lineH / 2));
        } else {
            const marginY = lh;
            if (lineTop < viewportEl.scrollTop + marginY) {
                viewportEl.scrollTop = Math.max(0, Math.round(lineTop - marginY));
            } else if (lineTop + lineH > viewportEl.scrollTop + vpH - marginY) {
                viewportEl.scrollTop = Math.max(0, Math.round(lineTop + lineH - vpH + marginY));
            }
        }

        if (!wordWrap) {
            const vis = _cedCharToVisCol(lines[l] || '', charCol, _CED_TAB_SIZE);
            const x = metrics.padX + vis * metrics.charWidth;
            const marginX = 36;
            if (x < viewportEl.scrollLeft + marginX) {
                viewportEl.scrollLeft = Math.max(0, Math.round(x - marginX));
            } else if (x > viewportEl.scrollLeft + vpW - marginX) {
                viewportEl.scrollLeft = Math.max(0, Math.round(x - vpW + marginX));
            }
        } else {
            viewportEl.scrollLeft = 0;
        }
    }

    function _ensurePrimaryCaretVisible() {
        const pri = selections[primaryIndex] || selections[0];
        if (!pri) return;
        _scrollLineIntoView(pri.activeLine, pri.activeCol, false);
    }

    /* ----------------------------------------------------------------------
       COORDINATE HIT TESTING & RECTANGULAR COLUMN SELECTION
       ---------------------------------------------------------------------- */

    function _hitTestClientPoint(clientX, clientY, allowVirtual = false) {
        const vpRect = viewportEl.getBoundingClientRect();
        if (wordWrap) {
            const relY = clientY - vpRect.top + viewportEl.scrollTop - metrics.padY;
            const lineNodes = linesEl.children;
            for (let i = 0; i < lineNodes.length; i++) {
                const nr = lineNodes[i].getBoundingClientRect();
                if (clientY >= nr.top && clientY <= nr.bottom) {
                    const lineIdx = Number(lineNodes[i].getAttribute('data-line'));
                    const col = _cedHitTestWrappedLine(lineNodes[i], lines[lineIdx] || '', clientX, clientY);
                    return { line: lineIdx, col, visCol: _cedCharToVisCol(lines[lineIdx] || '', col) };
                }
            }
            const estLine = _wrapLineAtY(relY);
            const col = clientY < vpRect.top ? 0 : (lines[estLine] || '').length;
            return { line: estLine, col, visCol: _cedCharToVisCol(lines[estLine] || '', col) };
        }

        const relY = clientY - vpRect.top + viewportEl.scrollTop - metrics.padY;
        const line = _cedClamp(Math.floor(relY / metrics.lineHeight), 0, lines.length - 1);
        const relX = Math.max(0, clientX - vpRect.left + viewportEl.scrollLeft - metrics.padX);
        const visCol = Math.max(0, Math.round(relX / Math.max(1, metrics.charWidth)));
        const col = _cedVisColToCharCol(lines[line], visCol, allowVirtual, _CED_TAB_SIZE);
        return { line, col, visCol };
    }

    function _applyColumnBlock(anchorLine, anchorVisCol, activeLine, activeVisCol) {
        const aLine = _cedClamp(anchorLine, 0, lines.length - 1);
        const cLine = _cedClamp(activeLine, 0, lines.length - 1);
        const aVis = Math.max(0, Math.round(anchorVisCol));
        const cVis = Math.max(0, Math.round(activeVisCol));
        const allowVirt = !wordWrap;

        let top = Math.min(aLine, cLine);
        let bot = Math.max(aLine, cLine);
        if (bot - top + 1 > _CED_MAX_COLUMN_ROWS) {
            if (cLine >= aLine) bot = top + _CED_MAX_COLUMN_ROWS - 1;
            else top = bot - _CED_MAX_COLUMN_ROWS + 1;
        }

        const list = [];
        for (let r = top; r <= bot; r++) {
            const ln = lines[r];
            list.push({
                anchorLine: r,
                anchorCol: _cedVisColToCharCol(ln, aVis, allowVirt, _CED_TAB_SIZE),
                activeLine: r,
                activeCol: _cedVisColToCharCol(ln, cVis, allowVirt, _CED_TAB_SIZE),
                desiredVisCol: cVis
            });
        }
        columnBlock = {
            anchorLine: aLine,
            anchorVisCol: aVis,
            activeLine: cLine,
            activeVisCol: cVis
        };
        selections = list;
        primaryIndex = cLine >= aLine ? (list.length - 1) : 0;
    }

    function _clearVirtualSpace() {
        columnBlock = null;
        for (let i = 0; i < selections.length; i++) {
            const s = selections[i];
            s.anchorLine = _cedClamp(s.anchorLine, 0, lines.length - 1);
            s.activeLine = _cedClamp(s.activeLine, 0, lines.length - 1);
            s.anchorCol = _cedClamp(s.anchorCol, 0, lines[s.anchorLine].length);
            s.activeCol = _cedClamp(s.activeCol, 0, lines[s.activeLine].length);
        }
    }

    /* ----------------------------------------------------------------------
       CORE ATOMIC EDIT EXECUTION
       ---------------------------------------------------------------------- */

    function _commitDocumentMutation(nextLines, nextSelections, nextPrimary, nextColumnBlock, optsArg = {}) {
        const prevLen = lines.length;
        const touchedBracket = Boolean(optsArg.forceSyntax);
        lines = nextLines.length > 0 ? nextLines : [''];
        columnBlock = nextColumnBlock ? Object.assign({}, nextColumnBlock) : null;

        const maxLineIdx = lines.length - 1;
        const clampedSelections = (Array.isArray(nextSelections) ? nextSelections : []).map((sel) => ({
            anchorLine: _cedClamp(sel.anchorLine, 0, maxLineIdx),
            anchorCol: Math.max(0, sel.anchorCol),
            activeLine: _cedClamp(sel.activeLine, 0, maxLineIdx),
            activeCol: Math.max(0, sel.activeCol),
            desiredVisCol: sel.desiredVisCol ?? null
        }));
        const norm = _cedMergeSelections(clampedSelections, nextPrimary, columnBlock !== null);
        selections = norm.selections;
        primaryIndex = norm.primaryIndex;
        editRev += 1;

        if (optsArg.quickLineIdx !== undefined && lines.length === prevLen) {
            const qi = optsArg.quickLineIdx;
            const v = _cedLineVisLen(lines[qi], _CED_TAB_SIZE);
            if (v >= maxVisCols) {
                maxVisCols = v;
                maxVisLineIdx = qi;
            } else if (qi === maxVisLineIdx) {
                _recomputeMaxVisCols();
            }
        } else {
            _recomputeMaxVisCols();
        }

        _invalidateWrapCache();
        _scheduleSyntaxContext(touchedBracket || lines.length !== prevLen);

        if (searchState.query && !optsArg.skipSearchRefresh) {
            if (searchState.inSelection) {
                searchState.scopeRanges = null;
                searchState.inSelection = false;
            }
            _recomputeSearchMatches(false);
        }

        _resetCaretBlink();
        if (!optsArg.skipScroll) {
            _ensurePrimaryCaretVisible();
        }
        _renderNow();
        _notifyCursor();
        _notifyChange(optsArg.reason || 'edit');
    }

    function _insertTextAcrossCursors(rawText, undoGroup = 'insert') {
        if (readOnly) return;
        const text = _cedNormalizeNewlines(rawText);
        if (!text) return;

        _pushUndoSnapshot(undoGroup);
        const wasColumn = columnBlock !== null && text.indexOf('\n') === -1;
        const edits = [];
        let touchedBracket = text.indexOf('[') !== -1 || text.indexOf(']') !== -1;

        for (let i = 0; i < selections.length; i++) {
            const b = _cedSelBounds(selections[i]);
            if (!touchedBracket && (lines[b.startLine].indexOf('[') !== -1 || lines[b.endLine].indexOf('[') !== -1)) {
                touchedBracket = true;
            }
            edits.push({
                startLine: b.startLine,
                startCol: b.startCol,
                endLine: b.endLine,
                endCol: b.endCol,
                text,
                padVirtual: true
            });
        }

        const { lines: nextLines, results } = _cedApplyBatchEdits(lines, edits);
        const nextSels = results.map((r) => ({
            anchorLine: r.endLine,
            anchorCol: r.endCol,
            activeLine: r.endLine,
            activeCol: r.endCol,
            desiredVisCol: null
        }));

        let nextColBlock = null;
        if (wasColumn && results.length > 0) {
            const priRes = results[primaryIndex] || results[0];
            const newVis = _cedCharToVisCol(nextLines[priRes.endLine], priRes.endCol, _CED_TAB_SIZE);
            nextColBlock = {
                anchorLine: columnBlock.anchorLine,
                anchorVisCol: newVis,
                activeLine: columnBlock.activeLine,
                activeVisCol: newVis
            };
        }

        const quickIdx = (selections.length === 1 && text.indexOf('\n') === -1 && nextLines.length === lines.length)
            ? results[0].endLine
            : undefined;

        _commitDocumentMutation(nextLines, nextSels, primaryIndex, nextColBlock, {
            forceSyntax: touchedBracket,
            quickLineIdx: quickIdx,
            reason: 'insert'
        });
    }

    function _deleteAcrossCursors(direction, byWord = false) {
        if (readOnly) return;
        const undoGroup = byWord ? null : (direction < 0 ? 'backspace' : 'delete');
        const wasColumn = columnBlock !== null;
        const edits = [];
        const virtualOnlyCursors = new Map();
        let anyActualChange = false;

        for (let i = 0; i < selections.length; i++) {
            const sel = selections[i];
            const b = _cedSelBounds(sel);
            const hasSel = b.startLine !== b.endLine || b.startCol !== b.endCol;

            if (hasSel) {
                const lnLen = lines[b.startLine].length;
                if (b.startLine === b.endLine && b.startCol >= lnLen && b.endCol >= lnLen) {
                    virtualOnlyCursors.set(i, { line: b.startLine, col: b.startCol });
                    continue;
                }
                anyActualChange = true;
                edits.push({
                    origSelIdx: i,
                    startLine: b.startLine,
                    startCol: Math.min(b.startCol, lnLen),
                    endLine: b.endLine,
                    endCol: Math.min(b.endCol, lines[b.endLine].length),
                    text: '',
                    padVirtual: false
                });
                continue;
            }

            const l = b.startLine;
            const c = b.startCol;
            const lnLen = lines[l].length;

            if (c > lnLen) {
                if (direction < 0) {
                    virtualOnlyCursors.set(i, { line: l, col: Math.max(lnLen, c - 1) });
                } else {
                    virtualOnlyCursors.set(i, { line: l, col: c });
                }
                continue;
            }

            if (direction < 0) {
                if (l === 0 && c === 0) {
                    edits.push({
                        origSelIdx: i,
                        startLine: 0,
                        startCol: 0,
                        endLine: 0,
                        endCol: 0,
                        text: '',
                        padVirtual: false
                    });
                    continue;
                }
                if (wasColumn && c === 0) {
                    virtualOnlyCursors.set(i, { line: l, col: 0 });
                    continue;
                }
                const prev = byWord
                    ? _cedStepWordLeft(lines, l, c)
                    : (c > 0 ? { line: l, col: c - 1 } : { line: l - 1, col: lines[l - 1].length });
                anyActualChange = true;
                edits.push({
                    origSelIdx: i,
                    startLine: prev.line,
                    startCol: prev.col,
                    endLine: l,
                    endCol: c,
                    text: '',
                    padVirtual: false
                });
            } else {
                if (l === lines.length - 1 && c >= lnLen) {
                    edits.push({
                        origSelIdx: i,
                        startLine: l,
                        startCol: lnLen,
                        endLine: l,
                        endCol: lnLen,
                        text: '',
                        padVirtual: false
                    });
                    continue;
                }
                if (wasColumn && c >= lnLen) {
                    virtualOnlyCursors.set(i, { line: l, col: c });
                    continue;
                }
                const next = byWord
                    ? _cedStepWordRight(lines, l, c)
                    : (c < lnLen ? { line: l, col: c + 1 } : { line: l + 1, col: 0 });
                anyActualChange = true;
                edits.push({
                    origSelIdx: i,
                    startLine: l,
                    startCol: c,
                    endLine: next.line,
                    endCol: next.col,
                    text: '',
                    padVirtual: false
                });
            }
        }

        if (!anyActualChange) {
            if (wasColumn && virtualOnlyCursors.size > 0) {
                const leftVis = Math.min(columnBlock.anchorVisCol, columnBlock.activeVisCol);
                const nextVis = (columnBlock.anchorVisCol !== columnBlock.activeVisCol)
                    ? leftVis
                    : (direction < 0 ? Math.max(0, leftVis - 1) : leftVis);
                _applyColumnBlock(columnBlock.anchorLine, nextVis, columnBlock.activeLine, nextVis);
                _resetCaretBlink();
                _ensurePrimaryCaretVisible();
                _renderNow();
                _notifyCursor();
            }
            return;
        }

        _pushUndoSnapshot(undoGroup);
        const { lines: nextLines, results } = _cedApplyBatchEdits(lines, edits);
        const nextSels = new Array(selections.length);
        let resPtr = 0;
        for (let i = 0; i < selections.length; i++) {
            const vCur = virtualOnlyCursors.get(i);
            if (vCur) {
                nextSels[i] = {
                    anchorLine: vCur.line,
                    anchorCol: vCur.col,
                    activeLine: vCur.line,
                    activeCol: vCur.col,
                    desiredVisCol: null
                };
            } else {
                const r = results[resPtr++];
                nextSels[i] = {
                    anchorLine: r.startLine,
                    anchorCol: r.startCol,
                    activeLine: r.startLine,
                    activeCol: r.startCol,
                    desiredVisCol: null
                };
            }
        }

        let nextColBlock = null;
        if (wasColumn && nextLines.length === lines.length) {
            const leftVis = Math.min(columnBlock.anchorVisCol, columnBlock.activeVisCol);
            const targetVis = (columnBlock.anchorVisCol !== columnBlock.activeVisCol)
                ? leftVis
                : (direction < 0 ? Math.max(0, leftVis - 1) : leftVis);
            nextColBlock = {
                anchorLine: columnBlock.anchorLine,
                anchorVisCol: targetVis,
                activeLine: columnBlock.activeLine,
                activeVisCol: targetVis
            };
        }

        _commitDocumentMutation(nextLines, nextSels, primaryIndex, nextColBlock, {
            reason: 'delete'
        });
    }

    function _insertNewlineAcrossCursors() {
        if (readOnly) return;
        _pushUndoSnapshot(null);
        const edits = selections.map((sel) => {
            const b = _cedSelBounds(sel);
            const ln = lines[b.startLine];
            const indent = _cedLeadingWs(ln.slice(0, Math.min(b.startCol, ln.length)));
            return {
                startLine: b.startLine,
                startCol: Math.min(b.startCol, ln.length),
                endLine: b.endLine,
                endCol: Math.min(b.endCol, lines[b.endLine].length),
                text: `\n${indent}`,
                padVirtual: false
            };
        });
        const { lines: nextLines, results } = _cedApplyBatchEdits(lines, edits);
        const nextSels = results.map((r) => ({
            anchorLine: r.endLine,
            anchorCol: r.endCol,
            activeLine: r.endLine,
            activeCol: r.endCol,
            desiredVisCol: null
        }));
        _commitDocumentMutation(nextLines, nextSels, primaryIndex, null, {
            forceSyntax: true,
            reason: 'newline'
        });
    }

    function _collectTouchedLineIndices(excludeTrailingColZero = true) {
        const set = new Set();
        for (let i = 0; i < selections.length; i++) {
            const b = _cedSelBounds(selections[i]);
            let endRow = b.endLine;
            if (excludeTrailingColZero && b.endLine > b.startLine && b.endCol === 0) {
                endRow -= 1;
            }
            for (let r = b.startLine; r <= endRow; r++) {
                set.add(r);
            }
        }
        return Array.from(set).sort((a, b) => a - b);
    }

    function _indentOrOutdent(outdent) {
        if (readOnly) return;
        const anyMultiLine = selections.some((s) => s.anchorLine !== s.activeLine);
        if (!outdent && !anyMultiLine) {
            _insertTextAcrossCursors(indentUnit, null);
            return;
        }

        const touched = _collectTouchedLineIndices(true);
        if (touched.length === 0) return;

        const nextLines = lines.slice();
        const deltas = new Map();
        let changedAny = false;

        for (let i = 0; i < touched.length; i++) {
            const r = touched[i];
            const ln = nextLines[r];
            if (!outdent) {
                nextLines[r] = indentUnit + ln;
                deltas.set(r, indentUnit.length);
                changedAny = true;
            } else {
                let removed = 0;
                if (ln.startsWith('\t')) {
                    removed = 1;
                } else {
                    while (removed < _CED_TAB_SIZE && removed < ln.length && ln[removed] === ' ') {
                        removed += 1;
                    }
                }
                if (removed > 0) {
                    nextLines[r] = ln.slice(removed);
                    deltas.set(r, -removed);
                    changedAny = true;
                }
            }
        }
        if (!changedAny) return;

        _pushUndoSnapshot(null);
        const nextSels = selections.map((sel) => {
            const dA = deltas.get(sel.anchorLine) || 0;
            const dC = deltas.get(sel.activeLine) || 0;
            return {
                anchorLine: sel.anchorLine,
                anchorCol: Math.max(0, sel.anchorCol + dA),
                activeLine: sel.activeLine,
                activeCol: Math.max(0, sel.activeCol + dC),
                desiredVisCol: null
            };
        });
        _commitDocumentMutation(nextLines, nextSels, primaryIndex, null, { reason: 'indent' });
    }

    function _pasteText(rawText) {
        if (readOnly) return;
        const norm = _cedNormalizeNewlines(rawText);
        if (norm === '' && selections.every(_cedSelIsEmpty)) return;

        const pasteLines = norm.split('\n');
        _pushUndoSnapshot(null);

        if (selections.length > 1) {
            let edits;
            if (pasteLines.length === selections.length) {
                // Distribute one pasted line per cursor/column row.
                edits = selections.map((sel, idx) => {
                    const b = _cedSelBounds(sel);
                    return {
                        startLine: b.startLine,
                        startCol: b.startCol,
                        endLine: b.endLine,
                        endCol: b.endCol,
                        text: pasteLines[idx],
                        padVirtual: true
                    };
                });
            } else if (pasteLines.length === 1) {
                // Replicate single-line paste across every cursor/row.
                edits = selections.map((sel) => {
                    const b = _cedSelBounds(sel);
                    return {
                        startLine: b.startLine,
                        startCol: b.startCol,
                        endLine: b.endLine,
                        endCol: b.endCol,
                        text: pasteLines[0],
                        padVirtual: true
                    };
                });
            } else if (columnBlock !== null) {
                // Distribute line-by-line into column rows from top anchor.
                const top = Math.min(columnBlock.anchorLine, columnBlock.activeLine);
                const leftVis = Math.min(columnBlock.anchorVisCol, columnBlock.activeVisCol);
                const rightVis = Math.max(columnBlock.anchorVisCol, columnBlock.activeVisCol);
                const targetCount = Math.max(selections.length, pasteLines.length);
                const paddedLines = lines.slice();
                while (top + targetCount > paddedLines.length) {
                    paddedLines.push('');
                }
                const colEdits = [];
                for (let k = 0; k < targetCount; k++) {
                    const r = top + k;
                    const ln = paddedLines[r];
                    const sCol = _cedVisColToCharCol(ln, leftVis, !wordWrap, _CED_TAB_SIZE);
                    const eCol = k < selections.length
                        ? _cedVisColToCharCol(ln, rightVis, !wordWrap, _CED_TAB_SIZE)
                        : sCol;
                    colEdits.push({
                        startLine: r,
                        startCol: sCol,
                        endLine: r,
                        endCol: eCol,
                        text: k < pasteLines.length ? pasteLines[k] : '',
                        padVirtual: true
                    });
                }
                const res = _cedApplyBatchEdits(paddedLines, colEdits);
                const nextSels = res.results.map((r) => ({
                    anchorLine: r.endLine,
                    anchorCol: r.endCol,
                    activeLine: r.endLine,
                    activeCol: r.endCol,
                    desiredVisCol: null
                }));
                _commitDocumentMutation(res.lines, nextSels, nextSels.length - 1, null, {
                    forceSyntax: true,
                    reason: 'paste'
                });
                return;
            } else {
                edits = selections.map((sel) => {
                    const b = _cedSelBounds(sel);
                    return {
                        startLine: b.startLine,
                        startCol: b.startCol,
                        endLine: b.endLine,
                        endCol: b.endCol,
                        text: norm,
                        padVirtual: true
                    };
                });
            }

            const { lines: nextLines, results } = _cedApplyBatchEdits(lines, edits);
            const nextSels = results.map((r) => ({
                anchorLine: r.endLine,
                anchorCol: r.endCol,
                activeLine: r.endLine,
                activeCol: r.endCol,
                desiredVisCol: null
            }));
            _commitDocumentMutation(nextLines, nextSels, primaryIndex, null, {
                forceSyntax: true,
                reason: 'paste'
            });
            return;
        }

        // Single cursor paste replaces the active selection or inserts at caret.
        const b = _cedSelBounds(selections[0]);
        const { lines: nextLines, results } = _cedApplyBatchEdits(lines, [{
            startLine: b.startLine,
            startCol: b.startCol,
            endLine: b.endLine,
            endCol: b.endCol,
            text: norm,
            padVirtual: true
        }]);
        const r = results[0];
        _commitDocumentMutation(nextLines, [{
            anchorLine: r.endLine,
            anchorCol: r.endCol,
            activeLine: r.endLine,
            activeCol: r.endCol,
            desiredVisCol: null
        }], 0, null, { forceSyntax: true, reason: 'paste' });
    }

    /* ----------------------------------------------------------------------
       CLIPBOARD EXTRACTION
       ---------------------------------------------------------------------- */

    function _extractSelectedTextForCopy() {
        const parts = [];
        for (let i = 0; i < selections.length; i++) {
            const b = _cedSelBounds(selections[i]);
            if (b.startLine === b.endLine) {
                const ln = lines[b.startLine];
                if (b.startCol === b.endCol) {
                    if (columnBlock !== null) parts.push('');
                    continue;
                }
                const slice = ln.slice(Math.min(b.startCol, ln.length), Math.min(b.endCol, ln.length));
                parts.push(slice);
            } else {
                const chunk = [lines[b.startLine].slice(Math.min(b.startCol, lines[b.startLine].length))];
                for (let r = b.startLine + 1; r < b.endLine; r++) chunk.push(lines[r]);
                chunk.push(lines[b.endLine].slice(0, Math.min(b.endCol, lines[b.endLine].length)));
                parts.push(chunk.join('\n'));
            }
        }
        return parts.join('\n');
    }

    function _writeClipboardFallback(text) {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try {
                const p = navigator.clipboard.writeText(text);
                if (p && typeof p.catch === 'function') p.catch(() => {});
            } catch (_) {}
        }
    }

    /* ----------------------------------------------------------------------
       CURSOR NAVIGATION
       ---------------------------------------------------------------------- */

    function _moveCursors(key, shiftKey, ctrlKey, altKey) {
        _breakUndoCoalesce();

        // Alt + Shift + Arrows build or adjust a rectangular column block with virtual space.
        if (altKey && shiftKey && !ctrlKey && (key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight')) {
            if (!columnBlock) {
                const pri = selections[primaryIndex] || selections[0];
                const aVis = _cedCharToVisCol(lines[pri.anchorLine] || '', pri.anchorCol, _CED_TAB_SIZE);
                const cVis = _cedCharToVisCol(lines[pri.activeLine] || '', pri.activeCol, _CED_TAB_SIZE);
                columnBlock = {
                    anchorLine: pri.anchorLine,
                    anchorVisCol: aVis,
                    activeLine: pri.activeLine,
                    activeVisCol: cVis
                };
            }
            let nextLine = columnBlock.activeLine;
            let nextVis = columnBlock.activeVisCol;
            if (key === 'ArrowUp') nextLine = Math.max(0, nextLine - 1);
            else if (key === 'ArrowDown') nextLine = Math.min(lines.length - 1, nextLine + 1);
            else if (key === 'ArrowLeft') nextVis = Math.max(0, nextVis - 1);
            else if (key === 'ArrowRight') nextVis += 1;

            _applyColumnBlock(columnBlock.anchorLine, columnBlock.anchorVisCol, nextLine, nextVis);
            _resetCaretBlink();
            _ensurePrimaryCaretVisible();
            _renderNow();
            _notifyCursor();
            return;
        }

        // Ctrl + Up/Down scrolls the viewport by one line without moving carets.
        if (ctrlKey && !shiftKey && !altKey && (key === 'ArrowUp' || key === 'ArrowDown')) {
            viewportEl.scrollTop = Math.max(0, viewportEl.scrollTop + (key === 'ArrowDown' ? metrics.lineHeight : -metrics.lineHeight));
            _scheduleRender();
            return;
        }

        _clearVirtualSpace();

        if (ctrlKey && (key === 'Home' || key === 'End')) {
            const targetLine = key === 'Home' ? 0 : lines.length - 1;
            const targetCol = key === 'Home' ? 0 : lines[targetLine].length;
            const pri = selections[primaryIndex] || selections[0];
            selections = [{
                anchorLine: shiftKey ? pri.anchorLine : targetLine,
                anchorCol: shiftKey ? pri.anchorCol : targetCol,
                activeLine: targetLine,
                activeCol: targetCol,
                desiredVisCol: null
            }];
            primaryIndex = 0;
            _resetCaretBlink();
            _ensurePrimaryCaretVisible();
            _renderNow();
            _notifyCursor();
            return;
        }

        const pageRows = Math.max(1, Math.floor((viewportEl.clientHeight || 320) / metrics.lineHeight) - 1);
        const nextList = selections.map((sel) => {
            const b = _cedSelBounds(sel);
            const hasSel = b.startLine !== b.endLine || b.startCol !== b.endCol;
            let nLine = sel.activeLine;
            let nCol = Math.min(sel.activeCol, lines[nLine].length);
            let nextDesired = null;

            if (key === 'ArrowLeft') {
                if (!shiftKey && hasSel) {
                    nLine = b.startLine;
                    nCol = b.startCol;
                } else if (ctrlKey) {
                    const p = _cedStepWordLeft(lines, nLine, nCol);
                    nLine = p.line;
                    nCol = p.col;
                } else if (nCol > 0) {
                    nCol -= 1;
                } else if (nLine > 0) {
                    nLine -= 1;
                    nCol = lines[nLine].length;
                }
            } else if (key === 'ArrowRight') {
                if (!shiftKey && hasSel) {
                    nLine = b.endLine;
                    nCol = b.endCol;
                } else if (ctrlKey) {
                    const p = _cedStepWordRight(lines, nLine, nCol);
                    nLine = p.line;
                    nCol = p.col;
                } else if (nCol < lines[nLine].length) {
                    nCol += 1;
                } else if (nLine < lines.length - 1) {
                    nLine += 1;
                    nCol = 0;
                }
            } else if (key === 'ArrowUp' || key === 'ArrowDown' || key === 'PageUp' || key === 'PageDown') {
                const refLine = (!shiftKey && hasSel) ? (key === 'ArrowUp' || key === 'PageUp' ? b.startLine : b.endLine) : nLine;
                const refCol = (!shiftKey && hasSel) ? (key === 'ArrowUp' || key === 'PageUp' ? b.startCol : b.endCol) : nCol;
                const curVis = sel.desiredVisCol !== null ? sel.desiredVisCol : _cedCharToVisCol(lines[refLine], refCol, _CED_TAB_SIZE);
                const step = key === 'ArrowUp' ? -1 : (key === 'ArrowDown' ? 1 : (key === 'PageUp' ? -pageRows : pageRows));
                nLine = _cedClamp(refLine + step, 0, lines.length - 1);
                nCol = _cedVisColToCharCol(lines[nLine], curVis, false, _CED_TAB_SIZE);
                nextDesired = curVis;
            } else if (key === 'Home') {
                const firstNonWs = _cedFirstNonWsCol(lines[nLine]);
                nCol = (nCol === firstNonWs || firstNonWs === lines[nLine].length) ? 0 : firstNonWs;
            } else if (key === 'End') {
                nCol = lines[nLine].length;
            }

            return {
                anchorLine: shiftKey ? sel.anchorLine : nLine,
                anchorCol: shiftKey ? sel.anchorCol : nCol,
                activeLine: nLine,
                activeCol: nCol,
                desiredVisCol: nextDesired
            };
        });

        const merged = _cedMergeSelections(nextList, primaryIndex, false);
        selections = merged.selections;
        primaryIndex = merged.primaryIndex;
        _resetCaretBlink();
        _ensurePrimaryCaretVisible();
        _renderNow();
        _notifyCursor();
    }

    /* ----------------------------------------------------------------------
       NOTEPAD++ MULTI-CURSOR & LINE COMMANDS
       ---------------------------------------------------------------------- */

    function selectNextOccurrence() {
        const pri = selections[primaryIndex] || selections[0];
        if (!pri) return false;
        _clearVirtualSpace();
        _breakUndoCoalesce();

        if (_cedSelIsEmpty(pri)) {
            const wr = _cedWordRangeAt(lines[pri.activeLine], pri.activeCol);
            if (wr.end <= wr.start) return false;
            selections[primaryIndex] = {
                anchorLine: pri.activeLine,
                anchorCol: wr.start,
                activeLine: pri.activeLine,
                activeCol: wr.end,
                desiredVisCol: null
            };
            const merged = _cedMergeSelections(selections, primaryIndex, false);
            selections = merged.selections;
            primaryIndex = merged.primaryIndex;
            _ensurePrimaryCaretVisible();
            _renderNow();
            _notifyCursor();
            return true;
        }

        const pb = _cedSelBounds(pri);
        const offsets = _cedBuildLineOffsets(lines);
        const fullText = lines.join('\n');
        const pStart = _cedPosToOffset(offsets, lines, pb.startLine, pb.startCol);
        const pEnd = _cedPosToOffset(offsets, lines, pb.endLine, pb.endCol);
        const needle = fullText.slice(pStart, pEnd);
        if (!needle) return false;

        const existingKeys = new Set();
        for (let i = 0; i < selections.length; i++) {
            const b = _cedSelBounds(selections[i]);
            existingKeys.add(`${_cedPosToOffset(offsets, lines, b.startLine, b.startCol)}:${_cedPosToOffset(offsets, lines, b.endLine, b.endCol)}`);
        }

        let searchFrom = pEnd;
        let wrapped = false;
        let foundOff = -1;
        while (true) {
            const idx = fullText.indexOf(needle, searchFrom);
            if (idx === -1) {
                if (wrapped) break;
                wrapped = true;
                searchFrom = 0;
                continue;
            }
            if (wrapped && idx >= pStart) break;
            const key = `${idx}:${idx + needle.length}`;
            if (!existingKeys.has(key)) {
                foundOff = idx;
                break;
            }
            searchFrom = idx + Math.max(1, needle.length);
        }

        if (foundOff === -1) return false;
        const sPos = _cedOffsetToPos(offsets, lines, foundOff);
        const ePos = _cedOffsetToPos(offsets, lines, foundOff + needle.length);
        selections.push({
            anchorLine: sPos.line,
            anchorCol: sPos.col,
            activeLine: ePos.line,
            activeCol: ePos.col,
            desiredVisCol: null
        });
        const merged = _cedMergeSelections(selections, selections.length - 1, false);
        selections = merged.selections;
        primaryIndex = merged.primaryIndex;
        _resetCaretBlink();
        _ensurePrimaryCaretVisible();
        _renderNow();
        _notifyCursor();
        return true;
    }

    function transformCase(caseMode) {
        if (readOnly) return false;
        const anyNonEmpty = selections.some((s) => !_cedSelIsEmpty(s));
        const edits = [];
        let changedAny = false;

        const rawSpans = [];
        for (let i = 0; i < selections.length; i++) {
            const sel = selections[i];
            const b = _cedSelBounds(sel);
            let sLine = b.startLine;
            let sCol = Math.min(b.startCol, lines[sLine].length);
            let eLine = b.endLine;
            let eCol = Math.min(b.endCol, lines[eLine].length);

            if (!anyNonEmpty) {
                const wr = _cedWordRangeAt(lines[sLine], sCol);
                sCol = wr.start;
                eCol = wr.end;
            }
            if (sLine === eLine && sCol === eCol) continue;
            rawSpans.push({
                startLine: sLine,
                startCol: sCol,
                endLine: eLine,
                endCol: eCol,
                reversed: b.reversed,
                hadSelection: anyNonEmpty
            });
        }

        // Merge identical or overlapping expanded word ranges so multi-cursors inside one word transform once
        rawSpans.sort((a, b) =>
            (a.startLine - b.startLine) || (a.startCol - b.startCol) ||
            (a.endLine - b.endLine) || (a.endCol - b.endCol)
        );
        const mergedSpans = [];
        for (let i = 0; i < rawSpans.length; i++) {
            const cur = rawSpans[i];
            const prev = mergedSpans.length > 0 ? mergedSpans[mergedSpans.length - 1] : null;
            const overlaps = prev && (
                cur.startLine < prev.endLine ||
                (cur.startLine === prev.endLine && cur.startCol <= prev.endCol)
            );
            if (overlaps) {
                if (cur.endLine > prev.endLine || (cur.endLine === prev.endLine && cur.endCol > prev.endCol)) {
                    prev.endLine = cur.endLine;
                    prev.endCol = cur.endCol;
                }
            } else {
                mergedSpans.push(cur);
            }
        }

        for (let i = 0; i < mergedSpans.length; i++) {
            const sp = mergedSpans[i];
            const sLine = sp.startLine;
            const sCol = sp.startCol;
            const eLine = sp.endLine;
            const eCol = sp.endCol;
            let orig;
            if (sLine === eLine) {
                orig = lines[sLine].slice(sCol, eCol);
            } else {
                const parts = [lines[sLine].slice(sCol)];
                for (let r = sLine + 1; r < eLine; r++) parts.push(lines[r]);
                parts.push(lines[eLine].slice(0, eCol));
                orig = parts.join('\n');
            }
            const next = transformTextCase(orig, caseMode);
            if (next !== orig) changedAny = true;
            edits.push({
                startLine: sLine,
                startCol: sCol,
                endLine: eLine,
                endCol: eCol,
                text: next,
                reversed: sp.reversed,
                hadSelection: sp.hadSelection
            });
        }

        if (!changedAny || edits.length === 0) return false;
        _pushUndoSnapshot(null);
        const { lines: nextLines, results } = _cedApplyBatchEdits(lines, edits);
        const nextSels = results.map((r, i) => {
            if (!edits[i].hadSelection) {
                return { anchorLine: r.endLine, anchorCol: r.endCol, activeLine: r.endLine, activeCol: r.endCol, desiredVisCol: null };
            }
            return edits[i].reversed
                ? { anchorLine: r.endLine, anchorCol: r.endCol, activeLine: r.startLine, activeCol: r.startCol, desiredVisCol: null }
                : { anchorLine: r.startLine, anchorCol: r.startCol, activeLine: r.endLine, activeCol: r.endCol, desiredVisCol: null };
        });
        _commitDocumentMutation(nextLines, nextSels, Math.min(primaryIndex, nextSels.length - 1), null, {
            forceSyntax: true,
            reason: 'case'
        });
        return true;
    }

    function toggleLineComment(prefix = ';') {
        if (readOnly) return false;
        const pfx = typeof prefix === 'string' && prefix.length > 0 ? prefix : ';';
        const touched = _collectTouchedLineIndices(true);
        if (touched.length === 0) return false;

        const nonBlank = touched.filter((r) => lines[r].trim().length > 0);
        const targetRows = nonBlank.length > 0 ? nonBlank : touched;
        const allCommented = targetRows.every((r) => lines[r].trimStart().startsWith(pfx));

        const nextLines = lines.slice();
        const shiftInfo = new Map();
        for (let i = 0; i < targetRows.length; i++) {
            const r = targetRows[i];
            const ln = nextLines[r];
            const indentEnd = _cedFirstNonWsCol(ln);
            if (allCommented) {
                if (ln.slice(indentEnd, indentEnd + pfx.length) === pfx) {
                    const extraSpace = ln[indentEnd + pfx.length] === ' ' ? 1 : 0;
                    const rem = pfx.length + extraSpace;
                    nextLines[r] = ln.slice(0, indentEnd) + ln.slice(indentEnd + rem);
                    shiftInfo.set(r, { at: indentEnd, delta: -rem });
                }
            } else {
                nextLines[r] = ln.slice(0, indentEnd) + pfx + ln.slice(indentEnd);
                shiftInfo.set(r, { at: indentEnd, delta: pfx.length });
            }
        }

        _pushUndoSnapshot(null);
        const nextSels = selections.map((sel) => {
            const adj = (row, col) => {
                const info = shiftInfo.get(row);
                if (!info) return Math.min(col, nextLines[row].length);
                if (col < info.at) return col;
                return _cedClamp(col + info.delta, info.at, nextLines[row].length);
            };
            return {
                anchorLine: sel.anchorLine,
                anchorCol: adj(sel.anchorLine, sel.anchorCol),
                activeLine: sel.activeLine,
                activeCol: adj(sel.activeLine, sel.activeCol),
                desiredVisCol: null
            };
        });
        _commitDocumentMutation(nextLines, nextSels, primaryIndex, null, {
            forceSyntax: true,
            reason: 'comment'
        });
        return true;
    }

    function duplicateSelectionOrLines() {
        if (readOnly) return false;
        const anyNonEmpty = selections.some((s) => !_cedSelIsEmpty(s));
        _pushUndoSnapshot(null);

        if (anyNonEmpty) {
            const edits = selections.map((sel) => {
                const b = _cedSelBounds(sel);
                if (b.startLine === b.endLine && b.startCol === b.endCol) {
                    const ln = lines[b.startLine];
                    return {
                        startLine: b.startLine,
                        startCol: ln.length,
                        endLine: b.startLine,
                        endCol: ln.length,
                        text: `\n${ln}`,
                        wasLine: true,
                        origCol: Math.min(b.startCol, ln.length)
                    };
                }
                let text;
                if (b.startLine === b.endLine) {
                    const ln = lines[b.startLine];
                    text = ln.slice(Math.min(b.startCol, ln.length), Math.min(b.endCol, ln.length));
                } else {
                    const parts = [lines[b.startLine].slice(Math.min(b.startCol, lines[b.startLine].length))];
                    for (let r = b.startLine + 1; r < b.endLine; r++) parts.push(lines[r]);
                    parts.push(lines[b.endLine].slice(0, Math.min(b.endCol, lines[b.endLine].length)));
                    text = parts.join('\n');
                }
                const endCol = Math.min(b.endCol, lines[b.endLine].length);
                return {
                    startLine: b.endLine,
                    startCol: endCol,
                    endLine: b.endLine,
                    endCol,
                    text,
                    wasLine: false
                };
            });
            const { lines: nextLines, results } = _cedApplyBatchEdits(lines, edits);
            const nextSels = results.map((r, i) => (
                edits[i].wasLine
                    ? { anchorLine: r.endLine, anchorCol: edits[i].origCol, activeLine: r.endLine, activeCol: edits[i].origCol, desiredVisCol: null }
                    : { anchorLine: r.startLine, anchorCol: r.startCol, activeLine: r.endLine, activeCol: r.endCol, desiredVisCol: null }
            ));
            _commitDocumentMutation(nextLines, nextSels, primaryIndex, null, {
                forceSyntax: true,
                reason: 'duplicate'
            });
            return true;
        }

        const touched = _collectTouchedLineIndices(true);
        const dupSet = new Set(touched);
        const nextLines = [];
        const lineShift = new Int32Array(lines.length);
        let inserted = 0;
        for (let r = 0; r < lines.length; r++) {
            nextLines.push(lines[r]);
            if (dupSet.has(r)) {
                nextLines.push(lines[r]);
                inserted += 1;
            }
            lineShift[r] = inserted;
        }
        const nextSels = selections.map((sel) => {
            const nl = sel.activeLine + lineShift[sel.activeLine];
            const nc = Math.min(sel.activeCol, nextLines[nl].length);
            return { anchorLine: nl, anchorCol: nc, activeLine: nl, activeCol: nc, desiredVisCol: null };
        });
        _commitDocumentMutation(nextLines, nextSels, primaryIndex, null, {
            forceSyntax: true,
            reason: 'duplicate'
        });
        return true;
    }

    function moveSelectedLines(delta) {
        if (readOnly) return false;
        const dir = delta < 0 ? -1 : 1;
        const touched = _collectTouchedLineIndices(true);
        if (touched.length === 0) return false;

        // Group contiguous line indices into blocks.
        const blocks = [];
        let start = touched[0];
        let prev = touched[0];
        for (let i = 1; i < touched.length; i++) {
            if (touched[i] === prev + 1) {
                prev = touched[i];
            } else {
                blocks.push([start, prev]);
                start = touched[i];
                prev = touched[i];
            }
        }
        blocks.push([start, prev]);

        const nextLines = lines.slice();
        const movedSet = new Set();
        let movedAny = false;

        if (dir < 0) {
            for (let i = 0; i < blocks.length; i++) {
                const [bStart, bEnd] = blocks[i];
                if (bStart <= 0 || movedSet.has(bStart - 1)) continue;
                const above = nextLines[bStart - 1];
                for (let r = bStart; r <= bEnd; r++) {
                    nextLines[r - 1] = nextLines[r];
                    movedSet.add(r);
                }
                nextLines[bEnd] = above;
                movedAny = true;
            }
        } else {
            for (let i = blocks.length - 1; i >= 0; i--) {
                const [bStart, bEnd] = blocks[i];
                if (bEnd >= nextLines.length - 1 || movedSet.has(bEnd + 1)) continue;
                const below = nextLines[bEnd + 1];
                for (let r = bEnd; r >= bStart; r--) {
                    nextLines[r + 1] = nextLines[r];
                    movedSet.add(r);
                }
                nextLines[bStart] = below;
                movedAny = true;
            }
        }

        if (!movedAny) return false;
        _pushUndoSnapshot(null);
        const lastLineIdx = nextLines.length - 1;
        const nextSels = selections.map((sel) => {
            const b = _cedSelBounds(sel);
            const hasTrailingZero = b.endLine > b.startLine && b.endCol === 0 && movedSet.has(b.endLine - 1);
            const shiftStartLine = movedSet.has(b.startLine) ? b.startLine + dir : b.startLine;
            let shiftEndLine = movedSet.has(b.endLine) ? b.endLine + dir : b.endLine;
            let shiftEndCol = b.endCol;
            if (hasTrailingZero) {
                const candidate = b.endLine + dir;
                if (candidate > lastLineIdx) {
                    shiftEndLine = lastLineIdx;
                    shiftEndCol = nextLines[lastLineIdx].length;
                } else {
                    shiftEndLine = Math.max(0, candidate);
                    shiftEndCol = 0;
                }
            }
            if (b.reversed) {
                return {
                    anchorLine: shiftEndLine,
                    anchorCol: shiftEndCol,
                    activeLine: shiftStartLine,
                    activeCol: b.startCol,
                    desiredVisCol: null
                };
            }
            return {
                anchorLine: shiftStartLine,
                anchorCol: b.startCol,
                activeLine: shiftEndLine,
                activeCol: shiftEndCol,
                desiredVisCol: null
            };
        });
        _commitDocumentMutation(nextLines, nextSels, primaryIndex, null, {
            forceSyntax: true,
            reason: 'moveLines'
        });
        return true;
    }

    function deleteSelectedLines() {
        if (readOnly) return false;
        const touched = _collectTouchedLineIndices(true);
        if (touched.length === 0) return false;

        _pushUndoSnapshot(null);
        const delSet = new Set(touched);
        const nextLines = [];
        const newLineForOld = new Int32Array(lines.length);
        for (let r = 0; r < lines.length; r++) {
            newLineForOld[r] = nextLines.length;
            if (!delSet.has(r)) {
                nextLines.push(lines[r]);
            }
        }
        if (nextLines.length === 0) nextLines.push('');

        const nextSels = selections.map((sel) => {
            const nl = _cedClamp(newLineForOld[sel.activeLine], 0, nextLines.length - 1);
            const nc = _cedClamp(sel.activeCol, 0, nextLines[nl].length);
            return { anchorLine: nl, anchorCol: nc, activeLine: nl, activeCol: nc, desiredVisCol: null };
        });
        _commitDocumentMutation(nextLines, nextSels, primaryIndex, null, {
            forceSyntax: true,
            reason: 'deleteLines'
        });
        return true;
    }

    function _getLineRangeForTransform() {
        const touched = _collectTouchedLineIndices(true);
        if (touched.length > 1) {
            return { start: touched[0], end: touched[touched.length - 1], wholeDoc: false };
        }
        return { start: 0, end: lines.length - 1, wholeDoc: true };
    }

    function sortLines(dir = 'asc') {
        if (readOnly) return false;
        const desc = String(dir || '').toLowerCase() === 'desc';
        const { start, end } = _getLineRangeForTransform();
        if (end <= start) return false;

        const slice = lines.slice(start, end + 1);
        const sorted = slice.slice().sort((a, b) => {
            const al = a.toLowerCase();
            const bl = b.toLowerCase();
            const cmp = al < bl ? -1 : (al > bl ? 1 : (a < b ? -1 : (a > b ? 1 : 0)));
            return desc ? -cmp : cmp;
        });

        let same = true;
        for (let i = 0; i < slice.length; i++) {
            if (slice[i] !== sorted[i]) { same = false; break; }
        }
        if (same) return false;

        _pushUndoSnapshot(null);
        const nextLines = lines.slice();
        for (let i = 0; i < sorted.length; i++) {
            nextLines[start + i] = sorted[i];
        }
        const nextSels = [{
            anchorLine: start,
            anchorCol: 0,
            activeLine: end,
            activeCol: nextLines[end].length,
            desiredVisCol: null
        }];
        _commitDocumentMutation(nextLines, nextSels, 0, null, {
            forceSyntax: true,
            reason: 'sort'
        });
        return true;
    }

    function dedupeLines() {
        if (readOnly) return false;
        const { start, end } = _getLineRangeForTransform();
        if (end <= start) return false;

        const seen = new Set();
        const unique = [];
        for (let r = start; r <= end; r++) {
            const ln = lines[r];
            if (!seen.has(ln)) {
                seen.add(ln);
                unique.push(ln);
            }
        }
        if (unique.length === end - start + 1) return false;

        _pushUndoSnapshot(null);
        const nextLines = lines.slice(0, start).concat(unique, lines.slice(end + 1));
        const nextEnd = start + unique.length - 1;
        _commitDocumentMutation(nextLines, [{
            anchorLine: start,
            anchorCol: 0,
            activeLine: nextEnd,
            activeCol: nextLines[nextEnd].length,
            desiredVisCol: null
        }], 0, null, { forceSyntax: true, reason: 'dedupe' });
        return true;
    }

    function trimTrailingWhitespace() {
        if (readOnly) return false;
        const hasSel = selections.some((s) => !_cedSelIsEmpty(s));
        const targetRows = hasSel
            ? _collectTouchedLineIndices(true)
            : null;
        const nextLines = lines.slice();
        let changedAny = false;

        if (targetRows) {
            for (let i = 0; i < targetRows.length; i++) {
                const r = targetRows[i];
                const trimmed = nextLines[r].replace(/[ \t]+$/, '');
                if (trimmed !== nextLines[r]) {
                    nextLines[r] = trimmed;
                    changedAny = true;
                }
            }
        } else {
            for (let r = 0; r < nextLines.length; r++) {
                const trimmed = nextLines[r].replace(/[ \t]+$/, '');
                if (trimmed !== nextLines[r]) {
                    nextLines[r] = trimmed;
                    changedAny = true;
                }
            }
        }
        if (!changedAny) return false;

        _pushUndoSnapshot(null);
        const nextSels = selections.map((sel) => ({
            anchorLine: sel.anchorLine,
            anchorCol: Math.min(sel.anchorCol, nextLines[sel.anchorLine].length),
            activeLine: sel.activeLine,
            activeCol: Math.min(sel.activeCol, nextLines[sel.activeLine].length),
            desiredVisCol: null
        }));
        _commitDocumentMutation(nextLines, nextSels, primaryIndex, null, { reason: 'trim' });
        return true;
    }

    /* ----------------------------------------------------------------------
       DOM EVENT HANDLERS (MOUSE, KEYBOARD, IME, CLIPBOARD, SCROLL)
       ---------------------------------------------------------------------- */

    function _stopAutoScroll() {
        if (autoScrollRaf !== null) {
            cancelAnimationFrame(autoScrollRaf);
            autoScrollRaf = null;
        }
    }

    function _focusSink() {
        if (disposed) return;
        try {
            sinkEl.focus({ preventScroll: true });
        } catch (_) {
            try { sinkEl.focus(); } catch (_) {}
        }
    }

    function _sliceDocumentRange(sLine, sCol, eLine, eCol) {
        const sl = _cedClamp(sLine, 0, lines.length - 1);
        const el = _cedClamp(eLine, sl, lines.length - 1);
        const sc = _cedClamp(sCol, 0, lines[sl].length);
        const ec = _cedClamp(eCol, 0, lines[el].length);
        if (sl === el) return lines[sl].slice(sc, ec);
        const parts = [lines[sl].slice(sc)];
        for (let r = sl + 1; r < el; r++) parts.push(lines[r]);
        parts.push(lines[el].slice(0, ec));
        return parts.join('\n');
    }

    function _isClientPointOverSelection(clientX, clientY, hit, bounds) {
        const cmpStart = _cedComparePos(hit.line, hit.col, bounds.startLine, bounds.startCol);
        const cmpEnd = _cedComparePos(hit.line, hit.col, bounds.endLine, bounds.endCol);
        if (cmpStart < 0 || cmpEnd > 0) return false;
        const rectNodes = selLayerEl ? selLayerEl.children : null;
        if (rectNodes && rectNodes.length > 0) {
            for (let i = 0; i < rectNodes.length; i++) {
                const rr = rectNodes[i].getBoundingClientRect();
                if (clientX >= rr.left - 1 && clientX <= rr.right + 1 && clientY >= rr.top && clientY <= rr.bottom) {
                    return true;
                }
            }
            return false;
        }
        return cmpStart > 0 && cmpEnd < 0;
    }

    function _commitSelectionDragDrop(srcBounds, dropLine, dropCol, isCopy) {
        if (readOnly || disposed) return false;
        const maxLineIdx = lines.length - 1;
        const sLine = _cedClamp(srcBounds.startLine, 0, maxLineIdx);
        const eLine = _cedClamp(srcBounds.endLine, sLine, maxLineIdx);
        const sCol = _cedClamp(srcBounds.startCol, 0, lines[sLine].length);
        const eCol = _cedClamp(srcBounds.endCol, 0, lines[eLine].length);
        const dLine = _cedClamp(dropLine, 0, maxLineIdx);
        const dCol = _cedClamp(dropCol, 0, lines[dLine].length);

        const insideSrc = _cedComparePos(dLine, dCol, sLine, sCol) >= 0
            && _cedComparePos(dLine, dCol, eLine, eCol) <= 0;
        if (!isCopy && insideSrc) return false;

        const draggedText = _sliceDocumentRange(sLine, sCol, eLine, eCol);
        if (!draggedText) return false;

        const touchedBracket = draggedText.indexOf('[') !== -1
            || draggedText.indexOf(']') !== -1
            || lines[sLine].indexOf('[') !== -1
            || lines[eLine].indexOf('[') !== -1
            || lines[dLine].indexOf('[') !== -1;

        _breakUndoCoalesce();
        _pushUndoSnapshot('dragdrop');

        let nextLines;
        let insRes;
        if (isCopy) {
            const applied = _cedApplyBatchEdits(lines, [{
                startLine: dLine,
                startCol: dCol,
                endLine: dLine,
                endCol: dCol,
                text: draggedText,
                padVirtual: false
            }]);
            nextLines = applied.lines;
            insRes = applied.results[0];
        } else {
            const applied = _cedApplyBatchEdits(lines, [
                {
                    startLine: sLine,
                    startCol: sCol,
                    endLine: eLine,
                    endCol: eCol,
                    text: '',
                    padVirtual: false
                },
                {
                    startLine: dLine,
                    startCol: dCol,
                    endLine: dLine,
                    endCol: dCol,
                    text: draggedText,
                    padVirtual: false
                }
            ]);
            nextLines = applied.lines;
            insRes = applied.results[1];
        }

        if (!insRes) return false;
        const nextSel = {
            anchorLine: insRes.startLine,
            anchorCol: insRes.startCol,
            activeLine: insRes.endLine,
            activeCol: insRes.endCol,
            desiredVisCol: null
        };
        _commitDocumentMutation(nextLines, [nextSel], 0, null, {
            forceSyntax: touchedBracket,
            reason: isCopy ? 'drag-copy' : 'drag-move'
        });
        _breakUndoCoalesce();
        return true;
    }

    function _beginPendingSelectionDrag(e, hit, srcBounds, startedWithCtrl) {
        const startX = e.clientX;
        const startY = e.clientY;
        const dragThresholdSq = 16; // 4px Euclidean movement threshold
        let lastClientX = startX;
        let lastClientY = startY;
        let isDragging = false;
        let isCopy = Boolean(startedWithCtrl);
        let finished = false;

        const syncDragClasses = () => {
            rootEl.classList.toggle('is-dragging-sel', isDragging);
            rootEl.classList.toggle('is-dragging-copy', isDragging && isCopy);
        };

        const updateDropTarget = (cx, cy) => {
            if (disposed || !isDragging) return;
            const pt = _hitTestClientPoint(cx, cy, false);
            const insideSrc = _cedComparePos(pt.line, pt.col, srcBounds.startLine, srcBounds.startCol) >= 0
                && _cedComparePos(pt.line, pt.col, srcBounds.endLine, srcBounds.endCol) <= 0;
            const changed = !selDropTarget
                || selDropTarget.line !== pt.line
                || selDropTarget.col !== pt.col
                || selDropTarget.copy !== isCopy
                || selDropTarget.insideSrc !== insideSrc;
            selDropTarget = { line: pt.line, col: pt.col, copy: isCopy, insideSrc };
            syncDragClasses();
            if (changed) {
                _renderNow();
            }
        };

        const tickDragScroll = () => {
            autoScrollRaf = null;
            if (disposed || finished || !isDragging) return;
            const r = viewportEl.getBoundingClientRect();
            let dx = 0;
            let dy = 0;
            const edge = 24;
            if (lastClientY < r.top + edge) dy = -Math.max(4, Math.round((r.top + edge - lastClientY) * 0.6));
            else if (lastClientY > r.bottom - edge) dy = Math.max(4, Math.round((lastClientY - (r.bottom - edge)) * 0.6));
            if (!wordWrap) {
                if (lastClientX < r.left + edge) dx = -Math.max(4, Math.round((r.left + edge - lastClientX) * 0.6));
                else if (lastClientX > r.right - edge) dx = Math.max(4, Math.round((lastClientX - (r.right - edge)) * 0.6));
            }
            if (dx !== 0 || dy !== 0) {
                const prevTop = viewportEl.scrollTop;
                const prevLeft = viewportEl.scrollLeft;
                viewportEl.scrollTop = Math.max(0, prevTop + dy);
                viewportEl.scrollLeft = Math.max(0, prevLeft + dx);
                if (viewportEl.scrollTop !== prevTop || viewportEl.scrollLeft !== prevLeft) {
                    updateDropTarget(lastClientX, lastClientY);
                }
                autoScrollRaf = requestAnimationFrame(tickDragScroll);
            }
        };

        const cleanupListeners = () => {
            _stopAutoScroll();
            isDragging = false;
            selDropTarget = null;
            syncDragClasses();
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            document.removeEventListener('keydown', onKeyChange, true);
            document.removeEventListener('keyup', onKeyChange, true);
            window.removeEventListener('blur', onCancel);
            if (activeDragCleanup === onCancel) {
                activeDragCleanup = null;
            }
        };

        const onCancel = () => {
            if (finished) return;
            finished = true;
            const hadIndicator = Boolean(selDropTarget || isDragging);
            cleanupListeners();
            if (hadIndicator && !disposed) {
                _renderNow();
            }
        };

        const onKeyChange = (kev) => {
            if (finished || disposed) return;
            if (kev.type === 'keydown' && kev.key === 'Escape') {
                if (isDragging) {
                    kev.preventDefault();
                    kev.stopPropagation();
                }
                onCancel();
                return;
            }
            if (isDragging) {
                const nextCopy = Boolean(kev.ctrlKey || kev.metaKey);
                if (nextCopy !== isCopy) {
                    isCopy = nextCopy;
                    updateDropTarget(lastClientX, lastClientY);
                }
            }
        };

        const onMove = (ev) => {
            if (finished || disposed) return;
            lastClientX = ev.clientX;
            lastClientY = ev.clientY;
            isCopy = Boolean(ev.ctrlKey || ev.metaKey);
            if (!isDragging) {
                const ddx = lastClientX - startX;
                const ddy = lastClientY - startY;
                if ((ddx * ddx + ddy * ddy) < dragThresholdSq) return;
                isDragging = true;
            }
            updateDropTarget(lastClientX, lastClientY);
            if (autoScrollRaf === null) {
                const r = viewportEl.getBoundingClientRect();
                if (lastClientY < r.top + 24 || lastClientY > r.bottom - 24 || (!wordWrap && (lastClientX < r.left + 24 || lastClientX > r.right - 24))) {
                    autoScrollRaf = requestAnimationFrame(tickDragScroll);
                }
            }
        };

        const onUp = (ev) => {
            if (finished) return;
            finished = true;
            const wasDragging = isDragging;
            const finalCopy = Boolean(ev && (ev.ctrlKey || ev.metaKey));
            const finalTarget = selDropTarget ? { line: selDropTarget.line, col: selDropTarget.col } : null;
            cleanupListeners();
            if (disposed) return;

            if (wasDragging && finalTarget) {
                const committed = _commitSelectionDragDrop(srcBounds, finalTarget.line, finalTarget.col, finalCopy);
                if (!committed) {
                    _renderNow();
                }
            } else if (startedWithCtrl) {
                _clearVirtualSpace();
                const combined = _cedCloneSelections(selections).concat([{
                    anchorLine: hit.line,
                    anchorCol: hit.col,
                    activeLine: hit.line,
                    activeCol: hit.col,
                    desiredVisCol: null
                }]);
                const m = _cedMergeSelections(combined, combined.length - 1, false);
                selections = m.selections;
                primaryIndex = m.primaryIndex;
                _resetCaretBlink();
                _renderNow();
                _notifyCursor();
            } else {
                columnBlock = null;
                selections = [{
                    anchorLine: hit.line,
                    anchorCol: hit.col,
                    activeLine: hit.line,
                    activeCol: hit.col,
                    desiredVisCol: null
                }];
                primaryIndex = 0;
                _resetCaretBlink();
                _renderNow();
                _notifyCursor();
            }
            _focusSink();
        };

        if (activeDragCleanup) activeDragCleanup();
        activeDragCleanup = onCancel;
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
        document.addEventListener('keydown', onKeyChange, true);
        document.addEventListener('keyup', onKeyChange, true);
        window.addEventListener('blur', onCancel);
    }

    function _onViewportMouseDown(e) {
        if (disposed) return;
        if (e.button === 2) {
            // Right-click preserves existing selection if cursor lies inside it; otherwise moves caret.
            _focusSink();
            const pt = _hitTestClientPoint(e.clientX, e.clientY, false);
            const inside = selections.some((sel) => {
                const b = _cedSelBounds(sel);
                return _cedComparePos(pt.line, pt.col, b.startLine, b.startCol) >= 0
                    && _cedComparePos(pt.line, pt.col, b.endLine, b.endCol) <= 0
                    && !_cedSelIsEmpty(sel);
            });
            if (!inside) {
                columnBlock = null;
                selections = [{ anchorLine: pt.line, anchorCol: pt.col, activeLine: pt.line, activeCol: pt.col, desiredVisCol: null }];
                primaryIndex = 0;
                _renderNow();
                _notifyCursor();
            }
            return;
        }
        if (e.button !== 0) return;

        e.preventDefault();
        _focusSink();
        _breakUndoCoalesce();

        const isAltColumn = e.altKey && !e.ctrlKey;
        const isCtrlAdd = (e.ctrlKey || e.metaKey) && !e.altKey;
        const clickCount = e.detail || 1;
        const hit = _hitTestClientPoint(e.clientX, e.clientY, isAltColumn && !wordWrap);

        // Pending drag-and-drop when left-clicking inside an active non-empty primary selection.
        if (!readOnly && !isAltColumn && !e.shiftKey && clickCount === 1 && columnBlock === null && selections.length === 1) {
            const priSel = selections[primaryIndex] || selections[0];
            if (priSel && !_cedSelIsEmpty(priSel)) {
                const priBounds = _cedSelBounds(priSel);
                if (_isClientPointOverSelection(e.clientX, e.clientY, hit, priBounds)) {
                    _beginPendingSelectionDrag(e, hit, priBounds, isCtrlAdd);
                    return;
                }
            }
        }

        let dragMode = 'char';
        let baseSelections = [];
        let anchorWord = null;
        let anchorLine = hit.line;
        let anchorCol = hit.col;
        let anchorVisCol = hit.visCol;

        if (isAltColumn) {
            dragMode = 'column';
            inColumnDrag = true;
            _syncColumnModeClass();
            if (e.shiftKey && columnBlock) {
                anchorLine = columnBlock.anchorLine;
                anchorVisCol = columnBlock.anchorVisCol;
            } else if (e.shiftKey && selections[primaryIndex]) {
                const pri = selections[primaryIndex];
                anchorLine = pri.anchorLine;
                anchorVisCol = _cedCharToVisCol(lines[pri.anchorLine], pri.anchorCol, _CED_TAB_SIZE);
            }
            _applyColumnBlock(anchorLine, anchorVisCol, hit.line, hit.visCol);
        } else if (clickCount >= 3) {
            dragMode = 'line';
            columnBlock = null;
            const hasNext = hit.line < lines.length - 1;
            const lineSel = {
                anchorLine: hit.line,
                anchorCol: 0,
                activeLine: hasNext ? hit.line + 1 : hit.line,
                activeCol: hasNext ? 0 : lines[hit.line].length,
                desiredVisCol: null
            };
            if (isCtrlAdd) {
                baseSelections = _cedCloneSelections(selections);
                selections = baseSelections.concat([lineSel]);
                primaryIndex = selections.length - 1;
            } else {
                selections = [lineSel];
                primaryIndex = 0;
            }
        } else if (clickCount === 2) {
            dragMode = 'word';
            columnBlock = null;
            const wr = _cedWordRangeAt(lines[hit.line], hit.col);
            anchorWord = { line: hit.line, start: wr.start, end: wr.end };
            const wordSel = {
                anchorLine: hit.line,
                anchorCol: wr.start,
                activeLine: hit.line,
                activeCol: wr.end,
                desiredVisCol: null
            };
            if (isCtrlAdd) {
                baseSelections = _cedCloneSelections(selections);
                selections = baseSelections.concat([wordSel]);
                primaryIndex = selections.length - 1;
            } else {
                selections = [wordSel];
                primaryIndex = 0;
            }
        } else if (isCtrlAdd) {
            _clearVirtualSpace();
            // Clicking directly on an existing caret when multiple exist removes it.
            const dupIdx = selections.findIndex((s) => _cedSelIsEmpty(s) && s.activeLine === hit.line && s.activeCol === hit.col);
            if (dupIdx !== -1 && selections.length > 1) {
                selections.splice(dupIdx, 1);
                primaryIndex = _cedClamp(primaryIndex >= dupIdx ? primaryIndex - 1 : primaryIndex, 0, selections.length - 1);
                _resetCaretBlink();
                _renderNow();
                _notifyCursor();
                return;
            }
            baseSelections = _cedCloneSelections(selections);
            selections = baseSelections.concat([{
                anchorLine: hit.line,
                anchorCol: hit.col,
                activeLine: hit.line,
                activeCol: hit.col,
                desiredVisCol: null
            }]);
            primaryIndex = selections.length - 1;
        } else if (e.shiftKey) {
            _clearVirtualSpace();
            const pri = selections[primaryIndex] || selections[0];
            anchorLine = pri.anchorLine;
            anchorCol = pri.anchorCol;
            selections = [{
                anchorLine,
                anchorCol,
                activeLine: hit.line,
                activeCol: hit.col,
                desiredVisCol: null
            }];
            primaryIndex = 0;
        } else {
            columnBlock = null;
            selections = [{
                anchorLine: hit.line,
                anchorCol: hit.col,
                activeLine: hit.line,
                activeCol: hit.col,
                desiredVisCol: null
            }];
            primaryIndex = 0;
        }

        _resetCaretBlink();
        _renderNow();
        _notifyCursor();

        let lastClientX = e.clientX;
        let lastClientY = e.clientY;

        const updateDrag = (cx, cy) => {
            if (disposed) return;
            const cur = _hitTestClientPoint(cx, cy, dragMode === 'column' && !wordWrap);
            if (dragMode === 'column') {
                _applyColumnBlock(anchorLine, anchorVisCol, cur.line, cur.visCol);
            } else if (dragMode === 'word' && anchorWord) {
                const wr = _cedWordRangeAt(lines[cur.line], cur.col);
                let sel;
                if (_cedComparePos(cur.line, wr.start, anchorWord.line, anchorWord.start) < 0) {
                    sel = { anchorLine: anchorWord.line, anchorCol: anchorWord.end, activeLine: cur.line, activeCol: wr.start, desiredVisCol: null };
                } else {
                    sel = { anchorLine: anchorWord.line, anchorCol: anchorWord.start, activeLine: cur.line, activeCol: wr.end, desiredVisCol: null };
                }
                const combined = isCtrlAdd ? baseSelections.concat([sel]) : [sel];
                const m = _cedMergeSelections(combined, combined.length - 1, false);
                selections = m.selections;
                primaryIndex = m.primaryIndex;
            } else if (dragMode === 'line') {
                let sel;
                if (cur.line < anchorLine) {
                    const hasAfter = anchorLine < lines.length - 1;
                    sel = {
                        anchorLine: hasAfter ? anchorLine + 1 : anchorLine,
                        anchorCol: hasAfter ? 0 : lines[anchorLine].length,
                        activeLine: cur.line,
                        activeCol: 0,
                        desiredVisCol: null
                    };
                } else {
                    const hasAfter = cur.line < lines.length - 1;
                    sel = {
                        anchorLine: anchorLine,
                        anchorCol: 0,
                        activeLine: hasAfter ? cur.line + 1 : cur.line,
                        activeCol: hasAfter ? 0 : lines[cur.line].length,
                        desiredVisCol: null
                    };
                }
                const combined = isCtrlAdd ? baseSelections.concat([sel]) : [sel];
                const m = _cedMergeSelections(combined, combined.length - 1, false);
                selections = m.selections;
                primaryIndex = m.primaryIndex;
            } else {
                const activeSel = {
                    anchorLine,
                    anchorCol,
                    activeLine: cur.line,
                    activeCol: cur.col,
                    desiredVisCol: null
                };
                const combined = isCtrlAdd ? baseSelections.concat([activeSel]) : [activeSel];
                const m = _cedMergeSelections(combined, combined.length - 1, false);
                selections = m.selections;
                primaryIndex = m.primaryIndex;
            }
            _renderNow();
            _notifyCursor();
        };

        const tickAutoScroll = () => {
            autoScrollRaf = null;
            if (disposed || !activeDragCleanup) return;
            const r = viewportEl.getBoundingClientRect();
            let dx = 0;
            let dy = 0;
            const edge = 24;
            if (lastClientY < r.top + edge) dy = -Math.max(4, Math.round((r.top + edge - lastClientY) * 0.6));
            else if (lastClientY > r.bottom - edge) dy = Math.max(4, Math.round((lastClientY - (r.bottom - edge)) * 0.6));
            if (!wordWrap) {
                if (lastClientX < r.left + edge) dx = -Math.max(4, Math.round((r.left + edge - lastClientX) * 0.6));
                else if (lastClientX > r.right - edge) dx = Math.max(4, Math.round((lastClientX - (r.right - edge)) * 0.6));
            }
            if (dx !== 0 || dy !== 0) {
                const prevTop = viewportEl.scrollTop;
                const prevLeft = viewportEl.scrollLeft;
                viewportEl.scrollTop = Math.max(0, prevTop + dy);
                viewportEl.scrollLeft = Math.max(0, prevLeft + dx);
                if (viewportEl.scrollTop !== prevTop || viewportEl.scrollLeft !== prevLeft) {
                    updateDrag(lastClientX, lastClientY);
                }
                autoScrollRaf = requestAnimationFrame(tickAutoScroll);
            }
        };

        const onMove = (ev) => {
            lastClientX = ev.clientX;
            lastClientY = ev.clientY;
            updateDrag(lastClientX, lastClientY);
            if (autoScrollRaf === null) {
                const r = viewportEl.getBoundingClientRect();
                if (lastClientY < r.top + 24 || lastClientY > r.bottom - 24 || (!wordWrap && (lastClientX < r.left + 24 || lastClientX > r.right - 24))) {
                    autoScrollRaf = requestAnimationFrame(tickAutoScroll);
                }
            }
        };

        const onUp = () => {
            _stopAutoScroll();
            inColumnDrag = false;
            _syncColumnModeClass();
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            window.removeEventListener('blur', onUp);
            activeDragCleanup = null;
            _focusSink();
        };

        if (activeDragCleanup) activeDragCleanup();
        activeDragCleanup = onUp;
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
        window.addEventListener('blur', onUp);
    }

    function _onGutterMouseDown(e) {
        if (disposed || e.button !== 0) return;
        const rowEl = e.target && e.target.closest ? e.target.closest('.ced-gutter-row') : null;
        if (!rowEl) return;
        e.preventDefault();
        _focusSink();
        _breakUndoCoalesce();
        columnBlock = null;

        const startLine = _cedClamp(Number(rowEl.getAttribute('data-line')), 0, lines.length - 1);
        const selectLineSpan = (curLine) => {
            const top = Math.min(startLine, curLine);
            const bot = Math.max(startLine, curLine);
            const hasNext = bot < lines.length - 1;
            selections = [{
                anchorLine: top,
                anchorCol: 0,
                activeLine: hasNext ? bot + 1 : bot,
                activeCol: hasNext ? 0 : lines[bot].length,
                desiredVisCol: null
            }];
            primaryIndex = 0;
            _renderNow();
            _notifyCursor();
        };
        selectLineSpan(startLine);

        const onMove = (ev) => {
            const pt = _hitTestClientPoint(ev.clientX, ev.clientY, false);
            selectLineSpan(pt.line);
        };
        const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            window.removeEventListener('blur', onUp);
            activeDragCleanup = null;
        };
        if (activeDragCleanup) activeDragCleanup();
        activeDragCleanup = onUp;
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
        window.addEventListener('blur', onUp);
    }

    function _onKeyDown(e) {
        if (disposed || isComposing || e.isComposing || e.keyCode === 229) return;

        const ctrl = e.ctrlKey || e.metaKey;
        const shift = e.shiftKey;
        const alt = e.altKey;
        const key = e.key;
        const low = key.length === 1 ? key.toLowerCase() : key;

        if (key === 'Alt') {
            altHeld = true;
            _syncColumnModeClass();
            return;
        }

        // Let AltGr (Ctrl+Alt on Windows European keyboards) insert characters natively.
        if (ctrl && alt) return;

        if (key === 'Escape') {
            if (selections.length > 1 || columnBlock !== null) {
                e.preventDefault();
                e.stopPropagation();
                const pri = selections[primaryIndex] || selections[0];
                const l = _cedClamp(pri.activeLine, 0, lines.length - 1);
                const c = _cedClamp(pri.activeCol, 0, lines[l].length);
                columnBlock = null;
                selections = [{ anchorLine: l, anchorCol: c, activeLine: l, activeCol: c, desiredVisCol: null }];
                primaryIndex = 0;
                _resetCaretBlink();
                _renderNow();
                _notifyCursor();
            }
            return;
        }

        if (ctrl && !alt) {
            if (low === 'c' || low === 'x' || low === 'v') {
                // Stop propagation so global explorer handlers do not intercept clipboard events.
                e.stopPropagation();
                return;
            }
            if (low === 's') {
                e.preventDefault();
                e.stopPropagation();
                if (typeof opts.onRequestSave === 'function') opts.onRequestSave();
                return;
            }
            if (low === 'f') {
                e.preventDefault();
                e.stopPropagation();
                if (typeof opts.onRequestFind === 'function') opts.onRequestFind(false);
                return;
            }
            if (low === 'h') {
                e.preventDefault();
                e.stopPropagation();
                if (typeof opts.onRequestFind === 'function') opts.onRequestFind(true);
                return;
            }
            if (e.key === '0' || e.code === 'Numpad0') {
                e.preventDefault();
                e.stopPropagation();
                _applyZoomPct(100);
                return;
            }
            if (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd') {
                e.preventDefault();
                e.stopPropagation();
                _applyZoomPct(zoomPct + 10);
                return;
            }
            if (e.key === '-' || e.code === 'NumpadSubtract') {
                e.preventDefault();
                e.stopPropagation();
                _applyZoomPct(zoomPct - 10);
                return;
            }
            if (low === 'g') {
                e.preventDefault();
                e.stopPropagation();
                if (typeof opts.onRequestGoToLine === 'function') opts.onRequestGoToLine();
                return;
            }
            if (low === 'a') {
                e.preventDefault();
                e.stopPropagation();
                editorApi.selectAll();
                return;
            }
            if (low === 'z') {
                e.preventDefault();
                e.stopPropagation();
                if (shift) editorApi.redo();
                else editorApi.undo();
                return;
            }
            if (low === 'y') {
                e.preventDefault();
                e.stopPropagation();
                editorApi.redo();
                return;
            }
            if (low === 'd') {
                e.preventDefault();
                e.stopPropagation();
                if (shift) duplicateSelectionOrLines();
                else selectNextOccurrence();
                return;
            }
            if (low === 'q') {
                e.preventDefault();
                e.stopPropagation();
                toggleLineComment(';');
                return;
            }
            if (low === 'k' && shift) {
                e.preventDefault();
                e.stopPropagation();
                deleteSelectedLines();
                return;
            }
            if (low === 'u') {
                e.preventDefault();
                e.stopPropagation();
                transformCase(shift ? 'upper' : 'lower');
                return;
            }
            if (shift && (key === 'ArrowUp' || key === 'ArrowDown')) {
                e.preventDefault();
                e.stopPropagation();
                moveSelectedLines(key === 'ArrowUp' ? -1 : 1);
                return;
            }
            if (key === 'Backspace') {
                e.preventDefault();
                e.stopPropagation();
                _deleteAcrossCursors(-1, true);
                return;
            }
            if (key === 'Delete') {
                e.preventDefault();
                e.stopPropagation();
                _deleteAcrossCursors(1, true);
                return;
            }
        }

        if (alt && !ctrl && low === 'u') {
            e.preventDefault();
            e.stopPropagation();
            transformCase(shift ? 'sentence' : 'title');
            return;
        }

        if (key === 'F3' && !ctrl && !alt && searchState.query) {
            e.preventDefault();
            e.stopPropagation();
            if (shift) editorApi.findPrev();
            else editorApi.findNext();
            return;
        }

        if (
            key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown' ||
            key === 'Home' || key === 'End' || key === 'PageUp' || key === 'PageDown'
        ) {
            e.preventDefault();
            e.stopPropagation();
            _moveCursors(key, shift, ctrl, alt);
            return;
        }

        if (key === 'Backspace' && !alt) {
            e.preventDefault();
            e.stopPropagation();
            _deleteAcrossCursors(-1, false);
            return;
        }
        if (key === 'Delete' && !alt) {
            e.preventDefault();
            e.stopPropagation();
            _deleteAcrossCursors(1, false);
            return;
        }
        if (key === 'Enter' && !ctrl && !alt) {
            e.preventDefault();
            e.stopPropagation();
            _insertNewlineAcrossCursors();
            return;
        }
        if (key === 'Tab' && !ctrl && !alt) {
            e.preventDefault();
            e.stopPropagation();
            _indentOrOutdent(shift);
            return;
        }
        if (key === ' ') {
            // Stop propagation so docked media viewers do not hijack Space playback toggle.
            e.stopPropagation();
        }
    }

    function _onKeyUp(e) {
        if (e.key === 'Alt') {
            altHeld = false;
            _syncColumnModeClass();
            e.preventDefault();
        }
    }

    function _onSinkInput() {
        if (disposed || isComposing) return;
        const val = sinkEl.value;
        sinkEl.value = '';
        if (!val || readOnly) return;
        const isWhitespaceBreak = val.length === 1 && (val === ' ' || val === '\t');
        _insertTextAcrossCursors(val, isWhitespaceBreak ? null : 'insert');
    }

    function _onCompositionStart() {
        isComposing = true;
    }

    function _onCompositionEnd(e) {
        isComposing = false;
        const committed = (e && typeof e.data === 'string' ? e.data : '') || sinkEl.value;
        sinkEl.value = '';
        if (committed && !readOnly) {
            _insertTextAcrossCursors(committed, null);
        }
    }

    function _onCopy(e) {
        if (disposed) return;
        const text = _extractSelectedTextForCopy();
        if (!text && selections.every(_cedSelIsEmpty)) {
            e.preventDefault();
            return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (e.clipboardData && typeof e.clipboardData.setData === 'function') {
            e.clipboardData.setData('text/plain', text);
        } else {
            _writeClipboardFallback(text);
        }
    }

    function _onCut(e) {
        if (disposed) return;
        e.preventDefault();
        e.stopPropagation();
        const text = _extractSelectedTextForCopy();
        if (text || !selections.every(_cedSelIsEmpty)) {
            if (e.clipboardData && typeof e.clipboardData.setData === 'function') {
                e.clipboardData.setData('text/plain', text);
            } else {
                _writeClipboardFallback(text);
            }
            if (!readOnly) {
                _deleteAcrossCursors(-1, false);
            }
        }
    }

    function _onPaste(e) {
        if (disposed) return;
        e.preventDefault();
        e.stopPropagation();
        if (readOnly) return;
        const pasted = (e.clipboardData && typeof e.clipboardData.getData === 'function')
            ? e.clipboardData.getData('text/plain')
            : '';
        if (pasted !== '') {
            _pasteText(pasted);
        }
    }

    function _onFocus() {
        rootEl.classList.add('is-focused');
        _resetCaretBlink();
    }

    function _onBlur() {
        altHeld = false;
        _syncColumnModeClass();
        rootEl.classList.remove('is-focused', 'is-typing');
        _breakUndoCoalesce();
    }

    function _onScroll() {
        gutterEl.scrollTop = viewportEl.scrollTop;
        _scheduleRender();
    }

    function _onWheel(e) {
        if (e.ctrlKey && !e.altKey) {
            e.preventDefault();
            e.stopPropagation();
            if (e.deltaY !== 0) {
                _applyZoomPct(zoomPct + (e.deltaY < 0 ? 10 : -10));
            }
            return;
        }
        if (mode !== 'docked' || e.shiftKey) return;
        const maxTop = viewportEl.scrollHeight - viewportEl.clientHeight;
        if (maxTop <= 0) return;
        const atTop = viewportEl.scrollTop <= 0 && e.deltaY < 0;
        const atBottom = viewportEl.scrollTop >= maxTop - 1 && e.deltaY > 0;
        if (!atTop && !atBottom) {
            e.stopPropagation();
        }
    }

    viewportEl.addEventListener('mousedown', _onViewportMouseDown);
    viewportEl.addEventListener('scroll', _onScroll, { passive: true });
    viewportEl.addEventListener('wheel', _onWheel, { passive: false });
    gutterEl.addEventListener('mousedown', _onGutterMouseDown);
    sinkEl.addEventListener('keydown', _onKeyDown);
    sinkEl.addEventListener('keyup', _onKeyUp);
    sinkEl.addEventListener('input', _onSinkInput);
    sinkEl.addEventListener('compositionstart', _onCompositionStart);
    sinkEl.addEventListener('compositionend', _onCompositionEnd);
    sinkEl.addEventListener('copy', _onCopy);
    sinkEl.addEventListener('cut', _onCut);
    sinkEl.addEventListener('paste', _onPaste);
    sinkEl.addEventListener('focus', _onFocus);
    sinkEl.addEventListener('blur', _onBlur);

    if (typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(() => {
            if (disposed) return;
            _measureMetrics();
            if (wordWrap) _invalidateWrapCache();
            _scheduleRender();
        });
        resizeObserver.observe(viewportEl);
    }

    /* ----------------------------------------------------------------------
       PUBLIC EDITOR API
       ---------------------------------------------------------------------- */

    const editorApi = {
        getZoom() {
            return zoomPct;
        },

        setZoom(nextPct) {
            return _applyZoomPct(nextPct);
        },

        stepZoom(delta) {
            return _applyZoomPct(zoomPct + (Number(delta) || 0));
        },

        resetZoom() {
            return _applyZoomPct(100);
        },

        getText() {
            return lines.join('\n');
        },

        setText(nextText, { resetHistory = false, markClean = false } = {}) {
            lines = _cedSplitLines(nextText || '');
            if (lines.length === 0) lines = [''];
            indentUnit = _cedDetectIndentUnit(lines);
            columnBlock = null;
            selections = [{ anchorLine: 0, anchorCol: 0, activeLine: 0, activeCol: 0, desiredVisCol: null }];
            primaryIndex = 0;

            if (resetHistory) {
                undoStack = [];
                redoStack = [];
                undoTotalBytes = 0;
                _breakUndoCoalesce();
            }
            editRev += 1;
            if (markClean) {
                cleanRev = editRev;
                cleanChars = _cedTotalChars(lines);
                cleanSnapshot = cleanChars <= 1024 * 1024 ? lines.join('\n') : null;
            }
            _recomputeMaxVisCols();
            _invalidateWrapCache();
            _rebuildSyntaxContext(true);
            if (searchState.query) {
                searchState.scopeRanges = null;
                searchState.inSelection = false;
                _recomputeSearchMatches(true);
            }
            _renderNow();
            _notifyCursor();
            _notifyDirtyIfChanged(true);
        },

        markClean() {
            _breakUndoCoalesce();
            cleanRev = editRev;
            cleanChars = _cedTotalChars(lines);
            cleanSnapshot = cleanChars <= 1024 * 1024 ? lines.join('\n') : null;
            _notifyDirtyIfChanged(false);
        },

        isDirty() {
            return _computeIsDirty();
        },

        canUndo() {
            return undoStack.length > 0;
        },

        canRedo() {
            return redoStack.length > 0;
        },

        undo() {
            if (readOnly || undoStack.length === 0) return false;
            const prev = undoStack.pop();
            undoTotalBytes = Math.max(0, undoTotalBytes - prev.bytes);
            redoStack.push({
                lines: lines.slice(),
                selections: _cedCloneSelections(selections),
                primaryIndex,
                columnBlock: columnBlock ? Object.assign({}, columnBlock) : null,
                rev: editRev,
                bytes: prev.bytes
            });
            _restoreSnapshot(prev);
            return true;
        },

        redo() {
            if (readOnly || redoStack.length === 0) return false;
            const next = redoStack.pop();
            const snap = {
                lines: lines.slice(),
                selections: _cedCloneSelections(selections),
                primaryIndex,
                columnBlock: columnBlock ? Object.assign({}, columnBlock) : null,
                rev: editRev,
                bytes: next.bytes
            };
            undoStack.push(snap);
            undoTotalBytes += snap.bytes;
            _trimUndoBudget();
            _restoreSnapshot(next);
            return true;
        },

        getHistoryState() {
            return {
                canUndo: undoStack.length > 0,
                canRedo: redoStack.length > 0,
                undoDepth: undoStack.length,
                redoDepth: redoStack.length,
                editRev,
                cleanRev,
                dirty: _computeIsDirty()
            };
        },

        exportDraftState() {
            return {
                text: lines.join('\n'),
                editRev,
                cleanRev,
                cleanChars,
                cleanSnapshot,
                selections: _cedCloneSelections(selections),
                primaryIndex,
                columnBlock: columnBlock ? Object.assign({}, columnBlock) : null,
                scrollTop: viewportEl.scrollTop,
                scrollLeft: viewportEl.scrollLeft,
                undoStack: undoStack.map((s) => ({
                    lines: s.lines.slice(),
                    selections: _cedCloneSelections(s.selections),
                    primaryIndex: s.primaryIndex,
                    columnBlock: s.columnBlock ? Object.assign({}, s.columnBlock) : null,
                    rev: s.rev,
                    bytes: s.bytes
                })),
                redoStack: redoStack.map((s) => ({
                    lines: s.lines.slice(),
                    selections: _cedCloneSelections(s.selections),
                    primaryIndex: s.primaryIndex,
                    columnBlock: s.columnBlock ? Object.assign({}, s.columnBlock) : null,
                    rev: s.rev,
                    bytes: s.bytes
                })),
                undoTotalBytes,
                readOnly,
                wordWrap,
                useIniSyntax,
                zoomPct,
                dirty: _computeIsDirty()
            };
        },

        importDraftState(draft) {
            if (!draft || typeof draft !== 'object') return;
            lines = _cedSplitLines(draft.text || '');
            if (lines.length === 0) lines = [''];
            indentUnit = _cedDetectIndentUnit(lines);
            editRev = Number.isFinite(Number(draft.editRev)) ? Number(draft.editRev) : 0;
            cleanRev = Number.isFinite(Number(draft.cleanRev)) ? Number(draft.cleanRev) : editRev;
            cleanChars = Number.isFinite(Number(draft.cleanChars)) ? Number(draft.cleanChars) : _cedTotalChars(lines);
            cleanSnapshot = typeof draft.cleanSnapshot === 'string' ? draft.cleanSnapshot : null;

            selections = Array.isArray(draft.selections) && draft.selections.length > 0
                ? _cedCloneSelections(draft.selections).map((s) => {
                    const aL = _cedClamp(s.anchorLine, 0, lines.length - 1);
                    const cL = _cedClamp(s.activeLine, 0, lines.length - 1);
                    return {
                        anchorLine: aL,
                        anchorCol: Math.max(0, s.anchorCol),
                        activeLine: cL,
                        activeCol: Math.max(0, s.activeCol),
                        desiredVisCol: s.desiredVisCol ?? null
                    };
                })
                : [{ anchorLine: 0, anchorCol: 0, activeLine: 0, activeCol: 0, desiredVisCol: null }];
            primaryIndex = _cedClamp(Number(draft.primaryIndex) || 0, 0, selections.length - 1);
            columnBlock = draft.columnBlock ? Object.assign({}, draft.columnBlock) : null;

            undoStack = Array.isArray(draft.undoStack)
                ? draft.undoStack.map((s) => ({
                    lines: s.lines.slice(),
                    selections: _cedCloneSelections(s.selections),
                    primaryIndex: s.primaryIndex,
                    columnBlock: s.columnBlock ? Object.assign({}, s.columnBlock) : null,
                    rev: s.rev,
                    bytes: Number(s.bytes) || 256
                }))
                : [];
            redoStack = Array.isArray(draft.redoStack)
                ? draft.redoStack.map((s) => ({
                    lines: s.lines.slice(),
                    selections: _cedCloneSelections(s.selections),
                    primaryIndex: s.primaryIndex,
                    columnBlock: s.columnBlock ? Object.assign({}, s.columnBlock) : null,
                    rev: s.rev,
                    bytes: Number(s.bytes) || 256
                }))
                : [];
            undoTotalBytes = undoStack.reduce((sum, s) => sum + s.bytes, 0);
            _breakUndoCoalesce();

            if (typeof draft.readOnly === 'boolean') {
                readOnly = draft.readOnly;
                sinkEl.readOnly = readOnly;
                rootEl.classList.toggle('is-readonly', readOnly);
            }
            if (typeof draft.wordWrap === 'boolean') {
                wordWrap = draft.wordWrap;
                rootEl.classList.toggle('is-wrap', wordWrap);
            }
            if (typeof draft.useIniSyntax === 'boolean') {
                useIniSyntax = draft.useIniSyntax;
            }

            _recomputeMaxVisCols();
            _invalidateWrapCache();
            _rebuildSyntaxContext(true);
            if (searchState.query) {
                _recomputeSearchMatches(false);
            }
            _renderNow();
            if (Number.isFinite(Number(draft.scrollTop))) {
                viewportEl.scrollTop = Math.max(0, Number(draft.scrollTop));
            }
            if (Number.isFinite(Number(draft.scrollLeft)) && !wordWrap) {
                viewportEl.scrollLeft = Math.max(0, Number(draft.scrollLeft));
            }
            _renderNow();
            _notifyCursor();
            _notifyDirtyIfChanged(true);
        },

        setReadOnly(flag) {
            readOnly = Boolean(flag);
            sinkEl.readOnly = readOnly;
            rootEl.classList.toggle('is-readonly', readOnly);
        },

        setWordWrap(flag) {
            const next = Boolean(flag);
            if (next === wordWrap) return;
            wordWrap = next;
            rootEl.classList.toggle('is-wrap', wordWrap);
            if (wordWrap && columnBlock !== null) {
                _clearVirtualSpace();
            }
            _syncColumnModeClass();
            _invalidateWrapCache();
            _renderNow();
            _ensurePrimaryCaretVisible();
            _renderNow();
            _notifyCursor();
        },

        setUseIniSyntax(flag) {
            const next = Boolean(flag);
            if (next === useIniSyntax) return;
            useIniSyntax = next;
            _rebuildSyntaxContext(true);
            _renderNow();
        },

        getSections() {
            return sections.slice();
        },

        getLineCount() {
            return lines.length;
        },

        getLines() {
            return lines.slice();
        },

        isNearBottom(thresholdPx = 52) {
            const maxScroll = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight);
            return (maxScroll - viewportEl.scrollTop) <= thresholdPx;
        },

        scrollToBottom() {
            if (disposed) return;
            _measureMetrics();
            const maxScroll = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight);
            viewportEl.scrollTop = maxScroll;
            gutterEl.scrollTop = maxScroll;
            _renderNow();
        },

        getScrollPosition() {
            return {
                scrollTop: viewportEl.scrollTop,
                scrollLeft: viewportEl.scrollLeft
            };
        },

        setScrollPosition(scrollTop, scrollLeft) {
            if (disposed) return;
            const maxY = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight);
            if (Number.isFinite(Number(scrollTop))) {
                const y = _cedClamp(Number(scrollTop), 0, maxY);
                viewportEl.scrollTop = y;
                gutterEl.scrollTop = y;
            }
            if (!wordWrap && Number.isFinite(Number(scrollLeft))) {
                const maxX = Math.max(0, viewportEl.scrollWidth - viewportEl.clientWidth);
                viewportEl.scrollLeft = _cedClamp(Number(scrollLeft), 0, maxX);
            }
            _renderNow();
        },

        getCursorInfo() {
            return _getCursorInfoSnapshot();
        },

        goToLine(line1Based, col1Based = 1) {
            const l = _cedClamp((Math.trunc(Number(line1Based)) || 1) - 1, 0, lines.length - 1);
            const c = _cedClamp((Math.trunc(Number(col1Based)) || 1) - 1, 0, lines[l].length);
            columnBlock = null;
            selections = [{ anchorLine: l, anchorCol: c, activeLine: l, activeCol: c, desiredVisCol: null }];
            primaryIndex = 0;
            _breakUndoCoalesce();
            _scrollLineIntoView(l, c, true);
            _resetCaretBlink();
            _renderNow();
            _notifyCursor();
        },

        focus() {
            _focusSink();
        },

        refreshLayout() {
            if (disposed) return;
            _measureMetrics();
            if (wordWrap) _invalidateWrapCache();
            _renderNow();
        },

        setSearch({
            query = '',
            regex = false,
            caseSensitive = false,
            wholeWord = false,
            inSelection = false
        } = {}) {
            const prevInSel = searchState.inSelection;
            searchState.query = String(query || '');
            searchState.regex = Boolean(regex);
            searchState.caseSensitive = Boolean(caseSensitive);
            searchState.wholeWord = Boolean(wholeWord);
            searchState.inSelection = Boolean(inSelection);
            if (searchState.inSelection) {
                if (!prevInSel || !searchState.scopeRanges || searchState.scopeRanges.length === 0) {
                    searchState.scopeRanges = _captureSelectionScopeRanges();
                }
            } else {
                searchState.scopeRanges = null;
            }
            const res = _recomputeSearchMatches(true);
            _renderNow();
            return res;
        },

        findNext() {
            if (!searchState.matches.length) {
                return { total: 0, activeIndex: -1 };
            }
            const pri = selections[primaryIndex] || selections[0];
            const pb = _cedSelBounds(pri);
            const cur = searchState.matches[searchState.activeIndex];
            const alreadyOnActive = cur
                && pb.startLine === cur.startLine && pb.startCol === cur.startCol
                && pb.endLine === cur.endLine && pb.endCol === cur.endCol;
            const nextIdx = alreadyOnActive ? (searchState.activeIndex + 1) : searchState.activeIndex;
            return _selectSearchMatch(nextIdx);
        },

        findPrev() {
            if (!searchState.matches.length) {
                return { total: 0, activeIndex: -1 };
            }
            return _selectSearchMatch(searchState.activeIndex - 1);
        },

        replaceCurrent(replacement = '') {
            if (readOnly || !searchState.query || searchState.matches.length === 0) {
                return { replaced: 0, total: searchState.matches.length, activeIndex: searchState.activeIndex };
            }
            const idx = _cedClamp(searchState.activeIndex, 0, searchState.matches.length - 1);
            const m = searchState.matches[idx];
            const rawRepl = String(replacement ?? '');
            const fullText = searchState.regex ? lines.join('\n') : '';
            const replText = searchState.regex
                ? _cedExpandRegexReplacement(rawRepl, m.matchArr || [''], fullText, m.startOffset)
                : rawRepl;

            const deltaBytes = _cedNormalizeNewlines(replText).length - (m.endOffset - m.startOffset);
            const isNonEmptyMatch = m.endOffset > m.startOffset;
            const savedScopes = searchState.inSelection && searchState.scopeRanges
                ? searchState.scopeRanges.map((r) => {
                    const startAfterMatch = isNonEmptyMatch
                        ? r.startOffset >= m.endOffset
                        : r.startOffset > m.endOffset;
                    const nextStart = startAfterMatch ? Math.max(0, r.startOffset + deltaBytes) : r.startOffset;
                    const nextEnd = r.endOffset >= m.endOffset
                        ? Math.max(nextStart, r.endOffset + deltaBytes)
                        : Math.max(nextStart, r.endOffset);
                    return { startOffset: nextStart, endOffset: nextEnd };
                })
                : null;

            _pushUndoSnapshot(null);
            const { lines: nextLines, results } = _cedApplyBatchEdits(lines, [{
                startLine: m.startLine,
                startCol: m.startCol,
                endLine: m.endLine,
                endCol: m.endCol,
                text: replText,
                padVirtual: false
            }]);
            const r = results[0];
            _commitDocumentMutation(nextLines, [{
                anchorLine: r.endLine,
                anchorCol: r.endCol,
                activeLine: r.endLine,
                activeCol: r.endCol,
                desiredVisCol: null
            }], 0, null, {
                forceSyntax: true,
                skipSearchRefresh: true,
                skipScroll: true,
                reason: 'replace'
            });

            if (savedScopes) {
                searchState.scopeRanges = savedScopes;
            }
            const info = _recomputeSearchMatches(true);
            if (info.total > 0) {
                _selectSearchMatch(info.activeIndex);
            } else {
                _ensurePrimaryCaretVisible();
                _renderNow();
            }
            return { replaced: 1, total: info.total, activeIndex: searchState.activeIndex };
        },

        replaceAll(replacement = '') {
            if (readOnly || !searchState.query || searchState.matches.length === 0) {
                return { replaced: 0, total: searchState.matches.length, activeIndex: searchState.activeIndex };
            }
            const rawRepl = String(replacement ?? '');
            const fullText = searchState.regex ? lines.join('\n') : '';
            const count = searchState.matches.length;
            const edits = new Array(count);

            for (let i = 0; i < count; i++) {
                const m = searchState.matches[i];
                const text = searchState.regex
                    ? _cedExpandRegexReplacement(rawRepl, m.matchArr || [''], fullText, m.startOffset)
                    : rawRepl;
                edits[i] = {
                    startLine: m.startLine,
                    startCol: m.startCol,
                    endLine: m.endLine,
                    endCol: m.endCol,
                    text,
                    padVirtual: false
                };
            }

            _pushUndoSnapshot(null);
            const { lines: nextLines, results } = _cedApplyBatchEdits(lines, edits);
            const lastRes = results[results.length - 1];
            _commitDocumentMutation(nextLines, [{
                anchorLine: lastRes.endLine,
                anchorCol: lastRes.endCol,
                activeLine: lastRes.endLine,
                activeCol: lastRes.endCol,
                desiredVisCol: null
            }], 0, null, {
                forceSyntax: true,
                skipSearchRefresh: true,
                reason: 'replaceAll'
            });

            if (searchState.inSelection) {
                searchState.scopeRanges = null;
                searchState.inSelection = false;
            }
            const info = _recomputeSearchMatches(false);
            _renderNow();
            return { replaced: count, total: info.total, activeIndex: info.activeIndex };
        },

        clearSearch() {
            searchState.query = '';
            searchState.scopeRanges = null;
            searchState.matches = [];
            searchState.matchesByLine = new Map();
            searchState.activeIndex = -1;
            searchState.error = null;
            _renderNow();
        },

        selectNextOccurrence,
        transformCase,
        toggleLineComment,
        duplicateSelectionOrLines,
        moveSelectedLines,
        deleteSelectedLines,
        sortLines,
        dedupeLines,
        trimTrailingWhitespace,

        getSelectedText() {
            return _extractSelectedTextForCopy();
        },

        selectAll() {
            columnBlock = null;
            const last = lines.length - 1;
            selections = [{
                anchorLine: 0,
                anchorCol: 0,
                activeLine: last,
                activeCol: lines[last].length,
                desiredVisCol: null
            }];
            primaryIndex = 0;
            _breakUndoCoalesce();
            _renderNow();
            _notifyCursor();
        },

        dispose() {
            if (disposed) return;
            disposed = true;
            _stopAutoScroll();
            if (activeDragCleanup) {
                try { activeDragCleanup(); } catch (_) {}
                activeDragCleanup = null;
            }
            if (renderRaf !== null) {
                cancelAnimationFrame(renderRaf);
                renderRaf = null;
            }
            if (blinkTimer !== null) {
                clearTimeout(blinkTimer);
                blinkTimer = null;
            }
            if (sectionTimer !== null) {
                clearTimeout(sectionTimer);
                sectionTimer = null;
            }
            if (resizeObserver) {
                try { resizeObserver.disconnect(); } catch (_) {}
                resizeObserver = null;
            }
            viewportEl.removeEventListener('mousedown', _onViewportMouseDown);
            viewportEl.removeEventListener('scroll', _onScroll);
            viewportEl.removeEventListener('wheel', _onWheel);
            gutterEl.removeEventListener('mousedown', _onGutterMouseDown);
            sinkEl.removeEventListener('keydown', _onKeyDown);
            sinkEl.removeEventListener('keyup', _onKeyUp);
            sinkEl.removeEventListener('input', _onSinkInput);
            sinkEl.removeEventListener('compositionstart', _onCompositionStart);
            sinkEl.removeEventListener('compositionend', _onCompositionEnd);
            sinkEl.removeEventListener('copy', _onCopy);
            sinkEl.removeEventListener('cut', _onCut);
            sinkEl.removeEventListener('paste', _onPaste);
            sinkEl.removeEventListener('focus', _onFocus);
            sinkEl.removeEventListener('blur', _onBlur);
            undoStack = [];
            redoStack = [];
            searchState.matches = [];
            searchState.matchesByLine.clear();
            if (rootEl.parentNode === hostEl) {
                rootEl.remove();
            }
        }
    };

    // Initial layout, zoom, syntax section indexing, and render.
    if (zoomPct !== 100) {
        _applyZoomPct(zoomPct, { notify: false, render: false });
    }
    _recomputeMaxVisCols();
    _measureMetrics();
    _updateGutterWidth();
    _rebuildSyntaxContext(true);
    _renderNow();
    _notifyCursor();

    return editorApi;
}
