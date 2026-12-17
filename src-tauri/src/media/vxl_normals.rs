//! Westwood VXL on-disk normal lookup tables for Tiberian Sun (36 normals)
//! and Red Alert 2 / Yuri's Revenge (244 normals, tail-replicated to 256 slots).

use serde::Serialize;

/// `section_tailer.normal_type` value selecting the Tiberian Sun 36-entry table.
pub const NORMAL_TYPE_TS: u8 = 2;
/// `section_tailer.normal_type` value selecting the Red Alert 2 / Yuri's Revenge 244-entry table.
pub const NORMAL_TYPE_RA2: u8 = 4;
/// Number of defined normal entries in the Tiberian Sun table.
pub const TS_NORMAL_COUNT: usize = 36;
/// Number of defined normal entries in the Red Alert 2 / Yuri's Revenge table.
pub const RA2_NORMAL_COUNT: usize = 244;

const fn decode_rgb_normal(r: u8, g: u8, b: u8) -> [f32; 3] {
    [
        (r as f32) / 127.5 - 1.0,
        (g as f32) / 127.5 - 1.0,
        (b as f32) / 127.5 - 1.0,
    ]
}

const TS_RAW: [[u8; 3]; TS_NORMAL_COUNT] = [
    [213, 152, 36],
    [161, 202, 29],
    [122, 139, 0],
    [54, 115, 23],
    [105, 54, 25],
    [173, 88, 15],
    [230, 83, 67],
    [140, 247, 85],
    [86, 202, 32],
    [25, 170, 64],
    [42, 52, 69],
    [167, 25, 62],
    [251, 146, 104],
    [214, 214, 94],
    [61, 233, 100],
    [4, 104, 100],
    [94, 7, 98],
    [155, 3, 139],
    [245, 98, 166],
    [116, 251, 156],
    [52, 216, 179],
    [9, 174, 139],
    [37, 39, 149],
    [220, 40, 124],
    [236, 175, 173],
    [187, 234, 162],
    [115, 210, 223],
    [12, 107, 178],
    [100, 18, 187],
    [191, 41, 196],
    [202, 113, 229],
    [183, 185, 226],
    [122, 138, 254],
    [51, 155, 225],
    [62, 76, 225],
    [136, 66, 239],
];

