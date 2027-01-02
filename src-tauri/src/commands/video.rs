use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, ErrorKind, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::ipc::Response as IpcResponse;
use tauri::{AppHandle, Emitter, Manager};

use crate::commands::media::save_media_bytes;
use crate::commands::{check_expected_generation, stamp_path_and_parent};
use crate::error::{AmeError, AmeResult};
use crate::fs_ops::{sanitize_extract_filename, suggest_disk_suffix_name, validate_filename};
use crate::media::audio::wav::{decode_wav, encode_wav_pcm16};
use crate::media::audio::DecodedAudio;
use crate::media::video::bink::{
    bink_padded_plane_sizes, encode_bink1_frames_to_writer,
    encode_bink_yuv420_preview_jpeg_data_url, BinkFrameInput,
};
use crate::media::video::demux::{pack_demux_batch, DemuxTrackInfo, VideoDemuxer};
use crate::media::video::subtitles::{
    load_video_subtitles_from_target as load_subtitles_from_target_core, resolve_video_subtitles,
    ManualSubtitleLoadResult, VideoSubtitleTrack,
};
use crate::media::video::{
    convert_video_frames_to_sink, encode_rgba_preview_jpeg_data_url, encode_rgba_to_png,
    inspect_video_header, recommended_video_ram_budget, system_memory_bytes, VideoByteSource,
    VideoConvertOptions, VideoInfo, VideoOutputFormat, VideoOutputSink, VideoSessionDecoder,
};
use crate::media::{MediaSaveDest, MediaSaveResult, MediaTarget};
use crate::mix::reader::read_mix_entry_slice_info;
use crate::mix::writer::{available_disk_space, insert_into_mix, InsertSource};
use crate::mix::{ConflictPolicy, Location};
use crate::state::{
    canonical_clean_path, normalize_root_key, set_thread_stream_queue, strip_verbatim_prefix,
    AppState, StreamedVideoFrame, VideoFrameQueue,
};

pub const EVENT_VIDEO_JOB_PROGRESS: &str = "ame://video-job-progress";

/// Header probe size for zero-RAM-spike container detection and metadata inspection (64 KiB).
const HTML5_HEAD_PROBE_BYTES: usize = 64 * 1024;
/// Maximum single chunk served for open-ended HTTP `Range: bytes=start-` requests (4 MiB).
const STREAM_MAX_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
/// Progress event emission throttle interval.
const PROGRESS_THROTTLE_MS: u64 = 100;
/// Magic prefix for zero-copy raw binary HTML5 video frame staging packets.
const RAW_STAGE_MAGIC: &[u8; 4] = b"AMVF";
const RAW_STAGE_HEADER_LEN: usize = 24;
/// Magic prefix for zero-temp-disk bounded RAM streaming video frame packets (RGBA).
const STREAM_FRAME_MAGIC: &[u8; 4] = b"AMVS";
/// Magic prefix for native GPU YUV/RGB streaming video frame packets (`VideoFrame.copyTo()`).
const STREAM_YUV_MAGIC: &[u8; 4] = b"AMVY";
const STREAM_YUV_SUBHDR_LEN: usize = 32;
const PIX_FMT_NV12: u8 = 1;
const PIX_FMT_I420: u8 = 2;
const PIX_FMT_I420P10: u8 = 3;
const PIX_FMT_P010: u8 = 4;
const PIX_FMT_RGBA: u8 = 5;
const PIX_FMT_BGRA: u8 = 6;
/// Adaptive RAM bounds for in-flight RGBA frames between the JS decoder and Rust encoder.
const STREAM_QUEUE_MIN_RAM_BYTES: usize = 96 * 1024 * 1024;
const STREAM_QUEUE_MAX_RAM_BYTES: usize = 512 * 1024 * 1024;
/// Adaptive RAM bounds for each JS double-buffer window.
const STREAM_WINDOW_MIN_RAM_BYTES: usize = 32 * 1024 * 1024;
const STREAM_WINDOW_MAX_RAM_BYTES: usize = 96 * 1024 * 1024;
/// Buffered writer capacity for streaming encoded video files directly to disk (1 MiB).
const VIDEO_FILE_BUF_BYTES: usize = 1024 * 1024;
/// Minimum interval between live preview JPEG thumbnails (~2.2 Hz, <0.2 ms each).
const LIVE_THUMB_INTERVAL_MS: u64 = 450;
const LIVE_THUMB_MAX_W: u32 = 128;
const LIVE_THUMB_MAX_H: u32 = 72;
/// Maximum HTTP POST body accepted by the loopback binary frame ingest endpoint (128 MiB).
const STREAM_INGEST_MAX_BODY_BYTES: usize = 128 * 1024 * 1024;
/// Maximum HTTP POST body accepted by the loopback binary WAV staging endpoint (512 MiB).
const STREAM_AUDIO_MAX_BODY_BYTES: usize = 512 * 1024 * 1024;
/// Time-to-live for unclaimed loopback-staged binary WAV audio buffers (5 minutes).
const STAGED_AUDIO_TTL_SECS: u64 = 300;
/// Maximum concurrent unclaimed staged WAV entries retained in memory.
const MAX_STAGED_AUDIO_ENTRIES: usize = 8;
/// Maximum recycled raw HTTP packet buffers retained by the async ingest pipeline.
const MAX_INGEST_PACKET_BUFS: usize = 6;
/// Buffer size for reading binary frame batches from the loopback TCP socket (256 KiB).
const STREAM_INGEST_TCP_BUF_BYTES: usize = 256 * 1024;

static VIDEO_TMP_SEQ: AtomicU64 = AtomicU64::new(1);
static STAGED_AUDIO_WAVS: OnceLock<Mutex<HashMap<String, (Vec<u8>, Instant)>>> = OnceLock::new();

fn staged_audio_map() -> &'static Mutex<HashMap<String, (Vec<u8>, Instant)>> {
    STAGED_AUDIO_WAVS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn stage_loopback_audio_wav(stage_id: String, wav_bytes: Vec<u8>) {
    let now = Instant::now();
    let ttl = Duration::from_secs(STAGED_AUDIO_TTL_SECS);
    let mut map = staged_audio_map().lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, (_, ts)| now.duration_since(*ts) <= ttl);
    while map.len() >= MAX_STAGED_AUDIO_ENTRIES {
        if let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, (_, ts))| *ts)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        } else {
            break;
        }
    }
    map.insert(stage_id, (wav_bytes, now));
}

fn take_staged_loopback_audio_wav(stage_id: &str) -> Option<Vec<u8>> {
    let now = Instant::now();
    let ttl = Duration::from_secs(STAGED_AUDIO_TTL_SECS);
    let mut map = staged_audio_map().lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, (_, ts)| now.duration_since(*ts) <= ttl);
    map.remove(stage_id).map(|(bytes, _)| bytes)
}

struct LoopbackStreamIngest {
    port: u16,
    token: String,
}

static STREAM_INGEST_SERVER: OnceLock<Result<LoopbackStreamIngest, String>> = OnceLock::new();

fn generate_ingest_token() -> String {
    let mut raw = [0u8; 16];
    if getrandom::getrandom(&mut raw).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        raw[..16].copy_from_slice(&nanos.to_le_bytes());
    }
    let mut hex = String::with_capacity(32);
    for b in raw {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

fn write_http_response(
    stream: &mut TcpStream,
    status: &str,
    body: &[u8],
    keep_alive: bool,
    is_preflight: bool,
) -> std::io::Result<()> {
    let conn = if keep_alive { "keep-alive" } else { "close" };
    let header = if is_preflight {
        format!(
            "HTTP/1.1 {status}\r\n\
             Access-Control-Allow-Origin: *\r\n\
             Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
             Access-Control-Allow-Headers: *\r\n\
             Access-Control-Max-Age: 86400\r\n\
             Content-Length: 0\r\n\
             Connection: {conn}\r\n\r\n"
        )
    } else {
        format!(
            "HTTP/1.1 {status}\r\n\
             Access-Control-Allow-Origin: *\r\n\
             Content-Type: application/octet-stream\r\n\
             Content-Length: {}\r\n\
             Connection: {conn}\r\n\r\n",
            body.len()
        )
    };
    stream.write_all(header.as_bytes())?;
    if !body.is_empty() && !is_preflight {
        stream.write_all(body)?;
    }
    stream.flush()
}

struct AmvyFrameSlice<'a> {
    pix_fmt: u8,
    color_flags: u8,
    p0_off: usize,
    p0_stride: usize,
    p1_off: usize,
    p1_stride: usize,
    p2_off: usize,
    p2_stride: usize,
    data: &'a [u8],
}

#[derive(Clone, Copy)]
struct ErasedSyncFn(*const (dyn Fn(usize) + Sync + 'static));

// SAFETY: The pointed-to closure implements `Fn(usize) + Sync`, and `AmvyConverterPool::execute`
// blocks in `PoolBatchGuard::drop` until every helper thread finishes using the pointer.
unsafe impl Send for ErasedSyncFn {}
unsafe impl Sync for ErasedSyncFn {}

#[derive(Clone, Copy)]
struct ActivePoolBatch {
    batch_id: u64,
    num_tasks: usize,
    func: ErasedSyncFn,
}

struct PoolInnerState {
    next_batch_id: u64,
    active: Option<ActivePoolBatch>,
    busy_workers: usize,
}

/// Persistent bounded worker pool for `AMVY` batch color conversion so loopback HTTP ingest
/// never spawns and tears down OS threads on every frame batch.
struct AmvyConverterPool {
    helper_count: AtomicUsize,
    batch_gate: Mutex<()>,
    inner: Mutex<PoolInnerState>,
    work_cvar: Condvar,
    done_cvar: Condvar,
    next_task_idx: AtomicUsize,
}

struct PoolBatchGuard<'a> {
    pool: &'a AmvyConverterPool,
}

impl Drop for PoolBatchGuard<'_> {
    fn drop(&mut self) {
        let mut st = self.pool.inner.lock().unwrap_or_else(|e| e.into_inner());
        st.active = None;
        while st.busy_workers > 0 {
            st = self.pool.done_cvar.wait(st).unwrap_or_else(|e| e.into_inner());
        }
    }
}

impl AmvyConverterPool {
    fn new() -> Arc<Self> {
        let desired_total = std::thread::available_parallelism()
            .map(|n| (n.get() / 2).max(1))
            .unwrap_or(1)
            .clamp(1, 8);
        let desired_helpers = desired_total.saturating_sub(1);
        let pool = Arc::new(Self {
            helper_count: AtomicUsize::new(0),
            batch_gate: Mutex::new(()),
            inner: Mutex::new(PoolInnerState {
                next_batch_id: 1,
                active: None,
                busy_workers: 0,
            }),
            work_cvar: Condvar::new(),
            done_cvar: Condvar::new(),
            next_task_idx: AtomicUsize::new(0),
        });
        if desired_helpers == 0 {
            return pool;
        }
        let mut handles_spawned = 0usize;
        for idx in 0..desired_helpers {
            let pool_ref = Arc::clone(&pool);
            let spawn_res = std::thread::Builder::new()
                .name(format!("ame-amvy-conv-{idx}"))
                .spawn(move || {
                    let mut last_batch_id = 0u64;
                    loop {
                        let batch = {
                            let mut st = pool_ref.inner.lock().unwrap_or_else(|e| e.into_inner());
                            loop {
                                if let Some(b) = st.active {
                                    if b.batch_id != last_batch_id
                                        && pool_ref.next_task_idx.load(Ordering::Acquire)
                                            < b.num_tasks
                                    {
                                        last_batch_id = b.batch_id;
                                        st.busy_workers += 1;
                                        break b;
                                    }
                                }
                                st = pool_ref.work_cvar.wait(st).unwrap_or_else(|e| e.into_inner());
                            }
                        };

                        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            loop {
                                let task_idx =
                                    pool_ref.next_task_idx.fetch_add(1, Ordering::Relaxed);
                                if task_idx >= batch.num_tasks {
                                    break;
                                }
                                // SAFETY: `PoolBatchGuard` keeps `batch.func` alive until `busy_workers` reaches 0.
                                unsafe { (&*batch.func.0)(task_idx) };
                            }
                        }));

                        let mut st = pool_ref.inner.lock().unwrap_or_else(|e| e.into_inner());
                        st.busy_workers = st.busy_workers.saturating_sub(1);
                        if st.busy_workers == 0 {
                            pool_ref.done_cvar.notify_all();
                        }
                    }
                });
            if spawn_res.is_ok() {
                handles_spawned += 1;
            }
        }
        pool.helper_count.store(handles_spawned, Ordering::Release);
        pool
    }

    #[inline]
    fn worker_capacity(&self) -> usize {
        self.helper_count.load(Ordering::Acquire) + 1
    }

    fn execute(&self, num_tasks: usize, f: &(dyn Fn(usize) + Sync)) {
        if num_tasks == 0 {
            return;
        }
        if num_tasks == 1 || self.helper_count.load(Ordering::Acquire) == 0 {
            for idx in 0..num_tasks {
                f(idx);
            }
            return;
        }
        let _gate = self.batch_gate.lock().unwrap_or_else(|e| e.into_inner());
        self.next_task_idx.store(0, Ordering::Release);

        let fn_ptr: *const (dyn Fn(usize) + Sync + '_) = f;
        // SAFETY: `PoolBatchGuard::drop` waits until all helper threads exit the active batch
        // before `execute` can return or unwind.
        let static_ptr: *const (dyn Fn(usize) + Sync + 'static) =
            unsafe { std::mem::transmute(fn_ptr) };

        let _guard = PoolBatchGuard { pool: self };
        {
            let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let batch_id = st.next_batch_id;
            st.next_batch_id = st.next_batch_id.wrapping_add(1).max(1);
            st.active = Some(ActivePoolBatch {
                batch_id,
                num_tasks,
                func: ErasedSyncFn(static_ptr),
            });
            self.work_cvar.notify_all();
        }

        loop {
            let task_idx = self.next_task_idx.fetch_add(1, Ordering::Relaxed);
            if task_idx >= num_tasks {
                break;
            }
            f(task_idx);
        }
    }
}

static AMVY_CONVERTER_POOL: OnceLock<Arc<AmvyConverterPool>> = OnceLock::new();

fn amvy_converter_pool() -> &'static AmvyConverterPool {
    AMVY_CONVERTER_POOL.get_or_init(AmvyConverterPool::new)
}

#[cfg(target_arch = "x86_64")]
mod amvy_simd {
    use std::arch::x86_64::*;

    #[inline]
    const fn pack_i16_pair(lo: i16, hi: i16) -> i32 {
        ((lo as u16 as u32) | ((hi as u16 as u32) << 16)) as i32
    }

    #[target_feature(enable = "avx2")]
    pub(super) unsafe fn convert_nv12_row_avx2(
        y_row: &[u8],
        uv_row: &[u8],
        dst_row: &mut [u8],
        width: usize,
        coeffs: (i32, i32, i32, i32, i32, i32),
    ) -> usize {
        if y_row.len() < width || uv_row.len() < (width & !1) || dst_row.len() < width * 4 {
            return 0;
        }
        let (cy, cr_v, cg_u, cg_v, cb_u, y_off) = coeffs;
        let zero = _mm256_setzero_si256();
        let c128_16 = _mm256_set1_epi16(128);
        let y_off_16 = _mm256_set1_epi16(y_off as i16);
        let c512_32 = _mm256_set1_epi32(512);
        let coeff_cy = _mm256_set1_epi32(pack_i16_pair(cy as i16, 0));
        let coeff_rv = _mm256_set1_epi32(pack_i16_pair(0, cr_v as i16));
        let coeff_guv = _mm256_set1_epi32(pack_i16_pair(cg_u as i16, cg_v as i16));
        let coeff_bu = _mm256_set1_epi32(pack_i16_pair(cb_u as i16, 0));
        let alpha_8 = _mm256_set1_epi8(-1);

        let y_ptr = y_row.as_ptr();
        let uv_ptr = uv_row.as_ptr();
        let dst_ptr = dst_row.as_mut_ptr();

        let mut x = 0usize;
        while x + 16 <= width {
            let uv16_u8 = _mm_loadu_si128(uv_ptr.add(x) as *const __m128i);
            let uv_16 = _mm256_sub_epi16(_mm256_cvtepu8_epi16(uv16_u8), c128_16);

            let rv = _mm256_add_epi32(_mm256_madd_epi16(uv_16, coeff_rv), c512_32);
            let guv = _mm256_add_epi32(_mm256_madd_epi16(uv_16, coeff_guv), c512_32);
            let bu = _mm256_add_epi32(_mm256_madd_epi16(uv_16, coeff_bu), c512_32);

            let rv_lo = _mm256_unpacklo_epi32(rv, rv);
            let rv_hi = _mm256_unpackhi_epi32(rv, rv);
            let guv_lo = _mm256_unpacklo_epi32(guv, guv);
            let guv_hi = _mm256_unpackhi_epi32(guv, guv);
            let bu_lo = _mm256_unpacklo_epi32(bu, bu);
            let bu_hi = _mm256_unpackhi_epi32(bu, bu);

            let y16_u8 = _mm_loadu_si128(y_ptr.add(x) as *const __m128i);
            let y_16 = _mm256_sub_epi16(_mm256_cvtepu8_epi16(y16_u8), y_off_16);
            let y_lo = _mm256_madd_epi16(_mm256_unpacklo_epi16(y_16, zero), coeff_cy);
            let y_hi = _mm256_madd_epi16(_mm256_unpackhi_epi16(y_16, zero), coeff_cy);

            let r_16 = _mm256_packs_epi32(
                _mm256_srai_epi32(_mm256_add_epi32(y_lo, rv_lo), 10),
                _mm256_srai_epi32(_mm256_add_epi32(y_hi, rv_hi), 10),
            );
            let g_16 = _mm256_packs_epi32(
                _mm256_srai_epi32(_mm256_add_epi32(y_lo, guv_lo), 10),
                _mm256_srai_epi32(_mm256_add_epi32(y_hi, guv_hi), 10),
            );
            let b_16 = _mm256_packs_epi32(
                _mm256_srai_epi32(_mm256_add_epi32(y_lo, bu_lo), 10),
                _mm256_srai_epi32(_mm256_add_epi32(y_hi, bu_hi), 10),
            );

            let r_8 = _mm256_packus_epi16(r_16, zero);
            let g_8 = _mm256_packus_epi16(g_16, zero);
            let b_8 = _mm256_packus_epi16(b_16, zero);

            let rg = _mm256_unpacklo_epi8(r_8, g_8);
            let ba = _mm256_unpacklo_epi8(b_8, alpha_8);
            let rgba_a = _mm256_unpacklo_epi16(rg, ba);
            let rgba_b = _mm256_unpackhi_epi16(rg, ba);

            let out_lo = _mm256_permute2x128_si256(rgba_a, rgba_b, 0x20);
            let out_hi = _mm256_permute2x128_si256(rgba_a, rgba_b, 0x31);
            _mm256_storeu_si256(dst_ptr.add(x * 4) as *mut __m256i, out_lo);
            _mm256_storeu_si256(dst_ptr.add(x * 4 + 32) as *mut __m256i, out_hi);
            x += 16;
        }
        x
    }

    pub(super) fn convert_nv12_row_sse2(
        y_row: &[u8],
        uv_row: &[u8],
        dst_row: &mut [u8],
        start_x: usize,
        width: usize,
        coeffs: (i32, i32, i32, i32, i32, i32),
    ) -> usize {
        if y_row.len() < width || uv_row.len() < (width & !1) || dst_row.len() < width * 4 {
            return start_x;
        }
        let (cy, cr_v, cg_u, cg_v, cb_u, y_off) = coeffs;
        let mut x = start_x;
        unsafe {
            let zero = _mm_setzero_si128();
            let c128_16 = _mm_set1_epi16(128);
            let y_off_16 = _mm_set1_epi16(y_off as i16);
            let c512_32 = _mm_set1_epi32(512);
            let coeff_cy = _mm_set1_epi32(pack_i16_pair(cy as i16, 0));
            let coeff_rv = _mm_set1_epi32(pack_i16_pair(0, cr_v as i16));
            let coeff_guv = _mm_set1_epi32(pack_i16_pair(cg_u as i16, cg_v as i16));
            let coeff_bu = _mm_set1_epi32(pack_i16_pair(cb_u as i16, 0));
            let alpha_8 = _mm_set1_epi8(-1);

            let y_ptr = y_row.as_ptr();
            let uv_ptr = uv_row.as_ptr();
            let dst_ptr = dst_row.as_mut_ptr();

            while x + 8 <= width {
                let uv8 = _mm_loadl_epi64(uv_ptr.add(x) as *const __m128i);
                let uv_16 = _mm_sub_epi16(_mm_unpacklo_epi8(uv8, zero), c128_16);

                let rv = _mm_add_epi32(_mm_madd_epi16(uv_16, coeff_rv), c512_32);
                let guv = _mm_add_epi32(_mm_madd_epi16(uv_16, coeff_guv), c512_32);
                let bu = _mm_add_epi32(_mm_madd_epi16(uv_16, coeff_bu), c512_32);

                let rv_lo = _mm_unpacklo_epi32(rv, rv);
                let rv_hi = _mm_unpackhi_epi32(rv, rv);
                let guv_lo = _mm_unpacklo_epi32(guv, guv);
                let guv_hi = _mm_unpackhi_epi32(guv, guv);
                let bu_lo = _mm_unpacklo_epi32(bu, bu);
                let bu_hi = _mm_unpackhi_epi32(bu, bu);

                let y8 = _mm_loadl_epi64(y_ptr.add(x) as *const __m128i);
                let y_16 = _mm_sub_epi16(_mm_unpacklo_epi8(y8, zero), y_off_16);
                let y_lo = _mm_madd_epi16(_mm_unpacklo_epi16(y_16, zero), coeff_cy);
                let y_hi = _mm_madd_epi16(_mm_unpackhi_epi16(y_16, zero), coeff_cy);

                let r_16 = _mm_packs_epi32(
                    _mm_srai_epi32(_mm_add_epi32(y_lo, rv_lo), 10),
                    _mm_srai_epi32(_mm_add_epi32(y_hi, rv_hi), 10),
                );
                let g_16 = _mm_packs_epi32(
                    _mm_srai_epi32(_mm_add_epi32(y_lo, guv_lo), 10),
                    _mm_srai_epi32(_mm_add_epi32(y_hi, guv_hi), 10),
                );
                let b_16 = _mm_packs_epi32(
                    _mm_srai_epi32(_mm_add_epi32(y_lo, bu_lo), 10),
                    _mm_srai_epi32(_mm_add_epi32(y_hi, bu_hi), 10),
                );

                let r_8 = _mm_packus_epi16(r_16, zero);
                let g_8 = _mm_packus_epi16(g_16, zero);
                let b_8 = _mm_packus_epi16(b_16, zero);

                let rg = _mm_unpacklo_epi8(r_8, g_8);
                let ba = _mm_unpacklo_epi8(b_8, alpha_8);
                _mm_storeu_si128(dst_ptr.add(x * 4) as *mut __m128i, _mm_unpacklo_epi16(rg, ba));
                _mm_storeu_si128(
                    dst_ptr.add(x * 4 + 16) as *mut __m128i,
                    _mm_unpackhi_epi16(rg, ba),
                );
                x += 8;
            }
        }
        x
    }

    #[target_feature(enable = "avx2")]
    pub(super) unsafe fn convert_i420_row_avx2(
        y_row: &[u8],
        u_row: &[u8],
        v_row: &[u8],
        dst_row: &mut [u8],
        width: usize,
        coeffs: (i32, i32, i32, i32, i32, i32),
    ) -> usize {
        let cw = width >> 1;
        if y_row.len() < width || u_row.len() < cw || v_row.len() < cw || dst_row.len() < width * 4 {
            return 0;
        }
        let (cy, cr_v, cg_u, cg_v, cb_u, y_off) = coeffs;
        let zero = _mm256_setzero_si256();
        let c128_16 = _mm256_set1_epi16(128);
        let y_off_16 = _mm256_set1_epi16(y_off as i16);
        let c512_32 = _mm256_set1_epi32(512);
        let coeff_cy = _mm256_set1_epi32(pack_i16_pair(cy as i16, 0));
        let coeff_rv = _mm256_set1_epi32(pack_i16_pair(0, cr_v as i16));
        let coeff_guv = _mm256_set1_epi32(pack_i16_pair(cg_u as i16, cg_v as i16));
        let coeff_bu = _mm256_set1_epi32(pack_i16_pair(cb_u as i16, 0));
        let alpha_8 = _mm256_set1_epi8(-1);

        let y_ptr = y_row.as_ptr();
        let u_ptr = u_row.as_ptr();
        let v_ptr = v_row.as_ptr();
        let dst_ptr = dst_row.as_mut_ptr();

        let mut x = 0usize;
        while x + 16 <= width {
            let cx = x >> 1;
            let u8_128 = _mm_loadl_epi64(u_ptr.add(cx) as *const __m128i);
            let v8_128 = _mm_loadl_epi64(v_ptr.add(cx) as *const __m128i);
            let uv16_u8 = _mm_unpacklo_epi8(u8_128, v8_128);
            let uv_16 = _mm256_sub_epi16(_mm256_cvtepu8_epi16(uv16_u8), c128_16);

            let rv = _mm256_add_epi32(_mm256_madd_epi16(uv_16, coeff_rv), c512_32);
            let guv = _mm256_add_epi32(_mm256_madd_epi16(uv_16, coeff_guv), c512_32);
            let bu = _mm256_add_epi32(_mm256_madd_epi16(uv_16, coeff_bu), c512_32);

            let rv_lo = _mm256_unpacklo_epi32(rv, rv);
            let rv_hi = _mm256_unpackhi_epi32(rv, rv);
            let guv_lo = _mm256_unpacklo_epi32(guv, guv);
            let guv_hi = _mm256_unpackhi_epi32(guv, guv);
            let bu_lo = _mm256_unpacklo_epi32(bu, bu);
            let bu_hi = _mm256_unpackhi_epi32(bu, bu);

            let y16_u8 = _mm_loadu_si128(y_ptr.add(x) as *const __m128i);
            let y_16 = _mm256_sub_epi16(_mm256_cvtepu8_epi16(y16_u8), y_off_16);
            let y_lo = _mm256_madd_epi16(_mm256_unpacklo_epi16(y_16, zero), coeff_cy);
            let y_hi = _mm256_madd_epi16(_mm256_unpackhi_epi16(y_16, zero), coeff_cy);

            let r_16 = _mm256_packs_epi32(
                _mm256_srai_epi32(_mm256_add_epi32(y_lo, rv_lo), 10),
                _mm256_srai_epi32(_mm256_add_epi32(y_hi, rv_hi), 10),
            );
            let g_16 = _mm256_packs_epi32(
                _mm256_srai_epi32(_mm256_add_epi32(y_lo, guv_lo), 10),
                _mm256_srai_epi32(_mm256_add_epi32(y_hi, guv_hi), 10),
            );
            let b_16 = _mm256_packs_epi32(
                _mm256_srai_epi32(_mm256_add_epi32(y_lo, bu_lo), 10),
                _mm256_srai_epi32(_mm256_add_epi32(y_hi, bu_hi), 10),
            );

            let r_8 = _mm256_packus_epi16(r_16, zero);
            let g_8 = _mm256_packus_epi16(g_16, zero);
            let b_8 = _mm256_packus_epi16(b_16, zero);

            let rg = _mm256_unpacklo_epi8(r_8, g_8);
            let ba = _mm256_unpacklo_epi8(b_8, alpha_8);
            let rgba_a = _mm256_unpacklo_epi16(rg, ba);
            let rgba_b = _mm256_unpackhi_epi16(rg, ba);

            let out_lo = _mm256_permute2x128_si256(rgba_a, rgba_b, 0x20);
            let out_hi = _mm256_permute2x128_si256(rgba_a, rgba_b, 0x31);
            _mm256_storeu_si256(dst_ptr.add(x * 4) as *mut __m256i, out_lo);
            _mm256_storeu_si256(dst_ptr.add(x * 4 + 32) as *mut __m256i, out_hi);
            x += 16;
        }
        x
    }

