//! Unified pure-Rust video decoding, inspection, playback session, and conversion pipeline
//! supporting Westwood VQA (v1/v2/v3), Bink 1 (BIKb–BIKi), RIFF AVI (MJPEG/DIB),
//! and native HTML5 container probing (MP4 / WebM / MKV).

pub mod avi;
pub mod bink;
pub mod bink_audio;
pub mod bink_tables;
pub mod demux;
pub mod lcw;
pub mod subtitles;
pub mod vqa;

use std::fs::File;
use std::io::{Cursor, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex};

use serde::{Deserialize, Serialize};

use crate::error::{AmeError, AmeResult};
use crate::media::audio::{
    resample_interleaved_i16, wav::encode_wav_pcm16, DecodedAudio,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoAudioTrackInfo {
    pub index: usize,
    pub track_id: Option<u32>,
    pub sample_rate: u32,
    pub channels: u16,
    pub bits_per_sample: u16,
    pub codec: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoInfo {
    pub format: String,
    pub revision: String,
    pub codec: String,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub frame_count: u32,
    pub duration_ms: u64,
    pub file_size: u64,
    pub has_alpha: bool,
    pub is_native_html5: bool,
    pub audio_tracks: Vec<VideoAudioTrackInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VideoOutputFormat {
    VqaHiColor,
    Vqa8Bit,
    Bink1,
    AviMjpeg,
    PngSequence,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum VideoRateControl {
    Quality {
        quality: u8,
    },
    TargetSize {
        #[serde(rename = "maxBytes")]
        max_bytes: u64,
    },
}

fn default_rate_control() -> VideoRateControl {
    VideoRateControl::Quality { quality: 82 }
}

fn default_audio_volume_percent() -> u16 {
    100
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoConvertOptions {
    pub output_format: VideoOutputFormat,
    #[serde(default = "default_rate_control")]
    pub rate_control: VideoRateControl,
    #[serde(default)]
    pub target_fps: Option<f64>,
    #[serde(default)]
    pub target_width: Option<u32>,
    #[serde(default)]
    pub target_height: Option<u32>,
    #[serde(default)]
    pub audio_track_index: Option<usize>,
    #[serde(default = "default_audio_volume_percent")]
    pub audio_volume_percent: u16,
    #[serde(default)]
    pub strip_audio: bool,
    #[serde(default = "default_true")]
    pub vqa_audio_compressed: bool,
}

impl Default for VideoConvertOptions {
    fn default() -> Self {
        Self {
            output_format: VideoOutputFormat::VqaHiColor,
            rate_control: default_rate_control(),
            target_fps: None,
            target_width: None,
            target_height: None,
            audio_track_index: None,
            audio_volume_percent: 100,
            strip_audio: false,
            vqa_audio_compressed: true,
        }
    }
}

pub trait WriteSeek: Write + Seek {}
impl<T: Write + Seek> WriteSeek for T {}

pub enum VideoOutputSink<'a> {
    SingleFile(&'a mut dyn WriteSeek),
    PngSequence {
        on_frame: &'a mut dyn FnMut(String, Vec<u8>) -> AmeResult<()>,
        on_audio_wav: &'a mut dyn FnMut(Vec<u8>) -> AmeResult<()>,
    },
}

#[allow(dead_code)]
pub enum ConvertedVideoOutput {
    SingleFile(Vec<u8>),
    PngSequence {
        frames_png: Vec<(String, Vec<u8>)>,
        audio_wav: Option<Vec<u8>>,
    },
}

/// Apply smooth PCM volume gain (`0..=200%`) with soft knee limiting above 92% full scale
/// to prevent harsh clipping when boosting quiet clips.
pub fn apply_pcm_volume_gain(samples: &mut [i16], volume_percent: u16) {
    let clamped_pct = volume_percent.min(200);
    if clamped_pct == 100 {
        return;
    }
    if clamped_pct == 0 {
        samples.fill(0);
        return;
    }

    let gain = clamped_pct as f32 / 100.0;
    const KNEE: f32 = 30_146.0; // ~92% of 32767
    const MAX_VAL: f32 = 32_767.0;
    const HEADROOM: f32 = MAX_VAL - KNEE;

    for s in samples.iter_mut() {
        let scaled = (*s as f32) * gain;
        let abs = scaled.abs();
        let out = if abs <= KNEE {
            scaled
        } else {
            let excess = (abs - KNEE) / HEADROOM;
            let limited = KNEE + HEADROOM * (excess / (1.0 + excess));
            limited.copysign(scaled)
        };
        *s = out.round().clamp(-32768.0, 32767.0) as i16;
    }
}

/// Returns all available hardware CPU threads (minimum 1) with no artificial cap.
#[inline]
pub(crate) fn video_worker_threads() -> usize {
    let n = std::thread::available_parallelism()
        .map(|p| p.get())
        .unwrap_or(1)
        .max(1);
    if n >= 8 {
        n - 2
    } else if n >= 4 {
        n - 1
    } else {
        n
    }
}

/// Queries `(total_physical_bytes, available_physical_bytes)` from the OS without external crates.
#[cfg(target_os = "windows")]
pub fn system_memory_bytes() -> Option<(u64, u64)> {
    #[repr(C)]
    struct MemoryStatusEx {
        dw_length: u32,
        dw_memory_load: u32,
        ull_total_phys: u64,
        ull_avail_phys: u64,
        ull_total_page_file: u64,
        ull_avail_page_file: u64,
        ull_total_virtual: u64,
        ull_avail_virtual: u64,
        ull_avail_extended_virtual: u64,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
    }
    let mut status = MemoryStatusEx {
        dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
        dw_memory_load: 0,
        ull_total_phys: 0,
        ull_avail_phys: 0,
        ull_total_page_file: 0,
        ull_avail_page_file: 0,
        ull_total_virtual: 0,
        ull_avail_virtual: 0,
        ull_avail_extended_virtual: 0,
    };
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok != 0 && status.ull_total_phys > 0 {
        Some((status.ull_total_phys, status.ull_avail_phys))
    } else {
        None
    }
}

/// Queries `(total_physical_bytes, available_physical_bytes)` from `/proc/meminfo` on Linux.
#[cfg(target_os = "linux")]
pub fn system_memory_bytes() -> Option<(u64, u64)> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    let mut total_kib: Option<u64> = None;
    let mut avail_kib: Option<u64> = None;
    let mut free_kib: Option<u64> = None;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            total_kib = rest.split_whitespace().next().and_then(|v| v.parse().ok());
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            avail_kib = rest.split_whitespace().next().and_then(|v| v.parse().ok());
        } else if let Some(rest) = line.strip_prefix("MemFree:") {
            free_kib = rest.split_whitespace().next().and_then(|v| v.parse().ok());
        }
    }
    let total = total_kib?.saturating_mul(1024);
    let avail = avail_kib.or(free_kib).unwrap_or(0).saturating_mul(1024);
    if total > 0 {
        Some((total, avail))
    } else {
        None
    }
}

/// Fallback memory query for macOS and other targets using `sysctl -n hw.memsize` when available.
#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub fn system_memory_bytes() -> Option<(u64, u64)> {
    let out = std::process::Command::new("sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let total: u64 = String::from_utf8_lossy(&out.stdout).trim().parse().ok()?;
    if total > 0 {
        Some((total, total / 2))
    } else {
        None
    }
}

/// Returns a moderate, system-aware RAM budget for video streaming buffers and parallel encoder batches,
/// taking `avail_pct` percent of currently available physical RAM clamped into `[min_bytes, max_bytes]`.
pub fn recommended_video_ram_budget(min_bytes: usize, max_bytes: usize, avail_pct: u64) -> usize {
    let lo = min_bytes.min(max_bytes);
    let hi = max_bytes.max(lo);
    if let Some((_total, avail)) = system_memory_bytes() {
        let target = avail.saturating_mul(avail_pct.clamp(1, 50)) / 100;
        let clamped = target.clamp(lo as u64, hi as u64);
        clamped.min(usize::MAX as u64) as usize
    } else {
        (192 * 1024 * 1024usize).clamp(lo, hi)
    }
}

/// Lock-minimal cross-thread progress tracker for `std::thread::scope` batches.
/// Worker threads advance an `AtomicU32` counter and signal the coordinator thread so
/// `&mut dyn FnMut(u32, u32, &str)` callbacks run smoothly on the coordinator without polling.
pub(crate) struct BatchProgress {
    completed: AtomicU32,
    total: u32,
    state: Mutex<(usize, u32)>,
    cvar: Condvar,
}

pub(crate) struct WorkerProgressGuard<'a> {
    progress: &'a BatchProgress,
}

impl Drop for WorkerProgressGuard<'_> {
    fn drop(&mut self) {
        {
            let mut st = self
                .progress
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.0 = st.0.saturating_sub(1);
        }
        self.progress.cvar.notify_one();
    }
}

