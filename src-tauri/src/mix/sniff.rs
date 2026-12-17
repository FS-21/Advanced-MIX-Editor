use crate::mix::lmd::LMD_HEADER_SIGNATURE;

const GMC_V5_MAGIC: u32 = 0x7498_B2F1;

/// Returns `true` when `name` uses a theater or tile extension that may hold either a TMP
/// terrain template or a theater-specific SHP sprite (bridges, smudges, trees, buildings).
pub fn is_ambiguous_theater_ext(name: &str) -> bool {
    let mut lower_buf = [0u8; 8];
    let Some(lower) = extract_ext_lower(name, &mut lower_buf) else {
        return false;
    };
    matches!(
        lower,
        "tmp"
            | "tem"
            | "sno"
            | "urb"
            | "ubn"
            | "des"
            | "lun"
            | "jun"
            | "juv"
            | "win"
            | "int"
            | "icn"
    )
}

/// Fast magic-byte + extension file type classifier returning concise uppercase labels.
pub fn sniff_file_type(name: &str, head: &[u8]) -> &'static str {
    sniff_file_type_with_size(name, head, None)
}

/// Size-aware magic-byte, structural, and extension file type classifier returning concise
/// uppercase labels. Disambiguates theater extensions (`.tem`, `.des`, `.sno`, etc.) between
/// TMP terrain tiles and SHP sprites whenever header bytes are provided.
pub fn sniff_file_type_with_size(name: &str, head: &[u8], total_size: Option<u64>) -> &'static str {
    // High-confidence unambiguous magic prefixes (override unknown or missing extensions).
    if let Some(magic_ty) = sniff_strong_magic(head) {
        return magic_ty;
    }

    // Canonical Global MIX Cache filename (distinguished from generic .dat files).
    if is_gmc_filename(name) {
        return "GMC";
    }

    // Disambiguate shared theater extensions structurally before defaulting to TMP.
    if is_ambiguous_theater_ext(name) {
        if head.is_empty() {
            return "TMP";
        }
        if looks_like_tmp_iso(head, total_size) || looks_like_tmp_classic(head, total_size) {
            return "TMP";
        }
        if looks_like_shp_ts(head, total_size, true) || looks_like_shp_td(head, total_size) {
            return "SHP";
        }
        if let Some(struct_ty) = sniff_structural_with_size(head, total_size) {
            return struct_ty;
        }
        return "TMP";
    }

    // Extension-based classification (authoritative for magic-less Westwood formats).
    if let Some(ext_ty) = sniff_by_extension(name) {
        return ext_ty;
    }

    // Structural and heuristic sniffing for unknown filenames (e.g. unresolved MIX IDs).
    if let Some(struct_ty) = sniff_structural_with_size(head, total_size) {
        return struct_ty;
    }

    "BIN"
}

fn is_gmc_filename(name: &str) -> bool {
    let leaf = name.rsplit(['/', '\\']).next().unwrap_or(name);
    leaf.eq_ignore_ascii_case("global mix cache.dat")
}

fn extract_ext_lower<'a>(name: &str, lower_buf: &'a mut [u8; 8]) -> Option<&'a str> {
    let dot = name.rfind('.')?;
    if dot + 1 >= name.len() {
        return None;
    }
    let ext = &name[dot + 1..];
    if ext.len() > lower_buf.len() {
        return None;
    }
    for (dst, &b) in lower_buf.iter_mut().zip(ext.as_bytes()) {
        *dst = b.to_ascii_lowercase();
    }
    std::str::from_utf8(&lower_buf[..ext.len()]).ok()
}

