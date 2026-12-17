/**
 * Advanced MIX Editor — Pure Line & Hex Patch Diff Utilities
 * Provides fast unified line diffing (head/tail trim + patience unique-line
 * anchoring + bounded Myers shortest edit script) for large INI/text files,
 * plus 16-byte aligned row diffing for sparse hex editor overlay patches.
 *
 * Zero DOM dependencies; safe for standalone module import and flat bundling.
 */

const _DIFFU_MYERS_MAX_D = 1200;
const _DIFFU_ANCHOR_THRESHOLD = 1024;
const _DIFFU_DEFAULT_CONTEXT = 3;
const _DIFFU_DEFAULT_MAX_SPAN = 12000;

function _diffuSplitLines(text) {
    const s = String(text ?? '');
    if (s.length === 0) return [];
    return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

/**
 * Longest strictly increasing subsequence indices over `(oldIdx, newIdx)` pairs
 * sorted by `oldIdx`, maximizing matched unique anchor lines in O(K log K).
 */
function _diffuPatienceAnchors(oldLines, oldStart, oldEnd, newLines, newStart, newEnd) {
    const oldCounts = new Map();
    const oldPos = new Map();
    for (let i = oldStart; i < oldEnd; i++) {
        const line = oldLines[i];
        const prev = oldCounts.get(line) || 0;
        oldCounts.set(line, prev + 1);
        if (prev === 0) oldPos.set(line, i);
    }

    const newCounts = new Map();
    const newPos = new Map();
    for (let j = newStart; j < newEnd; j++) {
        const line = newLines[j];
        if (oldCounts.get(line) !== 1) continue;
        const prev = newCounts.get(line) || 0;
        newCounts.set(line, prev + 1);
        if (prev === 0) newPos.set(line, j);
    }

    const pairs = [];
    for (let i = oldStart; i < oldEnd; i++) {
        const line = oldLines[i];
        if (oldCounts.get(line) === 1 && newCounts.get(line) === 1) {
            pairs.push([i, newPos.get(line)]);
        }
    }
    const k = pairs.length;
    if (k === 0) return [];

    // Patience LIS on newIdx using binary search
    const tailIdx = new Int32Array(k);
    const prevIdx = new Int32Array(k);
    prevIdx.fill(-1);
    let len = 0;

    for (let i = 0; i < k; i++) {
        const y = pairs[i][1];
        let lo = 0;
        let hi = len;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (pairs[tailIdx[mid]][1] < y) lo = mid + 1;
            else hi = mid;
        }
        if (lo > 0) prevIdx[i] = tailIdx[lo - 1];
        tailIdx[lo] = i;
        if (lo === len) len++;
    }

    const anchors = new Array(len);
    let cur = tailIdx[len - 1];
    for (let p = len - 1; p >= 0; p--) {
        anchors[p] = pairs[cur];
        cur = prevIdx[cur];
    }
    return anchors;
}

/**
 * Bounded Myers O((N + M) * D) diff over slice ranges, returning null if edit
 * distance exceeds `maxD` so caller can degrade gracefully without high memory.
 */
function _diffuMyersRange(oldLines, oldStart, oldEnd, newLines, newStart, newEnd, maxD) {
    const n = oldEnd - oldStart;
    const m = newEnd - newStart;
    if (n === 0 && m === 0) return [];
    const limit = Math.min(n + m, maxD);
    const offset = limit + 1;
    const vLen = offset * 2 + 1;
    const v = new Int32Array(vLen);
    v.fill(-1);
    v[offset + 1] = 0;

    const trace = [];
    let foundD = -1;

    for (let d = 0; d <= limit; d++) {
        // Snapshot only the active diagonal band [-d..d]
        const snap = new Int32Array(d * 2 + 1);
        for (let k = -d; k <= d; k += 2) {
            let x;
            if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
                x = v[offset + k + 1];
            } else {
                x = v[offset + k - 1] + 1;
            }
            let y = x - k;
            while (x < n && y < m && oldLines[oldStart + x] === newLines[newStart + y]) {
                x++;
                y++;
            }
            v[offset + k] = x;
            snap[k + d] = x;
            if (x >= n && y >= m) {
                foundD = d;
                break;
            }
        }
        trace.push(snap);
        if (foundD >= 0) break;
    }

    if (foundD < 0) return null;

    // Backtrack shortest edit script in reverse, then flip
    const revOps = [];
    let x = n;
    let y = m;
    for (let d = foundD; d > 0; d--) {
        const prev = trace[d - 1];
        const prevD = d - 1;
        const k = x - y;
        let prevK;
        if (k === -d || (k !== d && prev[k - 1 + prevD] < prev[k + 1 + prevD])) {
            prevK = k + 1;
        } else {
            prevK = k - 1;
        }
        const prevX = prev[prevK + prevD];
        const prevY = prevX - prevK;

        while (x > prevX && y > prevY) {
            x--;
            y--;
            revOps.push({
                kind: 'ctx',
                oldLine: oldStart + x + 1,
                newLine: newStart + y + 1,
                text: oldLines[oldStart + x]
            });
        }
        if (x === prevX) {
            y--;
            revOps.push({
                kind: 'add',
                oldLine: null,
                newLine: newStart + y + 1,
                text: newLines[newStart + y]
            });
        } else {
            x--;
            revOps.push({
                kind: 'del',
                oldLine: oldStart + x + 1,
                newLine: null,
                text: oldLines[oldStart + x]
            });
        }
    }
    while (x > 0 && y > 0) {
        x--;
        y--;
        revOps.push({
            kind: 'ctx',
            oldLine: oldStart + x + 1,
            newLine: newStart + y + 1,
            text: oldLines[oldStart + x]
        });
    }
    revOps.reverse();
    return revOps;
}

