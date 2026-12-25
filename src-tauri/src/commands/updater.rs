use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use flate2::read::DeflateDecoder;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::fs::save_tracked_window_geometry;
use crate::error::{AmeError, AmeResult};
#[cfg(target_os = "windows")]
use crate::state::strip_verbatim_prefix;
use crate::state::AppState;

pub const RELAUNCH_WAIT_PID_FLAG: &str = "--ame-relaunch-wait-pid";

const ALLOWED_RELEASE_URL_PREFIX: &str =
    "https://github.com/FS-21/Advanced-MIX-Editor/releases/download/";
const MAX_CHECKSUMS_BYTES: u64 = 256 * 1024;
const MAX_UPDATE_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;
const DOWNLOAD_BUF_SIZE: usize = 64 * 1024;
const PROGRESS_EMIT_INTERVAL_MS: u64 = 120;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfUpdateCapability {
    pub supported: bool,
    pub platform: String,
    pub install_kind: String,
    pub target_path: String,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfUpdateProgressEvent {
    pub phase: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelfUpdateResult {
    pub status: String,
    pub message: Option<String>,
}

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn create(tag: &str) -> AmeResult<Self> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "ame-update-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&path)?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        if self.path.exists() {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

struct ActiveUpdateGuard<'a> {
    state: &'a AppState,
}

impl<'a> Drop for ActiveUpdateGuard<'a> {
    fn drop(&mut self) {
        self.state
            .self_update_running
            .store(false, Ordering::SeqCst);
        self.state.self_update_cancel.store(false, Ordering::SeqCst);
    }
}

/// Pure-Rust streaming FIPS 180-4 SHA-256 implementation for release integrity verification.
pub(crate) struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    const INIT: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    pub(crate) fn new() -> Self {
        Self {
            state: Self::INIT,
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([block[j], block[j + 1], block[j + 2], block[j + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    pub(crate) fn update(&mut self, mut data: &[u8]) {
        self.total_len = self.total_len.saturating_add(data.len() as u64);
        if self.buf_len > 0 {
            let need = 64 - self.buf_len;
            if data.len() < need {
                self.buf[self.buf_len..self.buf_len + data.len()].copy_from_slice(data);
                self.buf_len += data.len();
                return;
            }
            self.buf[self.buf_len..64].copy_from_slice(&data[..need]);
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
            data = &data[need..];
        }

        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            Self::compress(&mut self.state, &block);
            data = &data[64..];
        }

        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    pub(crate) fn finalize_hex(mut self) -> String {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;

        if self.buf_len > 56 {
            for b in &mut self.buf[self.buf_len..64] {
                *b = 0;
            }
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
        }

        for b in &mut self.buf[self.buf_len..56] {
            *b = 0;
        }
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let block = self.buf;
        Self::compress(&mut self.state, &block);

        let mut out = String::with_capacity(64);
        for word in &self.state {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "{:08x}", word);
        }
        out
    }
}

fn constant_time_eq_ascii(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x.to_ascii_lowercase() ^ y.to_ascii_lowercase();
    }
    diff == 0
}

/// Validates that a self-update download URL strictly targets our official GitHub Releases path.
pub(crate) fn validate_release_asset_url(raw: &str) -> AmeResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '<' | '>' | '|' | '`' | '\\')
        })
    {
        return Err(AmeError::InvalidPath(
            "Invalid release download URL.".to_string(),
        ));
    }
    if trimmed.len() <= ALLOWED_RELEASE_URL_PREFIX.len()
        || !trimmed[..ALLOWED_RELEASE_URL_PREFIX.len()]
            .eq_ignore_ascii_case(ALLOWED_RELEASE_URL_PREFIX)
    {
        return Err(AmeError::InvalidPath(
            "Self-update downloads are restricted to official GitHub Release assets.".to_string(),
        ));
    }
    let rest = &trimmed[ALLOWED_RELEASE_URL_PREFIX.len()..];
    if rest.contains("..") || rest.starts_with('/') || !rest.contains('/') {
        return Err(AmeError::InvalidPath(
            "Malformed GitHub Release asset path.".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Extracts the expected 64-char SHA-256 hex digest for `asset_name` from a `SHA256SUMS*.txt` manifest.
pub(crate) fn parse_sha256sums_entry(manifest: &str, asset_name: &str) -> Option<String> {
    let wanted = asset_name.trim();
    if wanted.is_empty() {
        return None;
    }
    for line in manifest.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.splitn(2, |c: char| c.is_ascii_whitespace());
        let hash = parts.next()?.trim();
        let rest = parts.next()?.trim();
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let fname = rest
            .trim_start_matches('*')
            .trim_start_matches("./")
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
            .trim();
        if fname.eq_ignore_ascii_case(wanted) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

/// Filters out internal self-updater relaunch flags so AME never treats them as file arguments.
pub fn filter_internal_cli_args<I>(args: I) -> Vec<String>
where
    I: IntoIterator<Item = String>,
{
    let mut out = Vec::new();
    let mut skip_next = false;
    for arg in args {
        if skip_next {
            skip_next = false;
            continue;
        }
        if arg == RELAUNCH_WAIT_PID_FLAG {
            skip_next = true;
            continue;
        }
        if arg.starts_with(&format!("{RELAUNCH_WAIT_PID_FLAG}=")) {
            continue;
        }
        out.push(arg);
    }
    out
}

fn parse_relaunch_wait_pid_from_args<I>(args: I) -> Option<u32>
where
    I: IntoIterator<Item = String>,
{
    let mut expect_pid = false;
    for arg in args {
        if expect_pid {
            return arg.trim().parse::<u32>().ok().filter(|&p| p > 0);
        }
        if arg == RELAUNCH_WAIT_PID_FLAG {
            expect_pid = true;
            continue;
        }
        if let Some(val) = arg.strip_prefix(&format!("{RELAUNCH_WAIT_PID_FLAG}=")) {
            return val.trim().parse::<u32>().ok().filter(|&p| p > 0);
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn wait_for_pid_exit(pid: u32, max_wait: Duration) {
    use std::ffi::c_void;

    const SYNCHRONIZE: u32 = 0x0010_0000;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, millis: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    if pid == 0 || pid == std::process::id() {
        return;
    }
    // SAFETY: Standard Win32 wait on an exiting sibling process PID; handle is always closed.
    unsafe {
        let h = OpenProcess(SYNCHRONIZE, 0, pid);
        if !h.is_null() {
            let ms = max_wait.as_millis().min(u32::MAX as u128) as u32;
            let _ = WaitForSingleObject(h, ms);
            let _ = CloseHandle(h);
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn wait_for_pid_exit(pid: u32, max_wait: Duration) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if pid == 0 || pid == std::process::id() || pid > i32::MAX as u32 {
        return;
    }
    let deadline = Instant::now() + max_wait;
    while Instant::now() < deadline {
        // SAFETY: Signal 0 only checks whether the process still exists.
        let rc = unsafe { kill(pid as i32, 0) };
        if rc != 0 {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn sibling_with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

#[cfg(target_os = "macos")]
fn resolve_macos_app_bundle(exe_path: &Path) -> Option<PathBuf> {
    // Expected layout: /Applications/Advanced-MIX-Editor.app/Contents/MacOS/Advanced-MIX-Editor
    let macos_dir = exe_path.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let app_dir = contents_dir.parent()?;
    let ext = app_dir.extension()?.to_str()?;
    if ext.eq_ignore_ascii_case("app") {
        Some(app_dir.to_path_buf())
    } else {
        None
    }
}

fn cleanup_stale_update_backups_now() {
    #[cfg(target_os = "windows")]
    {
        if let Ok(exe) = std::env::current_exe() {
            let clean = strip_verbatim_prefix(&exe);
            let old_path = sibling_with_suffix(&clean, ".ame-old");
            let new_path = sibling_with_suffix(&clean, ".ame-new");
            if old_path.exists() || new_path.exists() {
                std::thread::spawn(move || {
                    for _ in 0..24 {
                        if old_path.exists() {
                            let _ = fs::remove_file(&old_path);
                        }
                        if new_path.exists() {
                            let _ = fs::remove_file(&new_path);
                        }
                        if !old_path.exists() && !new_path.exists() {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(150));
                    }
                });
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(appimage) = std::env::var_os("APPIMAGE") {
            let p = PathBuf::from(appimage);
            let new_path = sibling_with_suffix(&p, ".ame-new");
            if new_path.exists() {
                let _ = fs::remove_file(&new_path);
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(app_dir) = resolve_macos_app_bundle(&exe) {
                let old_dir = sibling_with_suffix(&app_dir, ".ame-old");
                let new_dir = sibling_with_suffix(&app_dir, ".ame-new");
                if old_dir.exists() || new_dir.exists() {
                    std::thread::spawn(move || {
                        for _ in 0..20 {
                            if old_dir.exists() {
                                let _ = fs::remove_dir_all(&old_dir);
                            }
                            if new_dir.exists() {
                                let _ = fs::remove_dir_all(&new_dir);
                            }
                            if !old_dir.exists() && !new_dir.exists() {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(150));
                        }
                    });
                }
            }
        }
    }
}

/// Runs at the very start of `main()` before `tauri-plugin-single-instance` registers its lock:
/// waits for an exiting predecessor PID during relaunch and removes `.ame-old` / `.ame-new` siblings.
pub fn handle_startup_relaunch_and_cleanup() {
    if let Some(wait_pid) = parse_relaunch_wait_pid_from_args(std::env::args().skip(1)) {
        wait_for_pid_exit(wait_pid, Duration::from_secs(8));
        // Brief grace period so the OS finishes releasing file locks and single-instance sockets.
        std::thread::sleep(Duration::from_millis(150));
    }
    cleanup_stale_update_backups_now();
}

fn dir_is_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let probe = dir.join(format!(".ame-upd-probe-{}-{}", std::process::id(), nanos));
    match File::create(&probe) {
        Ok(f) => {
            drop(f);
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(not(target_os = "windows"))]
fn find_command_in_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for name in names {
        for dir in std::env::split_paths(&path_var) {
            let cand = dir.join(name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

fn probe_self_update_capability_inner() -> SelfUpdateCapability {
    #[cfg(target_os = "windows")]
    {
        let exe = match std::env::current_exe() {
            Ok(p) => strip_verbatim_prefix(&p),
            Err(_) => {
                return SelfUpdateCapability {
                    supported: false,
                    platform: "windows".to_string(),
                    install_kind: "windows_portable".to_string(),
                    target_path: String::new(),
                    reason: Some("unsupportedPlatform".to_string()),
                };
            }
        };
        let parent = exe.parent().unwrap_or_else(|| Path::new("."));
        let writable = dir_is_writable(parent);
        SelfUpdateCapability {
            supported: writable,
            platform: "windows".to_string(),
            install_kind: "windows_portable".to_string(),
            target_path: exe.to_string_lossy().to_string(),
            reason: if writable {
                None
            } else {
                Some("notWritable".to_string())
            },
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(appimage_os) = std::env::var_os("APPIMAGE") {
            let appimage = PathBuf::from(appimage_os);
            if appimage.is_file() {
                let parent = appimage.parent().unwrap_or_else(|| Path::new("."));
                if !dir_is_writable(parent) {
                    return SelfUpdateCapability {
                        supported: false,
                        platform: "linux".to_string(),
                        install_kind: "linux_appimage".to_string(),
                        target_path: appimage.to_string_lossy().to_string(),
                        reason: Some("notWritable".to_string()),
                    };
                }
                if find_command_in_path(&["curl", "wget"]).is_none() {
                    return SelfUpdateCapability {
                        supported: false,
                        platform: "linux".to_string(),
                        install_kind: "linux_appimage".to_string(),
                        target_path: appimage.to_string_lossy().to_string(),
                        reason: Some("missingHttpTool".to_string()),
                    };
                }
                return SelfUpdateCapability {
                    supported: true,
                    platform: "linux".to_string(),
                    install_kind: "linux_appimage".to_string(),
                    target_path: appimage.to_string_lossy().to_string(),
                    reason: None,
                };
            }
        }
        let target = std::env::current_exe()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        SelfUpdateCapability {
            supported: false,
            platform: "linux".to_string(),
            install_kind: "linux_package".to_string(),
            target_path: target,
            reason: Some("systemPackage".to_string()),
        }
    }

    #[cfg(target_os = "macos")]
    {
        let exe = match std::env::current_exe() {
            Ok(p) => p,
            Err(_) => {
                return SelfUpdateCapability {
                    supported: false,
                    platform: "macos".to_string(),
                    install_kind: "unsupported".to_string(),
                    target_path: String::new(),
                    reason: Some("unsupportedPlatform".to_string()),
                };
            }
        };
        let Some(app_dir) = resolve_macos_app_bundle(&exe) else {
            return SelfUpdateCapability {
                supported: false,
                platform: "macos".to_string(),
                install_kind: "unsupported".to_string(),
                target_path: exe.to_string_lossy().to_string(),
                reason: Some("unsupportedPlatform".to_string()),
            };
        };
        let target_str = app_dir.to_string_lossy().to_string();
        if target_str.starts_with("/Volumes/") {
            return SelfUpdateCapability {
                supported: false,
                platform: "macos".to_string(),
                install_kind: "macos_readonly".to_string(),
                target_path: target_str,
                reason: Some("readOnlyVolume".to_string()),
            };
        }
        let parent = app_dir.parent().unwrap_or_else(|| Path::new("/"));
        if !dir_is_writable(parent) {
            return SelfUpdateCapability {
                supported: false,
                platform: "macos".to_string(),
                install_kind: "macos_readonly".to_string(),
                target_path: target_str,
                reason: Some("notWritable".to_string()),
            };
        }
        let has_tools = Path::new("/usr/bin/curl").is_file() && Path::new("/usr/bin/tar").is_file();
        SelfUpdateCapability {
            supported: has_tools,
            platform: "macos".to_string(),
            install_kind: "macos_app".to_string(),
            target_path: target_str,
            reason: if has_tools {
                None
            } else {
                Some("missingHttpTool".to_string())
            },
        }
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        SelfUpdateCapability {
            supported: false,
            platform: "other".to_string(),
            install_kind: "unsupported".to_string(),
            target_path: String::new(),
            reason: Some("unsupportedPlatform".to_string()),
        }
    }
}

#[cfg(target_os = "windows")]
mod https_download {
    use std::ffi::c_void;
    use std::io::Write;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};

    use crate::error::{AmeError, AmeResult};

    use super::{Sha256, DOWNLOAD_BUF_SIZE};

    const WINHTTP_ACCESS_TYPE_DEFAULT_PROXY: u32 = 0;
    const WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY: u32 = 4;
    const WINHTTP_FLAG_SECURE: u32 = 0x0080_0000;
    const WINHTTP_OPTION_REDIRECT_POLICY: u32 = 88;
    const WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP: u32 = 1;
    const WINHTTP_QUERY_CONTENT_LENGTH: u32 = 5;
    const WINHTTP_QUERY_STATUS_CODE: u32 = 19;
    const WINHTTP_QUERY_FLAG_NUMBER: u32 = 0x2000_0000;

    #[link(name = "winhttp")]
    extern "system" {
        fn WinHttpOpen(
            agent: *const u16,
            access_type: u32,
            proxy_name: *const u16,
            proxy_bypass: *const u16,
            flags: u32,
        ) -> *mut c_void;
        fn WinHttpSetTimeouts(
            handle: *mut c_void,
            resolve_ms: i32,
            connect_ms: i32,
            send_ms: i32,
            recv_ms: i32,
        ) -> i32;
        fn WinHttpConnect(
            session: *mut c_void,
            server_name: *const u16,
            server_port: u16,
            reserved: u32,
        ) -> *mut c_void;
        fn WinHttpOpenRequest(
            connect: *mut c_void,
            verb: *const u16,
            object_name: *const u16,
            version: *const u16,
            referrer: *const u16,
            accept_types: *const *const u16,
            flags: u32,
        ) -> *mut c_void;
        fn WinHttpSetOption(
            handle: *mut c_void,
            option: u32,
            buffer: *const c_void,
            buffer_len: u32,
        ) -> i32;
        fn WinHttpSendRequest(
            request: *mut c_void,
            headers: *const u16,
            headers_len: u32,
            optional: *mut c_void,
            optional_len: u32,
            total_len: u32,
            context: usize,
        ) -> i32;
        fn WinHttpReceiveResponse(request: *mut c_void, reserved: *mut c_void) -> i32;
        fn WinHttpQueryHeaders(
            request: *mut c_void,
            info_level: u32,
            name: *const u16,
            buffer: *mut c_void,
            buffer_len: *mut u32,
            index: *mut u32,
        ) -> i32;
        fn WinHttpReadData(
            request: *mut c_void,
            buffer: *mut c_void,
            to_read: u32,
            read: *mut u32,
        ) -> i32;
        fn WinHttpCloseHandle(handle: *mut c_void) -> i32;
    }

    struct WinHttpHandle(*mut c_void);

    impl Drop for WinHttpHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: Valid WinHTTP handle owned exclusively by this guard.
                unsafe {
                    let _ = WinHttpCloseHandle(self.0);
                }
            }
        }
    }

    fn to_wide_nul(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn split_https_host_path(url: &str) -> AmeResult<(String, String)> {
        let rest = url
            .strip_prefix("https://")
            .or_else(|| url.strip_prefix("HTTPS://"))
            .ok_or_else(|| AmeError::InvalidPath("Only HTTPS URLs are supported.".to_string()))?;
        let slash = rest.find('/').ok_or_else(|| {
            AmeError::InvalidPath("HTTPS URL is missing a request path.".to_string())
        })?;
        let host = &rest[..slash];
        let path = &rest[slash..];
        if host.is_empty() || host.contains('@') || host.contains(':') {
            return Err(AmeError::InvalidPath(
                "Invalid HTTPS host for self-update.".to_string(),
            ));
        }
        Ok((host.to_string(), path.to_string()))
    }

    pub fn download_streaming<W, F>(
        url: &str,
        expected_total: u64,
        max_bytes: u64,
        cancel_flag: &AtomicBool,
        writer: &mut W,
        mut on_progress: F,
    ) -> AmeResult<(u64, String)>
    where
        W: Write,
        F: FnMut(u64, u64),
    {
        let (host, path) = split_https_host_path(url)?;
        let ua_w = to_wide_nul(&format!("Advanced-MIX-Editor/{}", env!("CARGO_PKG_VERSION")));
        let host_w = to_wide_nul(&host);
        let verb_w = to_wide_nul("GET");
        let path_w = to_wide_nul(&path);

        // SAFETY: All pointers are NUL-terminated UTF-16 buffers valid across each synchronous WinHTTP call,
        // and all returned handles are owned by RAII WinHttpHandle guards.
        unsafe {
            let mut session_ptr = WinHttpOpen(
                ua_w.as_ptr(),
                WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                ptr::null(),
                ptr::null(),
                0,
            );
            if session_ptr.is_null() {
                session_ptr = WinHttpOpen(
                    ua_w.as_ptr(),
                    WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                    ptr::null(),
                    ptr::null(),
                    0,
                );
            }
            if session_ptr.is_null() {
                return Err(AmeError::Io(
                    "Failed to initialize Windows HTTP session (WinHTTP).".to_string(),
                ));
            }
            let session = WinHttpHandle(session_ptr);
            let _ = WinHttpSetTimeouts(session.0, 15_000, 15_000, 30_000, 60_000);

            let conn_ptr = WinHttpConnect(session.0, host_w.as_ptr(), 443, 0);
            if conn_ptr.is_null() {
                return Err(AmeError::Io(format!("Failed to connect to '{}'.", host)));
            }
            let conn = WinHttpHandle(conn_ptr);

            let req_ptr = WinHttpOpenRequest(
                conn.0,
                verb_w.as_ptr(),
                path_w.as_ptr(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                WINHTTP_FLAG_SECURE,
            );
            if req_ptr.is_null() {
                return Err(AmeError::Io(
                    "Failed to open HTTPS request (WinHTTP).".to_string(),
                ));
            }
            let req = WinHttpHandle(req_ptr);

            // Allow cross-host HTTPS redirects (github.com -> objects.githubusercontent.com)
            // while strictly blocking HTTPS-to-HTTP downgrade.
            let redir_policy: u32 = WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP;
            let _ = WinHttpSetOption(
                req.0,
                WINHTTP_OPTION_REDIRECT_POLICY,
                (&redir_policy as *const u32).cast::<c_void>(),
                std::mem::size_of::<u32>() as u32,
            );

            if cancel_flag.load(Ordering::SeqCst) {
                return Err(AmeError::Cancelled);
            }

            if WinHttpSendRequest(req.0, ptr::null(), 0, ptr::null_mut(), 0, 0, 0) == 0 {
                return Err(AmeError::Io(format!(
                    "Failed to send HTTPS request ({}).",
                    std::io::Error::last_os_error()
                )));
            }
            if WinHttpReceiveResponse(req.0, ptr::null_mut()) == 0 {
                return Err(AmeError::Io(format!(
                    "Failed to receive HTTPS response ({}).",
                    std::io::Error::last_os_error()
                )));
            }

            let mut status_code: u32 = 0;
            let mut status_len: u32 = std::mem::size_of::<u32>() as u32;
            if WinHttpQueryHeaders(
                req.0,
                WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                ptr::null(),
                (&mut status_code as *mut u32).cast::<c_void>(),
                &mut status_len,
                ptr::null_mut(),
            ) == 0
            {
                return Err(AmeError::Io(
                    "Could not read HTTP status code from update server.".to_string(),
                ));
            }
            if !(200..300).contains(&status_code) {
                return Err(AmeError::Io(format!(
                    "Update server returned HTTP status {}.",
                    status_code
                )));
            }

            let mut cl_buf = [0u16; 64];
            let mut cl_bytes = (cl_buf.len() * 2) as u32;
            let header_total = if WinHttpQueryHeaders(
                req.0,
                WINHTTP_QUERY_CONTENT_LENGTH,
                ptr::null(),
                cl_buf.as_mut_ptr().cast::<c_void>(),
                &mut cl_bytes,
                ptr::null_mut(),
            ) != 0
            {
                let units = (cl_bytes as usize / 2).min(cl_buf.len());
                String::from_utf16_lossy(&cl_buf[..units])
                    .trim_matches('\0')
                    .trim()
                    .parse::<u64>()
                    .unwrap_or(0)
            } else {
                0
            };
            let total_bytes = if header_total > 0 {
                header_total
            } else {
                expected_total
            };
            if total_bytes > max_bytes {
                return Err(AmeError::Io(format!(
                    "Update file size ({total_bytes} bytes) exceeds safety limit ({max_bytes} bytes)."
                )));
            }

            let mut hasher = Sha256::new();
            let mut downloaded: u64 = 0;
            let mut buf = vec![0u8; DOWNLOAD_BUF_SIZE];
            on_progress(0, total_bytes);

            loop {
                if cancel_flag.load(Ordering::SeqCst) {
                    return Err(AmeError::Cancelled);
                }
                let mut read_now: u32 = 0;
                if WinHttpReadData(
                    req.0,
                    buf.as_mut_ptr().cast::<c_void>(),
                    buf.len() as u32,
                    &mut read_now,
                ) == 0
                {
                    return Err(AmeError::Io(format!(
                        "Download interrupted ({}).",
                        std::io::Error::last_os_error()
                    )));
                }
                if read_now == 0 {
                    break;
                }
                let slice = &buf[..read_now as usize];
                downloaded = downloaded.saturating_add(slice.len() as u64);
                if downloaded > max_bytes {
                    return Err(AmeError::Io(format!(
                        "Downloaded data exceeded safety limit ({max_bytes} bytes)."
                    )));
                }
                hasher.update(slice);
                writer.write_all(slice)?;
                on_progress(downloaded, total_bytes);
            }

            writer.flush()?;
            Ok((downloaded, hasher.finalize_hex()))
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod https_download {
    use std::io::{Read, Write};
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};

    use crate::error::{AmeError, AmeResult};

    use super::{find_command_in_path, Sha256, DOWNLOAD_BUF_SIZE};

    pub fn download_streaming<W, F>(
        url: &str,
        expected_total: u64,
        max_bytes: u64,
        cancel_flag: &AtomicBool,
        writer: &mut W,
        mut on_progress: F,
    ) -> AmeResult<(u64, String)>
    where
        W: Write,
        F: FnMut(u64, u64),
    {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err(AmeError::Cancelled);
        }
        let ua = format!("Advanced-MIX-Editor/{}", env!("CARGO_PKG_VERSION"));
        let wget_ua_arg = format!("--user-agent={ua}");
        let mut child = if let Some(curl) = find_command_in_path(&["curl"]) {
            Command::new(curl)
                .args([
                    "-fSL",
                    "--proto",
                    "=https",
                    "--tlsv1.2",
                    "--connect-timeout",
                    "15",
                    "--max-redirs",
                    "10",
                    "-A",
                    ua.as_str(),
                    url,
                ])
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?
        } else if let Some(wget) = find_command_in_path(&["wget"]) {
            Command::new(wget)
                .args([
                    "-qO-",
                    "--https-only",
                    "--timeout=15",
                    "--max-redirect=10",
                    wget_ua_arg.as_str(),
                    url,
                ])
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()?
        } else {
            return Err(AmeError::Io(
                "Neither curl nor wget is installed for HTTPS download.".to_string(),
            ));
        };

        let mut stdout = child.stdout.take().ok_or_else(|| {
            AmeError::Io("Failed to capture download stream stdout.".to_string())
        })?;

        let mut hasher = Sha256::new();
        let mut downloaded: u64 = 0;
        let mut buf = vec![0u8; DOWNLOAD_BUF_SIZE];
        on_progress(0, expected_total);

        loop {
            if cancel_flag.load(Ordering::SeqCst) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(AmeError::Cancelled);
            }
            let n = stdout.read(&mut buf)?;
            if n == 0 {
                break;
            }
            let slice = &buf[..n];
            downloaded = downloaded.saturating_add(n as u64);
            if downloaded > max_bytes {
                let _ = child.kill();
                let _ = child.wait();
                return Err(AmeError::Io(format!(
                    "Downloaded data exceeded safety limit ({max_bytes} bytes)."
                )));
            }
            hasher.update(slice);
            writer.write_all(slice)?;
            on_progress(downloaded, expected_total);
        }

        let status = child.wait()?;
        if !status.success() {
            return Err(AmeError::Io(format!(
                "HTTPS download failed (exit code {:?}).",
                status.code()
            )));
        }
        writer.flush()?;
        Ok((downloaded, hasher.finalize_hex()))
    }
}

/// Validates that a staged Windows binary has a valid MZ + PE signature.
#[allow(dead_code)]
pub(crate) fn validate_pe_executable(path: &Path) -> AmeResult<()> {
    let mut f = File::open(path)?;
    let len = f.metadata()?.len();
    if len < 0x40 {
        return Err(AmeError::InvalidPath(
            "Downloaded executable is truncated.".to_string(),
        ));
    }
    let mut dos = [0u8; 64];
    f.read_exact(&mut dos)?;
    if &dos[0..2] != b"MZ" {
        return Err(AmeError::InvalidPath(
            "Downloaded file is not a valid Windows executable (missing MZ header).".to_string(),
        ));
    }
    let pe_off = u32::from_le_bytes([dos[60], dos[61], dos[62], dos[63]]) as u64;
    if pe_off + 4 > len {
        return Err(AmeError::InvalidPath(
            "Downloaded Windows executable has an invalid PE header offset.".to_string(),
        ));
    }
    f.seek(SeekFrom::Start(pe_off))?;
    let mut sig = [0u8; 4];
    f.read_exact(&mut sig)?;
    if &sig != b"PE\0\0" {
        return Err(AmeError::InvalidPath(
            "Downloaded file is not a valid Windows PE executable.".to_string(),
        ));
    }
    Ok(())
}

/// Validates that a staged Linux AppImage begins with an ELF magic header.
#[allow(dead_code)]
pub(crate) fn validate_elf_executable(path: &Path) -> AmeResult<()> {
    let mut f = File::open(path)?;
    let mut magic = [0u8; 4];
    f.read_exact(&mut magic)?;
    if &magic != b"\x7fELF" {
        return Err(AmeError::InvalidPath(
            "Downloaded AppImage is not a valid ELF executable.".to_string(),
        ));
    }
    Ok(())
}

/// Extracts the single `.exe` payload from a standard ZIP archive using its Central Directory,
/// verifying both CRC-32 and uncompressed size while rejecting path traversal entries.
#[allow(dead_code)]
pub(crate) fn extract_exe_from_zip(zip_path: &Path, dest_exe_path: &Path) -> AmeResult<u64> {
    let mut file = File::open(zip_path)?;
    let file_len = file.metadata()?.len();
    if file_len < 22 {
        return Err(AmeError::DecodeError(
            "Update ZIP archive is truncated.".to_string(),
        ));
    }

    // Locate End of Central Directory (EOCD) record within the trailing 64 KiB + 22 bytes.
    let search_len = file_len.min(65_557) as usize;
    file.seek(SeekFrom::Start(file_len - search_len as u64))?;
    let mut tail = vec![0u8; search_len];
    file.read_exact(&mut tail)?;

    let eocd_rel = (0..=tail.len() - 22)
        .rev()
        .find(|&i| tail[i..i + 4] == [0x50, 0x4b, 0x05, 0x06])
        .ok_or_else(|| {
            AmeError::DecodeError("Update ZIP archive is missing End of Central Directory.".into())
        })?;

    let eocd = &tail[eocd_rel..];
    let cd_entries = u16::from_le_bytes([eocd[10], eocd[11]]) as usize;
    let cd_size = u32::from_le_bytes([eocd[12], eocd[13], eocd[14], eocd[15]]) as u64;
    let cd_offset = u32::from_le_bytes([eocd[16], eocd[17], eocd[18], eocd[19]]) as u64;

    if cd_offset.saturating_add(cd_size) > file_len {
        return Err(AmeError::DecodeError(
            "Update ZIP central directory bounds exceed archive size.".to_string(),
        ));
    }

    file.seek(SeekFrom::Start(cd_offset))?;
    let mut cd = vec![0u8; cd_size as usize];
    file.read_exact(&mut cd)?;

    let mut pos = 0usize;
    let mut chosen: Option<(u16, u32, u64, u64, u64)> = None;
    for _ in 0..cd_entries {
        if pos + 46 > cd.len() || cd[pos..pos + 4] != [0x50, 0x4b, 0x01, 0x02] {
            return Err(AmeError::DecodeError(
                "Corrupt ZIP central directory header.".to_string(),
            ));
        }
        let method = u16::from_le_bytes([cd[pos + 10], cd[pos + 11]]);
        let expected_crc = u32::from_le_bytes([cd[pos + 16], cd[pos + 17], cd[pos + 18], cd[pos + 19]]);
        let comp_size = u32::from_le_bytes([cd[pos + 20], cd[pos + 21], cd[pos + 22], cd[pos + 23]]) as u64;
        let uncomp_size = u32::from_le_bytes([cd[pos + 24], cd[pos + 25], cd[pos + 26], cd[pos + 27]]) as u64;
        let name_len = u16::from_le_bytes([cd[pos + 28], cd[pos + 29]]) as usize;
        let extra_len = u16::from_le_bytes([cd[pos + 30], cd[pos + 31]]) as usize;
        let comment_len = u16::from_le_bytes([cd[pos + 32], cd[pos + 33]]) as usize;
        let lfh_offset = u32::from_le_bytes([cd[pos + 42], cd[pos + 43], cd[pos + 44], cd[pos + 45]]) as u64;

        let name_start = pos + 46;
        let name_end = name_start + name_len;
        if name_end + extra_len + comment_len > cd.len() {
            return Err(AmeError::DecodeError(
                "Truncated ZIP central directory entry.".to_string(),
            ));
        }
        let name = String::from_utf8_lossy(&cd[name_start..name_end]);
        pos = name_end + extra_len + comment_len;

        if name.contains("..") || name.starts_with('/') || name.starts_with('\\') || name.contains(':') {
            return Err(AmeError::InvalidPath(format!(
                "Unsafe path '{}' inside update ZIP.",
                name
            )));
        }
        if name.to_ascii_lowercase().ends_with(".exe") {
            if uncomp_size > MAX_UPDATE_ARCHIVE_BYTES {
                return Err(AmeError::DecodeError(
                    "Extracted executable size exceeds safety limit.".to_string(),
                ));
            }
            chosen = Some((method, expected_crc, comp_size, uncomp_size, lfh_offset));
            break;
        }
    }

    let (method, expected_crc, comp_size, uncomp_size, lfh_offset) = chosen.ok_or_else(|| {
        AmeError::DecodeError("No Windows executable (.exe) found inside update ZIP.".to_string())
    })?;

    if lfh_offset + 30 > file_len {
        return Err(AmeError::DecodeError(
            "ZIP local file header offset out of bounds.".to_string(),
        ));
    }
    file.seek(SeekFrom::Start(lfh_offset))?;
    let mut lfh = [0u8; 30];
    file.read_exact(&mut lfh)?;
    if lfh[0..4] != [0x50, 0x4b, 0x03, 0x04] {
        return Err(AmeError::DecodeError(
            "Invalid ZIP local file header signature.".to_string(),
        ));
    }
    let lfh_name_len = u16::from_le_bytes([lfh[26], lfh[27]]) as u64;
    let lfh_extra_len = u16::from_le_bytes([lfh[28], lfh[29]]) as u64;
    let data_offset = lfh_offset
        .saturating_add(30)
        .saturating_add(lfh_name_len)
        .saturating_add(lfh_extra_len);
    if data_offset.saturating_add(comp_size) > file_len {
        return Err(AmeError::DecodeError(
            "ZIP compressed payload exceeds archive bounds.".to_string(),
        ));
    }

    file.seek(SeekFrom::Start(data_offset))?;
    let limited = BufReader::with_capacity(DOWNLOAD_BUF_SIZE, file).take(comp_size);

    let out_file = File::create(dest_exe_path)?;
    let mut writer = BufWriter::with_capacity(DOWNLOAD_BUF_SIZE, out_file);
    let mut crc_hasher = crc32fast::Hasher::new();
    let mut written: u64 = 0;
    let mut buf = vec![0u8; DOWNLOAD_BUF_SIZE];

    let copy_res: AmeResult<()> = (|| {
        match method {
            0 => {
                let mut reader = limited;
                loop {
                    let n = reader.read(&mut buf)?;
                    if n == 0 {
                        break;
                    }
                    written = written.saturating_add(n as u64);
                    if written > MAX_UPDATE_ARCHIVE_BYTES {
                        return Err(AmeError::DecodeError(
                            "ZIP payload exceeded maximum allowed size.".to_string(),
                        ));
                    }
                    crc_hasher.update(&buf[..n]);
                    writer.write_all(&buf[..n])?;
                }
            }
            8 => {
                let mut decoder = DeflateDecoder::new(limited);
                loop {
                    let n = decoder.read(&mut buf)?;
                    if n == 0 {
                        break;
                    }
                    written = written.saturating_add(n as u64);
                    if written > MAX_UPDATE_ARCHIVE_BYTES {
                        return Err(AmeError::DecodeError(
                            "Inflated ZIP payload exceeded maximum allowed size.".to_string(),
                        ));
                    }
                    crc_hasher.update(&buf[..n]);
                    writer.write_all(&buf[..n])?;
                }
            }
            other => {
                return Err(AmeError::UnsupportedFormat(format!(
                    "Unsupported ZIP compression method {}.",
                    other
                )));
            }
        }
        writer.flush()?;
        let inner = writer
            .into_inner()
            .map_err(|e| AmeError::Io(e.into_error().to_string()))?;
        inner.sync_all()?;
        Ok(())
    })();

    if let Err(err) = copy_res {
        let _ = fs::remove_file(dest_exe_path);
        return Err(err);
    }

    let actual_crc = crc_hasher.finalize();
    if written != uncomp_size || actual_crc != expected_crc {
        let _ = fs::remove_file(dest_exe_path);
        return Err(AmeError::DecodeError(format!(
            "Update ZIP integrity check failed (CRC {:08X} != {:08X} or size {} != {}).",
            actual_crc, expected_crc, written, uncomp_size
        )));
    }

    Ok(written)
}

/// Atomically swaps a running file (`target`) with `staged_new` using a `.ame-old` backup,
/// rolling back cleanly if the second rename fails.
#[allow(dead_code)]
pub(crate) fn swap_executable_with_backup(
    target: &Path,
    staged_new: &Path,
    old_backup: &Path,
) -> AmeResult<()> {
    if old_backup.exists() {
        let _ = fs::remove_file(old_backup);
    }
    fs::rename(target, old_backup).map_err(|e| {
        AmeError::Io(format!(
            "Could not move current executable '{}' aside: {}",
            target.display(),
            e
        ))
    })?;
    if let Err(e) = fs::rename(staged_new, target) {
        let _ = fs::rename(old_backup, target);
        return Err(AmeError::Io(format!(
            "Could not place updated executable at '{}': {} (original restored).",
            target.display(),
            e
        )));
    }
    Ok(())
}

fn emit_progress(
    app: &AppHandle,
    phase: &str,
    downloaded_bytes: u64,
    total_bytes: u64,
    message: Option<String>,
) {
    let percent = if total_bytes > 0 {
        ((downloaded_bytes.saturating_mul(100) / total_bytes).min(100)) as u8
    } else if phase == "relaunching" {
        100
    } else {
        0
    };
    let _ = app.emit(
        "self-update-progress",
        SelfUpdateProgressEvent {
            phase: phase.to_string(),
            downloaded_bytes,
            total_bytes,
            percent,
            message,
        },
    );
}

#[tauri::command]
pub fn get_self_update_capability() -> SelfUpdateCapability {
    probe_self_update_capability_inner()
}

#[tauri::command]
pub fn cancel_self_update(state: State<'_, AppState>) -> bool {
    if state.self_update_running.load(Ordering::SeqCst) {
        state.self_update_cancel.store(true, Ordering::SeqCst);
        true
    } else {
        false
    }
}

#[tauri::command]
pub async fn start_self_update(
    app: AppHandle,
    asset_url: String,
    asset_name: String,
    checksums_url: String,
    expected_size: Option<u64>,
) -> AmeResult<SelfUpdateResult> {
    let valid_asset_url = validate_release_asset_url(&asset_url)?;
    let valid_checksums_url = validate_release_asset_url(&checksums_url)?;
    let clean_asset_name = asset_name.trim().to_string();
    if clean_asset_name.is_empty()
        || clean_asset_name.contains('/')
        || clean_asset_name.contains('\\')
        || clean_asset_name.contains("..")
    {
        return Err(AmeError::InvalidName(
            "Invalid release asset filename.".to_string(),
        ));
    }

    let cap = probe_self_update_capability_inner();
    if !cap.supported {
        return Err(AmeError::Io(format!(
            "In-place self-update is not available for this installation ({}).",
            cap.reason.as_deref().unwrap_or("unsupported")
        )));
    }

    {
        let state = app.state::<AppState>();
        if state
            .self_update_running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(AmeError::Io(
                "An update download is already in progress.".to_string(),
            ));
        }
        state.self_update_cancel.store(false, Ordering::SeqCst);
    }

    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app_clone.state::<AppState>();
        let _active_guard = ActiveUpdateGuard { state: &state };

        // Download and parse SHA256SUMS manifest before fetching the binary archive.
        emit_progress(&app_clone, "downloading_checksum", 0, 0, None);
        let mut manifest_bytes: Vec<u8> = Vec::new();
        let manifest_res = https_download::download_streaming(
            &valid_checksums_url,
            0,
            MAX_CHECKSUMS_BYTES,
            &state.self_update_cancel,
            &mut manifest_bytes,
            |_, _| {},
        );
        if let Err(err) = manifest_res {
            if matches!(err, AmeError::Cancelled) {
                emit_progress(&app_clone, "cancelled", 0, 0, None);
                return Ok(SelfUpdateResult {
                    status: "cancelled".to_string(),
                    message: None,
                });
            }
            emit_progress(&app_clone, "error", 0, 0, Some(err.to_string()));
            return Err(err);
        }

        let manifest_text = String::from_utf8_lossy(&manifest_bytes);
        let expected_sha256 = parse_sha256sums_entry(&manifest_text, &clean_asset_name)
            .ok_or_else(|| {
                let err = AmeError::DecodeError(format!(
                    "Checksum entry for '{}' was not found in SHA256SUMS manifest.",
                    clean_asset_name
                ));
                emit_progress(&app_clone, "error", 0, 0, Some(err.to_string()));
                err
            })?;

        // Stream the release package into an isolated temp directory while hashing SHA-256 on the fly.
        let temp_dir = TempDirGuard::create("pkg")?;
        let download_path = temp_dir.path().join(&clean_asset_name);
        let est_size = expected_size.unwrap_or(0);
        emit_progress(&app_clone, "downloading", 0, est_size, None);

        let mut last_emit = Instant::now() - Duration::from_millis(PROGRESS_EMIT_INTERVAL_MS);
        let download_outcome = {
            let file = File::create(&download_path)?;
            let mut writer = BufWriter::with_capacity(DOWNLOAD_BUF_SIZE, file);
            https_download::download_streaming(
                &valid_asset_url,
                est_size,
                MAX_UPDATE_ARCHIVE_BYTES,
                &state.self_update_cancel,
                &mut writer,
                |done, total| {
                    if last_emit.elapsed() >= Duration::from_millis(PROGRESS_EMIT_INTERVAL_MS)
                        || (total > 0 && done >= total)
                    {
                        last_emit = Instant::now();
                        emit_progress(&app_clone, "downloading", done, total, None);
                    }
                },
            )
        };

        let (downloaded_bytes, actual_sha256) = match download_outcome {
            Ok(v) => v,
            Err(AmeError::Cancelled) => {
                emit_progress(&app_clone, "cancelled", 0, est_size, None);
                return Ok(SelfUpdateResult {
                    status: "cancelled".to_string(),
                    message: None,
                });
            }
            Err(err) => {
                emit_progress(&app_clone, "error", 0, est_size, Some(err.to_string()));
                return Err(err);
            }
        };

        emit_progress(
            &app_clone,
            "verifying",
            downloaded_bytes,
            downloaded_bytes,
            None,
        );
        if !constant_time_eq_ascii(&actual_sha256, &expected_sha256) {
            let err = AmeError::DecodeError(
                "SHA-256 verification failed: downloaded file does not match release checksum."
                    .to_string(),
            );
            emit_progress(&app_clone, "error", downloaded_bytes, downloaded_bytes, Some(err.to_string()));
            return Err(err);
        }

        if state.self_update_cancel.load(Ordering::SeqCst) {
            emit_progress(&app_clone, "cancelled", downloaded_bytes, downloaded_bytes, None);
            return Ok(SelfUpdateResult {
                status: "cancelled".to_string(),
                message: None,
            });
        }

        emit_progress(
            &app_clone,
            "extracting",
            downloaded_bytes,
            downloaded_bytes,
            None,
        );

        let apply_res = apply_staged_update_and_relaunch(
            &app_clone,
            &state,
            &cap,
            &download_path,
            &clean_asset_name,
            temp_dir,
            downloaded_bytes,
        );
        if let Err(ref err) = apply_res {
            emit_progress(
                &app_clone,
                "error",
                downloaded_bytes,
                downloaded_bytes,
                Some(err.to_string()),
            );
        }
        apply_res
    })
    .await
    .map_err(|e| AmeError::Io(format!("Task join error: {}", e)))?
}

fn prepare_graceful_shutdown_before_relaunch(state: &AppState) {
    state.app_closing_confirmed.store(true, Ordering::SeqCst);
    state.cancel_all_background_jobs();
    state.cleanup_all_video_staging_dirs();
    state.cleanup_os_clipboard_staging_dir();
    save_tracked_window_geometry(state);
}

#[allow(unused_variables)]
fn apply_staged_update_and_relaunch(
    app: &AppHandle,
    state: &AppState,
    cap: &SelfUpdateCapability,
    download_path: &Path,
    asset_name: &str,
    temp_dir: TempDirGuard,
    downloaded_bytes: u64,
) -> AmeResult<SelfUpdateResult> {
    let target = PathBuf::from(&cap.target_path);
    let current_pid = std::process::id().to_string();

    #[cfg(target_os = "windows")]
    {
        let staged_new = sibling_with_suffix(&target, ".ame-new");
        let old_backup = sibling_with_suffix(&target, ".ame-old");
        if staged_new.exists() {
            let _ = fs::remove_file(&staged_new);
        }

        if asset_name.to_ascii_lowercase().ends_with(".zip") {
            extract_exe_from_zip(download_path, &staged_new)?;
        } else {
            fs::copy(download_path, &staged_new)?;
        }
        if let Err(err) = validate_pe_executable(&staged_new) {
            let _ = fs::remove_file(&staged_new);
            return Err(err);
        }

        // Remove downloaded ZIP and temp directory before swapping executables.
        drop(temp_dir);

        emit_progress(app, "applying", downloaded_bytes, downloaded_bytes, None);
        if let Err(err) = swap_executable_with_backup(&target, &staged_new, &old_backup) {
            let _ = fs::remove_file(&staged_new);
            return Err(err);
        }

        emit_progress(app, "relaunching", downloaded_bytes, downloaded_bytes, None);
        prepare_graceful_shutdown_before_relaunch(state);

        if let Err(err) = std::process::Command::new(&target)
            .arg(RELAUNCH_WAIT_PID_FLAG)
            .arg(&current_pid)
            .spawn()
        {
            // Keep the updated binary in place so next launch uses it, and report spawn error.
            return Err(AmeError::Io(format!(
                "Update installed, but failed to relaunch '{}': {}",
                target.display(),
                err
            )));
        }

        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(120));
            std::process::exit(0);
        });
        return Ok(SelfUpdateResult {
            status: "relaunching".to_string(),
            message: None,
        });
    }

    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;

        let staged_new = sibling_with_suffix(&target, ".ame-new");
        if staged_new.exists() {
            let _ = fs::remove_file(&staged_new);
        }
        fs::copy(download_path, &staged_new)?;
        if let Err(err) = validate_elf_executable(&staged_new) {
            let _ = fs::remove_file(&staged_new);
            return Err(err);
        }
        let mut perms = fs::metadata(&staged_new)?.permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&staged_new, perms)?;
        drop(temp_dir);

        emit_progress(app, "applying", downloaded_bytes, downloaded_bytes, None);
        if let Err(err) = fs::rename(&staged_new, &target) {
            let _ = fs::remove_file(&staged_new);
            return Err(AmeError::Io(format!(
                "Could not replace AppImage '{}': {}",
                target.display(),
                err
            )));
        }

        emit_progress(app, "relaunching", downloaded_bytes, downloaded_bytes, None);
        prepare_graceful_shutdown_before_relaunch(state);

        if let Err(err) = std::process::Command::new(&target)
            .arg(RELAUNCH_WAIT_PID_FLAG)
            .arg(&current_pid)
            .spawn()
        {
            return Err(AmeError::Io(format!(
                "Update installed, but failed to relaunch '{}': {}",
                target.display(),
                err
            )));
        }

        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(120));
            std::process::exit(0);
        });
        return Ok(SelfUpdateResult {
            status: "relaunching".to_string(),
            message: None,
        });
    }

    #[cfg(target_os = "macos")]
    {
        let unpack_dir = temp_dir.path().join("unpack");
        fs::create_dir_all(&unpack_dir)?;
        let tar_status = std::process::Command::new("/usr/bin/tar")
            .arg("-xzf")
            .arg(download_path)
            .arg("-C")
            .arg(&unpack_dir)
            .status()?;
        if !tar_status.success() {
            return Err(AmeError::DecodeError(
                "Failed to extract macOS .app.tar.gz update archive.".to_string(),
            ));
        }

        let mut extracted_app: Option<PathBuf> = None;
        for entry_res in fs::read_dir(&unpack_dir)? {
            let entry = entry_res?;
            let p = entry.path();
            if p.is_dir()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.eq_ignore_ascii_case("app"))
                    .unwrap_or(false)
            {
                extracted_app = Some(p);
                break;
            }
        }
        let extracted_app = extracted_app.ok_or_else(|| {
            AmeError::DecodeError(
                "No .app bundle was found inside the macOS update archive.".to_string(),
            )
        })?;
        if !extracted_app.join("Contents").join("Info.plist").is_file()
            || !extracted_app.join("Contents").join("MacOS").is_dir()
        {
            return Err(AmeError::DecodeError(
                "Extracted macOS .app bundle is missing Contents/Info.plist or MacOS.".to_string(),
            ));
        }

        let staged_new = sibling_with_suffix(&target, ".ame-new");
        let old_backup = sibling_with_suffix(&target, ".ame-old");
        if staged_new.exists() {
            let _ = fs::remove_dir_all(&staged_new);
        }
        // Move or copy the unpacked .app alongside the target bundle so final swap is atomic.
        if fs::rename(&extracted_app, &staged_new).is_err() {
            let cp_status = std::process::Command::new("/bin/cp")
                .arg("-a")
                .arg(&extracted_app)
                .arg(&staged_new)
                .status()?;
            if !cp_status.success() {
                let _ = fs::remove_dir_all(&staged_new);
                return Err(AmeError::Io(
                    "Could not stage extracted macOS .app bundle next to installation.".to_string(),
                ));
            }
        }
        drop(temp_dir);

        emit_progress(app, "applying", downloaded_bytes, downloaded_bytes, None);
        if old_backup.exists() {
            let _ = fs::remove_dir_all(&old_backup);
        }
        fs::rename(&target, &old_backup).map_err(|e| {
            let _ = fs::remove_dir_all(&staged_new);
            AmeError::Io(format!(
                "Could not move current app bundle '{}' aside: {}",
                target.display(),
                e
            ))
        })?;
        if let Err(e) = fs::rename(&staged_new, &target) {
            let _ = fs::rename(&old_backup, &target);
            let _ = fs::remove_dir_all(&staged_new);
            return Err(AmeError::Io(format!(
                "Could not place updated app bundle at '{}': {} (original restored).",
                target.display(),
                e
            )));
        }

        emit_progress(app, "relaunching", downloaded_bytes, downloaded_bytes, None);
        prepare_graceful_shutdown_before_relaunch(state);

        if let Err(err) = std::process::Command::new("/usr/bin/open")
            .arg("-n")
            .arg(&target)
            .arg("--args")
            .arg(RELAUNCH_WAIT_PID_FLAG)
            .arg(&current_pid)
            .spawn()
        {
            return Err(AmeError::Io(format!(
                "Update installed, but failed to relaunch '{}': {}",
                target.display(),
                err
            )));
        }

        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(120));
            std::process::exit(0);
        });
        return Ok(SelfUpdateResult {
            status: "relaunching".to_string(),
            message: None,
        });
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        drop(temp_dir);
        Err(AmeError::UnsupportedFormat(
            "Self-update is not supported on this platform.".to_string(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::DeflateEncoder;
    use flate2::Compression;

    fn build_minimal_pe_bytes(body_extra: &[u8]) -> Vec<u8> {
        let mut out = vec![0u8; 0x80];
        out[0] = b'M';
        out[1] = b'Z';
        out[60..64].copy_from_slice(&0x80u32.to_le_bytes());
        out.extend_from_slice(b"PE\0\0");
        out.extend_from_slice(body_extra);
        out
    }

    fn build_single_file_zip(name: &str, payload: &[u8], deflate: bool) -> Vec<u8> {
        let crc = crc32fast::hash(payload);
        let (method, comp): (u16, Vec<u8>) = if deflate {
            let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
            enc.write_all(payload).unwrap();
            (8, enc.finish().unwrap())
        } else {
            (0, payload.to_vec())
        };
        let name_bytes = name.as_bytes();
        let mut out = Vec::new();
        // Local File Header
        out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&(comp.len() as u32).to_le_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(&comp);

        let cd_offset = out.len() as u32;
        // Central Directory Header
        out.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]);
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&(comp.len() as u32).to_le_bytes());
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(name_bytes);
        let cd_size = (out.len() as u32) - cd_offset;

        // End of Central Directory
        out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06]);
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn test_sha256_nist_fips_180_4_vectors() {
        let mut empty = Sha256::new();
        empty.update(b"");
        assert_eq!(
            empty.finalize_hex(),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );

        let mut abc = Sha256::new();
        abc.update(b"a");
        abc.update(b"bc");
        assert_eq!(
            abc.finalize_hex(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );

        let mut multi = Sha256::new();
        multi.update(b"abcdbcdecdefdefgefghfghighijhijk");
        multi.update(b"ijkljklmklmnlmnomnopnopq");
        assert_eq!(
            multi.finalize_hex(),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn test_release_url_allowlist_and_sha256sums_parser() {
        assert!(validate_release_asset_url(
            "https://github.com/FS-21/Advanced-MIX-Editor/releases/download/v1.1.1/Advanced-MIX-Editor.zip"
        )
        .is_ok());
        assert!(validate_release_asset_url(
            "http://github.com/FS-21/Advanced-MIX-Editor/releases/download/v1.1.1/Advanced-MIX-Editor.zip"
        )
        .is_err());
        assert!(validate_release_asset_url(
            "https://evil.example.com/FS-21/Advanced-MIX-Editor/releases/download/v1.1.1/a.zip"
        )
        .is_err());
        assert!(validate_release_asset_url(
            "https://github.com/FS-21/Advanced-MIX-Editor/releases/download/../evil.zip"
        )
        .is_err());

        let manifest = "\
# generated by CI
0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  Advanced-MIX-Editor.exe
ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef0123456789 *./Advanced-MIX-Editor.zip
";
        assert_eq!(
            parse_sha256sums_entry(manifest, "Advanced-MIX-Editor.zip").as_deref(),
            Some("abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789")
        );
        assert!(parse_sha256sums_entry(manifest, "missing.dmg").is_none());
    }

    #[test]
    fn test_zip_extract_deflate_store_pe_validation_and_traversal_reject() {
        let dir = TempDirGuard::create("zip-test").unwrap();
        let pe = build_minimal_pe_bytes(b"AME_TEST_PAYLOAD_1234567890_REPEATED_REPEATED");

        for deflate in [false, true] {
            let zip_bytes = build_single_file_zip("Advanced-MIX-Editor.exe", &pe, deflate);
            let zip_path = dir.path().join(if deflate { "d.zip" } else { "s.zip" });
            let out_path = dir.path().join(if deflate { "d.exe" } else { "s.exe" });
            fs::write(&zip_path, &zip_bytes).unwrap();
            let written = extract_exe_from_zip(&zip_path, &out_path).unwrap();
            assert_eq!(written, pe.len() as u64);
            assert_eq!(fs::read(&out_path).unwrap(), pe);
            assert!(validate_pe_executable(&out_path).is_ok());
        }

        // Reject ZIP path traversal
        let bad_zip = build_single_file_zip("../evil.exe", &pe, false);
        let bad_zip_path = dir.path().join("bad.zip");
        let bad_out = dir.path().join("bad.exe");
        fs::write(&bad_zip_path, &bad_zip).unwrap();
        assert!(extract_exe_from_zip(&bad_zip_path, &bad_out).is_err());
        assert!(!bad_out.exists());

        // Reject non-PE garbage
        let not_pe = dir.path().join("fake.exe");
        fs::write(&not_pe, b"not an executable at all").unwrap();
        assert!(validate_pe_executable(&not_pe).is_err());

        // Swap + backup verification
        let live = dir.path().join("app.exe");
        let staged = dir.path().join("app.exe.ame-new");
        let backup = dir.path().join("app.exe.ame-old");
        fs::write(&live, b"OLD_BIN").unwrap();
        fs::write(&staged, b"NEW_BIN").unwrap();
        swap_executable_with_backup(&live, &staged, &backup).unwrap();
        assert_eq!(fs::read(&live).unwrap(), b"NEW_BIN");
        assert_eq!(fs::read(&backup).unwrap(), b"OLD_BIN");
        assert!(!staged.exists());
    }

    #[test]
    fn test_filter_and_parse_internal_relaunch_cli_args() {
        let raw = vec![
            RELAUNCH_WAIT_PID_FLAG.to_string(),
            "4242".to_string(),
            "C:\\Games\\ra2md.mix".to_string(),
        ];
        assert_eq!(parse_relaunch_wait_pid_from_args(raw.clone()), Some(4242));
        assert_eq!(
            filter_internal_cli_args(raw),
            vec!["C:\\Games\\ra2md.mix".to_string()]
        );
    }
}