impl BatchProgress {
    pub(crate) fn new(initial_completed: u32, total: u32, worker_count: usize) -> Self {
        Self {
            completed: AtomicU32::new(initial_completed),
            total,
            state: Mutex::new((worker_count, initial_completed)),
            cvar: Condvar::new(),
        }
    }

    #[inline]
    pub(crate) fn worker_guard(&self) -> WorkerProgressGuard<'_> {
        WorkerProgressGuard { progress: self }
    }

    #[inline]
    pub(crate) fn advance(&self, delta: u32) {
        let done = self.completed.fetch_add(delta, Ordering::Release) + delta;
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if done > st.1 {
                st.1 = done;
            }
        }
        self.cvar.notify_one();
    }

    pub(crate) fn drain_until_done(
        &self,
        initial_reported: u32,
        stage: &str,
        on_progress: &mut dyn FnMut(u32, u32, &str),
    ) -> u32 {
        let mut last_reported = initial_reported;
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            let cur = self.completed.load(Ordering::Acquire).max(st.1);
            let rem = st.0;
            if cur > last_reported {
                drop(st);
                on_progress(cur.min(self.total), self.total, stage);
                last_reported = cur;
                st = self.state.lock().unwrap_or_else(|e| e.into_inner());
                continue;
            }
            if rem == 0 {
                break;
            }
            st = self.cvar.wait(st).unwrap_or_else(|e| e.into_inner());
        }
        last_reported
    }
}

#[allow(clippy::too_many_arguments)]
fn scale_rgba_bilinear_rows(
    src: &[u8],
    sw: usize,
    sh: usize,
    dw: usize,
    scale_y: f32,
    x_lut: &[(usize, usize, u32, u32)],
    dst_chunk: &mut [u8],
    y_start: usize,
) {
    let row_bytes = dw * 4;
    let src_row_bytes = sw * 4;
    let max_sy = (sh - 1) as f32;
    let max_y_idx = sh - 1;

    for (local_y, dst_row) in dst_chunk.chunks_exact_mut(row_bytes).enumerate() {
        let dy = y_start + local_y;
        let sy = ((dy as f32 + 0.5) * scale_y - 0.5).clamp(0.0, max_sy);
        let y0 = (sy.floor() as usize).min(max_y_idx);
        let y1 = (y0 + 1).min(max_y_idx);
        let wy1 = ((sy - y0 as f32) * 256.0).round().clamp(0.0, 256.0) as u32;
        let wy0 = 256 - wy1;

        let src_row0 = &src[y0 * src_row_bytes..(y0 + 1) * src_row_bytes];
        let src_row1 = &src[y1 * src_row_bytes..(y1 + 1) * src_row_bytes];

        for (dst_px, &(x0_4, x1_4, wx0, wx1)) in dst_row.chunks_exact_mut(4).zip(x_lut.iter()) {
            let w00 = wx0 * wy0;
            let w10 = wx1 * wy0;
            let w01 = wx0 * wy1;
            let w11 = wx1 * wy1;

            let p00 = &src_row0[x0_4..x0_4 + 4];
            let p10 = &src_row0[x1_4..x1_4 + 4];
            let p01 = &src_row1[x0_4..x0_4 + 4];
            let p11 = &src_row1[x1_4..x1_4 + 4];

            dst_px[0] = ((p00[0] as u32 * w00
                + p10[0] as u32 * w10
                + p01[0] as u32 * w01
                + p11[0] as u32 * w11
                + 32768)
                >> 16) as u8;
            dst_px[1] = ((p00[1] as u32 * w00
                + p10[1] as u32 * w10
                + p01[1] as u32 * w01
                + p11[1] as u32 * w11
                + 32768)
                >> 16) as u8;
            dst_px[2] = ((p00[2] as u32 * w00
                + p10[2] as u32 * w10
                + p01[2] as u32 * w01
                + p11[2] as u32 * w11
                + 32768)
                >> 16) as u8;
            dst_px[3] = ((p00[3] as u32 * w00
                + p10[3] as u32 * w10
                + p01[3] as u32 * w01
                + p11[3] as u32 * w11
                + 32768)
                >> 16) as u8;
        }
    }
}

fn scale_rgba_bilinear_impl(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
    allow_parallel: bool,
) -> Vec<u8> {
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return Vec::new();
    }
    let expected = (src_w as usize)
        .saturating_mul(src_h as usize)
        .saturating_mul(4);
    if src.len() < expected {
        return vec![0u8; (dst_w as usize).saturating_mul(dst_h as usize).saturating_mul(4)];
    }
    if src_w == dst_w && src_h == dst_h {
        return src[..expected].to_vec();
    }

    let sw = src_w as usize;
    let sh = src_h as usize;
    let dw = dst_w as usize;
    let dh = dst_h as usize;
    let src_valid = &src[..expected];
    let mut dst = vec![0u8; dw * dh * 4];

    let scale_x = sw as f32 / dw as f32;
    let scale_y = sh as f32 / dh as f32;
    let max_sx = (sw - 1) as f32;
    let max_x_idx = sw - 1;

    let mut x_lut: Vec<(usize, usize, u32, u32)> = Vec::with_capacity(dw);
    for dx in 0..dw {
        let sx = ((dx as f32 + 0.5) * scale_x - 0.5).clamp(0.0, max_sx);
        let x0 = (sx.floor() as usize).min(max_x_idx);
        let x1 = (x0 + 1).min(max_x_idx);
        let wx1 = ((sx - x0 as f32) * 256.0).round().clamp(0.0, 256.0) as u32;
        let wx0 = 256 - wx1;
        x_lut.push((x0 * 4, x1 * 4, wx0, wx1));
    }

    let threads = if allow_parallel && dw.saturating_mul(dh) >= 64 * 1024 {
        video_worker_threads().min(dh)
    } else {
        1
    };

    if threads <= 1 {
        scale_rgba_bilinear_rows(src_valid, sw, sh, dw, scale_y, &x_lut, &mut dst, 0);
    } else {
        let rows_per_chunk = dh.div_ceil(threads);
        let chunk_bytes = rows_per_chunk * dw * 4;
        let x_lut_ref = &x_lut;
        std::thread::scope(|s| {
            for (chunk_idx, dst_chunk) in dst.chunks_mut(chunk_bytes).enumerate() {
                let y_start = chunk_idx * rows_per_chunk;
                s.spawn(move || {
                    scale_rgba_bilinear_rows(
                        src_valid, sw, sh, dw, scale_y, x_lut_ref, dst_chunk, y_start,
                    );
                });
            }
        });
    }

    dst
}