fn sniff_strong_magic(head: &[u8]) -> Option<&'static str> {
    if head.len() >= 8 && &head[0..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("PNG");
    }
    if head.len() >= 6 && (&head[0..6] == b"GIF87a" || &head[0..6] == b"GIF89a") {
        return Some("GIF");
    }
    if head.len() >= 4 {
        match &head[0..4] {
            b"OggS" => return Some("OGG"),
            b"fLaC" => return Some("FLAC"),
            b"GABA"
                if head.len() >= 12
                    && u32::from_le_bytes([head[4], head[5], head[6], head[7]]) == 2 =>
            {
                return Some("IDX");
            }
            b"DDS " => return Some("DDS"),
            b" FSC" => return Some("CSF"),
            b"BIGF" | b"BIG4" if head.len() >= 16 => return Some("BIG"),
            b"BIKi" | b"BIKf" | b"BIKg" | b"BIKh" | b"BIKb" | b"BIKd" | b"BIKk" => {
                return Some("BIK");
            }
            b"MIX1" if head.len() >= 16 => {
                let idx_ofs = u32::from_le_bytes([head[4], head[5], head[6], head[7]]);
                let tail_ofs = u32::from_le_bytes([head[8], head[9], head[10], head[11]]);
                let zero = u32::from_le_bytes([head[12], head[13], head[14], head[15]]);
                if zero == 0 && idx_ofs >= 16 && idx_ofs + 4 <= tail_ofs {
                    return Some("MIX");
                }
            }
            _ => {}
        }
    }
    if head.len() >= 10 && &head[0..3] == b"ID3" {
        return Some("MP3");
    }
    if head.len() >= 3 && &head[0..3] == b"KB2" {
        return Some("BIK");
    }
    if head.len() >= 19 && &head[0..19] == b"Creative Voice File" {
        return Some("VOC");
    }
    if head.len() >= 16 && &head[0..16] == b"Voxel Animation\0" {
        return Some("VXL");
    }
    if head.len() >= 12 && &head[0..4] == b"RIFF" {
        match &head[8..12] {
            b"WAVE" => return Some("WAV"),
            b"WEBP" => return Some("WEBP"),
            b"AVI " => return Some("AVI"),
            _ => {}
        }
    }
    if head.len() >= 12 && &head[4..8] == b"ftyp" {
        return Some("MP4");
    }
    if head.len() >= 4 && head[0..4] == [0x1A, 0x45, 0xDF, 0xA3] {
        let probe_end = head.len().min(64);
        if head[..probe_end].windows(4).any(|w| w == b"webm") {
            return Some("WEBM");
        }
        return Some("MKV");
    }
    if head.len() >= 12 && &head[0..4] == b"FORM" && &head[8..12] == b"WVQA" {
        return Some("VQA");
    }
    if head.len() >= 3 && head[0] == 0xFF && head[1] == 0xD8 && head[2] == 0xFF {
        return Some("JPG");
    }
    if head.len() >= 14 && &head[0..2] == b"BM" {
        let reserved = u32::from_le_bytes([head[6], head[7], head[8], head[9]]);
        let pixel_ofs = u32::from_le_bytes([head[10], head[11], head[12], head[13]]);
        if reserved == 0 && (14..=10_000).contains(&pixel_ofs) {
            return Some("BMP");
        }
    }
    if head.len() >= 44 && &head[0..32] == LMD_HEADER_SIGNATURE {
        let entry_type = u32::from_le_bytes([head[36], head[37], head[38], head[39]]);
        return Some(if entry_type == 0 { "DAT" } else { "XIF" });
    }
    if head.len() >= 8
        && u32::from_le_bytes([head[0], head[1], head[2], head[3]]) == GMC_V5_MAGIC
    {
        let count = u32::from_le_bytes([head[4], head[5], head[6], head[7]]);
        if count <= 200_000 {
            if count == 0 || head.len() < 21 {
                return Some("GMC");
            }
            let ft_size = u32::from_le_bytes([head[12], head[13], head[14], head[15]]);
            let game = head[16];
            let lmd_count = u32::from_le_bytes([head[17], head[18], head[19], head[20]]);
            if ft_size % 4 == 0 && ft_size <= 20_000_000 && game <= 32 && lmd_count <= 4096 {
                return Some("GMC");
            }
        }
    }
    None
}

fn sniff_by_extension(name: &str) -> Option<&'static str> {
    let mut lower_buf = [0u8; 8];
    let lower = extract_ext_lower(name, &mut lower_buf)?;

    let ty = match lower {
        "mix" | "mmx" | "yro" => "MIX",
        "shp" => "SHP",
        "tmp" | "tem" | "sno" | "urb" | "ubn" | "des" | "lun" | "win" | "int" | "icn" | "jun"
        | "juv" => "TMP",
        "vxl" => "VXL",
        "hva" => "HVA",
        "vpl" => "VPL",
        "pal" => "PAL",
        "aud" => "AUD",
        "wav" => "WAV",
        "voc" => "VOC",
        "ogg" => "OGG",
        "mp3" => "MP3",
        "flac" => "FLAC",
        "vqa" => "VQA",
        "bik" | "bk2" => "BIK",
        "avi" => "AVI",
        "mp4" | "m4v" | "mov" => "MP4",
        "mkv" => "MKV",
        "webm" => "WEBM",
        "wsa" => "WSA",
        "cps" => "CPS",
        "pcx" => "PCX",
        "dds" => "DDS",
        "png" => "PNG",
        "gif" => "GIF",
        "webp" => "WEBP",
        "ico" => "ICO",
        "svg" => "SVG",
        "tga" => "TGA",
        "bmp" => "BMP",
        "jpg" | "jpeg" => "JPG",
        "csf" => "CSF",
        "ini" | "pkt" | "cfg" | "inf" => "INI",
        "map" | "mpr" | "yrm" => "MAP",
        "txt" | "log" | "doc" | "md" | "csv" => "TXT",
        "fnt" => "FNT",
        "vqp" => "VQP",
        "big" => "BIG",
        "pak" => "PAK",
        "bag" => "BAG",
        "idx" => "IDX",
        "w3d" => "W3D",
        "xif" => "XIF",
        "eng" | "fre" | "ger" | "str" => "STR",
        "dat" => "DAT",
        "bin" => "BIN",
        _ => return None,
    };
    Some(ty)
}

