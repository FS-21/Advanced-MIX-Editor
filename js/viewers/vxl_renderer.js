/**
 * Advanced MIX Editor — WebGL2 Instanced VXL / HVA 3D Renderer (+ Canvas2D Fallback)
 * Zero external dependencies. Supports TS (36) & RA2/YR (244) normal tables,
 * computed smooth normals, flat face normals, engine-faithful voxels.vpl R8UI lookup,
 * synthetic directional lighting, contact/raycast AO modulation, 5 view modes,
 * stencil-masked ground shadows, isometric tile grids (TS 48x24 / RA2 60x30),
 * XYZ axes & worst-case bounds, orphan HVA bone-axes preview, polar-decomposed
 * quaternion SLERP matrix interpolation, independent turret yaw & barrel pitch,
 * transient 1.5s corner light gizmo, zero-IPC 3D hover picking, and 1x/2x/4x
 * supersampled FBO RGBA + separate shadow-alpha capture.
 */

export const VXL_BG_MODES = ['checker', 'dark', 'black', 'blue', 'magenta'];

export const VXL_LIGHT_PRESETS = {
    ra2: { az: 328, el: 21, ambient: 35, diffuse: 75, specular: 25 },
    ts: { az: 311, el: 21, ambient: 30, diffuse: 80, specular: 20 }
};

export const VXL_CAMERA_PRESETS = {
    game: { yawDeg: 315, pitchDeg: 30 },
    iso: { yawDeg: 45, pitchDeg: 30 },
    top: { yawDeg: 315, pitchDeg: 89 },
    front: { yawDeg: 0, pitchDeg: 8 },
    side: { yawDeg: 90, pitchDeg: 8 },
    back: { yawDeg: 180, pitchDeg: 8 }
};

const _VXLR_DEFAULT_REMAP_CURVE = [
    1.000, 0.937, 0.875, 0.812, 0.749, 0.686, 0.624, 0.561,
    0.498, 0.435, 0.373, 0.310, 0.247, 0.184, 0.125, 0.071
];

const _VXLR_IDENTITY_3X4 = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0
];

// Outward CCW face table matching Rust VXLM faceDir: 0:+X, 1:-X, 2:+Y, 3:-Y, 4:+Z, 5:-Z
const _VXLR_FACE_NORMALS = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1]
];

const _VXLR_FACE_ORIGINS = [
    [1, 0, 0],
    [0, 1, 0],
    [1, 1, 0],
    [0, 0, 0],
    [0, 0, 1],
    [0, 1, 0]
];

const _VXLR_FACE_DU = [
    [0, 1, 0],
    [0, -1, 0],
    [-1, 0, 0],
    [1, 0, 0],
    [1, 0, 0],
    [1, 0, 0]
];

const _VXLR_FACE_DV = [
    [0, 0, 1],
    [0, 0, 1],
    [0, 0, 1],
    [0, 0, 1],
    [0, 1, 0],
    [0, -1, 0]
];

const _VXLR_SECTION_PALETTE = [
    [0.00, 0.95, 0.68],
    [0.24, 0.72, 1.00],
    [1.00, 0.78, 0.24],
    [0.98, 0.42, 0.52],
    [0.72, 0.52, 1.00],
    [0.42, 0.95, 0.36],
    [1.00, 0.56, 0.24],
    [0.28, 0.94, 0.94],
    [1.00, 0.48, 0.86],
    [0.78, 0.95, 0.30],
    [0.54, 0.66, 1.00],
    [0.95, 0.68, 0.52]
];

const _VXLR_LIGHT_GIZMO_MS = 1500;

/* ==========================================================================
   BINARY DECODERS, PALETTE REMAP & BASE64 UTILITIES
   ========================================================================== */

function _vxlrToUint8Array(buf) {
    if (buf instanceof Uint8Array) return buf;
    if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
    if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    if (Array.isArray(buf)) return new Uint8Array(buf);
    return new Uint8Array(0);
}

/**
 * Parses a binary `VXLM` part mesh buffer produced by `get_vxl_part_mesh`.
 */
export function vxlParsePartMeshBinary(buffer) {
    const bytes = _vxlrToUint8Array(buffer);
    if (bytes.byteLength < 16) {
        throw new Error('Invalid VXLM buffer: short header');
    }
    if (bytes[0] !== 0x56 || bytes[1] !== 0x58 || bytes[2] !== 0x4C || bytes[3] !== 0x4D) {
        throw new Error('Invalid VXLM magic');
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = dv.getUint16(4, true);
    const sectionCount = dv.getUint16(6, true);
    const totalFaces = dv.getUint32(8, true);
    const flags = dv.getUint32(12, true);

    const tableStart = 16;
    const tableBytes = sectionCount * 12;
    const faceStart = tableStart + tableBytes;
    const faceBytes = totalFaces * 12;
    if (bytes.byteLength < faceStart + faceBytes) {
        throw new Error('Invalid VXLM buffer: truncated payload');
    }

    const sections = [];
    for (let i = 0; i < sectionCount; i++) {
        const off = tableStart + i * 12;
        sections.push({
            sectionIndex: dv.getUint32(off, true),
            faceOffset: dv.getUint32(off + 4, true),
            faceCount: dv.getUint32(off + 8, true)
        });
    }

    const faceData = bytes.slice(faceStart, faceStart + faceBytes);
    return {
        version,
        sectionCount,
        totalFaces,
        flags,
        hasAo: !!(flags & 1),
        hasRaycastAo: !!(flags & 2),
        sections,
        faceData
    };
}

/**
 * Parses a binary `VPL1` voxel lookup buffer produced by `read_vpl_binary`.
 */
export function vxlParseVplBinary(buffer) {
    const bytes = _vxlrToUint8Array(buffer);
    if (bytes.byteLength < 16 + 768) {
        throw new Error('Invalid VPL1 buffer: short header');
    }
    if (bytes[0] !== 0x56 || bytes[1] !== 0x50 || bytes[2] !== 0x4C || bytes[3] !== 0x31) {
        throw new Error('Invalid VPL1 magic');
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const remapStart = dv.getUint32(4, true);
    const remapEnd = dv.getUint32(8, true);
    const sectionCount = dv.getUint16(12, true);
    const isSixBit = bytes[14] !== 0;

    const paletteRgb8 = new Array(256);
    for (let i = 0; i < 256; i++) {
        const p = 16 + i * 3;
        paletteRgb8[i] = [bytes[p], bytes[p + 1], bytes[p + 2]];
    }

    const tableStart = 16 + 768;
    const needed = sectionCount * 256;
    const avail = Math.min(needed, Math.max(0, bytes.byteLength - tableStart));
    const tables = new Uint8Array(needed);
    if (avail > 0) {
        tables.set(bytes.subarray(tableStart, tableStart + avail));
    }

    return {
        remapStart,
        remapEnd,
        sectionCount,
        isSixBit,
        paletteRgb8,
        tables
    };
}

/**
 * Applies house-color remap swatch onto indices 16..=31 matching backend curve.
 */
export function vxlApplyRemapToPalette(basePal, remapRgb) {
    const out = new Array(256);
    for (let i = 0; i < 256; i++) {
        const c = basePal && basePal[i];
        out[i] = Array.isArray(c) && c.length >= 3
            ? [
                Math.max(0, Math.min(255, Number(c[0]) || 0)),
                Math.max(0, Math.min(255, Number(c[1]) || 0)),
                Math.max(0, Math.min(255, Number(c[2]) || 0))
            ]
            : [i, i, i];
    }
    if (!Array.isArray(remapRgb) || remapRgb.length < 3) return out;
    const tr = Number(remapRgb[0]) || 0;
    const tg = Number(remapRgb[1]) || 0;
    const tb = Number(remapRgb[2]) || 0;
    const baseV = new Array(16);
    let maxV = 0;
    for (let i = 0; i < 16; i++) {
        const c = out[16 + i];
        const v = Math.max(c[0], c[1], c[2]);
        baseV[i] = v;
        if (v > maxV) maxV = v;
    }
    const useBaseCurve = maxV >= 64 && baseV[0] > baseV[15];
    for (let i = 0; i < 16; i++) {
        const scale = useBaseCurve
            ? Math.max(0.05, Math.min(1.0, baseV[i] / maxV))
            : _VXLR_DEFAULT_REMAP_CURVE[i];
        out[16 + i] = [
            Math.max(0, Math.min(255, Math.round(tr * scale))),
            Math.max(0, Math.min(255, Math.round(tg * scale))),
            Math.max(0, Math.min(255, Math.round(tb * scale)))
        ];
    }
    return out;
}

/**
 * Chunked stack-safe Uint8Array -> standard base64 string encoder.
 */
export function vxlBytesToBase64(bytes) {
    const u8 = _vxlrToUint8Array(bytes);
    const len = u8.byteLength;
    if (len === 0) return '';
    const chunk = 0x8000;
    const parts = [];
    for (let i = 0; i < len; i += chunk) {
        const sub = u8.subarray(i, Math.min(len, i + chunk));
        parts.push(String.fromCharCode.apply(null, sub));
    }
    return btoa(parts.join(''));
}

function _vxlrRgbToHex(rgb) {
    const h = (v) => Math.max(0, Math.min(255, Number(v) || 0)).toString(16).toUpperCase().padStart(2, '0');
    return `#${h(rgb[0])}${h(rgb[1])}${h(rgb[2])}`;
}

function _vxlrBgModeToRgba(mode) {
    if (mode === 'dark') return [11 / 255, 14 / 255, 23 / 255, 1];
    if (mode === 'black') return [0, 0, 0, 1];
    if (mode === 'blue') return [0, 0, 1, 1];
    if (mode === 'magenta') return [1, 0, 1, 1];
    return [0, 0, 0, 0]; // checker handled by CSS behind transparent WebGL canvas
}

/* ==========================================================================
   3x4 MATRIX, POLAR DECOMPOSITION & QUATERNION SLERP MATH
   ========================================================================== */

function _vxlrDet3(a00, a01, a02, a10, a11, a12, a20, a21, a22) {
    return a00 * (a11 * a22 - a12 * a21)
         - a01 * (a10 * a22 - a12 * a20)
         + a02 * (a10 * a21 - a11 * a20);
}

function _vxlrInvert3x3Row(m) {
    const a00 = m[0], a01 = m[1], a02 = m[2];
    const a10 = m[3], a11 = m[4], a12 = m[5];
    const a20 = m[6], a21 = m[7], a22 = m[8];
    const det = _vxlrDet3(a00, a01, a02, a10, a11, a12, a20, a21, a22);
    if (!Number.isFinite(det) || Math.abs(det) < 1e-10) return null;
    const inv = 1.0 / det;
    return [
        (a11 * a22 - a12 * a21) * inv,
        (a02 * a21 - a01 * a22) * inv,
        (a01 * a12 - a02 * a11) * inv,
        (a12 * a20 - a10 * a22) * inv,
        (a00 * a22 - a02 * a20) * inv,
        (a02 * a10 - a00 * a12) * inv,
        (a10 * a21 - a11 * a20) * inv,
        (a01 * a20 - a00 * a21) * inv,
        (a00 * a11 - a01 * a10) * inv
    ];
}

function _vxlrMul3x3Row(a, b) {
    return [
        a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
        a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
        a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
        a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
        a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
        a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
        a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
        a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
        a[6] * b[2] + a[7] * b[5] + a[8] * b[8]
    ];
}

function _vxlrTranspose3x3(m) {
    return [
        m[0], m[3], m[6],
        m[1], m[4], m[7],
        m[2], m[5], m[8]
    ];
}

/**
 * Polar decomposition of row-major 3x3 M = R * S (R proper rotation with det = +1).
 */
function _vxlrPolarDecompose3x3(m) {
    const det = _vxlrDet3(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8]);
    const sign = det < 0 ? -1 : 1;
    let r = [
        m[0] * sign, m[1] * sign, m[2] * sign,
        m[3] * sign, m[4] * sign, m[5] * sign,
        m[6] * sign, m[7] * sign, m[8] * sign
    ];

    if (!Number.isFinite(det) || Math.abs(det) < 1e-10) {
        return {
            R: [1, 0, 0, 0, 1, 0, 0, 0, 1],
            S: m.slice(),
            det: det || 0
        };
    }

    for (let iter = 0; iter < 8; iter++) {
        const inv = _vxlrInvert3x3Row(r);
        if (!inv) break;
        const invT = _vxlrTranspose3x3(inv);
        let diff = 0;
        const next = new Array(9);
        for (let i = 0; i < 9; i++) {
            next[i] = 0.5 * (r[i] + invT[i]);
            diff = Math.max(diff, Math.abs(next[i] - r[i]));
        }
        r = next;
        if (diff < 1e-6) break;
    }

    // Orthonormalize via Gram-Schmidt safeguard
    const len0 = Math.hypot(r[0], r[3], r[6]) || 1;
    let c0x = r[0] / len0, c0y = r[3] / len0, c0z = r[6] / len0;
    const dot01 = c0x * r[1] + c0y * r[4] + c0z * r[7];
    let c1x = r[1] - dot01 * c0x, c1y = r[4] - dot01 * c0y, c1z = r[7] - dot01 * c0z;
    const len1 = Math.hypot(c1x, c1y, c1z) || 1;
    c1x /= len1; c1y /= len1; c1z /= len1;
    const c2x = c0y * c1z - c0z * c1y;
    const c2y = c0z * c1x - c0x * c1z;
    const c2z = c0x * c1y - c0y * c1x;
    const R = [
        c0x, c1x, c2x,
        c0y, c1y, c2y,
        c0z, c1z, c2z
    ];
    const S = _vxlrMul3x3Row(_vxlrTranspose3x3(R), m);
    return { R, S, det };
}

function _vxlrMat3ToQuat(r) {
    const trace = r[0] + r[4] + r[8];
    let w, x, y, z;
    if (trace > 0) {
        const s = 0.5 / Math.sqrt(trace + 1.0);
        w = 0.25 / s;
        x = (r[7] - r[5]) * s;
        y = (r[2] - r[6]) * s;
        z = (r[3] - r[1]) * s;
    } else if (r[0] > r[4] && r[0] > r[8]) {
        const s = 2.0 * Math.sqrt(Math.max(1e-12, 1.0 + r[0] - r[4] - r[8]));
        w = (r[7] - r[5]) / s;
        x = 0.25 * s;
        y = (r[1] + r[3]) / s;
        z = (r[2] + r[6]) / s;
    } else if (r[4] > r[8]) {
        const s = 2.0 * Math.sqrt(Math.max(1e-12, 1.0 + r[4] - r[0] - r[8]));
        w = (r[2] - r[6]) / s;
        x = (r[1] + r[3]) / s;
        y = 0.25 * s;
        z = (r[5] + r[7]) / s;
    } else {
        const s = 2.0 * Math.sqrt(Math.max(1e-12, 1.0 + r[8] - r[0] - r[4]));
        w = (r[3] - r[1]) / s;
        x = (r[2] + r[6]) / s;
        y = (r[5] + r[7]) / s;
        z = 0.25 * s;
    }
    const n = Math.hypot(x, y, z, w) || 1;
    return [x / n, y / n, z / n, w / n];
}

function _vxlrQuatToMat3(q) {
    const x = q[0], y = q[1], z = q[2], w = q[3];
    const xx = x * x, yy = y * y, zz = z * z;
    const xy = x * y, xz = x * z, yz = y * z;
    const wx = w * x, wy = w * y, wz = w * z;
    return [
        1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy),
        2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx),
        2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy)
    ];
}

function _vxlrSlerpQuat(qa, qb, t) {
    let bx = qb[0], by = qb[1], bz = qb[2], bw = qb[3];
    let dot = qa[0] * bx + qa[1] * by + qa[2] * bz + qa[3] * bw;
    if (dot < 0) {
        dot = -dot;
        bx = -bx; by = -by; bz = -bz; bw = -bw;
    }
    if (dot > 0.9995) {
        const x = qa[0] + (bx - qa[0]) * t;
        const y = qa[1] + (by - qa[1]) * t;
        const z = qa[2] + (bz - qa[2]) * t;
        const w = qa[3] + (bw - qa[3]) * t;
        const n = Math.hypot(x, y, z, w) || 1;
        return [x / n, y / n, z / n, w / n];
    }
    const theta0 = Math.acos(Math.max(-1, Math.min(1, dot)));
    const theta = theta0 * t;
    const sinTheta0 = Math.sin(theta0);
    const s0 = Math.cos(theta) - dot * Math.sin(theta) / sinTheta0;
    const s1 = Math.sin(theta) / sinTheta0;
    return [
        qa[0] * s0 + bx * s1,
        qa[1] * s0 + by * s1,
        qa[2] * s0 + bz * s1,
        qa[3] * s0 + bw * s1
    ];
}

/**
 * Polar-decomposed quaternion SLERP + residual scale LERP + translation LERP
 * for row-major 3x4 HVA matrices.
 */
function _vxlrInterpMatrix3x4(mA, mB, t) {
    const a = Array.isArray(mA) && mA.length >= 12 ? mA : _VXLR_IDENTITY_3X4;
    const b = Array.isArray(mB) && mB.length >= 12 ? mB : a;
    const u = Math.max(0, Math.min(1, Number(t) || 0));
    if (u <= 1e-6) return a.slice(0, 12);
    if (u >= 1 - 1e-6) return b.slice(0, 12);

    const pA = _vxlrPolarDecompose3x3([a[0], a[1], a[2], a[4], a[5], a[6], a[8], a[9], a[10]]);
    const pB = _vxlrPolarDecompose3x3([b[0], b[1], b[2], b[4], b[5], b[6], b[8], b[9], b[10]]);
    const q = _vxlrSlerpQuat(_vxlrMat3ToQuat(pA.R), _vxlrMat3ToQuat(pB.R), u);
    const R = _vxlrQuatToMat3(q);
    const S = new Array(9);
    for (let i = 0; i < 9; i++) {
        S[i] = pA.S[i] + (pB.S[i] - pA.S[i]) * u;
    }
    const M = _vxlrMul3x3Row(R, S);
    return [
        M[0], M[1], M[2], a[3] + (b[3] - a[3]) * u,
        M[3], M[4], M[5], a[7] + (b[7] - a[7]) * u,
        M[6], M[7], M[8], a[11] + (b[11] - a[11]) * u
    ];
}

export function vxlInterpMatrix3x4(mA, mB, t) {
    return _vxlrInterpMatrix3x4(mA, mB, t);
}

/**
 * Decomposes a row-major 3x4 matrix into translation, Euler ZYX (roll, pitch, yaw in deg),
 * scale (column lengths with reflection sign), determinant, and orthonormality flag.
 */
export function vxlDecomposeMatrix3x4(m12) {
    const m = Array.isArray(m12) && m12.length >= 12 ? m12 : _VXLR_IDENTITY_3X4;
    const m3 = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
    const sx = Math.hypot(m[0], m[4], m[8]);
    const sy = Math.hypot(m[1], m[5], m[9]);
    let sz = Math.hypot(m[2], m[6], m[10]);
    const { R, det } = _vxlrPolarDecompose3x3(m3);
    if (det < 0) sz = -sz;

    // Intrinsic Z-Y-X (roll=X, pitch=Y, yaw=Z)
    const sinP = Math.max(-1, Math.min(1, -R[6]));
    const pitch = Math.asin(sinP);
    let roll, yaw;
    if (Math.abs(Math.cos(pitch)) > 1e-5) {
        roll = Math.atan2(R[7], R[8]);
        yaw = Math.atan2(R[3], R[0]);
    } else {
        roll = Math.atan2(-R[5], R[4]);
        yaw = 0;
    }
    const r2d = 180 / Math.PI;
    const rtr = _vxlrMul3x3Row(_vxlrTranspose3x3(m3), m3);
    let err = 0;
    for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
            err = Math.max(err, Math.abs(rtr[r * 3 + c] - (r === c ? 1 : 0)));
        }
    }
    return {
        translation: [m[3], m[7], m[11]],
        eulerDeg: [roll * r2d, pitch * r2d, yaw * r2d],
        scale: [sx, sy, sz],
        det,
        isOrthonormal: det > 0 && err < 0.02
    };
}

function _vxlrMul3x4(a, b) {
    return [
        a[0] * b[0] + a[1] * b[4] + a[2] * b[8],
        a[0] * b[1] + a[1] * b[5] + a[2] * b[9],
        a[0] * b[2] + a[1] * b[6] + a[2] * b[10],
        a[0] * b[3] + a[1] * b[7] + a[2] * b[11] + a[3],
        a[4] * b[0] + a[5] * b[4] + a[6] * b[8],
        a[4] * b[1] + a[5] * b[5] + a[6] * b[9],
        a[4] * b[2] + a[5] * b[6] + a[6] * b[10],
        a[4] * b[3] + a[5] * b[7] + a[6] * b[11] + a[7],
        a[8] * b[0] + a[9] * b[4] + a[10] * b[8],
        a[8] * b[1] + a[9] * b[5] + a[10] * b[9],
        a[8] * b[2] + a[9] * b[6] + a[10] * b[10],
        a[8] * b[3] + a[9] * b[7] + a[10] * b[11] + a[11]
    ];
}

