/**
 * Pure zero-DOM syntax highlighter and case-transform utilities for INI, map,
 * and string-table text documents.
 */

const _INIH_TEXT_FILE_TYPES = new Set(['INI', 'MAP', 'STR']);

const _INIH_INI_EXTENSIONS = new Set([
    'ini',
    'cfg',
    'inf',
    'pkt',
    'map',
    'mpr',
    'yrm',
    'str'
]);

const _INIH_OPAQUE_SECTIONS = new Set([
    'isomappack5',
    'overlaypack',
    'overlaydatapack',
    'previewpack'
]);

const _INIH_CSF_PREFIXES = [
    'NAME:',
    'STT:',
    'GUI:',
    'MSG:',
    'CSF:',
    'NOSTR:',
    'DESC:',
    'LOAD:',
    'THEME:',
    'TXT:',
    'TIP:',
    'CAMEO:',
    'EVA:',
    'VOICE:'
];

const _INIH_BOOL_YES = new Set(['yes', 'true']);
const _INIH_BOOL_NO = new Set(['no', 'false']);

const _INIH_NUMERIC_RE = /^([+-]?)(\d+\.\d+|\d+\.|\.\d+|\d+)(%?)$/;
const _INIH_SAMPLE_SECTION_RE = /^\s*\[[^\]\r\n]{1,128}\](?:\s*:\s*(?:\[[^\]\r\n]{1,128}\]|[A-Za-z0-9_.-]+))?\s*(?:;.*)?$/m;
const _INIH_SAMPLE_KV_RE = /^\s*(?:\+\s*=|[A-Za-z0-9_.:$@+-]+\s*\+?=)/m;
const _INIH_SAMPLE_STR_LABEL_RE = /^\s*(?:NAME|STT|GUI|MSG|CSF|NOSTR|DESC|LOAD|THEME|TXT|TIP|CAMEO|EVA|VOICE):[A-Za-z0-9_.-]+\s*(?:;.*)?$/im;
const _INIH_SAMPLE_STR_END_RE = /^\s*END\s*(?:;.*)?$/im;
const _INIH_LETTER_RE = /\p{L}/u;
const _INIH_DIGIT_RE = /\p{Nd}/u;

function _inihIsSpace(ch) {
    return ch === ' ' || ch === '\t';
}

function _inihSkipSpaces(line, pos, end) {
    let i = pos;
    while (i < end && _inihIsSpace(line[i])) {
        i += 1;
    }
    return i;
}

function _inihTrimEndSpaces(line, start, end) {
    let i = end;
    while (i > start && _inihIsSpace(line[i - 1])) {
        i -= 1;
    }
    return i;
}

function _inihPush(tokens, cls, start, end) {
    if (end <= start) return;
    const prev = tokens.length > 0 ? tokens[tokens.length - 1] : null;
    if (prev && prev.cls === cls && prev.end === start) {
        prev.end = end;
        return;
    }
    tokens.push({ cls, start, end });
}

function _inihExtractExt(name) {
    const raw = String(name || '');
    const dot = raw.lastIndexOf('.');
    if (dot < 0 || dot === raw.length - 1) return '';
    return raw.slice(dot + 1).toLowerCase();
}

function _inihMatchCsfPrefixLength(atom) {
    const upper = atom.toUpperCase();
    for (let i = 0; i < _INIH_CSF_PREFIXES.length; i += 1) {
        const prefix = _INIH_CSF_PREFIXES[i];
        if (upper.startsWith(prefix)) {
            return prefix.length;
        }
    }
    return 0;
}

function _inihScanQuotedEnd(line, quoteStart, end) {
    let i = quoteStart + 1;
    while (i < end) {
        const ch = line[i];
        if (ch === '\\' && i + 1 < end) {
            i += 2;
            continue;
        }
        if (ch === '"') {
            return i + 1;
        }
        i += 1;
    }
    return end;
}