    pub(super) fn convert_i420_row_sse2(
        y_row: &[u8],
        u_row: &[u8],
        v_row: &[u8],
        dst_row: &mut [u8],
        start_x: usize,
        width: usize,
        coeffs: (i32, i32, i32, i32, i32, i32),
    ) -> usize {
        let cw = width >> 1;
        if y_row.len() < width || u_row.len() < cw || v_row.len() < cw || dst_row.len() < width * 4 {
            return start_x;
        }
        let (cy, cr_v, cg_u, cg_v, cb_u, y_off) = coeffs;
        let mut x = start_x;
        unsafe {
            let zero = _mm_setzero_si128();
            let c128_16 = _mm_set1_epi16(128);
            let y_off_16 = _mm_set1_epi16(y_off as i16);
            let c512_32 = _mm_set1_epi32(512);
            let coeff_cy = _mm_set1_epi32(pack_i16_pair(cy as i16, 0));
            let coeff_rv = _mm_set1_epi32(pack_i16_pair(0, cr_v as i16));
            let coeff_guv = _mm_set1_epi32(pack_i16_pair(cg_u as i16, cg_v as i16));
            let coeff_bu = _mm_set1_epi32(pack_i16_pair(cb_u as i16, 0));
            let alpha_8 = _mm_set1_epi8(-1);

            let y_ptr = y_row.as_ptr();
            let u_ptr = u_row.as_ptr();
            let v_ptr = v_row.as_ptr();
            let dst_ptr = dst_row.as_mut_ptr();

            while x + 8 <= width {
                let cx = x >> 1;
                let u4 = _mm_cvtsi32_si128((u_ptr.add(cx) as *const i32).read_unaligned());
                let v4 = _mm_cvtsi32_si128((v_ptr.add(cx) as *const i32).read_unaligned());
                let uv8 = _mm_unpacklo_epi8(u4, v4);
                let uv_16 = _mm_sub_epi16(_mm_unpacklo_epi8(uv8, zero), c128_16);

                let rv = _mm_add_epi32(_mm_madd_epi16(uv_16, coeff_rv), c512_32);
                let guv = _mm_add_epi32(_mm_madd_epi16(uv_16, coeff_guv), c512_32);
                let bu = _mm_add_epi32(_mm_madd_epi16(uv_16, coeff_bu), c512_32);

                let rv_lo = _mm_unpacklo_epi32(rv, rv);
                let rv_hi = _mm_unpackhi_epi32(rv, rv);
                let guv_lo = _mm_unpacklo_epi32(guv, guv);
                let guv_hi = _mm_unpackhi_epi32(guv, guv);
                let bu_lo = _mm_unpacklo_epi32(bu, bu);
                let bu_hi = _mm_unpackhi_epi32(bu, bu);

                let y8 = _mm_loadl_epi64(y_ptr.add(x) as *const __m128i);
                let y_16 = _mm_sub_epi16(_mm_unpacklo_epi8(y8, zero), y_off_16);
                let y_lo = _mm_madd_epi16(_mm_unpacklo_epi16(y_16, zero), coeff_cy);
                let y_hi = _mm_madd_epi16(_mm_unpackhi_epi16(y_16, zero), coeff_cy);

                let r_16 = _mm_packs_epi32(
                    _mm_srai_epi32(_mm_add_epi32(y_lo, rv_lo), 10),
                    _mm_srai_epi32(_mm_add_epi32(y_hi, rv_hi), 10),
                );
                let g_16 = _mm_packs_epi32(
                    _mm_srai_epi32(_mm_add_epi32(y_lo, guv_lo), 10),
                    _mm_srai_epi32(_mm_add_epi32(y_hi, guv_hi), 10),
                );
                let b_16 = _mm_packs_epi32(
                    _mm_srai_epi32(_mm_add_epi32(y_lo, bu_lo), 10),
                    _mm_srai_epi32(_mm_add_epi32(y_hi, bu_hi), 10),
                );

                let r_8 = _mm_packus_epi16(r_16, zero);
                let g_8 = _mm_packus_epi16(g_16, zero);
                let b_8 = _mm_packus_epi16(b_16, zero);

                let rg = _mm_unpacklo_epi8(r_8, g_8);
                let ba = _mm_unpacklo_epi8(b_8, alpha_8);
                _mm_storeu_si128(dst_ptr.add(x * 4) as *mut __m128i, _mm_unpacklo_epi16(rg, ba));
                _mm_storeu_si128(
                    dst_ptr.add(x * 4 + 16) as *mut __m128i,
                    _mm_unpackhi_epi16(rg, ba),
                );
                x += 8;
            }
        }
        x
    }

    #[target_feature(enable = "avx2")]
    pub(super) unsafe fn convert_bgra_row_avx2(src_row: &[u8], dst_row: &mut [u8]) -> usize {
        let len = src_row.len().min(dst_row.len());
        let shuf = _mm256_setr_epi8(
            2, 1, 0, 3, 6, 5, 4, 7, 10, 9, 8, 11, 14, 13, 12, 15, 2, 1, 0, 3, 6, 5, 4, 7, 10, 9, 8,
            11, 14, 13, 12, 15,
        );
        let alpha = _mm256_set1_epi32(0xFF00_0000u32 as i32);
        let src_ptr = src_row.as_ptr();
        let dst_ptr = dst_row.as_mut_ptr();
        let mut off = 0usize;
        while off + 32 <= len {
            let v = _mm256_loadu_si256(src_ptr.add(off) as *const __m256i);
            let out = _mm256_or_si256(_mm256_shuffle_epi8(v, shuf), alpha);
            _mm256_storeu_si256(dst_ptr.add(off) as *mut __m256i, out);
            off += 32;
        }
        off
    }

    pub(super) fn convert_bgra_row_sse2(
        src_row: &[u8],
        dst_row: &mut [u8],
        start_off: usize,
    ) -> usize {
        let len = src_row.len().min(dst_row.len());
        let mut off = start_off;
        unsafe {
            let mask_g = _mm_set1_epi32(0x0000_FF00u32 as i32);
            let mask_rb = _mm_set1_epi32(0x00FF_00FFu32 as i32);
            let alpha = _mm_set1_epi32(0xFF00_0000u32 as i32);
            let src_ptr = src_row.as_ptr();
            let dst_ptr = dst_row.as_mut_ptr();
            while off + 16 <= len {
                let v = _mm_loadu_si128(src_ptr.add(off) as *const __m128i);
                let ga = _mm_or_si128(_mm_and_si128(v, mask_g), alpha);
                let rb = _mm_and_si128(v, mask_rb);
                let br = _mm_or_si128(_mm_srli_epi32(rb, 16), _mm_slli_epi32(rb, 16));
                _mm_storeu_si128(dst_ptr.add(off) as *mut __m128i, _mm_or_si128(ga, br));
                off += 16;
            }
        }
        off
    }

    #[target_feature(enable = "avx2")]
    pub(super) unsafe fn convert_rgba_row_avx2(src_row: &[u8], dst_row: &mut [u8]) -> usize {
        let len = src_row.len().min(dst_row.len());
        let alpha = _mm256_set1_epi32(0xFF00_0000u32 as i32);
        let src_ptr = src_row.as_ptr();
        let dst_ptr = dst_row.as_mut_ptr();
        let mut off = 0usize;
        while off + 32 <= len {
            let v = _mm256_loadu_si256(src_ptr.add(off) as *const __m256i);
            _mm256_storeu_si256(dst_ptr.add(off) as *mut __m256i, _mm256_or_si256(v, alpha));
            off += 32;
        }
        off
    }

    pub(super) fn convert_rgba_row_sse2(
        src_row: &[u8],
        dst_row: &mut [u8],
        start_off: usize,
    ) -> usize {
        let len = src_row.len().min(dst_row.len());
        let mut off = start_off;
        unsafe {
            let alpha = _mm_set1_epi32(0xFF00_0000u32 as i32);
            let src_ptr = src_row.as_ptr();
            let dst_ptr = dst_row.as_mut_ptr();
            while off + 16 <= len {
                let v = _mm_loadu_si128(src_ptr.add(off) as *const __m128i);
                _mm_storeu_si128(dst_ptr.add(off) as *mut __m128i, _mm_or_si128(v, alpha));
                off += 16;
            }
        }
        off
    }
}

#[inline]
fn convert_nv12_row_scalar_tail(
    y_row: &[u8],
    uv_row: &[u8],
    dst_row: &mut [u8],
    start_x: usize,
    width: usize,
    coeffs: (i32, i32, i32, i32, i32, i32),
) {
    let (cy, cr_v, cg_u, cg_v, cb_u, y_off) = coeffs;
    let pairs = (width - start_x) / 2;
    if pairs > 0 {
        let end_even = start_x + pairs * 2;
        let y_sub = &y_row[start_x..end_even];
        let uv_sub = &uv_row[start_x..end_even];
        let dst_sub = &mut dst_row[start_x * 4..end_even * 4];
        for ((yp, uvp), dp) in y_sub
            .chunks_exact(2)
            .zip(uv_sub.chunks_exact(2))
            .zip(dst_sub.chunks_exact_mut(8))
        {
            let u = uvp[0] as i32 - 128;
            let v = uvp[1] as i32 - 128;
            let rv = cr_v * v + 512;
            let guv = cg_u * u + cg_v * v + 512;
            let bu = cb_u * u + 512;

            let y0 = (yp[0] as i32 - y_off) * cy;
            dp[0] = ((y0 + rv) >> 10).clamp(0, 255) as u8;
            dp[1] = ((y0 + guv) >> 10).clamp(0, 255) as u8;
            dp[2] = ((y0 + bu) >> 10).clamp(0, 255) as u8;
            dp[3] = 255;

            let y1 = (yp[1] as i32 - y_off) * cy;
            dp[4] = ((y1 + rv) >> 10).clamp(0, 255) as u8;
            dp[5] = ((y1 + guv) >> 10).clamp(0, 255) as u8;
            dp[6] = ((y1 + bu) >> 10).clamp(0, 255) as u8;
            dp[7] = 255;
        }
    }
    let rem_x = start_x + pairs * 2;
    if rem_x < width {
        let u = uv_row[rem_x] as i32 - 128;
        let v = uv_row[rem_x + 1] as i32 - 128;
        let y0 = (y_row[rem_x] as i32 - y_off) * cy;
        let o0 = rem_x * 4;
        dst_row[o0] = ((y0 + cr_v * v + 512) >> 10).clamp(0, 255) as u8;
        dst_row[o0 + 1] = ((y0 + cg_u * u + cg_v * v + 512) >> 10).clamp(0, 255) as u8;
        dst_row[o0 + 2] = ((y0 + cb_u * u + 512) >> 10).clamp(0, 255) as u8;
        dst_row[o0 + 3] = 255;
    }
}

#[inline]
fn convert_i420_row_scalar_tail(
    y_row: &[u8],
    u_row: &[u8],
    v_row: &[u8],
    dst_row: &mut [u8],
    start_x: usize,
    width: usize,
    coeffs: (i32, i32, i32, i32, i32, i32),
) {
    let (cy, cr_v, cg_u, cg_v, cb_u, y_off) = coeffs;
    let pairs = (width - start_x) / 2;
    if pairs > 0 {
        let start_cx = start_x >> 1;
        let end_even = start_x + pairs * 2;
        let y_sub = &y_row[start_x..end_even];
        let u_sub = &u_row[start_cx..start_cx + pairs];
        let v_sub = &v_row[start_cx..start_cx + pairs];
        let dst_sub = &mut dst_row[start_x * 4..end_even * 4];
        for (((yp, &ub), &vb), dp) in y_sub
            .chunks_exact(2)
            .zip(u_sub.iter())
            .zip(v_sub.iter())
            .zip(dst_sub.chunks_exact_mut(8))
        {
            let u = ub as i32 - 128;
            let v = vb as i32 - 128;
            let rv = cr_v * v + 512;
            let guv = cg_u * u + cg_v * v + 512;
            let bu = cb_u * u + 512;

            let y0 = (yp[0] as i32 - y_off) * cy;
            dp[0] = ((y0 + rv) >> 10).clamp(0, 255) as u8;
            dp[1] = ((y0 + guv) >> 10).clamp(0, 255) as u8;
            dp[2] = ((y0 + bu) >> 10).clamp(0, 255) as u8;
            dp[3] = 255;

            let y1 = (yp[1] as i32 - y_off) * cy;
            dp[4] = ((y1 + rv) >> 10).clamp(0, 255) as u8;
            dp[5] = ((y1 + guv) >> 10).clamp(0, 255) as u8;
            dp[6] = ((y1 + bu) >> 10).clamp(0, 255) as u8;
            dp[7] = 255;
        }
    }
    let rem_x = start_x + pairs * 2;
    if rem_x < width {
        let cx = rem_x >> 1;
        let u = u_row[cx] as i32 - 128;
        let v = v_row[cx] as i32 - 128;
        let y0 = (y_row[rem_x] as i32 - y_off) * cy;
        let o0 = rem_x * 4;
        dst_row[o0] = ((y0 + cr_v * v + 512) >> 10).clamp(0, 255) as u8;
        dst_row[o0 + 1] = ((y0 + cg_u * u + cg_v * v + 512) >> 10).clamp(0, 255) as u8;
        dst_row[o0 + 2] = ((y0 + cb_u * u + 512) >> 10).clamp(0, 255) as u8;
        dst_row[o0 + 3] = 255;
    }
}

fn convert_amvy_frame_rows(
    f: &AmvyFrameSlice<'_>,
    width: usize,
    height: usize,
    y_start: usize,
    dst_chunk: &mut [u8],
) {
    let row_bytes = width * 4;
    let bt709 = (f.color_flags & 1) != 0;
    let full_range = (f.color_flags & 2) != 0;
    let coeffs: (i32, i32, i32, i32, i32, i32) = match (bt709, full_range) {
        (true, false) => (1192, 1836, -218, -546, 2163, 16),
        (false, false) => (1192, 1634, -401, -832, 2066, 16),
        (true, true) => (1024, 1613, -192, -479, 1900, 0),
        (false, true) => (1024, 1436, -352, -731, 1815, 0),
    };
    let (cy, cr_v, cg_u, cg_v, cb_u, y_off) = coeffs;
    let data = f.data;
    let dlen = data.len();
    #[cfg(target_arch = "x86_64")]
    let use_avx2 = std::arch::is_x86_feature_detected!("avx2");

    match f.pix_fmt {
        PIX_FMT_NV12 => {
            let uv_row_bytes = (width + 1) & !1;
            for (local_y, dst_row) in dst_chunk.chunks_exact_mut(row_bytes).enumerate() {
                let y = y_start + local_y;
                if y >= height {
                    break;
                }
                let y_base = f.p0_off + y * f.p0_stride;
                let uv_base = f.p1_off + (y >> 1) * f.p1_stride;
                if y_base + width <= dlen && uv_base + uv_row_bytes <= dlen {
                    let y_row = &data[y_base..y_base + width];
                    let uv_row = &data[uv_base..uv_base + uv_row_bytes];
                    #[cfg(target_arch = "x86_64")]
                    let next_x = {
                        let ax = if use_avx2 {
                            // SAFETY: `use_avx2` verified runtime AVX2 support on x86_64.
                            unsafe {
                                amvy_simd::convert_nv12_row_avx2(
                                    y_row, uv_row, dst_row, width, coeffs,
                                )
                            }
                        } else {
                            0
                        };
                        amvy_simd::convert_nv12_row_sse2(y_row, uv_row, dst_row, ax, width, coeffs)
                    };
                    #[cfg(not(target_arch = "x86_64"))]
                    let next_x = 0usize;
                    if next_x < width {
                        convert_nv12_row_scalar_tail(
                            y_row, uv_row, dst_row, next_x, width, coeffs,
                        );
                    }
                    continue;
                }

                let mut x = 0usize;
                while x + 1 < width {
                    let uv_i = uv_base + x;
                    let (u, v) = if uv_i + 1 < dlen {
                        (data[uv_i] as i32 - 128, data[uv_i + 1] as i32 - 128)
                    } else {
                        (0, 0)
                    };
                    let rv = cr_v * v + 512;
                    let guv = cg_u * u + cg_v * v + 512;
                    let bu = cb_u * u + 512;

                    let y0 = if y_base + x < dlen {
                        (data[y_base + x] as i32 - y_off) * cy
                    } else {
                        0
                    };
                    let o0 = x * 4;
                    dst_row[o0] = ((y0 + rv) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 1] = ((y0 + guv) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 2] = ((y0 + bu) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 3] = 255;

                    let y1 = if y_base + x + 1 < dlen {
                        (data[y_base + x + 1] as i32 - y_off) * cy
                    } else {
                        0
                    };
                    let o1 = o0 + 4;
                    dst_row[o1] = ((y1 + rv) >> 10).clamp(0, 255) as u8;
                    dst_row[o1 + 1] = ((y1 + guv) >> 10).clamp(0, 255) as u8;
                    dst_row[o1 + 2] = ((y1 + bu) >> 10).clamp(0, 255) as u8;
                    dst_row[o1 + 3] = 255;
                    x += 2;
                }
                if x < width {
                    let uv_i = uv_base + (x & !1);
                    let (u, v) = if uv_i + 1 < dlen {
                        (data[uv_i] as i32 - 128, data[uv_i + 1] as i32 - 128)
                    } else {
                        (0, 0)
                    };
                    let y0 = if y_base + x < dlen {
                        (data[y_base + x] as i32 - y_off) * cy
                    } else {
                        0
                    };
                    let o0 = x * 4;
                    dst_row[o0] = ((y0 + cr_v * v + 512) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 1] = ((y0 + cg_u * u + cg_v * v + 512) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 2] = ((y0 + cb_u * u + 512) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 3] = 255;
                }
            }
        }
        PIX_FMT_I420 => {
            let chroma_w = width.div_ceil(2);
            for (local_y, dst_row) in dst_chunk.chunks_exact_mut(row_bytes).enumerate() {
                let y = y_start + local_y;
                if y >= height {
                    break;
                }
                let y_base = f.p0_off + y * f.p0_stride;
                let u_base = f.p1_off + (y >> 1) * f.p1_stride;
                let v_base = f.p2_off + (y >> 1) * f.p2_stride;
                if y_base + width <= dlen && u_base + chroma_w <= dlen && v_base + chroma_w <= dlen
                {
                    let y_row = &data[y_base..y_base + width];
                    let u_row = &data[u_base..u_base + chroma_w];
                    let v_row = &data[v_base..v_base + chroma_w];
                    #[cfg(target_arch = "x86_64")]
                    let next_x = {
                        let ax = if use_avx2 {
                            // SAFETY: `use_avx2` verified runtime AVX2 support on x86_64.
                            unsafe {
                                amvy_simd::convert_i420_row_avx2(
                                    y_row, u_row, v_row, dst_row, width, coeffs,
                                )
                            }
                        } else {
                            0
                        };
                        amvy_simd::convert_i420_row_sse2(
                            y_row, u_row, v_row, dst_row, ax, width, coeffs,
                        )
                    };
                    #[cfg(not(target_arch = "x86_64"))]
                    let next_x = 0usize;
                    if next_x < width {
                        convert_i420_row_scalar_tail(
                            y_row, u_row, v_row, dst_row, next_x, width, coeffs,
                        );
                    }
                    continue;
                }

                let mut x = 0usize;
                while x + 1 < width {
                    let cx = x >> 1;
                    let u = if u_base + cx < dlen {
                        data[u_base + cx] as i32 - 128
                    } else {
                        0
                    };
                    let v = if v_base + cx < dlen {
                        data[v_base + cx] as i32 - 128
                    } else {
                        0
                    };
                    let rv = cr_v * v + 512;
                    let guv = cg_u * u + cg_v * v + 512;
                    let bu = cb_u * u + 512;

                    let y0 = if y_base + x < dlen {
                        (data[y_base + x] as i32 - y_off) * cy
                    } else {
                        0
                    };
                    let o0 = x * 4;
                    dst_row[o0] = ((y0 + rv) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 1] = ((y0 + guv) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 2] = ((y0 + bu) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 3] = 255;

                    let y1 = if y_base + x + 1 < dlen {
                        (data[y_base + x + 1] as i32 - y_off) * cy
                    } else {
                        0
                    };
                    let o1 = o0 + 4;
                    dst_row[o1] = ((y1 + rv) >> 10).clamp(0, 255) as u8;
                    dst_row[o1 + 1] = ((y1 + guv) >> 10).clamp(0, 255) as u8;
                    dst_row[o1 + 2] = ((y1 + bu) >> 10).clamp(0, 255) as u8;
                    dst_row[o1 + 3] = 255;
                    x += 2;
                }
                if x < width {
                    let cx = x >> 1;
                    let u = if u_base + cx < dlen {
                        data[u_base + cx] as i32 - 128
                    } else {
                        0
                    };
                    let v = if v_base + cx < dlen {
                        data[v_base + cx] as i32 - 128
                    } else {
                        0
                    };
                    let y0 = if y_base + x < dlen {
                        (data[y_base + x] as i32 - y_off) * cy
                    } else {
                        0
                    };
                    let o0 = x * 4;
                    dst_row[o0] = ((y0 + cr_v * v + 512) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 1] = ((y0 + cg_u * u + cg_v * v + 512) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 2] = ((y0 + cb_u * u + 512) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 3] = 255;
                }
            }
        }
        PIX_FMT_I420P10 => {
            for (local_y, dst_row) in dst_chunk.chunks_exact_mut(row_bytes).enumerate() {
                let y = y_start + local_y;
                if y >= height {
                    break;
                }
                let y_base = f.p0_off + y * f.p0_stride;
                let u_base = f.p1_off + (y >> 1) * f.p1_stride;
                let v_base = f.p2_off + (y >> 1) * f.p2_stride;
                let mut x = 0usize;
                while x < width {
                    let cx2 = (x >> 1) * 2;
                    let u8v = if u_base + cx2 + 1 < dlen {
                        (u16::from_le_bytes([data[u_base + cx2], data[u_base + cx2 + 1]]) >> 2)
                            as i32
                            - 128
                    } else {
                        0
                    };
                    let v8v = if v_base + cx2 + 1 < dlen {
                        (u16::from_le_bytes([data[v_base + cx2], data[v_base + cx2 + 1]]) >> 2)
                            as i32
                            - 128
                    } else {
                        0
                    };
                    let rv = cr_v * v8v + 512;
                    let guv = cg_u * u8v + cg_v * v8v + 512;
                    let bu = cb_u * u8v + 512;

                    let yi0 = y_base + x * 2;
                    let y0 = if yi0 + 1 < dlen {
                        (((u16::from_le_bytes([data[yi0], data[yi0 + 1]]) >> 2) as i32) - y_off)
                            * cy
                    } else {
                        0
                    };
                    let o0 = x * 4;
                    dst_row[o0] = ((y0 + rv) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 1] = ((y0 + guv) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 2] = ((y0 + bu) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 3] = 255;

                    if x + 1 < width {
                        let yi1 = yi0 + 2;
                        let y1 = if yi1 + 1 < dlen {
                            (((u16::from_le_bytes([data[yi1], data[yi1 + 1]]) >> 2) as i32) - y_off)
                                * cy
                        } else {
                            0
                        };
                        let o1 = o0 + 4;
                        dst_row[o1] = ((y1 + rv) >> 10).clamp(0, 255) as u8;
                        dst_row[o1 + 1] = ((y1 + guv) >> 10).clamp(0, 255) as u8;
                        dst_row[o1 + 2] = ((y1 + bu) >> 10).clamp(0, 255) as u8;
                        dst_row[o1 + 3] = 255;
                    }
                    x += 2;
                }
            }
        }
        PIX_FMT_P010 => {
            for (local_y, dst_row) in dst_chunk.chunks_exact_mut(row_bytes).enumerate() {
                let y = y_start + local_y;
                if y >= height {
                    break;
                }
                let y_base = f.p0_off + y * f.p0_stride;
                let uv_base = f.p1_off + (y >> 1) * f.p1_stride;
                let mut x = 0usize;
                while x < width {
                    let uv_i = uv_base + (x & !1) * 2;
                    let (u8v, v8v) = if uv_i + 3 < dlen {
                        (
                            data[uv_i + 1] as i32 - 128,
                            data[uv_i + 3] as i32 - 128,
                        )
                    } else {
                        (0, 0)
                    };
                    let rv = cr_v * v8v + 512;
                    let guv = cg_u * u8v + cg_v * v8v + 512;
                    let bu = cb_u * u8v + 512;

                    let yi0 = y_base + x * 2;
                    let y0 = if yi0 + 1 < dlen {
                        (data[yi0 + 1] as i32 - y_off) * cy
                    } else {
                        0
                    };
                    let o0 = x * 4;
                    dst_row[o0] = ((y0 + rv) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 1] = ((y0 + guv) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 2] = ((y0 + bu) >> 10).clamp(0, 255) as u8;
                    dst_row[o0 + 3] = 255;

                    if x + 1 < width {
                        let yi1 = yi0 + 2;
                        let y1 = if yi1 + 1 < dlen {
                            (data[yi1 + 1] as i32 - y_off) * cy
                        } else {
                            0
                        };
                        let o1 = o0 + 4;
                        dst_row[o1] = ((y1 + rv) >> 10).clamp(0, 255) as u8;
                        dst_row[o1 + 1] = ((y1 + guv) >> 10).clamp(0, 255) as u8;
                        dst_row[o1 + 2] = ((y1 + bu) >> 10).clamp(0, 255) as u8;
                        dst_row[o1 + 3] = 255;
                    }
                    x += 2;
                }
            }
        }
        PIX_FMT_RGBA => {
            for (local_y, dst_row) in dst_chunk.chunks_exact_mut(row_bytes).enumerate() {
                let y = y_start + local_y;
                if y >= height {
                    break;
                }
                let src_base = f.p0_off + y * f.p0_stride;
                if src_base + row_bytes <= dlen {
                    let src_row = &data[src_base..src_base + row_bytes];
                    #[cfg(target_arch = "x86_64")]
                    let off = {
                        let ao = if use_avx2 {
                            // SAFETY: `use_avx2` verified runtime AVX2 support on x86_64.
                            unsafe { amvy_simd::convert_rgba_row_avx2(src_row, dst_row) }
                        } else {
                            0
                        };
                        amvy_simd::convert_rgba_row_sse2(src_row, dst_row, ao)
                    };
                    #[cfg(not(target_arch = "x86_64"))]
                    let off = 0usize;
                    if off < row_bytes {
                        dst_row[off..].copy_from_slice(&src_row[off..]);
                        for px in dst_row[off..].chunks_exact_mut(4) {
                            px[3] = 255;
                        }
                    }
                } else {
                    dst_row.fill(255);
                }
            }
        }
        PIX_FMT_BGRA => {
            for (local_y, dst_row) in dst_chunk.chunks_exact_mut(row_bytes).enumerate() {
                let y = y_start + local_y;
                if y >= height {
                    break;
                }
                let src_base = f.p0_off + y * f.p0_stride;
                if src_base + row_bytes <= dlen {
                    let src_row = &data[src_base..src_base + row_bytes];
                    #[cfg(target_arch = "x86_64")]
                    let off = {
                        let ao = if use_avx2 {
                            // SAFETY: `use_avx2` verified runtime AVX2 support on x86_64.
                            unsafe { amvy_simd::convert_bgra_row_avx2(src_row, dst_row) }
                        } else {
                            0
                        };
                        amvy_simd::convert_bgra_row_sse2(src_row, dst_row, ao)
                    };
                    #[cfg(not(target_arch = "x86_64"))]
                    let off = 0usize;
                    if off < row_bytes {
                        for (dst_px, src_px) in dst_row[off..]
                            .chunks_exact_mut(4)
                            .zip(src_row[off..].chunks_exact(4))
                        {
                            dst_px[0] = src_px[2];
                            dst_px[1] = src_px[1];
                            dst_px[2] = src_px[0];
                            dst_px[3] = 255;
                        }
                    }
                } else {
                    dst_row.fill(255);
                }
            }
        }
        _ => {
            dst_chunk.fill(255);
        }
    }
}