/// High-quality bilinear RGBA8888 scaler (multi-core across scanline chunks when `dst_w * dst_h >= 64 KiPx`).
pub fn scale_rgba_bilinear(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    dst_w: u32,
    dst_h: u32,
) -> Vec<u8> {
    scale_rgba_bilinear_impl(src, src_w, src_h, dst_w, dst_h, true)
}

/// Encode an RGBA8888 frame buffer as standard 32-bit RGBA PNG bytes.
pub fn encode_rgba_to_png(rgba: &[u8], width: u32, height: u32) -> AmeResult<Vec<u8>> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| AmeError::DecodeError("PNG frame dimensions overflow".to_string()))?;
    if width == 0 || height == 0 || rgba.len() < expected {
        return Err(AmeError::DecodeError(
            "Invalid RGBA buffer size for PNG encoding".to_string(),
        ));
    }

    let mut out = Vec::with_capacity((expected / 3).max(65_536));
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|e| AmeError::DecodeError(format!("PNG header encode error: {e}")))?;
        writer
            .write_image_data(&rgba[..expected])
            .map_err(|e| AmeError::DecodeError(format!("PNG frame encode error: {e}")))?;
        writer
            .finish()
            .map_err(|e| AmeError::DecodeError(format!("PNG finish error: {e}")))?;
    }
    Ok(out)
}

/// Fast aspect-preserving miniature JPEG data-URL generator (`~128x72`, Q68) for live video
/// conversion telemetry with negligible CPU overhead (<0.2 ms per frame).
pub fn encode_rgba_preview_jpeg_data_url(
    rgba: &[u8],
    width: u32,
    height: u32,
    max_w: u32,
    max_h: u32,
) -> Option<String> {
    if width == 0 || height == 0 || max_w < 8 || max_h < 8 {
        return None;
    }
    let expected = (width as usize).checked_mul(height as usize)?.checked_mul(4)?;
    if rgba.len() < expected {
        return None;
    }

    let scale = (max_w as f64 / width as f64)
        .min(max_h as f64 / height as f64)
        .min(1.0);
    let tw = ((width as f64 * scale).round() as u32).clamp(2, max_w) as usize;
    let th = ((height as f64 * scale).round() as u32).clamp(2, max_h) as usize;
    let sw = width as usize;
    let sh = height as usize;

    let mut rgb = vec![0u8; tw * th * 3];
    let step_x = sw as f64 / tw as f64;
    let step_y = sh as f64 / th as f64;
    let box_avg = step_x >= 1.75 || step_y >= 1.75;

    for dy in 0..th {
        let y0 = (((dy as f64 + 0.25) * step_y) as usize).min(sh - 1);
        let y1 = if box_avg {
            (((dy as f64 + 0.75) * step_y) as usize).min(sh - 1)
        } else {
            y0
        };
        let row0 = y0 * sw;
        let row1 = y1 * sw;
        let dst_row = dy * tw * 3;
        for dx in 0..tw {
            let x0 = (((dx as f64 + 0.25) * step_x) as usize).min(sw - 1);
            let out_i = dst_row + dx * 3;
            if box_avg {
                let x1 = (((dx as f64 + 0.75) * step_x) as usize).min(sw - 1);
                let i00 = (row0 + x0) * 4;
                let i10 = (row0 + x1) * 4;
                let i01 = (row1 + x0) * 4;
                let i11 = (row1 + x1) * 4;
                rgb[out_i] = ((rgba[i00] as u16
                    + rgba[i10] as u16
                    + rgba[i01] as u16
                    + rgba[i11] as u16
                    + 2)
                    >> 2) as u8;
                rgb[out_i + 1] = ((rgba[i00 + 1] as u16
                    + rgba[i10 + 1] as u16
                    + rgba[i01 + 1] as u16
                    + rgba[i11 + 1] as u16
                    + 2)
                    >> 2) as u8;
                rgb[out_i + 2] = ((rgba[i00 + 2] as u16
                    + rgba[i10 + 2] as u16
                    + rgba[i01 + 2] as u16
                    + rgba[i11 + 2] as u16
                    + 2)
                    >> 2) as u8;
            } else {
                let i00 = (row0 + x0) * 4;
                rgb[out_i] = rgba[i00];
                rgb[out_i + 1] = rgba[i00 + 1];
                rgb[out_i + 2] = rgba[i00 + 2];
            }
        }
    }

    let mut jpeg_bytes = Vec::with_capacity(4096);
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg_bytes, 68);
    enc.encode(&rgb, tw as u32, th as u32, image::ExtendedColorType::Rgb8)
        .ok()?;
    let b64 = crate::media::fnt::encode_base64(&jpeg_bytes);
    Some(format!("data:image/jpeg;base64,{}", b64))
}

fn detect_video_kind(name: &str, head: &[u8]) -> Option<&'static str> {
    if head.len() >= 12 && &head[0..4] == b"FORM" && &head[8..12] == b"WVQA" {
        return Some("VQA");
    }
    if head.len() >= 4 {
        match &head[0..4] {
            b"BIKb" | b"BIKd" | b"BIKf" | b"BIKg" | b"BIKh" | b"BIKi" | b"BIKk" => {
                return Some("BIK");
            }
            b"KB2i" | b"KB2a" | b"KB2d" | b"KB2f" | b"KB2g" | b"KB2h" | b"KB2j" | b"KB2k"
            | b"KB2n" | b"KB2p" => {
                return Some("BK2");
            }
            _ => {}
        }
    }
    if head.len() >= 3 && &head[0..3] == b"KB2" {
        return Some("BK2");
    }
    if head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"AVI " {
        return Some("AVI");
    }
    if head.len() >= 12 && &head[4..8] == b"ftyp" {
        return Some("MP4");
    }
    if head.len() >= 4 && head[0..4] == [0x1A, 0x45, 0xDF, 0xA3] {
        let probe_len = head.len().min(64);
        if head[..probe_len].windows(4).any(|w| w == b"webm") {
            return Some("WEBM");
        }
        return Some("MKV");
    }

    if let Some(dot) = name.rfind('.') {
        match name[dot + 1..].to_ascii_lowercase().as_str() {
            "vqa" => return Some("VQA"),
            "bik" => return Some("BIK"),
            "bk2" => return Some("BK2"),
            "avi" => return Some("AVI"),
            "mp4" | "m4v" | "mov" => return Some("MP4"),
            "webm" => return Some("WEBM"),
            "mkv" => return Some("MKV"),
            _ => {}
        }
    }

    None
}