function _vxlrRotZAround(angleRad, px, py, pz) {
    const c = Math.cos(angleRad);
    const s = Math.sin(angleRad);
    return [
        c, -s, 0, px - c * px + s * py,
        s, c, 0, py - s * px - c * py,
        0, 0, 1, 0
    ];
}

function _vxlrRotYAround(angleRad, px, py, pz) {
    const c = Math.cos(angleRad);
    const s = Math.sin(angleRad);
    return [
        c, 0, s, px - c * px - s * pz,
        0, 1, 0, 0,
        -s, 0, c, pz + s * px - c * pz
    ];
}

function _vxlr3x4ToColMat4(m) {
    return new Float32Array([
        m[0], m[4], m[8], 0,
        m[1], m[5], m[9], 0,
        m[2], m[6], m[10], 0,
        m[3], m[7], m[11], 1
    ]);
}

function _vxlr3x4ToNormalColMat3(m) {
    const inv = _vxlrInvert3x3Row([m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]]);
    if (!inv) {
        return new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    }
    // Transpose of row-major inv expressed in column-major == inv itself!
    return new Float32Array([
        inv[0], inv[1], inv[2],
        inv[3], inv[4], inv[5],
        inv[6], inv[7], inv[8]
    ]);
}

function _vxlrMulMat4Col(a, b) {
    const out = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
        const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3];
        out[c * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
        out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
        out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
        out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
    }
    return out;
}

function _vxlrBuildCameraMatrices(state, width, height) {
    const aspect = Math.max(0.05, width / Math.max(1, height));
    const yaw = (state.yawDeg * Math.PI) / 180;
    const pitch = (Math.max(-89.5, Math.min(89.5, state.pitchDeg)) * Math.PI) / 180;
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);

    // Direction FROM target TO eye (Z-up right-handed)
    const fx = cp * cy;
    const fy = cp * sy;
    const fz = sp;

    // Right vector = normalize(worldUp(0,0,1) x forward(f)) -> (-sy, cy, 0)
    const rx = -sy;
    const ry = cy;
    const rz = 0;

    // Camera Up = forward x right
    const ux = fy * rz - fz * ry;
    const uy = fz * rx - fx * rz;
    const uz = fx * ry - fy * rx;

    const radius = Math.max(state.worstRadius || 12, 0.5);
    const halfH = (radius * 1.18) / Math.max(0.1, Math.min(32, state.zoom || 1));
    const halfW = halfH * aspect;

    // Pan in world-space camera plane (normalized by ortho extent)
    const tx = state.worstCenter[0] - rx * state.panX * halfH * 2 - ux * state.panY * halfH * 2;
    const ty = state.worstCenter[1] - ry * state.panX * halfH * 2 - uy * state.panY * halfH * 2;
    const tz = state.worstCenter[2] - rz * state.panX * halfH * 2 - uz * state.panY * halfH * 2;

    const camDist = radius * 6.0;
    const ex = tx + fx * camDist;
    const ey = ty + fy * camDist;
    const ez = tz + fz * camDist;

    // OpenGL lookAt column-major (camera looks along -f)
    const view = new Float32Array([
        rx, ux, fx, 0,
        ry, uy, fy, 0,
        rz, uz, fz, 0,
        -(rx * ex + ry * ey + rz * ez),
        -(ux * ex + uy * ey + uz * ez),
        -(fx * ex + fy * ey + fz * ez),
        1
    ]);

    const near = 0.01;
    const far = radius * 16.0;
    const rl = 1 / halfW;
    const tb = 1 / halfH;
    const fn = 1 / (far - near);
    const proj = new Float32Array([
        rl, 0, 0, 0,
        0, tb, 0, 0,
        0, 0, -2 * fn, 0,
        0, 0, -(far + near) * fn, 1
    ]);

    const vp = _vxlrMulMat4Col(proj, view);
    return {
        view,
        proj,
        vp,
        right: [rx, ry, rz],
        up: [ux, uy, uz],
        viewDir: [fx, fy, fz],
        target: [tx, ty, tz],
        halfW,
        halfH,
        depthNear: camDist - radius * 1.5,
        depthFar: camDist + radius * 1.5
    };
}

function _vxlrComputeLightDirWorld(state) {
    const rawAz = Number(state.lightAz);
    const rawEl = Number(state.lightEl);
    const rawYaw = Number(state.yawDeg);
    const baseAz = Number.isFinite(rawAz) ? rawAz : 311;
    const yawDeg = Number.isFinite(rawYaw) ? rawYaw : 45;
    // Anchor default azimuth horizontally to camera yaw while keeping elevation above ground Z=0
    // so orbiting or rotating facings recalculates lighting and shadows like a fixed isometric sun.
    const effAzDeg = state.lightFrame === 'world' ? baseAz : (yawDeg + baseAz);
    const az = effAzDeg * (Math.PI / 180);
    const el = (Math.max(-85, Math.min(89, Number.isFinite(rawEl) ? rawEl : 21))) * (Math.PI / 180);
    const ce = Math.cos(el);
    return [ce * Math.cos(az), ce * Math.sin(az), Math.sin(el)];
}

function _vxlrBuildShadowProjMat4Col(lightDir, groundZ) {
    // Project along lightDir onto z = groundZ, clamping Lz >= 0.28 for stability
    let lx = lightDir[0];
    let ly = lightDir[1];
    let lz = lightDir[2];
    if (lz < 0.28) {
        const horiz = Math.hypot(lx, ly) || 1;
        const scale = Math.sqrt(1 - 0.28 * 0.28) / horiz;
        lx *= scale;
        ly *= scale;
        lz = 0.28;
    }
    const sx = -lx / lz;
    const sy = -ly / lz;
    const zLift = groundZ + 0.004;
    // x' = x + sx * (z - groundZ), y' = y + sy * (z - groundZ), z' = zLift
    return new Float32Array([
        1, 0, 0, 0,
        0, 1, 0, 0,
        sx, sy, 0, 0,
        -sx * groundZ, -sy * groundZ, zLift, 1
    ]);
}

function _vxlrResolvePartSectionMatrix(part, sec, frameFloat, interpolateHva, turretYawRad, barrelPitchRad, turretPivot, turretOffsetWorld = 0) {
    const hva = part.hva;
    let m = null;
    if (hva && Array.isArray(hva.matrices) && hva.numFrames > 0 && hva.numSections > 0) {
        const pair = Array.isArray(hva.sectionMapping)
            ? hva.sectionMapping.find((p) => p && p.vxlSectionIndex === sec.index)
            : null;
        const hIdx = pair && pair.hvaSectionIndex !== null && pair.hvaSectionIndex !== undefined
            ? pair.hvaSectionIndex
            : null;
        if (hIdx !== null && hIdx >= 0 && hIdx < hva.numSections) {
            const maxF = hva.numFrames - 1;
            const clamped = Math.max(0, Math.min(maxF, frameFloat));
            const f0 = Math.floor(clamped);
            const frac = clamped - f0;
            const m0 = hva.matrices[f0 * hva.numSections + hIdx];
            if (interpolateHva && frac > 1e-4 && f0 < maxF) {
                const m1 = hva.matrices[(f0 + 1) * hva.numSections + hIdx];
                m = _vxlrInterpMatrix3x4(m0, m1, frac);
            } else {
                m = m0 ? m0.slice(0, 12) : _VXLR_IDENTITY_3X4.slice();
            }
            const sc = Number.isFinite(sec.scale) ? sec.scale : 1.0;
            m[3] *= sc;
            m[7] *= sc;
            m[11] *= sc;
        }
    }
    if (!m) {
        m = Array.isArray(sec.transform) && sec.transform.length >= 12
            ? sec.transform.slice(0, 12)
            : _VXLR_IDENTITY_3X4.slice();
    }

    const role = String(part.role || '').toLowerCase();
    if (role === 'barrel' && Math.abs(barrelPitchRad) > 1e-5) {
        const rPitch = _vxlrRotYAround(-barrelPitchRad, m[3], m[7], m[11]);
        m = _vxlrMul3x4(rPitch, m);
    }
    if ((role === 'turret' || role === 'barrel') && Math.abs(turretYawRad) > 1e-5) {
        const pv = turretPivot || [m[3], m[7], m[11]];
        const rYaw = _vxlrRotZAround(turretYawRad, pv[0], pv[1], pv[2]);
        m = _vxlrMul3x4(rYaw, m);
    }
    if ((role === 'turret' || role === 'barrel') && Number.isFinite(turretOffsetWorld) && Math.abs(turretOffsetWorld) > 1e-6) {
        m = m.slice(0, 12);
        m[3] += turretOffsetWorld;
    }
    return m;
}

function _vxlrBoxDownscaleRgba(src, srcW, srcH, dstW, dstH, ss) {
    if (ss <= 1 && srcW === dstW && srcH === dstH) return src;
    const out = new Uint8ClampedArray(dstW * dstH * 4);
    const inv = 1 / (ss * ss);
    for (let y = 0; y < dstH; y++) {
        for (let x = 0; x < dstW; x++) {
            let pr = 0, pg = 0, pb = 0, aSum = 0;
            for (let sy = 0; sy < ss; sy++) {
                const row = (y * ss + sy) * srcW;
                for (let sx = 0; sx < ss; sx++) {
                    const p = (row + (x * ss + sx)) * 4;
                    const a = src[p + 3] / 255;
                    pr += src[p] * a;
                    pg += src[p + 1] * a;
                    pb += src[p + 2] * a;
                    aSum += a;
                }
            }
            const o = (y * dstW + x) * 4;
            const outA = aSum * inv;
            if (aSum > 1e-5) {
                out[o] = Math.min(255, Math.round(pr / aSum));
                out[o + 1] = Math.min(255, Math.round(pg / aSum));
                out[o + 2] = Math.min(255, Math.round(pb / aSum));
                out[o + 3] = Math.min(255, Math.round(outA * 255));
            } else {
                out[o] = 0;
                out[o + 1] = 0;
                out[o + 2] = 0;
                out[o + 3] = 0;
            }
        }
    }
    return out;
}

function _vxlrFlipRgbaY(src, w, h) {
    const out = new Uint8ClampedArray(w * h * 4);
    const rowBytes = w * 4;
    for (let y = 0; y < h; y++) {
        const srcOff = (h - 1 - y) * rowBytes;
        const dstOff = y * rowBytes;
        out.set(src.subarray(srcOff, srcOff + rowBytes), dstOff);
    }
    return out;
}

/* ==========================================================================
   WEBGL2 GLSL 300 ES SHADERS
   ========================================================================== */

const _VXLR_VOXEL_VS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

layout(location = 0) in uvec4 aPosFace;    // x, y, z, faceDir (0..5)
layout(location = 1) in uvec4 aMatInfo;    // colorIdx, normalIdx, ao, flags
layout(location = 2) in ivec4 aSmoothNorm; // cnx, cny, cnz, pad

uniform mat4 uVP;
uniform mat4 uModel;
uniform mat3 uNormalMat;
uniform mat4 uView;
uniform vec3 uMinBounds;
uniform vec3 uBoundScale;
uniform int uNormalType;   // 2 = TS (row 0, mod 36), else RA2 (row 1, 256)
uniform int uNormalSource; // 0 = file, 1 = computed, 2 = flat
uniform int uPassMode;     // 0 = shaded, 1 = pick, 2 = shadow
uniform uint uBaseFaceId;
uniform mat4 uShadowProj;
uniform sampler2D uNormalTex; // 256 x 2 RGBA32F

flat out uint vColorIdx;
flat out float vAo;
flat out vec3 vWorldNormal;
flat out uint vPickId;
out float vViewDist;

  const vec3 F_ORIG[6] = vec3[6](
    vec3(1.0, 0.0, 0.0),
    vec3(0.0, 1.0, 0.0),
    vec3(1.0, 1.0, 0.0),
    vec3(0.0, 0.0, 0.0),
    vec3(0.0, 0.0, 1.0),
    vec3(0.0, 1.0, 0.0)
  );
  const vec3 F_DU[6] = vec3[6](
    vec3(0.0, 1.0, 0.0),
    vec3(0.0,-1.0, 0.0),
    vec3(-1.0,0.0, 0.0),
    vec3(1.0, 0.0, 0.0),
    vec3(1.0, 0.0, 0.0),
    vec3(1.0, 0.0, 0.0)
  );
  const vec3 F_DV[6] = vec3[6](
    vec3(0.0, 0.0, 1.0),
    vec3(0.0, 0.0, 1.0),
    vec3(0.0, 0.0, 1.0),
    vec3(0.0, 0.0, 1.0),
    vec3(0.0, 1.0, 0.0),
    vec3(0.0,-1.0, 0.0)
  );
  const vec3 F_NORM[6] = vec3[6](
    vec3( 1.0, 0.0, 0.0),
    vec3(-1.0, 0.0, 0.0),
    vec3( 0.0, 1.0, 0.0),
    vec3( 0.0,-1.0, 0.0),
    vec3( 0.0, 0.0, 1.0),
    vec3( 0.0, 0.0,-1.0)
  );

void main() {
    uint fDir = min(aPosFace.w, 5u);
    float u = float(gl_VertexID & 1);
    float v = float((gl_VertexID >> 1) & 1);
    vec3 cellCorner = F_ORIG[fDir] + F_DU[fDir] * u + F_DV[fDir] * v;
    vec3 localPos = uMinBounds + (vec3(aPosFace.xyz) + cellCorner) * uBoundScale;
    vec4 worldPos = uModel * vec4(localPos, 1.0);

    if (uPassMode == 2) {
        vec4 shPos = uShadowProj * worldPos;
        gl_Position = uVP * shPos;
        vColorIdx = 0u;
        vAo = 0.0;
        vWorldNormal = vec3(0.0, 0.0, 1.0);
        vPickId = 0u;
        vViewDist = 0.0;
        return;
    }

    gl_Position = uVP * worldPos;
    vColorIdx = aMatInfo.x;
    vAo = float(aMatInfo.z) / 255.0;
    vPickId = uBaseFaceId + uint(gl_InstanceID) + 1u;

    vec4 vpPos = uView * worldPos;
    vViewDist = -vpPos.z;

    vec3 localN = F_NORM[fDir];
    if (uNormalSource == 0) {
        int nIdx = int(aMatInfo.y);
        int row = (uNormalType == 2) ? 0 : 1;
        if (uNormalType == 2) {
            nIdx = clamp(nIdx, 0, 35);
        } else {
            nIdx = clamp(nIdx, 0, 255);
        }
        vec3 tn = texelFetch(uNormalTex, ivec2(nIdx, row), 0).xyz;
        if (dot(tn, tn) > 1e-4) {
            localN = tn;
        }
    } else if (uNormalSource == 1) {
        vec3 sn = vec3(aSmoothNorm.xyz) / 127.0;
        if (dot(sn, sn) > 1e-4) {
            localN = normalize(sn);
        }
    }
    vec3 wn = uNormalMat * localN;
    float wl = length(wn);
    vWorldNormal = (wl > 1e-5) ? (wn / wl) : vec3(0.0, 0.0, 1.0);
}
`;

const _VXLR_VOXEL_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;

flat in uint vColorIdx;
flat in float vAo;
flat in vec3 vWorldNormal;
flat in uint vPickId;
in float vViewDist;

uniform int uPassMode;       // 0 = shaded, 1 = pick, 2 = shadow
uniform int uViewMode;       // 0 = color, 1 = normals, 2 = depth, 3 = sections, 4 = shadow
uniform int uUseVpl;         // 0/1
uniform int uVplSections;    // typically 32
uniform vec3 uLightDir;      // world-space unit vector toward light
uniform vec3 uViewDir;       // world-space unit vector toward camera
uniform float uAmbient;      // 0..1
uniform float uDiffuse;      // 0..1.5
uniform float uSpecular;     // 0..1.5
uniform float uAoStrength;   // 0..1
uniform float uDepthNear;
uniform float uDepthFar;
uniform vec3 uSectionColor;
uniform vec4 uShadowColor;
uniform float uPartAlpha;
uniform sampler2D uPaletteTex; // 256 x 1 RGBA8
uniform usampler2D uVplTex;    // 256 x N R8UI

out vec4 fragColor;

void main() {
    if (uPassMode == 2) {
        fragColor = uShadowColor;
        return;
    }
    if (uPassMode == 1) {
        float r = float(vPickId & 255u) / 255.0;
        float g = float((vPickId >> 8u) & 255u) / 255.0;
        float b = float((vPickId >> 16u) & 255u) / 255.0;
        fragColor = vec4(r, g, b, 1.0);
        return;
    }

    vec3 N = normalize(vWorldNormal);
    vec3 L = normalize(uLightDir);
    vec3 V = normalize(uViewDir);
    float ndotl = max(dot(N, L), 0.0);
    vec3 H = normalize(L + V);
    float ndoth = max(dot(N, H), 0.0);
    float aoFactor = mix(1.0, 1.0 - clamp(vAo, 0.0, 1.0), clamp(uAoStrength, 0.0, 1.0));

    if (uViewMode == 1) {
        // Normals debug mode
        fragColor = vec4(N * 0.5 + 0.5, uPartAlpha);
        return;
    }
    if (uViewMode == 2) {
        // Depth debug mode (closer = brighter)
        float d = 1.0 - clamp((vViewDist - uDepthNear) / max(0.001, uDepthFar - uDepthNear), 0.0, 1.0);
        float shade = mix(0.12, 1.0, d);
        fragColor = vec4(vec3(shade), uPartAlpha);
        return;
    }
    if (uViewMode == 3) {
        // Distinct section/bone color mode
        float k = (0.35 + 0.65 * ndotl) * aoFactor;
        fragColor = vec4(clamp(uSectionColor * k, 0.0, 1.0), uPartAlpha);
        return;
    }

    int cIdx = int(clamp(vColorIdx, 0u, 255u));
    if (uUseVpl != 0 && uVplSections > 0) {
        float diff = uAmbient * 0.65 + ndotl * (uDiffuse * 1.15);
        float spec = pow(ndoth, 16.0) * (uSpecular * 1.1);
        float rawSection = floor(16.0 * (diff + spec) * (float(uVplSections) / 32.0));
        int s = clamp(int(rawSection), 0, uVplSections - 1);
        uint mapped = texelFetch(uVplTex, ivec2(cIdx, s), 0).r;
        vec3 palRgb = texelFetch(uPaletteTex, ivec2(int(mapped), 0), 0).rgb;
        fragColor = vec4(clamp(palRgb * aoFactor, 0.0, 1.0), uPartAlpha);
        return;
    }

    vec3 baseRgb = texelFetch(uPaletteTex, ivec2(cIdx, 0), 0).rgb;
    float specTerm = pow(ndoth, 20.0) * uSpecular * 0.55;
    vec3 lit = (baseRgb * (uAmbient + uDiffuse * ndotl) + vec3(specTerm)) * aoFactor;
    fragColor = vec4(clamp(lit, 0.0, 1.0), uPartAlpha);
}
`;