fn parse_amvy_packet_views(
    bytes: &[u8],
) -> AmeResult<(StreamFramesPacketHeader, Vec<AmvyFrameSlice<'_>>)> {
    if bytes.len() < RAW_STAGE_HEADER_LEN || &bytes[0..4] != STREAM_YUV_MAGIC {
        return Err(AmeError::DecodeError("Invalid AMVY packet header.".to_string()));
    }
    let id_len = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    let start_frame_index = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let frame_count = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
    let width = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);

    if id_len == 0 || id_len > 256 || RAW_STAGE_HEADER_LEN + id_len > bytes.len() {
        return Err(AmeError::DecodeError("Invalid AMVY job ID length.".to_string()));
    }
    if frame_count == 0 || width == 0 || height == 0 {
        return Err(AmeError::DecodeError("Invalid AMVY dimensions or count.".to_string()));
    }
    let job_id = std::str::from_utf8(&bytes[RAW_STAGE_HEADER_LEN..RAW_STAGE_HEADER_LEN + id_len])
        .map_err(|_| AmeError::DecodeError("Invalid UTF-8 job ID in AMVY packet.".to_string()))?
        .to_string();

    let mut pos = RAW_STAGE_HEADER_LEN + id_len;
    let mut frames = Vec::with_capacity(frame_count as usize);
    for _ in 0..frame_count {
        if pos + STREAM_YUV_SUBHDR_LEN > bytes.len() {
            return Err(AmeError::DecodeError("Truncated AMVY frame subheader.".to_string()));
        }
        let pix_fmt = bytes[pos];
        let color_flags = bytes[pos + 1];
        let data_len = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let p0_off = u32::from_le_bytes([
            bytes[pos + 8],
            bytes[pos + 9],
            bytes[pos + 10],
            bytes[pos + 11],
        ]) as usize;
        let p0_stride = u32::from_le_bytes([
            bytes[pos + 12],
            bytes[pos + 13],
            bytes[pos + 14],
            bytes[pos + 15],
        ]) as usize;
        let p1_off = u32::from_le_bytes([
            bytes[pos + 16],
            bytes[pos + 17],
            bytes[pos + 18],
            bytes[pos + 19],
        ]) as usize;
        let p1_stride = u32::from_le_bytes([
            bytes[pos + 20],
            bytes[pos + 21],
            bytes[pos + 22],
            bytes[pos + 23],
        ]) as usize;
        let p2_off = u32::from_le_bytes([
            bytes[pos + 24],
            bytes[pos + 25],
            bytes[pos + 26],
            bytes[pos + 27],
        ]) as usize;
        let p2_stride = u32::from_le_bytes([
            bytes[pos + 28],
            bytes[pos + 29],
            bytes[pos + 30],
            bytes[pos + 31],
        ]) as usize;
        pos += STREAM_YUV_SUBHDR_LEN;
        if pos + data_len > bytes.len() {
            return Err(AmeError::DecodeError("Truncated AMVY frame payload.".to_string()));
        }
        frames.push(AmvyFrameSlice {
            pix_fmt,
            color_flags,
            p0_off,
            p0_stride,
            p1_off,
            p1_stride,
            p2_off,
            p2_stride,
            data: &bytes[pos..pos + data_len],
        });
        pos += data_len;
    }

    Ok((
        StreamFramesPacketHeader {
            job_id,
            start_frame_index,
            frame_count,
            width,
            height,
        },
        frames,
    ))
}

fn decode_amvy_views_to_owned_rgba_frames(
    frames: &[AmvyFrameSlice<'_>],
    width: u32,
    height: u32,
    queue: &VideoFrameQueue,
) -> AmeResult<Vec<Vec<u8>>> {
    let w = width as usize;
    let h = height as usize;
    let row_bytes = w
        .checked_mul(4)
        .ok_or_else(|| AmeError::DecodeError("AMVY row byte stride overflow.".to_string()))?;
    let frame_rgba_len = row_bytes
        .checked_mul(h)
        .ok_or_else(|| AmeError::DecodeError("AMVY frame size overflow.".to_string()))?;
    let total_rgba = frame_rgba_len
        .checked_mul(frames.len())
        .ok_or_else(|| AmeError::DecodeError("AMVY batch size overflow.".to_string()))?;

    let mut out_frames: Vec<Vec<u8>> = Vec::with_capacity(frames.len());
    for _ in 0..frames.len() {
        out_frames.push(queue.acquire_rgba_buf(frame_rgba_len));
    }

    let pool = amvy_converter_pool();
    let workers = pool.worker_capacity();
    if workers <= 1 || total_rgba < 65_536 || h == 0 {
        for (f, dst) in frames.iter().zip(out_frames.iter_mut()) {
            convert_amvy_frame_rows(f, w, h, 0, dst);
        }
        return Ok(out_frames);
    }

    let target_tasks = (workers * 2).max(frames.len());
    let bands_per_frame = target_tasks.div_ceil(frames.len().max(1)).clamp(1, h);
    let rows_per_band = h.div_ceil(bands_per_frame).max(1);
    let band_bytes = rows_per_band * row_bytes;

    let mut tasks: Vec<(&AmvyFrameSlice<'_>, usize, Mutex<Option<&mut [u8]>>)> =
        Vec::with_capacity(frames.len() * bands_per_frame);
    for (f, frame_buf) in frames.iter().zip(out_frames.iter_mut()) {
        for (bi, chunk) in frame_buf.chunks_mut(band_bytes).enumerate() {
            tasks.push((f, bi * rows_per_band, Mutex::new(Some(chunk))));
        }
    }

    pool.execute(tasks.len(), &|idx| {
        let (f, y_start, ref slot) = tasks[idx];
        if let Some(dst_chunk) = slot.lock().unwrap_or_else(|e| e.into_inner()).take() {
            convert_amvy_frame_rows(f, w, h, y_start, dst_chunk);
        }
    });

    Ok(out_frames)
}

#[inline]
fn map_yuv_to_bt601_limited_y(y_val: u8, cb: i32, cr: i32, bt709: bool, full_range: bool) -> u8 {
    match (bt709, full_range) {
        (false, false) => y_val.clamp(16, 235),
        (true, false) => {
            (y_val as i32 + ((101 * cb + 198 * cr + 512) >> 10)).clamp(16, 235) as u8
        }
        (false, true) => (((219 * y_val as i32 + 128) >> 8) + 16).clamp(16, 235) as u8,
        (true, true) => {
            (((879 * y_val as i32 + 89 * cb + 174 * cr + 512) >> 10) + 16).clamp(16, 235) as u8
        }
    }
}

#[inline]
fn map_yuv_to_bt601_limited_uv(cb: i32, cr: i32, bt709: bool, full_range: bool) -> (u8, u8) {
    match (bt709, full_range) {
        (false, false) => (
            (cb + 128).clamp(16, 240) as u8,
            (cr + 128).clamp(16, 240) as u8,
        ),
        (true, false) => (
            (128 + ((1009 * cb - 115 * cr + 512) >> 10)).clamp(16, 240) as u8,
            (128 + ((-72 * cb + 1004 * cr + 512) >> 10)).clamp(16, 240) as u8,
        ),
        (false, true) => (
            (128 + ((224 * cb + 128) >> 8)).clamp(16, 240) as u8,
            (128 + ((224 * cr + 128) >> 8)).clamp(16, 240) as u8,
        ),
        (true, true) => (
            (128 + ((887 * cb - 101 * cr + 512) >> 10)).clamp(16, 240) as u8,
            (128 + ((-63 * cb + 883 * cr + 512) >> 10)).clamp(16, 240) as u8,
        ),
    }
}

fn convert_amvy_frame_to_bink_yuv420(
    f: &AmvyFrameSlice<'_>,
    width: u32,
    height: u32,
) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let w = width as usize;
    let h = height as usize;
    let cw = w.div_ceil(2);
    let ch = h.div_ceil(2);
    let (y_stride, y_size, c_stride, c_size) = bink_padded_plane_sizes(width, height);
    let y_buf_h = h.div_ceil(8) * 8;
    let c_buf_h = ch.div_ceil(8) * 8;

    let mut y_plane = vec![16u8; y_size];
    let mut u_plane = vec![128u8; c_size];
    let mut v_plane = vec![128u8; c_size];

    let bt709 = (f.color_flags & 1) != 0;
    let full_range = (f.color_flags & 2) != 0;
    let data = f.data;
    let dlen = data.len();

    // Direct zero-matrix fast path when GPU/native decoder already delivers BT.601 limited NV12
    if f.pix_fmt == PIX_FMT_NV12 && !bt709 && !full_range {
        for py in 0..h {
            let src_off = f.p0_off + py * f.p0_stride;
            let dst_row = &mut y_plane[py * y_stride..(py + 1) * y_stride];
            if src_off + w <= dlen {
                dst_row[..w].copy_from_slice(&data[src_off..src_off + w]);
                if y_stride > w {
                    let edge = dst_row[w - 1];
                    dst_row[w..y_stride].fill(edge);
                }
            }
        }
        for py in h..y_buf_h {
            let (head, tail) = y_plane.split_at_mut(py * y_stride);
            tail[..y_stride].copy_from_slice(&head[(h - 1) * y_stride..h * y_stride]);
        }

        for cy in 0..ch {
            let uv_off = f.p1_off + cy * f.p1_stride;
            let u_row = &mut u_plane[cy * c_stride..(cy + 1) * c_stride];
            let v_row = &mut v_plane[cy * c_stride..(cy + 1) * c_stride];
            if uv_off + cw * 2 <= dlen {
                let src_uv = &data[uv_off..uv_off + cw * 2];
                for cx in 0..cw {
                    u_row[cx] = src_uv[cx * 2];
                    v_row[cx] = src_uv[cx * 2 + 1];
                }
                if c_stride > cw {
                    let eu = u_row[cw - 1];
                    let ev = v_row[cw - 1];
                    u_row[cw..c_stride].fill(eu);
                    v_row[cw..c_stride].fill(ev);
                }
            }
        }
        for cy in ch..c_buf_h {
            let (uh, ut) = u_plane.split_at_mut(cy * c_stride);
            ut[..c_stride].copy_from_slice(&uh[(ch - 1) * c_stride..ch * c_stride]);
            let (vh, vt) = v_plane.split_at_mut(cy * c_stride);
            vt[..c_stride].copy_from_slice(&vh[(ch - 1) * c_stride..ch * c_stride]);
        }
        return (y_plane, u_plane, v_plane);
    }

    if f.pix_fmt == PIX_FMT_I420 && !bt709 && !full_range {
        for py in 0..h {
            let src_off = f.p0_off + py * f.p0_stride;
            let dst_row = &mut y_plane[py * y_stride..(py + 1) * y_stride];
            if src_off + w <= dlen {
                dst_row[..w].copy_from_slice(&data[src_off..src_off + w]);
                if y_stride > w {
                    let edge = dst_row[w - 1];
                    dst_row[w..y_stride].fill(edge);
                }
            }
        }
        for py in h..y_buf_h {
            let (head, tail) = y_plane.split_at_mut(py * y_stride);
            tail[..y_stride].copy_from_slice(&head[(h - 1) * y_stride..h * y_stride]);
        }
        for cy in 0..ch {
            let u_off = f.p1_off + cy * f.p1_stride;
            let v_off = f.p2_off + cy * f.p2_stride;
            let u_row = &mut u_plane[cy * c_stride..(cy + 1) * c_stride];
            let v_row = &mut v_plane[cy * c_stride..(cy + 1) * c_stride];
            if u_off + cw <= dlen && v_off + cw <= dlen {
                u_row[..cw].copy_from_slice(&data[u_off..u_off + cw]);
                v_row[..cw].copy_from_slice(&data[v_off..v_off + cw]);
                if c_stride > cw {
                    let eu = u_row[cw - 1];
                    let ev = v_row[cw - 1];
                    u_row[cw..c_stride].fill(eu);
                    v_row[cw..c_stride].fill(ev);
                }
            }
        }
        for cy in ch..c_buf_h {
            let (uh, ut) = u_plane.split_at_mut(cy * c_stride);
            ut[..c_stride].copy_from_slice(&uh[(ch - 1) * c_stride..ch * c_stride]);
            let (vh, vt) = v_plane.split_at_mut(cy * c_stride);
            vt[..c_stride].copy_from_slice(&vh[(ch - 1) * c_stride..ch * c_stride]);
        }
        return (y_plane, u_plane, v_plane);
    }

    match f.pix_fmt {
        PIX_FMT_NV12 | PIX_FMT_I420 | PIX_FMT_I420P10 | PIX_FMT_P010 => {
            let sample_uv = |cx: usize, cy: usize| -> (i32, i32) {
                match f.pix_fmt {
                    PIX_FMT_NV12 => {
                        let i = f.p1_off + cy * f.p1_stride + cx * 2;
                        if i + 1 < dlen {
                            (data[i] as i32 - 128, data[i + 1] as i32 - 128)
                        } else {
                            (0, 0)
                        }
                    }
                    PIX_FMT_I420 => {
                        let ui = f.p1_off + cy * f.p1_stride + cx;
                        let vi = f.p2_off + cy * f.p2_stride + cx;
                        let u = if ui < dlen { data[ui] as i32 - 128 } else { 0 };
                        let v = if vi < dlen { data[vi] as i32 - 128 } else { 0 };
                        (u, v)
                    }
                    PIX_FMT_I420P10 => {
                        let ui = f.p1_off + cy * f.p1_stride + cx * 2;
                        let vi = f.p2_off + cy * f.p2_stride + cx * 2;
                        let u = if ui + 1 < dlen {
                            (u16::from_le_bytes([data[ui], data[ui + 1]]) >> 2) as i32 - 128
                        } else {
                            0
                        };
                        let v = if vi + 1 < dlen {
                            (u16::from_le_bytes([data[vi], data[vi + 1]]) >> 2) as i32 - 128
                        } else {
                            0
                        };
                        (u, v)
                    }
                    _ => {
                        let i = f.p1_off + cy * f.p1_stride + cx * 4;
                        if i + 3 < dlen {
                            (data[i + 1] as i32 - 128, data[i + 3] as i32 - 128)
                        } else {
                            (0, 0)
                        }
                    }
                }
            };
            let sample_y = |px: usize, py: usize| -> u8 {
                match f.pix_fmt {
                    PIX_FMT_NV12 | PIX_FMT_I420 => {
                        let yi = f.p0_off + py * f.p0_stride + px;
                        if yi < dlen { data[yi] } else { 16 }
                    }
                    PIX_FMT_I420P10 => {
                        let yi = f.p0_off + py * f.p0_stride + px * 2;
                        if yi + 1 < dlen {
                            ((u16::from_le_bytes([data[yi], data[yi + 1]]) >> 2).min(255)) as u8
                        } else {
                            16
                        }
                    }
                    _ => {
                        let yi = f.p0_off + py * f.p0_stride + px * 2;
                        if yi + 1 < dlen { data[yi + 1] } else { 16 }
                    }
                }
            };

            for cy in 0..ch {
                let u_row = &mut u_plane[cy * c_stride..(cy + 1) * c_stride];
                let v_row = &mut v_plane[cy * c_stride..(cy + 1) * c_stride];
                for cx in 0..cw {
                    let (cb, cr) = sample_uv(cx, cy);
                    let (u6, v6) = map_yuv_to_bt601_limited_uv(cb, cr, bt709, full_range);
                    u_row[cx] = u6;
                    v_row[cx] = v6;

                    let py0 = cy * 2;
                    let px0 = cx * 2;
                    y_plane[py0 * y_stride + px0] =
                        map_yuv_to_bt601_limited_y(sample_y(px0, py0), cb, cr, bt709, full_range);
                    if px0 + 1 < w {
                        y_plane[py0 * y_stride + px0 + 1] = map_yuv_to_bt601_limited_y(
                            sample_y(px0 + 1, py0),
                            cb,
                            cr,
                            bt709,
                            full_range,
                        );
                    }
                    if py0 + 1 < h {
                        y_plane[(py0 + 1) * y_stride + px0] = map_yuv_to_bt601_limited_y(
                            sample_y(px0, py0 + 1),
                            cb,
                            cr,
                            bt709,
                            full_range,
                        );
                        if px0 + 1 < w {
                            y_plane[(py0 + 1) * y_stride + px0 + 1] = map_yuv_to_bt601_limited_y(
                                sample_y(px0 + 1, py0 + 1),
                                cb,
                                cr,
                                bt709,
                                full_range,
                            );
                        }
                    }
                }
                if c_stride > cw {
                    let eu = u_row[cw - 1];
                    let ev = v_row[cw - 1];
                    u_row[cw..c_stride].fill(eu);
                    v_row[cw..c_stride].fill(ev);
                }
            }
            if y_stride > w {
                for py in 0..h {
                    let row = &mut y_plane[py * y_stride..(py + 1) * y_stride];
                    let edge = row[w - 1];
                    row[w..y_stride].fill(edge);
                }
            }
        }
        PIX_FMT_RGBA | PIX_FMT_BGRA => {
            let is_bgra = f.pix_fmt == PIX_FMT_BGRA;
            let sample_rgb = |px: usize, py: usize| -> (i32, i32, i32) {
                let off = f.p0_off + py * f.p0_stride + px * 4;
                if off + 2 < dlen {
                    if is_bgra {
                        (data[off + 2] as i32, data[off + 1] as i32, data[off] as i32)
                    } else {
                        (data[off] as i32, data[off + 1] as i32, data[off + 2] as i32)
                    }
                } else {
                    (0, 0, 0)
                }
            };
            for py in 0..h {
                let row = &mut y_plane[py * y_stride..(py + 1) * y_stride];
                for px in 0..w {
                    let (r, g, b) = sample_rgb(px, py);
                    row[px] = (((66 * r + 129 * g + 25 * b + 128) >> 8) + 16).clamp(16, 235) as u8;
                }
                if y_stride > w {
                    let edge = row[w - 1];
                    row[w..y_stride].fill(edge);
                }
            }
            for cy in 0..ch {
                let sy0 = (cy * 2).min(h - 1);
                let sy1 = (cy * 2 + 1).min(h - 1);
                let u_row = &mut u_plane[cy * c_stride..(cy + 1) * c_stride];
                let v_row = &mut v_plane[cy * c_stride..(cy + 1) * c_stride];
                for cx in 0..cw {
                    let sx0 = (cx * 2).min(w - 1);
                    let sx1 = (cx * 2 + 1).min(w - 1);
                    let (r00, g00, b00) = sample_rgb(sx0, sy0);
                    let (r10, g10, b10) = sample_rgb(sx1, sy0);
                    let (r01, g01, b01) = sample_rgb(sx0, sy1);
                    let (r11, g11, b11) = sample_rgb(sx1, sy1);
                    let r = (r00 + r10 + r01 + r11 + 2) >> 2;
                    let g = (g00 + g10 + g01 + g11 + 2) >> 2;
                    let b = (b00 + b10 + b01 + b11 + 2) >> 2;
                    u_row[cx] =
                        (((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128).clamp(16, 240) as u8;
                    v_row[cx] =
                        (((112 * r - 94 * g - 18 * b + 128) >> 8) + 128).clamp(16, 240) as u8;
                }
                if c_stride > cw {
                    let eu = u_row[cw - 1];
                    let ev = v_row[cw - 1];
                    u_row[cw..c_stride].fill(eu);
                    v_row[cw..c_stride].fill(ev);
                }
            }
        }
        _ => {}
    }

    for py in h..y_buf_h {
        let (head, tail) = y_plane.split_at_mut(py * y_stride);
        tail[..y_stride].copy_from_slice(&head[(h - 1) * y_stride..h * y_stride]);
    }
    for cy in ch..c_buf_h {
        let (uh, ut) = u_plane.split_at_mut(cy * c_stride);
        ut[..c_stride].copy_from_slice(&uh[(ch - 1) * c_stride..ch * c_stride]);
        let (vh, vt) = v_plane.split_at_mut(cy * c_stride);
        vt[..c_stride].copy_from_slice(&vh[(ch - 1) * c_stride..ch * c_stride]);
    }

    (y_plane, u_plane, v_plane)
}

fn convert_amvy_views_to_bink_yuv420(
    frames: &[AmvyFrameSlice<'_>],
    width: u32,
    height: u32,
) -> Vec<(Vec<u8>, Vec<u8>, Vec<u8>)> {
    if frames.len() <= 1 {
        return frames
            .iter()
            .map(|f| convert_amvy_frame_to_bink_yuv420(f, width, height))
            .collect();
    }
    let pool = amvy_converter_pool();
    if pool.worker_capacity() <= 1 {
        return frames
            .iter()
            .map(|f| convert_amvy_frame_to_bink_yuv420(f, width, height))
            .collect();
    }
    let slots: Vec<Mutex<Option<(Vec<u8>, Vec<u8>, Vec<u8>)>>> =
        (0..frames.len()).map(|_| Mutex::new(None)).collect();
    pool.execute(frames.len(), &|idx| {
        let converted = convert_amvy_frame_to_bink_yuv420(&frames[idx], width, height);
        *slots[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(converted);
    });
    slots
        .into_iter()
        .map(|m| {
            m.into_inner()
                .unwrap_or_else(|e| e.into_inner())
                .expect("AMVY->BinkYUV slot missing")
        })
        .collect()
}

#[cfg(test)]
fn parse_and_decode_amvy_packet(bytes: &[u8]) -> AmeResult<(StreamFramesPacketHeader, Vec<u8>)> {
    let (hdr, views) = parse_amvy_packet_views(bytes)?;
    let frame_bytes = (hdr.width as usize)
        .saturating_mul(hdr.height as usize)
        .saturating_mul(4)
        .max(4);
    let queue = VideoFrameQueue::new(
        hdr.width,
        hdr.height,
        hdr.frame_count.max(1),
        frame_bytes.saturating_mul(views.len().max(1)),
    )?;
    let owned = decode_amvy_views_to_owned_rgba_frames(&views, hdr.width, hdr.height, &queue)?;
    let mut flat = Vec::with_capacity(frame_bytes * owned.len());
    for f in owned {
        flat.extend_from_slice(&f);
        queue.recycle_rgba_buf(f);
    }
    Ok((hdr, flat))
}

struct AsyncIngestTask {
    queue: Arc<VideoFrameQueue>,
    packet: Vec<u8>,
}

struct AsyncIngestHub {
    tx: Option<SyncSender<AsyncIngestTask>>,
    free_packets: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl AsyncIngestHub {
    fn acquire_packet_buf(&self, len: usize) -> Vec<u8> {
        let popped = self
            .free_packets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pop();
        if let Some(mut buf) = popped {
            buf.resize(len, 0);
            buf
        } else {
            vec![0u8; len]
        }
    }

    fn recycle_packet_buf(&self, buf: Vec<u8>) {
        if buf.capacity() == 0 || buf.capacity() > STREAM_INGEST_MAX_BODY_BYTES {
            return;
        }
        let mut pool = self.free_packets.lock().unwrap_or_else(|e| e.into_inner());
        if pool.len() < MAX_INGEST_PACKET_BUFS {
            pool.push(buf);
        }
    }

    fn submit(&self, queue: Arc<VideoFrameQueue>, packet: Vec<u8>) {
        if let Some(ref tx) = self.tx {
            if let Err(err) = tx.send(AsyncIngestTask { queue, packet }) {
                let failed = err.0;
                let res = if failed.queue.is_cancelled_or_closed() {
                    Err(AmeError::Cancelled)
                } else {
                    process_stream_ingest_packet(&failed.queue, &failed.packet)
                };
                self.recycle_packet_buf(failed.packet);
                failed.queue.end_async_ingest(res);
            }
        } else {
            let res = if queue.is_cancelled_or_closed() {
                Err(AmeError::Cancelled)
            } else {
                process_stream_ingest_packet(&queue, &packet)
            };
            self.recycle_packet_buf(packet);
            queue.end_async_ingest(res);
        }
    }
}

static ASYNC_INGEST_HUB: OnceLock<AsyncIngestHub> = OnceLock::new();

fn async_ingest_hub() -> &'static AsyncIngestHub {
    ASYNC_INGEST_HUB.get_or_init(|| {
        let (tx, rx) = mpsc::sync_channel::<AsyncIngestTask>(4);
        let free_packets: Arc<Mutex<Vec<Vec<u8>>>> =
            Arc::new(Mutex::new(Vec::with_capacity(MAX_INGEST_PACKET_BUFS)));
        let pool_ref = Arc::clone(&free_packets);
        let spawned = std::thread::Builder::new()
            .name("ame-video-ingest-worker".to_string())
            .spawn(move || {
                while let Ok(job) = rx.recv() {
                    let res = if job.queue.is_cancelled_or_closed() {
                        Err(AmeError::Cancelled)
                    } else {
                        process_stream_ingest_packet(&job.queue, &job.packet)
                    };
                    if job.packet.capacity() > 0
                        && job.packet.capacity() <= STREAM_INGEST_MAX_BODY_BYTES
                    {
                        let mut pool = pool_ref.lock().unwrap_or_else(|e| e.into_inner());
                        if pool.len() < MAX_INGEST_PACKET_BUFS {
                            pool.push(job.packet);
                        }
                    }
                    job.queue.end_async_ingest(res);
                }
            });
        AsyncIngestHub {
            tx: if spawned.is_ok() { Some(tx) } else { None },
            free_packets,
        }
    })
}

fn process_stream_ingest_packet(queue: &VideoFrameQueue, packet: &[u8]) -> AmeResult<()> {
    if packet.len() >= 4 && &packet[0..4] == STREAM_YUV_MAGIC {
        let (header, views) = parse_amvy_packet_views(packet)?;
        if queue.wants_bink_yuv420() {
            let yuv_batch = convert_amvy_views_to_bink_yuv420(&views, header.width, header.height);
            for (off, (y, u, v)) in yuv_batch.into_iter().enumerate() {
                queue.push_bink_yuv420_frame(
                    header.start_frame_index + off as u32,
                    header.width,
                    header.height,
                    y,
                    u,
                    v,
                )?;
            }
            Ok(())
        } else {
            let rgba_frames = decode_amvy_views_to_owned_rgba_frames(
                &views,
                header.width,
                header.height,
                queue,
            )?;
            if queue.is_cancelled_or_closed() {
                for buf in rgba_frames {
                    queue.recycle_rgba_buf(buf);
                }
                return Err(AmeError::Cancelled);
            }
            queue.push_owned_rgba_frames(header.start_frame_index, rgba_frames)
        }
    } else {
        let (header, payload) = parse_stream_frames_packet(packet)?;
        queue.push_batch(
            header.start_frame_index,
            header.frame_count,
            header.width,
            header.height,
            payload,
        )
    }
}

fn parse_demux_query_params(query: &str) -> (usize, usize) {
    let mut pkt_cap = 128usize;
    let mut byte_cap = 8 * 1024 * 1024usize;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "maxPackets" {
                if let Ok(n) = v.parse::<usize>() {
                    pkt_cap = n.clamp(1, 256);
                }
            } else if k == "maxBytes" {
                if let Ok(n) = v.parse::<usize>() {
                    byte_cap = n.clamp(64 * 1024, 32 * 1024 * 1024);
                }
            }
        }
    }
    (pkt_cap, byte_cap)
}

fn handle_stream_ingest_connection<F, G>(
    stream: TcpStream,
    expected_ingest_path: &str,
    expected_demux_prefix: &str,
    mut lookup_queue: F,
    mut lookup_demux: G,
) where
    F: FnMut(&str) -> Option<Arc<VideoFrameQueue>>,
    G: FnMut(&str) -> Option<Arc<Mutex<VideoDemuxer>>>,
{
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let expected_audio_prefix = expected_ingest_path
        .strip_prefix("/ingest/")
        .map(|tok| format!("/audio/{tok}/"));
    let hub = async_ingest_hub();
    let mut reader = BufReader::with_capacity(STREAM_INGEST_TCP_BUF_BYTES, stream);
    let mut line = String::with_capacity(256);
    let mut body: Vec<u8> = Vec::new();

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let req_line = line.trim_end_matches(['\r', '\n']);
        if req_line.is_empty() {
            continue;
        }
        let mut parts = req_line.split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let path = parts.next().unwrap_or("").to_string();
        let version = parts.next().unwrap_or("HTTP/1.1");
        let mut keep_alive = !version.eq_ignore_ascii_case("HTTP/1.0");
        let mut content_len: usize = 0;
        let mut expect_continue = false;
        let mut header_count = 0usize;
        let mut malformed = false;

        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => {
                    malformed = true;
                    break;
                }
                Ok(_) => {}
            }
            let trimmed = line.trim_end_matches(['\r', '\n']);
            if trimmed.is_empty() {
                break;
            }
            header_count += 1;
            if header_count > 64 || line.len() > 8192 {
                malformed = true;
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let key = k.trim();
                let val = v.trim();
                if key.eq_ignore_ascii_case("content-length") {
                    if let Ok(n) = val.parse::<usize>() {
                        content_len = n;
                    } else {
                        malformed = true;
                        break;
                    }
                } else if key.eq_ignore_ascii_case("connection") {
                    if val.eq_ignore_ascii_case("close") {
                        keep_alive = false;
                    } else if val.eq_ignore_ascii_case("keep-alive") {
                        keep_alive = true;
                    }
                } else if key.eq_ignore_ascii_case("expect")
                    && val.eq_ignore_ascii_case("100-continue")
                {
                    expect_continue = true;
                }
            }
        }

        if malformed {
            let _ = write_http_response(reader.get_mut(), "400 Bad Request", b"bad", false, false);
            break;
        }

        if method.eq_ignore_ascii_case("OPTIONS") {
            if write_http_response(reader.get_mut(), "204 No Content", b"", keep_alive, true)
                .is_err()
                || !keep_alive
            {
                break;
            }
            continue;
        }

        if method.eq_ignore_ascii_case("GET") {
            let (base_path, query) = match path.split_once('?') {
                Some((p, q)) => (p, q),
                None => (path.as_str(), ""),
            };
            let Some(demux_id) = base_path.strip_prefix(expected_demux_prefix) else {
                let _ = write_http_response(reader.get_mut(), "403 Forbidden", b"denied", false, false);
                break;
            };
            let (pkt_cap, byte_cap) = parse_demux_query_params(query);
            let (status, resp_vec) = if let Some(entry) = lookup_demux(demux_id) {
                let mut guard = entry.lock().unwrap_or_else(|e| e.into_inner());
                match guard.read_batch(pkt_cap, byte_cap) {
                    Ok((packets, eof)) => ("200 OK", pack_demux_batch(&packets, eof)),
                    Err(_) => ("500 Internal Server Error", b"demux_err".to_vec()),
                }
            } else {
                ("404 Not Found", b"not_found".to_vec())
            };
            if write_http_response(reader.get_mut(), status, &resp_vec, keep_alive, false).is_err()
                || !keep_alive
            {
                break;
            }
            continue;
        }

        if !method.eq_ignore_ascii_case("POST") {
            let _ = write_http_response(
                reader.get_mut(),
                "405 Method Not Allowed",
                b"method",
                false,
                false,
            );
            break;
        }

        let audio_stage_id = if path == expected_ingest_path {
            None
        } else if let Some(raw_id) = expected_audio_prefix
            .as_deref()
            .and_then(|pfx| path.strip_prefix(pfx))
        {
            if raw_id.is_empty() || raw_id.len() > 256 || raw_id.contains('/') {
                let _ = write_http_response(
                    reader.get_mut(),
                    "400 Bad Request",
                    b"bad_id",
                    false,
                    false,
                );
                break;
            }
            Some(raw_id.to_string())
        } else {
            let _ = write_http_response(reader.get_mut(), "403 Forbidden", b"denied", false, false);
            break;
        };

        let max_body_bytes = if audio_stage_id.is_some() {
            STREAM_AUDIO_MAX_BODY_BYTES
        } else {
            STREAM_INGEST_MAX_BODY_BYTES
        };
        if content_len == 0 || content_len > max_body_bytes {
            let _ = write_http_response(
                reader.get_mut(),
                "413 Payload Too Large",
                b"size",
                false,
                false,
            );
            break;
        }

        if expect_continue {
            if reader
                .get_mut()
                .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")
                .is_err()
            {
                break;
            }
            let _ = reader.get_mut().flush();
        }

        if let Some(stage_id) = audio_stage_id {
            let mut wav_buf = vec![0u8; content_len];
            if reader.read_exact(&mut wav_buf).is_err() {
                break;
            }
            stage_loopback_audio_wav(stage_id, wav_buf);
            if write_http_response(reader.get_mut(), "200 OK", b"ok", keep_alive, false).is_err()
                || !keep_alive
            {
                break;
            }
            continue;
        }

        if body.capacity() == 0 {
            body = hub.acquire_packet_buf(content_len);
        } else {
            body.resize(content_len, 0);
        }
        if reader.read_exact(&mut body).is_err() {
            break;
        }

        let parsed_hdr = if body.len() >= 4 && &body[0..4] == STREAM_YUV_MAGIC {
            parse_amvy_packet_views(&body).map(|(hdr, _)| hdr)
        } else {
            parse_stream_frames_packet(&body).map(|(hdr, _)| hdr)
        };

        let (status, resp_body) = match parsed_hdr {
            Ok(header) => {
                if let Some(queue) = lookup_queue(&header.job_id) {
                    match queue.begin_async_ingest(
                        header.start_frame_index,
                        header.frame_count,
                        header.width,
                        header.height,
                    ) {
                        Ok(()) => {
                            let queue_chk = Arc::clone(&queue);
                            let packet_to_send = std::mem::take(&mut body);
                            hub.submit(queue, packet_to_send);
                            if queue_chk.is_cancelled_or_closed() {
                                ("410 Gone", b"cancelled".as_slice())
                            } else {
                                ("200 OK", b"ok".as_slice())
                            }
                        }
                        Err(AmeError::Cancelled) => ("410 Gone", b"cancelled".as_slice()),
                        Err(_) => ("400 Bad Request", b"push_err".as_slice()),
                    }
                } else {
                    ("410 Gone", b"closed".as_slice())
                }
            }
            Err(_) => ("400 Bad Request", b"packet_err".as_slice()),
        };

        if write_http_response(reader.get_mut(), status, resp_body, keep_alive, false).is_err()
            || !keep_alive
        {
            break;
        }
    }
    if body.capacity() > 0 {
        hub.recycle_packet_buf(body);
    }
}

