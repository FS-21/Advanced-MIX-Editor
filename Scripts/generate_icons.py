"""
Pure-Python FS-21 Brand Icon Generator for Advanced MIX Editor (AME)
Generates crisp anti-aliased PNGs and a multi-resolution Windows ICO using only Python stdlib.
Outputs:
  - src-tauri/icons/32x32.png
  - src-tauri/icons/128x128.png
  - src-tauri/icons/128x128@2x.png
  - src-tauri/icons/icon.png
  - src-tauri/icons/icon.ico
"""

import math
import os
import struct
import zlib

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ICONS_DIR = os.path.join(ROOT_DIR, 'src-tauri', 'icons')

# Crisp 5x7 pixel font bitmaps for 'A', 'M', 'E' (bold geometric FS-21 look)
GLYPHS = {
    'A': [
        "01110",
        "11011",
        "11011",
        "11111",
        "11011",
        "11011",
        "11011",
    ],
    'M': [
        "1100011",
        "1110111",
        "1111111",
        "1101011",
        "1100011",
        "1100011",
        "1100011",
    ],
    'E': [
        "11111",
        "11000",
        "11000",
        "11110",
        "11000",
        "11000",
        "11111",
    ],
}


def clamp(v, lo=0.0, hi=1.0):
    return lo if v < lo else (hi if v > hi else v)


def blend(dst, src):
    """Alpha-over compositing for (r, g, b, a) floats in 0..1."""
    sr, sg, sb, sa = src
    dr, dg, db, da = dst
    out_a = sa + da * (1.0 - sa)
    if out_a <= 1e-6:
        return (0.0, 0.0, 0.0, 0.0)
    r = (sr * sa + dr * da * (1.0 - sa)) / out_a
    g = (sg * sa + dg * da * (1.0 - sa)) / out_a
    b = (sb * sa + db * da * (1.0 - sa)) / out_a
    return (r, g, b, out_a)


def sdf_rounded_rect(px, py, cx, cy, hw, hh, r):
    qx = abs(px - cx) - (hw - r)
    qy = abs(py - cy) - (hh - r)
    outside = math.hypot(max(qx, 0.0), max(qy, 0.0))
    inside = min(max(qx, qy), 0.0)
    return outside + inside - r


def coverage_from_sdf(d, aa):
    return clamp(0.5 - d / max(aa, 1e-4))


def hex_rgb(h):
    h = h.lstrip('#')
    return (int(h[0:2], 16) / 255.0, int(h[2:4], 16) / 255.0, int(h[4:6], 16) / 255.0)


BG_DARK = hex_rgb('#0d0e12')
PANEL_FILL = hex_rgb('#161d29')
NEON_GREEN = hex_rgb('#00ff9d')
NEON_CYAN = hex_rgb('#00ccff')
AMBER = hex_rgb('#ecc94b')
WHITE = (1.0, 1.0, 1.0)


def sample_ame_glyph(x64, y64):
    """Sample crisp 'AME' monogram positioned cleanly in upper band (y: 8..22, centered x=32)."""
    # Layout in 64x64 coordinate space:
    # A (5 cols) + gap (1.4) + M (7 cols) + gap (1.4) + E (5 cols) = 19.8 cols
    cell = 2.05
    total_w = (5 + 1.4 + 7 + 1.4 + 5) * cell
    start_x = 32.0 - total_w * 0.5
    start_y = 8.2

    letters = [
        ('A', 0.0),
        ('M', 6.4),
        ('E', 14.8),
    ]
    for ch, col_offset in letters:
        grid = GLYPHS[ch]
        rows = len(grid)
        cols = len(grid[0])
        lx = (x64 - (start_x + col_offset * cell)) / cell
        ly = (y64 - start_y) / cell
        if -0.15 <= lx <= cols + 0.15 and -0.15 <= ly <= rows + 0.15:
            # Check rounded cell hits
            ci = int(math.floor(lx))
            ri = int(math.floor(ly))
            if 0 <= ri < rows and 0 <= ci < cols and grid[ri][ci] == '1':
                return 1.0
    return 0.0