const _VXLR_LINE_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec4 aColor;
uniform mat4 uVP;
out vec4 vColor;
void main() {
    gl_Position = uVP * vec4(aPos, 1.0);
    vColor = aColor;
}
`;

const _VXLR_LINE_FS = `#version 300 es
precision highp float;
in vec4 vColor;
uniform float uAlphaScale;
out vec4 fragColor;
void main() {
    fragColor = vec4(vColor.rgb, vColor.a * uAlphaScale);
}
`;

function _vxlrCompileShader(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(sh) || 'shader compile failed';
        gl.deleteShader(sh);
        throw new Error(log);
    }
    return sh;
}

function _vxlrCreateProgram(gl, vsSrc, fsSrc) {
    const vs = _vxlrCompileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = _vxlrCompileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(prog) || 'program link failed';
        gl.deleteProgram(prog);
        throw new Error(log);
    }
    return prog;
}

/* ==========================================================================
   LINE GEOMETRY BUILDERS (ISO GRID, AXES, BBOX, HVA BONES)
   ========================================================================== */

function _vxlrPushLine(arr, x0, y0, z0, x1, y1, z1, r, g, b, a) {
    arr.push(x0, y0, z0, r, g, b, a, x1, y1, z1, r, g, b, a);
}

// Ground reference grid in voxel units. One game cell is an isometric diamond of
// 48 px (Tiberian Sun) or 60 px (Red Alert 2) in width; along the ground axes the
// cell side is that width divided by sqrt(2), so a Red Alert 2 cell is 1.25x a
// Tiberian Sun cell. The grid is anchored on the model origin: the central cell
// spans [-side/2, +side/2] on both axes.
const _VXLR_CELL_SIDE_VOXELS = {
    ts: 48 / Math.SQRT2,
    ra2: 60 / Math.SQRT2
};

function _vxlrBuildIsoGridVerts(mode, groundZ, _center, radius) {
    if (mode !== 'ts' && mode !== 'ra2') return null;
    const step = _VXLR_CELL_SIDE_VOXELS[mode];
    const half = step * 0.5;
    const ringCells = Math.max(1, Math.min(4, Math.ceil((radius * 1.3) / step)));
    const z = groundZ - 0.01;
    const arr = [];
    const extent = half + ringCells * step;
    const side = [0.82, 0.90, 1.0, 0.55];
    const accent = mode === 'ra2' ? [0.0, 1.0, 0.667, 1.0] : [0.22, 0.74, 0.97, 1.0];
    const accentSoft = [accent[0], accent[1], accent[2], 0.55];

    // Surrounding reference cells (every boundary line except the central cell border)
    for (let i = -ringCells; i <= ringCells + 1; i++) {
        if (i === 0 || i === 1) continue;
        const o = (i - 0.5) * step;
        _vxlrPushLine(arr, o, -extent, z, o, extent, z, side[0], side[1], side[2], side[3]);
        _vxlrPushLine(arr, -extent, o, z, extent, o, z, side[0], side[1], side[2], side[3]);
    }

    // Central 1x1 cell: high-visibility border drawn twice with a hairline inset for weight
    const inset = Math.max(0.12, step * 0.006);
    for (const d of [0, inset]) {
        const a = -half + d;
        const b = half - d;
        _vxlrPushLine(arr, a, a, z, b, a, z, accent[0], accent[1], accent[2], accent[3]);
        _vxlrPushLine(arr, b, a, z, b, b, z, accent[0], accent[1], accent[2], accent[3]);
        _vxlrPushLine(arr, b, b, z, a, b, z, accent[0], accent[1], accent[2], accent[3]);
        _vxlrPushLine(arr, a, b, z, a, a, z, accent[0], accent[1], accent[2], accent[3]);
    }

    // Cross diagonals and axis ticks through the cell centre
    _vxlrPushLine(arr, -half, -half, z, half, half, z, accentSoft[0], accentSoft[1], accentSoft[2], accentSoft[3]);
    _vxlrPushLine(arr, -half, half, z, half, -half, z, accentSoft[0], accentSoft[1], accentSoft[2], accentSoft[3]);
    _vxlrPushLine(arr, -half, 0, z, half, 0, z, accentSoft[0], accentSoft[1], accentSoft[2], 0.3);
    _vxlrPushLine(arr, 0, -half, z, 0, half, z, accentSoft[0], accentSoft[1], accentSoft[2], 0.3);
    return new Float32Array(arr);
}

function _vxlrBboxEdgeMidpoints(bMin, bMax) {
    const x0 = bMin[0], y0 = bMin[1], z0 = bMin[2];
    const x1 = bMax[0], y1 = bMax[1], z1 = bMax[2];
    const mx = (x0 + x1) * 0.5;
    const my = (y0 + y1) * 0.5;
    const mz = (z0 + z1) * 0.5;
    return [
        [mx, y0, z0], [mx, y1, z0], [mx, y0, z1], [mx, y1, z1],
        [x0, my, z0], [x1, my, z0], [x0, my, z1], [x1, my, z1],
        [x0, y0, mz], [x1, y0, mz], [x0, y1, mz], [x1, y1, mz]
    ];
}

function _vxlrBuildAxesAndBboxVerts(bMin, bMax) {
    const arr = [];
    const x0 = bMin[0], y0 = bMin[1], z0 = bMin[2];
    const x1 = bMax[0], y1 = bMax[1], z1 = bMax[2];
    if (x1 > x0 || y1 > y0 || z1 > z0) {
        const cr = 0.0, cg = 1.0, cb = 0.67, ca = 0.52;
        // Bottom loop
        _vxlrPushLine(arr, x0, y0, z0, x1, y0, z0, cr, cg, cb, ca);
        _vxlrPushLine(arr, x1, y0, z0, x1, y1, z0, cr, cg, cb, ca);
        _vxlrPushLine(arr, x1, y1, z0, x0, y1, z0, cr, cg, cb, ca);
        _vxlrPushLine(arr, x0, y1, z0, x0, y0, z0, cr, cg, cb, ca);
        // Top loop
        _vxlrPushLine(arr, x0, y0, z1, x1, y0, z1, cr, cg, cb, ca);
        _vxlrPushLine(arr, x1, y0, z1, x1, y1, z1, cr, cg, cb, ca);
        _vxlrPushLine(arr, x1, y1, z1, x0, y1, z1, cr, cg, cb, ca);
        _vxlrPushLine(arr, x0, y1, z1, x0, y0, z1, cr, cg, cb, ca);
        // Verticals
        _vxlrPushLine(arr, x0, y0, z0, x0, y0, z1, cr, cg, cb, ca);
        _vxlrPushLine(arr, x1, y0, z0, x1, y0, z1, cr, cg, cb, ca);
        _vxlrPushLine(arr, x1, y1, z0, x1, y1, z1, cr, cg, cb, ca);
        _vxlrPushLine(arr, x0, y1, z0, x0, y1, z1, cr, cg, cb, ca);
        // Bright white 3D alignment ticks at the midpoint of each of the 12 edges
        const span = Math.max(x1 - x0, y1 - y0, z1 - z0, 1);
        const tick = Math.max(0.14, Math.min(0.65, span * 0.028));
        const mids = _vxlrBboxEdgeMidpoints(bMin, bMax);
        for (let i = 0; i < mids.length; i++) {
            const p = mids[i];
            _vxlrPushLine(arr, p[0] - tick, p[1], p[2], p[0] + tick, p[1], p[2], 1, 1, 1, 1);
            _vxlrPushLine(arr, p[0], p[1] - tick, p[2], p[0], p[1] + tick, p[2], 1, 1, 1, 1);
            _vxlrPushLine(arr, p[0], p[1], p[2] - tick, p[0], p[1], p[2] + tick, 1, 1, 1, 1);
        }
    }
    return new Float32Array(arr);
}

function _vxlrFlattenFrameMatrices(framesMatrices, numFrames, numSections) {
    if (!Array.isArray(framesMatrices) || !(numSections > 0)) return null;
    const frameCount = Math.min(Math.max(1, Math.floor(Number(numFrames) || framesMatrices.length)), framesMatrices.length);
    if (frameCount <= 0) return null;
    const matrices = new Array(frameCount * numSections);
    for (let f = 0; f < frameCount; f++) {
        const row = framesMatrices[f];
        if (!Array.isArray(row) || row.length < numSections) return null;
        for (let s = 0; s < numSections; s++) {
            const m = row[s];
            matrices[f * numSections + s] = Array.isArray(m) && m.length >= 12
                ? m.slice(0, 12)
                : _VXLR_IDENTITY_3X4.slice();
        }
    }
    return { numFrames: frameCount, matrices };
}

function _vxlrBuildOrphanHvaBonesVerts(boneInfo, frameFloat, interpolateHva, radius) {
    if (!boneInfo || !Array.isArray(boneInfo.matrices) || boneInfo.numSections <= 0 || boneInfo.numFrames <= 0) {
        return null;
    }
    const maxF = boneInfo.numFrames - 1;
    const clamped = Math.max(0, Math.min(maxF, frameFloat));
    const f0 = Math.floor(clamped);
    const frac = clamped - f0;
    const arr = [];
    const axisLen = Math.max(1.5, radius * 0.24);
    const boxR = axisLen * 0.26;
    const tScale = Number(boneInfo.translationScale) || 1.0;

    const xf = (m, x, y, z) => [
        m[0] * x + m[1] * y + m[2] * z + m[3] * tScale,
        m[4] * x + m[5] * y + m[6] * z + m[7] * tScale,
        m[8] * x + m[9] * y + m[10] * z + m[11] * tScale
    ];

    const hiddenBones = Array.isArray(boneInfo.hidden) ? boneInfo.hidden : null;
    for (let s = 0; s < boneInfo.numSections; s++) {
        if (hiddenBones && hiddenBones[s]) continue;
        const m0 = boneInfo.matrices[f0 * boneInfo.numSections + s] || _VXLR_IDENTITY_3X4;
        const m = (interpolateHva && frac > 1e-4 && f0 < maxF)
            ? _vxlrInterpMatrix3x4(m0, boneInfo.matrices[(f0 + 1) * boneInfo.numSections + s] || m0, frac)
            : m0;
        const o = xf(m, 0, 0, 0);
        const px = xf(m, axisLen, 0, 0);
        const py = xf(m, 0, axisLen, 0);
        const pz = xf(m, 0, 0, axisLen);

        // Origin connector line
        const sc = _VXLR_SECTION_PALETTE[s % _VXLR_SECTION_PALETTE.length];
        _vxlrPushLine(arr, 0, 0, 0, o[0], o[1], o[2], sc[0], sc[1], sc[2], 0.40);
        // RGB local tripod
        _vxlrPushLine(arr, o[0], o[1], o[2], px[0], px[1], px[2], 1.0, 0.30, 0.30, 0.98);
        _vxlrPushLine(arr, o[0], o[1], o[2], py[0], py[1], py[2], 0.28, 0.96, 0.46, 0.98);
        _vxlrPushLine(arr, o[0], o[1], o[2], pz[0], pz[1], pz[2], 0.32, 0.68, 1.0, 0.98);

        // Compact oriented wireframe cube around bone pivot
        const corners = [
            xf(m, -boxR, -boxR, -boxR), xf(m, boxR, -boxR, -boxR),
            xf(m, boxR, boxR, -boxR), xf(m, -boxR, boxR, -boxR),
            xf(m, -boxR, -boxR, boxR), xf(m, boxR, -boxR, boxR),
            xf(m, boxR, boxR, boxR), xf(m, -boxR, boxR, boxR)
        ];
        const edges = [
            [0, 1], [1, 2], [2, 3], [3, 0],
            [4, 5], [5, 6], [6, 7], [7, 4],
            [0, 4], [1, 5], [2, 6], [3, 7]
        ];
        for (let e = 0; e < edges.length; e++) {
            const a = corners[edges[e][0]];
            const b = corners[edges[e][1]];
            _vxlrPushLine(arr, a[0], a[1], a[2], b[0], b[1], b[2], sc[0], sc[1], sc[2], 0.85);
        }
    }
    return new Float32Array(arr);
}

function _vxlrBuildLightGizmoVerts(lightDir, cam) {
    // Transform world lightDir into gizmo screen/NDC coordinates using camera basis
    const lx = lightDir[0] * cam.right[0] + lightDir[1] * cam.right[1] + lightDir[2] * cam.right[2];
    const ly = lightDir[0] * cam.up[0] + lightDir[1] * cam.up[1] + lightDir[2] * cam.up[2];
    const lz = lightDir[0] * cam.viewDir[0] + lightDir[1] * cam.viewDir[1] + lightDir[2] * cam.viewDir[2];
    const arr = [];
    // Outer ring (16 segments)
    const segs = 16;
    const rad = 0.72;
    for (let i = 0; i < segs; i++) {
        const a0 = (i / segs) * Math.PI * 2;
        const a1 = ((i + 1) / segs) * Math.PI * 2;
        _vxlrPushLine(
            arr,
            Math.cos(a0) * rad, Math.sin(a0) * rad, 0,
            Math.cos(a1) * rad, Math.sin(a1) * rad, 0,
            0.55, 0.65, 0.78, 0.55
        );
    }
    // Crosshairs
    _vxlrPushLine(arr, -0.22, 0, 0, 0.22, 0, 0, 0.55, 0.65, 0.78, 0.45);
    _vxlrPushLine(arr, 0, -0.22, 0, 0, 0.22, 0, 0.55, 0.65, 0.78, 0.45);
    // Sun ray arrow from center toward lightDir
    const ex = lx * 0.68;
    const ey = ly * 0.68;
    const c = lz >= 0 ? [1.0, 0.86, 0.28, 1.0] : [0.40, 0.76, 1.0, 0.90];
    _vxlrPushLine(arr, 0, 0, 0, ex, ey, 0, c[0], c[1], c[2], c[3]);
    // Small diamond head at tip
    const d = 0.13;
    _vxlrPushLine(arr, ex - d, ey, 0, ex, ey + d, 0, c[0], c[1], c[2], c[3]);
    _vxlrPushLine(arr, ex, ey + d, 0, ex + d, ey, 0, c[0], c[1], c[2], c[3]);
    _vxlrPushLine(arr, ex + d, ey, 0, ex, ey - d, 0, c[0], c[1], c[2], c[3]);
    _vxlrPushLine(arr, ex, ey - d, 0, ex - d, ey, 0, c[0], c[1], c[2], c[3]);
    return new Float32Array(arr);
}

/* ==========================================================================
   MAIN RENDERER FACTORY (WEBGL2 WITH AUTOMATIC CANVAS2D FALLBACK)
   ========================================================================== */

export function createVxlRenderer(canvas, initialOpts = {}) {
    if (!canvas) throw new Error('createVxlRenderer requires a canvas element');

    const st = {
        yawDeg: Number.isFinite(Number(initialOpts.yawDeg)) ? Number(initialOpts.yawDeg) : 315,
        pitchDeg: Number.isFinite(Number(initialOpts.pitchDeg)) ? Number(initialOpts.pitchDeg) : 30,
        zoom: Number.isFinite(Number(initialOpts.zoom)) ? Number(initialOpts.zoom) : 1.0,
        panX: Number(initialOpts.panX) || 0,
        panY: Number(initialOpts.panY) || 0,
        bgMode: VXL_BG_MODES.includes(initialOpts.bgMode) ? initialOpts.bgMode : 'blue',
        viewMode: initialOpts.viewMode || 'color', // color | normals | depth | sections | shadow
        normalSource: initialOpts.normalSource || 'file', // file | computed | flat
        useVpl: initialOpts.useVpl !== false,
        showShadow: initialOpts.showShadow !== false,
        showAxes: !!initialOpts.showAxes,
        showBbox: !!initialOpts.showBbox,
        isoGrid: initialOpts.isoGrid || 'off', // off | ts | ra2
        lightFrame: initialOpts.lightFrame === 'world' ? 'world' : 'camera',
        lightAz: Number.isFinite(Number(initialOpts.lightAz)) ? Number(initialOpts.lightAz) : 311,
        lightEl: Number.isFinite(Number(initialOpts.lightEl)) ? Number(initialOpts.lightEl) : 21,
        ambient: Number.isFinite(Number(initialOpts.ambient)) ? Number(initialOpts.ambient) : 35,
        diffuse: Number.isFinite(Number(initialOpts.diffuse)) ? Number(initialOpts.diffuse) : 75,
        specular: Number.isFinite(Number(initialOpts.specular)) ? Number(initialOpts.specular) : 25,
        aoStrength: Number.isFinite(Number(initialOpts.aoStrength)) ? Number(initialOpts.aoStrength) : 40,
        frameFloat: Number(initialOpts.frameFloat) || 0,
        interpolateHva: initialOpts.interpolateHva !== false,
        turretYawDeg: Number(initialOpts.turretYawDeg) || 0,
        barrelPitchDeg: Number(initialOpts.barrelPitchDeg) || 0,
        turretOffsetLeptons: Number(initialOpts.turretOffsetLeptons) || 0,
        defaultCellWidthPx: Number(initialOpts.defaultCellWidthPx) === 48 ? 48 : 60,
        worstBoundsMin: [-12, -12, 0],
        worstBoundsMax: [12, 12, 12],
        worstCenter: [0, 0, 6],
        worstRadius: 16
    };

    let assembly = null;
    let boneOnlyInfo = null;
    let partsData = []; // per part: { info, mesh, visible, sectionVisible: bool[], gpu }
    let paletteRgb8 = new Array(256);
    for (let i = 0; i < 256; i++) paletteRgb8[i] = [i, i, i];
    let normalTables = { ts: null, ra2: null };
    let vplData = null;
    let pickDirty = true;
    let pickSlices = []; // [{ baseId, count, partIdx, secIdx, faceOffset }]
    let lightGizmoUntil = 0;
    let gizmoRafId = null;
    let groundWarnRafId = null;
    let partPulseRafId = null;
    const resolvePartAlpha = (pd, nowMs, isInteractive) => {
        const mode = pd && pd.opacityMode ? pd.opacityMode : 'opaque';
        if (mode === 'half') return { alpha: 0.5, pulsing: false };
        if (mode === 'pulse') {
            if (!isInteractive) return { alpha: 0.5, pulsing: false };
            const wave = 0.5 + 0.5 * Math.cos(nowMs * 0.0028);
            return { alpha: 0.25 + 0.75 * wave, pulsing: true };
        }
        return { alpha: 1.0, pulsing: false };
    };
    const schedulePartPulse = () => {
        if (partPulseRafId !== null || disposed) return;
        partPulseRafId = requestAnimationFrame(() => {
            partPulseRafId = null;
            if (!disposed) render();
        });
    };
    let disposed = false;

    // Attempt WebGL2 initialization first
    let gl = null;
    let backend = 'canvas2d';
    let voxelProg = null;
    let lineProg = null;
    let uLoc = null;
    let lineLoc = null;
    let paletteTex = null;
    let normalTex = null;
    let vplTex = null;
    let lineVao = null;
    let lineVbo = null;
    let pickFbo = null;
    let pickTex = null;
    let pickDepth = null;
    let pickW = 0;
    let pickH = 0;
    let ctx2d = null;
    let last2dPickBuf = null; // Int32Array of faceGlobalId for Canvas2D fallback

    try {
        const candidate = canvas.getContext('webgl2', {
            alpha: true,
            antialias: true,
            depth: true,
            stencil: true,
            premultipliedAlpha: false,
            preserveDrawingBuffer: true
        });
        if (candidate) {
            gl = candidate;
            voxelProg = _vxlrCreateProgram(gl, _VXLR_VOXEL_VS, _VXLR_VOXEL_FS);
            lineProg = _vxlrCreateProgram(gl, _VXLR_LINE_VS, _VXLR_LINE_FS);
            uLoc = {
                uVP: gl.getUniformLocation(voxelProg, 'uVP'),
                uModel: gl.getUniformLocation(voxelProg, 'uModel'),
                uNormalMat: gl.getUniformLocation(voxelProg, 'uNormalMat'),
                uView: gl.getUniformLocation(voxelProg, 'uView'),
                uMinBounds: gl.getUniformLocation(voxelProg, 'uMinBounds'),
                uBoundScale: gl.getUniformLocation(voxelProg, 'uBoundScale'),
                uNormalType: gl.getUniformLocation(voxelProg, 'uNormalType'),
                uNormalSource: gl.getUniformLocation(voxelProg, 'uNormalSource'),
                uPassMode: gl.getUniformLocation(voxelProg, 'uPassMode'),
                uBaseFaceId: gl.getUniformLocation(voxelProg, 'uBaseFaceId'),
                uShadowProj: gl.getUniformLocation(voxelProg, 'uShadowProj'),
                uNormalTex: gl.getUniformLocation(voxelProg, 'uNormalTex'),
                uViewMode: gl.getUniformLocation(voxelProg, 'uViewMode'),
                uUseVpl: gl.getUniformLocation(voxelProg, 'uUseVpl'),
                uVplSections: gl.getUniformLocation(voxelProg, 'uVplSections'),
                uLightDir: gl.getUniformLocation(voxelProg, 'uLightDir'),
                uViewDir: gl.getUniformLocation(voxelProg, 'uViewDir'),
                uAmbient: gl.getUniformLocation(voxelProg, 'uAmbient'),
                uDiffuse: gl.getUniformLocation(voxelProg, 'uDiffuse'),
                uSpecular: gl.getUniformLocation(voxelProg, 'uSpecular'),
                uAoStrength: gl.getUniformLocation(voxelProg, 'uAoStrength'),
                uDepthNear: gl.getUniformLocation(voxelProg, 'uDepthNear'),
                uDepthFar: gl.getUniformLocation(voxelProg, 'uDepthFar'),
                uSectionColor: gl.getUniformLocation(voxelProg, 'uSectionColor'),
                uShadowColor: gl.getUniformLocation(voxelProg, 'uShadowColor'),
                uPartAlpha: gl.getUniformLocation(voxelProg, 'uPartAlpha'),
                uPaletteTex: gl.getUniformLocation(voxelProg, 'uPaletteTex'),
                uVplTex: gl.getUniformLocation(voxelProg, 'uVplTex')
            };
            lineLoc = {
                uVP: gl.getUniformLocation(lineProg, 'uVP'),
                uAlphaScale: gl.getUniformLocation(lineProg, 'uAlphaScale')
            };

            // Palette texture (256 x 1 RGBA8)
            paletteTex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, paletteTex);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

            // Normal lookup texture (256 x 2 RGBA32F)
            normalTex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, normalTex);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            const initNorm = new Float32Array(256 * 2 * 4);
            for (let i = 0; i < 512; i++) {
                initNorm[i * 4 + 2] = 1.0;
            }
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256, 2, 0, gl.RGBA, gl.FLOAT, initNorm);

            // VPL lookup texture (256 x 1 placeholder R8UI)
            vplTex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, vplTex);
            gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            const idVpl = new Uint8Array(256);
            for (let i = 0; i < 256; i++) idVpl[i] = i;
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, 256, 1, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, idVpl);

            // Reusable line VAO/VBO
            lineVao = gl.createVertexArray();
            lineVbo = gl.createBuffer();
            gl.bindVertexArray(lineVao);
            gl.bindBuffer(gl.ARRAY_BUFFER, lineVbo);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
            gl.enableVertexAttribArray(1);
            gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12);
            gl.bindVertexArray(null);

            backend = 'webgl2';
        }
    } catch (err) {
        console.warn('[vxl_renderer] WebGL2 unavailable, falling back to Canvas2D:', err);
        gl = null;
        backend = 'canvas2d';
    }

    if (!gl) {
        ctx2d = canvas.getContext('2d', { willReadFrequently: true });
    }

    const uploadPaletteTex = () => {
        if (!gl || !paletteTex) return;
        const data = new Uint8Array(256 * 4);
        for (let i = 0; i < 256; i++) {
            const c = paletteRgb8[i] || [0, 0, 0];
            data[i * 4] = c[0];
            data[i * 4 + 1] = c[1];
            data[i * 4 + 2] = c[2];
            data[i * 4 + 3] = 255;
        }
        gl.bindTexture(gl.TEXTURE_2D, paletteTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    };

    const uploadNormalTex = () => {
        if (!gl || !normalTex) return;
        const data = new Float32Array(256 * 2 * 4);
        const tsArr = normalTables.ts;
        const ra2Arr = normalTables.ra2;
        for (let i = 0; i < 256; i++) {
            const tn = (Array.isArray(tsArr) && tsArr.length > 0)
                ? tsArr[Math.min(i, tsArr.length - 1)]
                : [0, 0, 1];
            data[i * 4] = Number(tn[0]) || 0;
            data[i * 4 + 1] = Number(tn[1]) || 0;
            data[i * 4 + 2] = Number(tn[2]) || 0;
            data[i * 4 + 3] = 0;

            const rn = (Array.isArray(ra2Arr) && ra2Arr.length > 0)
                ? ra2Arr[Math.min(i, ra2Arr.length - 1)]
                : [0, 0, 1];
            const o2 = (256 + i) * 4;
            data[o2] = Number(rn[0]) || 0;
            data[o2 + 1] = Number(rn[1]) || 0;
            data[o2 + 2] = Number(rn[2]) || 0;
            data[o2 + 3] = 0;
        }
        gl.bindTexture(gl.TEXTURE_2D, normalTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 256, 2, 0, gl.RGBA, gl.FLOAT, data);
    };

    const uploadVplTex = () => {
        if (!gl || !vplTex) return;
        gl.bindTexture(gl.TEXTURE_2D, vplTex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        if (vplData && vplData.sectionCount > 0 && vplData.tables.byteLength >= vplData.sectionCount * 256) {
            gl.texImage2D(
                gl.TEXTURE_2D, 0, gl.R8UI, 256, vplData.sectionCount, 0,
                gl.RED_INTEGER, gl.UNSIGNED_BYTE, vplData.tables
            );
        } else {
            const idVpl = new Uint8Array(256);
            for (let i = 0; i < 256; i++) idVpl[i] = i;
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, 256, 1, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, idVpl);
        }
    };

    const freePartGpu = (pd) => {
        if (!gl || !pd || !pd.gpu) return;
        if (Array.isArray(pd.gpu.vaos)) {
            pd.gpu.vaos.forEach((v) => { if (v) gl.deleteVertexArray(v); });
        }
        if (pd.gpu.vbo) gl.deleteBuffer(pd.gpu.vbo);
        pd.gpu = null;
    };

    const uploadPartMeshGpu = (pd) => {
        if (!gl || !pd || !pd.mesh) return;
        freePartGpu(pd);
        const mesh = pd.mesh;
        const vbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, mesh.faceData, gl.STATIC_DRAW);

        const vaos = new Array(mesh.sections.length);
        for (let i = 0; i < mesh.sections.length; i++) {
            const ms = mesh.sections[i];
            if (ms.faceCount === 0) {
                vaos[i] = null;
                continue;
            }
            const vao = gl.createVertexArray();
            gl.bindVertexArray(vao);
            gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
            const byteBase = ms.faceOffset * 12;
            gl.enableVertexAttribArray(0);
            gl.vertexAttribIPointer(0, 4, gl.UNSIGNED_BYTE, 12, byteBase);
            gl.vertexAttribDivisor(0, 1);
            gl.enableVertexAttribArray(1);
            gl.vertexAttribIPointer(1, 4, gl.UNSIGNED_BYTE, 12, byteBase + 4);
            gl.vertexAttribDivisor(1, 1);
            gl.enableVertexAttribArray(2);
            gl.vertexAttribIPointer(2, 4, gl.BYTE, 12, byteBase + 8);
            gl.vertexAttribDivisor(2, 1);
            vaos[i] = vao;
        }
        gl.bindVertexArray(null);
        pd.gpu = { vbo, vaos };
    };

    const drawLinesGl = (verts, vpMat, alphaScale = 1.0) => {
        if (!gl || !verts || verts.length < 14) return;
        gl.useProgram(lineProg);
        gl.uniformMatrix4fv(lineLoc.uVP, false, vpMat);
        gl.uniform1f(lineLoc.uAlphaScale, alphaScale);
        gl.bindVertexArray(lineVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, lineVbo);
        gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STREAM_DRAW);
        gl.drawArrays(gl.LINES, 0, verts.length / 7);
        gl.bindVertexArray(null);
    };

    const drawTrisGl = (verts, vpMat, alphaScale = 1.0) => {
        if (!gl || !verts || verts.length < 21) return;
        gl.useProgram(lineProg);
        gl.uniformMatrix4fv(lineLoc.uVP, false, vpMat);
        gl.uniform1f(lineLoc.uAlphaScale, alphaScale);
        gl.bindVertexArray(lineVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, lineVbo);
        gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STREAM_DRAW);
        gl.drawArrays(gl.TRIANGLES, 0, verts.length / 7);
        gl.bindVertexArray(null);
    };

    const clipInfiniteRay2d = (ox, oy, dx, dy, x0, y0, x1, y1) => {
        let t0 = -1e9;
        let t1 = 1e9;
        const checks = [
            [-dx, ox - x0],
            [dx, x1 - ox],
            [-dy, oy - y0],
            [dy, y1 - oy]
        ];
        for (let i = 0; i < 4; i++) {
            const p = checks[i][0];
            const q = checks[i][1];
            if (Math.abs(p) < 1e-8) {
                if (q < 0) return null;
            } else {
                const t = q / p;
                if (p < 0) {
                    if (t > t1) return null;
                    if (t > t0) t0 = t;
                } else {
                    if (t < t0) return null;
                    if (t < t1) t1 = t;
                }
            }
        }
        return t0 <= t1 ? [t0, t1] : null;
    };

    const computeAxisScreenRays = (cam, cssW, cssH) => {
        const orig = projectWithCam(cam, [0, 0, 0], cssW, cssH);
        const span = Math.max(8, st.worstRadius || 12);
        const specs = [
            { label: '+X', dir: [1, 0, 0], hex: '#ff4d5e', rgb: [1.0, 0.302, 0.369] },
            { label: '+Y', dir: [0, 1, 0], hex: '#34f57a', rgb: [0.204, 0.961, 0.478] },
            { label: '+Z', dir: [0, 0, 1], hex: '#38d9ff', rgb: [0.220, 0.851, 1.0] }
        ];
        const rays = specs.map((sp) => {
            const p = projectWithCam(cam, [sp.dir[0] * span, sp.dir[1] * span, sp.dir[2] * span], cssW, cssH);
            const dx = p.x - orig.x;
            const dy = p.y - orig.y;
            const len = Math.hypot(dx, dy);
            return {
                ...sp,
                ux: len > 1e-4 ? dx / len : 0,
                uy: len > 1e-4 ? dy / len : 0,
                valid: len > 1e-4,
                depth: p.depth
            };
        });
        rays.sort((a, b) => b.depth - a.depth);
        return { orig, rays };
    };

    const pushScreenRibbonNdc = (out, ax, ay, bx, by, halfW, cssW, cssH, r, g, b, a) => {
        const dx = bx - ax;
        const dy = by - ay;
        const len = Math.hypot(dx, dy);
        if (len < 0.25) return;
        const nx = (-dy / len) * halfW;
        const ny = (dx / len) * halfW;
        const toX = (px) => (px / cssW) * 2 - 1;
        const toY = (py) => 1 - (py / cssH) * 2;
        const x0 = toX(ax + nx), y0 = toY(ay + ny);
        const x1 = toX(ax - nx), y1 = toY(ay - ny);
        const x2 = toX(bx - nx), y2 = toY(by - ny);
        const x3 = toX(bx + nx), y3 = toY(by + ny);
        out.push(
            x0, y0, 0, r, g, b, a,
            x1, y1, 0, r, g, b, a,
            x2, y2, 0, r, g, b, a,
            x0, y0, 0, r, g, b, a,
            x2, y2, 0, r, g, b, a,
            x3, y3, 0, r, g, b, a
        );
    };

    const buildInfiniteAxesClipTris = (cam, cssW, cssH) => {
        const { orig, rays } = computeAxisScreenRays(cam, cssW, cssH);
        const out = [];
        const dash = 7;
        const step = 13;
        for (let i = 0; i < rays.length; i++) {
            const ray = rays[i];
            if (!ray.valid) continue;
            const clip = clipInfiniteRay2d(orig.x, orig.y, ray.ux, ray.uy, -4, -4, cssW + 4, cssH + 4);
            if (!clip) continue;
            const negStart = clip[0];
            const negEnd = Math.min(0, clip[1]);
            if (negEnd > negStart + 0.5) {
                const total = negEnd - negStart;
                const count = Math.min(280, Math.ceil(total / step));
                const stride = total / Math.max(1, count);
                const segLen = Math.min(dash, stride * 0.54);
                for (let k = 0; k < count; k++) {
                    const tB = negEnd - k * stride;
                    const tA = Math.max(negStart, tB - segLen);
                    const ax = orig.x + ray.ux * tA;
                    const ay = orig.y + ray.uy * tA;
                    const bx = orig.x + ray.ux * tB;
                    const by = orig.y + ray.uy * tB;
                    pushScreenRibbonNdc(out, ax, ay, bx, by, 1.45, cssW, cssH, 0.035, 0.051, 0.086, 0.42);
                    pushScreenRibbonNdc(out, ax, ay, bx, by, 0.72, cssW, cssH, ray.rgb[0], ray.rgb[1], ray.rgb[2], 0.46);
                }
            }
            const posStart = Math.max(0, clip[0]);
            const posEnd = clip[1];
            if (posEnd > posStart + 0.5) {
                const ax = orig.x + ray.ux * posStart;
                const ay = orig.y + ray.uy * posStart;
                const bx = orig.x + ray.ux * posEnd;
                const by = orig.y + ray.uy * posEnd;
                pushScreenRibbonNdc(out, ax, ay, bx, by, 2.0, cssW, cssH, 0.035, 0.051, 0.086, 0.78);
                pushScreenRibbonNdc(out, ax, ay, bx, by, 1.08, cssW, cssH, ray.rgb[0], ray.rgb[1], ray.rgb[2], 0.9);
            }
        }
        if (orig.x >= -6 && orig.x <= cssW + 6 && orig.y >= -6 && orig.y <= cssH + 6) {
            const pushDot = (rad, r, g, b, a) => {
                const toX = (px) => (px / cssW) * 2 - 1;
                const toY = (py) => 1 - (py / cssH) * 2;
                const cx = toX(orig.x);
                const cy = toY(orig.y);
                const segs = 10;
                for (let s = 0; s < segs; s++) {
                    const a0 = (s / segs) * Math.PI * 2;
                    const a1 = ((s + 1) / segs) * Math.PI * 2;
                    out.push(
                        cx, cy, 0, r, g, b, a,
                        toX(orig.x + Math.cos(a0) * rad), toY(orig.y + Math.sin(a0) * rad), 0, r, g, b, a,
                        toX(orig.x + Math.cos(a1) * rad), toY(orig.y + Math.sin(a1) * rad), 0, r, g, b, a
                    );
                }
            };
            pushDot(3.6, 0.035, 0.051, 0.086, 0.9);
            pushDot(2.2, 0.973, 0.980, 0.988, 0.95);
        }
        return out.length >= 21 ? new Float32Array(out) : null;
    };

    const drawInfiniteAxesLines2d = (targetCtx, cam, targetW, targetH) => {
        const dpr = Math.max(1, targetW / Math.max(1, canvas.clientWidth || targetW));
        const cssW = Math.max(1, targetW / dpr);
        const cssH = Math.max(1, targetH / dpr);
        const { orig, rays } = computeAxisScreenRays(cam, cssW, cssH);
        targetCtx.save();
        targetCtx.scale(dpr, dpr);
        for (let i = 0; i < rays.length; i++) {
            const ray = rays[i];
            if (!ray.valid) continue;
            const clip = clipInfiniteRay2d(orig.x, orig.y, ray.ux, ray.uy, -4, -4, cssW + 4, cssH + 4);
            if (!clip) continue;
            const negStart = clip[0];
            const negEnd = Math.min(0, clip[1]);
            if (negEnd > negStart + 0.5) {
                targetCtx.save();
                targetCtx.setLineDash([7, 6]);
                targetCtx.strokeStyle = 'rgba(9, 13, 22, 0.42)';
                targetCtx.lineWidth = 2.9;
                targetCtx.beginPath();
                targetCtx.moveTo(orig.x + ray.ux * negEnd, orig.y + ray.uy * negEnd);
                targetCtx.lineTo(orig.x + ray.ux * negStart, orig.y + ray.uy * negStart);
                targetCtx.stroke();
                targetCtx.strokeStyle = ray.hex;
                targetCtx.globalAlpha = 0.46;
                targetCtx.lineWidth = 1.4;
                targetCtx.stroke();
                targetCtx.restore();
            }
            const posStart = Math.max(0, clip[0]);
            const posEnd = clip[1];
            if (posEnd > posStart + 0.5) {
                targetCtx.strokeStyle = 'rgba(9, 13, 22, 0.78)';
                targetCtx.lineWidth = 4.0;
                targetCtx.beginPath();
                targetCtx.moveTo(orig.x + ray.ux * posStart, orig.y + ray.uy * posStart);
                targetCtx.lineTo(orig.x + ray.ux * posEnd, orig.y + ray.uy * posEnd);
                targetCtx.stroke();
                targetCtx.strokeStyle = ray.hex;
                targetCtx.globalAlpha = 0.9;
                targetCtx.lineWidth = 2.1;
                targetCtx.stroke();
                targetCtx.globalAlpha = 1;
            }
        }
        targetCtx.beginPath();
        targetCtx.arc(orig.x, orig.y, 3.6, 0, Math.PI * 2);
        targetCtx.fillStyle = '#090d16';
        targetCtx.fill();
        targetCtx.beginPath();
        targetCtx.arc(orig.x, orig.y, 2.2, 0, Math.PI * 2);
        targetCtx.fillStyle = '#f8fafc';
        targetCtx.fill();
        targetCtx.restore();
    };

    const convexHull2d = (pts) => {
        if (pts.length < 3) return pts;
        const sorted = pts.slice().sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
        const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
        const lower = [];
        for (let i = 0; i < sorted.length; i++) {
            const p = sorted[i];
            while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
            lower.push(p);
        }
        const upper = [];
        for (let i = sorted.length - 1; i >= 0; i--) {
            const p = sorted[i];
            while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
            upper.push(p);
        }
        lower.pop();
        upper.pop();
        return lower.concat(upper);
    };

    const _boxEdges = [
        [0, 1], [1, 3], [3, 2], [2, 0],
        [4, 5], [5, 7], [7, 6], [6, 4],
        [0, 4], [1, 5], [2, 6], [3, 7]
    ];

    const getMeshSectionOccBox = (mesh, ms) => {
        if (!mesh || !ms || !ms.faceCount || !mesh.faceData) return null;
        if (ms.occBox !== undefined) return ms.occBox;
        const fd = mesh.faceData;
        let minX = 256, minY = 256, minZ = 256;
        let maxX = -1, maxY = -1, maxZ = -1;
        const start = ms.faceOffset;
        const end = start + ms.faceCount;
        for (let f = start; f < end; f++) {
            const o = f * 12;
            const vx = fd[o], vy = fd[o + 1], vz = fd[o + 2];
            if (vx < minX) minX = vx;
            if (vy < minY) minY = vy;
            if (vz < minZ) minZ = vz;
            if (vx > maxX) maxX = vx;
            if (vy > maxY) maxY = vy;
            if (vz > maxZ) maxZ = vz;
        }
        ms.occBox = maxX >= 0 ? [minX, minY, minZ, maxX + 1, maxY + 1, maxZ + 1] : null;
        return ms.occBox;
    };

    const getSectionLocalOccBounds = (sec, occBox) => {
        const bMin = sec.minBounds;
        const bs = sec.boundScale;
        if (occBox) {
            return {
                mn: [bMin[0] + occBox[0] * bs[0], bMin[1] + occBox[1] * bs[1], bMin[2] + occBox[2] * bs[2]],
                mx: [bMin[0] + occBox[3] * bs[0], bMin[1] + occBox[4] * bs[1], bMin[2] + occBox[5] * bs[2]]
            };
        }
        const sz = Array.isArray(sec.size) ? sec.size : [0, 0, 0];
        return {
            mn: [bMin[0], bMin[1], bMin[2]],
            mx: (sz[0] > 0 || sz[1] > 0 || sz[2] > 0)
                ? [bMin[0] + sz[0] * bs[0], bMin[1] + sz[1] * bs[1], bMin[2] + sz[2] * bs[2]]
                : (sec.maxBounds ? sec.maxBounds.slice(0, 3) : bMin.slice(0, 3))
        };
    };

    const collectSubGroundPolys = (drawList, planeZ = 0, eps = -0.05) => {
        const polys = [];
        for (let i = 0; i < drawList.length; i++) {
            const d = drawList[i];
            const sec = d.secInfo;
            const m = d.m34;
            if (!sec || !m || !sec.minBounds || !sec.boundScale) continue;
            const { mn, mx } = getSectionLocalOccBounds(sec, d.occBox);
            const corners = new Array(8);
            let minZ = Infinity;
            for (let c = 0; c < 8; c++) {
                const lx = (c & 1) ? mx[0] : mn[0];
                const ly = (c & 2) ? mx[1] : mn[1];
                const lz = (c & 4) ? mx[2] : mn[2];
                const wx = m[0] * lx + m[1] * ly + m[2] * lz + m[3];
                const wy = m[4] * lx + m[5] * ly + m[6] * lz + m[7];
                const wz = m[8] * lx + m[9] * ly + m[10] * lz + m[11];
                corners[c] = [wx, wy, wz];
                if (wz < minZ) minZ = wz;
            }
            if (minZ >= planeZ + eps) continue;
            const xy = [];
            for (let c = 0; c < 8; c++) {
                if (corners[c][2] <= planeZ) xy.push([corners[c][0], corners[c][1]]);
            }
            for (let e = 0; e < _boxEdges.length; e++) {
                const a = corners[_boxEdges[e][0]];
                const b = corners[_boxEdges[e][1]];
                const da = a[2] - planeZ;
                const db = b[2] - planeZ;
                if ((da < 0 && db > 0) || (da > 0 && db < 0)) {
                    const frac = da / (da - db);
                    xy.push([a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac]);
                }
            }
            const hull = convexHull2d(xy);
            if (hull.length >= 3) polys.push(hull);
        }
        return polys;
    };

    const buildSubGroundWarningVerts = (polys, planeZ, nowMs) => {
        const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.0085);
        const fillA = 0.22 + 0.32 * pulse;
        const edgeA = 0.65 + 0.33 * pulse;
        const z = planeZ + 0.03;
        const tris = [];
        const lines = [];
        for (let i = 0; i < polys.length; i++) {
            const h = polys[i];
            const h0 = h[0];
            for (let k = 1; k < h.length - 1; k++) {
                const h1 = h[k];
                const h2 = h[k + 1];
                tris.push(
                    h0[0], h0[1], z, 1.0, 0.12, 0.18, fillA,
                    h1[0], h1[1], z, 1.0, 0.12, 0.18, fillA,
                    h2[0], h2[1], z, 1.0, 0.12, 0.18, fillA
                );
            }
            for (let k = 0; k < h.length; k++) {
                const a = h[k];
                const b = h[(k + 1) % h.length];
                lines.push(
                    a[0], a[1], z + 0.01, 1.0, 0.34, 0.36, edgeA,
                    b[0], b[1], z + 0.01, 1.0, 0.34, 0.36, edgeA
                );
            }
        }
        return {
            tris: tris.length >= 21 ? new Float32Array(tris) : null,
            lines: lines.length >= 14 ? new Float32Array(lines) : null
        };
    };

    const scheduleGroundWarnPulse = () => {
        if (groundWarnRafId !== null || disposed) return;
        groundWarnRafId = requestAnimationFrame(() => {
            groundWarnRafId = null;
            if (!disposed) render();
        });
    };

    const resolveTurretOffsetWorld = () => {
        const lep = Number(st.turretOffsetLeptons) || 0;
        if (!Number.isFinite(lep) || Math.abs(lep) < 1e-6) return 0;
        const cellPx = st.isoGrid === 'ts'
            ? 48
            : (st.isoGrid === 'ra2' ? 60 : (Number(st.defaultCellWidthPx) === 48 ? 48 : 60));
        return lep * (cellPx / (Math.SQRT2 * 256));
    };

    const computeTurretPivot = () => {
        for (let p = 0; p < partsData.length; p++) {
            const pd = partsData[p];
            if (!pd || !pd.info || String(pd.info.role || '').toLowerCase() !== 'turret') continue;
            const sec0 = pd.info.sections && pd.info.sections[0];
            if (!sec0) continue;
            const m = _vxlrResolvePartSectionMatrix(pd.info, sec0, st.frameFloat, st.interpolateHva, 0, 0, null);
            return [m[3], m[7], m[11]];
        }
        return [0, 0, 0];
    };

    const viewModeToInt = (m) => {
        if (m === 'normals') return 1;
        if (m === 'depth') return 2;
        if (m === 'sections') return 3;
        if (m === 'shadow') return 4;
        return 0;
    };

    const normalSourceToInt = (ns) => {
        if (ns === 'computed') return 1;
        if (ns === 'flat') return 2;
        return 0;
    };

    const renderSceneGl = (targetW, targetH, opts = {}) => {
        if (!gl || disposed) return;
        const passMode = opts.passMode || 0; // 0 = shaded, 1 = pick, 2 = shadow-alpha-only
        const cam = _vxlrBuildCameraMatrices(st, targetW, targetH);
        const lightDir = _vxlrComputeLightDirWorld(st, cam);
        const groundZ = st.worstBoundsMin[2];
        const shadowProj = _vxlrBuildShadowProjMat4Col(lightDir, groundZ);
        const turretYawRad = (st.turretYawDeg * Math.PI) / 180;
        const barrelPitchRad = (st.barrelPitchDeg * Math.PI) / 180;
        const turretPivot = computeTurretPivot();
        const turretOffsetWorld = resolveTurretOffsetWorld();

        gl.viewport(0, 0, targetW, targetH);
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(true);
        gl.disable(gl.SCISSOR_TEST);
        gl.stencilMask(0xFF);
        gl.clearStencil(0);

        if (passMode === 1) {
            gl.disable(gl.BLEND);
            gl.disable(gl.STENCIL_TEST);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        } else if (passMode === 2) {
            gl.disable(gl.BLEND);
            gl.enable(gl.STENCIL_TEST);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        } else {
            const bg = opts.clearRgba || _vxlrBgModeToRgba(st.bgMode);
            gl.clearColor(bg[0], bg[1], bg[2], bg[3]);
            gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        }

        // Infinite world axes rendered first so they always stay behind the voxel geometry
        const allowAxes = opts.includeAxes !== undefined ? opts.includeAxes : st.showAxes;
        if (passMode === 0 && allowAxes) {
            const dpr = Math.max(1, targetW / Math.max(1, canvas.clientWidth || targetW));
            const axTris = buildInfiniteAxesClipTris(cam, Math.max(1, targetW / dpr), Math.max(1, targetH / dpr));
            if (axTris) {
                const id4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
                gl.disable(gl.DEPTH_TEST);
                gl.depthMask(false);
                gl.disable(gl.CULL_FACE);
                gl.enable(gl.BLEND);
                gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                drawTrisGl(axTris, id4, 1.0);
                gl.depthMask(true);
                gl.enable(gl.DEPTH_TEST);
            }
        }

        // Background iso grid (before shadows & voxels)
        const allowGrid = opts.includeGrid !== undefined ? opts.includeGrid : (st.isoGrid !== 'off');
        if (passMode === 0 && allowGrid && st.isoGrid !== 'off') {
            const gv = _vxlrBuildIsoGridVerts(st.isoGrid, groundZ, st.worstCenter, st.worstRadius);
            if (gv) {
                gl.enable(gl.BLEND);
                gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                gl.depthMask(false);
                drawLinesGl(gv, cam.vp, 1.0);
                gl.depthMask(true);
            }
        }

        // Prepare draw list of visible sections
        const draws = [];
        let colorSeq = 0;
        let nextBaseId = 0;
        if (passMode === 1) pickSlices = [];

        for (let p = 0; p < partsData.length; p++) {
            const pd = partsData[p];
            if (!pd || !pd.visible || !pd.mesh || !pd.gpu || !pd.info) continue;
            const infoSecs = Array.isArray(pd.info.sections) ? pd.info.sections : [];
            for (let s = 0; s < pd.mesh.sections.length; s++) {
                const ms = pd.mesh.sections[s];
                const vao = pd.gpu.vaos[s];
                if (!vao || ms.faceCount === 0) continue;
                const secIdx = ms.sectionIndex;
                if (pd.sectionVisible && pd.sectionVisible[secIdx] === false) continue;
                const secInfo = (pd.sectionOverrides && pd.sectionOverrides[secIdx]) || infoSecs[secIdx];
                if (!secInfo) continue;

                const m34 = _vxlrResolvePartSectionMatrix(
                    pd.info, secInfo, st.frameFloat, st.interpolateHva,
                    turretYawRad, barrelPitchRad, turretPivot, turretOffsetWorld
                );
                const det = _vxlrDet3(m34[0], m34[1], m34[2], m34[4], m34[5], m34[6], m34[8], m34[9], m34[10]);
                const baseId = nextBaseId;
                if (passMode === 1) {
                    pickSlices.push({
                        baseId,
                        count: ms.faceCount,
                        partIdx: p,
                        secIdx,
                        faceOffset: ms.faceOffset
                    });
                    nextBaseId += ms.faceCount;
                }
                const drawNow = performance.now();
                const alphaInfo = passMode === 0
                    ? resolvePartAlpha(pd, drawNow, !opts.isCapture)
                    : { alpha: 1.0, pulsing: false };
                if (alphaInfo.pulsing) schedulePartPulse();
                draws.push({
                    partIdx: p,
                    alpha: alphaInfo.alpha,
                    vao,
                    faceCount: ms.faceCount,
                    occBox: getMeshSectionOccBox(pd.mesh, ms),
                    secInfo,
                    m34,
                    model: _vxlr3x4ToColMat4(m34),
                    normalMat: _vxlr3x4ToNormalColMat3(m34),
                    flipped: det < 0,
                    baseId,
                    secColor: _VXLR_SECTION_PALETTE[colorSeq % _VXLR_SECTION_PALETTE.length]
                });
                colorSeq += 1;
            }
        }

        if (draws.length > 0) {
            gl.useProgram(voxelProg);
            gl.uniformMatrix4fv(uLoc.uVP, false, cam.vp);
            gl.uniformMatrix4fv(uLoc.uView, false, cam.view);
            gl.uniformMatrix4fv(uLoc.uShadowProj, false, shadowProj);
            gl.uniform1i(uLoc.uNormalSource, normalSourceToInt(st.normalSource));
            gl.uniform1i(uLoc.uViewMode, viewModeToInt(st.viewMode));
            const useVplNow = st.useVpl && vplData && vplData.sectionCount > 0 ? 1 : 0;
            gl.uniform1i(uLoc.uUseVpl, useVplNow);
            gl.uniform1i(uLoc.uVplSections, vplData ? vplData.sectionCount : 0);
            gl.uniform3fv(uLoc.uLightDir, lightDir);
            gl.uniform3fv(uLoc.uViewDir, cam.viewDir);
            gl.uniform1f(uLoc.uAmbient, Math.max(0, Math.min(1, st.ambient / 100)));
            gl.uniform1f(uLoc.uDiffuse, Math.max(0, Math.min(1.5, st.diffuse / 100)));
            gl.uniform1f(uLoc.uSpecular, Math.max(0, Math.min(1.5, st.specular / 100)));
            gl.uniform1f(uLoc.uAoStrength, Math.max(0, Math.min(1, st.aoStrength / 100)));
            gl.uniform1f(uLoc.uDepthNear, cam.depthNear);
            gl.uniform1f(uLoc.uDepthFar, cam.depthFar);

            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, paletteTex);
            gl.uniform1i(uLoc.uPaletteTex, 0);

            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D, normalTex);
            gl.uniform1i(uLoc.uNormalTex, 1);

            gl.activeTexture(gl.TEXTURE2);
            gl.bindTexture(gl.TEXTURE_2D, vplTex);
            gl.uniform1i(uLoc.uVplTex, 2);

            // Stencil-masked projected ground shadow pass (uniform alpha, no double darkening!)
            const wantShadow = passMode === 2 || (
                passMode === 0 && (
                    st.viewMode === 'shadow' ||
                    (opts.includeShadow !== undefined ? opts.includeShadow : st.showShadow)
                )
            );
            if (wantShadow) {
                gl.uniform1i(uLoc.uPassMode, 2);
                if (passMode === 2) {
                    gl.uniform4f(uLoc.uShadowColor, 1, 1, 1, 1);
                    gl.disable(gl.BLEND);
                } else {
                    const alpha = st.viewMode === 'shadow' ? 0.82 : 0.46;
                    gl.uniform4f(uLoc.uShadowColor, 0, 0, 0, alpha);
                    gl.enable(gl.BLEND);
                    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                }
                gl.disable(gl.CULL_FACE);
                gl.depthMask(false);
                gl.enable(gl.STENCIL_TEST);
                gl.stencilFunc(gl.EQUAL, 0, 0xFF);
                gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
                for (let i = 0; i < draws.length; i++) {
                    const d = draws[i];
                    gl.uniformMatrix4fv(uLoc.uModel, false, d.model);
                    gl.uniform3fv(uLoc.uMinBounds, d.secInfo.minBounds);
                    gl.uniform3fv(uLoc.uBoundScale, d.secInfo.boundScale);
                    gl.bindVertexArray(d.vao);
                    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, d.faceCount);
                }
                gl.disable(gl.STENCIL_TEST);
                gl.depthMask(true);
            }

            // Voxel geometry pass (opaque first; translucent reference parts use a per-part depth prepass)
            if (passMode !== 2 && !(passMode === 0 && st.viewMode === 'shadow')) {
                const emitDraw = (d, alphaVal) => {
                    gl.frontFace(d.flipped ? gl.CW : gl.CCW);
                    gl.uniformMatrix4fv(uLoc.uModel, false, d.model);
                    gl.uniformMatrix3fv(uLoc.uNormalMat, false, d.normalMat);
                    gl.uniform3fv(uLoc.uMinBounds, d.secInfo.minBounds);
                    gl.uniform3fv(uLoc.uBoundScale, d.secInfo.boundScale);
                    gl.uniform1i(uLoc.uNormalType, Number(d.secInfo.normalType) || 4);
                    gl.uniform1ui(uLoc.uBaseFaceId, d.baseId);
                    gl.uniform3fv(uLoc.uSectionColor, d.secColor);
                    gl.uniform1f(uLoc.uPartAlpha, alphaVal);
                    gl.bindVertexArray(d.vao);
                    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, d.faceCount);
                };
                gl.disable(gl.BLEND);
                gl.uniform1i(uLoc.uPassMode, passMode === 1 ? 1 : 0);
                gl.enable(gl.CULL_FACE);
                gl.cullFace(gl.BACK);
                const translucentByPart = new Map();
                for (let i = 0; i < draws.length; i++) {
                    const d = draws[i];
                    if (passMode === 0 && d.alpha < 0.995) {
                        let list = translucentByPart.get(d.partIdx);
                        if (!list) { list = []; translucentByPart.set(d.partIdx, list); }
                        list.push(d);
                    } else {
                        emitDraw(d, 1.0);
                    }
                }
                if (translucentByPart.size > 0) {
                    translucentByPart.forEach((list) => {
                        const partAlpha = list[0].alpha;
                        gl.disable(gl.BLEND);
                        gl.colorMask(false, false, false, false);
                        gl.depthMask(true);
                        gl.depthFunc(gl.LESS);
                        for (let i = 0; i < list.length; i++) emitDraw(list[i], partAlpha);
                        gl.colorMask(true, true, true, true);
                        gl.depthMask(false);
                        gl.depthFunc(gl.EQUAL);
                        gl.enable(gl.BLEND);
                        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                        for (let i = 0; i < list.length; i++) emitDraw(list[i], partAlpha);
                    });
                    gl.depthFunc(gl.LEQUAL);
                    gl.depthMask(true);
                    gl.disable(gl.BLEND);
                }
                gl.frontFace(gl.CCW);
                gl.disable(gl.CULL_FACE);
            }
            gl.bindVertexArray(null);
        }

        // Orphan HVA 3D bone axes preview
        if (passMode === 0 && boneOnlyInfo) {
            const bv = _vxlrBuildOrphanHvaBonesVerts(boneOnlyInfo, st.frameFloat, st.interpolateHva, st.worstRadius);
            if (bv) {
                gl.enable(gl.BLEND);
                gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                drawLinesGl(bv, cam.vp, 1.0);
            }
        }

        // Translucent pulsing red ground plane patch where geometry dips below ground Z = 0
        if (passMode === 0 && !opts.isCapture && st.viewMode !== 'shadow' && draws.length > 0) {
            const subPolys = collectSubGroundPolys(draws, 0, -0.05);
            if (subPolys.length > 0) {
                const warn = buildSubGroundWarningVerts(subPolys, 0, performance.now());
                gl.enable(gl.DEPTH_TEST);
                gl.depthFunc(gl.LEQUAL);
                gl.depthMask(false);
                gl.disable(gl.CULL_FACE);
                gl.enable(gl.BLEND);
                gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                if (warn.tris) drawTrisGl(warn.tris, cam.vp, 1.0);
                if (warn.lines) drawLinesGl(warn.lines, cam.vp, 1.0);
                gl.depthMask(true);
                scheduleGroundWarnPulse();
            }
        }

        // Live bounding box overlay (independent from infinite axes)
        const allowBbox = opts.includeBbox !== undefined ? opts.includeBbox : st.showBbox;
        if (passMode === 0 && allowBbox) {
            const liveBbox = getLiveBboxBounds();
            const av = _vxlrBuildAxesAndBboxVerts(liveBbox.min, liveBbox.max);
            gl.enable(gl.BLEND);
            gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
            drawLinesGl(av, cam.vp, 1.0);
        }

        // Transient 1.5s corner light direction gizmo (never rendered into captures!)
        if (passMode === 0 && !opts.isCapture && lightGizmoUntil > 0) {
            const rem = lightGizmoUntil - performance.now();
            if (rem > 0) {
                const alpha = Math.min(1, rem / 350);
                const gSize = Math.max(40, Math.min(72, Math.round(Math.min(targetW, targetH) * 0.22)));
                const pad = 8;
                gl.viewport(Math.max(0, targetW - gSize - pad), Math.max(0, targetH - gSize - pad), gSize, gSize);
                gl.disable(gl.DEPTH_TEST);
                gl.enable(gl.BLEND);
                gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
                const gv = _vxlrBuildLightGizmoVerts(lightDir, cam);
                const id4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
                drawLinesGl(gv, id4, alpha);
                gl.enable(gl.DEPTH_TEST);
                gl.viewport(0, 0, targetW, targetH);
            } else {
                lightGizmoUntil = 0;
            }
        }
    };

    /* ----------------------------------------------------------------------
       CANVAS2D SOFTWARE FALLBACK RENDERER (RDP / NO-GPU ENVIRONMENTS)
       ---------------------------------------------------------------------- */

    const renderScene2d = (targetCtx, targetW, targetH, opts = {}) => {
        if (!targetCtx || disposed) return;
        const isShadowMask = opts.passMode === 2;
        const cam = _vxlrBuildCameraMatrices(st, targetW, targetH);
        const lightDir = _vxlrComputeLightDirWorld(st, cam);
        const groundZ = st.worstBoundsMin[2];
        const shadowProj = _vxlrBuildShadowProjMat4Col(lightDir, groundZ);
        const turretYawRad = (st.turretYawDeg * Math.PI) / 180;
        const barrelPitchRad = (st.barrelPitchDeg * Math.PI) / 180;
        const turretPivot = computeTurretPivot();
        const turretOffsetWorld = resolveTurretOffsetWorld();

        targetCtx.clearRect(0, 0, targetW, targetH);
        if (!isShadowMask) {
            const bg = opts.clearRgba || _vxlrBgModeToRgba(st.bgMode);
            if (bg[3] > 0) {
                targetCtx.fillStyle = `rgba(${Math.round(bg[0] * 255)},${Math.round(bg[1] * 255)},${Math.round(bg[2] * 255)},${bg[3]})`;
                targetCtx.fillRect(0, 0, targetW, targetH);
            }
        }

        const vp = cam.vp;
        const project = (wx, wy, wz) => {
            const cx = vp[0] * wx + vp[4] * wy + vp[8] * wz + vp[12];
            const cy = vp[1] * wx + vp[5] * wy + vp[9] * wz + vp[13];
            const cz = vp[2] * wx + vp[6] * wy + vp[10] * wz + vp[14];
            return [(cx * 0.5 + 0.5) * targetW, (0.5 - cy * 0.5) * targetH, cz];
        };

        const drawLines2d = (verts, alphaScale = 1.0) => {
            if (!verts || verts.length < 14) return;
            targetCtx.lineWidth = 1;
            for (let i = 0; i < verts.length; i += 14) {
                const p0 = project(verts[i], verts[i + 1], verts[i + 2]);
                const p1 = project(verts[i + 7], verts[i + 8], verts[i + 9]);
                const r = Math.round(verts[i + 3] * 255);
                const g = Math.round(verts[i + 4] * 255);
                const b = Math.round(verts[i + 5] * 255);
                const a = verts[i + 6] * alphaScale;
                targetCtx.strokeStyle = `rgba(${r},${g},${b},${a.toFixed(3)})`;
                targetCtx.beginPath();
                targetCtx.moveTo(p0[0], p0[1]);
                targetCtx.lineTo(p1[0], p1[1]);
                targetCtx.stroke();
            }
        };

        const allowAxes2d = opts.includeAxes !== undefined ? opts.includeAxes : st.showAxes;
        if (!isShadowMask && allowAxes2d) {
            drawInfiniteAxesLines2d(targetCtx, cam, targetW, targetH);
        }

        const allowGrid = opts.includeGrid !== undefined ? opts.includeGrid : (st.isoGrid !== 'off');
        if (!isShadowMask && allowGrid && st.isoGrid !== 'off') {
            drawLines2d(_vxlrBuildIsoGridVerts(st.isoGrid, groundZ, st.worstCenter, st.worstRadius), 1.0);
        }

        const wantShadow = isShadowMask || st.viewMode === 'shadow' || (opts.includeShadow !== undefined ? opts.includeShadow : st.showShadow);
        const draws2d = [];
        const quads = [];
        const shadowQuads = [];
        let colorSeq = 0;
        const useVplNow = !!(st.useVpl && vplData && vplData.sectionCount > 0);
        const amb = Math.max(0, Math.min(1, st.ambient / 100));
        const dif = Math.max(0, Math.min(1.5, st.diffuse / 100));
        const spc = Math.max(0, Math.min(1.5, st.specular / 100));
        const aoStr = Math.max(0, Math.min(1, st.aoStrength / 100));
        const hx = lightDir[0] + cam.viewDir[0];
        const hy = lightDir[1] + cam.viewDir[1];
        const hz = lightDir[2] + cam.viewDir[2];
        const hl = Math.hypot(hx, hy, hz) || 1;
        const Hx = hx / hl, Hy = hy / hl, Hz = hz / hl;

        for (let p = 0; p < partsData.length; p++) {
            const pd = partsData[p];
            if (!pd || !pd.visible || !pd.mesh || !pd.info) continue;
            const infoSecs = Array.isArray(pd.info.sections) ? pd.info.sections : [];
            const fd = pd.mesh.faceData;
            for (let s = 0; s < pd.mesh.sections.length; s++) {
                const ms = pd.mesh.sections[s];
                const secIdx = ms.sectionIndex;
                if (pd.sectionVisible && pd.sectionVisible[secIdx] === false) continue;
                const sec = (pd.sectionOverrides && pd.sectionOverrides[secIdx]) || infoSecs[secIdx];
                if (!sec) continue;
                const m = _vxlrResolvePartSectionMatrix(
                    pd.info, sec, st.frameFloat, st.interpolateHva,
                    turretYawRad, barrelPitchRad, turretPivot, turretOffsetWorld
                );
                draws2d.push({ secInfo: sec, m34: m, occBox: getMeshSectionOccBox(pd.mesh, ms) });
                const mb = sec.minBounds;
                const bs = sec.boundScale;
                const secCol = _VXLR_SECTION_PALETTE[colorSeq % _VXLR_SECTION_PALETTE.length];
                const nType = Number(sec.normalType) || 4;
                const nTable = nType === 2 ? normalTables.ts : normalTables.ra2;
                colorSeq += 1;

                const xf = (lx, ly, lz) => [
                    m[0] * lx + m[1] * ly + m[2] * lz + m[3],
                    m[4] * lx + m[5] * ly + m[6] * lz + m[7],
                    m[8] * lx + m[9] * ly + m[10] * lz + m[11]
                ];

                for (let f = 0; f < ms.faceCount; f++) {
                    const o = (ms.faceOffset + f) * 12;
                    const vx = fd[o], vy = fd[o + 1], vz = fd[o + 2];
                    const fDir = Math.min(5, fd[o + 3]);
                    const cIdx = fd[o + 4];
                    const nIdx = fd[o + 5];
                    const ao = fd[o + 6] / 255;

                    const orig = _VXLR_FACE_ORIGINS[fDir];
                    const du = _VXLR_FACE_DU[fDir];
                    const dv = _VXLR_FACE_DV[fDir];
                    const w0 = xf(mb[0] + (vx + orig[0]) * bs[0], mb[1] + (vy + orig[1]) * bs[1], mb[2] + (vz + orig[2]) * bs[2]);
                    const w1 = xf(mb[0] + (vx + orig[0] + du[0]) * bs[0], mb[1] + (vy + orig[1] + du[1]) * bs[1], mb[2] + (vz + orig[2] + du[2]) * bs[2]);
                    const w2 = xf(mb[0] + (vx + orig[0] + du[0] + dv[0]) * bs[0], mb[1] + (vy + orig[1] + du[1] + dv[1]) * bs[1], mb[2] + (vz + orig[2] + du[2] + dv[2]) * bs[2]);
                    const w3 = xf(mb[0] + (vx + orig[0] + dv[0]) * bs[0], mb[1] + (vy + orig[1] + dv[1]) * bs[1], mb[2] + (vz + orig[2] + dv[2]) * bs[2]);

                    if (wantShadow) {
                        const sp = (w) => project(
                            w[0] + shadowProj[8] * w[2] + shadowProj[12],
                            w[1] + shadowProj[9] * w[2] + shadowProj[13],
                            shadowProj[14]
                        );
                        shadowQuads.push([sp(w0), sp(w1), sp(w2), sp(w3)]);
                    }
                    if (isShadowMask || st.viewMode === 'shadow') continue;

                    const p0 = project(w0[0], w0[1], w0[2]);
                    const p1 = project(w1[0], w1[1], w1[2]);
                    const p2 = project(w2[0], w2[1], w2[2]);
                    const p3 = project(w3[0], w3[1], w3[2]);

                    // Screen-space area check (backface skip for speed)
                    const area = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
                    if (area > 0.001) continue;

                    let ln = _VXLR_FACE_NORMALS[fDir];
                    if (st.normalSource === 'file' && Array.isArray(nTable) && nTable.length > 0) {
                        ln = nTable[Math.min(nIdx, nTable.length - 1)] || ln;
                    } else if (st.normalSource === 'computed') {
                        const sx = (fd[o + 8] << 24) >> 24;
                        const sy = (fd[o + 9] << 24) >> 24;
                        const sz = (fd[o + 10] << 24) >> 24;
                        const sl = Math.hypot(sx, sy, sz);
                        if (sl > 0.5) ln = [sx / sl, sy / sl, sz / sl];
                    }
                    let wnx = m[0] * ln[0] + m[1] * ln[1] + m[2] * ln[2];
                    let wny = m[4] * ln[0] + m[5] * ln[1] + m[6] * ln[2];
                    let wnz = m[8] * ln[0] + m[9] * ln[1] + m[10] * ln[2];
                    const wnl = Math.hypot(wnx, wny, wnz) || 1;
                    wnx /= wnl; wny /= wnl; wnz /= wnl;

                    const ndotl = Math.max(0, wnx * lightDir[0] + wny * lightDir[1] + wnz * lightDir[2]);
                    const ndoth = Math.max(0, wnx * Hx + wny * Hy + wnz * Hz);
                    const aoF = 1 - ao * aoStr;
                    let r = 200, g = 200, b = 200;

                    if (st.viewMode === 'normals') {
                        r = Math.round((wnx * 0.5 + 0.5) * 255);
                        g = Math.round((wny * 0.5 + 0.5) * 255);
                        b = Math.round((wnz * 0.5 + 0.5) * 255);
                    } else if (st.viewMode === 'depth') {
                        const zAvg = (p0[2] + p1[2] + p2[2] + p3[2]) * 0.25;
                        const d = Math.max(0.12, Math.min(1, 0.5 - zAvg * 0.5));
                        r = g = b = Math.round(d * 255);
                    } else if (st.viewMode === 'sections') {
                        const k = (0.35 + 0.65 * ndotl) * aoF;
                        r = Math.min(255, Math.round(secCol[0] * k * 255));
                        g = Math.min(255, Math.round(secCol[1] * k * 255));
                        b = Math.min(255, Math.round(secCol[2] * k * 255));
                    } else if (useVplNow) {
                        const sc = vplData.sectionCount;
                        const rawS = Math.floor(16 * ((amb * 0.65 + ndotl * dif * 1.15) + Math.pow(ndoth, 16) * spc * 1.1) * (sc / 32));
                        const sRow = Math.max(0, Math.min(sc - 1, rawS));
                        const mapped = vplData.tables[sRow * 256 + cIdx];
                        const pc = paletteRgb8[mapped] || [0, 0, 0];
                        r = Math.min(255, Math.round(pc[0] * aoF));
                        g = Math.min(255, Math.round(pc[1] * aoF));
                        b = Math.min(255, Math.round(pc[2] * aoF));
                    } else {
                        const pc = paletteRgb8[cIdx] || [0, 0, 0];
                        const spT = Math.pow(ndoth, 20) * spc * 0.55 * 255;
                        r = Math.min(255, Math.round((pc[0] * (amb + dif * ndotl) + spT) * aoF));
                        g = Math.min(255, Math.round((pc[1] * (amb + dif * ndotl) + spT) * aoF));
                        b = Math.min(255, Math.round((pc[2] * (amb + dif * ndotl) + spT) * aoF));
                    }

                    const alphaInfo2d = resolvePartAlpha(pd, performance.now(), !opts.isCapture);
                    if (alphaInfo2d.pulsing) schedulePartPulse();
                    quads.push({
                        z: (p0[2] + p1[2] + p2[2] + p3[2]) * 0.25,
                        p0, p1, p2, p3,
                        fill: `rgb(${r},${g},${b})`,
                        alpha: alphaInfo2d.alpha,
                        partIdx: p,
                        secIdx,
                        localFace: f,
                        faceOffset: ms.faceOffset
                    });
                }
            }
        }

        if (shadowQuads.length > 0) {
            // Render shadow silhouette into scratch canvas so overlapping quads stay uniform alpha
            const shCan = document.createElement('canvas');
            shCan.width = targetW;
            shCan.height = targetH;
            const shCtx = shCan.getContext('2d');
            if (shCtx) {
                shCtx.fillStyle = isShadowMask ? '#ffffff' : '#000000';
                shCtx.beginPath();
                for (let i = 0; i < shadowQuads.length; i++) {
                    const q = shadowQuads[i];
                    shCtx.moveTo(q[0][0], q[0][1]);
                    shCtx.lineTo(q[1][0], q[1][1]);
                    shCtx.lineTo(q[2][0], q[2][1]);
                    shCtx.lineTo(q[3][0], q[3][1]);
                    shCtx.closePath();
                }
                shCtx.fill();
                targetCtx.save();
                targetCtx.globalAlpha = isShadowMask ? 1.0 : (st.viewMode === 'shadow' ? 0.82 : 0.46);
                targetCtx.drawImage(shCan, 0, 0);
                targetCtx.restore();
            }
        }

        if (!isShadowMask && st.viewMode !== 'shadow') {
            quads.sort((a, b) => b.z - a.z);
            for (let i = 0; i < quads.length; i++) {
                const q = quads[i];
                targetCtx.globalAlpha = q.alpha !== undefined ? q.alpha : 1.0;
                targetCtx.fillStyle = q.fill;
                targetCtx.beginPath();
                targetCtx.moveTo(q.p0[0], q.p0[1]);
                targetCtx.lineTo(q.p1[0], q.p1[1]);
                targetCtx.lineTo(q.p2[0], q.p2[1]);
                targetCtx.lineTo(q.p3[0], q.p3[1]);
                targetCtx.closePath();
                targetCtx.fill();
            }
            targetCtx.globalAlpha = 1.0;
            if (!opts.isCapture) {
                last2dPickBuf = quads;
                const subPolys = collectSubGroundPolys(draws2d, 0, -0.05);
                if (subPolys.length > 0) {
                    const pulse = 0.5 + 0.5 * Math.sin(performance.now() * 0.0085);
                    targetCtx.save();
                    targetCtx.fillStyle = `rgba(255, 32, 46, ${(0.22 + 0.30 * pulse).toFixed(3)})`;
                    targetCtx.strokeStyle = `rgba(255, 92, 96, ${(0.66 + 0.32 * pulse).toFixed(3)})`;
                    targetCtx.lineWidth = 1.6;
                    for (let i = 0; i < subPolys.length; i++) {
                        const h = subPolys[i];
                        targetCtx.beginPath();
                        for (let k = 0; k < h.length; k++) {
                            const sp = project(h[k][0], h[k][1], 0.03);
                            if (k === 0) targetCtx.moveTo(sp[0], sp[1]);
                            else targetCtx.lineTo(sp[0], sp[1]);
                        }
                        targetCtx.closePath();
                        targetCtx.fill();
                        targetCtx.stroke();
                    }
                    targetCtx.restore();
                    scheduleGroundWarnPulse();
                }
            }
        }

        if (!isShadowMask && boneOnlyInfo) {
            drawLines2d(_vxlrBuildOrphanHvaBonesVerts(boneOnlyInfo, st.frameFloat, st.interpolateHva, st.worstRadius), 1.0);
        }
        const allowBbox2d = opts.includeBbox !== undefined ? opts.includeBbox : st.showBbox;
        if (!isShadowMask && allowBbox2d) {
            const liveBbox = getLiveBboxBounds();
            drawLines2d(_vxlrBuildAxesAndBboxVerts(liveBbox.min, liveBbox.max), 1.0);
            const mids = _vxlrBboxEdgeMidpoints(liveBbox.min, liveBbox.max);
            targetCtx.save();
            for (let i = 0; i < mids.length; i++) {
                const p = project(mids[i][0], mids[i][1], mids[i][2]);
                const sx = Math.round(p[0]);
                const sy = Math.round(p[1]);
                targetCtx.fillStyle = 'rgba(9, 13, 22, 0.92)';
                targetCtx.fillRect(sx - 2, sy - 2, 5, 5);
                targetCtx.fillStyle = '#ffffff';
                targetCtx.fillRect(sx - 1, sy - 1, 3, 3);
            }
            targetCtx.restore();
        }
    };

    const ensureCanvasResolution = () => {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const cssW = Math.max(1, Math.round(canvas.clientWidth || canvas.width || 280));
        const cssH = Math.max(1, Math.round(canvas.clientHeight || canvas.height || 220));
        const w = Math.max(1, Math.round(cssW * dpr));
        const h = Math.max(1, Math.round(cssH * dpr));
        if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
            pickDirty = true;
        }
        return { w, h, dpr };
    };

    const ensurePickFbo = (w, h) => {
        if (!gl) return false;
        if (pickFbo && pickW === w && pickH === h) return true;
        if (pickFbo) gl.deleteFramebuffer(pickFbo);
        if (pickTex) gl.deleteTexture(pickTex);
        if (pickDepth) gl.deleteRenderbuffer(pickDepth);
        pickW = w;
        pickH = h;
        pickTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, pickTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        pickDepth = gl.createRenderbuffer();
        gl.bindRenderbuffer(gl.RENDERBUFFER, pickDepth);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
        pickFbo = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, pickFbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pickTex, 0);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, pickDepth);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return true;
    };

    let axesHudCanvas = null;
    let afterRenderCb = null;
    let liveBboxDirty = true;
    let cachedLiveBbox = null;

    const getLiveBboxBounds = () => {
        if (!liveBboxDirty && cachedLiveBbox) return cachedLiveBbox;
        liveBboxDirty = false;
        const gMin = [Infinity, Infinity, Infinity];
        const gMax = [-Infinity, -Infinity, -Infinity];
        const turretYawRad = (st.turretYawDeg * Math.PI) / 180;
        const barrelPitchRad = (st.barrelPitchDeg * Math.PI) / 180;
        const turretPivot = computeTurretPivot();
        const turretOffsetWorld = resolveTurretOffsetWorld();
        for (let p = 0; p < partsData.length; p++) {
            const pd = partsData[p];
            if (!pd || !pd.visible || !pd.info || !pd.mesh) continue;
            const infoSecs = Array.isArray(pd.info.sections) ? pd.info.sections : [];
            const fd = pd.mesh.faceData;
            for (let s = 0; s < pd.mesh.sections.length; s++) {
                const ms = pd.mesh.sections[s];
                const secIdx = ms.sectionIndex;
                if (pd.sectionVisible && pd.sectionVisible[secIdx] === false) continue;
                const sec = (pd.sectionOverrides && pd.sectionOverrides[secIdx]) || infoSecs[secIdx];
                if (!sec || !sec.minBounds || !sec.boundScale || !fd || ms.faceCount <= 0) continue;
                const m = _vxlrResolvePartSectionMatrix(
                    pd.info, sec, st.frameFloat, st.interpolateHva,
                    turretYawRad, barrelPitchRad, turretPivot, turretOffsetWorld
                );
                const mb = sec.minBounds;
                const bs = sec.boundScale;
                const rxMin = m[0] >= 0 ? 0 : 1, ryMin = m[1] >= 0 ? 0 : 1, rzMin = m[2] >= 0 ? 0 : 1;
                const gxMin = m[4] >= 0 ? 0 : 1, gyMin = m[5] >= 0 ? 0 : 1, gzMin = m[6] >= 0 ? 0 : 1;
                const bxMin = m[8] >= 0 ? 0 : 1, byMin = m[9] >= 0 ? 0 : 1, bzMin = m[10] >= 0 ? 0 : 1;
                const start = ms.faceOffset;
                const end = start + ms.faceCount;
                for (let f = start; f < end; f++) {
                    const o = f * 12;
                    const vx = fd[o], vy = fd[o + 1], vz = fd[o + 2];
                    const lx0 = mb[0] + (vx + rxMin) * bs[0], ly0 = mb[1] + (vy + ryMin) * bs[1], lz0 = mb[2] + (vz + rzMin) * bs[2];
                    const lx1 = mb[0] + (vx + 1 - rxMin) * bs[0], ly1 = mb[1] + (vy + 1 - ryMin) * bs[1], lz1 = mb[2] + (vz + 1 - rzMin) * bs[2];
                    const wxMin = m[0] * lx0 + m[1] * ly0 + m[2] * lz0 + m[3];
                    const wxMax = m[0] * lx1 + m[1] * ly1 + m[2] * lz1 + m[3];
                    if (wxMin < gMin[0]) gMin[0] = wxMin;
                    if (wxMax > gMax[0]) gMax[0] = wxMax;

                    const px0 = mb[0] + (vx + gxMin) * bs[0], py0 = mb[1] + (vy + gyMin) * bs[1], pz0 = mb[2] + (vz + gzMin) * bs[2];
                    const px1 = mb[0] + (vx + 1 - gxMin) * bs[0], py1 = mb[1] + (vy + 1 - gyMin) * bs[1], pz1 = mb[2] + (vz + 1 - gzMin) * bs[2];
                    const wyMin = m[4] * px0 + m[5] * py0 + m[6] * pz0 + m[7];
                    const wyMax = m[4] * px1 + m[5] * py1 + m[6] * pz1 + m[7];
                    if (wyMin < gMin[1]) gMin[1] = wyMin;
                    if (wyMax > gMax[1]) gMax[1] = wyMax;

                    const zx0 = mb[0] + (vx + bxMin) * bs[0], zy0 = mb[1] + (vy + byMin) * bs[1], zz0 = mb[2] + (vz + bzMin) * bs[2];
                    const zx1 = mb[0] + (vx + 1 - bxMin) * bs[0], zy1 = mb[1] + (vy + 1 - byMin) * bs[1], zz1 = mb[2] + (vz + 1 - bzMin) * bs[2];
                    const wzMin = m[8] * zx0 + m[9] * zy0 + m[10] * zz0 + m[11];
                    const wzMax = m[8] * zx1 + m[9] * zy1 + m[10] * zz1 + m[11];
                    if (wzMin < gMin[2]) gMin[2] = wzMin;
                    if (wzMax > gMax[2]) gMax[2] = wzMax;
                }
            }
        }
        if (Number.isFinite(gMin[0]) && Number.isFinite(gMax[2])) {
            cachedLiveBbox = { min: gMin, max: gMax };
        } else {
            cachedLiveBbox = { min: st.worstBoundsMin.slice(), max: st.worstBoundsMax.slice() };
        }
        return cachedLiveBbox;
    };

    const projectWithCam = (cam, pt, cssW, cssH) => {
        const vp = cam.vp;
        const x = pt[0], y = pt[1], z = pt[2];
        const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12];
        const cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
        const cz = vp[2] * x + vp[6] * y + vp[10] * z + vp[14];
        const cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15] || 1;
        return {
            x: ((cx / cw) * 0.5 + 0.5) * cssW,
            y: (0.5 - (cy / cw) * 0.5) * cssH,
            depth: cz / cw
        };
    };

    const renderAxesHudOverlay = (w, h, dpr) => {
        const parent = canvas && canvas.parentElement;
        if ((!st.showAxes && !st.showBbox) || !parent) {
            if (axesHudCanvas) axesHudCanvas.hidden = true;
            return;
        }
        if (!axesHudCanvas || axesHudCanvas.parentElement !== parent) {
            if (axesHudCanvas && axesHudCanvas.parentElement) {
                axesHudCanvas.parentElement.removeChild(axesHudCanvas);
            }
            axesHudCanvas = document.createElement('canvas');
            axesHudCanvas.className = 'vxl-axes-hud';
            axesHudCanvas.setAttribute('aria-hidden', 'true');
            parent.insertBefore(axesHudCanvas, canvas.nextSibling);
        }
        axesHudCanvas.hidden = false;
        if (axesHudCanvas.width !== w || axesHudCanvas.height !== h) {
            axesHudCanvas.width = w;
            axesHudCanvas.height = h;
        }
        const g = axesHudCanvas.getContext('2d');
        if (!g) return;
        const cssW = Math.max(1, w / dpr);
        const cssH = Math.max(1, h / dpr);
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, cssW, cssH);

        const cam = _vxlrBuildCameraMatrices(st, w, h);

        if (st.showBbox) {
            const liveBbox = getLiveBboxBounds();
            const mids = _vxlrBboxEdgeMidpoints(liveBbox.min, liveBbox.max);
            for (let i = 0; i < mids.length; i++) {
                const p = projectWithCam(cam, mids[i], cssW, cssH);
                const sx = Math.round(p.x);
                const sy = Math.round(p.y);
                g.fillStyle = 'rgba(9, 13, 22, 0.92)';
                g.fillRect(sx - 2, sy - 2, 5, 5);
                g.fillStyle = '#ffffff';
                g.fillRect(sx - 1, sy - 1, 3, 3);
            }
        }

        if (!st.showAxes) return;
        const { orig, rays } = computeAxisScreenRays(cam, cssW, cssH);
        const padX = Math.min(26, Math.max(14, cssW * 0.1));
        const padTop = Math.min(34, Math.max(14, cssH * 0.14));
        const padBot = Math.min(30, Math.max(14, cssH * 0.12));
        const pw = 24;
        const ph = 16;
        const pills = [];
        for (let i = 0; i < rays.length; i++) {
            const d = rays[i];
            if (!d.valid) continue;
            const clip = clipInfiniteRay2d(orig.x, orig.y, d.ux, d.uy, padX, padTop, cssW - padX, cssH - padBot);
            if (!clip || clip[1] < 8) continue;
            const ex = Math.max(padX, Math.min(cssW - padX, orig.x + d.ux * clip[1]));
            const ey = Math.max(padTop, Math.min(cssH - padBot, orig.y + d.uy * clip[1]));
            pills.push({ label: d.label, hex: d.hex, ex, ey, lx: ex, ly: ey });
        }
        const minDx = pw + 6;
        const minDy = ph + 5;
        for (let iter = 0; iter < 6; iter++) {
            for (let i = 0; i < pills.length; i++) {
                for (let j = i + 1; j < pills.length; j++) {
                    const a = pills[i];
                    const b = pills[j];
                    const dx = b.lx - a.lx;
                    const dy = b.ly - a.ly;
                    if (Math.abs(dx) >= minDx || Math.abs(dy) >= minDy) continue;
                    const onSideEdge = (a.ex <= padX + 2 && b.ex <= padX + 2) || (a.ex >= cssW - padX - 2 && b.ex >= cssW - padX - 2);
                    if (onSideEdge) {
                        const dir = dy === 0 ? (i < j ? 1 : -1) : Math.sign(dy);
                        const push = (minDy - Math.abs(dy)) * 0.52;
                        a.ly = Math.max(padTop, Math.min(cssH - padBot, a.ly - dir * push));
                        b.ly = Math.max(padTop, Math.min(cssH - padBot, b.ly + dir * push));
                    } else {
                        const dir = dx === 0 ? (i < j ? 1 : -1) : Math.sign(dx);
                        const push = (minDx - Math.abs(dx)) * 0.52;
                        a.lx = Math.max(padX, Math.min(cssW - padX, a.lx - dir * push));
                        b.lx = Math.max(padX, Math.min(cssW - padX, b.lx + dir * push));
                    }
                }
            }
        }
        g.font = '700 11px ui-monospace, SFMono-Regular, Consolas, monospace';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        for (let i = 0; i < pills.length; i++) {
            const p = pills[i];
            if (Math.hypot(p.lx - p.ex, p.ly - p.ey) > 6) {
                g.strokeStyle = p.hex;
                g.globalAlpha = 0.65;
                g.lineWidth = 1.2;
                g.beginPath();
                g.moveTo(p.ex, p.ey);
                g.lineTo(p.lx, p.ly);
                g.stroke();
                g.globalAlpha = 1;
            }
            const rx = p.lx - pw * 0.5;
            const ry = p.ly - ph * 0.5;
            g.fillStyle = 'rgba(10, 14, 24, 0.92)';
            g.strokeStyle = p.hex;
            g.lineWidth = 1.3;
            g.beginPath();
            g.roundRect(rx, ry, pw, ph, 4);
            g.fill();
            g.stroke();
            g.fillStyle = p.hex;
            g.fillText(p.label, p.lx, p.ly + 0.5);
        }
    };

    const render = () => {
        if (disposed) return;
        const { w, h, dpr } = ensureCanvasResolution();
        if (gl) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            renderSceneGl(w, h, { passMode: 0, isCapture: false });
        } else if (ctx2d) {
            renderScene2d(ctx2d, w, h, { passMode: 0, isCapture: false });
        }
        renderAxesHudOverlay(w, h, dpr);
        if (typeof afterRenderCb === 'function') {
            try {
                afterRenderCb({ width: w / dpr, height: h / dpr, dpr });
            } catch (_) {}
        }
    };

    const scheduleGizmoFade = () => {
        if (gizmoRafId !== null || disposed) return;
        const tick = () => {
            gizmoRafId = null;
            if (disposed || lightGizmoUntil <= 0) return;
            render();
            if (lightGizmoUntil > performance.now()) {
                gizmoRafId = requestAnimationFrame(tick);
            } else {
                lightGizmoUntil = 0;
                render();
            }
        };
        gizmoRafId = requestAnimationFrame(tick);
    };

    const buildPickResult = (partIdx, secIdx, faceByteOffset) => {
        const pd = partsData[partIdx];
        if (!pd || !pd.mesh || !pd.info) return null;
        const fd = pd.mesh.faceData;
        if (faceByteOffset + 12 > fd.byteLength) return null;
        const x = fd[faceByteOffset];
        const y = fd[faceByteOffset + 1];
        const z = fd[faceByteOffset + 2];
        const faceDir = fd[faceByteOffset + 3];
        const colorIdx = fd[faceByteOffset + 4];
        const normalIdx = fd[faceByteOffset + 5];
        const ao = fd[faceByteOffset + 6];
        const baseSec = pd.info.sections && pd.info.sections[secIdx];
        const sec = (pd.sectionOverrides && pd.sectionOverrides[secIdx]) || baseSec;
        const rgb = paletteRgb8[colorIdx] || [0, 0, 0];
        let localCenter = null;
        let worldPos = null;
        if (sec && Array.isArray(sec.minBounds) && Array.isArray(sec.boundScale)) {
            const mb = sec.minBounds;
            const bs = sec.boundScale;
            const lx = mb[0] + (x + 0.5) * bs[0];
            const ly = mb[1] + (y + 0.5) * bs[1];
            const lz = mb[2] + (z + 0.5) * bs[2];
            localCenter = [lx, ly, lz];
            const turretYawRad = (st.turretYawDeg * Math.PI) / 180;
            const barrelPitchRad = (st.barrelPitchDeg * Math.PI) / 180;
            const turretPivot = computeTurretPivot();
            const turretOffsetWorld = resolveTurretOffsetWorld();
            const m = _vxlrResolvePartSectionMatrix(
                pd.info, sec, st.frameFloat, st.interpolateHva,
                turretYawRad, barrelPitchRad, turretPivot, turretOffsetWorld
            );
            worldPos = [
                m[0] * lx + m[1] * ly + m[2] * lz + m[3],
                m[4] * lx + m[5] * ly + m[6] * lz + m[7],
                m[8] * lx + m[9] * ly + m[10] * lz + m[11]
            ];
        }
        return {
            partIdx,
            partName: pd.info.name || '',
            secIdx,
            secName: sec ? (sec.name || `#${secIdx}`) : `#${secIdx}`,
            x, y, z,
            faceDir,
            colorIdx,
            normalIdx,
            ao,
            localCenter,
            worldPos,
            rgb: [rgb[0], rgb[1], rgb[2]],
            hex: _vxlrRgbToHex(rgb)
        };
    };

    const pointInQuad = (px, py, p0, p1, p2, p3) => {
        const cross = (ax, ay, bx, by) => (bx - ax) * (py - ay) - (by - ay) * (px - ax);
        const c0 = cross(p0[0], p0[1], p1[0], p1[1]);
        const c1 = cross(p1[0], p1[1], p2[0], p2[1]);
        const c2 = cross(p2[0], p2[1], p3[0], p3[1]);
        const c3 = cross(p3[0], p3[1], p0[0], p0[1]);
        return (c0 >= 0 && c1 >= 0 && c2 >= 0 && c3 >= 0) || (c0 <= 0 && c1 <= 0 && c2 <= 0 && c3 <= 0);
    };

    const pickAtCssCoord = (cssX, cssY) => {
        if (disposed || partsData.length === 0 || st.viewMode === 'shadow') return null;
        const cssW = canvas.clientWidth || 1;
        const cssH = canvas.clientHeight || 1;
        if (cssX < 0 || cssY < 0 || cssX >= cssW || cssY >= cssH) return null;

        if (gl) {
            const pw = Math.max(1, Math.round(cssW));
            const ph = Math.max(1, Math.round(cssH));
            ensurePickFbo(pw, ph);
            if (pickDirty) {
                gl.bindFramebuffer(gl.FRAMEBUFFER, pickFbo);
                renderSceneGl(pw, ph, { passMode: 1, isCapture: true });
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                pickDirty = false;
            }
            const rx = Math.max(0, Math.min(pw - 1, Math.floor(cssX)));
            const ry = Math.max(0, Math.min(ph - 1, ph - 1 - Math.floor(cssY)));
            const pixel = new Uint8Array(4);
            gl.bindFramebuffer(gl.FRAMEBUFFER, pickFbo);
            gl.readPixels(rx, ry, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            const rawId = pixel[0] | (pixel[1] << 8) | (pixel[2] << 16);
            if (rawId === 0) return null;
            const globalIdx = rawId - 1;
            // Binary search over sorted pickSlices
            let lo = 0, hi = pickSlices.length - 1;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                const sl = pickSlices[mid];
                if (globalIdx < sl.baseId) hi = mid - 1;
                else if (globalIdx >= sl.baseId + sl.count) lo = mid + 1;
                else {
                    const localFace = globalIdx - sl.baseId;
                    return buildPickResult(sl.partIdx, sl.secIdx, (sl.faceOffset + localFace) * 12);
                }
            }
            return null;
        }

        if (Array.isArray(last2dPickBuf)) {
            const sx = (cssX / cssW) * canvas.width;
            const sy = (cssY / cssH) * canvas.height;
            for (let i = last2dPickBuf.length - 1; i >= 0; i--) {
                const q = last2dPickBuf[i];
                if (pointInQuad(sx, sy, q.p0, q.p1, q.p2, q.p3)) {
                    return buildPickResult(q.partIdx, q.secIdx, (q.faceOffset + q.localFace) * 12);
                }
            }
        }
        return null;
    };

    const captureRgba = ({
        width = 256,
        height = 256,
        supersample = 1,
        transparentBg = true,
        bgRgb = null,
        includeShadow = true,
        includeGrid = false,
        includeAxes = false
    } = {}) => {
        const outW = Math.max(1, Math.min(4096, Math.round(Number(width) || 256)));
        const outH = Math.max(1, Math.min(4096, Math.round(Number(height) || 256)));
        let ss = supersample === 4 ? 4 : (supersample === 2 ? 2 : 1);
        const maxDim = gl ? Math.min(4096, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) || 4096) : 2048;
        while (ss > 1 && (outW * ss > maxDim || outH * ss > maxDim)) {
            ss = ss === 4 ? 2 : 1;
        }
        const rw = outW * ss;
        const rh = outH * ss;
        let clearRgba = [0, 0, 0, 0];
        if (!transparentBg) {
            if (Array.isArray(bgRgb) && bgRgb.length >= 3) {
                clearRgba = [bgRgb[0] / 255, bgRgb[1] / 255, bgRgb[2] / 255, 1];
            } else {
                const modeCol = _vxlrBgModeToRgba(st.bgMode);
                clearRgba = modeCol[3] > 0 ? modeCol : [11 / 255, 14 / 255, 23 / 255, 1];
            }
        }

        if (gl) {
            const cTex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, cTex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, rw, rh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            const dsRb = gl.createRenderbuffer();
            gl.bindRenderbuffer(gl.RENDERBUFFER, dsRb);
            gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, rw, rh);
            const fbo = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cTex, 0);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, dsRb);

            renderSceneGl(rw, rh, {
                passMode: 0,
                isCapture: true,
                clearRgba,
                includeShadow,
                includeGrid,
                includeAxes
            });
            const raw = new Uint8Array(rw * rh * 4);
            gl.readPixels(0, 0, rw, rh, gl.RGBA, gl.UNSIGNED_BYTE, raw);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.deleteFramebuffer(fbo);
            gl.deleteTexture(cTex);
            gl.deleteRenderbuffer(dsRb);

            const flipped = _vxlrFlipRgbaY(raw, rw, rh);
            return _vxlrBoxDownscaleRgba(flipped, rw, rh, outW, outH, ss);
        }

        const off = document.createElement('canvas');
        off.width = rw;
        off.height = rh;
        const oCtx = off.getContext('2d', { willReadFrequently: true });
        renderScene2d(oCtx, rw, rh, {
            passMode: 0,
            isCapture: true,
            clearRgba,
            includeShadow,
            includeGrid,
            includeAxes
        });
        const img = oCtx.getImageData(0, 0, rw, rh).data;
        return _vxlrBoxDownscaleRgba(img, rw, rh, outW, outH, ss);
    };

    const captureShadowAlpha = ({ width = 256, height = 256, supersample = 1 } = {}) => {
        const outW = Math.max(1, Math.min(4096, Math.round(Number(width) || 256)));
        const outH = Math.max(1, Math.min(4096, Math.round(Number(height) || 256)));
        let ss = supersample === 4 ? 4 : (supersample === 2 ? 2 : 1);
        const maxDim = gl ? Math.min(4096, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) || 4096) : 2048;
        while (ss > 1 && (outW * ss > maxDim || outH * ss > maxDim)) {
            ss = ss === 4 ? 2 : 1;
        }
        const rw = outW * ss;
        const rh = outH * ss;
        let down;
        if (gl) {
            const cTex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, cTex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, rw, rh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            const dsRb = gl.createRenderbuffer();
            gl.bindRenderbuffer(gl.RENDERBUFFER, dsRb);
            gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, rw, rh);
            const fbo = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cTex, 0);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, dsRb);

            renderSceneGl(rw, rh, { passMode: 2, isCapture: true });
            const raw = new Uint8Array(rw * rh * 4);
            gl.readPixels(0, 0, rw, rh, gl.RGBA, gl.UNSIGNED_BYTE, raw);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.deleteFramebuffer(fbo);
            gl.deleteTexture(cTex);
            gl.deleteRenderbuffer(dsRb);
            down = _vxlrBoxDownscaleRgba(_vxlrFlipRgbaY(raw, rw, rh), rw, rh, outW, outH, ss);
        } else {
            const off = document.createElement('canvas');
            off.width = rw;
            off.height = rh;
            const oCtx = off.getContext('2d', { willReadFrequently: true });
            renderScene2d(oCtx, rw, rh, { passMode: 2, isCapture: true });
            down = _vxlrBoxDownscaleRgba(oCtx.getImageData(0, 0, rw, rh).data, rw, rh, outW, outH, ss);
        }
        const alpha = new Uint8Array(outW * outH);
        for (let i = 0; i < alpha.length; i++) {
            alpha[i] = down[i * 4 + 3];
        }
        return alpha;
    };

    const setBounds = (bMin, bMax, center, radius) => {
        if (Array.isArray(bMin) && bMin.length >= 3) st.worstBoundsMin = [Number(bMin[0]) || 0, Number(bMin[1]) || 0, Number(bMin[2]) || 0];
        if (Array.isArray(bMax) && bMax.length >= 3) st.worstBoundsMax = [Number(bMax[0]) || 0, Number(bMax[1]) || 0, Number(bMax[2]) || 0];
        if (Array.isArray(center) && center.length >= 3) st.worstCenter = [Number(center[0]) || 0, Number(center[1]) || 0, Number(center[2]) || 0];
        if (Number.isFinite(Number(radius)) && Number(radius) > 0) st.worstRadius = Number(radius);
        pickDirty = true;
        liveBboxDirty = true;
    };

    uploadPaletteTex();

    return {
        isWebGL2: backend === 'webgl2',
        backendLabel: backend === 'webgl2' ? 'WebGL2' : 'Canvas2D',
        getBackend: () => backend,
        getState: () => ({ ...st }),
        setState(patch = {}, opts = {}) {
            let changedPick = false;
            const norm = { ...patch };
            if (norm.frame !== undefined && norm.frameFloat === undefined) norm.frameFloat = Number(norm.frame) || 0;
            if (norm.turretYaw !== undefined && norm.turretYawDeg === undefined) norm.turretYawDeg = Number(norm.turretYaw) || 0;
            if (norm.barrelPitch !== undefined && norm.barrelPitchDeg === undefined) norm.barrelPitchDeg = Number(norm.barrelPitch) || 0;
            if (norm.turretOffset !== undefined && norm.turretOffsetLeptons === undefined) norm.turretOffsetLeptons = Number(norm.turretOffset) || 0;
            const pickKeys = ['yawDeg', 'pitchDeg', 'zoom', 'panX', 'panY', 'frameFloat', 'interpolateHva', 'turretYawDeg', 'barrelPitchDeg', 'turretOffsetLeptons', 'isoGrid', 'defaultCellWidthPx', 'viewMode'];
            const bboxKeys = ['frameFloat', 'interpolateHva', 'turretYawDeg', 'barrelPitchDeg', 'turretOffsetLeptons', 'isoGrid', 'defaultCellWidthPx'];
            Object.keys(norm).forEach((k) => {
                if (norm[k] !== undefined && k in st) {
                    if (st[k] !== norm[k]) {
                        if (pickKeys.includes(k)) changedPick = true;
                        if (bboxKeys.includes(k)) liveBboxDirty = true;
                    }
                    st[k] = norm[k];
                }
            });
            if (changedPick) pickDirty = true;
            if (opts.showLightGizmo) {
                lightGizmoUntil = performance.now() + _VXLR_LIGHT_GIZMO_MS;
                scheduleGizmoFade();
            }
            if (!opts.silent) render();
        },
        setCamera(patch = {}, silent = false) {
            if (patch.yawDeg !== undefined) st.yawDeg = ((Number(patch.yawDeg) % 360) + 360) % 360;
            if (patch.pitchDeg !== undefined) st.pitchDeg = Math.max(-89.5, Math.min(89.5, Number(patch.pitchDeg)));
            if (patch.zoom !== undefined) st.zoom = Math.max(0.15, Math.min(24, Number(patch.zoom)));
            if (patch.panX !== undefined) st.panX = Math.max(-4, Math.min(4, Number(patch.panX)));
            if (patch.panY !== undefined) st.panY = Math.max(-4, Math.min(4, Number(patch.panY)));
            pickDirty = true;
            if (!silent) render();
        },
        resetCamera(preset = 'game', silent = false) {
            const p = VXL_CAMERA_PRESETS[preset] || VXL_CAMERA_PRESETS.game;
            st.yawDeg = p.yawDeg;
            st.pitchDeg = p.pitchDeg;
            st.zoom = 1.0;
            st.panX = 0;
            st.panY = 0;
            pickDirty = true;
            if (!silent) render();
        },
        orbitBy(dYawDeg, dPitchDeg) {
            st.yawDeg = ((st.yawDeg + dYawDeg) % 360 + 360) % 360;
            st.pitchDeg = Math.max(-89.5, Math.min(89.5, st.pitchDeg + dPitchDeg));
            pickDirty = true;
            render();
        },
        panByCssPixels(dxCss, dyCss) {
            const h = Math.max(1, canvas.clientHeight || 220);
            st.panX = Math.max(-4, Math.min(4, st.panX + dxCss / h));
            st.panY = Math.max(-4, Math.min(4, st.panY - dyCss / h));
            pickDirty = true;
            render();
        },
        zoomByFactor(factor) {
            st.zoom = Math.max(0.15, Math.min(24, st.zoom * factor));
            pickDirty = true;
            render();
        },
        notifyLightChanged() {
            lightGizmoUntil = performance.now() + _VXLR_LIGHT_GIZMO_MS;
            render();
            scheduleGizmoFade();
        },
        setNormalTables(tables) {
            if (!tables) return;
            normalTables = {
                ts: Array.isArray(tables.ts) ? tables.ts : null,
                ra2: Array.isArray(tables.ra2) ? tables.ra2 : null
            };
            uploadNormalTex();
            render();
        },
        setPalette(colors256, silent = false) {
            if (!Array.isArray(colors256) || colors256.length === 0) return;
            const next = new Array(256);
            for (let i = 0; i < 256; i++) {
                const c = colors256[i];
                next[i] = Array.isArray(c) && c.length >= 3
                    ? [Math.max(0, Math.min(255, Number(c[0]) || 0)), Math.max(0, Math.min(255, Number(c[1]) || 0)), Math.max(0, Math.min(255, Number(c[2]) || 0))]
                    : [i, i, i];
            }
            paletteRgb8 = next;
            uploadPaletteTex();
            if (!silent) render();
        },
        setVpl(parsedVpl, silent = false) {
            vplData = parsedVpl && parsedVpl.sectionCount > 0 ? parsedVpl : null;
            uploadVplTex();
            if (!silent) render();
        },
        setAssembly(assemblyInfo) {
            partsData.forEach(freePartGpu);
            partsData = [];
            boneOnlyInfo = null;
            assembly = assemblyInfo || null;
            if (assembly && Array.isArray(assembly.parts)) {
                partsData = assembly.parts.map((pInfo) => ({
                    info: pInfo,
                    mesh: null,
                    visible: pInfo.defaultVisible !== false,
                    sectionVisible: (pInfo.sections || []).map(() => true),
                    gpu: null
                }));
                setBounds(assembly.worstBoundsMin, assembly.worstBoundsMax, assembly.worstCenter, assembly.worstRadius);
            }
            pickDirty = true;
        },
        setPartMesh(partIndex, parsedMesh, silent = false) {
            const pd = partsData[partIndex];
            if (!pd) return;
            pd.mesh = parsedMesh || null;
            if (gl && pd.mesh) {
                uploadPartMeshGpu(pd);
            } else {
                freePartGpu(pd);
            }
            pickDirty = true;
            liveBboxDirty = true;
            if (!silent) render();
        },
        updatePartHva(partIndex, hvaInfo, boundsPatch = null) {
            const pd = partsData[partIndex];
            if (pd && pd.info) {
                pd.info.hva = hvaInfo || null;
            }
            if (boundsPatch) {
                setBounds(boundsPatch.worstBoundsMin, boundsPatch.worstBoundsMax, boundsPatch.worstCenter, boundsPatch.worstRadius);
            }
            pickDirty = true;
            liveBboxDirty = true;
            render();
        },
        updatePartHvaMatrices(partIndex, numFrames, framesMatrices) {
            const pd = partsData[partIndex];
            if (!pd || !pd.info || !pd.info.hva) return false;
            const flat = _vxlrFlattenFrameMatrices(framesMatrices, numFrames, pd.info.hva.numSections);
            if (!flat) return false;
            pd.info.hva = Object.assign({}, pd.info.hva, {
                numFrames: flat.numFrames,
                matrices: flat.matrices
            });
            const maxF = Math.max(0, flat.numFrames - 1);
            if (st.frameFloat > maxF) st.frameFloat = maxF;
            pickDirty = true;
            liveBboxDirty = true;
            render();
            return true;
        },
        updateOrphanHvaMatrices(numFrames, framesMatrices) {
            if (!boneOnlyInfo) return false;
            const flat = _vxlrFlattenFrameMatrices(framesMatrices, numFrames, boneOnlyInfo.numSections);
            if (!flat) return false;
            boneOnlyInfo = Object.assign({}, boneOnlyInfo, {
                numFrames: flat.numFrames,
                matrices: flat.matrices
            });
            const maxF = Math.max(0, flat.numFrames - 1);
            if (st.frameFloat > maxF) st.frameFloat = maxF;
            render();
            return true;
        },
        setOrphanBoneVisible(sectionIndex, visible) {
            if (!boneOnlyInfo) return;
            const hidden = Array.isArray(boneOnlyInfo.hidden)
                ? boneOnlyInfo.hidden.slice()
                : new Array(boneOnlyInfo.numSections).fill(false);
            hidden[sectionIndex] = !visible;
            boneOnlyInfo = Object.assign({}, boneOnlyInfo, { hidden });
            render();
        },
        setPartVisible(partIndex, visible) {
            const pd = partsData[partIndex];
            if (!pd) return;
            pd.visible = !!visible;
            pickDirty = true;
            liveBboxDirty = true;
            render();
        },
        setPartOpacityMode(partIndex, mode, silent = false) {
            const pd = partsData[partIndex];
            if (!pd) return;
            pd.opacityMode = (mode === 'half' || mode === 'pulse') ? mode : 'opaque';
            if (!silent) render();
        },
        setSectionVisible(partIndex, secIndex, visible) {
            const pd = partsData[partIndex];
            if (!pd || !pd.sectionVisible) return;
            pd.sectionVisible[secIndex] = !!visible;
            pickDirty = true;
            liveBboxDirty = true;
            render();
        },
        getVisibilitySnapshot() {
            return partsData.map((pd) => ({
                visible: !!pd.visible,
                sectionVisible: Array.isArray(pd.sectionVisible) ? pd.sectionVisible.slice() : []
            }));
        },
        applyVisibilitySnapshot(snap, silent = false) {
            if (!Array.isArray(snap)) return;
            for (let i = 0; i < Math.min(snap.length, partsData.length); i++) {
                partsData[i].visible = !!snap[i].visible;
                if (Array.isArray(snap[i].sectionVisible)) {
                    partsData[i].sectionVisible = snap[i].sectionVisible.slice();
                }
            }
            pickDirty = true;
            liveBboxDirty = true;
            if (!silent) render();
        },
        setOrphanHvaBones(hvaInfo, silent = false) {
            partsData.forEach(freePartGpu);
            partsData = [];
            assembly = null;
            if (!hvaInfo || !Array.isArray(hvaInfo.matrices) || hvaInfo.numSections <= 0 || hvaInfo.numFrames <= 0) {
                boneOnlyInfo = null;
                if (!silent) render();
                return;
            }
            let minX = 0, minY = 0, minZ = 0, maxX = 0, maxY = 0, maxZ = 0;
            for (let i = 0; i < hvaInfo.matrices.length; i++) {
                const m = hvaInfo.matrices[i];
                if (!m) continue;
                if (m[3] < minX) minX = m[3];
                if (m[3] > maxX) maxX = m[3];
                if (m[7] < minY) minY = m[7];
                if (m[7] > maxY) maxY = m[7];
                if (m[11] < minZ) minZ = m[11];
                if (m[11] > maxZ) maxZ = m[11];
            }
            const span = Math.max(maxX - minX, maxY - minY, maxZ - minZ);
            const tScale = span > 120 ? (1 / 12) : 1.0;
            const pad = Math.max(4, span * tScale * 0.25);
            const bMin = [minX * tScale - pad, minY * tScale - pad, minZ * tScale - pad];
            const bMax = [maxX * tScale + pad, maxY * tScale + pad, maxZ * tScale + pad];
            const ctr = [(bMin[0] + bMax[0]) * 0.5, (bMin[1] + bMax[1]) * 0.5, (bMin[2] + bMax[2]) * 0.5];
            const rad = Math.max(6, Math.hypot(bMax[0] - bMin[0], bMax[1] - bMin[1], bMax[2] - bMin[2]) * 0.5);
            boneOnlyInfo = {
                numFrames: hvaInfo.numFrames,
                numSections: hvaInfo.numSections,
                matrices: hvaInfo.matrices,
                translationScale: tScale
            };
            setBounds(bMin, bMax, ctr, rad);
            if (!silent) render();
        },
        setBounds,
        getCameraBasis() {
            const { w, h, dpr } = ensureCanvasResolution();
            const cam = _vxlrBuildCameraMatrices(st, w, h);
            return {
                width: Math.max(1, w / dpr),
                height: Math.max(1, h / dpr),
                dpr,
                right: cam.right.slice(),
                up: cam.up.slice(),
                viewDir: cam.viewDir.slice(),
                halfW: cam.halfW,
                halfH: cam.halfH,
                yawDeg: st.yawDeg,
                pitchDeg: st.pitchDeg,
                worldRadius: st.worstRadius || 12
            };
        },
        projectWorld(pt) {
            const { w, h, dpr } = ensureCanvasResolution();
            const cam = _vxlrBuildCameraMatrices(st, w, h);
            return projectWithCam(cam, pt, Math.max(1, w / dpr), Math.max(1, h / dpr));
        },
        worldToPartBaseWorld(worldPt, partIndex = 0) {
            if (!Array.isArray(worldPt) || worldPt.length < 3) return null;
            const q = [Number(worldPt[0]) || 0, Number(worldPt[1]) || 0, Number(worldPt[2]) || 0];
            const pd = partsData[partIndex];
            if (!pd || !pd.info) return q;
            const role = String(pd.info.role || '').toLowerCase();
            if (role !== 'turret' && role !== 'barrel') return q;
            const turretOffsetWorld = resolveTurretOffsetWorld();
            if (Number.isFinite(turretOffsetWorld) && Math.abs(turretOffsetWorld) > 1e-6) {
                q[0] -= turretOffsetWorld;
            }
            const turretYawRad = (st.turretYawDeg * Math.PI) / 180;
            if (Math.abs(turretYawRad) > 1e-5) {
                const pv = computeTurretPivot();
                const dx = q[0] - pv[0];
                const dy = q[1] - pv[1];
                const c = Math.cos(-turretYawRad);
                const s = Math.sin(-turretYawRad);
                q[0] = pv[0] + dx * c - dy * s;
                q[1] = pv[1] + dx * s + dy * c;
            }
            return q;
        },
        partBaseWorldToWorld(basePt, partIndex = 0) {
            if (!Array.isArray(basePt) || basePt.length < 3) return null;
            const q = [Number(basePt[0]) || 0, Number(basePt[1]) || 0, Number(basePt[2]) || 0];
            const pd = partsData[partIndex];
            if (!pd || !pd.info) return q;
            const role = String(pd.info.role || '').toLowerCase();
            if (role !== 'turret' && role !== 'barrel') return q;
            const turretYawRad = (st.turretYawDeg * Math.PI) / 180;
            if (Math.abs(turretYawRad) > 1e-5) {
                const pv = computeTurretPivot();
                const dx = q[0] - pv[0];
                const dy = q[1] - pv[1];
                const c = Math.cos(turretYawRad);
                const s = Math.sin(turretYawRad);
                q[0] = pv[0] + dx * c - dy * s;
                q[1] = pv[1] + dx * s + dy * c;
            }
            const turretOffsetWorld = resolveTurretOffsetWorld();
            if (Number.isFinite(turretOffsetWorld) && Math.abs(turretOffsetWorld) > 1e-6) {
                q[0] += turretOffsetWorld;
            }
            return q;
        },
        setSectionMetaPreview(partIndex, secIndex, patch, silent = false) {
            const pd = partsData[partIndex];
            if (!pd || !pd.info || !Array.isArray(pd.info.sections)) return false;
            const base = pd.info.sections[secIndex];
            if (!base || !patch) return false;
            const mn = Array.isArray(patch.minBounds) ? patch.minBounds.slice(0, 3) : base.minBounds.slice(0, 3);
            const mx = Array.isArray(patch.maxBounds) ? patch.maxBounds.slice(0, 3) : base.maxBounds.slice(0, 3);
            const sz = Array.isArray(base.size) ? base.size : [1, 1, 1];
            const bs = [0, 1, 2].map((i) => (sz[i] > 0 ? (mx[i] - mn[i]) / sz[i] : (base.boundScale ? base.boundScale[i] : 1)));
            const sc = Number.isFinite(Number(patch.scale)) ? Number(patch.scale) : base.scale;
            const xf = Array.isArray(patch.transform) && patch.transform.length >= 12
                ? patch.transform.slice(0, 12)
                : base.transform;
            if (!pd.sectionOverrides) pd.sectionOverrides = {};
            pd.sectionOverrides[secIndex] = Object.assign({}, base, {
                scale: sc,
                minBounds: mn,
                maxBounds: mx,
                boundScale: bs,
                transform: xf
            });
            pickDirty = true;
            liveBboxDirty = true;
            if (!silent) render();
            return true;
        },
        clearPartMetaPreview(partIndex, silent = false) {
            const pd = partsData[partIndex];
            if (!pd || !pd.sectionOverrides) return;
            pd.sectionOverrides = null;
            pickDirty = true;
            liveBboxDirty = true;
            if (!silent) render();
        },
        getOccupiedWorldBounds(targets = null, opts = {}) {
            const useOriginal = Boolean(opts && opts.useOriginal);
            const gMin = [Infinity, Infinity, Infinity];
            const gMax = [-Infinity, -Infinity, -Infinity];
            const entries = [];
            const targetSet = Array.isArray(targets)
                ? new Set(targets.map((t) => `${t.partIndex}:${t.secIndex}`))
                : null;
            for (let p = 0; p < partsData.length; p++) {
                const pd = partsData[p];
                if (!pd || !pd.info || !pd.mesh) continue;
                const infoSecs = Array.isArray(pd.info.sections) ? pd.info.sections : [];
                const fd = pd.mesh.faceData;
                for (let s = 0; s < pd.mesh.sections.length; s++) {
                    const ms = pd.mesh.sections[s];
                    const secIdx = ms.sectionIndex;
                    if (targetSet && !targetSet.has(`${p}:${secIdx}`)) continue;
                    const sec = (!useOriginal && pd.sectionOverrides && pd.sectionOverrides[secIdx]) || infoSecs[secIdx];
                    if (!sec || !sec.minBounds || !sec.boundScale) continue;
                    const m = _vxlrResolvePartSectionMatrix(pd.info, sec, st.frameFloat, st.interpolateHva, 0, 0, null, resolveTurretOffsetWorld());
                    entries.push({ partIndex: p, secIndex: secIdx, m34: m.slice(0, 12) });
                    if (!fd || ms.faceCount <= 0) continue;
                    const mb = sec.minBounds;
                    const bs = sec.boundScale;
                    const rxMin = m[0] >= 0 ? 0 : 1, ryMin = m[1] >= 0 ? 0 : 1, rzMin = m[2] >= 0 ? 0 : 1;
                    const gxMin = m[4] >= 0 ? 0 : 1, gyMin = m[5] >= 0 ? 0 : 1, gzMin = m[6] >= 0 ? 0 : 1;
                    const bxMin = m[8] >= 0 ? 0 : 1, byMin = m[9] >= 0 ? 0 : 1, bzMin = m[10] >= 0 ? 0 : 1;
                    const start = ms.faceOffset;
                    const end = start + ms.faceCount;
                    for (let f = start; f < end; f++) {
                        const o = f * 12;
                        const vx = fd[o], vy = fd[o + 1], vz = fd[o + 2];
                        const lx0 = mb[0] + (vx + rxMin) * bs[0], ly0 = mb[1] + (vy + ryMin) * bs[1], lz0 = mb[2] + (vz + rzMin) * bs[2];
                        const lx1 = mb[0] + (vx + 1 - rxMin) * bs[0], ly1 = mb[1] + (vy + 1 - ryMin) * bs[1], lz1 = mb[2] + (vz + 1 - rzMin) * bs[2];
                        const wxMin = m[0] * lx0 + m[1] * ly0 + m[2] * lz0 + m[3];
                        const wxMax = m[0] * lx1 + m[1] * ly1 + m[2] * lz1 + m[3];
                        if (wxMin < gMin[0]) gMin[0] = wxMin;
                        if (wxMax > gMax[0]) gMax[0] = wxMax;

                        const px0 = mb[0] + (vx + gxMin) * bs[0], py0 = mb[1] + (vy + gyMin) * bs[1], pz0 = mb[2] + (vz + gzMin) * bs[2];
                        const px1 = mb[0] + (vx + 1 - gxMin) * bs[0], py1 = mb[1] + (vy + 1 - gyMin) * bs[1], pz1 = mb[2] + (vz + 1 - gzMin) * bs[2];
                        const wyMin = m[4] * px0 + m[5] * py0 + m[6] * pz0 + m[7];
                        const wyMax = m[4] * px1 + m[5] * py1 + m[6] * pz1 + m[7];
                        if (wyMin < gMin[1]) gMin[1] = wyMin;
                        if (wyMax > gMax[1]) gMax[1] = wyMax;

                        const zx0 = mb[0] + (vx + bxMin) * bs[0], zy0 = mb[1] + (vy + byMin) * bs[1], zz0 = mb[2] + (vz + bzMin) * bs[2];
                        const zx1 = mb[0] + (vx + 1 - bxMin) * bs[0], zy1 = mb[1] + (vy + 1 - byMin) * bs[1], zz1 = mb[2] + (vz + 1 - bzMin) * bs[2];
                        const wzMin = m[8] * zx0 + m[9] * zy0 + m[10] * zz0 + m[11];
                        const wzMax = m[8] * zx1 + m[9] * zy1 + m[10] * zz1 + m[11];
                        if (wzMin < gMin[2]) gMin[2] = wzMin;
                        if (wzMax > gMax[2]) gMax[2] = wzMax;
                    }
                }
            }
            if (!Number.isFinite(gMin[2])) return null;
            return { min: gMin, max: gMax, entries };
        },
        getSectionPivotWorld(hvaSectionIndex, localPivot = [0, 0, 0], partIndex = 0) {
            const px = Number(localPivot[0]) || 0;
            const py = Number(localPivot[1]) || 0;
            const pz = Number(localPivot[2]) || 0;
            const pd = partsData[partIndex] || partsData[0];
            if (pd && pd.info && pd.info.hva && Array.isArray(pd.info.sections)) {
                const mapping = Array.isArray(pd.info.hva.sectionMapping) ? pd.info.hva.sectionMapping : [];
                const hit = mapping.find((p) => p && Number(p.hvaSectionIndex) === hvaSectionIndex);
                let vxlIdx = hit && hit.vxlSectionIndex !== null && hit.vxlSectionIndex !== undefined
                    ? Number(hit.vxlSectionIndex)
                    : -1;
                if (vxlIdx < 0 && hvaSectionIndex >= 0 && hvaSectionIndex < pd.info.sections.length) {
                    vxlIdx = hvaSectionIndex;
                }
                const sec = pd.info.sections[vxlIdx];
                if (sec) {
                    const m = _vxlrResolvePartSectionMatrix(pd.info, sec, st.frameFloat, st.interpolateHva, 0, 0, null, resolveTurretOffsetWorld());
                    const sc = Number.isFinite(sec.scale) && Math.abs(sec.scale) > 1e-6 ? sec.scale : 1.0;
                    return {
                        origin: [m[3] + px * sc, m[7] + py * sc, m[11] + pz * sc],
                        translationScale: sc,
                        visible: !pd.sectionVisible || pd.sectionVisible[vxlIdx] !== false
                    };
                }
            }
            if (boneOnlyInfo && hvaSectionIndex >= 0 && hvaSectionIndex < boneOnlyInfo.numSections) {
                const maxF = Math.max(0, boneOnlyInfo.numFrames - 1);
                const clamped = Math.max(0, Math.min(maxF, st.frameFloat));
                const f0 = Math.floor(clamped);
                const frac = clamped - f0;
                const m0 = boneOnlyInfo.matrices[f0 * boneOnlyInfo.numSections + hvaSectionIndex];
                let m = m0 ? m0.slice(0, 12) : _VXLR_IDENTITY_3X4.slice();
                if (st.interpolateHva && frac > 1e-4 && f0 < maxF) {
                    const m1 = boneOnlyInfo.matrices[(f0 + 1) * boneOnlyInfo.numSections + hvaSectionIndex];
                    if (m0 && m1) m = _vxlrInterpMatrix3x4(m0, m1, frac);
                }
                const sc = Number.isFinite(boneOnlyInfo.translationScale) && Math.abs(boneOnlyInfo.translationScale) > 1e-6
                    ? boneOnlyInfo.translationScale
                    : 1.0;
                return {
                    origin: [(m[3] + px) * sc, (m[7] + py) * sc, (m[11] + pz) * sc],
                    translationScale: sc,
                    visible: !Array.isArray(boneOnlyInfo.hidden) || !boneOnlyInfo.hidden[hvaSectionIndex]
                };
            }
            return null;
        },
        setAfterRenderCallback(cb) {
            afterRenderCb = typeof cb === 'function' ? cb : null;
        },
        pickAtCssCoord,
        pickAt: (_cx, _cy, lx, ly) => pickAtCssCoord(lx, ly),
        pick: (lx, ly) => pickAtCssCoord(lx, ly),
        orbit(dx, dy) {
            st.yawDeg = ((st.yawDeg - dx * 0.65) % 360 + 360) % 360;
            st.pitchDeg = Math.max(-89.5, Math.min(89.5, st.pitchDeg + dy * 0.55));
            pickDirty = true;
        },
        pan(dx, dy) {
            const h = Math.max(1, canvas.clientHeight || 220);
            st.panX = Math.max(-4, Math.min(4, st.panX + dx / h));
            st.panY = Math.max(-4, Math.min(4, st.panY - dy / h));
            pickDirty = true;
        },
        zoomBy(factor) {
            st.zoom = Math.max(0.15, Math.min(24, st.zoom * factor));
            pickDirty = true;
        },
        setCameraPreset(preset) {
            const p = VXL_CAMERA_PRESETS[preset] || VXL_CAMERA_PRESETS.game;
            st.yawDeg = p.yawDeg;
            st.pitchDeg = p.pitchDeg;
            if (preset === 'reset') {
                st.zoom = 1.0;
                st.panX = 0;
                st.panY = 0;
            }
            pickDirty = true;
            render();
        },
        captureRgba,
        captureShadowAlpha,
        resize: () => {
            pickDirty = true;
            render();
        },
        render,
        dispose() {
            if (disposed) return;
            disposed = true;
            afterRenderCb = null;
            if (axesHudCanvas && axesHudCanvas.parentElement) {
                axesHudCanvas.parentElement.removeChild(axesHudCanvas);
            }
            axesHudCanvas = null;
            if (gizmoRafId !== null) {
                cancelAnimationFrame(gizmoRafId);
                gizmoRafId = null;
            }
            if (groundWarnRafId !== null) {
                cancelAnimationFrame(groundWarnRafId);
                groundWarnRafId = null;
            }
            if (partPulseRafId !== null) {
                cancelAnimationFrame(partPulseRafId);
                partPulseRafId = null;
            }
            partsData.forEach(freePartGpu);
            partsData = [];
            last2dPickBuf = null;
            if (gl) {
                if (pickFbo) gl.deleteFramebuffer(pickFbo);
                if (pickTex) gl.deleteTexture(pickTex);
                if (pickDepth) gl.deleteRenderbuffer(pickDepth);
                if (lineVao) gl.deleteVertexArray(lineVao);
                if (lineVbo) gl.deleteBuffer(lineVbo);
                if (paletteTex) gl.deleteTexture(paletteTex);
                if (normalTex) gl.deleteTexture(normalTex);
                if (vplTex) gl.deleteTexture(vplTex);
                if (voxelProg) gl.deleteProgram(voxelProg);
                if (lineProg) gl.deleteProgram(lineProg);
                gl = null;
            }
            ctx2d = null;
        }
    };
}