function _inihParseSectionHeader(line) {
    const len = line.length;
    const openIdx = _inihSkipSpaces(line, 0, len);
    if (openIdx >= len || line[openIdx] !== '[') return null;

    let closeIdx = -1;
    for (let i = openIdx + 1; i < len; i += 1) {
        const ch = line[i];
        if (ch === '[') return null;
        if (ch === ']') {
            closeIdx = i;
            break;
        }
    }
    if (closeIdx <= openIdx + 1) return null;

    const nameStart = openIdx + 1;
    const nameEnd = closeIdx;
    let pos = _inihSkipSpaces(line, closeIdx + 1, len);
    let rawEnd = closeIdx + 1;

    let colonIdx = -1;
    let parentOpenIdx = -1;
    let parentStart = -1;
    let parentEnd = -1;
    let parentCloseIdx = -1;
    let parent = null;

    if (pos < len && line[pos] === ':') {
        colonIdx = pos;
        pos = _inihSkipSpaces(line, pos + 1, len);
        if (pos >= len) return null;

        if (line[pos] === '[') {
            parentOpenIdx = pos;
            let pClose = -1;
            for (let i = pos + 1; i < len; i += 1) {
                const ch = line[i];
                if (ch === '[') return null;
                if (ch === ']') {
                    pClose = i;
                    break;
                }
            }
            if (pClose <= pos + 1) return null;
            parentStart = pos + 1;
            parentEnd = pClose;
            parentCloseIdx = pClose;
            parent = line.slice(parentStart, parentEnd).trim();
            rawEnd = pClose + 1;
            pos = _inihSkipSpaces(line, pClose + 1, len);
        } else {
            parentStart = pos;
            while (pos < len && !_inihIsSpace(line[pos]) && line[pos] !== ';' && line[pos] !== '[' && line[pos] !== ']') {
                pos += 1;
            }
            if (pos <= parentStart) return null;
            parentEnd = pos;
            parent = line.slice(parentStart, parentEnd);
            rawEnd = pos;
            pos = _inihSkipSpaces(line, pos, len);
        }
    }

    let commentStart = -1;
    if (pos < len) {
        if (line[pos] !== ';') return null;
        commentStart = pos;
    }

    return {
        openIdx,
        nameStart,
        nameEnd,
        closeIdx,
        colonIdx,
        parentOpenIdx,
        parentStart,
        parentEnd,
        parentCloseIdx,
        commentStart,
        name: line.slice(nameStart, nameEnd),
        parent,
        raw: line.slice(openIdx, rawEnd)
    };
}

function _inihFindAssignmentEquals(line, start, end) {
    let i = start;
    while (i < end) {
        const ch = line[i];
        if (ch === '"') {
            i = _inihScanQuotedEnd(line, i, end);
            continue;
        }
        if (ch === ';') {
            return -1;
        }
        if (ch === '=') {
            return i;
        }
        i += 1;
    }
    return -1;
}

function _inihEmitNumericAtom(tokens, atom, atomStart, match) {
    const sign = match[1];
    const body = match[2];
    const pct = match[3];
    const dotOffset = body.indexOf('.');
    const bodyStart = atomStart + sign.length;
    const pctStart = bodyStart + body.length;

    if (dotOffset < 0) {
        _inihPush(tokens, 'ini-val', atomStart, pctStart);
    } else {
        const dotAbs = bodyStart + dotOffset;
        if (dotAbs > atomStart) {
            _inihPush(tokens, 'ini-val', atomStart, dotAbs);
        }
        _inihPush(tokens, 'ini-dot', dotAbs, dotAbs + 1);
        if (dotAbs + 1 < pctStart) {
            _inihPush(tokens, 'ini-val', dotAbs + 1, pctStart);
        }
    }

    if (pct.length > 0) {
        _inihPush(tokens, 'ini-pct', pctStart, atomStart + atom.length);
    }
}

function _inihEmitValueAtom(tokens, line, atomStart, atomEnd) {
    const atom = line.slice(atomStart, atomEnd);
    const csfLen = _inihMatchCsfPrefixLength(atom);
    if (csfLen > 0) {
        _inihPush(tokens, 'ini-csf-prefix', atomStart, atomStart + csfLen);
        if (atomStart + csfLen < atomEnd) {
            _inihPush(tokens, 'ini-val', atomStart + csfLen, atomEnd);
        }
        return;
    }

    const lower = atom.toLowerCase();
    if (_INIH_BOOL_YES.has(lower)) {
        _inihPush(tokens, 'ini-bool-yes', atomStart, atomEnd);
        return;
    }
    if (_INIH_BOOL_NO.has(lower)) {
        _inihPush(tokens, 'ini-bool-no', atomStart, atomEnd);
        return;
    }

    const numMatch = _INIH_NUMERIC_RE.exec(atom);
    if (numMatch) {
        _inihEmitNumericAtom(tokens, atom, atomStart, numMatch);
        return;
    }

    _inihPush(tokens, 'ini-val', atomStart, atomEnd);
}