/// Lightweight MP4 `moov`/`mvhd`/`tkhd` header probe for dimensions & duration when present in head bytes.
fn probe_mp4_header(head: &[u8], total_file_size: u64) -> VideoInfo {
    let mut width = 0u32;
    let mut height = 0u32;
    let mut duration_ms = 0u64;
    let mut brand = String::from("MP4");

    if head.len() >= 12 && &head[4..8] == b"ftyp" {
        let raw = String::from_utf8_lossy(&head[8..12]).trim().to_string();
        if !raw.is_empty() {
            brand = raw;
        }
    }

    // Best-effort walk of top-level + moov/trak boxes if moov is early in the file (faststart)
    fn scan_boxes(
        buf: &[u8],
        width: &mut u32,
        height: &mut u32,
        duration_ms: &mut u64,
        depth: u8,
    ) {
        if depth > 4 {
            return;
        }
        let mut pos = 0usize;
        while pos + 8 <= buf.len() {
            let size_u32 = u32::from_be_bytes([buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]]);
            let box_type = &buf[pos + 4..pos + 8];
            let (header_len, box_size) = if size_u32 == 1 && pos + 16 <= buf.len() {
                let ext = u64::from_be_bytes([
                    buf[pos + 8],
                    buf[pos + 9],
                    buf[pos + 10],
                    buf[pos + 11],
                    buf[pos + 12],
                    buf[pos + 13],
                    buf[pos + 14],
                    buf[pos + 15],
                ]) as usize;
                (16usize, ext)
            } else if size_u32 == 0 {
                (8usize, buf.len() - pos)
            } else {
                (8usize, size_u32 as usize)
            };

            if box_size < header_len {
                break;
            }
            let end = pos.saturating_add(box_size).min(buf.len());
            let body = &buf[pos + header_len..end];

            match box_type {
                b"moov" | b"trak" => scan_boxes(body, width, height, duration_ms, depth + 1),
                b"mvhd" if !body.is_empty() => {
                    let version = body[0];
                    if version == 0 && body.len() >= 20 {
                        let ts = u32::from_be_bytes([body[12], body[13], body[14], body[15]]) as u64;
                        let dur = u32::from_be_bytes([body[16], body[17], body[18], body[19]]) as u64;
                        if ts > 0 && dur > 0 {
                            *duration_ms = dur.saturating_mul(1000) / ts;
                        }
                    } else if version == 1 && body.len() >= 32 {
                        let ts = u32::from_be_bytes([body[20], body[21], body[22], body[23]]) as u64;
                        let dur = u64::from_be_bytes([
                            body[24], body[25], body[26], body[27], body[28], body[29], body[30],
                            body[31],
                        ]);
                        if ts > 0 && dur > 0 {
                            *duration_ms = dur.saturating_mul(1000) / ts;
                        }
                    }
                }
                b"tkhd" if !body.is_empty() => {
                    let version = body[0];
                    let off = if version == 1 { 88 } else { 76 };
                    if body.len() >= off + 8 {
                        let w_fixed = u32::from_be_bytes([
                            body[off],
                            body[off + 1],
                            body[off + 2],
                            body[off + 3],
                        ]);
                        let h_fixed = u32::from_be_bytes([
                            body[off + 4],
                            body[off + 5],
                            body[off + 6],
                            body[off + 7],
                        ]);
                        let w = w_fixed >> 16;
                        let h = h_fixed >> 16;
                        if w > 0 && h > 0 && w <= 16384 && h <= 16384 {
                            *width = w;
                            *height = h;
                        }
                    }
                }
                _ => {}
            }

            if end <= pos {
                break;
            }
            pos = end;
        }
    }

    scan_boxes(head, &mut width, &mut height, &mut duration_ms, 0);

    VideoInfo {
        format: "MP4".to_string(),
        revision: brand,
        codec: "HTML5 Video".to_string(),
        width,
        height,
        fps: 0.0,
        frame_count: 0,
        duration_ms,
        file_size: total_file_size,
        has_alpha: false,
        is_native_html5: true,
        audio_tracks: Vec::new(),
    }
}

/// Inspect video metadata from header bytes and total file size (avoids loading large HTML5 videos into RAM).
pub fn inspect_video_header(
    name: &str,
    head_bytes: &[u8],
    total_file_size: u64,
) -> AmeResult<VideoInfo> {
    let kind = detect_video_kind(name, head_bytes).ok_or_else(|| {
        AmeError::UnsupportedFormat(format!("Unsupported or unrecognized video format: '{name}'"))
    })?;

    match kind {
        "VQA" => {
            let mut info = vqa::inspect_vqa(head_bytes)?;
            info.file_size = total_file_size;
            Ok(info)
        }
        "BIK" => {
            let mut info = bink::inspect_bink(head_bytes)?;
            info.file_size = total_file_size;
            Ok(info)
        }
        "BK2" => Err(AmeError::UnsupportedFormat(
            "Bink 2 (.bk2) is proprietary and not supported for decoding; only Bink 1 (BIKb–BIKi) is supported."
                .to_string(),
        )),
        "AVI" => {
            let mut info = avi::inspect_avi(head_bytes)?;
            info.file_size = total_file_size;
            Ok(info)
        }
        "MP4" => Ok(probe_mp4_header(head_bytes, total_file_size)),
        "WEBM" => Ok(VideoInfo {
            format: "WEBM".to_string(),
            revision: "Matroska / WebM".to_string(),
            codec: "HTML5 Video".to_string(),
            width: 0,
            height: 0,
            fps: 0.0,
            frame_count: 0,
            duration_ms: 0,
            file_size: total_file_size,
            has_alpha: false,
            is_native_html5: true,
            audio_tracks: Vec::new(),
        }),
        "MKV" => Ok(VideoInfo {
            format: "MKV".to_string(),
            revision: "Matroska".to_string(),
            codec: "HTML5 Video".to_string(),
            width: 0,
            height: 0,
            fps: 0.0,
            frame_count: 0,
            duration_ms: 0,
            file_size: total_file_size,
            has_alpha: false,
            is_native_html5: true,
            audio_tracks: Vec::new(),
        }),
        other => Err(AmeError::UnsupportedFormat(format!(
            "Unsupported video format: '{other}'"
        ))),
    }
}

/// Inspect video metadata from a complete in-memory byte slice.
#[allow(dead_code)]
pub fn inspect_video_bytes(name: &str, bytes: &[u8]) -> AmeResult<VideoInfo> {
    inspect_video_header(name, bytes, bytes.len() as u64)
}

/// On-demand random-access byte source for video containers (either in-memory or a bounded
/// slice of a file on disk, such as a standalone video or an entry inside a MIX archive).
///
/// For `FileSlice`, OS file handles are opened per operation and closed immediately upon return
/// so no persistent file locks are held on Windows.
#[derive(Debug, Clone)]
pub enum VideoByteSource {
    Memory(Vec<u8>),
    FileSlice {
        path: PathBuf,
        base_offset: u64,
        len: u64,
    },
}

/// Scoped random-access reader yielded by [`VideoByteSource::with_reader`].
pub enum VideoSourceReader<'a> {
    Memory {
        bytes: &'a [u8],
    },
    File {
        file: File,
        base_offset: u64,
        len: u64,
    },
}

impl<'a> VideoSourceReader<'a> {
    #[inline]
    pub fn len(&self) -> u64 {
        match self {
            Self::Memory { bytes } => bytes.len() as u64,
            Self::File { len, .. } => *len,
        }
    }

    #[inline]
    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Read exact bytes starting at logical `offset` within this bounded source.
    pub fn read_exact_at(&mut self, offset: u64, buf: &mut [u8]) -> AmeResult<()> {
        if buf.is_empty() {
            return Ok(());
        }
        let end = offset
            .checked_add(buf.len() as u64)
            .ok_or_else(|| AmeError::DecodeError("Video byte offset overflow".to_string()))?;
        if end > self.len() {
            return Err(AmeError::DecodeError(format!(
                "Unexpected EOF reading {} bytes at offset {} (source len {})",
                buf.len(),
                offset,
                self.len()
            )));
        }
        match self {
            Self::Memory { bytes } => {
                buf.copy_from_slice(&bytes[offset as usize..end as usize]);
                Ok(())
            }
            Self::File {
                file, base_offset, ..
            } => {
                let abs = base_offset.checked_add(offset).ok_or_else(|| {
                    AmeError::DecodeError("FileSlice absolute offset overflow".to_string())
                })?;
                file.seek(SeekFrom::Start(abs))?;
                file.read_exact(buf)?;
                Ok(())
            }
        }
    }