fn ensure_loopback_stream_server(app: &AppHandle) -> Option<&'static LoopbackStreamIngest> {
    let srv = STREAM_INGEST_SERVER.get_or_init(|| {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Failed to bind loopback ingest socket: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Failed to inspect loopback ingest addr: {e}"))?
            .port();
        let token = generate_ingest_token();
        let expected_ingest = format!("/ingest/{token}");
        let expected_demux = format!("/demux/{token}/");
        let app_clone = app.clone();

        std::thread::Builder::new()
            .name("ame-video-ingest".to_string())
            .spawn(move || {
                for incoming in listener.incoming() {
                    let Ok(stream) = incoming else {
                        continue;
                    };
                    let ingest_ref = expected_ingest.clone();
                    let demux_ref = expected_demux.clone();
                    let app_conn = app_clone.clone();
                    let _ = std::thread::Builder::new()
                        .name("ame-video-ingest-conn".to_string())
                        .spawn(move || {
                            handle_stream_ingest_connection(
                                stream,
                                &ingest_ref,
                                &demux_ref,
                                |job_id| app_conn.state::<AppState>().get_video_stream_queue(job_id),
                                |demux_id| {
                                    app_conn.state::<AppState>().get_video_demux_session(demux_id)
                                },
                            );
                        });
                }
            })
            .map_err(|e| format!("Failed to spawn loopback ingest thread: {e}"))?;

        Ok(LoopbackStreamIngest { port, token })
    });

    srv.as_ref().ok()
}

/// Ensures the per-process loopback HTTP/1.1 binary frame ingest listener is running and returns
/// its authenticated local upload URL (`http://127.0.0.1:<port>/ingest/<token>`).
/// Bypasses WebView2/Wry's 1 KiB COM `IStream::Read` IPC loop on Windows for >2 GB/s streaming.
fn ensure_stream_ingest_upload_url(app: &AppHandle) -> Option<String> {
    let info = ensure_loopback_stream_server(app)?;
    Some(format!("http://127.0.0.1:{}/ingest/{}", info.port, info.token))
}

fn ensure_stream_demux_url(app: &AppHandle, demux_id: &str) -> Option<String> {
    let info = ensure_loopback_stream_server(app)?;
    Some(format!(
        "http://127.0.0.1:{}/demux/{}/{}",
        info.port, info.token, demux_id
    ))
}

/// Seek-aware writer wrapper that tracks the high-water byte length written so far in an `AtomicU64`
/// without double-counting in-place header patches after seeking back to offset 0.
struct CountingWriter<W> {
    inner: W,
    written: Arc<AtomicU64>,
    pos: u64,
    max_len: u64,
}

impl<W> CountingWriter<W> {
    fn new(inner: W, written: Arc<AtomicU64>) -> Self {
        Self {
            inner,
            written,
            pos: 0,
            max_len: 0,
        }
    }

    fn into_inner(self) -> W {
        self.inner
    }
}

impl<W: Write> Write for CountingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.pos = self.pos.saturating_add(n as u64);
        if self.pos > self.max_len {
            self.max_len = self.pos;
            self.written.store(self.max_len, Ordering::Relaxed);
        }
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

impl<W: Seek> Seek for CountingWriter<W> {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        let new_pos = self.inner.seek(pos)?;
        self.pos = new_pos;
        if self.pos > self.max_len {
            self.max_len = self.pos;
            self.written.store(self.max_len, Ordering::Relaxed);
        }
        Ok(new_pos)
    }
}

/// Smoothed 10-second sliding-window frame-rate estimator for live conversion throughput (`fps`).
/// Guarantees a stable window span even on bursty group-based encoders (e.g., 20-frame VQA groups
/// or multi-GOP Bink batches) so the UI readout never oscillates wildly between bursts.
struct FpsMeter {
    started: Instant,
    samples: VecDeque<(Instant, u32)>,
    smoothed_fps: Option<f64>,
}

impl FpsMeter {
    fn new(started: Instant) -> Self {
        let mut samples = VecDeque::with_capacity(128);
        samples.push_back((started, 0));
        Self {
            started,
            samples,
            smoothed_fps: None,
        }
    }

    fn record(&mut self, now: Instant, frame: u32) -> Option<f32> {
        if frame == 0 {
            return None;
        }
        if self.samples.back().map_or(true, |&(_, last_f)| frame > last_f) {
            self.samples.push_back((now, frame));
        }

        // Only advance the window tail while keeping at least a full 10-second span intact.
        let window = Duration::from_secs(10);
        while self.samples.len() > 2 {
            if let Some(&(second_t, _)) = self.samples.get(1) {
                if now.duration_since(second_t) >= window {
                    self.samples.pop_front();
                    continue;
                }
            }
            break;
        }

        let total_dt = now.duration_since(self.started).as_secs_f64();
        let raw_fps = if total_dt >= 10.0 && self.samples.len() >= 2 {
            let &(t0, f0) = self.samples.front().unwrap();
            let dt = now.duration_since(t0).as_secs_f64();
            let df = frame.saturating_sub(f0) as f64;
            if dt >= 3.0 && df > 0.0 {
                Some(df / dt)
            } else if total_dt >= 0.25 {
                Some(frame as f64 / total_dt)
            } else {
                None
            }
        } else if total_dt >= 0.25 {
            Some(frame as f64 / total_dt)
        } else {
            None
        };

        let raw = raw_fps.filter(|v| v.is_finite() && *v >= 0.05)?;
        let next = match self.smoothed_fps {
            Some(prev) => prev * 0.72 + raw * 0.28,
            None => raw,
        };
        self.smoothed_fps = Some(next);
        Some(((next * 10.0).round() as f32) / 10.0)
    }
}

/// Throttled miniature JPEG thumbnail capture shared between frame fetcher and progress emitter.
struct LiveThumbCapture {
    last_capture: Mutex<Option<Instant>>,
    latest: Mutex<Option<String>>,
    interval: Duration,
}

impl LiveThumbCapture {
    fn new() -> Self {
        Self {
            last_capture: Mutex::new(None),
            latest: Mutex::new(None),
            interval: Duration::from_millis(LIVE_THUMB_INTERVAL_MS),
        }
    }

    fn maybe_capture(&self, rgba: &[u8], width: u32, height: u32) -> Option<String> {
        let should_capture = {
            let mut last = self.last_capture.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            if last.map_or(true, |prev| now.duration_since(prev) >= self.interval) {
                *last = Some(now);
                true
            } else {
                false
            }
        };
        if !should_capture {
            return None;
        }
        let data_url =
            encode_rgba_preview_jpeg_data_url(rgba, width, height, LIVE_THUMB_MAX_W, LIVE_THUMB_MAX_H)?;
        let mut slot = self.latest.lock().unwrap_or_else(|e| e.into_inner());
        *slot = Some(data_url.clone());
        Some(data_url)
    }

    fn maybe_capture_bink_yuv420(
        &self,
        y: &[u8],
        u: &[u8],
        v: &[u8],
        width: u32,
        height: u32,
    ) -> Option<String> {
        let should_capture = {
            let mut last = self.last_capture.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            if last.map_or(true, |prev| now.duration_since(prev) >= self.interval) {
                *last = Some(now);
                true
            } else {
                false
            }
        };
        if !should_capture {
            return None;
        }
        let data_url = encode_bink_yuv420_preview_jpeg_data_url(
            y,
            u,
            v,
            width,
            height,
            LIVE_THUMB_MAX_W,
            LIVE_THUMB_MAX_H,
        )?;
        let mut slot = self.latest.lock().unwrap_or_else(|e| e.into_inner());
        *slot = Some(data_url.clone());
        Some(data_url)
    }

    fn take_latest(&self) -> Option<String> {
        self.latest
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }
}

struct TempFileGuard {
    path: PathBuf,
    active: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, active: true }
    }

    fn disarm(&mut self) {
        self.active = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.active {
            let _ = fs::remove_file(&self.path);
        }
    }
}

struct TempDirGuard {
    dir: PathBuf,
    active: bool,
}

impl TempDirGuard {
    fn new(dir: PathBuf) -> Self {
        Self { dir, active: true }
    }