const RA2_RAW: [[u8; 3]; RA2_NORMAL_COUNT] = [
    [194, 81, 29],
    [146, 183, 240],
    [180, 221, 59],
    [137, 244, 77],
    [87, 246, 104],
    [28, 206, 113],
    [12, 182, 118],
    [0, 126, 133],
    [2, 107, 111],
    [11, 81, 102],
    [47, 35, 89],
    [87, 24, 63],
    [146, 23, 56],
    [36, 38, 118],
    [191, 112, 18],
    [185, 238, 105],
    [126, 112, 0],
    [114, 85, 7],
    [198, 223, 83],
    [119, 232, 55],
    [88, 229, 60],
    [41, 213, 87],
    [28, 111, 205],
    [9, 162, 94],
    [38, 57, 69],
    [55, 61, 45],
    [134, 8, 82],
    [224, 200, 87],
    [127, 166, 6],
    [119, 1, 108],
    [208, 133, 29],
    [194, 158, 23],
    [161, 208, 35],
    [133, 213, 33],
    [104, 213, 36],
    [76, 208, 43],
    [57, 187, 39],
    [29, 138, 47],
    [42, 112, 34],
    [58, 86, 28],
    [78, 60, 30],
    [94, 39, 41],
    [125, 38, 35],
    [166, 66, 22],
    [214, 102, 37],
    [96, 112, 4],
    [229, 124, 51],
    [80, 139, 9],
    [85, 85, 14],
    [106, 60, 21],
    [143, 87, 7],
    [172, 92, 13],
    [158, 116, 4],
    [177, 137, 10],
    [160, 161, 9],
    [146, 188, 17],
    [85, 188, 23],
    [67, 113, 15],
    [231, 94, 62],
    [67, 164, 21],
    [226, 177, 65],
    [207, 177, 41],
    [221, 153, 45],
    [188, 199, 42],
    [176, 181, 22],
    [115, 191, 17],
    [97, 165, 9],
    [110, 139, 1],
    [22, 165, 65],
    [205, 47, 65],
    [136, 61, 18],
    [156, 42, 36],
    [187, 54, 41],
    [177, 32, 57],
    [227, 66, 77],
    [250, 144, 97],
    [239, 149, 70],
    [208, 202, 63],
    [150, 229, 54],
    [150, 224, 206],
    [58, 213, 64],
    [40, 164, 41],
    [52, 139, 25],
    [22, 110, 57],
    [36, 84, 49],
    [149, 13, 180],
    [116, 20, 58],
    [163, 15, 79],
    [213, 73, 50],
    [235, 62, 107],
    [252, 114, 103],
    [235, 194, 114],
    [213, 219, 108],
    [168, 238, 80],
    [104, 243, 80],
    [70, 232, 83],
    [37, 190, 62],
    [2, 135, 101],
    [15, 74, 158],
    [20, 81, 74],
    [63, 39, 61],
    [103, 9, 85],
    [152, 3, 108],
    [193, 27, 83],
    [243, 89, 89],
    [253, 111, 132],
    [254, 140, 126],
    [224, 209, 136],
    [153, 249, 102],
    [122, 252, 102],
    [71, 242, 128],
    [22, 188, 88],
    [12, 137, 72],
    [9, 109, 83],
    [26, 56, 96],
    [72, 19, 88],
    [126, 4, 160],
    [202, 24, 116],
    [216, 42, 95],
    [240, 173, 91],
    [227, 152, 203],
    [193, 192, 215],
    [178, 215, 203],
    [107, 242, 179],
    [43, 195, 194],
    [32, 170, 200],
    [47, 121, 226],
    [168, 95, 243],
    [56, 179, 220],
    [26, 140, 203],
    [45, 39, 170],
    [111, 33, 212],
    [140, 27, 206],
    [179, 66, 226],
    [216, 57, 187],
    [251, 126, 156],
    [248, 167, 121],
    [199, 232, 130],
    [169, 248, 128],
    [105, 253, 126],
    [42, 221, 134],
    [22, 198, 142],
    [4, 142, 156],
    [5, 89, 135],
    [17, 63, 126],
    [59, 20, 115],
    [106, 2, 136],
    [137, 0, 132],
    [222, 42, 127],
    [247, 85, 119],
    [247, 91, 152],
    [225, 197, 168],
    [209, 220, 157],
    [137, 254, 128],
    [121, 252, 154],
    [59, 232, 154],
    [38, 211, 164],
    [3, 155, 125],
    [4, 109, 157],
    [29, 49, 148],
    [70, 20, 167],
    [77, 10, 139],
    [177, 10, 133],
    [201, 25, 146],
    [237, 65, 139],
    [242, 141, 179],
    [249, 157, 151],
    [190, 225, 178],
    [152, 249, 155],
    [181, 239, 153],
    [79, 235, 174],
    [59, 218, 185],
    [15, 157, 179],
    [12, 125, 181],
    [31, 62, 180],
    [63, 38, 192],
    [97, 9, 165],
    [156, 5, 152],
    [221, 46, 158],
    [244, 119, 76],
    [242, 106, 177],
    [237, 171, 176],
    [207, 204, 190],
    [164, 236, 181],
    [136, 242, 181],
    [91, 247, 150],
    [54, 230, 108],
    [141, 140, 1],
    [88, 7, 111],
    [50, 26, 143],
    [90, 23, 192],
    [119, 15, 188],
    [179, 17, 165],
    [199, 34, 177],
    [234, 73, 170],
    [231, 122, 200],
    [219, 180, 198],
    [239, 184, 145],
    [178, 12, 104],
    [120, 228, 205],
    [90, 224, 200],
    [70, 205, 210],
    [46, 151, 222],
    [16, 94, 180],
    [52, 60, 206],
    [82, 45, 214],
    [132, 49, 228],
    [171, 28, 193],
    [191, 48, 204],
    [228, 88, 195],
    [211, 135, 222],
    [204, 165, 221],
    [176, 175, 234],
    [158, 154, 248],
    [129, 160, 250],
    [114, 185, 240],
    [133, 207, 226],
    [72, 70, 227],
    [72, 102, 239],
    [94, 84, 243],
    [110, 107, 252],
    [140, 100, 251],
    [152, 70, 238],
    [207, 73, 210],
    [215, 105, 217],
    [162, 124, 250],
    [186, 147, 238],
    [163, 201, 224],
    [23, 186, 173],
    [103, 209, 222],
    [84, 188, 230],
    [10, 171, 150],
    [132, 130, 254],
    [33, 82, 200],
    [50, 90, 222],
    [103, 57, 231],
    [124, 76, 244],
    [161, 44, 218],
    [193, 91, 230],
    [190, 119, 238],
    [85, 145, 246],
    [85, 145, 246],
    [85, 145, 246],
    [85, 145, 246],
];