function _inihTokenizeValueSegment(tokens, line, start, end) {
    let i = start;
    while (i < end) {
        const ch = line[i];
        if (_inihIsSpace(ch)) {
            const wsEnd = _inihSkipSpaces(line, i + 1, end);
            _inihPush(tokens, null, i, wsEnd);
            i = wsEnd;
            continue;
        }
        if (ch === ';') {
            _inihPush(tokens, 'ini-comment', i, end);
            return;
        }
        if (ch === '"') {
            const qEnd = _inihScanQuotedEnd(line, i, end);
            _inihPush(tokens, 'ini-str', i, qEnd);
            i = qEnd;
            continue;
        }
        if (ch === ',') {
            _inihPush(tokens, 'ini-comma', i, i + 1);
            i += 1;
            continue;
        }

        const atomStart = i;
        while (i < end) {
            const c = line[i];
            if (_inihIsSpace(c) || c === ',' || c === ';' || c === '"') {
                break;
            }
            i += 1;
        }
        _inihEmitValueAtom(tokens, line, atomStart, i);
    }
}

function _inihTokenizePlainWithQuotesAndComments(tokens, line, start, end) {
    let i = start;
    while (i < end) {
        const ch = line[i];
        if (ch === ';') {
            _inihPush(tokens, 'ini-comment', i, end);
            return;
        }
        if (ch === '"') {
            const qEnd = _inihScanQuotedEnd(line, i, end);
            _inihPush(tokens, 'ini-str', i, qEnd);
            i = qEnd;
            continue;
        }
        const runStart = i;
        while (i < end && line[i] !== ';' && line[i] !== '"') {
            i += 1;
        }
        _inihPush(tokens, null, runStart, i);
    }
}

/**
 * Determines whether a document should use INI / string-table syntax highlighting
 * based on file metadata or a content sample.
 */
export function isIniLikeDocument(entry, text) {
    const fileType = String((entry && entry.fileType) || '').toUpperCase();
    if (_INIH_TEXT_FILE_TYPES.has(fileType)) return true;

    const ext = _inihExtractExt(entry && entry.name);
    if (_INIH_INI_EXTENSIONS.has(ext)) return true;

    const sample = String(text || '').slice(0, 4096);
    if (!sample) return false;

    if (_INIH_SAMPLE_SECTION_RE.test(sample) && _INIH_SAMPLE_KV_RE.test(sample)) {
        return true;
    }
    return _INIH_SAMPLE_STR_LABEL_RE.test(sample) && _INIH_SAMPLE_STR_END_RE.test(sample);
}

/**
 * Scans document lines to collect section headers (including inherited parents)
 * and a per-line mask identifying packed Base64 map data sections.
 */
export function buildIniLineContext(lines) {
    if (!Array.isArray(lines) || lines.length === 0) {
        return { sections: [], opaqueMask: new Uint8Array(0) };
    }

    const sections = [];
    const opaqueMask = new Uint8Array(lines.length);
    let inOpaque = false;

    for (let i = 0; i < lines.length; i += 1) {
        const line = typeof lines[i] === 'string' ? lines[i] : String(lines[i] ?? '');
        const first = _inihSkipSpaces(line, 0, line.length);
        if (first < line.length && line.charCodeAt(first) === 0x5B) {
            const hdr = _inihParseSectionHeader(line);
            if (hdr) {
                sections.push({
                    lineIndex: i,
                    name: hdr.name,
                    parent: hdr.parent,
                    raw: hdr.raw
                });
                inOpaque = _INIH_OPAQUE_SECTIONS.has(hdr.name.trim().toLowerCase());
                continue;
            }
        }
        if (inOpaque) {
            opaqueMask[i] = 1;
        }
    }

    return { sections, opaqueMask };
}

/**
 * Tokenizes a single INI, map, or `.str` line into contiguous, non-overlapping
 * spans covering `[0, line.length)`.
 */