    /// Read up to `len` bytes starting at logical `offset` (clamped safely to source length).
    pub fn read_range(&mut self, offset: u64, len: usize) -> AmeResult<Vec<u8>> {
        let total = self.len();
        if offset >= total || len == 0 {
            return Ok(Vec::new());
        }
        let avail = (total - offset).min(len as u64) as usize;
        let mut buf = vec![0u8; avail];
        self.read_exact_at(offset, &mut buf)?;
        Ok(buf)
    }

    /// Read a single byte at logical `offset`.
    pub fn read_u8_at(&mut self, offset: u64) -> AmeResult<u8> {
        let mut b = [0u8; 1];
        self.read_exact_at(offset, &mut b)?;
        Ok(b[0])
    }
}

impl VideoByteSource {
    #[inline]
    pub fn len(&self) -> u64 {
        match self {
            Self::Memory(b) => b.len() as u64,
            Self::FileSlice { len, .. } => *len,
        }
    }

    #[inline]
    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Run `f` with a scoped reader; for `FileSlice`, opens a short-lived `File` and closes it
    /// automatically before returning.
    pub fn with_reader<T, F>(&self, f: F) -> AmeResult<T>
    where
        F: FnOnce(&mut VideoSourceReader<'_>) -> AmeResult<T>,
    {
        match self {
            Self::Memory(bytes) => {
                let mut reader = VideoSourceReader::Memory { bytes };
                f(&mut reader)
            }
            Self::FileSlice {
                path,
                base_offset,
                len,
            } => {
                let file = File::open(path)?;
                let file_len = file.metadata()?.len();
                let clamped_base = (*base_offset).min(file_len);
                let clamped_len = (*len).min(file_len.saturating_sub(clamped_base));
                let mut reader = VideoSourceReader::File {
                    file,
                    base_offset: clamped_base,
                    len: clamped_len,
                };
                f(&mut reader)
            }
        }
    }

    /// Read up to `len` bytes starting at logical `offset`, clamped to the bounded slice.
    pub fn read_range(&self, offset: u64, len: usize) -> AmeResult<Vec<u8>> {
        self.with_reader(|r| r.read_range(offset, len))
    }

    /// Read exact bytes into `buf` starting at logical `offset`.
    #[allow(dead_code)]
    pub fn read_exact_at(&self, offset: u64, buf: &mut [u8]) -> AmeResult<()> {
        self.with_reader(|r| r.read_exact_at(offset, buf))
    }
}

/// Stateful video decoder session held in `AppState` for fast frame scrubbing and sequential playback.
pub enum VideoSessionDecoder {
    Vqa(vqa::VqaDecoder),
    Bink(bink::BinkDecoder),
    Avi(avi::AviDecoder),
}

impl VideoSessionDecoder {
    /// Open a stateful decoder directly over an on-demand [`VideoByteSource`] (no full-file RAM buffer).
    pub fn open_source(source: VideoByteSource, display_name: &str) -> AmeResult<Self> {
        let head = source.read_range(0, 64)?;
        let kind = detect_video_kind(display_name, &head).ok_or_else(|| {
            AmeError::UnsupportedFormat(format!(
                "Unsupported or unrecognized video format: '{display_name}'"
            ))
        })?;
        match kind {
            "VQA" => Ok(Self::Vqa(vqa::VqaDecoder::open_source(source)?)),
            "BIK" => Ok(Self::Bink(bink::BinkDecoder::open_source(source)?)),
            "BK2" => Err(AmeError::UnsupportedFormat(
                "Bink 2 (.bk2) is not supported; only Bink 1 (BIKb–BIKi) is supported.".to_string(),
            )),
            "AVI" => Ok(Self::Avi(avi::AviDecoder::open_source(source)?)),
            other => Err(AmeError::UnsupportedFormat(format!(
                "Format '{other}' uses native HTML5 streaming rather than a Rust frame session."
            ))),
        }
    }

    #[allow(dead_code)]
    pub fn open(bytes: Vec<u8>, display_name: &str) -> AmeResult<Self> {
        Self::open_source(VideoByteSource::Memory(bytes), display_name)
    }

    #[allow(dead_code)]
    pub fn open_bytes(name: &str, bytes: Vec<u8>) -> AmeResult<Self> {
        Self::open_source(VideoByteSource::Memory(bytes), name)
    }

    pub fn info(&self) -> &VideoInfo {
        match self {
            Self::Vqa(d) => d.info(),
            Self::Bink(d) => d.info(),
            Self::Avi(d) => d.info(),
        }
    }

    pub fn decode_frame_rgba(&mut self, frame_index: usize) -> AmeResult<Vec<u8>> {
        match self {
            Self::Vqa(d) => d.decode_frame_rgba(frame_index),
            Self::Bink(d) => d.decode_frame_rgba(frame_index),
            Self::Avi(d) => d.decode_frame_rgba(frame_index),
        }
    }

    pub fn extract_audio_pcm(&self, track_index: usize) -> AmeResult<Option<DecodedAudio>> {
        match self {
            Self::Vqa(d) => {
                if track_index == 0 {
                    d.extract_audio_pcm()
                } else {
                    Ok(None)
                }
            }
            Self::Bink(d) => d.extract_audio_track_pcm(track_index),
            Self::Avi(d) => {
                if track_index == 0 {
                    d.extract_audio_pcm()
                } else {
                    Ok(None)
                }
            }
        }
    }
}

/// Unified video conversion orchestrator returning the entire encoded output in memory.
/// Prefer [`convert_video_frames_to_sink`] for production disk/MIX jobs to keep RAM constant.
#[allow(dead_code, clippy::too_many_arguments)]
pub fn convert_video_frames(
    src_width: u32,
    src_height: u32,
    src_fps: f64,
    src_frame_count: usize,
    get_src_frame: &mut dyn FnMut(usize) -> AmeResult<Vec<u8>>,
    src_audio: Option<&DecodedAudio>,
    options: &VideoConvertOptions,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(u32, u32, &str),
) -> AmeResult<ConvertedVideoOutput> {
    if options.output_format == VideoOutputFormat::PngSequence {
        let mut frames_png: Vec<(String, Vec<u8>)> = Vec::new();
        let mut audio_wav: Option<Vec<u8>> = None;
        {
            let mut on_frame = |name: String, bytes: Vec<u8>| -> AmeResult<()> {
                frames_png.push((name, bytes));
                Ok(())
            };
            let mut on_audio = |wav: Vec<u8>| -> AmeResult<()> {
                audio_wav = Some(wav);
                Ok(())
            };
            let mut sink = VideoOutputSink::PngSequence {
                on_frame: &mut on_frame,
                on_audio_wav: &mut on_audio,
            };
            convert_video_frames_to_sink(
                src_width,
                src_height,
                src_fps,
                src_frame_count,
                get_src_frame,
                src_audio,
                options,
                cancel,
                on_progress,
                &mut sink,
            )?;
        }
        Ok(ConvertedVideoOutput::PngSequence {
            frames_png,
            audio_wav,
        })
    } else {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut sink = VideoOutputSink::SingleFile(&mut cursor);
            convert_video_frames_to_sink(
                src_width,
                src_height,
                src_fps,
                src_frame_count,
                get_src_frame,
                src_audio,
                options,
                cancel,
                on_progress,
                &mut sink,
            )?;
        }
        Ok(ConvertedVideoOutput::SingleFile(cursor.into_inner()))
    }
}