const fn build_ts_normals() -> [[f32; 3]; TS_NORMAL_COUNT] {
    let mut out = [[0.0f32; 3]; TS_NORMAL_COUNT];
    let mut i = 0;
    while i < TS_NORMAL_COUNT {
        let [r, g, b] = TS_RAW[i];
        out[i] = decode_rgb_normal(r, g, b);
        i += 1;
    }
    out
}

const fn build_ra2_normals() -> [[f32; 3]; 256] {
    let mut out = [[0.0f32; 3]; 256];
    let mut i = 0;
    while i < RA2_NORMAL_COUNT {
        let [r, g, b] = RA2_RAW[i];
        out[i] = decode_rgb_normal(r, g, b);
        i += 1;
    }
    let tail = out[RA2_NORMAL_COUNT - 1];
    while i < 256 {
        out[i] = tail;
        i += 1;
    }
    out
}

/// Pre-decoded Tiberian Sun normal table (`normal_type == 2`, 36 vectors).
pub const TS_NORMALS: [[f32; 3]; TS_NORMAL_COUNT] = build_ts_normals();

/// Pre-decoded Red Alert 2 / Yuri's Revenge normal table (`normal_type != 2`,
/// 244 defined entries with slots `244..=255` replicated from entry `243`).
pub const RA2_NORMALS: [[f32; 3]; 256] = build_ra2_normals();

/// JSON-serializable payload returned by `get_vxl_normal_tables`.
#[derive(Debug, Clone, Serialize)]
pub struct VxlNormalTables {
    /// Length 36.
    pub ts: Vec<[f32; 3]>,
    /// Length 256 (slots 244..=255 replicate entry 243).
    pub ra2: Vec<[f32; 3]>,
}

/// Builds the full TS (36) and RA2 (256) normal tables for IPC export.
pub fn normal_tables_payload() -> VxlNormalTables {
    VxlNormalTables {
        ts: TS_NORMALS.to_vec(),
        ra2: RA2_NORMALS.to_vec(),
    }
}

/// Returns the valid exclusive upper bound of normal indices for `normal_type`.
#[inline]
pub fn normal_table_limit(normal_type: u8) -> u8 {
    if normal_type == NORMAL_TYPE_TS {
        TS_NORMAL_COUNT as u8
    } else {
        RA2_NORMAL_COUNT as u8
    }
}

/// Returns `true` if `normal_index` is inside the defined range for `normal_type`.
#[inline]
pub fn is_normal_index_valid(normal_type: u8, normal_index: u8) -> bool {
    normal_index < normal_table_limit(normal_type)
}

/// Looks up the normal vector for `(normal_type, normal_index)`.
/// Out-of-range indices clamp to the last defined entry of the chosen table.
#[inline]
pub fn lookup_normal(normal_type: u8, normal_index: u8) -> [f32; 3] {
    if normal_type == NORMAL_TYPE_TS {
        TS_NORMALS[(normal_index as usize).min(TS_NORMAL_COUNT - 1)]
    } else {
        RA2_NORMALS[(normal_index as usize).min(RA2_NORMAL_COUNT - 1)]
    }
}