export function tokenizeIniLine(line, isOpaque = false) {
    if (typeof line !== 'string' || line.length === 0) {
        return [];
    }

    const len = line.length;
    const first = _inihSkipSpaces(line, 0, len);
    if (first >= len) {
        return [{ cls: null, start: 0, end: len }];
    }

    const tokens = [];
    const firstChar = line[first];

    // Full-line comments starting with ';' or '#'
    if (firstChar === ';' || firstChar === '#') {
        _inihPush(tokens, null, 0, first);
        _inihPush(tokens, 'ini-comment', first, len);
        return tokens;
    }

    // Section headers with optional inheritance: [Section] or [Child]:[Parent]
    if (firstChar === '[') {
        const hdr = _inihParseSectionHeader(line);
        if (hdr) {
            _inihPush(tokens, null, 0, hdr.openIdx);
            _inihPush(tokens, 'ini-bracket', hdr.openIdx, hdr.openIdx + 1);
            _inihPush(tokens, 'ini-sec', hdr.nameStart, hdr.nameEnd);
            _inihPush(tokens, 'ini-bracket', hdr.closeIdx, hdr.closeIdx + 1);

            let cursor = hdr.closeIdx + 1;
            if (hdr.colonIdx >= 0) {
                _inihPush(tokens, null, cursor, hdr.colonIdx);
                _inihPush(tokens, 'ini-bracket', hdr.colonIdx, hdr.colonIdx + 1);
                cursor = hdr.colonIdx + 1;

                if (hdr.parentOpenIdx >= 0) {
                    _inihPush(tokens, null, cursor, hdr.parentOpenIdx);
                    _inihPush(tokens, 'ini-bracket', hdr.parentOpenIdx, hdr.parentOpenIdx + 1);
                    _inihPush(tokens, 'ini-sec-parent', hdr.parentStart, hdr.parentEnd);
                    _inihPush(tokens, 'ini-bracket', hdr.parentCloseIdx, hdr.parentCloseIdx + 1);
                    cursor = hdr.parentCloseIdx + 1;
                } else {
                    _inihPush(tokens, null, cursor, hdr.parentStart);
                    _inihPush(tokens, 'ini-sec-parent', hdr.parentStart, hdr.parentEnd);
                    cursor = hdr.parentEnd;
                }
            }

            if (hdr.commentStart >= 0) {
                _inihPush(tokens, null, cursor, hdr.commentStart);
                _inihPush(tokens, 'ini-comment', hdr.commentStart, len);
            } else {
                _inihPush(tokens, null, cursor, len);
            }
            return tokens;
        }
    }

    // Packed Base64 map section body lines
    if (isOpaque) {
        _inihPush(tokens, null, 0, first);
        const semiIdx = line.indexOf(';', first);
        if (semiIdx >= 0) {
            const bodyEnd = _inihTrimEndSpaces(line, first, semiIdx);
            _inihPush(tokens, 'ini-packed', first, bodyEnd);
            _inihPush(tokens, null, bodyEnd, semiIdx);
            _inihPush(tokens, 'ini-comment', semiIdx, len);
        } else {
            const bodyEnd = _inihTrimEndSpaces(line, first, len);
            _inihPush(tokens, 'ini-packed', first, bodyEnd);
            _inihPush(tokens, null, bodyEnd, len);
        }
        return tokens;
    }

    // Standalone END keyword used in string-table (.str) blocks
    if (first + 3 <= len && line.slice(first, first + 3).toUpperCase() === 'END') {
        const afterEnd = _inihSkipSpaces(line, first + 3, len);
        if (afterEnd === len || (afterEnd > first + 3 && line[afterEnd] === ';') || line[first + 3] === ';') {
            _inihPush(tokens, null, 0, first);
            _inihPush(tokens, 'ini-kw', first, first + 3);
            if (afterEnd < len) {
                _inihPush(tokens, null, first + 3, afterEnd);
                _inihPush(tokens, 'ini-comment', afterEnd, len);
            } else {
                _inihPush(tokens, null, first + 3, len);
            }
            return tokens;
        }
    }

    // Standalone quoted string line (common in .str entries)
    if (firstChar === '"') {
        _inihPush(tokens, null, 0, first);
        _inihTokenizeValueSegment(tokens, line, first, len);
        return tokens;
    }

    // Key-value assignment or list-append line
    const eqIdx = _inihFindAssignmentEquals(line, first, len);
    if (eqIdx >= 0) {
        _inihPush(tokens, null, 0, first);
        const lhsEnd = _inihTrimEndSpaces(line, first, eqIdx);

        if (lhsEnd === first + 1 && line[first] === '+') {
            // Anonymous list append: +=Value or + = Value
            _inihPush(tokens, 'ini-op-plus', first, first + 1);
            _inihPush(tokens, null, first + 1, eqIdx);
        } else if (lhsEnd > first && line[lhsEnd - 1] === '+') {
            // Named list append: Key+=Value
            const plusIdx = lhsEnd - 1;
            const keyEnd = _inihTrimEndSpaces(line, first, plusIdx);
            _inihPush(tokens, 'ini-key', first, keyEnd);
            _inihPush(tokens, null, keyEnd, plusIdx);
            _inihPush(tokens, 'ini-op-plus', plusIdx, plusIdx + 1);
            _inihPush(tokens, null, plusIdx + 1, eqIdx);
        } else if (lhsEnd > first) {
            _inihPush(tokens, 'ini-key', first, lhsEnd);
            _inihPush(tokens, null, lhsEnd, eqIdx);
        }

        _inihPush(tokens, 'ini-eq', eqIdx, eqIdx + 1);
        _inihTokenizeValueSegment(tokens, line, eqIdx + 1, len);
        return tokens;
    }

    // Standalone CSF label header line (such as NAME:UnitId in .str files)
    const semiIdx = line.indexOf(';', first);
    const bodyLimit = semiIdx >= 0 ? _inihTrimEndSpaces(line, first, semiIdx) : _inihTrimEndSpaces(line, first, len);
    const bodyText = line.slice(first, bodyLimit);
    if (bodyText && !/[ \t"]/.test(bodyText)) {
        const csfLen = _inihMatchCsfPrefixLength(bodyText);
        if (csfLen > 0) {
            _inihPush(tokens, null, 0, first);
            _inihPush(tokens, 'ini-csf-prefix', first, first + csfLen);
            _inihPush(tokens, 'ini-key', first + csfLen, bodyLimit);
            if (semiIdx >= 0) {
                _inihPush(tokens, null, bodyLimit, semiIdx);
                _inihPush(tokens, 'ini-comment', semiIdx, len);
            } else {
                _inihPush(tokens, null, bodyLimit, len);
            }
            return tokens;
        }
    }

    // Fallback plain text preserving quoted strings and inline comments
    _inihPush(tokens, null, 0, first);
    _inihTokenizePlainWithQuotesAndComments(tokens, line, first, len);
    return tokens;
}

/**
 * Transforms text casing according to the requested mode:
 * `'lower'`, `'upper'`, `'title'`, `'sentence'`, or `'invert'`.
 */
export function transformTextCase(text, mode) {
    const src = String(text ?? '');
    if (!src) return '';

    if (mode === 'lower') {
        return src.toLowerCase();
    }
    if (mode === 'upper') {
        return src.toUpperCase();
    }

    if (mode === 'title') {
        const chars = Array.from(src);
        let out = '';
        let atWordStart = true;
        for (let i = 0; i < chars.length; i += 1) {
            const ch = chars[i];
            if (_INIH_LETTER_RE.test(ch)) {
                out += atWordStart ? ch.toUpperCase() : ch.toLowerCase();
                atWordStart = false;
            } else if (_INIH_DIGIT_RE.test(ch)) {
                out += ch;
                atWordStart = false;
            } else if ((ch === '\'' || ch === '\u2019') && !atWordStart) {
                const nextCh = i + 1 < chars.length ? chars[i + 1] : '';
                out += ch;
                atWordStart = !_INIH_LETTER_RE.test(nextCh);
            } else {
                out += ch;
                atWordStart = true;
            }
        }
        return out;
    }

    if (mode === 'sentence') {
        const chars = Array.from(src);
        let out = '';
        let expectCap = true;
        for (let i = 0; i < chars.length; i += 1) {
            const ch = chars[i];
            if (ch === '\n' || ch === '\r') {
                out += ch;
                expectCap = true;
            } else if (ch === '.' || ch === '!' || ch === '?') {
                out += ch;
                const nextCh = i + 1 < chars.length ? chars[i + 1] : '';
                if (!nextCh || /\s|["')\]}]/.test(nextCh)) {
                    expectCap = true;
                }
            } else if (_INIH_LETTER_RE.test(ch)) {
                out += expectCap ? ch.toUpperCase() : ch.toLowerCase();
                expectCap = false;
            } else if (_INIH_DIGIT_RE.test(ch)) {
                out += ch;
                expectCap = false;
            } else {
                out += ch;
            }
        }
        return out;
    }

    if (mode === 'invert') {
        let out = '';
        for (const ch of src) {
            const lower = ch.toLowerCase();
            const upper = ch.toUpperCase();
            if (ch !== lower) {
                out += lower;
            } else if (ch !== upper) {
                out += upper;
            } else {
                out += ch;
            }
        }
        return out;
    }

    return src;
}