/**
 * Emits sequential deletion + addition runs when a span exceeds Myers bounds
 * or `maxSpanLines`, keeping counts accurate while bounding output rows.
 */
function _diffuEmitFallbackBlock(oldLines, oldStart, oldEnd, newLines, newStart, newEnd, maxRows, outOps, stateObj) {
    const n = oldEnd - oldStart;
    const m = newEnd - newStart;
    stateObj.removedCount += n;
    stateObj.addedCount += m;

    if (n + m <= maxRows) {
        for (let i = oldStart; i < oldEnd; i++) {
            outOps.push({ kind: 'del', oldLine: i + 1, newLine: null, text: oldLines[i] });
        }
        for (let j = newStart; j < newEnd; j++) {
            outOps.push({ kind: 'add', oldLine: null, newLine: j + 1, text: newLines[j] });
        }
        return;
    }

    stateObj.truncated = true;
    const half = Math.max(1, Math.floor(maxRows / 2));
    const takeOld = Math.min(n, half);
    const takeNew = Math.min(m, Math.max(1, maxRows - takeOld));
    for (let i = 0; i < takeOld; i++) {
        outOps.push({ kind: 'del', oldLine: oldStart + i + 1, newLine: null, text: oldLines[oldStart + i] });
    }
    for (let j = 0; j < takeNew; j++) {
        outOps.push({ kind: 'add', oldLine: null, newLine: newStart + j + 1, text: newLines[newStart + j] });
    }
}