    fn disarm(&mut self) {
        self.active = false;
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        if self.active {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }
}

struct StreamConsumerGuard {
    job_id: String,
    queue: Arc<VideoFrameQueue>,
    app: AppHandle,
}

impl Drop for StreamConsumerGuard {
    fn drop(&mut self) {
        self.queue.close_consumer();
        let state = self.app.state::<AppState>();
        state.remove_video_stream_queue(&self.job_id);
    }
}

struct StagingDirGuard {
    dir: PathBuf,
    app: Option<AppHandle>,
}

impl Drop for StagingDirGuard {
    fn drop(&mut self) {
        if let Some(ref app) = self.app {
            let state = app.state::<AppState>();
            state.unregister_video_staging_dir(&self.dir);
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenVideoSessionResponse {
    pub session_id: String,
    pub info: VideoInfo,
    pub stream_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upload_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitles: Option<VideoSubtitleTrack>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartVideoJobResponse {
    pub job_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recommended_window_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available_ram_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upload_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenVideoDemuxResponse {
    pub demux_id: String,
    #[serde(flatten)]
    pub info: DemuxTrackInfo,
    pub source_size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available_ram_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub demux_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoConvertPreflightInfo {
    pub dest_free_bytes: Option<u64>,
    pub dest_is_mix: bool,
    pub dest_mix_size_bytes: u64,
    pub dest_path_display: String,
    pub source_total_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoJobProgressEvent {
    pub job_id: String,
    pub file_index: usize,
    pub file_count: usize,
    pub file_name: String,
    pub frame: u32,
    pub total_frames: u32,
    pub phase: String,
    pub percent: f32,
    pub eta_secs: Option<f64>,
    pub encode_fps: Option<f32>,
    pub output_bytes: Option<u64>,
    pub preview_data_url: Option<String>,
    pub status: String,
    pub created_names: Vec<String>,
    pub failed: Vec<String>,
    pub error: Option<String>,
}

pub(crate) fn build_stream_url(token: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        format!("http://amemedia.localhost/{}", token)
    }
    #[cfg(not(target_os = "windows"))]
    {
        format!("amemedia://localhost/{}", token)
    }
}

fn mime_type_for_video_name(name: &str) -> &'static str {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("mp4" | "m4v" | "mov") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("avi") => "video/x-msvideo",
        Some("wav") => "audio/wav",
        Some("mp3") => "audio/mpeg",
        Some("ogg") => "audio/ogg",
        Some("flac") => "audio/flac",
        _ => "application/octet-stream",
    }
}

fn is_html5_container(name: &str, head: &[u8]) -> bool {
    if head.len() >= 12 && &head[4..8] == b"ftyp" {
        return true;
    }
    if head.len() >= 4 && head[0..4] == [0x1A, 0x45, 0xDF, 0xA3] {
        return true;
    }
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    matches!(ext.as_deref(), Some("mp4" | "m4v" | "mov" | "webm" | "mkv"))
}

fn read_up_to(file: &mut File, abs_offset: u64, to_read: usize) -> AmeResult<Vec<u8>> {
    file.seek(SeekFrom::Start(abs_offset))?;
    let mut buf = vec![0u8; to_read];
    let mut filled = 0usize;
    while filled < to_read {
        let n = file.read(&mut buf[filled..])?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buf.truncate(filled);
    Ok(buf)
}

fn build_video_byte_source(target: &MediaTarget) -> AmeResult<VideoByteSource> {
    match target {
        MediaTarget::Disk { path } => {
            let p = Path::new(path);
            let meta = fs::metadata(p).map_err(|e| {
                if e.kind() == ErrorKind::NotFound {
                    AmeError::NotFound(format!("File not found: {path}"))
                } else {
                    AmeError::Io(e.to_string())
                }
            })?;
            if !meta.is_file() {
                return Err(AmeError::InvalidPath(format!(
                    "Target is not a regular file: {path}"
                )));
            }
            Ok(VideoByteSource::FileSlice {
                path: p.to_path_buf(),
                base_offset: 0,
                len: meta.len(),
            })
        }
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            entry_id,
            ..
        } => {
            let root = Path::new(root_path);
            let (abs_offset, total) = read_mix_entry_slice_info(root, nested_chain, *entry_id)?;
            Ok(VideoByteSource::FileSlice {
                path: root.to_path_buf(),
                base_offset: abs_offset,
                len: total,
            })
        }
        MediaTarget::BagEntry { .. } => Err(AmeError::UnsupportedFormat(
            "Audio bank (.bag) entries do not contain video streams.".to_string(),
        )),
        MediaTarget::BuiltinPalette { .. } => Err(AmeError::UnsupportedFormat(
            "Built-in palettes do not contain video streams.".to_string(),
        )),
    }
}

fn read_target_head_and_size(target: &MediaTarget, max_head: usize) -> AmeResult<(Vec<u8>, u64)> {
    match target {
        MediaTarget::Disk { path } => {
            let p = Path::new(path);
            let meta = fs::metadata(p).map_err(|e| {
                if e.kind() == ErrorKind::NotFound {
                    AmeError::NotFound(format!("File not found: {path}"))
                } else {
                    AmeError::Io(e.to_string())
                }
            })?;
            if !meta.is_file() {
                return Err(AmeError::InvalidPath(format!(
                    "Target is not a regular file: {path}"
                )));
            }
            let total = meta.len();
            let to_read = (total as usize).min(max_head);
            let mut f = File::open(p)?;
            let head = read_up_to(&mut f, 0, to_read)?;
            Ok((head, total))
        }
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            entry_id,
            ..
        } => {
            let root = Path::new(root_path);
            let (abs_offset, total) = read_mix_entry_slice_info(root, nested_chain, *entry_id)?;
            let to_read = (total as usize).min(max_head);
            let mut f = File::open(root)?;
            let head = read_up_to(&mut f, abs_offset, to_read)?;
            Ok((head, total))
        }
        MediaTarget::BagEntry { .. } => Err(AmeError::UnsupportedFormat(
            "Audio bank (.bag) entries do not contain video streams.".to_string(),
        )),
        MediaTarget::BuiltinPalette { .. } => Err(AmeError::UnsupportedFormat(
            "Built-in palettes do not contain video streams.".to_string(),
        )),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ParsedRange {
    Bounds(u64, u64),
    Unsatisfiable,
}

/// Parses a single HTTP `Range: bytes=...` header, capping open-ended chunks at `max_chunk`.
fn parse_http_byte_range(header_val: &str, total_size: u64, max_chunk: u64) -> Option<ParsedRange> {
    let trimmed = header_val.trim();
    let rest = trimmed.strip_prefix("bytes=")?;
    // Use the first byte range spec if comma-separated.
    let first = rest.split(',').next()?.trim();
    let (start_str, end_str) = first.split_once('-')?;

    if total_size == 0 {
        return Some(ParsedRange::Unsatisfiable);
    }

    if start_str.is_empty() {
        // Suffix byte range: bytes=-N
        let suffix: u64 = end_str.trim().parse().ok()?;
        if suffix == 0 {
            return Some(ParsedRange::Unsatisfiable);
        }
        let start = total_size.saturating_sub(suffix);
        let end = (total_size - 1).min(start.saturating_add(max_chunk.saturating_sub(1)));
        return Some(ParsedRange::Bounds(start, end));
    }

    let start: u64 = start_str.trim().parse().ok()?;
    if start >= total_size {
        return Some(ParsedRange::Unsatisfiable);
    }

    let end = if end_str.trim().is_empty() {
        let cap_end = start.saturating_add(max_chunk.saturating_sub(1));
        cap_end.min(total_size - 1)
    } else {
        let req_end: u64 = end_str.trim().parse().ok()?;
        if req_end < start {
            return Some(ParsedRange::Unsatisfiable);
        }
        let capped = req_end.min(total_size - 1);
        let max_allowed = start.saturating_add(max_chunk.saturating_sub(1));
        capped.min(max_allowed)
    };

    Some(ParsedRange::Bounds(start, end))
}

fn empty_response(status: StatusCode, msg: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .body(msg.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// Custom Tauri URI scheme handler for `amemedia://localhost/<token>` / `http://amemedia.localhost/<token>`.
/// Streams Disk files and MIX entries directly via HTTP `Range` (`206 Partial Content`) with zero full-file RAM buffering.
pub fn handle_amemedia_request(app: &AppHandle, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    if req.method() == Method::OPTIONS {
        return Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range, Content-Type")
            .header(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                "Content-Range, Content-Length, Accept-Ranges",
            )
            .header("Cross-Origin-Resource-Policy", "cross-origin")
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    let token = req
        .uri()
        .path()
        .trim_start_matches('/')
        .split('/')
        .next()
        .unwrap_or("")
        .trim();

    if token.is_empty() {
        return empty_response(StatusCode::NOT_FOUND, "Missing media stream token.");
    }

    let state = app.state::<AppState>();
    let Some(target) = state.get_media_stream_target(token) else {
        return empty_response(StatusCode::NOT_FOUND, "Media stream token expired or unknown.");
    };

    let mime = mime_type_for_video_name(&target.display_name());
    let opened: AmeResult<(File, u64, u64)> = match &target {
        MediaTarget::Disk { path } => (|| {
            let p = Path::new(path);
            let f = File::open(p)?;
            let total = f.metadata()?.len();
            Ok((f, 0u64, total))
        })(),
        MediaTarget::MixEntry {
            root_path,
            nested_chain,
            entry_id,
            ..
        } => (|| {
            let root = Path::new(root_path);
            let (abs_offset, total) = read_mix_entry_slice_info(root, nested_chain, *entry_id)?;
            let f = File::open(root)?;
            Ok((f, abs_offset, total))
        })(),
        MediaTarget::BagEntry { .. } => {
            return empty_response(StatusCode::BAD_REQUEST, "BAG entries are not streamable video.");
        }
        MediaTarget::BuiltinPalette { .. } => {
            return empty_response(
                StatusCode::BAD_REQUEST,
                "Built-in palettes are not streamable video.",
            );
        }
    };

    let (mut file, base_offset, total_size) = match opened {
        Ok(v) => v,
        Err(e) => return empty_response(StatusCode::NOT_FOUND, &e.to_string()),
    };

    let is_head = req.method() == Method::HEAD;
    let range_header = req
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok());

    if let Some(raw_range) = range_header {
        match parse_http_byte_range(raw_range, total_size, STREAM_MAX_CHUNK_BYTES) {
            Some(ParsedRange::Unsatisfiable) => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{}", total_size))
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .header("Cross-Origin-Resource-Policy", "cross-origin")
                    .body(Vec::new())
                    .unwrap_or_else(|_| Response::new(Vec::new()));
            }
            Some(ParsedRange::Bounds(start, end)) => {
                let len = (end - start + 1) as usize;
                let body = if is_head {
                    Vec::new()
                } else {
                    match base_offset
                        .checked_add(start)
                        .ok_or_else(|| AmeError::Io("Stream offset overflow".into()))
                        .and_then(|pos| read_up_to(&mut file, pos, len))
                    {
                        Ok(b) => b,
                        Err(e) => {
                            return empty_response(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                &e.to_string(),
                            );
                        }
                    }
                };
                let actual_end = if body.is_empty() {
                    end
                } else {
                    start + (body.len() as u64) - 1
                };
                let content_len = if is_head { len } else { body.len() };
                return Response::builder()
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header(header::CONTENT_TYPE, mime)
                    .header(header::ACCEPT_RANGES, "bytes")
                    .header(
                        header::CONTENT_RANGE,
                        format!("bytes {}-{}/{}", start, actual_end, total_size),
                    )
                    .header(header::CONTENT_LENGTH, content_len.to_string())
                    .header(header::CACHE_CONTROL, "no-store")
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .header(
                        header::ACCESS_CONTROL_EXPOSE_HEADERS,
                        "Content-Range, Content-Length, Accept-Ranges",
                    )
                    .header("Cross-Origin-Resource-Policy", "cross-origin")
                    .body(body)
                    .unwrap_or_else(|_| Response::new(Vec::new()));
            }
            None => {}
        }
    }

    // No valid Range header: serve HEAD cleanly, or initial chunk / full body.
    if is_head {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, total_size.to_string())
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                "Content-Range, Content-Length, Accept-Ranges",
            )
            .header("Cross-Origin-Resource-Policy", "cross-origin")
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    if total_size > STREAM_MAX_CHUNK_BYTES {
        let len = STREAM_MAX_CHUNK_BYTES as usize;
        let body = match read_up_to(&mut file, base_offset, len) {
            Ok(b) => b,
            Err(e) => return empty_response(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
        };
        let actual_end = body.len().saturating_sub(1) as u64;
        return Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, mime)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(
                header::CONTENT_RANGE,
                format!("bytes 0-{}/{}", actual_end, total_size),
            )
            .header(header::CONTENT_LENGTH, body.len().to_string())
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                "Content-Range, Content-Length, Accept-Ranges",
            )
            .header("Cross-Origin-Resource-Policy", "cross-origin")
            .body(body)
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    let body = match read_up_to(&mut file, base_offset, total_size as usize) {
        Ok(b) => b,
        Err(e) => return empty_response(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, body.len().to_string())
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "Content-Range, Content-Length, Accept-Ranges",
        )
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[tauri::command]
pub async fn inspect_video(target: MediaTarget) -> AmeResult<VideoInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = target.display_name();
        let (head, total_size) = read_target_head_and_size(&target, HTML5_HEAD_PROBE_BYTES)?;
        inspect_video_header(&name, &head, total_size)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn open_video_session(
    app: AppHandle,
    target: MediaTarget,
    include_subtitles: Option<bool>,
) -> AmeResult<OpenVideoSessionResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let name = target.display_name();
        let (head, total_size) = read_target_head_and_size(&target, HTML5_HEAD_PROBE_BYTES)?;
        let subtitles = if include_subtitles.unwrap_or(true) {
            resolve_video_subtitles(&target, &name)
        } else {
            None
        };

        if is_html5_container(&name, &head) {
            let info = inspect_video_header(&name, &head, total_size)?;
            let token = state.register_media_stream_token(target);
            let url = build_stream_url(&token);
            let upload_url = ensure_stream_ingest_upload_url(&app);
            return Ok(OpenVideoSessionResponse {
                session_id: token,
                info,
                stream_url: Some(url),
                upload_url,
                subtitles,
            });
        }

        let source = build_video_byte_source(&target)?;
        let decoder = VideoSessionDecoder::open_source(source, &name)?;
        let info = decoder.info().clone();
        let session_id = state.insert_video_session(decoder);
        Ok(OpenVideoSessionResponse {
            session_id,
            info,
            stream_url: None,
            upload_url: None,
            subtitles,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn close_video_session(app: AppHandle, session_id: String) -> AmeResult<()> {
    let state = app.state::<AppState>();
    state.remove_video_session(&session_id);
    Ok(())
}

#[tauri::command]
pub async fn load_video_subtitles_from_target(
    subtitle_target: MediaTarget,
    movie_name: String,
    override_movie_key: Option<String>,
) -> AmeResult<ManualSubtitleLoadResult> {
    tauri::async_runtime::spawn_blocking(move || {
        load_subtitles_from_target_core(&subtitle_target, &movie_name, override_movie_key.as_deref())
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub fn pick_video_subtitle_file(default_dir: Option<String>) -> AmeResult<Option<String>> {
    let mut dialog = rfd::FileDialog::new()
        .set_title("Select Subtitle File")
        .add_filter("Subtitle Text Files (*.txt)", &["txt"])
        .add_filter("All Files", &["*"]);

    if let Some(ref d) = default_dir {
        let p = Path::new(d);
        if p.is_dir() {
            dialog = dialog.set_directory(p);
        }
    }

    Ok(dialog
        .pick_file()
        .map(|p| strip_verbatim_prefix(&p).to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn decode_video_frame(
    app: AppHandle,
    session_id: String,
    frame_index: u32,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let decoder_arc = state.get_video_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("Video session '{}' not found or expired.", session_id))
        })?;
        let mut decoder = decoder_arc.lock().unwrap_or_else(|e| e.into_inner());
        let width = decoder.info().width;
        let height = decoder.info().height;
        let rgba = decoder.decode_frame_rgba(frame_index as usize)?;

        let mut payload = Vec::with_capacity(16 + rgba.len());
        payload.extend_from_slice(&width.to_le_bytes());
        payload.extend_from_slice(&height.to_le_bytes());
        payload.extend_from_slice(&frame_index.to_le_bytes());
        payload.extend_from_slice(&0u32.to_le_bytes());
        payload.extend_from_slice(&rgba);
        Ok(IpcResponse::new(payload))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn decode_video_audio_wav(
    app: AppHandle,
    session_id: String,
    track_index: Option<usize>,
) -> AmeResult<IpcResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let decoder_arc = state.get_video_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("Video session '{}' not found or expired.", session_id))
        })?;
        let decoder = decoder_arc.lock().unwrap_or_else(|e| e.into_inner());
        let audio_opt = decoder.extract_audio_pcm(track_index.unwrap_or(0))?;
        match audio_opt {
            Some(audio) if !audio.samples_i16.is_empty() => {
                let wav = encode_wav_pcm16(&audio.samples_i16, audio.sample_rate, audio.channels);
                Ok(IpcResponse::new(wav))
            }
            _ => Ok(IpcResponse::new(Vec::new())),
        }
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub async fn save_video_frame_png(
    app: AppHandle,
    session_id: String,
    frame_index: u32,
    dest: MediaSaveDest,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<MediaSaveResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let decoder_arc = state.get_video_session(&session_id).ok_or_else(|| {
            AmeError::NotFound(format!("Video session '{}' not found or expired.", session_id))
        })?;
        let (width, height, rgba) = {
            let mut decoder = decoder_arc.lock().unwrap_or_else(|e| e.into_inner());
            let w = decoder.info().width;
            let h = decoder.info().height;
            let buf = decoder.decode_frame_rgba(frame_index as usize)?;
            (w, h, buf)
        };
        let png_bytes = encode_rgba_to_png(&rgba, width, height)?;
        save_media_bytes(
            &state,
            &png_bytes,
            dest,
            expected_dest_generation,
            source_pane_id.as_deref(),
            "videoFrameSaved",
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

fn output_ext_for_video(format: VideoOutputFormat) -> &'static str {
    match format {
        VideoOutputFormat::VqaHiColor | VideoOutputFormat::Vqa8Bit => "vqa",
        VideoOutputFormat::Bink1 => "bik",
        VideoOutputFormat::AviMjpeg => "avi",
        VideoOutputFormat::PngSequence => "png",
    }
}

fn strip_file_stem(raw_name: &str) -> String {
    let clean = sanitize_extract_filename(raw_name);
    let stem = match clean.rfind('.') {
        Some(idx) if idx > 0 => &clean[..idx],
        _ => clean.as_str(),
    };
    validate_filename(stem).unwrap_or_else(|_| "video".to_string())
}

fn pick_mix_stage_parent(clean_root: &Path) -> PathBuf {
    if let Some(parent) = clean_root.parent() {
        if parent.is_dir() {
            return parent.to_path_buf();
        }
    }
    env::temp_dir()
}

fn create_sibling_or_temp_file(clean_root: &Path, prefix: &str) -> AmeResult<(PathBuf, File)> {
    let seq = VIDEO_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = format!("{}.ame-tmp.{}.{}", prefix, std::process::id(), seq);
    let primary_dir = pick_mix_stage_parent(clean_root);
    let primary_path = primary_dir.join(&file_name);
    match File::create(&primary_path) {
        Ok(f) => Ok((primary_path, f)),
        Err(_) if primary_dir != env::temp_dir() => {
            let fallback_path = env::temp_dir().join(&file_name);
            let f = File::create(&fallback_path)?;
            Ok((fallback_path, f))
        }
        Err(e) => Err(e.into()),
    }
}

fn create_sibling_or_temp_dir(clean_root: &Path, prefix: &str) -> AmeResult<PathBuf> {
    let seq = VIDEO_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir_name = format!("{}.ame-tmp.{}.{}", prefix, std::process::id(), seq);
    let primary_dir = pick_mix_stage_parent(clean_root);
    let primary_path = primary_dir.join(&dir_name);
    match fs::create_dir_all(&primary_path) {
        Ok(()) => Ok(primary_path),
        Err(_) if primary_dir != env::temp_dir() => {
            let fallback_path = env::temp_dir().join(&dir_name);
            fs::create_dir_all(&fallback_path)?;
            Ok(fallback_path)
        }
        Err(e) => Err(e.into()),
    }
}

fn finalize_atomic_rename(tmp_path: &Path, final_path: &Path, overwrite: bool) -> AmeResult<()> {
    if let Err(_rename_err) = fs::rename(tmp_path, final_path) {
        if overwrite && final_path.exists() {
            let _ = fs::remove_file(final_path);
        }
        fs::rename(tmp_path, final_path)?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn convert_and_save_bink_direct_streaming(
    state: &AppState,
    stem: &str,
    width: u32,
    height: u32,
    fps: f64,
    frame_count: usize,
    get_bink_frame: &mut dyn FnMut(usize) -> AmeResult<BinkFrameInput>,
    src_audio: Option<&DecodedAudio>,
    options: &VideoConvertOptions,
    dest_location: &Location,
    overwrite: bool,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<&str>,
    cancel: &AtomicBool,
    output_bytes: &Arc<AtomicU64>,
    on_progress: &mut dyn FnMut(u32, u32, &str),
    on_writing: &mut dyn FnMut(),
) -> AmeResult<Vec<String>> {
    match dest_location {
        Location::Dir { path } => {
            let dir = Path::new(path);
            if !dir.is_dir() {
                return Err(AmeError::NotFound(path.clone()));
            }
            let clean_dir = canonical_clean_path(dir);
            let dir_key = normalize_root_key(&clean_dir.to_string_lossy());
            let raw_target = format!("{}.bik", stem);
            let valid_name = validate_filename(&raw_target)?;
            let final_name = if !overwrite && clean_dir.join(&valid_name).exists() {
                suggest_disk_suffix_name(&clean_dir, &valid_name, false, &HashSet::new())
            } else {
                valid_name
            };
            let final_path = clean_dir.join(&final_name);
            let seq = VIDEO_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let tmp_path = clean_dir.join(format!(
                "{}.ame-tmp.{}.{}",
                final_name,
                std::process::id(),
                seq
            ));
            let mut tmp_guard = TempFileGuard::new(tmp_path.clone());

            {
                let file = File::create(&tmp_path)?;
                let buf_writer = BufWriter::with_capacity(VIDEO_FILE_BUF_BYTES, file);
                let mut writer = CountingWriter::new(buf_writer, Arc::clone(output_bytes));
                encode_bink1_frames_to_writer(
                    width,
                    height,
                    fps,
                    frame_count,
                    get_bink_frame,
                    src_audio,
                    options,
                    cancel,
                    on_progress,
                    &mut writer,
                )?;
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
                on_writing();
                writer.flush()?;
                let inner = writer
                    .into_inner()
                    .into_inner()
                    .map_err(|e| AmeError::Io(e.to_string()))?;
                inner.sync_all()?;
            }

            state.stamp_internal_write(&dir_key);
            finalize_atomic_rename(&tmp_path, &final_path, overwrite)?;
            tmp_guard.disarm();
            state.bump_and_notify(&dir_key, source_pane_id, "videoConverted");
            Ok(vec![final_name])
        }
        Location::Mix {
            root_path,
            nested_chain,
        } => {
            let raw_root = Path::new(root_path);
            if !raw_root.exists() {
                return Err(AmeError::NotFound(root_path.clone()));
            }
            let clean_root = canonical_clean_path(raw_root);
            let root_key = normalize_root_key(&clean_root.to_string_lossy());
            let target_name = format!("{}.bik", stem);

            let (stage_path, stage_file) = create_sibling_or_temp_file(&clean_root, "ame-vid-out")?;
            let stage_guard = TempFileGuard::new(stage_path.clone());

            {
                let buf_writer = BufWriter::with_capacity(VIDEO_FILE_BUF_BYTES, stage_file);
                let mut writer = CountingWriter::new(buf_writer, Arc::clone(output_bytes));
                encode_bink1_frames_to_writer(
                    width,
                    height,
                    fps,
                    frame_count,
                    get_bink_frame,
                    src_audio,
                    options,
                    cancel,
                    on_progress,
                    &mut writer,
                )?;
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
                writer.flush()?;
                let inner = writer
                    .into_inner()
                    .into_inner()
                    .map_err(|e| AmeError::Io(e.to_string()))?;
                inner.sync_all()?;
            }

            on_writing();
            let lock = state.root_lock(&root_key);
            let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            check_expected_generation(state, &root_key, expected_dest_generation)?;

            stamp_path_and_parent(state, &clean_root);
            let policy = if overwrite {
                ConflictPolicy::Overwrite
            } else {
                ConflictPolicy::KeepBoth
            };
            let res = insert_into_mix(
                &clean_root,
                nested_chain,
                vec![InsertSource::DiskFile {
                    path: stage_path,
                    target_name: target_name.clone(),
                }],
                policy,
                None,
            )?;
            drop(stage_guard);

            if res.status == "swapLocked" {
                if let Some(ref p) = res.pending_temp_path {
                    let _ = fs::remove_file(p);
                }
                return Err(AmeError::Io(res.lock_message.unwrap_or_else(|| {
                    "Target MIX archive is locked by another process.".to_string()
                })));
            }
            if res.status == "ok" && res.transferred > 0 {
                state.bump_and_notify_path(&clean_root, source_pane_id, "videoConverted");
            }
            Ok(if res.created_names.is_empty() {
                vec![target_name]
            } else {
                res.created_names
            })
        }
        Location::Bag { .. } => Err(AmeError::UnsupportedFormat(
            "Video files cannot be saved inside .bag audio banks.".to_string(),
        )),
    }
}

/// Streams encoded video output directly to disk (in the destination folder or a sibling temp
/// file for atomic MIX insertion), avoiding multi-GB in-memory output buffers and `%TEMP%` blowups.
#[allow(clippy::too_many_arguments)]
fn convert_and_save_video_streaming(
    state: &AppState,
    stem: &str,
    src_width: u32,
    src_height: u32,
    src_fps: f64,
    src_frame_count: usize,
    get_src_frame: &mut dyn FnMut(usize) -> AmeResult<Vec<u8>>,
    src_audio: Option<&DecodedAudio>,
    options: &VideoConvertOptions,
    dest_location: &Location,
    overwrite: bool,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<&str>,
    cancel: &AtomicBool,
    output_bytes: &Arc<AtomicU64>,
    on_progress: &mut dyn FnMut(u32, u32, &str),
    on_writing: &mut dyn FnMut(),
) -> AmeResult<Vec<String>> {
    let is_png = options.output_format == VideoOutputFormat::PngSequence;

    match (dest_location, is_png) {
        (Location::Dir { path }, false) => {
            let dir = Path::new(path);
            if !dir.is_dir() {
                return Err(AmeError::NotFound(path.clone()));
            }
            let clean_dir = canonical_clean_path(dir);
            let dir_key = normalize_root_key(&clean_dir.to_string_lossy());
            let raw_target = format!("{}.{}", stem, output_ext_for_video(options.output_format));
            let valid_name = validate_filename(&raw_target)?;
            let final_name = if !overwrite && clean_dir.join(&valid_name).exists() {
                suggest_disk_suffix_name(&clean_dir, &valid_name, false, &HashSet::new())
            } else {
                valid_name
            };
            let final_path = clean_dir.join(&final_name);
            let seq = VIDEO_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let tmp_path = clean_dir.join(format!(
                "{}.ame-tmp.{}.{}",
                final_name,
                std::process::id(),
                seq
            ));
            let mut tmp_guard = TempFileGuard::new(tmp_path.clone());

            {
                let file = File::create(&tmp_path)?;
                let buf_writer = BufWriter::with_capacity(VIDEO_FILE_BUF_BYTES, file);
                let mut writer = CountingWriter::new(buf_writer, Arc::clone(output_bytes));
                let mut sink = VideoOutputSink::SingleFile(&mut writer);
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
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
                on_writing();
                writer.flush()?;
                let inner = writer
                    .into_inner()
                    .into_inner()
                    .map_err(|e| AmeError::Io(e.to_string()))?;
                inner.sync_all()?;
            }

            state.stamp_internal_write(&dir_key);
            finalize_atomic_rename(&tmp_path, &final_path, overwrite)?;
            tmp_guard.disarm();
            state.bump_and_notify(&dir_key, source_pane_id, "videoConverted");
            Ok(vec![final_name])
        }
        (Location::Dir { path }, true) => {
            let dir = Path::new(path);
            if !dir.is_dir() {
                return Err(AmeError::NotFound(path.clone()));
            }
            let clean_dir = canonical_clean_path(dir);
            let dir_key = normalize_root_key(&clean_dir.to_string_lossy());
            let base_folder = format!("{}_frames", stem);
            let folder_name = if !overwrite && clean_dir.join(&base_folder).exists() {
                suggest_disk_suffix_name(&clean_dir, &base_folder, true, &HashSet::new())
            } else {
                base_folder
            };
            let out_dir = clean_dir.join(&folder_name);
            let existed_before = out_dir.exists();
            state.stamp_internal_write(&dir_key);
            fs::create_dir_all(&out_dir)?;
            let mut dir_guard = if !existed_before {
                Some(TempDirGuard::new(out_dir.clone()))
            } else {
                None
            };

            let wav_name = format!("{}_audio.wav", stem);
            {
                let mut on_frame = |fname: String, png_bytes: Vec<u8>| -> AmeResult<()> {
                    let valid = validate_filename(&fname)?;
                    let mut f = File::create(out_dir.join(valid))?;
                    f.write_all(&png_bytes)?;
                    output_bytes.fetch_add(png_bytes.len() as u64, Ordering::Relaxed);
                    Ok(())
                };
                let mut on_audio = |wav_bytes: Vec<u8>| -> AmeResult<()> {
                    let mut f = File::create(out_dir.join(&wav_name))?;
                    f.write_all(&wav_bytes)?;
                    output_bytes.fetch_add(wav_bytes.len() as u64, Ordering::Relaxed);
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

            if cancel.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }
            on_writing();
            if let Some(ref mut g) = dir_guard {
                g.disarm();
            }
            state.bump_and_notify(&dir_key, source_pane_id, "videoConverted");
            Ok(vec![folder_name])
        }
        (
            Location::Mix {
                root_path,
                nested_chain,
            },
            false,
        ) => {
            let raw_root = Path::new(root_path);
            if !raw_root.exists() {
                return Err(AmeError::NotFound(root_path.clone()));
            }
            let clean_root = canonical_clean_path(raw_root);
            let root_key = normalize_root_key(&clean_root.to_string_lossy());
            let target_name = format!("{}.{}", stem, output_ext_for_video(options.output_format));

            let (stage_path, stage_file) = create_sibling_or_temp_file(&clean_root, "ame-vid-out")?;
            let stage_guard = TempFileGuard::new(stage_path.clone());

            {
                let buf_writer = BufWriter::with_capacity(VIDEO_FILE_BUF_BYTES, stage_file);
                let mut writer = CountingWriter::new(buf_writer, Arc::clone(output_bytes));
                let mut sink = VideoOutputSink::SingleFile(&mut writer);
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
                if cancel.load(Ordering::Relaxed) {
                    return Err(AmeError::Cancelled);
                }
                writer.flush()?;
                let inner = writer
                    .into_inner()
                    .into_inner()
                    .map_err(|e| AmeError::Io(e.to_string()))?;
                inner.sync_all()?;
            }

            on_writing();
            let lock = state.root_lock(&root_key);
            let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            check_expected_generation(state, &root_key, expected_dest_generation)?;

            stamp_path_and_parent(state, &clean_root);
            let policy = if overwrite {
                ConflictPolicy::Overwrite
            } else {
                ConflictPolicy::KeepBoth
            };
            let res = insert_into_mix(
                &clean_root,
                nested_chain,
                vec![InsertSource::DiskFile {
                    path: stage_path,
                    target_name: target_name.clone(),
                }],
                policy,
                None,
            )?;
            drop(stage_guard);

            if res.status == "swapLocked" {
                if let Some(ref p) = res.pending_temp_path {
                    let _ = fs::remove_file(p);
                }
                return Err(AmeError::Io(res.lock_message.unwrap_or_else(|| {
                    "Target MIX archive is locked by another process.".to_string()
                })));
            }
            if res.status == "ok" && res.transferred > 0 {
                state.bump_and_notify_path(&clean_root, source_pane_id, "videoConverted");
            }
            Ok(if res.created_names.is_empty() {
                vec![target_name]
            } else {
                res.created_names
            })
        }
        (
            Location::Mix {
                root_path,
                nested_chain,
            },
            true,
        ) => {
            let raw_root = Path::new(root_path);
            if !raw_root.exists() {
                return Err(AmeError::NotFound(root_path.clone()));
            }
            let clean_root = canonical_clean_path(raw_root);
            let root_key = normalize_root_key(&clean_root.to_string_lossy());
            let stage_dir = create_sibling_or_temp_dir(&clean_root, "ame-vid-seq")?;
            let _dir_guard = TempDirGuard::new(stage_dir.clone());

            let mut sources: Vec<InsertSource> = Vec::new();
            let mut audio_source: Option<InsertSource> = None;
            {
                let mut on_frame = |fname: String, png_bytes: Vec<u8>| -> AmeResult<()> {
                    let valid = validate_filename(&fname)?;
                    let file_path = stage_dir.join(&valid);
                    let mut f = File::create(&file_path)?;
                    f.write_all(&png_bytes)?;
                    output_bytes.fetch_add(png_bytes.len() as u64, Ordering::Relaxed);
                    sources.push(InsertSource::DiskFile {
                        path: file_path,
                        target_name: format!("{}_{}", stem, valid),
                    });
                    Ok(())
                };
                let mut on_audio = |wav_bytes: Vec<u8>| -> AmeResult<()> {
                    let wav_name = format!("{}_audio.wav", stem);
                    let file_path = stage_dir.join(&wav_name);
                    let mut f = File::create(&file_path)?;
                    f.write_all(&wav_bytes)?;
                    output_bytes.fetch_add(wav_bytes.len() as u64, Ordering::Relaxed);
                    audio_source = Some(InsertSource::DiskFile {
                        path: file_path,
                        target_name: wav_name,
                    });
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
            if let Some(aud_src) = audio_source {
                sources.push(aud_src);
            }

            if cancel.load(Ordering::Relaxed) {
                return Err(AmeError::Cancelled);
            }

            on_writing();
            let lock = state.root_lock(&root_key);
            let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            check_expected_generation(state, &root_key, expected_dest_generation)?;

            stamp_path_and_parent(state, &clean_root);
            let policy = if overwrite {
                ConflictPolicy::Overwrite
            } else {
                ConflictPolicy::KeepBoth
            };
            let res = insert_into_mix(&clean_root, nested_chain, sources, policy, None)?;

            if res.status == "swapLocked" {
                if let Some(ref p) = res.pending_temp_path {
                    let _ = fs::remove_file(p);
                }
                return Err(AmeError::Io(res.lock_message.unwrap_or_else(|| {
                    "Target MIX archive is locked by another process.".to_string()
                })));
            }
            if res.status == "ok" && res.transferred > 0 {
                state.bump_and_notify_path(&clean_root, source_pane_id, "videoConverted");
            }
            Ok(res.created_names)
        }
        (Location::Bag { .. }, _) => Err(AmeError::UnsupportedFormat(
            "Video files cannot be saved inside .bag audio banks.".to_string(),
        )),
    }
}

fn compute_eta(started: Instant, percent: f32) -> Option<f64> {
    if percent <= 0.0 || percent >= 100.0 {
        return None;
    }
    let elapsed = started.elapsed().as_secs_f64();
    if elapsed < 0.2 || (percent < 0.25 && elapsed < 2.0) {
        return None;
    }
    let remaining = elapsed * ((100.0 - percent as f64) / (percent as f64));
    if remaining.is_finite() && remaining >= 0.0 {
        Some((remaining * 10.0).round() / 10.0)
    } else {
        None
    }
}

fn compute_video_eta(
    started: Instant,
    percent: f32,
    frame: u32,
    total_frames: u32,
    encode_fps: Option<f32>,
    is_single_file: bool,
) -> Option<f64> {
    if is_single_file && total_frames > 0 {
        if frame >= total_frames {
            return Some(0.0);
        }
        let rem_frames = (total_frames - frame) as f64;
        if let Some(fps_f32) = encode_fps {
            let fps = fps_f32 as f64;
            if fps.is_finite() && fps >= 0.05 {
                let remaining = rem_frames / fps;
                if remaining.is_finite() && remaining >= 0.0 {
                    return Some((remaining * 10.0).round() / 10.0);
                }
            }
        }
        if frame > 0 {
            let elapsed = started.elapsed().as_secs_f64();
            if elapsed >= 0.5 {
                let fps = (frame as f64) / elapsed;
                if fps.is_finite() && fps >= 0.05 {
                    let remaining = rem_frames / fps;
                    if remaining.is_finite() && remaining >= 0.0 {
                        return Some((remaining * 10.0).round() / 10.0);
                    }
                }
            }
        }
    }
    compute_eta(started, percent)
}

#[tauri::command]
pub async fn start_video_convert_job(
    app: AppHandle,
    targets: Vec<MediaTarget>,
    options: VideoConvertOptions,
    dest_location: Location,
    overwrite: bool,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<StartVideoJobResponse> {
    if targets.is_empty() {
        return Err(AmeError::InvalidName(
            "No video targets supplied for conversion.".to_string(),
        ));
    }
    if matches!(dest_location, Location::Bag { .. }) {
        return Err(AmeError::UnsupportedFormat(
            "Video files cannot be saved inside .bag audio banks.".to_string(),
        ));
    }

    let state = app.state::<AppState>();
    let (job_id, cancel_flag) = state.register_video_job();
    let job_id_out = job_id.clone();

    std::thread::spawn(move || {
        let started = Instant::now();
        let file_count = targets.len();
        let mut created_names: Vec<String> = Vec::new();
        let mut failed: Vec<String> = Vec::new();
        let mut expected_gen = expected_dest_generation;
        let mut cancelled = false;
        let mut prior_files_bytes: u64 = 0;

        let emit_evt = |evt: VideoJobProgressEvent| {
            let _ = app.emit(EVENT_VIDEO_JOB_PROGRESS, evt);
        };

        for (file_idx, target) in targets.into_iter().enumerate() {
            if cancel_flag.load(Ordering::Relaxed) {
                cancelled = true;
                break;
            }

            let disp = target.display_name();
            let stem = strip_file_stem(&disp);
            let base_pct = (file_idx as f32 / file_count as f32) * 100.0;
            let file_span = 100.0 / file_count as f32;
            let file_bytes = Arc::new(AtomicU64::new(0));
            let thumb_capture = Arc::new(LiveThumbCapture::new());
            let mut fps_meter = FpsMeter::new(Instant::now());

            emit_evt(VideoJobProgressEvent {
                job_id: job_id.clone(),
                file_index: file_idx,
                file_count,
                file_name: disp.clone(),
                frame: 0,
                total_frames: 0,
                phase: "decoding".to_string(),
                percent: base_pct,
                eta_secs: compute_eta(started, base_pct),
                encode_fps: None,
                output_bytes: if prior_files_bytes > 0 { Some(prior_files_bytes) } else { None },
                preview_data_url: None,
                status: "running".to_string(),
                created_names: Vec::new(),
                failed: Vec::new(),
                error: None,
            });
            let mut last_emit = Instant::now();
            let mut last_phase = "decoding".to_string();

            let file_result: AmeResult<Vec<String>> = (|| {
                let source = build_video_byte_source(&target)?;
                let mut decoder = VideoSessionDecoder::open_source(source, &disp)?;
                let info = decoder.info().clone();
                let audio_opt = if options.strip_audio {
                    None
                } else {
                    decoder.extract_audio_pcm(options.audio_track_index.unwrap_or(0))?
                };

                let thumb_for_fetch = Arc::clone(&thumb_capture);
                let mut sent_initial_thumb = false;
                let mut get_frame = |idx: usize| -> AmeResult<Vec<u8>> {
                    let rgba = decoder.decode_frame_rgba(idx)?;
                    if let Some(url) = thumb_for_fetch.maybe_capture(&rgba, info.width, info.height) {
                        if !sent_initial_thumb {
                            sent_initial_thumb = true;
                            let _ = thumb_for_fetch.take_latest();
                            emit_evt(VideoJobProgressEvent {
                                job_id: job_id.clone(),
                                file_index: file_idx,
                                file_count,
                                file_name: disp.clone(),
                                frame: 0,
                                total_frames: info.frame_count,
                                phase: "encoding".to_string(),
                                percent: base_pct,
                                eta_secs: compute_eta(started, base_pct),
                                encode_fps: None,
                                output_bytes: Some(prior_files_bytes.saturating_add(file_bytes.load(Ordering::Relaxed))),
                                preview_data_url: Some(url),
                                status: "running".to_string(),
                                created_names: Vec::new(),
                                failed: Vec::new(),
                                error: None,
                            });
                        }
                    }
                    Ok(rgba)
                };
                let mut on_progress = |frame: u32, total_frames: u32, phase: &str| {
                    let now = Instant::now();
                    let phase_changed = phase != last_phase.as_str();
                    if phase_changed
                        || now.duration_since(last_emit)
                            >= Duration::from_millis(PROGRESS_THROTTLE_MS)
                    {
                        let frac = if total_frames > 0 {
                            (frame as f32 / total_frames as f32).clamp(0.0, 1.0)
                        } else {
                            0.0
                        };
                        let pct = (base_pct + frac * file_span * 0.96).min(99.5);
                        let cur_bytes = prior_files_bytes.saturating_add(file_bytes.load(Ordering::Relaxed));
                        let fps_now = fps_meter.record(now, frame);
                        let eta_now = compute_video_eta(
                            started,
                            pct,
                            frame,
                            total_frames,
                            fps_now,
                            file_count == 1,
                        );
                        emit_evt(VideoJobProgressEvent {
                            job_id: job_id.clone(),
                            file_index: file_idx,
                            file_count,
                            file_name: disp.clone(),
                            frame,
                            total_frames,
                            phase: phase.to_string(),
                            percent: pct,
                            eta_secs: eta_now,
                            encode_fps: fps_now,
                            output_bytes: Some(cur_bytes),
                            preview_data_url: thumb_capture.take_latest(),
                            status: "running".to_string(),
                            created_names: Vec::new(),
                            failed: Vec::new(),
                            error: None,
                        });
                        last_emit = now;
                        last_phase = phase.to_string();
                    }
                };

                let save_pct = (base_pct + file_span * 0.98).min(99.8);
                let mut on_writing = || {
                    let cur_bytes = prior_files_bytes.saturating_add(file_bytes.load(Ordering::Relaxed));
                    emit_evt(VideoJobProgressEvent {
                        job_id: job_id.clone(),
                        file_index: file_idx,
                        file_count,
                        file_name: disp.clone(),
                        frame: info.frame_count,
                        total_frames: info.frame_count,
                        phase: "writing".to_string(),
                        percent: save_pct,
                        eta_secs: compute_eta(started, save_pct),
                        encode_fps: None,
                        output_bytes: Some(cur_bytes),
                        preview_data_url: thumb_capture.take_latest(),
                        status: "running".to_string(),
                        created_names: Vec::new(),
                        failed: Vec::new(),
                        error: None,
                    });
                };

                let state = app.state::<AppState>();
                let saved = convert_and_save_video_streaming(
                    &state,
                    &stem,
                    info.width,
                    info.height,
                    info.fps,
                    info.frame_count as usize,
                    &mut get_frame,
                    audio_opt.as_ref(),
                    &options,
                    &dest_location,
                    overwrite,
                    expected_gen,
                    source_pane_id.as_deref(),
                    &cancel_flag,
                    &file_bytes,
                    &mut on_progress,
                    &mut on_writing,
                )?;
                // Subsequent batch files have already verified initial generation.
                expected_gen = None;
                Ok(saved)
            })();

            match file_result {
                Ok(names) => {
                    prior_files_bytes =
                        prior_files_bytes.saturating_add(file_bytes.load(Ordering::Relaxed));
                    created_names.extend(names);
                }
                Err(AmeError::Cancelled) => {
                    cancelled = true;
                    break;
                }
                Err(err) => {
                    failed.push(format!("{}: {}", disp, err));
                }
            }
        }

        let state = app.state::<AppState>();
        state.finish_video_job(&job_id, &cancel_flag);

        let (status, error) = if cancelled {
            ("cancelled".to_string(), None)
        } else if created_names.is_empty() && !failed.is_empty() {
            ("error".to_string(), Some(failed.join("; ")))
        } else {
            ("done".to_string(), None)
        };

        emit_evt(VideoJobProgressEvent {
            job_id,
            file_index: file_count.saturating_sub(1),
            file_count,
            file_name: String::new(),
            frame: 0,
            total_frames: 0,
            phase: status.clone(),
            percent: if cancelled { 0.0 } else { 100.0 },
            eta_secs: None,
            encode_fps: None,
            output_bytes: if prior_files_bytes > 0 { Some(prior_files_bytes) } else { None },
            preview_data_url: None,
            status,
            created_names,
            failed,
            error,
        });
    });

    Ok(StartVideoJobResponse {
        job_id: job_id_out,
        recommended_window_bytes: None,
        available_ram_bytes: None,
        upload_url: None,
    })
}

fn validate_staging_dir(staging_dir: &str) -> AmeResult<PathBuf> {
    let raw = PathBuf::from(staging_dir);
    if !raw.is_dir() {
        return Err(AmeError::NotFound(format!(
            "Staging directory '{}' not found.",
            staging_dir
        )));
    }
    let clean = canonical_clean_path(&raw);
    let leaf = clean
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    if !leaf.starts_with("ame-vid-stage-") {
        return Err(AmeError::InvalidPath(
            "Invalid video staging directory path.".to_string(),
        ));
    }
    Ok(clean)
}

fn create_video_staging_dir_inner() -> AmeResult<PathBuf> {
    let seq = VIDEO_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = env::temp_dir().join(format!("ame-vid-stage-{}-{}", std::process::id(), seq));
    fs::create_dir_all(&dir)?;
    Ok(canonical_clean_path(&dir))
}

#[tauri::command]
pub fn create_video_staging_dir(app: AppHandle) -> AmeResult<String> {
    let dir = create_video_staging_dir_inner()?;
    let state = app.state::<AppState>();
    state.register_video_staging_dir(&dir);
    Ok(strip_verbatim_prefix(&dir).to_string_lossy().to_string())
}

#[tauri::command]
pub async fn stage_video_frame(
    staging_dir: String,
    frame_index: u32,
    width: u32,
    height: u32,
    rgba_bytes: Vec<u8>,
) -> AmeResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = validate_staging_dir(&staging_dir)?;
        let expected_len = (width as usize)
            .checked_mul(height as usize)
            .and_then(|px| px.checked_mul(4))
            .ok_or_else(|| AmeError::InvalidName("Invalid video frame dimensions.".to_string()))?;

        let raw_rgba = if rgba_bytes.len() >= 8 && &rgba_bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
            let img = image::load_from_memory_with_format(&rgba_bytes, image::ImageFormat::Png)
                .map_err(|e| AmeError::DecodeError(format!("Failed to decode staged PNG: {}", e)))?;
            let buf = img.to_rgba8().into_raw();
            if expected_len > 0 && buf.len() != expected_len {
                return Err(AmeError::DecodeError(format!(
                    "Staged PNG frame dimensions mismatch (got {} bytes, expected {}).",
                    buf.len(),
                    expected_len
                )));
            }
            buf
        } else {
            if rgba_bytes.len() != expected_len {
                return Err(AmeError::DecodeError(format!(
                    "Staged RGBA frame size mismatch (got {} bytes, expected {}).",
                    rgba_bytes.len(),
                    expected_len
                )));
            }
            rgba_bytes
        };

        let frame_path = dir.join(format!("frame_{:06}.rgba", frame_index));
        let mut f = File::create(&frame_path)?;
        f.write_all(&raw_rgba)?;
        Ok(())
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RawStagedFramesHeader {
    staging_dir: String,
    start_frame_index: u32,
    frame_count: u32,
    width: u32,
    height: u32,
}

fn parse_raw_staged_frames_packet(bytes: &[u8]) -> AmeResult<(RawStagedFramesHeader, &[u8])> {
    if bytes.len() < RAW_STAGE_HEADER_LEN {
        return Err(AmeError::DecodeError(
            "Raw staged video frame packet is truncated (missing 24-byte header).".to_string(),
        ));
    }
    if &bytes[0..4] != RAW_STAGE_MAGIC {
        return Err(AmeError::DecodeError(
            "Invalid raw staged video frame magic (expected 'AMVF').".to_string(),
        ));
    }
    let dir_len = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    let start_frame_index = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let frame_count = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
    let width = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);

    if frame_count == 0 || width == 0 || height == 0 {
        return Err(AmeError::DecodeError(format!(
            "Invalid raw staged video frame metadata (frameCount={}, {}x{}).",
            frame_count, width, height
        )));
    }
    let payload_offset = RAW_STAGE_HEADER_LEN
        .checked_add(dir_len)
        .ok_or_else(|| AmeError::DecodeError("Staging directory length overflow.".to_string()))?;
    if bytes.len() < payload_offset {
        return Err(AmeError::DecodeError(
            "Raw staged video frame packet truncated inside staging directory path.".to_string(),
        ));
    }
    let staging_dir = std::str::from_utf8(&bytes[RAW_STAGE_HEADER_LEN..payload_offset])
        .map_err(|_| {
            AmeError::DecodeError("Staging directory path is not valid UTF-8.".to_string())
        })?
        .to_string();

    let expected_payload_len = (frame_count as usize)
        .checked_mul(width as usize)
        .and_then(|v| v.checked_mul(height as usize))
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| {
            AmeError::DecodeError("Raw staged video frame payload size overflow.".to_string())
        })?;
    let payload = &bytes[payload_offset..];
    if payload.len() != expected_payload_len {
        return Err(AmeError::DecodeError(format!(
            "Raw staged video frame payload size mismatch (got {} bytes, expected {}).",
            payload.len(),
            expected_payload_len
        )));
    }

    Ok((
        RawStagedFramesHeader {
            staging_dir,
            start_frame_index,
            frame_count,
            width,
            height,
        },
        payload,
    ))
}

fn write_raw_staged_frames_batch(
    dir: &Path,
    header: &RawStagedFramesHeader,
    rgba_payload: &[u8],
) -> AmeResult<()> {
    let frame_bytes = (header.width as u64)
        .checked_mul(header.height as u64)
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| {
            AmeError::DecodeError("Raw staged frame byte stride overflow.".to_string())
        })?;
    let expected_total = (header.frame_count as u64)
        .checked_mul(frame_bytes)
        .ok_or_else(|| {
            AmeError::DecodeError("Raw staged batch byte length overflow.".to_string())
        })?;
    if rgba_payload.len() as u64 != expected_total {
        return Err(AmeError::DecodeError(format!(
            "Raw staged video frame batch length mismatch (got {} bytes, expected {}).",
            rgba_payload.len(),
            expected_total
        )));
    }
    let byte_offset = (header.start_frame_index as u64)
        .checked_mul(frame_bytes)
        .ok_or_else(|| {
            AmeError::DecodeError("Raw staged frame file offset overflow.".to_string())
        })?;

    let raw_path = dir.join("frames.raw");
    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .open(&raw_path)?;
    file.seek(SeekFrom::Start(byte_offset))?;
    file.write_all(rgba_payload)?;
    Ok(())
}

fn read_staged_frame_from_raw(
    raw_file: &mut File,
    frame_index: usize,
    expected_rgba_len: usize,
) -> AmeResult<Vec<u8>> {
    let offset = (frame_index as u64)
        .checked_mul(expected_rgba_len as u64)
        .ok_or_else(|| {
            AmeError::DecodeError(format!("Staged frame #{} offset overflow.", frame_index))
        })?;
    raw_file.seek(SeekFrom::Start(offset))?;
    let mut data = vec![0u8; expected_rgba_len];
    raw_file.read_exact(&mut data).map_err(|e| {
        if e.kind() == ErrorKind::UnexpectedEof {
            AmeError::DecodeError(format!(
                "Staged raw frame #{} is truncated or missing from frames.raw.",
                frame_index
            ))
        } else {
            AmeError::Io(e.to_string())
        }
    })?;
    Ok(data)
}

#[tauri::command]
pub async fn stage_video_frames_raw(request: tauri::ipc::Request<'_>) -> AmeResult<()> {
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(raw) => raw.as_slice(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err(AmeError::DecodeError(
                "stage_video_frames_raw requires a raw binary InvokeBody::Raw payload.".to_string(),
            ));
        }
    };
    let (header, payload_slice) = parse_raw_staged_frames_packet(bytes)?;
    let payload_owned = payload_slice.to_vec();

    tauri::async_runtime::spawn_blocking(move || {
        let dir = validate_staging_dir(&header.staging_dir)?;
        write_raw_staged_frames_batch(&dir, &header, &payload_owned)
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn start_staged_video_convert_job(
    app: AppHandle,
    staging_dir: String,
    job_name: String,
    width: u32,
    height: u32,
    fps: f64,
    frame_count: u32,
    audio_wav_bytes: Option<Vec<u8>>,
    options: VideoConvertOptions,
    dest_location: Location,
    overwrite: bool,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<StartVideoJobResponse> {
    let dir = validate_staging_dir(&staging_dir)?;
    let state = app.state::<AppState>();
    if matches!(dest_location, Location::Bag { .. }) {
        state.unregister_video_staging_dir(&dir);
        let _ = fs::remove_dir_all(&dir);
        return Err(AmeError::UnsupportedFormat(
            "Video files cannot be saved inside .bag audio banks.".to_string(),
        ));
    }

    let (job_id, cancel_flag) = state.register_video_job();
    let job_id_out = job_id.clone();

    std::thread::spawn(move || {
        let _cleanup_guard = StagingDirGuard {
            dir: dir.clone(),
            app: Some(app.clone()),
        };
        let started = Instant::now();
        let disp = if job_name.trim().is_empty() {
            "video".to_string()
        } else {
            job_name.trim().to_string()
        };
        let stem = strip_file_stem(&disp);
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        let mut last_phase = String::new();

        let emit_evt = |evt: VideoJobProgressEvent| {
            let _ = app.emit(EVENT_VIDEO_JOB_PROGRESS, evt);
        };

        let output_bytes = Arc::new(AtomicU64::new(0));
        let thumb_capture = Arc::new(LiveThumbCapture::new());
        let mut fps_meter = FpsMeter::new(started);

        emit_evt(VideoJobProgressEvent {
            job_id: job_id.clone(),
            file_index: 0,
            file_count: 1,
            file_name: disp.clone(),
            frame: 0,
            total_frames: frame_count,
            phase: "encoding".to_string(),
            percent: 0.0,
            eta_secs: None,
            encode_fps: None,
            output_bytes: Some(0),
            preview_data_url: None,
            status: "running".to_string(),
            created_names: Vec::new(),
            failed: Vec::new(),
            error: None,
        });

        let expected_rgba_len = (width as usize)
            .saturating_mul(height as usize)
            .saturating_mul(4);

        let result: AmeResult<Vec<String>> = (|| {
            let audio_opt = if options.strip_audio {
                None
            } else if let Some(ref wav) = audio_wav_bytes {
                if wav.is_empty() {
                    None
                } else {
                    Some(decode_wav(wav)?)
                }
            } else {
                None
            };

            let raw_frames_path = dir.join("frames.raw");
            let mut raw_frames_file = if raw_frames_path.is_file() {
                Some(File::open(&raw_frames_path)?)
            } else {
                None
            };

            let thumb_for_fetch = Arc::clone(&thumb_capture);
            let mut sent_initial_thumb = false;
            let mut get_frame = |idx: usize| -> AmeResult<Vec<u8>> {
                let data = if let Some(ref mut raw_file) = raw_frames_file {
                    read_staged_frame_from_raw(raw_file, idx, expected_rgba_len)?
                } else {
                    let p = dir.join(format!("frame_{:06}.rgba", idx));
                    let d = fs::read(&p)?;
                    if d.len() != expected_rgba_len {
                        return Err(AmeError::DecodeError(format!(
                            "Staged frame #{} has {} bytes (expected {}).",
                            idx,
                            d.len(),
                            expected_rgba_len
                        )));
                    }
                    d
                };
                if let Some(url) = thumb_for_fetch.maybe_capture(&data, width, height) {
                    if !sent_initial_thumb {
                        sent_initial_thumb = true;
                        let _ = thumb_for_fetch.take_latest();
                        emit_evt(VideoJobProgressEvent {
                            job_id: job_id.clone(),
                            file_index: 0,
                            file_count: 1,
                            file_name: disp.clone(),
                            frame: 0,
                            total_frames: frame_count,
                            phase: "encoding".to_string(),
                            percent: 0.0,
                            eta_secs: None,
                            encode_fps: None,
                            output_bytes: Some(output_bytes.load(Ordering::Relaxed)),
                            preview_data_url: Some(url),
                            status: "running".to_string(),
                            created_names: Vec::new(),
                            failed: Vec::new(),
                            error: None,
                        });
                    }
                }
                Ok(data)
            };

            let mut on_progress = |frame: u32, total_frames: u32, phase: &str| {
                let now = Instant::now();
                let phase_changed = phase != last_phase.as_str();
                if phase_changed
                    || now.duration_since(last_emit) >= Duration::from_millis(PROGRESS_THROTTLE_MS)
                {
                    let pct = if total_frames > 0 {
                        ((frame as f32 / total_frames as f32) * 96.0).clamp(0.0, 99.5)
                    } else {
                        0.0
                    };
                    let fps_now = fps_meter.record(now, frame);
                    let eta_now = compute_video_eta(
                        started,
                        pct,
                        frame,
                        total_frames,
                        fps_now,
                        true,
                    );
                    emit_evt(VideoJobProgressEvent {
                        job_id: job_id.clone(),
                        file_index: 0,
                        file_count: 1,
                        file_name: disp.clone(),
                        frame,
                        total_frames,
                        phase: phase.to_string(),
                        percent: pct,
                        eta_secs: eta_now,
                        encode_fps: fps_now,
                        output_bytes: Some(output_bytes.load(Ordering::Relaxed)),
                        preview_data_url: thumb_capture.take_latest(),
                        status: "running".to_string(),
                        created_names: Vec::new(),
                        failed: Vec::new(),
                        error: None,
                    });
                    last_emit = now;
                    last_phase = phase.to_string();
                }
            };

            let mut on_writing = || {
                emit_evt(VideoJobProgressEvent {
                    job_id: job_id.clone(),
                    file_index: 0,
                    file_count: 1,
                    file_name: disp.clone(),
                    frame: frame_count,
                    total_frames: frame_count,
                    phase: "writing".to_string(),
                    percent: 98.0,
                    eta_secs: compute_eta(started, 98.0),
                    encode_fps: None,
                    output_bytes: Some(output_bytes.load(Ordering::Relaxed)),
                    preview_data_url: thumb_capture.take_latest(),
                    status: "running".to_string(),
                    created_names: Vec::new(),
                    failed: Vec::new(),
                    error: None,
                });
            };

            let state = app.state::<AppState>();
            convert_and_save_video_streaming(
                &state,
                &stem,
                width,
                height,
                fps,
                frame_count as usize,
                &mut get_frame,
                audio_opt.as_ref(),
                &options,
                &dest_location,
                overwrite,
                expected_dest_generation,
                source_pane_id.as_deref(),
                &cancel_flag,
                &output_bytes,
                &mut on_progress,
                &mut on_writing,
            )
        })();

        let state = app.state::<AppState>();
        state.finish_video_job(&job_id, &cancel_flag);
        let final_bytes = output_bytes.load(Ordering::Relaxed);

        match result {
            Ok(created_names) => {
                emit_evt(VideoJobProgressEvent {
                    job_id,
                    file_index: 0,
                    file_count: 1,
                    file_name: disp,
                    frame: frame_count,
                    total_frames: frame_count,
                    phase: "done".to_string(),
                    percent: 100.0,
                    eta_secs: None,
                    encode_fps: None,
                    output_bytes: if final_bytes > 0 { Some(final_bytes) } else { None },
                    preview_data_url: None,
                    status: "done".to_string(),
                    created_names,
                    failed: Vec::new(),
                    error: None,
                });
            }
            Err(AmeError::Cancelled) => {
                emit_evt(VideoJobProgressEvent {
                    job_id,
                    file_index: 0,
                    file_count: 1,
                    file_name: disp,
                    frame: 0,
                    total_frames: frame_count,
                    phase: "cancelled".to_string(),
                    percent: 0.0,
                    eta_secs: None,
                    encode_fps: None,
                    output_bytes: None,
                    preview_data_url: None,
                    status: "cancelled".to_string(),
                    created_names: Vec::new(),
                    failed: Vec::new(),
                    error: None,
                });
            }
            Err(err) => {
                let msg = format!("{}: {}", disp, err);
                emit_evt(VideoJobProgressEvent {
                    job_id,
                    file_index: 0,
                    file_count: 1,
                    file_name: disp,
                    frame: 0,
                    total_frames: frame_count,
                    phase: "error".to_string(),
                    percent: 100.0,
                    eta_secs: None,
                    encode_fps: None,
                    output_bytes: None,
                    preview_data_url: None,
                    status: "error".to_string(),
                    created_names: Vec::new(),
                    failed: vec![msg.clone()],
                    error: Some(msg),
                });
            }
        }
    });

    Ok(StartVideoJobResponse {
        job_id: job_id_out,
        recommended_window_bytes: None,
        available_ram_bytes: None,
        upload_url: None,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StreamFramesPacketHeader {
    job_id: String,
    start_frame_index: u32,
    frame_count: u32,
    width: u32,
    height: u32,
}

fn parse_stream_frames_packet(bytes: &[u8]) -> AmeResult<(StreamFramesPacketHeader, &[u8])> {
    if bytes.len() < RAW_STAGE_HEADER_LEN {
        return Err(AmeError::DecodeError(
            "Streaming video frame packet is truncated (missing 24-byte header).".to_string(),
        ));
    }
    if &bytes[0..4] != STREAM_FRAME_MAGIC {
        return Err(AmeError::DecodeError(
            "Invalid streaming video frame magic (expected 'AMVS').".to_string(),
        ));
    }
    let id_len = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    let start_frame_index = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let frame_count = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
    let width = u32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);

    if frame_count == 0 || width == 0 || height == 0 || id_len == 0 {
        return Err(AmeError::DecodeError(format!(
            "Invalid streaming video frame metadata (idLen={}, frameCount={}, {}x{}).",
            id_len, frame_count, width, height
        )));
    }
    let payload_offset = RAW_STAGE_HEADER_LEN
        .checked_add(id_len)
        .ok_or_else(|| AmeError::DecodeError("Streaming job ID length overflow.".to_string()))?;
    if bytes.len() < payload_offset {
        return Err(AmeError::DecodeError(
            "Streaming video frame packet truncated inside job ID.".to_string(),
        ));
    }
    let job_id = std::str::from_utf8(&bytes[RAW_STAGE_HEADER_LEN..payload_offset])
        .map_err(|_| AmeError::DecodeError("Streaming job ID is not valid UTF-8.".to_string()))?
        .to_string();

    let expected_payload_len = (frame_count as usize)
        .checked_mul(width as usize)
        .and_then(|v| v.checked_mul(height as usize))
        .and_then(|v| v.checked_mul(4))
        .ok_or_else(|| {
            AmeError::DecodeError("Streaming video frame payload size overflow.".to_string())
        })?;
    let payload = &bytes[payload_offset..];
    if payload.len() != expected_payload_len {
        return Err(AmeError::DecodeError(format!(
            "Streaming video frame payload size mismatch (got {} bytes, expected {}).",
            payload.len(),
            expected_payload_len
        )));
    }

    Ok((
        StreamFramesPacketHeader {
            job_id,
            start_frame_index,
            frame_count,
            width,
            height,
        },
        payload,
    ))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn start_streaming_video_convert_job(
    app: AppHandle,
    job_name: String,
    width: u32,
    height: u32,
    fps: f64,
    frame_count: u32,
    audio_wav_bytes: Option<Vec<u8>>,
    audio_stage_id: Option<String>,
    options: VideoConvertOptions,
    dest_location: Location,
    overwrite: bool,
    expected_dest_generation: Option<u64>,
    source_pane_id: Option<String>,
) -> AmeResult<StartVideoJobResponse> {
    let staged_wav = audio_stage_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(take_staged_loopback_audio_wav);
    let resolved_audio_wav = match audio_wav_bytes {
        Some(bytes) if !bytes.is_empty() => Some(bytes),
        _ => staged_wav,
    };

    if matches!(dest_location, Location::Bag { .. }) {
        return Err(AmeError::UnsupportedFormat(
            "Video files cannot be saved inside .bag audio banks.".to_string(),
        ));
    }

    let queue_ram_budget = recommended_video_ram_budget(
        STREAM_QUEUE_MIN_RAM_BYTES,
        STREAM_QUEUE_MAX_RAM_BYTES,
        15,
    );
    let recommended_window_bytes = recommended_video_ram_budget(
        STREAM_WINDOW_MIN_RAM_BYTES,
        STREAM_WINDOW_MAX_RAM_BYTES,
        3,
    );
    let available_ram_bytes = system_memory_bytes().map(|(_, avail)| avail);

    let use_bink_yuv = options.output_format == VideoOutputFormat::Bink1
        && (width & 1) == 0
        && (height & 1) == 0
        && (8..=2048).contains(&width)
        && (8..=2048).contains(&height)
        && options.target_width.unwrap_or(width) == width
        && options.target_height.unwrap_or(height) == height
        && options
            .target_fps
            .filter(|v| v.is_finite() && *v > 0.1)
            .map_or(true, |tf| (tf - fps).abs() < 0.01);

    let queue = Arc::new(VideoFrameQueue::new_with_mode(
        width,
        height,
        frame_count,
        queue_ram_budget,
        use_bink_yuv,
    )?);

    let upload_url = ensure_stream_ingest_upload_url(&app);
    let state = app.state::<AppState>();
    let (job_id, cancel_flag) = state.register_video_job();
    state.register_video_stream_queue(&job_id, Arc::clone(&queue));
    let job_id_out = job_id.clone();

    std::thread::spawn(move || {
        struct ThreadQueueScope;
        impl Drop for ThreadQueueScope {
            fn drop(&mut self) {
                set_thread_stream_queue(None);
            }
        }
        set_thread_stream_queue(Some(Arc::downgrade(&queue)));
        let _thread_queue_scope = ThreadQueueScope;
        let _consumer_guard = StreamConsumerGuard {
            job_id: job_id.clone(),
            queue: Arc::clone(&queue),
            app: app.clone(),
        };

        let started = Instant::now();
        let disp = if job_name.trim().is_empty() {
            "video".to_string()
        } else {
            job_name.trim().to_string()
        };
        let stem = strip_file_stem(&disp);
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        let mut last_phase = String::new();

        let emit_evt = |evt: VideoJobProgressEvent| {
            let _ = app.emit(EVENT_VIDEO_JOB_PROGRESS, evt);
        };

        let output_bytes = Arc::new(AtomicU64::new(0));
        let thumb_capture = Arc::new(LiveThumbCapture::new());
        let mut fps_meter = FpsMeter::new(started);

        emit_evt(VideoJobProgressEvent {
            job_id: job_id.clone(),
            file_index: 0,
            file_count: 1,
            file_name: disp.clone(),
            frame: 0,
            total_frames: frame_count,
            phase: "encoding".to_string(),
            percent: 0.0,
            eta_secs: None,
            encode_fps: None,
            output_bytes: Some(0),
            preview_data_url: None,
            status: "running".to_string(),
            created_names: Vec::new(),
            failed: Vec::new(),
            error: None,
        });

        let result: AmeResult<Vec<String>> = (|| {
            let audio_opt = if options.strip_audio {
                None
            } else if let Some(ref wav) = resolved_audio_wav {
                if wav.is_empty() {
                    None
                } else {
                    Some(decode_wav(wav)?)
                }
            } else {
                None
            };

            let thumb_for_fetch = Arc::clone(&thumb_capture);
            let latest_stats: Arc<Mutex<(u32, f32, Option<f64>, Option<f32>)>> =
                Arc::new(Mutex::new((0, 0.0, None, None)));
            let stats_for_fetch = Arc::clone(&latest_stats);
            let mut get_frame = |idx: usize| -> AmeResult<Vec<u8>> {
                let rgba = queue.pop_frame(idx)?;
                if let Some(url) = thumb_for_fetch.maybe_capture(&rgba, width, height) {
                    let _ = thumb_for_fetch.take_latest();
                    let (last_f, last_pct, last_eta, last_fps) =
                        *stats_for_fetch.lock().unwrap_or_else(|e| e.into_inner());
                    emit_evt(VideoJobProgressEvent {
                        job_id: job_id.clone(),
                        file_index: 0,
                        file_count: 1,
                        file_name: disp.clone(),
                        frame: last_f,
                        total_frames: frame_count,
                        phase: "encoding".to_string(),
                        percent: last_pct,
                        eta_secs: last_eta,
                        encode_fps: last_fps,
                        output_bytes: Some(output_bytes.load(Ordering::Relaxed)),
                        preview_data_url: Some(url),
                        status: "running".to_string(),
                        created_names: Vec::new(),
                        failed: Vec::new(),
                        error: None,
                    });
                }
                Ok(rgba)
            };

            let stats_for_prog = Arc::clone(&latest_stats);
            let mut on_progress = |frame: u32, total_frames: u32, phase: &str| {
                let now = Instant::now();
                let phase_changed = phase != last_phase.as_str();
                if phase_changed
                    || now.duration_since(last_emit) >= Duration::from_millis(PROGRESS_THROTTLE_MS)
                {
                    let pct = if total_frames > 0 {
                        ((frame as f32 / total_frames as f32) * 96.0).clamp(0.0, 99.5)
                    } else {
                        0.0
                    };
                    let fps_now = fps_meter.record(now, frame);
                    let eta_now = compute_video_eta(
                        started,
                        pct,
                        frame,
                        total_frames,
                        fps_now,
                        true,
                    );
                    *stats_for_prog.lock().unwrap_or_else(|e| e.into_inner()) =
                        (frame, pct, eta_now, fps_now);
                    emit_evt(VideoJobProgressEvent {
                        job_id: job_id.clone(),
                        file_index: 0,
                        file_count: 1,
                        file_name: disp.clone(),
                        frame,
                        total_frames,
                        phase: phase.to_string(),
                        percent: pct,
                        eta_secs: eta_now,
                        encode_fps: fps_now,
                        output_bytes: Some(output_bytes.load(Ordering::Relaxed)),
                        preview_data_url: thumb_capture.take_latest(),
                        status: "running".to_string(),
                        created_names: Vec::new(),
                        failed: Vec::new(),
                        error: None,
                    });
                    last_emit = now;
                    last_phase = phase.to_string();
                }
            };

            let mut on_writing = || {
                emit_evt(VideoJobProgressEvent {
                    job_id: job_id.clone(),
                    file_index: 0,
                    file_count: 1,
                    file_name: disp.clone(),
                    frame: frame_count,
                    total_frames: frame_count,
                    phase: "writing".to_string(),
                    percent: 98.0,
                    eta_secs: compute_eta(started, 98.0),
                    encode_fps: None,
                    output_bytes: Some(output_bytes.load(Ordering::Relaxed)),
                    preview_data_url: thumb_capture.take_latest(),
                    status: "running".to_string(),
                    created_names: Vec::new(),
                    failed: Vec::new(),
                    error: None,
                });
            };

            let state = app.state::<AppState>();
            if use_bink_yuv {
                let thumb_bink = Arc::clone(&thumb_capture);
                let stats_bink = Arc::clone(&latest_stats);
                let mut get_bink_frame = |idx: usize| -> AmeResult<BinkFrameInput> {
                    let streamed = queue.pop_streamed_frame(idx)?;
                    let (maybe_url, input) = match streamed {
                        StreamedVideoFrame::BinkYuv420 { y, u, v } => {
                            let url = thumb_bink
                                .maybe_capture_bink_yuv420(&y, &u, &v, width, height);
                            (url, BinkFrameInput::Yuv420Padded { y, u, v })
                        }
                        StreamedVideoFrame::Rgba(rgba) => {
                            let url = thumb_bink.maybe_capture(&rgba, width, height);
                            (url, BinkFrameInput::Rgba(rgba))
                        }
                    };
                    if let Some(url) = maybe_url {
                        let _ = thumb_bink.take_latest();
                        let (last_f, last_pct, last_eta, last_fps) =
                            *stats_bink.lock().unwrap_or_else(|e| e.into_inner());
                        emit_evt(VideoJobProgressEvent {
                            job_id: job_id.clone(),
                            file_index: 0,
                            file_count: 1,
                            file_name: disp.clone(),
                            frame: last_f,
                            total_frames: frame_count,
                            phase: "encoding".to_string(),
                            percent: last_pct,
                            eta_secs: last_eta,
                            encode_fps: last_fps,
                            output_bytes: Some(output_bytes.load(Ordering::Relaxed)),
                            preview_data_url: Some(url),
                            status: "running".to_string(),
                            created_names: Vec::new(),
                            failed: Vec::new(),
                            error: None,
                        });
                    }
                    Ok(input)
                };
                convert_and_save_bink_direct_streaming(
                    &state,
                    &stem,
                    width,
                    height,
                    fps,
                    frame_count as usize,
                    &mut get_bink_frame,
                    audio_opt.as_ref(),
                    &options,
                    &dest_location,
                    overwrite,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    &cancel_flag,
                    &output_bytes,
                    &mut on_progress,
                    &mut on_writing,
                )
            } else {
                convert_and_save_video_streaming(
                    &state,
                    &stem,
                    width,
                    height,
                    fps,
                    frame_count as usize,
                    &mut get_frame,
                    audio_opt.as_ref(),
                    &options,
                    &dest_location,
                    overwrite,
                    expected_dest_generation,
                    source_pane_id.as_deref(),
                    &cancel_flag,
                    &output_bytes,
                    &mut on_progress,
                    &mut on_writing,
                )
            }
        })();

        let state = app.state::<AppState>();
        state.finish_video_job(&job_id, &cancel_flag);
        let final_bytes = output_bytes.load(Ordering::Relaxed);

        match result {
            Ok(created_names) => {
                emit_evt(VideoJobProgressEvent {
                    job_id,
                    file_index: 0,
                    file_count: 1,
                    file_name: disp,
                    frame: frame_count,
                    total_frames: frame_count,
                    phase: "done".to_string(),
                    percent: 100.0,
                    eta_secs: None,
                    encode_fps: None,
                    output_bytes: if final_bytes > 0 { Some(final_bytes) } else { None },
                    preview_data_url: None,
                    status: "done".to_string(),
                    created_names,
                    failed: Vec::new(),
                    error: None,
                });
            }
            Err(AmeError::Cancelled) => {
                emit_evt(VideoJobProgressEvent {
                    job_id,
                    file_index: 0,
                    file_count: 1,
                    file_name: disp,
                    frame: 0,
                    total_frames: frame_count,
                    phase: "cancelled".to_string(),
                    percent: 0.0,
                    eta_secs: None,
                    encode_fps: None,
                    output_bytes: None,
                    preview_data_url: None,
                    status: "cancelled".to_string(),
                    created_names: Vec::new(),
                    failed: Vec::new(),
                    error: None,
                });
            }
            Err(err) => {
                let msg = format!("{}: {}", disp, err);
                emit_evt(VideoJobProgressEvent {
                    job_id,
                    file_index: 0,
                    file_count: 1,
                    file_name: disp,
                    frame: 0,
                    total_frames: frame_count,
                    phase: "error".to_string(),
                    percent: 100.0,
                    eta_secs: None,
                    encode_fps: None,
                    output_bytes: None,
                    preview_data_url: None,
                    status: "error".to_string(),
                    created_names: Vec::new(),
                    failed: vec![msg.clone()],
                    error: Some(msg),
                });
            }
        }
    });

    Ok(StartVideoJobResponse {
        job_id: job_id_out,
        recommended_window_bytes: Some(recommended_window_bytes),
        available_ram_bytes,
        upload_url,
    })
}

#[tauri::command]
pub async fn open_video_demux_session(
    app: AppHandle,
    target: MediaTarget,
) -> AmeResult<OpenVideoDemuxResponse> {
    let (demuxer, source_size_bytes) = tauri::async_runtime::spawn_blocking(move || {
        let source = build_video_byte_source(&target)?;
        let size_bytes = source.len();
        let demux = VideoDemuxer::open(source)?;
        Ok::<(VideoDemuxer, u64), AmeError>((demux, size_bytes))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))??;

    let info = demuxer.info().clone();
    let state = app.state::<AppState>();
    let demux_id = state.register_video_demux_session(demuxer);
    let available_ram_bytes = system_memory_bytes().map(|(_, avail)| avail);
    let demux_url = ensure_stream_demux_url(&app, &demux_id);

    Ok(OpenVideoDemuxResponse {
        demux_id,
        info,
        source_size_bytes,
        available_ram_bytes,
        demux_url,
    })
}

#[tauri::command]
pub async fn read_video_demux_packets(
    app: AppHandle,
    demux_id: String,
    max_packets: Option<u32>,
    max_bytes: Option<u32>,
) -> AmeResult<IpcResponse> {
    let state = app.state::<AppState>();
    let Some(entry) = state.get_video_demux_session(&demux_id) else {
        return Err(AmeError::NotFound(format!(
            "Video demux session '{}' not found or closed.",
            demux_id
        )));
    };
    let pkt_cap = (max_packets.unwrap_or(64) as usize).clamp(1, 256);
    let byte_cap = (max_bytes.unwrap_or(4 * 1024 * 1024) as usize).clamp(64 * 1024, 32 * 1024 * 1024);

    let wire = tauri::async_runtime::spawn_blocking(move || -> AmeResult<Vec<u8>> {
        let mut guard = entry.lock().unwrap_or_else(|e| e.into_inner());
        let (packets, eof) = guard.read_batch(pkt_cap, byte_cap)?;
        Ok(pack_demux_batch(&packets, eof))
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))??;

    Ok(IpcResponse::new(wire))
}

#[tauri::command]
pub fn close_video_demux_session(app: AppHandle, demux_id: String) -> AmeResult<bool> {
    let state = app.state::<AppState>();
    Ok(state.close_video_demux_session(&demux_id))
}

#[tauri::command]
pub async fn push_streaming_video_frames(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> AmeResult<()> {
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(raw) => raw.as_slice(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err(AmeError::DecodeError(
                "push_streaming_video_frames requires a raw binary InvokeBody::Raw payload."
                    .to_string(),
            ));
        }
    };
    let (header, payload_slice) = parse_stream_frames_packet(bytes)?;
    let payload_owned = payload_slice.to_vec();

    let state = app.state::<AppState>();
    let Some(queue) = state.get_video_stream_queue(&header.job_id) else {
        return Err(AmeError::Cancelled);
    };

    tauri::async_runtime::spawn_blocking(move || {
        queue.push_batch(
            header.start_frame_index,
            header.frame_count,
            header.width,
            header.height,
            &payload_owned,
        )
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub fn finish_streaming_video_input(
    app: AppHandle,
    job_id: String,
    aborted: Option<bool>,
) -> AmeResult<()> {
    let state = app.state::<AppState>();
    if aborted.unwrap_or(false) {
        state.cancel_video_job(&job_id);
        return Ok(());
    }
    if let Some(queue) = state.get_video_stream_queue(&job_id) {
        queue.finish_input();
    }
    Ok(())
}

#[tauri::command]
pub async fn get_video_convert_preflight_info(
    dest_location: Location,
    source_targets: Vec<MediaTarget>,
) -> AmeResult<VideoConvertPreflightInfo> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut source_total_bytes: u64 = 0;
        for target in &source_targets {
            match target {
                MediaTarget::Disk { path } => {
                    if let Ok(meta) = fs::metadata(path) {
                        source_total_bytes = source_total_bytes.saturating_add(meta.len());
                    }
                }
                MediaTarget::MixEntry {
                    root_path,
                    nested_chain,
                    entry_id,
                    ..
                } => {
                    if let Ok((_, len)) =
                        read_mix_entry_slice_info(Path::new(root_path), nested_chain, *entry_id)
                    {
                        source_total_bytes = source_total_bytes.saturating_add(len);
                    }
                }
                _ => {}
            }
        }

        let (dest_free_bytes, dest_is_mix, dest_mix_size_bytes, dest_path_display) =
            match &dest_location {
                Location::Dir { path } => {
                    let p = Path::new(path);
                    let free = available_disk_space(p);
                    (free, false, 0u64, strip_verbatim_prefix(p).to_string_lossy().to_string())
                }
                Location::Mix { root_path, .. } => {
                    let p = Path::new(root_path);
                    let free = available_disk_space(p);
                    let mix_sz = fs::metadata(p).map(|m| m.len()).unwrap_or(0);
                    (free, true, mix_sz, strip_verbatim_prefix(p).to_string_lossy().to_string())
                }
                Location::Bag { parent, .. } => match parent.as_ref() {
                    Location::Dir { path } => {
                        let p = Path::new(path);
                        (
                            available_disk_space(p),
                            false,
                            0u64,
                            strip_verbatim_prefix(p).to_string_lossy().to_string(),
                        )
                    }
                    Location::Mix { root_path, .. } => {
                        let p = Path::new(root_path);
                        let mix_sz = fs::metadata(p).map(|m| m.len()).unwrap_or(0);
                        (
                            available_disk_space(p),
                            true,
                            mix_sz,
                            strip_verbatim_prefix(p).to_string_lossy().to_string(),
                        )
                    }
                    Location::Bag { .. } => (None, false, 0u64, String::new()),
                },
            };

        Ok(VideoConvertPreflightInfo {
            dest_free_bytes,
            dest_is_mix,
            dest_mix_size_bytes,
            dest_path_display,
            source_total_bytes,
        })
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

#[tauri::command]
pub fn cancel_video_job(app: AppHandle, job_id: String) -> bool {
    let state = app.state::<AppState>();
    state.cancel_video_job(&job_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_http_range_variants() {
        // Explicit range within cap
        assert_eq!(
            parse_http_byte_range("bytes=0-1023", 10_000, 4096),
            Some(ParsedRange::Bounds(0, 1023))
        );
        // Open-ended range capped to max_chunk
        assert_eq!(
            parse_http_byte_range("bytes=0-", 10_000_000, 4096),
            Some(ParsedRange::Bounds(0, 4095))
        );
        // Open-ended near EOF clamps to total_size - 1
        assert_eq!(
            parse_http_byte_range("bytes=9000-", 10_000, 4096),
            Some(ParsedRange::Bounds(9000, 9999))
        );
        // Suffix range
        assert_eq!(
            parse_http_byte_range("bytes=-500", 10_000, 4096),
            Some(ParsedRange::Bounds(9500, 9999))
        );
        // Past EOF -> unsatisfiable
        assert_eq!(
            parse_http_byte_range("bytes=10000-", 10_000, 4096),
            Some(ParsedRange::Unsatisfiable)
        );
        // Inverted range -> unsatisfiable
        assert_eq!(
            parse_http_byte_range("bytes=500-100", 10_000, 4096),
            Some(ParsedRange::Unsatisfiable)
        );
    }

    #[test]
    fn test_staging_dir_validation_and_raii_cleanup() {
        let created = create_video_staging_dir_inner().expect("create staging dir");
        let dir_str = strip_verbatim_prefix(&created).to_string_lossy().to_string();
        let valid = validate_staging_dir(&dir_str).expect("valid staging dir");
        assert!(valid.is_dir());

        // Non-staging directory must be rejected
        let bogus = env::temp_dir();
        assert!(validate_staging_dir(&bogus.to_string_lossy()).is_err());

        {
            let _guard = StagingDirGuard {
                dir: valid.clone(),
                app: None,
            };
            assert!(valid.exists());
        }
        assert!(!valid.exists());
    }

    fn build_raw_stage_packet(
        magic: &[u8; 4],
        staging_dir: &str,
        start_frame_index: u32,
        frame_count: u32,
        width: u32,
        height: u32,
        rgba: &[u8],
    ) -> Vec<u8> {
        let dir_bytes = staging_dir.as_bytes();
        let mut pkt = Vec::with_capacity(RAW_STAGE_HEADER_LEN + dir_bytes.len() + rgba.len());
        pkt.extend_from_slice(magic);
        pkt.extend_from_slice(&(dir_bytes.len() as u32).to_le_bytes());
        pkt.extend_from_slice(&start_frame_index.to_le_bytes());
        pkt.extend_from_slice(&frame_count.to_le_bytes());
        pkt.extend_from_slice(&width.to_le_bytes());
        pkt.extend_from_slice(&height.to_le_bytes());
        pkt.extend_from_slice(dir_bytes);
        pkt.extend_from_slice(rgba);
        pkt
    }

    #[test]
    fn test_raw_staged_frames_packet_batches_readback_and_validation() {
        let created = create_video_staging_dir_inner().expect("create staging dir");
        let _guard = StagingDirGuard {
            dir: created.clone(),
            app: None,
        };
        let dir_str = strip_verbatim_prefix(&created).to_string_lossy().to_string();

        let width = 4u32;
        let height = 2u32;
        let frame_len = (width * height * 4) as usize;
        let make_frame = |seed: u8| -> Vec<u8> {
            (0..frame_len)
                .map(|i| seed.wrapping_mul(31).wrapping_add(i as u8))
                .collect()
        };

        // Batch 1: frames 0..2
        let f0 = make_frame(1);
        let f1 = make_frame(2);
        let mut batch1_rgba = Vec::with_capacity(frame_len * 2);
        batch1_rgba.extend_from_slice(&f0);
        batch1_rgba.extend_from_slice(&f1);
        let pkt1 = build_raw_stage_packet(RAW_STAGE_MAGIC, &dir_str, 0, 2, width, height, &batch1_rgba);
        let (hdr1, pay1) = parse_raw_staged_frames_packet(&pkt1).expect("parse batch 1");
        assert_eq!(hdr1.start_frame_index, 0);
        assert_eq!(hdr1.frame_count, 2);
        assert_eq!((hdr1.width, hdr1.height), (width, height));
        let valid_dir = validate_staging_dir(&hdr1.staging_dir).expect("valid dir");
        write_raw_staged_frames_batch(&valid_dir, &hdr1, pay1).expect("write batch 1");

        // Batch 2: frames 2..5
        let f2 = make_frame(3);
        let f3 = make_frame(4);
        let f4 = make_frame(5);
        let mut batch2_rgba = Vec::with_capacity(frame_len * 3);
        batch2_rgba.extend_from_slice(&f2);
        batch2_rgba.extend_from_slice(&f3);
        batch2_rgba.extend_from_slice(&f4);
        let pkt2 = build_raw_stage_packet(RAW_STAGE_MAGIC, &dir_str, 2, 3, width, height, &batch2_rgba);
        let (hdr2, pay2) = parse_raw_staged_frames_packet(&pkt2).expect("parse batch 2");
        assert_eq!(hdr2.start_frame_index, 2);
        assert_eq!(hdr2.frame_count, 3);
        write_raw_staged_frames_batch(&valid_dir, &hdr2, pay2).expect("write batch 2");

        // Re-writing frame 0 must not truncate later batches in frames.raw.
        let f0_updated = make_frame(9);
        let pkt_overwrite =
            build_raw_stage_packet(RAW_STAGE_MAGIC, &dir_str, 0, 1, width, height, &f0_updated);
        let (hdr_ow, pay_ow) =
            parse_raw_staged_frames_packet(&pkt_overwrite).expect("parse overwrite batch");
        write_raw_staged_frames_batch(&valid_dir, &hdr_ow, pay_ow).expect("write overwrite batch");

        // Read back all 5 frames through a single open File handle (including non-sequential seek).
        let raw_path = valid_dir.join("frames.raw");
        assert!(raw_path.is_file());
        {
            let mut raw_file = File::open(&raw_path).expect("open frames.raw");
            assert_eq!(read_staged_frame_from_raw(&mut raw_file, 4, frame_len).unwrap(), f4);
            assert_eq!(read_staged_frame_from_raw(&mut raw_file, 0, frame_len).unwrap(), f0_updated);
            assert_eq!(read_staged_frame_from_raw(&mut raw_file, 1, frame_len).unwrap(), f1);
            assert_eq!(read_staged_frame_from_raw(&mut raw_file, 2, frame_len).unwrap(), f2);
            assert_eq!(read_staged_frame_from_raw(&mut raw_file, 3, frame_len).unwrap(), f3);
            assert!(read_staged_frame_from_raw(&mut raw_file, 5, frame_len).is_err());
        }

        // Validation rejections: invalid magic, truncated header, zero count, length mismatch, non-staging dir.
        let bad_magic = build_raw_stage_packet(b"BAD!", &dir_str, 0, 1, width, height, &f0);
        assert!(parse_raw_staged_frames_packet(&bad_magic).is_err());
        assert!(parse_raw_staged_frames_packet(&pkt1[..12]).is_err());

        let zero_frames = build_raw_stage_packet(RAW_STAGE_MAGIC, &dir_str, 0, 0, width, height, &[]);
        assert!(parse_raw_staged_frames_packet(&zero_frames).is_err());

        let short_payload =
            build_raw_stage_packet(RAW_STAGE_MAGIC, &dir_str, 0, 1, width, height, &f0[..frame_len - 1]);
        assert!(parse_raw_staged_frames_packet(&short_payload).is_err());

        let non_staging = env::temp_dir().to_string_lossy().to_string();
        let non_staging_pkt =
            build_raw_stage_packet(RAW_STAGE_MAGIC, &non_staging, 0, 1, width, height, &f0);
        let (hdr_bad_dir, _) =
            parse_raw_staged_frames_packet(&non_staging_pkt).expect("packet syntax valid");
        assert!(validate_staging_dir(&hdr_bad_dir.staging_dir).is_err());
    }

    #[test]
    fn test_stream_frames_packet_and_bounded_queue_backpressure_and_cancel() {
        let width = 4u32;
        let height = 2u32;
        let frame_len = (width * height * 4) as usize;
        let f0 = vec![0x11u8; frame_len];
        let f1 = vec![0x22u8; frame_len];
        let f2 = vec![0x33u8; frame_len];

        let mut two_frames = Vec::with_capacity(frame_len * 2);
        two_frames.extend_from_slice(&f0);
        two_frames.extend_from_slice(&f1);

        let pkt = build_raw_stage_packet(
            STREAM_FRAME_MAGIC,
            "vjob-42",
            0,
            2,
            width,
            height,
            &two_frames,
        );
        let (hdr, pay) = parse_stream_frames_packet(&pkt).expect("parse AMVS packet");
        assert_eq!(hdr.job_id, "vjob-42");
        assert_eq!(hdr.start_frame_index, 0);
        assert_eq!(hdr.frame_count, 2);
        assert_eq!(pay.len(), frame_len * 2);

        // Reject wrong magic
        let bad = build_raw_stage_packet(RAW_STAGE_MAGIC, "vjob-42", 0, 1, width, height, &f0);
        assert!(parse_stream_frames_packet(&bad).is_err());

        // Bounded queue with tight 1-frame RAM budget exercises backpressure across threads.
        let queue = Arc::new(VideoFrameQueue::new(width, height, 3, frame_len).expect("queue"));
        let q_prod = Arc::clone(&queue);
        let f0_c = f0.clone();
        let f1_c = f1.clone();
        let f2_c = f2.clone();
        let producer = std::thread::spawn(move || {
            let mut b1 = Vec::with_capacity(frame_len * 2);
            b1.extend_from_slice(&f0_c);
            b1.extend_from_slice(&f1_c);
            q_prod.push_batch(0, 2, width, height, &b1).expect("push 0..2");
            q_prod.push_batch(2, 1, width, height, &f2_c).expect("push 2..3");
            q_prod.finish_input();
        });

        assert_eq!(queue.pop_frame(0).expect("pop 0"), f0);
        assert_eq!(queue.pop_frame(1).expect("pop 1"), f1);
        assert_eq!(queue.pop_frame(2).expect("pop 2"), f2);
        producer.join().expect("producer joined");

        // Cancellation unblocks a blocked producer immediately without deadlock.
        let q2 = Arc::new(VideoFrameQueue::new(width, height, 4, frame_len).expect("q2"));
        let q2_prod = Arc::clone(&q2);
        let mut two_more = Vec::with_capacity(frame_len * 2);
        two_more.extend_from_slice(&f0);
        two_more.extend_from_slice(&f1);
        let blocked = std::thread::spawn(move || q2_prod.push_batch(0, 2, width, height, &two_more));
        std::thread::sleep(Duration::from_millis(20));
        q2.cancel();
        let res = blocked.join().expect("blocked producer joined");
        assert!(matches!(res, Err(AmeError::Cancelled)));
        assert!(matches!(q2.pop_frame(0), Err(AmeError::Cancelled)));
    }

    #[test]
    fn test_counting_writer_fps_meter_and_preview_jpeg() {
        let counter = Arc::new(AtomicU64::new(0));
        let mut cw = CountingWriter::new(std::io::Cursor::new(Vec::new()), Arc::clone(&counter));
        cw.write_all(&[0u8; 64]).expect("write placeholder header");
        cw.write_all(&[1u8; 256]).expect("write body");
        assert_eq!(counter.load(Ordering::Relaxed), 320);

        // Seeking back to offset 0 and patching header must NOT inflate reported file size.
        cw.seek(SeekFrom::Start(0)).expect("seek start");
        cw.write_all(&[2u8; 64]).expect("patch header");
        assert_eq!(counter.load(Ordering::Relaxed), 320);

        let t0 = Instant::now();
        let mut meter = FpsMeter::new(t0);
        assert_eq!(meter.record(t0, 0), None);
        let rate = meter
            .record(t0 + Duration::from_millis(500), 25)
            .expect("fps computed");
        assert!((rate - 50.0).abs() < 1.0, "unexpected fps {}", rate);

        // Group-batched 20-frame VQA completions every 2.8s (~7.14 fps) must stay rock-steady.
        let mut burst_meter = FpsMeter::new(t0);
        let mut last_rate = 0.0f32;
        for g in 1..=8u64 {
            let group_done = t0 + Duration::from_millis(g * 2800);
            let f = (g as u32) * 20;
            let r = burst_meter
                .record(group_done, f)
                .expect("group fps computed");
            last_rate = r;
            assert!(
                (6.0..=8.5).contains(&r),
                "group-batched fps drifted outside smooth range: {r} at group {g}"
            );
        }
        assert!((last_rate - 7.14).abs() < 0.5, "final smooth fps {last_rate}");

        // Miniature preview JPEG preserves aspect ratio and returns valid data URL.
        let w = 320u32;
        let h = 180u32;
        let mut rgba = vec![0u8; (w * h * 4) as usize];
        for y in 0..h {
            for x in 0..w {
                let i = ((y * w + x) * 4) as usize;
                rgba[i] = (x % 256) as u8;
                rgba[i + 1] = (y % 256) as u8;
                rgba[i + 2] = 180;
                rgba[i + 3] = 255;
            }
        }
        let url = encode_rgba_preview_jpeg_data_url(&rgba, w, h, 128, 72)
            .expect("preview jpeg data url");
        assert!(url.starts_with("data:image/jpeg;base64,"));
        assert!(url.len() > 100);
    }

    #[test]
    fn test_loopback_stream_ingest_keepalive_auth_and_push() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let token = "deadbeef0123456789abcdef01234567";
        let expected_path = format!("/ingest/{token}");
        let expected_demux = format!("/demux/{token}/");

        let w = 4u32;
        let h = 2u32;
        let queue = Arc::new(VideoFrameQueue::new(w, h, 2, 1024 * 1024).expect("queue"));
        let q_srv = Arc::clone(&queue);
        let path_srv = expected_path.clone();
        let demux_srv = expected_demux.clone();

        let srv_handle = std::thread::spawn(move || {
            for _ in 0..2 {
                let (stream, _) = listener.accept().expect("accept");
                let q_ref = Arc::clone(&q_srv);
                handle_stream_ingest_connection(
                    stream,
                    &path_srv,
                    &demux_srv,
                    |jid| {
                        if jid == "job-tcp" {
                            Some(Arc::clone(&q_ref))
                        } else {
                            None
                        }
                    },
                    |_| None,
                );
            }
        });

        // Wrong token must be rejected with 403 Forbidden
        {
            let mut bad = TcpStream::connect(addr).expect("connect bad");
            bad.write_all(
                b"POST /ingest/wrong HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\nConnection: close\r\n\r\ntest",
            )
            .expect("write bad");
            let mut resp = String::new();
            bad.read_to_string(&mut resp).expect("read bad");
            assert!(resp.starts_with("HTTP/1.1 403"), "expected 403, got {resp}");
        }

        // Valid keep-alive connection: OPTIONS preflight + 2 sequential AMVS frame batches
        let mut client = TcpStream::connect(addr).expect("connect ok");
        client
            .write_all(
                format!(
                    "OPTIONS {expected_path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n"
                )
                .as_bytes(),
            )
            .expect("write options");
        let mut rdr = BufReader::new(client.try_clone().expect("clone"));
        let mut status_line = String::new();
        rdr.read_line(&mut status_line).expect("read options status");
        assert!(status_line.starts_with("HTTP/1.1 204"), "got {status_line}");
        loop {
            let mut hdr = String::new();
            rdr.read_line(&mut hdr).expect("read hdr");
            if hdr.trim().is_empty() {
                break;
            }
        }

        let job_bytes = b"job-tcp";
        let frame_len = (w * h * 4) as usize;
        for f_idx in 0..2u32 {
            let mut pkt = Vec::with_capacity(24 + job_bytes.len() + frame_len);
            pkt.extend_from_slice(STREAM_FRAME_MAGIC);
            pkt.extend_from_slice(&(job_bytes.len() as u32).to_le_bytes());
            pkt.extend_from_slice(&f_idx.to_le_bytes());
            pkt.extend_from_slice(&1u32.to_le_bytes());
            pkt.extend_from_slice(&w.to_le_bytes());
            pkt.extend_from_slice(&h.to_le_bytes());
            pkt.extend_from_slice(job_bytes);
            pkt.extend(std::iter::repeat((f_idx as u8 + 1) * 17).take(frame_len));

            let conn_hdr = if f_idx == 0 { "keep-alive" } else { "close" };
            let req_hdr = format!(
                "POST {expected_path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\nConnection: {conn_hdr}\r\n\r\n",
                pkt.len()
            );
            client.write_all(req_hdr.as_bytes()).expect("write hdr");
            client.write_all(&pkt).expect("write body");
            client.flush().expect("flush");

            status_line.clear();
            rdr.read_line(&mut status_line).expect("read post status");
            assert!(status_line.starts_with("HTTP/1.1 200"), "got {status_line}");
            loop {
                let mut hdr = String::new();
                rdr.read_line(&mut hdr).expect("read hdr");
                if hdr.trim().is_empty() {
                    break;
                }
            }
            let mut ok_body = [0u8; 2];
            rdr.read_exact(&mut ok_body).expect("read ok body");
            assert_eq!(&ok_body, b"ok");
        }

        srv_handle.join().expect("server thread joined");
        let f0 = queue.pop_frame(0).expect("pop f0");
        let f1 = queue.pop_frame(1).expect("pop f1");
        assert!(f0.iter().all(|&b| b == 17));
        assert!(f1.iter().all(|&b| b == 34));
    }

    #[test]
    fn test_amvy_yuv_to_rgba_nv12_i420_i420p10_p010() {
        let w = 4u32;
        let h = 2u32;
        let job = b"job-yuv";

        let build_pkt = |pix_fmt: u8,
                         color_flags: u8,
                         p0: (u32, u32),
                         p1: (u32, u32),
                         p2: (u32, u32),
                         payload: &[u8]|
         -> Vec<u8> {
            let mut pkt = Vec::new();
            pkt.extend_from_slice(STREAM_YUV_MAGIC);
            pkt.extend_from_slice(&(job.len() as u32).to_le_bytes());
            pkt.extend_from_slice(&0u32.to_le_bytes());
            pkt.extend_from_slice(&1u32.to_le_bytes());
            pkt.extend_from_slice(&w.to_le_bytes());
            pkt.extend_from_slice(&h.to_le_bytes());
            pkt.extend_from_slice(job);
            pkt.push(pix_fmt);
            pkt.push(color_flags);
            pkt.extend_from_slice(&0u16.to_le_bytes());
            pkt.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            pkt.extend_from_slice(&p0.0.to_le_bytes());
            pkt.extend_from_slice(&p0.1.to_le_bytes());
            pkt.extend_from_slice(&p1.0.to_le_bytes());
            pkt.extend_from_slice(&p1.1.to_le_bytes());
            pkt.extend_from_slice(&p2.0.to_le_bytes());
            pkt.extend_from_slice(&p2.1.to_le_bytes());
            pkt.extend_from_slice(payload);
            pkt
        };

        // Limited-range studio white (Y=235, U=128, V=128) -> RGB(255, 255, 255) across all 4 YUV formats
        // NV12 with padded stride=8
        let mut nv12 = vec![0u8; 8 * 2 + 8];
        for y in 0..2 {
            for x in 0..4 {
                nv12[y * 8 + x] = 235;
            }
        }
        for x in 0..4 {
            nv12[16 + x] = 128;
        }
        let (_, rgba_nv12) = parse_and_decode_amvy_packet(&build_pkt(
            PIX_FMT_NV12,
            1,
            (0, 8),
            (16, 8),
            (0, 0),
            &nv12,
        ))
        .expect("decode NV12");
        assert_eq!(rgba_nv12.len(), (w * h * 4) as usize);
        for px in rgba_nv12.chunks_exact(4) {
            assert!(px[0] >= 253 && px[1] >= 253 && px[2] >= 253 && px[3] == 255, "NV12 white {px:?}");
        }

        // I420 limited black (Y=16, U=128, V=128) -> RGB(0, 0, 0)
        let mut i420 = vec![16u8; 8];
        i420.extend_from_slice(&[128u8; 2]);
        i420.extend_from_slice(&[128u8; 2]);
        let (_, rgba_i420) = parse_and_decode_amvy_packet(&build_pkt(
            PIX_FMT_I420,
            0,
            (0, 4),
            (8, 2),
            (10, 2),
            &i420,
        ))
        .expect("decode I420");
        for px in rgba_i420.chunks_exact(4) {
            assert_eq!(px, &[0, 0, 0, 255]);
        }

        // I420P10 limited white (Y=940 = 235<<2, U=512 = 128<<2, V=512)
        let mut i420p10 = Vec::new();
        for _ in 0..8 {
            i420p10.extend_from_slice(&940u16.to_le_bytes());
        }
        for _ in 0..4 {
            i420p10.extend_from_slice(&512u16.to_le_bytes());
        }
        let (_, rgba_p10) = parse_and_decode_amvy_packet(&build_pkt(
            PIX_FMT_I420P10,
            1,
            (0, 8),
            (16, 4),
            (20, 4),
            &i420p10,
        ))
        .expect("decode I420P10");
        for px in rgba_p10.chunks_exact(4) {
            assert!(px[0] >= 253 && px[1] >= 253 && px[2] >= 253 && px[3] == 255, "I420P10 white {px:?}");
        }

        // P010 limited white (Y=235<<8, U=128<<8, V=128<<8)
        let mut p010 = Vec::new();
        for _ in 0..8 {
            p010.extend_from_slice(&(235u16 << 8).to_le_bytes());
        }
        for _ in 0..4 {
            p010.extend_from_slice(&(128u16 << 8).to_le_bytes());
        }
        let (_, rgba_p010) = parse_and_decode_amvy_packet(&build_pkt(
            PIX_FMT_P010,
            1,
            (0, 8),
            (16, 8),
            (0, 0),
            &p010,
        ))
        .expect("decode P010");
        for px in rgba_p010.chunks_exact(4) {
            assert!(px[0] >= 253 && px[1] >= 253 && px[2] >= 253 && px[3] == 255, "P010 white {px:?}");
        }

        // Direct AMVY -> Bink 8x8-padded BT.601 YUV420 passthrough + encode/decode roundtrip
        let bw = 16u32;
        let bh = 12u32;
        let mut nv12_bink = vec![0u8; (bw * bh * 3 / 2) as usize];
        for i in 0..(bw * bh) as usize {
            nv12_bink[i] = 180;
        }
        let uv_off = (bw * bh) as usize;
        for cx in 0..((bw * bh / 4) as usize) {
            nv12_bink[uv_off + cx * 2] = 100;
            nv12_bink[uv_off + cx * 2 + 1] = 160;
        }
        let slice_bt601 = AmvyFrameSlice {
            pix_fmt: PIX_FMT_NV12,
            color_flags: 0,
            p0_off: 0,
            p0_stride: bw as usize,
            p1_off: uv_off,
            p1_stride: bw as usize,
            p2_off: 0,
            p2_stride: 0,
            data: &nv12_bink,
        };
        let (yp, up, vp) = convert_amvy_frame_to_bink_yuv420(&slice_bt601, bw, bh);
        let (ys, y_sz, cs, c_sz) = bink_padded_plane_sizes(bw, bh);
        assert_eq!(yp.len(), y_sz);
        assert_eq!(up.len(), c_sz);
        assert_eq!(vp.len(), c_sz);
        assert_eq!(yp[0], 180);
        assert_eq!(yp[11 * ys + 15], 180);
        assert_eq!(yp[15 * ys + 15], 180);
        assert_eq!(up[0], 100);
        assert_eq!(vp[0], 160);
        assert_eq!(up[7 * cs + 7], 100);
        assert_eq!(vp[7 * cs + 7], 160);

        let thumb = encode_bink_yuv420_preview_jpeg_data_url(&yp, &up, &vp, bw, bh, 64, 48)
            .expect("bink yuv preview jpeg");
        assert!(thumb.starts_with("data:image/jpeg;base64,"));

        let opts = VideoConvertOptions {
            output_format: VideoOutputFormat::Bink1,
            strip_audio: true,
            ..Default::default()
        };
        let cancel = AtomicBool::new(false);
        let mut bik_cur = std::io::Cursor::new(Vec::new());
        let frames_yuv = vec![(yp, up, vp)];
        let mut idx_call = 0usize;
        encode_bink1_frames_to_writer(
            bw,
            bh,
            15.0,
            1,
            &mut |_| {
                let (y, u, v) = frames_yuv[idx_call].clone();
                idx_call += 1;
                Ok(BinkFrameInput::Yuv420Padded { y, u, v })
            },
            None,
            &opts,
            &cancel,
            &mut |_, _, _| {},
            &mut bik_cur,
        )
        .expect("encode direct Bink YUV420");
        let mut bdec =
            crate::media::video::bink::BinkDecoder::open(bik_cur.into_inner()).expect("open bik");
        let rgba_dec = bdec.decode_frame_rgba(0).expect("decode bik frame 0");
        assert_eq!(rgba_dec.len(), (bw * bh * 4) as usize);
    }

    #[test]
    fn test_amvy_simd_bit_exact_with_scalar_and_audio_staging() {
        // Verify AVX2 + SSE2 + scalar tail bit-exactness across wide & odd dimensions and all color modes.
        for &w in &[1usize, 2, 7, 8, 15, 16, 17, 31, 32, 35] {
            let h = 4usize;
            let y_stride = w + 5;
            let uv_stride = ((w + 1) & !1) + 4;
            let cw = w.div_ceil(2);
            let u_stride = cw + 3;

            let mut nv12_data = vec![0u8; y_stride * h + uv_stride * (h / 2)];
            for (i, b) in nv12_data.iter_mut().enumerate() {
                *b = ((i * 73 + 19) & 0xFF) as u8;
            }
            let uv_off = y_stride * h;

            let mut i420_data = vec![0u8; y_stride * h + u_stride * (h / 2) * 2];
            for (i, b) in i420_data.iter_mut().enumerate() {
                *b = ((i * 59 + 41) & 0xFF) as u8;
            }
            let u_off = y_stride * h;
            let v_off = u_off + u_stride * (h / 2);

            for color_flags in 0..=3u8 {
                let bt709 = (color_flags & 1) != 0;
                let full_range = (color_flags & 2) != 0;
                let coeffs = match (bt709, full_range) {
                    (true, false) => (1192, 1836, -218, -546, 2163, 16),
                    (false, false) => (1192, 1634, -401, -832, 2066, 16),
                    (true, true) => (1024, 1613, -192, -479, 1900, 0),
                    (false, true) => (1024, 1436, -352, -731, 1815, 0),
                };

                let nv12_slice = AmvyFrameSlice {
                    pix_fmt: PIX_FMT_NV12,
                    color_flags,
                    p0_off: 0,
                    p0_stride: y_stride,
                    p1_off: uv_off,
                    p1_stride: uv_stride,
                    p2_off: 0,
                    p2_stride: 0,
                    data: &nv12_data,
                };
                let mut got_nv12 = vec![0u8; w * h * 4];
                convert_amvy_frame_rows(&nv12_slice, w, h, 0, &mut got_nv12);

                let mut exp_nv12 = vec![0u8; w * h * 4];
                let uv_bytes = (w + 1) & !1;
                for y in 0..h {
                    let yr = &nv12_data[y * y_stride..y * y_stride + w];
                    let uvr = &nv12_data
                        [uv_off + (y >> 1) * uv_stride..uv_off + (y >> 1) * uv_stride + uv_bytes];
                    convert_nv12_row_scalar_tail(
                        yr,
                        uvr,
                        &mut exp_nv12[y * w * 4..(y + 1) * w * 4],
                        0,
                        w,
                        coeffs,
                    );
                }
                assert_eq!(got_nv12, exp_nv12, "NV12 mismatch w={w} flags={color_flags}");

                let i420_slice = AmvyFrameSlice {
                    pix_fmt: PIX_FMT_I420,
                    color_flags,
                    p0_off: 0,
                    p0_stride: y_stride,
                    p1_off: u_off,
                    p1_stride: u_stride,
                    p2_off: v_off,
                    p2_stride: u_stride,
                    data: &i420_data,
                };
                let mut got_i420 = vec![0u8; w * h * 4];
                convert_amvy_frame_rows(&i420_slice, w, h, 0, &mut got_i420);

                let mut exp_i420 = vec![0u8; w * h * 4];
                for y in 0..h {
                    let yr = &i420_data[y * y_stride..y * y_stride + w];
                    let ur =
                        &i420_data[u_off + (y >> 1) * u_stride..u_off + (y >> 1) * u_stride + cw];
                    let vr =
                        &i420_data[v_off + (y >> 1) * u_stride..v_off + (y >> 1) * u_stride + cw];
                    convert_i420_row_scalar_tail(
                        yr,
                        ur,
                        vr,
                        &mut exp_i420[y * w * 4..(y + 1) * w * 4],
                        0,
                        w,
                        coeffs,
                    );
                }
                assert_eq!(got_i420, exp_i420, "I420 mismatch w={w} flags={color_flags}");
            }

            // BGRA -> RGBA SIMD channel swap + alpha forcing
            let mut bgra_src = vec![0u8; w * h * 4];
            for (i, b) in bgra_src.iter_mut().enumerate() {
                *b = ((i * 37 + 7) & 0xFF) as u8;
            }
            let bgra_slice = AmvyFrameSlice {
                pix_fmt: PIX_FMT_BGRA,
                color_flags: 0,
                p0_off: 0,
                p0_stride: w * 4,
                p1_off: 0,
                p1_stride: 0,
                p2_off: 0,
                p2_stride: 0,
                data: &bgra_src,
            };
            let mut got_bgra = vec![0u8; w * h * 4];
            convert_amvy_frame_rows(&bgra_slice, w, h, 0, &mut got_bgra);
            for (dst_px, src_px) in got_bgra.chunks_exact(4).zip(bgra_src.chunks_exact(4)) {
                assert_eq!(dst_px, &[src_px[2], src_px[1], src_px[0], 255]);
            }
        }

        // Loopback binary audio staging roundtrip over HTTP POST /audio/<token>/<stage_id>
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind audio test");
        let addr = listener.local_addr().expect("addr");
        let token = "0123456789abcdef0123456789abcdef";
        let ingest_path = format!("/ingest/{token}");
        let demux_prefix = format!("/demux/{token}/");
        let srv = std::thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept audio");
            handle_stream_ingest_connection(
                stream,
                &ingest_path,
                &demux_prefix,
                |_| None,
                |_| None,
            );
        });

        let sample_wav = vec![0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4];
        let mut client = TcpStream::connect(addr).expect("connect audio");
        let req = format!(
            "POST /audio/{token}/aud-test-99 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            sample_wav.len()
        );
        client.write_all(req.as_bytes()).expect("write audio hdr");
        client.write_all(&sample_wav).expect("write audio body");
        let mut resp = String::new();
        client.read_to_string(&mut resp).expect("read audio resp");
        assert!(resp.starts_with("HTTP/1.1 200"), "unexpected resp {resp}");
        srv.join().expect("audio srv join");

        assert_eq!(
            take_staged_loopback_audio_wav("aud-test-99").as_deref(),
            Some(sample_wav.as_slice())
        );
        assert!(take_staged_loopback_audio_wav("aud-test-99").is_none());

        // Pipelined out-of-order HTTP frame batches + thread-local RGBA buffer recycling
        let ooo_q = Arc::new(VideoFrameQueue::new(2, 2, 6, 4096).expect("ooo queue"));
        ooo_q.begin_async_ingest(4, 2, 2, 2).expect("begin 4..6");
        ooo_q.begin_async_ingest(0, 2, 2, 2).expect("begin 0..2");
        ooo_q.begin_async_ingest(2, 2, 2, 2).expect("begin 2..4");
        ooo_q
            .push_owned_rgba_frames(4, vec![vec![44u8; 16], vec![55u8; 16]])
            .expect("push 4..6 first");
        ooo_q.end_async_ingest(Ok(()));
        ooo_q
            .push_owned_rgba_frames(2, vec![vec![22u8; 16], vec![33u8; 16]])
            .expect("push 2..4 second");
        ooo_q.end_async_ingest(Ok(()));
        ooo_q
            .push_owned_rgba_frames(0, vec![vec![10u8; 16], vec![11u8; 16]])
            .expect("push 0..2 last");
        ooo_q.end_async_ingest(Ok(()));
        ooo_q.finish_input();

        set_thread_stream_queue(Some(Arc::downgrade(&ooo_q)));
        for (idx, expected_byte) in [10u8, 11, 22, 33, 44, 55].into_iter().enumerate() {
            let popped = ooo_q.pop_frame(idx).expect("pop ordered frame");
            assert!(popped.iter().all(|&b| b == expected_byte));
            crate::state::recycle_thread_stream_rgba_buf(popped);
        }
        set_thread_stream_queue(None);
    }
}