/// Finds the normal table index whose direction has the largest cosine similarity with `dir`.
/// Falls back to `[0.0, 0.0, 1.0]` when `dir` is degenerate / near zero.
pub fn find_nearest_normal(normal_type: u8, dir: [f32; 3]) -> u8 {
    let mut dx = dir[0] as f64;
    let mut dy = dir[1] as f64;
    let mut dz = dir[2] as f64;
    let len_sq = dx * dx + dy * dy + dz * dz;
    if !len_sq.is_finite() || len_sq < 1e-12 {
        dx = 0.0;
        dy = 0.0;
        dz = 1.0;
    } else {
        let inv = 1.0 / len_sq.sqrt();
        dx *= inv;
        dy *= inv;
        dz *= inv;
    }

    let table: &[[f32; 3]] = if normal_type == NORMAL_TYPE_TS {
        &TS_NORMALS
    } else {
        &RA2_NORMALS[..RA2_NORMAL_COUNT]
    };

    let mut best_idx = 0usize;
    let mut best_cos = f64::NEG_INFINITY;
    for (i, n) in table.iter().enumerate() {
        let nx = n[0] as f64;
        let ny = n[1] as f64;
        let nz = n[2] as f64;
        let n_len = (nx * nx + ny * ny + nz * nz).sqrt();
        if n_len < 1e-9 {
            continue;
        }
        let cos = (dx * nx + dy * ny + dz * nz) / n_len;
        if cos > best_cos {
            best_cos = cos;
            best_idx = i;
        }
    }
    best_idx as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normal_tables_have_expected_lengths_and_unit_magnitudes() {
        let payload = normal_tables_payload();
        assert_eq!(payload.ts.len(), 36);
        assert_eq!(payload.ra2.len(), 256);

        for (i, n) in TS_NORMALS.iter().enumerate() {
            let len = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
            assert!(
                (0.95..=1.05).contains(&len),
                "TS normal {i} has unexpected magnitude {len}"
            );
        }
        for (i, n) in RA2_NORMALS.iter().enumerate() {
            let len = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
            assert!(
                (0.95..=1.05).contains(&len),
                "RA2 normal {i} has unexpected magnitude {len}"
            );
        }

        // Tail slots 244..=255 replicate entry 243
        for slot in RA2_NORMAL_COUNT..256 {
            assert_eq!(RA2_NORMALS[slot], RA2_NORMALS[RA2_NORMAL_COUNT - 1]);
        }
    }

    #[test]
    fn lookup_clamps_oob_and_nearest_roundtrips() {
        assert_eq!(lookup_normal(NORMAL_TYPE_TS, 200), TS_NORMALS[35]);
        assert_eq!(lookup_normal(NORMAL_TYPE_RA2, 255), RA2_NORMALS[243]);
        assert!(is_normal_index_valid(NORMAL_TYPE_TS, 35));
        assert!(!is_normal_index_valid(NORMAL_TYPE_TS, 36));
        assert!(is_normal_index_valid(NORMAL_TYPE_RA2, 243));
        assert!(!is_normal_index_valid(NORMAL_TYPE_RA2, 244));

        for i in 0..TS_NORMAL_COUNT as u8 {
            let n = lookup_normal(NORMAL_TYPE_TS, i);
            let mapped = find_nearest_normal(NORMAL_TYPE_TS, n);
            assert_eq!(mapped, i, "TS normal {i} should map back to itself");
        }
        // Check degenerate input resolves cleanly without panic
        let fallback_idx = find_nearest_normal(NORMAL_TYPE_RA2, [0.0, 0.0, 0.0]);
        assert!(is_normal_index_valid(NORMAL_TYPE_RA2, fallback_idx));
        let up = lookup_normal(NORMAL_TYPE_RA2, fallback_idx);
        assert!(up[2] > 0.95, "zero vector fallback should pick +Z normal");
    }
}