fn looks_like_tmp_iso(head: &[u8], total_size: Option<u64>) -> bool {
    if head.len() < 20 {
        return false;
    }
    let cx = i32::from_le_bytes([head[0], head[1], head[2], head[3]]);
    let cy = i32::from_le_bytes([head[4], head[5], head[6], head[7]]);
    let bw = i32::from_le_bytes([head[8], head[9], head[10], head[11]]);
    let bh = i32::from_le_bytes([head[12], head[13], head[14], head[15]]);
    if !(1..=512).contains(&cx) || !(1..=512).contains(&cy) {
        return false;
    }
    let is_standard = (bw == 48 && bh == 24) || (bw == 60 && bh == 30);
    let is_custom = !is_standard && (4..=4096).contains(&bw) && (bw % 4) == 0 && bh == bw / 2;
    if !is_standard && !is_custom {
        return false;
    }
    let Some(count) = (cx as u64).checked_mul(cy as u64).filter(|&n| n <= 65_536) else {
        return false;
    };
    let Some(table_end) = count.checked_mul(4).and_then(|n| n.checked_add(16)) else {
        return false;
    };
    if let Some(ts) = total_size {
        if table_end > ts {
            return false;
        }
    }

    let diamond_len = ((bw as u64) * (bh as u64)) / 2;
    let sampled = ((head.len() - 16) / 4).min(count as usize);
    let mut positive_count = 0usize;
    let mut first_pos_off: Option<u64> = None;

    for i in 0..sampled {
        let p = 16 + i * 4;
        let off = i32::from_le_bytes([head[p], head[p + 1], head[p + 2], head[p + 3]]);
        if off < 0 && is_custom {
            return false;
        }
        if off > 0 {
            let uoff = off as u64;
            if uoff < table_end {
                return false;
            }
            if let Some(ts) = total_size {
                if uoff > ts {
                    return false;
                }
                if is_custom
                    && uoff
                        .checked_add(52 + diamond_len)
                        .map_or(true, |end| end > ts)
                {
                    return false;
                }
            }
            positive_count += 1;
            if first_pos_off.is_none() {
                first_pos_off = Some(uoff);
            }
        }
    }

    if is_custom {
        if positive_count == 0 {
            return total_size == Some(table_end);
        }
        if let Some(uoff) = first_pos_off {
            if let Ok(off_usize) = usize::try_from(uoff) {
                if off_usize.saturating_add(52) <= head.len() {
                    let extra_ofs = i32::from_le_bytes([
                        head[off_usize + 8],
                        head[off_usize + 9],
                        head[off_usize + 10],
                        head[off_usize + 11],
                    ]);
                    let z_ofs = i32::from_le_bytes([
                        head[off_usize + 12],
                        head[off_usize + 13],
                        head[off_usize + 14],
                        head[off_usize + 15],
                    ]);
                    let extra_z_ofs = i32::from_le_bytes([
                        head[off_usize + 16],
                        head[off_usize + 17],
                        head[off_usize + 18],
                        head[off_usize + 19],
                    ]);
                    let extra_w = i32::from_le_bytes([
                        head[off_usize + 28],
                        head[off_usize + 29],
                        head[off_usize + 30],
                        head[off_usize + 31],
                    ]);
                    let extra_h = i32::from_le_bytes([
                        head[off_usize + 32],
                        head[off_usize + 33],
                        head[off_usize + 34],
                        head[off_usize + 35],
                    ]);
                    let flags = u32::from_le_bytes([
                        head[off_usize + 36],
                        head[off_usize + 37],
                        head[off_usize + 38],
                        head[off_usize + 39],
                    ]);
                    if extra_ofs < 0 || z_ofs < 0 || extra_z_ofs < 0 {
                        return false;
                    }
                    let min_rel = 52 + diamond_len;
                    if (flags & 0x02) != 0 && z_ofs > 0 {
                        let zo = z_ofs as u64;
                        if zo < min_rel {
                            return false;
                        }
                        if let Some(ts) = total_size {
                            if uoff
                                .checked_add(zo)
                                .and_then(|s| s.checked_add(diamond_len))
                                .map_or(true, |end| end > ts)
                            {
                                return false;
                            }
                        }
                    }
                    if (flags & 0x01) != 0 && extra_w > 0 && extra_h > 0 {
                        if extra_w > 4096 || extra_h > 4096 {
                            return false;
                        }
                        let Some(extra_len) = (extra_w as u64)
                            .checked_mul(extra_h as u64)
                            .filter(|&n| n <= 4 * 1024 * 1024)
                        else {
                            return false;
                        };
                        if extra_ofs > 0 {
                            let eo = extra_ofs as u64;
                            if eo < min_rel {
                                return false;
                            }
                            if let Some(ts) = total_size {
                                if uoff
                                    .checked_add(eo)
                                    .and_then(|s| s.checked_add(extra_len))
                                    .map_or(true, |end| end > ts)
                                {
                                    return false;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    true
}

fn looks_like_tmp_classic(head: &[u8], total_size: Option<u64>) -> bool {
    const CLASSIC_TD_HEADER_BYTES: u64 = 32;
    const CLASSIC_RA_HEADER_BYTES: u64 = 40;

    if head.len() < CLASSIC_TD_HEADER_BYTES as usize {
        return false;
    }
    let w = u16::from_le_bytes([head[0], head[1]]);
    let h = u16::from_le_bytes([head[2], head[3]]);
    let count = u16::from_le_bytes([head[4], head[5]]);
    let allocated = u16::from_le_bytes([head[6], head[7]]);
    if w != 24 || h != 24 || allocated != 0 || count == 0 || count > 4096 {
        return false;
    }

    // Classic RA1 40-byte header check.
    if head.len() >= CLASSIC_RA_HEADER_BYTES as usize {
        let raw_bx = u16::from_le_bytes([head[8], head[9]]) as u64;
        let raw_by = u16::from_le_bytes([head[10], head[11]]) as u64;
        let declared_size = u32::from_le_bytes([head[12], head[13], head[14], head[15]]) as u64;
        let icons_ptr = u32::from_le_bytes([head[16], head[17], head[18], head[19]]) as u64;
        let map_ptr = u32::from_le_bytes([head[36], head[37], head[38], head[39]]) as u64;
        if (1..=128).contains(&raw_bx)
            && (1..=128).contains(&raw_by)
            && icons_ptr >= CLASSIC_RA_HEADER_BYTES
        {
            let size_ok = match total_size {
                Some(ts) => {
                    (declared_size == ts || icons_ptr == CLASSIC_RA_HEADER_BYTES)
                        && icons_ptr < ts
                        && ((raw_bx == 1 && raw_by == 1 && count > 1)
                            || (map_ptr >= CLASSIC_RA_HEADER_BYTES
                                && map_ptr
                                    .checked_add(raw_bx * raw_by)
                                    .map_or(false, |end| end <= ts)))
                }
                None => declared_size >= CLASSIC_RA_HEADER_BYTES && icons_ptr == CLASSIC_RA_HEADER_BYTES,
            };
            if size_ok {
                return true;
            }
        }
    }

    // Classic TD 32-byte header check.
    let declared_size = u32::from_le_bytes([head[8], head[9], head[10], head[11]]) as u64;
    let icons_ptr = u32::from_le_bytes([head[12], head[13], head[14], head[15]]) as u64;
    if icons_ptr < CLASSIC_TD_HEADER_BYTES {
        return false;
    }
    match total_size {
        Some(ts) => {
            (declared_size == ts || icons_ptr == CLASSIC_TD_HEADER_BYTES) && icons_ptr < ts
        }
        None => declared_size >= CLASSIC_TD_HEADER_BYTES && icons_ptr == CLASSIC_TD_HEADER_BYTES,
    }
}

fn looks_like_shp_ts(head: &[u8], total_size: Option<u64>, allow_empty_prefix: bool) -> bool {
    if head.len() < 32 {
        return false;
    }
    let zero = u16::from_le_bytes([head[0], head[1]]);
    let cx = u16::from_le_bytes([head[2], head[3]]);
    let cy = u16::from_le_bytes([head[4], head[5]]);
    let c_images = u16::from_le_bytes([head[6], head[7]]);
    if zero != 0 || !(1..=4096).contains(&cx) || !(1..=4096).contains(&cy) || c_images == 0 {
        return false;
    }
    let headers_bytes = 8u64 + (c_images as u64) * 24;
    if let Some(ts) = total_size {
        if headers_bytes > ts {
            return false;
        }
    }

    let sample_count = (c_images as usize).min((head.len() - 8) / 24);
    let mut saw_non_empty = false;
    for i in 0..sample_count {
        let p = 8 + i * 24;
        let fx = u16::from_le_bytes([head[p], head[p + 1]]);
        let fy = u16::from_le_bytes([head[p + 2], head[p + 3]]);
        let fcx = u16::from_le_bytes([head[p + 4], head[p + 5]]);
        let fcy = u16::from_le_bytes([head[p + 6], head[p + 7]]);
        // Low byte holds compression/type flags (0..=3); upper bytes and radar RGB may be non-zero.
        let comp_byte = head[p + 8];
        let offset = u32::from_le_bytes([head[p + 20], head[p + 21], head[p + 22], head[p + 23]]) as u64;

        if comp_byte > 3 {
            return false;
        }
        if offset == 0 || fcx == 0 || fcy == 0 {
            if offset != 0 {
                if offset < headers_bytes {
                    return false;
                }
                if let Some(ts) = total_size {
                    if offset >= ts {
                        return false;
                    }
                }
            }
            continue;
        }

        if fx.checked_add(fcx).map_or(true, |end| end > cx)
            || fy.checked_add(fcy).map_or(true, |end| end > cy)
        {
            return false;
        }
        if offset < headers_bytes {
            return false;
        }
        if let Some(ts) = total_size {
            if offset >= ts {
                return false;
            }
        }
        saw_non_empty = true;
    }

    saw_non_empty
        || (allow_empty_prefix && (c_images as usize) > sample_count)
        || total_size == Some(headers_bytes)
}

fn looks_like_shp_td(head: &[u8], total_size: Option<u64>) -> bool {
    if head.len() < 14 + 8 {
        return false;
    }
    let c_images = u16::from_le_bytes([head[0], head[1]]);
    let hdr_x = u16::from_le_bytes([head[2], head[3]]);
    let hdr_y = u16::from_le_bytes([head[4], head[5]]);
    let cx = u16::from_le_bytes([head[6], head[7]]);
    let cy = u16::from_le_bytes([head[8], head[9]]);
    if c_images == 0 || hdr_x != 0 || hdr_y != 0 || !(1..=2048).contains(&cx) || !(1..=2048).contains(&cy) {
        return false;
    }
    let table_end = 14u64 + (c_images as u64 + 2) * 8;
    if let Some(ts) = total_size {
        if table_end > ts {
            return false;
        }
    }

    let sample_count = (c_images as usize).min((head.len() - 14) / 8);
    for i in 0..sample_count {
        let p = 14 + i * 8;
        let word0 = u32::from_le_bytes([head[p], head[p + 1], head[p + 2], head[p + 3]]);
        if i > 0 && word0 == 0 {
            continue;
        }
        let fmt = (word0 >> 24) as u8;
        let ofs = (word0 & 0x00FF_FFFF) as u64;
        if !matches!(fmt, 0x80 | 0x40 | 0x20) || ofs < table_end {
            return false;
        }
        if let Some(ts) = total_size {
            if ofs >= ts {
                return false;
            }
        }
    }
    true
}

fn sniff_structural_with_size(head: &[u8], total_size: Option<u64>) -> Option<&'static str> {
    if head.is_empty() {
        return None;
    }

    // 6-bit Westwood PAL (exact 768 bytes, all RGB components in 0..=63)
    if head.len() == 768
        && total_size.map_or(true, |ts| ts == 768)
        && head.iter().all(|&b| b <= 63)
    {
        return Some("PAL");
    }

    // Structural MIX check (Extended or TD plain)
    if looks_like_mix_header(head) {
        return Some("MIX");
    }

    // Westwood AUD header check
    if head.len() >= 12 {
        let rate = u16::from_le_bytes([head[0], head[1]]);
        let size_in = u32::from_le_bytes([head[2], head[3], head[4], head[5]]);
        let size_out = u32::from_le_bytes([head[6], head[7], head[8], head[9]]);
        let flags = head[10];
        let comp = head[11];
        if (8000..=48000).contains(&rate)
            && size_in > 0
            && size_out >= size_in
            && (flags & !0x03) == 0
            && (comp == 1 || comp == 99)
        {
            if head.len() < 20
                || u32::from_le_bytes([head[16], head[17], head[18], head[19]]) == 0x0000_DEAF
            {
                return Some("AUD");
            }
        }
    }

    // PCX header check
    if head.len() >= 128
        && head[0] == 0x0A
        && head[1] <= 5
        && head[2] <= 1
        && matches!(head[3], 1 | 2 | 4 | 8)
        && head[64] == 0
        && matches!(head[65], 1 | 3 | 4)
    {
        let xmin = u16::from_le_bytes([head[4], head[5]]);
        let ymin = u16::from_le_bytes([head[6], head[7]]);
        let xmax = u16::from_le_bytes([head[8], head[9]]);
        let ymax = u16::from_le_bytes([head[10], head[11]]);
        if xmax >= xmin && ymax >= ymin && (xmax - xmin) < 8192 && (ymax - ymin) < 8192 {
            return Some("PCX");
        }
    }

    // Isometric TS/RA2/YR or classic TD/RA1 TMP terrain header
    if looks_like_tmp_iso(head, total_size) || looks_like_tmp_classic(head, total_size) {
        return Some("TMP");
    }

    // TS/RA2/YR or classic TD/RA1 SHP sprite header
    if looks_like_shp_ts(head, total_size, false) || looks_like_shp_td(head, total_size) {
        return Some("SHP");
    }

    // MPEG audio frame sync fallback (valid version, layer, bitrate, and sample-rate bits)
    if head.len() >= 4
        && head[0] == 0xFF
        && (head[1] & 0xE0) == 0xE0
        && (head[1] & 0x18) != 0x08
        && (head[1] & 0x06) != 0x00
        && (head[2] & 0xF0) != 0xF0
        && (head[2] & 0x0C) != 0x0C
    {
        return Some("MP3");
    }

    // Printable ASCII / INI / TXT heuristic
    if is_likely_text(head) {
        if looks_like_ini(head) {
            return Some("INI");
        }
        return Some("TXT");
    }

    None
}

/// Conservative structural check for MIX archive headers inside raw bytes.
pub(crate) fn looks_like_mix_header(head: &[u8]) -> bool {
    if head.len() < 10 {
        return false;
    }
    let first_u16 = u16::from_le_bytes([head[0], head[1]]);
    if first_u16 == 0 {
        // Extended header: flags must only use bits 0x0001_0000 (checksum) and 0x0002_0000 (encrypted)
        let flags = u32::from_le_bytes([head[0], head[1], head[2], head[3]]);
        if (flags & !0x0003_0000) != 0 {
            return false;
        }
        if (flags & 0x0002_0000) != 0 {
            // Encrypted extended MIX: requires at least 4 + 80 + 8 = 92 bytes; verify decrypted header sanity
            if head.len() < 92 {
                return false;
            }
            let mut key_src = [0u8; 80];
            key_src.copy_from_slice(&head[4..84]);
            let bf_key = crate::mix::crypto::decrypt_blowfish_key(&key_src);
            let mut first_block = [0u8; 8];
            first_block.copy_from_slice(&head[84..92]);
            if crate::mix::crypto::blowfish_decrypt_ecb_in_place(&bf_key, &mut first_block).is_err()
            {
                return false;
            }
            let c_files = u16::from_le_bytes([first_block[0], first_block[1]]);
            let data_size = u32::from_le_bytes([
                first_block[2],
                first_block[3],
                first_block[4],
                first_block[5],
            ]);
            return c_files > 0 && c_files <= 32_768 && data_size > 0;
        } else {
            // Unencrypted extended MIX
            let c_files = u16::from_le_bytes([head[4], head[5]]);
            let data_size = u32::from_le_bytes([head[6], head[7], head[8], head[9]]);
            if c_files == 0 || data_size == 0 {
                return false;
            }
            if head.len() >= 22 {
                let ofs0 = u32::from_le_bytes([head[14], head[15], head[16], head[17]]) as u64;
                let sz0 = u32::from_le_bytes([head[18], head[19], head[20], head[21]]) as u64;
                if ofs0 + sz0 > data_size as u64 {
                    return false;
                }
                if c_files >= 2 && head.len() >= 34 {
                    let id0 = i32::from_le_bytes([head[10], head[11], head[12], head[13]]);
                    let id1 = i32::from_le_bytes([head[22], head[23], head[24], head[25]]);
                    let ofs1 = u32::from_le_bytes([head[26], head[27], head[28], head[29]]) as u64;
                    let sz1 = u32::from_le_bytes([head[30], head[31], head[32], head[33]]) as u64;
                    if id0 > id1 || ofs1 + sz1 > data_size as u64 {
                        return false;
                    }
                }
                return true;
            }
        }
    } else if head.len() >= 30 {
        // TD Plain header (require at least 2 sorted valid entries or 1 entry matching size)
        let c_files = first_u16;
        let data_size = u32::from_le_bytes([head[2], head[3], head[4], head[5]]);
        if c_files == 0 || c_files > 8192 || data_size == 0 {
            return false;
        }
        let id0 = i32::from_le_bytes([head[6], head[7], head[8], head[9]]);
        let ofs0 = u32::from_le_bytes([head[10], head[11], head[12], head[13]]) as u64;
        let sz0 = u32::from_le_bytes([head[14], head[15], head[16], head[17]]) as u64;
        if ofs0 + sz0 > data_size as u64 {
            return false;
        }
        if c_files == 1 {
            return ofs0 == 0 && sz0 == data_size as u64;
        }
        let id1 = i32::from_le_bytes([head[18], head[19], head[20], head[21]]);
        let ofs1 = u32::from_le_bytes([head[22], head[23], head[24], head[25]]) as u64;
        let sz1 = u32::from_le_bytes([head[26], head[27], head[28], head[29]]) as u64;
        return id0 <= id1 && ofs1 + sz1 <= data_size as u64;
    }

    false
}

fn is_likely_text(head: &[u8]) -> bool {
    let sample = &head[..head.len().min(512)];
    if sample.is_empty() {
        return false;
    }
    let mut control = 0usize;
    for &b in sample {
        if b == 0 {
            return false;
        }
        if b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r') {
            control += 1;
        }
    }
    control * 50 <= sample.len()
}

fn looks_like_ini(head: &[u8]) -> bool {
    let sample = &head[..head.len().min(4096)];
    for i in 0..sample.len().saturating_sub(1) {
        if sample[i] == b'['
            && (sample[i + 1].is_ascii_alphabetic() || sample[i + 1] == b'_')
            && (i == 0 || sample[i - 1] == b'\n' || sample[i - 1] == b'\r')
        {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_magic_and_extensions() {
        assert_eq!(sniff_file_type("unknown", b"\x89PNG\r\n\x1a\nrest"), "PNG");
        assert_eq!(sniff_file_type("unknown", b"GIF89a\x01\x00"), "GIF");
        assert_eq!(sniff_file_type("unknown", b"RIFF\x24\x00\x00\x00WEBPVP8 "), "WEBP");
        assert_eq!(sniff_file_type("icon.ico", &[]), "ICO");
        assert_eq!(sniff_file_type("vector.svg", b"<svg></svg>"), "SVG");
        assert_eq!(sniff_file_type("unknown", b"OggS\x00\x02"), "OGG");
        assert_eq!(sniff_file_type("unknown", b"fLaC\x00\x00\x00\x22"), "FLAC");
        assert_eq!(
            sniff_file_type("unknown", b"GABA\x02\x00\x00\x00\x05\x00\x00\x00"),
            "IDX"
        );
        assert_eq!(
            sniff_file_type("unknown", b"ID3\x03\x00\x00\x00\x00\x00\x20"),
            "MP3"
        );
        assert_eq!(sniff_file_type("unknown", &[0xFF, 0xFB, 0x90, 0x64]), "MP3");
        assert_eq!(sniff_file_type("music.flac", &[]), "FLAC");
        assert_eq!(sniff_file_type("unknown", b"DDS \x7c\x00\x00\x00"), "DDS");
        assert_eq!(sniff_file_type("unknown", b"RIFF\x24\x00\x00\x00WAVEfmt "), "WAV");
        assert_eq!(sniff_file_type("unknown", b"RIFF\x24\x00\x00\x00AVI LIST"), "AVI");
        assert_eq!(
            sniff_file_type("unknown", b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00"),
            "MP4"
        );
        assert_eq!(
            sniff_file_type("unknown", b"\x1A\x45\xDF\xA3\x9F\x42\x82\x84webm"),
            "WEBM"
        );
        assert_eq!(
            sniff_file_type("unknown", b"\x1A\x45\xDF\xA3\x9F\x42\x82\x88matroska"),
            "MKV"
        );
        assert_eq!(sniff_file_type("intro.avi", &[]), "AVI");
        assert_eq!(sniff_file_type("cutscene.mp4", &[]), "MP4");
        assert_eq!(sniff_file_type("clip.m4v", &[]), "MP4");
        assert_eq!(sniff_file_type("movie.mov", &[]), "MP4");
        assert_eq!(sniff_file_type("movie.mkv", &[]), "MKV");
        assert_eq!(sniff_file_type("movie.webm", &[]), "WEBM");
        assert_eq!(sniff_file_type("movie.bk2", &[]), "BIK");
        assert_eq!(sniff_file_type("unknown", b"FORM\x00\x00\x00\x10WVQAVQHD"), "VQA");
        assert_eq!(sniff_file_type("unknown", b" FSC\x03\x00\x00\x00"), "CSF");
        assert_eq!(sniff_file_type("unknown", b"Voxel Animation\0extra"), "VXL");
        assert_eq!(sniff_file_type("unknown", b"[General]\r\nName=Test\r\n"), "INI");
        assert_eq!(sniff_file_type("e1.shp", &[]), "SHP");
        assert_eq!(sniff_file_type("temperat.tem", &[]), "TMP");
        assert_eq!(sniff_file_type("conquer.mix", &[]), "MIX");
        assert_eq!(sniff_file_type("map.yro", &[]), "MIX");
        assert_eq!(sniff_file_type("0x12345678", &[0x00, 0x01, 0xFF, 0xFE]), "BIN");
    }

    #[test]
    fn disambiguates_theater_extensions_between_shp_and_tmp() {
        assert!(is_ambiguous_theater_ext("bridgb.des"));
        assert!(is_ambiguous_theater_ext("CLAT01.TEM"));
        assert!(is_ambiguous_theater_ext("burnt01.sno"));
        assert!(is_ambiguous_theater_ext("tile.icn"));
        assert!(!is_ambiguous_theater_ext("e1.shp"));
        assert!(!is_ambiguous_theater_ext("rules.ini"));

        // Empty header preserves TMP fallback.
        assert_eq!(sniff_file_type_with_size("bridgb.des", &[], Some(1024)), "TMP");

        // TS/RA2 SHP under .des extension with empty frame 0, non-zero upper flag bytes, and radar RGB.
        let mut ts_shp = vec![0u8; 8 + 2 * 24 + 32];
        ts_shp[0..2].copy_from_slice(&0u16.to_le_bytes()); // zero marker
        ts_shp[2..4].copy_from_slice(&120u16.to_le_bytes()); // width
        ts_shp[4..6].copy_from_slice(&90u16.to_le_bytes()); // height
        ts_shp[6..8].copy_from_slice(&2u16.to_le_bytes()); // frame count
        // Frame 0 is intentionally all zeros (empty frame).
        // Frame 1 is non-empty RLE-zero (comp byte 2) with non-zero upper flag bytes and radar color.
        let f1 = 8 + 24;
        ts_shp[f1..f1 + 2].copy_from_slice(&10u16.to_le_bytes());
        ts_shp[f1 + 2..f1 + 4].copy_from_slice(&12u16.to_le_bytes());
        ts_shp[f1 + 4..f1 + 6].copy_from_slice(&40u16.to_le_bytes());
        ts_shp[f1 + 6..f1 + 8].copy_from_slice(&30u16.to_le_bytes());
        ts_shp[f1 + 8] = 2;
        ts_shp[f1 + 9] = 0x5A;
        ts_shp[f1 + 10] = 0x10;
        ts_shp[f1 + 12..f1 + 15].copy_from_slice(&[180, 140, 90]);
        ts_shp[f1 + 20..f1 + 24].copy_from_slice(&(56u32).to_le_bytes());
        assert_eq!(
            sniff_file_type_with_size("bridgb.des", &ts_shp, Some(ts_shp.len() as u64)),
            "SHP"
        );
        // Unnamed MIX entry with the same header also classifies as SHP.
        assert_eq!(
            sniff_file_type_with_size("0xABCD1234", &ts_shp, Some(ts_shp.len() as u64)),
            "SHP"
        );

        // Multi-frame TS SHP whose first 10 frames (entire 256B head) are empty.
        let mut empty_lead = vec![0u8; 256];
        empty_lead[2..4].copy_from_slice(&64u16.to_le_bytes());
        empty_lead[4..6].copy_from_slice(&64u16.to_le_bytes());
        empty_lead[6..8].copy_from_slice(&20u16.to_le_bytes());
        assert_eq!(
            sniff_file_type_with_size("burnt01.des", &empty_lead, Some(8 + 20 * 24 + 100)),
            "SHP"
        );

        // Classic TD/RA1 SHP under .tem extension.
        let total_td_shp = 14 + (2 + 2) * 8 + 64;
        let mut td_shp = vec![0u8; total_td_shp];
        td_shp[0..2].copy_from_slice(&2u16.to_le_bytes());
        td_shp[2..4].copy_from_slice(&0u16.to_le_bytes());
        td_shp[4..6].copy_from_slice(&0u16.to_le_bytes());
        td_shp[6..8].copy_from_slice(&48u16.to_le_bytes());
        td_shp[8..10].copy_from_slice(&48u16.to_le_bytes());
        let first_word = (0x80u32 << 24) | 46u32;
        td_shp[14..18].copy_from_slice(&first_word.to_le_bytes());
        assert_eq!(
            sniff_file_type_with_size("tree01.tem", &td_shp, Some(total_td_shp as u64)),
            "SHP"
        );

        // Isometric TS (48x24) and RA2/YR (60x30) TMP files under .tem and .des.
        for (name, bw, bh) in [("clear01.tem", 48i32, 24i32), ("sand01.des", 60i32, 30i32)] {
            let mut iso = vec![0u8; 256];
            iso[0..4].copy_from_slice(&2i32.to_le_bytes());
            iso[4..8].copy_from_slice(&2i32.to_le_bytes());
            iso[8..12].copy_from_slice(&bw.to_le_bytes());
            iso[12..16].copy_from_slice(&bh.to_le_bytes());
            iso[16..20].copy_from_slice(&32i32.to_le_bytes()); // table_end = 16 + 4*4 = 32
            iso[20..24].copy_from_slice(&0i32.to_le_bytes()); // empty slot
            iso[24..28].copy_from_slice(&660i32.to_le_bytes());
            iso[28..32].copy_from_slice(&0i32.to_le_bytes());
            assert_eq!(sniff_file_type_with_size(name, &iso, Some(2048)), "TMP");
        }

        // Classic TD 32-byte 24x24 TMP under .tem.
        let mut td_tmp = vec![0u8; 64];
        td_tmp[0..2].copy_from_slice(&24u16.to_le_bytes());
        td_tmp[2..4].copy_from_slice(&24u16.to_le_bytes());
        td_tmp[4..6].copy_from_slice(&1u16.to_le_bytes());
        td_tmp[6..8].copy_from_slice(&0u16.to_le_bytes());
        td_tmp[8..12].copy_from_slice(&608u32.to_le_bytes());
        td_tmp[12..16].copy_from_slice(&32u32.to_le_bytes());
        assert_eq!(sniff_file_type_with_size("s01.tem", &td_tmp, Some(608)), "TMP");

        // Classic RA1 40-byte 24x24 TMP under .tem.
        let mut ra_tmp = vec![0u8; 64];
        ra_tmp[0..2].copy_from_slice(&24u16.to_le_bytes());
        ra_tmp[2..4].copy_from_slice(&24u16.to_le_bytes());
        ra_tmp[4..6].copy_from_slice(&1u16.to_le_bytes());
        ra_tmp[6..8].copy_from_slice(&0u16.to_le_bytes());
        ra_tmp[8..10].copy_from_slice(&1u16.to_le_bytes());
        ra_tmp[10..12].copy_from_slice(&1u16.to_le_bytes());
        ra_tmp[12..16].copy_from_slice(&617u32.to_le_bytes());
        ra_tmp[16..20].copy_from_slice(&40u32.to_le_bytes());
        ra_tmp[36..40].copy_from_slice(&616u32.to_le_bytes());
        assert_eq!(sniff_file_type_with_size("clear1.tem", &ra_tmp, Some(617)), "TMP");

        // Misnamed INI file with .des extension falls through to structural check.
        assert_eq!(
            sniff_file_type_with_size("notes.des", b"[Section]\r\nKey=1\r\n", Some(18)),
            "INI"
        );

        // Custom 2:1 isometric TMP (96x48) is recognized both with .tem and without extension.
        let mut custom_iso = vec![0u8; 128];
        custom_iso[0..4].copy_from_slice(&1i32.to_le_bytes());
        custom_iso[4..8].copy_from_slice(&2i32.to_le_bytes());
        custom_iso[8..12].copy_from_slice(&96i32.to_le_bytes());
        custom_iso[12..16].copy_from_slice(&48i32.to_le_bytes());
        custom_iso[16..20].copy_from_slice(&24i32.to_le_bytes());
        custom_iso[20..24].copy_from_slice(&4700i32.to_le_bytes());
        // Tile 0 header at offset 24: flags=0x02 (Z-Data), z_ofs = 52 + 2304 = 2356.
        custom_iso[24 + 12..24 + 16].copy_from_slice(&2356i32.to_le_bytes());
        custom_iso[24 + 36..24 + 40].copy_from_slice(&2u32.to_le_bytes());
        assert_eq!(
            sniff_file_type_with_size("cliff96.tem", &custom_iso, Some(10_000)),
            "TMP"
        );
        assert_eq!(
            sniff_file_type_with_size("unknown_id", &custom_iso, Some(10_000)),
            "TMP"
        );
        // Truncated total size below tile payload must not falsely sniff as custom TMP.
        assert_ne!(
            sniff_file_type_with_size("unknown_id", &custom_iso, Some(500)),
            "TMP"
        );
    }

    #[test]
    fn sniffs_gmc_filename_and_v5_magic() {
        // Canonical filename recognized case-insensitively even without head bytes
        assert_eq!(sniff_file_type("global mix cache.dat", &[]), "GMC");
        assert_eq!(sniff_file_type("GLOBAL MIX CACHE.DAT", &[]), "GMC");
        assert_eq!(
            sniff_file_type(r"C:\Games\Global Mix Cache.dat", &[0x12, 0x34, 0x56, 0x78]),
            "GMC"
        );

        // Unrelated .dat files remain DAT
        assert_eq!(sniff_file_type("global mix database.dat", &[]), "DAT");
        assert_eq!(sniff_file_type("local mix database.dat", &[]), "DAT");
        assert_eq!(sniff_file_type("other.dat", &[]), "DAT");

        // Strong v5 magic with plausible header recognized regardless of filename
        let mut v5_head = Vec::new();
        v5_head.extend_from_slice(&GMC_V5_MAGIC.to_le_bytes());
        v5_head.extend_from_slice(&81u32.to_le_bytes()); // count
        v5_head.extend_from_slice(&0x8095_FB6Cu32.to_le_bytes()); // crc
        v5_head.extend_from_slice(&8u32.to_le_bytes()); // ft_size (% 4 == 0)
        v5_head.push(5); // game = RA2
        v5_head.extend_from_slice(&1u32.to_le_bytes()); // lmd_count
        assert_eq!(sniff_file_type("0x12345678", &v5_head), "GMC");
        assert_eq!(sniff_file_type("cache.dat", &v5_head), "GMC");

        // Empty v5 cache (8 bytes, count = 0)
        let mut empty_v5 = Vec::new();
        empty_v5.extend_from_slice(&GMC_V5_MAGIC.to_le_bytes());
        empty_v5.extend_from_slice(&0u32.to_le_bytes());
        assert_eq!(sniff_file_type("unknown", &empty_v5), "GMC");

        // Implausible v5 header fields must NOT falsely match GMC
        let mut bad_count = v5_head.clone();
        bad_count[4..8].copy_from_slice(&200_001u32.to_le_bytes());
        assert_ne!(sniff_file_type("unknown", &bad_count), "GMC");

        let mut bad_ft = v5_head.clone();
        bad_ft[12..16].copy_from_slice(&7u32.to_le_bytes());
        assert_ne!(sniff_file_type("unknown", &bad_ft), "GMC");

        let mut bad_game = v5_head.clone();
        bad_game[16] = 33;
        assert_ne!(sniff_file_type("unknown", &bad_game), "GMC");

        let mut bad_lmd = v5_head.clone();
        bad_lmd[17..21].copy_from_slice(&4097u32.to_le_bytes());
        assert_ne!(sniff_file_type("unknown", &bad_lmd), "GMC");
    }
}