def render_pixel(x64, y64, aa):
    """Evaluate icon RGBA at canonical 64x64 coordinate (x64, y64)."""
    # 1. Outer rounded tile (#0d0e12)
    d_tile = sdf_rounded_rect(x64, y64, 32.0, 32.0, 31.5, 31.5, 13.5)
    a_tile = coverage_from_sdf(d_tile, aa)
    if a_tile <= 0.0:
        return (0.0, 0.0, 0.0, 0.0)

    # Subtle vertical background depth gradient
    grad = clamp((y64 - 4.0) / 56.0)
    col = (
        BG_DARK[0] + grad * 0.025,
        BG_DARK[1] + grad * 0.032,
        BG_DARK[2] + grad * 0.048,
        a_tile,
    )

    # Outer subtle neon border
    border_band = coverage_from_sdf(abs(d_tile + 1.0) - 0.65, aa) * 0.30 * a_tile
    if border_band > 0.0:
        col = blend(col, (*NEON_GREEN, border_band))

    # 2. Lower archive grid container (x: 9.5..54.5, y: 27..56)
    d_box = sdf_rounded_rect(x64, y64, 32.0, 41.5, 22.5, 14.5, 3.0)
    a_box_in = coverage_from_sdf(d_box, aa)
    if a_box_in > 0.0:
        # Subtle grid lines inside box
        gx = min((x64 - 10.0) % 6.0, 6.0 - ((x64 - 10.0) % 6.0))
        gy = min((y64 - 28.0) % 6.0, 6.0 - ((y64 - 28.0) % 6.0))
        grid_a = max(coverage_from_sdf(gx - 0.35, aa), coverage_from_sdf(gy - 0.35, aa))
        if grid_a > 0.0:
            col = blend(col, (*NEON_GREEN, grid_a * 0.14 * a_box_in))

    # Box neon frame stroke
    box_stroke = coverage_from_sdf(abs(d_box) - 0.65, aa) * 0.65
    if box_stroke > 0.0:
        col = blend(col, (*NEON_GREEN, box_stroke))

    # 3. Three stacked MIX archive vault bars
    rows = [
        (32.5, 13.0, NEON_GREEN, NEON_GREEN),
        (41.5, 19.0, NEON_CYAN, NEON_CYAN),
        (50.5, 15.5, NEON_GREEN, AMBER),
    ]
    for cy, bar_len, bar_col, dot_col in rows:
        d_row = sdf_rounded_rect(x64, y64, 32.0, cy, 18.5, 3.1, 1.5)
        a_row = coverage_from_sdf(d_row, aa)
        if a_row > 0.0:
            col = blend(col, (*PANEL_FILL, a_row * 0.96))
        a_row_stroke = coverage_from_sdf(abs(d_row) - 0.52, aa) * 0.85
        if a_row_stroke > 0.0:
            col = blend(col, (*NEON_GREEN, a_row_stroke))

        # Inner highlight data bar
        d_bar = sdf_rounded_rect(x64, y64, 16.5 + bar_len * 0.5, cy, bar_len * 0.5, 0.95, 0.8)
        a_bar = coverage_from_sdf(d_bar, aa)
        if a_bar > 0.0:
            col = blend(col, (*bar_col, a_bar * 0.95))

        # Status LED dot on right side of bar
        d_dot = math.hypot(x64 - 46.0, y64 - cy) - 1.25
        a_dot = coverage_from_sdf(d_dot, aa)
        if a_dot > 0.0:
            col = blend(col, (*dot_col, a_dot))

    # 4. Crisp white "AME" lettering (2x2 supersampled inside pixel if needed, done by outer SSAA)
    g_a = sample_ame_glyph(x64, y64)
    if g_a > 0.0:
        col = blend(col, (*WHITE, g_a))

    # Clip final alpha cleanly to tile mask
    return (col[0], col[1], col[2], col[3] * a_tile)


def render_rgba(size):
    """Render size x size RGBA image with 2x2 supersampling."""
    ss = 2 if size >= 64 else 3
    aa = 64.0 / (size * 1.2)
    pixels = bytearray(size * size * 4)
    scale = 64.0 / size
    inv_n = 1.0 / (ss * ss)
    offsets = [(i + 0.5) / ss for i in range(ss)]

    idx = 0
    for y in range(size):
        for x in range(size):
            r_acc = g_acc = b_acc = a_acc = 0.0
            for oy in offsets:
                py = (y + oy) * scale
                for ox in offsets:
                    px = (x + ox) * scale
                    r, g, b, a = render_pixel(px, py, aa)
                    r_acc += r * a
                    g_acc += g * a
                    b_acc += b * a
                    a_acc += a
            a_avg = a_acc * inv_n
            if a_avg > 1e-6:
                r_out = clamp((r_acc * inv_n) / a_avg)
                g_out = clamp((g_acc * inv_n) / a_avg)
                b_out = clamp((b_acc * inv_n) / a_avg)
            else:
                r_out = g_out = b_out = 0.0
            pixels[idx] = int(round(r_out * 255))
            pixels[idx + 1] = int(round(g_out * 255))
            pixels[idx + 2] = int(round(b_out * 255))
            pixels[idx + 3] = int(round(clamp(a_avg) * 255))
            idx += 4
    return bytes(pixels)


def encode_png(width, height, rgba_bytes):
    def chunk(tag, data):
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', crc)

    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)  # filter type 0 (None)
        start = y * stride
        raw.extend(rgba_bytes[start:start + stride])

    ihdr = struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=9)
    return (
        b'\x89PNG\r\n\x1a\n'
        + chunk(b'IHDR', ihdr)
        + chunk(b'IDAT', idat)
        + chunk(b'IEND', b'')
    )


def encode_ico(entries):
    """Build a multi-resolution Windows .ico file with PNG-encoded frames."""
    count = len(entries)
    header = struct.pack('<HHH', 0, 1, count)
    dir_entries = bytearray()
    image_data = bytearray()
    offset = 6 + 16 * count

    for size, png_bytes in entries:
        dim = 0 if size >= 256 else size
        dir_entries.extend(
            struct.pack(
                '<BBBBHHII',
                dim,
                dim,
                0,
                0,
                1,
                32,
                len(png_bytes),
                offset,
            )
        )
        image_data.extend(png_bytes)
        offset += len(png_bytes)

    return header + bytes(dir_entries) + bytes(image_data)


def main():
    os.makedirs(ICONS_DIR, exist_ok=True)
    rendered_pngs = {}

    for size in (16, 32, 48, 128, 256):
        rgba = render_rgba(size)
        rendered_pngs[size] = encode_png(size, size, rgba)

    targets = [
        ('32x32.png', rendered_pngs[32]),
        ('128x128.png', rendered_pngs[128]),
        ('128x128@2x.png', rendered_pngs[256]),
        ('icon.png', rendered_pngs[256]),
        ('icon.ico', encode_ico([
            (16, rendered_pngs[16]),
            (32, rendered_pngs[32]),
            (48, rendered_pngs[48]),
            (128, rendered_pngs[128]),
            (256, rendered_pngs[256]),
        ])),
    ]

    for filename, data in targets:
        out_path = os.path.join(ICONS_DIR, filename)
        with open(out_path, 'wb') as f:
            f.write(data)
        print(f"[OK] Generated {out_path} ({len(data):,} bytes)")


if __name__ == '__main__':
    main()
