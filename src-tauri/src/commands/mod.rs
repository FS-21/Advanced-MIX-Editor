pub mod audio;
pub mod config;
pub mod create;
pub mod csf;
pub mod fnt;
pub mod fs;
pub mod inspect;
pub mod io_helpers;
pub mod map;
pub mod media;
pub mod mix;
pub mod repair;
pub mod search;
pub mod shp;
pub mod tmp;
pub mod updater;
pub mod video;
pub mod vxl;
pub mod windows;

#[allow(unused_imports)]
pub use audio::*;
#[allow(unused_imports)]
pub use config::*;
#[allow(unused_imports)]
pub use create::*;
#[allow(unused_imports)]
pub use csf::*;
#[allow(unused_imports)]
pub use fnt::*;
#[allow(unused_imports)]
pub use fs::*;
#[allow(unused_imports)]
pub use inspect::*;
#[allow(unused_imports)]
pub use map::*;
#[allow(unused_imports)]
pub use media::*;
#[allow(unused_imports)]
pub use mix::*;
#[allow(unused_imports)]
pub use repair::*;
#[allow(unused_imports)]
pub use search::*;
#[allow(unused_imports)]
pub use shp::*;
#[allow(unused_imports)]
pub use tmp::*;
#[allow(unused_imports)]
pub use updater::*;
#[allow(unused_imports)]
pub use video::*;
#[allow(unused_imports)]
pub use vxl::*;
#[allow(unused_imports)]
pub use windows::*;

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::error::{AmeError, AmeResult};
use crate::mix::{Location, NestedMixStep};
use crate::state::{canonical_clean_path, normalize_root_key, AppState};

/// Extracts and validates a `Location::Mix`, returning its clean canonical root path and nested chain.
pub(crate) fn resolve_mix_location(
    location: Location,
    cmd_name: &str,
) -> AmeResult<(PathBuf, Vec<NestedMixStep>)> {
    let Location::Mix {
        root_path,
        nested_chain,
    } = location
    else {
        return Err(AmeError::InvalidPath(format!(
            "{} requires a MIX location.",
            cmd_name
        )));
    };

    let raw_root = Path::new(&root_path);
    if !raw_root.exists() {
        return Err(AmeError::NotFound(root_path));
    }

    Ok((canonical_clean_path(raw_root), nested_chain))
}

/// Validates an optimistic generation token before executing a MIX mutation.
pub(crate) fn check_expected_generation(
    state: &AppState,
    root_key: &str,
    expected: Option<u64>,
) -> AmeResult<()> {
    state.check_expected_generation(root_key, expected)
}

/// Stamps both a file path and its parent directory to suppress self-triggered OS watcher echoes.
pub(crate) fn stamp_path_and_parent(state: &AppState, path: &Path) {
    let clean = canonical_clean_path(path);
    let key = normalize_root_key(&clean.to_string_lossy());
    if !key.is_empty() {
        state.stamp_internal_write(&key);
    }
    if let Some(parent) = clean.parent() {
        let p_key = normalize_root_key(&parent.to_string_lossy());
        if !p_key.is_empty() {
            state.stamp_internal_write(&p_key);
        }
    }
}

/// Acquires locks on sorted unique root keys to prevent deadlocks across cross-MIX transfers.
pub(crate) fn lock_sorted_roots(state: &AppState, keys: &BTreeSet<String>) -> Vec<Arc<Mutex<()>>> {
    keys.iter().map(|k| state.root_lock(k)).collect()
}