function _diffuDiffSpan(oldLines, oldStart, oldEnd, newLines, newStart, newEnd, maxSpanLines, outOps, stateObj, depth) {
    // Trim common head and tail on every recursive sub-span
    while (oldStart < oldEnd && newStart < newEnd && oldLines[oldStart] === newLines[newStart]) {
        outOps.push({
            kind: 'ctx',
            oldLine: oldStart + 1,
            newLine: newStart + 1,
            text: oldLines[oldStart]
        });
        oldStart++;
        newStart++;
    }

    let tailLen = 0;
    while (
        tailLen < (oldEnd - oldStart) &&
        tailLen < (newEnd - newStart) &&
        oldLines[oldEnd - 1 - tailLen] === newLines[newEnd - 1 - tailLen]
    ) {
        tailLen++;
    }
    const coreOldEnd = oldEnd - tailLen;
    const coreNewEnd = newEnd - tailLen;
    const n = coreOldEnd - oldStart;
    const m = coreNewEnd - newStart;

    if (n === 0 && m > 0) {
        stateObj.addedCount += m;
        const cap = Math.min(m, maxSpanLines);
        if (cap < m) stateObj.truncated = true;
        for (let j = 0; j < cap; j++) {
            outOps.push({ kind: 'add', oldLine: null, newLine: newStart + j + 1, text: newLines[newStart + j] });
        }
    } else if (m === 0 && n > 0) {
        stateObj.removedCount += n;
        const cap = Math.min(n, maxSpanLines);
        if (cap < n) stateObj.truncated = true;
        for (let i = 0; i < cap; i++) {
            outOps.push({ kind: 'del', oldLine: oldStart + i + 1, newLine: null, text: oldLines[oldStart + i] });
        }
    } else if (n > 0 && m > 0) {
        // Use patience unique-line anchoring to split large spans cleanly
        if ((n + m) >= _DIFFU_ANCHOR_THRESHOLD && depth < 4) {
            const anchors = _diffuPatienceAnchors(oldLines, oldStart, coreOldEnd, newLines, newStart, coreNewEnd);
            if (anchors.length > 0) {
                let prevO = oldStart;
                let prevN = newStart;
                for (let a = 0; a < anchors.length; a++) {
                    const ao = anchors[a][0];
                    const an = anchors[a][1];
                    if (ao > prevO || an > prevN) {
                        _diffuDiffSpan(oldLines, prevO, ao, newLines, prevN, an, maxSpanLines, outOps, stateObj, depth + 1);
                    }
                    outOps.push({
                        kind: 'ctx',
                        oldLine: ao + 1,
                        newLine: an + 1,
                        text: oldLines[ao]
                    });
                    prevO = ao + 1;
                    prevN = an + 1;
                }
                if (prevO < coreOldEnd || prevN < coreNewEnd) {
                    _diffuDiffSpan(oldLines, prevO, coreOldEnd, newLines, prevN, coreNewEnd, maxSpanLines, outOps, stateObj, depth + 1);
                }
            } else if (n + m <= maxSpanLines) {
                const ops = _diffuMyersRange(oldLines, oldStart, coreOldEnd, newLines, newStart, coreNewEnd, _DIFFU_MYERS_MAX_D);
                if (ops) {
                    for (let i = 0; i < ops.length; i++) {
                        const op = ops[i];
                        if (op.kind === 'add') stateObj.addedCount++;
                        else if (op.kind === 'del') stateObj.removedCount++;
                        outOps.push(op);
                    }
                } else {
                    _diffuEmitFallbackBlock(oldLines, oldStart, coreOldEnd, newLines, newStart, coreNewEnd, maxSpanLines, outOps, stateObj);
                }
            } else {
                _diffuEmitFallbackBlock(oldLines, oldStart, coreOldEnd, newLines, newStart, coreNewEnd, maxSpanLines, outOps, stateObj);
            }
        } else if (n + m <= maxSpanLines) {
            const ops = _diffuMyersRange(oldLines, oldStart, coreOldEnd, newLines, newStart, coreNewEnd, _DIFFU_MYERS_MAX_D);
            if (ops) {
                for (let i = 0; i < ops.length; i++) {
                    const op = ops[i];
                    if (op.kind === 'add') stateObj.addedCount++;
                    else if (op.kind === 'del') stateObj.removedCount++;
                    outOps.push(op);
                }
            } else {
                _diffuEmitFallbackBlock(oldLines, oldStart, coreOldEnd, newLines, newStart, coreNewEnd, maxSpanLines, outOps, stateObj);
            }
        } else {
            _diffuEmitFallbackBlock(oldLines, oldStart, coreOldEnd, newLines, newStart, coreNewEnd, maxSpanLines, outOps, stateObj);
        }
    }

    for (let t = 0; t < tailLen; t++) {
        outOps.push({
            kind: 'ctx',
            oldLine: coreOldEnd + t + 1,
            newLine: coreNewEnd + t + 1,
            text: oldLines[coreOldEnd + t]
        });
    }
}

function _diffuFormatHunkHeader(oldStart, oldCount, newStart, newCount) {
    return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
}

function _diffuComputeHunkCoords(ops, startIdx, endIdx) {
    let oldStart = 0;
    let oldCount = 0;
    let newStart = 0;
    let newCount = 0;
    for (let i = startIdx; i < endIdx; i++) {
        const op = ops[i];
        if (op.oldLine !== null) {
            if (oldStart === 0) oldStart = op.oldLine;
            oldCount++;
        }
        if (op.newLine !== null) {
            if (newStart === 0) newStart = op.newLine;
            newCount++;
        }
    }
    if (oldStart === 0 && startIdx > 0) {
        for (let i = startIdx - 1; i >= 0; i--) {
            if (ops[i].oldLine !== null) {
                oldStart = ops[i].oldLine;
                break;
            }
        }
    }
    if (newStart === 0 && startIdx > 0) {
        for (let i = startIdx - 1; i >= 0; i--) {
            if (ops[i].newLine !== null) {
                newStart = ops[i].newLine;
                break;
            }
        }
    }
    return { oldStart, oldCount, newStart, newCount };
}