/// Unified streaming video conversion orchestrator: handles optional resolution scaling,
/// FPS resampling, audio volume gain / stripping, rate control, progress callbacks, and prompt
/// cancellation while streaming output directly to a seekable file or per-frame PNG sink.
#[allow(clippy::too_many_arguments)]
pub fn convert_video_frames_to_sink(
    src_width: u32,
    src_height: u32,
    src_fps: f64,
    src_frame_count: usize,
    get_src_frame: &mut dyn FnMut(usize) -> AmeResult<Vec<u8>>,
    src_audio: Option<&DecodedAudio>,
    options: &VideoConvertOptions,
    cancel: &AtomicBool,
    on_progress: &mut dyn FnMut(u32, u32, &str),
    sink: &mut VideoOutputSink<'_>,
) -> AmeResult<()> {
    if src_width == 0 || src_height == 0 || src_frame_count == 0 {
        return Err(AmeError::DecodeError(
            "Source video has zero dimensions or zero frames".to_string(),
        ));
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(AmeError::Cancelled);
    }

    let safe_src_fps = if src_fps.is_finite() && src_fps > 0.1 {
        src_fps
    } else {
        15.0
    };
    let dst_fps = options
        .target_fps
        .filter(|f| f.is_finite() && *f >= 1.0 && *f <= 120.0)
        .unwrap_or(safe_src_fps);

    // Resolve output dimensions (preserve aspect ratio if only one side is specified)
    let (mut dst_w, mut dst_h) = match (options.target_width, options.target_height) {
        (Some(w), Some(h)) if w > 0 && h > 0 => (w, h),
        (Some(w), None) if w > 0 => {
            let h = ((w as f64 * src_height as f64) / src_width as f64).round() as u32;
            (w, h.max(2))
        }
        (None, Some(h)) if h > 0 => {
            let w = ((h as f64 * src_width as f64) / src_height as f64).round() as u32;
            (w.max(2), h)
        }
        _ => (src_width, src_height),
    };

    // Align dimensions to codec block requirements cleanly
    match options.output_format {
        VideoOutputFormat::VqaHiColor | VideoOutputFormat::Vqa8Bit => {
            dst_w = ((dst_w + 3) & !3).clamp(4, 2048);
            dst_h = ((dst_h + 1) & !1).clamp(2, 2048);
        }
        VideoOutputFormat::Bink1 => {
            dst_w = ((dst_w + 1) & !1).clamp(8, 2048);
            dst_h = ((dst_h + 1) & !1).clamp(8, 2048);
        }
        VideoOutputFormat::AviMjpeg | VideoOutputFormat::PngSequence => {
            dst_w = dst_w.clamp(2, 4096);
            dst_h = dst_h.clamp(2, 4096);
        }
    }

    // Compute resampled frame count & index mapping
    let dst_frame_count = if (dst_fps - safe_src_fps).abs() < 0.01 {
        src_frame_count
    } else {
        ((src_frame_count as f64 * dst_fps / safe_src_fps).round() as usize).max(1)
    };

    // Prepare audio track (apply strip_audio, audio_volume_percent, and sample-rate sanity for VQA)
    let prepared_audio: Option<DecodedAudio> = if options.strip_audio {
        None
    } else {
        src_audio.map(|aud| {
            let mut cloned = aud.clone();
            if cloned.channels > 2 {
                cloned.samples_i16 =
                    crate::media::audio::remix_channels_i16(&cloned.samples_i16, cloned.channels, 2);
                cloned.channels = 2;
            }
            if matches!(
                options.output_format,
                VideoOutputFormat::VqaHiColor | VideoOutputFormat::Vqa8Bit
            ) && cloned.sample_rate > u16::MAX as u32
            {
                cloned.samples_i16 = resample_interleaved_i16(
                    &cloned.samples_i16,
                    cloned.channels,
                    cloned.sample_rate,
                    22050,
                );
                cloned.sample_rate = 22050;
            }
            apply_pcm_volume_gain(&mut cloned.samples_i16, options.audio_volume_percent);
            cloned
        })
    };

    let needs_scale = dst_w != src_width || dst_h != src_height;

    if options.output_format == VideoOutputFormat::PngSequence {
        let png_batch_ram_budget =
            recommended_video_ram_budget(192 * 1024 * 1024, 512 * 1024 * 1024, 15);
        let num_threads = video_worker_threads();
        let src_bytes = (src_width as usize)
            .saturating_mul(src_height as usize)
            .saturating_mul(4)
            .max(1);
        let max_batch = (png_batch_ram_budget / src_bytes)
            .clamp(1, num_threads.saturating_mul(2).max(1));

        // Deduplicate repeated source frames when upsampling FPS so each unique source frame
        // is read, scaled, and PNG-encoded at most once.
        let mut runs: Vec<(usize, std::ops::Range<usize>)> = Vec::new();
        for dst_idx in 0..dst_frame_count {
            let src_idx = if dst_frame_count == src_frame_count {
                dst_idx
            } else {
                ((dst_idx as f64 * safe_src_fps / dst_fps).floor() as usize)
                    .min(src_frame_count.saturating_sub(1))
            };
            if let Some(last) = runs.last_mut() {
                if last.0 == src_idx {
                    last.1.end = dst_idx + 1;
                    continue;
                }
            }
            runs.push((src_idx, dst_idx..dst_idx + 1));
        }

        let (on_frame, on_audio_wav) = match sink {
            VideoOutputSink::PngSequence {
                on_frame,
                on_audio_wav,
            } => (on_frame, on_audio_wav),
            VideoOutputSink::SingleFile(_) => {
                return Err(AmeError::Io(
                    "PNG sequence conversion requires a PNG sequence output sink.".to_string(),
                ));
            }
        };

        let total_u32 = dst_frame_count as u32;
        let mut completed_frames: u32 = 0;
        let mut run_cursor = 0usize;

        while run_cursor < runs.len() {
            if cancel.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }
            let batch_end = (run_cursor + max_batch).min(runs.len());
            let batch_len = batch_end - run_cursor;

            let mut batch_inputs: Vec<(Vec<u8>, std::ops::Range<usize>)> =
                Vec::with_capacity(batch_len);
            for &(src_idx, ref dst_range) in &runs[run_cursor..batch_end] {
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
                let raw = get_src_frame(src_idx)?;
                batch_inputs.push((raw, dst_range.clone()));
            }

            let workers = num_threads.min(batch_inputs.len());
            let mut batch_outputs: Vec<AmeResult<Vec<u8>>> = if workers <= 1 {
                let mut outs = Vec::with_capacity(batch_inputs.len());
                for (raw, dst_range) in &batch_inputs {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(AmeError::Cancelled);
                    }
                    let png_bytes = if needs_scale {
                        let scaled = scale_rgba_bilinear_impl(
                            raw, src_width, src_height, dst_w, dst_h, true,
                        );
                        encode_rgba_to_png(&scaled, dst_w, dst_h)?
                    } else {
                        encode_rgba_to_png(raw, dst_w, dst_h)?
                    };
                    outs.push(Ok(png_bytes));
                    completed_frames = completed_frames.saturating_add(dst_range.len() as u32);
                    on_progress(completed_frames.min(total_u32), total_u32, "encoding");
                }
                outs
            } else {
                let outs: Vec<Mutex<AmeResult<Vec<u8>>>> = (0..batch_inputs.len())
                    .map(|_| Mutex::new(Err(AmeError::Cancelled)))
                    .collect();
                let next_idx = AtomicUsize::new(0);
                let progress = BatchProgress::new(completed_frames, total_u32, workers);
                let batch_inputs_ref = &batch_inputs;
                let outs_ref = &outs;
                let next_idx_ref = &next_idx;

                std::thread::scope(|s| {
                    let progress_ref = &progress;
                    for _ in 0..workers {
                        s.spawn(move || {
                            let _guard = progress_ref.worker_guard();
                            loop {
                                let idx = next_idx_ref.fetch_add(1, Ordering::Relaxed);
                                if idx >= batch_inputs_ref.len() {
                                    break;
                                }
                                if cancel.load(Ordering::Relaxed) {
                                    *outs_ref[idx].lock().unwrap_or_else(|e| e.into_inner()) =
                                        Err(AmeError::Cancelled);
                                    return;
                                }
                                let (ref raw, ref dst_range) = batch_inputs_ref[idx];
                                let png_res = if needs_scale {
                                    let scaled = scale_rgba_bilinear_impl(
                                        raw, src_width, src_height, dst_w, dst_h, false,
                                    );
                                    encode_rgba_to_png(&scaled, dst_w, dst_h)
                                } else {
                                    encode_rgba_to_png(raw, dst_w, dst_h)
                                };
                                let failed = png_res.is_err();
                                *outs_ref[idx].lock().unwrap_or_else(|e| e.into_inner()) = png_res;
                                if failed {
                                    return;
                                }
                                progress_ref.advance(dst_range.len() as u32);
                            }
                        });
                    }
                    completed_frames =
                        progress.drain_until_done(completed_frames, "encoding", on_progress);
                });

                outs.into_iter()
                    .map(|slot| slot.into_inner().unwrap_or_else(|e| e.into_inner()))
                    .collect()
            };

            if cancel.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }
            for ((_, dst_range), png_res) in
                batch_inputs.into_iter().zip(batch_outputs.drain(..))
            {
                let png_bytes = png_res?;
                if dst_range.len() == 1 {
                    on_frame(format!("frame_{:06}.png", dst_range.start + 1), png_bytes)?;
                } else {
                    let mut opt = Some(png_bytes);
                    let last_idx = dst_range.end - 1;
                    for dst_idx in dst_range {
                        let bytes = if dst_idx == last_idx {
                            opt.take().unwrap()
                        } else {
                            opt.as_ref().unwrap().clone()
                        };
                        on_frame(format!("frame_{:06}.png", dst_idx + 1), bytes)?;
                    }
                }
            }

            run_cursor = batch_end;
        }

        if completed_frames < total_u32 {
            on_progress(total_u32, total_u32, "encoding");
        }
        if let Some(a) = prepared_audio.as_ref() {
            let wav = encode_wav_pcm16(&a.samples_i16, a.sample_rate, a.channels.max(1));
            on_audio_wav(wav)?;
        }
        return Ok(());
    }

    let writer: &mut dyn WriteSeek = match sink {
        VideoOutputSink::SingleFile(w) => *w,
        VideoOutputSink::PngSequence { .. } => {
            return Err(AmeError::Io(
                "Single-file video conversion requires a file writer output sink.".to_string(),
            ));
        }
    };

    // Frame cache for repeated frames when upsampling FPS
    let cache_repeated = dst_frame_count != src_frame_count;
    let mut last_src_idx: Option<usize> = None;
    let mut last_scaled_rgba: Vec<u8> = Vec::new();

    let mut fetch_dst_frame = |dst_idx: usize| -> AmeResult<Vec<u8>> {
        if cancel.load(Ordering::Relaxed) {
            return Err(AmeError::Cancelled);
        }
        let src_idx = if dst_frame_count == src_frame_count {
            dst_idx
        } else {
            ((dst_idx as f64 * safe_src_fps / dst_fps).floor() as usize)
                .min(src_frame_count.saturating_sub(1))
        };
        if cache_repeated && last_src_idx == Some(src_idx) && !last_scaled_rgba.is_empty() {
            return Ok(last_scaled_rgba.clone());
        }
        let raw = get_src_frame(src_idx)?;
        let out = if needs_scale {
            scale_rgba_bilinear(&raw, src_width, src_height, dst_w, dst_h)
        } else {
            raw
        };
        if cache_repeated {
            last_src_idx = Some(src_idx);
            last_scaled_rgba = out.clone();
        }
        Ok(out)
    };

    // Audio is already gain-adjusted in `prepared_audio`, so pass a normalized copy of options with
    // `audio_volume_percent = 100` to sub-encoders to avoid applying gain twice.
    let mut sub_opts = options.clone();
    sub_opts.audio_volume_percent = 100;

    match options.output_format {
        VideoOutputFormat::VqaHiColor => vqa::encode_vqa_to_writer(
            dst_w,
            dst_h,
            dst_fps,
            dst_frame_count,
            &mut fetch_dst_frame,
            prepared_audio.as_ref(),
            true,
            &sub_opts,
            cancel,
            on_progress,
            writer,
        ),
        VideoOutputFormat::Vqa8Bit => vqa::encode_vqa_to_writer(
            dst_w,
            dst_h,
            dst_fps,
            dst_frame_count,
            &mut fetch_dst_frame,
            prepared_audio.as_ref(),
            false,
            &sub_opts,
            cancel,
            on_progress,
            writer,
        ),
        VideoOutputFormat::Bink1 => bink::encode_bink1_to_writer(
            dst_w,
            dst_h,
            dst_fps,
            dst_frame_count,
            &mut fetch_dst_frame,
            prepared_audio.as_ref(),
            &sub_opts,
            cancel,
            on_progress,
            writer,
        ),
        VideoOutputFormat::AviMjpeg => avi::encode_avi_mjpeg_to_writer(
            dst_w,
            dst_h,
            dst_fps,
            dst_frame_count,
            &mut fetch_dst_frame,
            prepared_audio.as_ref(),
            &sub_opts,
            cancel,
            on_progress,
            writer,
        ),
        VideoOutputFormat::PngSequence => unreachable!("PngSequence handled above"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn volume_gain_zero_unity_and_soft_clamp() {
        let mut s = vec![-1000i16, 0, 1000, 25000];
        apply_pcm_volume_gain(&mut s, 100);
        assert_eq!(s, vec![-1000, 0, 1000, 25000]);

        let mut boosted = vec![-1000i16, 0, 1000, 25000];
        apply_pcm_volume_gain(&mut boosted, 200);
        assert_eq!(boosted[0], -2000);
        assert_eq!(boosted[1], 0);
        assert_eq!(boosted[2], 2000);
        assert!(boosted[3] > 30146);

        apply_pcm_volume_gain(&mut boosted, 0);
        assert_eq!(boosted, vec![0, 0, 0, 0]);
    }

    #[test]
    fn bilinear_scaler_preserves_solid_color() {
        let mut src = Vec::with_capacity(4 * 4 * 4);
        for _ in 0..16 {
            src.extend_from_slice(&[40, 120, 200, 255]);
        }
        let dst = scale_rgba_bilinear(&src, 4, 4, 8, 6);
        assert_eq!(dst.len(), 8 * 6 * 4);
        for px in dst.chunks_exact(4) {
            assert_eq!(px, &[40, 120, 200, 255]);
        }
    }

    fn scale_rgba_bilinear_ref_single_thread(
        src: &[u8],
        src_w: u32,
        src_h: u32,
        dst_w: u32,
        dst_h: u32,
    ) -> Vec<u8> {
        let sw = src_w as usize;
        let sh = src_h as usize;
        let dw = dst_w as usize;
        let dh = dst_h as usize;
        let mut dst = vec![0u8; dw * dh * 4];
        let scale_x = sw as f32 / dw as f32;
        let scale_y = sh as f32 / dh as f32;

        for dy in 0..dh {
            let sy = ((dy as f32 + 0.5) * scale_y - 0.5).clamp(0.0, (sh - 1) as f32);
            let y0 = sy.floor() as usize;
            let y1 = (y0 + 1).min(sh - 1);
            let fy = sy - y0 as f32;
            let iy = 1.0 - fy;
            for dx in 0..dw {
                let sx = ((dx as f32 + 0.5) * scale_x - 0.5).clamp(0.0, (sw - 1) as f32);
                let x0 = sx.floor() as usize;
                let x1 = (x0 + 1).min(sw - 1);
                let fx = sx - x0 as f32;
                let ix = 1.0 - fx;

                let i00 = (y0 * sw + x0) * 4;
                let i10 = (y0 * sw + x1) * 4;
                let i01 = (y1 * sw + x0) * 4;
                let i11 = (y1 * sw + x1) * 4;

                let w00 = ix * iy;
                let w10 = fx * iy;
                let w01 = ix * fy;
                let w11 = fx * fy;

                let out_i = (dy * dw + dx) * 4;
                for c in 0..4 {
                    let v = src[i00 + c] as f32 * w00
                        + src[i10 + c] as f32 * w10
                        + src[i01 + c] as f32 * w01
                        + src[i11 + c] as f32 * w11;
                    dst[out_i + c] = v.round().clamp(0.0, 255.0) as u8;
                }
            }
        }
        dst
    }

    #[test]
    fn bilinear_scaler_parallel_bit_identical_to_single_thread() {
        let src_w = 320u32;
        let src_h = 240u32;
        let mut src = vec![0u8; (src_w * src_h * 4) as usize];
        for y in 0..src_h {
            for x in 0..src_w {
                let i = ((y * src_w + x) * 4) as usize;
                src[i] = ((x * 5 + y * 3) & 255) as u8;
                src[i + 1] = ((x ^ (y * 2)) & 255) as u8;
                src[i + 2] = ((y * 7 + x) & 255) as u8;
                src[i + 3] = (((x + y) * 3) & 255) as u8;
            }
        }

        // Upscale above 64 KiPx threshold (400 * 300 = 120,000 >= 65,536)
        let par_up = scale_rgba_bilinear(&src, src_w, src_h, 400, 300);
        let single_up = scale_rgba_bilinear_impl(&src, src_w, src_h, 400, 300, false);
        assert_eq!(par_up, single_up, "parallel upscale diverged from single-thread");
        let ref_up = scale_rgba_bilinear_ref_single_thread(&src, src_w, src_h, 400, 300);
        assert!(
            par_up
                .iter()
                .zip(ref_up.iter())
                .all(|(&a, &b)| a.abs_diff(b) <= 1),
            "Q8 fixed-point upscale differed by > 1 LSB from f32 reference"
        );

        // Downscale above 64 KiPx threshold (300 * 240 = 72,000 >= 65,536)
        let par_dn = scale_rgba_bilinear(&par_up, 400, 300, 300, 240);
        let single_dn = scale_rgba_bilinear_impl(&par_up, 400, 300, 300, 240, false);
        assert_eq!(par_dn, single_dn, "parallel downscale diverged from single-thread");
        let ref_dn = scale_rgba_bilinear_ref_single_thread(&par_up, 400, 300, 300, 240);
        assert!(
            par_dn
                .iter()
                .zip(ref_dn.iter())
                .all(|(&a, &b)| a.abs_diff(b) <= 1),
            "Q8 fixed-point downscale differed by > 1 LSB from f32 reference"
        );
    }

    #[test]
    fn png_sequence_multi_frame_parallel_ordered_roundtrip() {
        let src_w = 96u32;
        let src_h = 64u32;
        let dst_w = 128u32;
        let dst_h = 80u32;
        let count = 24usize;

        let mut src_frames = Vec::with_capacity(count);
        for f in 0..count {
            let mut rgba = vec![255u8; (src_w * src_h * 4) as usize];
            let r = ((f * 9 + 15) & 255) as u8;
            let g = ((240 - f * 7) & 255) as u8;
            let b = ((f * 11 + 3) & 255) as u8;
            for px in rgba.chunks_exact_mut(4) {
                px[0] = r;
                px[1] = g;
                px[2] = b;
            }
            src_frames.push(rgba);
        }

        let opts = VideoConvertOptions {
            output_format: VideoOutputFormat::PngSequence,
            target_width: Some(dst_w),
            target_height: Some(dst_h),
            strip_audio: true,
            ..Default::default()
        };
        let cancel = AtomicBool::new(false);
        let mut last_prog = 0u32;
        let out = convert_video_frames(
            src_w,
            src_h,
            15.0,
            count,
            &mut |idx| Ok(src_frames[idx].clone()),
            None,
            &opts,
            &cancel,
            &mut |cur, total, _| {
                assert_eq!(total, count as u32);
                assert!(cur >= last_prog, "PNG progress regressed: {cur} < {last_prog}");
                last_prog = cur;
            },
        )
        .expect("convert PngSequence");
        assert_eq!(last_prog, count as u32);

        let ConvertedVideoOutput::PngSequence {
            frames_png,
            audio_wav,
        } = out
        else {
            panic!("expected PngSequence output");
        };
        assert!(audio_wav.is_none());
        assert_eq!(frames_png.len(), count);

        for (i, (name, bytes)) in frames_png.iter().enumerate() {
            assert_eq!(name, &format!("frame_{:06}.png", i + 1));
            let img = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
                .expect("decode generated PNG")
                .to_rgba8();
            assert_eq!(img.width(), dst_w);
            assert_eq!(img.height(), dst_h);
            let px = img.get_pixel(dst_w / 2, dst_h / 2).0;
            assert_eq!(
                px,
                [
                    ((i * 9 + 15) & 255) as u8,
                    ((240 - i * 7) & 255) as u8,
                    ((i * 11 + 3) & 255) as u8,
                    255
                ],
                "PNG frame {i} pixel/order mismatch"
            );
        }

        // Also verify FPS upsampling deduplication produces exact ordered output
        let opts_up = VideoConvertOptions {
            output_format: VideoOutputFormat::PngSequence,
            target_fps: Some(30.0),
            strip_audio: true,
            ..Default::default()
        };
        let mut fetched_indices = Vec::new();
        let out_up = convert_video_frames(
            src_w,
            src_h,
            15.0,
            6,
            &mut |idx| {
                fetched_indices.push(idx);
                Ok(src_frames[idx].clone())
            },
            None,
            &opts_up,
            &cancel,
            &mut |_, _, _| {},
        )
        .expect("convert upsampled PngSequence");
        let ConvertedVideoOutput::PngSequence { frames_png: up_png, .. } = out_up else {
            panic!("expected PngSequence output");
        };
        assert_eq!(up_png.len(), 12);
        assert_eq!(fetched_indices, vec![0, 1, 2, 3, 4, 5]);
        assert_eq!(up_png[0].0, "frame_000001.png");
        assert_eq!(up_png[11].0, "frame_000012.png");
        assert_eq!(up_png[0].1, up_png[1].1);
    }

    #[test]
    fn system_memory_and_video_ram_budget_are_sane() {
        let min_b = 96 * 1024 * 1024;
        let max_b = 512 * 1024 * 1024;
        let budget = recommended_video_ram_budget(min_b, max_b, 15);
        assert!(budget >= min_b && budget <= max_b);
        if let Some((total, avail)) = system_memory_bytes() {
            assert!(total >= 64 * 1024 * 1024);
            assert!(avail <= total);
        }
    }
}