/**
 * Computes a unified line diff between `origText` and `currText`.
 * Trims identical leading/trailing lines first so edits in huge INI files stay fast.
 *
 * @returns {{
 *   rows: Array<{ kind: 'ctx'|'del'|'add'|'sep', oldLine: number|null, newLine: number|null, text: string, hunkIndex: number }>,
 *   hunks: Array<{ index: number, rowIndex: number, oldStart: number, oldCount: number, newStart: number, newCount: number }>,
 *   addedCount: number,
 *   removedCount: number,
 *   truncated: boolean
 * }}
 */
export function computeUnifiedLineDiff(origText, currText, options = {}) {
    const contextLines = options.contextLines === undefined
        ? _DIFFU_DEFAULT_CONTEXT
        : Math.max(0, Math.floor(Number(options.contextLines) || 0));
    const fullFile = Boolean(options.fullFile);
    const maxSpanLines = Math.max(
        64,
        Math.floor(Number(options.maxSpanLines) || _DIFFU_DEFAULT_MAX_SPAN)
    );

    const oldLines = _diffuSplitLines(origText);
    const newLines = _diffuSplitLines(currText);
    const oldLen = oldLines.length;
    const newLen = newLines.length;

    // Fast head/tail trim before inspecting changed interior
    let prefix = 0;
    const minLen = Math.min(oldLen, newLen);
    while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
        prefix++;
    }

    let suffix = 0;
    const maxSuffix = minLen - prefix;
    while (suffix < maxSuffix && oldLines[oldLen - 1 - suffix] === newLines[newLen - 1 - suffix]) {
        suffix++;
    }

    // Identical document fast path
    if (prefix + suffix === oldLen && prefix + suffix === newLen) {
        const rows = [];
        if (fullFile) {
            for (let i = 0; i < oldLen; i++) {
                rows.push({ kind: 'ctx', oldLine: i + 1, newLine: i + 1, text: oldLines[i], hunkIndex: -1 });
            }
        }
        return { rows, hunks: [], addedCount: 0, removedCount: 0, truncated: false };
    }

    // When not emitting the entire file, retain only up to contextLines from head and tail
    const keepHead = fullFile ? prefix : Math.min(prefix, contextLines);
    const headStart = prefix - keepHead;
    const keepTail = fullFile ? suffix : Math.min(suffix, contextLines);
    const tailOldStart = oldLen - suffix;
    const tailNewStart = newLen - suffix;

    const ops = [];
    for (let i = headStart; i < prefix; i++) {
        ops.push({ kind: 'ctx', oldLine: i + 1, newLine: i + 1, text: oldLines[i] });
    }

    const stateObj = { addedCount: 0, removedCount: 0, truncated: false };
    _diffuDiffSpan(
        oldLines,
        prefix,
        tailOldStart,
        newLines,
        prefix,
        tailNewStart,
        maxSpanLines,
        ops,
        stateObj,
        0
    );

    for (let t = 0; t < keepTail; t++) {
        ops.push({
            kind: 'ctx',
            oldLine: tailOldStart + t + 1,
            newLine: tailNewStart + t + 1,
            text: oldLines[tailOldStart + t]
        });
    }

    // Group non-context runs into merged hunks expanded by contextLines
    const ranges = [];
    let i = 0;
    while (i < ops.length) {
        if (ops[i].kind === 'ctx') {
            i++;
            continue;
        }
        const changeStart = i;
        while (i < ops.length && ops[i].kind !== 'ctx') {
            i++;
        }
        const changeEnd = i;
        const expStart = Math.max(0, changeStart - contextLines);
        const expEnd = Math.min(ops.length, changeEnd + contextLines);
        if (ranges.length > 0 && expStart <= ranges[ranges.length - 1].expEnd) {
            ranges[ranges.length - 1].expEnd = expEnd;
            ranges[ranges.length - 1].changeEnd = changeEnd;
        } else {
            ranges.push({ expStart, expEnd, changeStart, changeEnd });
        }
    }

    const rows = [];
    const hunks = [];

    if (fullFile) {
        const hunkMap = new Int32Array(ops.length);
        hunkMap.fill(-1);
        for (let h = 0; h < ranges.length; h++) {
            const r = ranges[h];
            for (let k = r.expStart; k < r.expEnd; k++) {
                hunkMap[k] = h;
            }
            const coords = _diffuComputeHunkCoords(ops, r.expStart, r.expEnd);
            hunks.push({
                index: h,
                rowIndex: r.changeStart,
                oldStart: coords.oldStart,
                oldCount: coords.oldCount,
                newStart: coords.newStart,
                newCount: coords.newCount
            });
        }
        for (let k = 0; k < ops.length; k++) {
            const op = ops[k];
            rows.push({
                kind: op.kind,
                oldLine: op.oldLine,
                newLine: op.newLine,
                text: op.text,
                hunkIndex: hunkMap[k]
            });
        }
    } else {
        for (let h = 0; h < ranges.length; h++) {
            const r = ranges[h];
            const coords = _diffuComputeHunkCoords(ops, r.expStart, r.expEnd);
            rows.push({
                kind: 'sep',
                oldLine: null,
                newLine: null,
                text: _diffuFormatHunkHeader(coords.oldStart, coords.oldCount, coords.newStart, coords.newCount),
                hunkIndex: h
            });
            const rowIndex = rows.length;
            hunks.push({
                index: h,
                rowIndex,
                oldStart: coords.oldStart,
                oldCount: coords.oldCount,
                newStart: coords.newStart,
                newCount: coords.newCount
            });
            for (let k = r.expStart; k < r.expEnd; k++) {
                const op = ops[k];
                rows.push({
                    kind: op.kind,
                    oldLine: op.oldLine,
                    newLine: op.newLine,
                    text: op.text,
                    hunkIndex: h
                });
            }
        }
    }

    return {
        rows,
        hunks,
        addedCount: stateObj.addedCount,
        removedCount: stateObj.removedCount,
        truncated: stateObj.truncated
    };
}

function _diffuMapGetByte(source, offset) {
    if (!source) return null;
    if (source instanceof Map) {
        return source.has(offset) ? (Number(source.get(offset)) & 0xFF) : null;
    }
    if (Object.prototype.hasOwnProperty.call(source, offset)) {
        return Number(source[offset]) & 0xFF;
    }
    return null;
}

function _diffuCollectPatchEntries(patchesMap) {
    const out = [];
    if (!patchesMap) return out;
    if (patchesMap instanceof Map) {
        patchesMap.forEach((val, key) => {
            const off = Number(key);
            if (Number.isFinite(off) && off >= 0) {
                out.push([Math.floor(off), Number(val) & 0xFF]);
            }
        });
    } else if (typeof patchesMap === 'object') {
        const keys = Object.keys(patchesMap);
        for (let i = 0; i < keys.length; i++) {
            const off = Number(keys[i]);
            if (Number.isFinite(off) && off >= 0) {
                out.push([Math.floor(off), Number(patchesMap[keys[i]]) & 0xFF]);
            }
        }
    }
    return out;
}

/**
 * Groups sparse modified hex-editor byte patches into fixed-width aligned rows.
 *
 * @returns {{
 *   rows: Array<{ baseOffset: number, origBytes: Array<number|null>, newBytes: Array<number|null>, changedOffsets: number[] }>,
 *   totalModified: number
 * }}
 */
export function computeHexPatchDiff(origBytesMap, patchesMap, options = {}) {
    const rowWidth = Math.max(1, Math.floor(Number(options.rowWidth) || 16));
    const entries = _diffuCollectPatchEntries(patchesMap);
    const modified = [];

    for (let i = 0; i < entries.length; i++) {
        const off = entries[i][0];
        const nextByte = entries[i][1];
        const origByte = _diffuMapGetByte(origBytesMap, off);
        if (origByte !== null && origByte === nextByte) continue;
        modified.push([off, nextByte]);
    }

    if (modified.length === 0) {
        return { rows: [], totalModified: 0 };
    }

    modified.sort((a, b) => a[0] - b[0]);

    const patchLookup = new Map();
    for (let i = 0; i < modified.length; i++) {
        patchLookup.set(modified[i][0], modified[i][1]);
    }

    const rows = [];
    let currentBase = -1;
    let currentRow = null;

    for (let i = 0; i < modified.length; i++) {
        const off = modified[i][0];
        const baseOffset = Math.floor(off / rowWidth) * rowWidth;
        if (baseOffset !== currentBase) {
            currentBase = baseOffset;
            const origBytes = new Array(rowWidth);
            const newBytes = new Array(rowWidth);
            for (let col = 0; col < rowWidth; col++) {
                const absOff = baseOffset + col;
                const ob = _diffuMapGetByte(origBytesMap, absOff);
                origBytes[col] = ob;
                newBytes[col] = patchLookup.has(absOff) ? patchLookup.get(absOff) : ob;
            }
            currentRow = {
                baseOffset,
                origBytes,
                newBytes,
                changedOffsets: []
            };
            rows.push(currentRow);
        }
        currentRow.changedOffsets.push(off);
    }

    return {
        rows,
        totalModified: modified.length
    };
}
