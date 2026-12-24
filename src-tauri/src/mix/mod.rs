pub mod bag;
pub mod companion;
pub mod crypto;
pub mod gmd_data;
pub mod hash;
pub mod lmd;
pub mod reader;
pub mod repair;
pub mod sniff;
pub mod vfs;
pub mod writer;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MixGame {
    Td,
    Ra1,
    Ts,
    Ra2,
    Yr,
    Unknown,
}

impl MixGame {
    /// Convert to the numeric game ID stored inside `local mix database.dat`.
    pub fn to_lmd_game_id(self) -> u32 {
        match self {
            MixGame::Td => 0,
            MixGame::Ra1 => 1,
            MixGame::Ts => 2,
            MixGame::Ra2 => 5,
            MixGame::Yr => 6,
            MixGame::Unknown => 16,
        }
    }

    /// Decode the numeric game ID stored inside `local mix database.dat`.
    pub fn from_lmd_game_id(id: u32) -> Self {
        match id {
            0 => MixGame::Td,
            1 => MixGame::Ra1,
            2 | 15 => MixGame::Ts,
            5 => MixGame::Ra2,
            6 => MixGame::Yr,
            _ => MixGame::Unknown,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestedMixStep {
    pub id: u32,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Location {
    Dir {
        path: String,
    },
    Mix {
        #[serde(rename = "rootPath")]
        root_path: String,
        #[serde(rename = "nestedChain", default)]
        nested_chain: Vec<NestedMixStep>,
    },
    Bag {
        parent: Box<Location>,
        #[serde(rename = "bagName")]
        bag_name: String,
        #[serde(rename = "idxName")]
        idx_name: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BagMeta {
    pub bag_name: String,
    pub idx_name: String,
    pub display_name: String,
    pub sound_count: usize,
    pub bag_size: u64,
    pub idx_size: u64,
    pub used_bytes: u64,
    pub dead_bytes: u64,
    pub pcm_count: usize,
    pub ima_count: usize,
    pub paired: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BagEntryInfo {
    pub sample_rate: u32,
    pub channels: u16,
    pub flags: u32,
    pub chunk_size: u32,
    pub is_ima_adpcm: bool,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MixMeta {
    pub root_path: String,
    pub display_name: String,
    pub chain_label: String,
    pub game: MixGame,
    pub is_extended: bool,
    pub is_encrypted: bool,
    pub has_checksum: bool,
    pub checksum_valid: Option<bool>,
    pub has_lmd: bool,
    pub entry_count: usize,
    pub data_size: u64,
    pub file_size: u64,
    pub warnings: Vec<String>,
    pub has_structural_anomalies: bool,
    pub anomaly_summary: Option<String>,
    pub recovered_lmd_names_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListEntry {
    pub name: String,
    pub is_dir: bool,
    pub is_mix: bool,
    #[serde(default)]
    pub is_bag: bool,
    pub size: u64,
    pub file_type: String,
    pub id: Option<u32>,
    pub id_hex: Option<String>,
    pub offset: Option<u64>,
    pub name_known: bool,
    pub modified_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bag_entry_info: Option<BagEntryInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MixIndexEntry {
    pub id: u32,
    pub offset: u32,
    pub size: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChecksumReport {
    pub has_checksum: bool,
    pub valid: Option<bool>,
    pub expected_hex: Option<String>,
    pub actual_hex: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictPolicy {
    Ask,
    Overwrite,
    Skip,
    KeepBoth,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictItem {
    pub source_name: String,
    pub suggested_suffix_name: String,
    pub existing_size: u64,
    pub source_size: u64,
    pub is_unknown_id: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemResolution {
    pub source_name: String,
    pub action: String, // "overwrite" | "skip" | "keepBoth"
    pub custom_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferResult {
    pub status: String, // "ok" | "conflicts" | "swapLocked"
    pub transferred: usize,
    pub skipped: usize,
    pub created_names: Vec<String>,
    pub conflicts: Vec<ConflictItem>,
    pub pending_temp_path: Option<String>,
    pub target_path: Option<String>,
    pub lock_message: Option<String>,
    #[serde(skip)]
    pub transferred_source_indices: Vec<usize>,
}

impl TransferResult {
    pub fn ok(transferred: usize, skipped: usize, created_names: Vec<String>) -> Self {
        Self {
            status: "ok".to_string(),
            transferred,
            skipped,
            created_names,
            conflicts: Vec::new(),
            pending_temp_path: None,
            target_path: None,
            lock_message: None,
            transferred_source_indices: Vec::new(),
        }
    }

    pub fn with_transferred_indices(mut self, indices: Vec<usize>) -> Self {
        self.transferred_source_indices = indices;
        self
    }

    pub fn conflicts(conflicts: Vec<ConflictItem>) -> Self {
        Self {
            status: "conflicts".to_string(),
            transferred: 0,
            skipped: 0,
            created_names: Vec::new(),
            conflicts,
            pending_temp_path: None,
            target_path: None,
            lock_message: None,
            transferred_source_indices: Vec::new(),
        }
    }

    pub fn swap_locked(
        pending_temp_path: String,
        target_path: String,
        lock_message: String,
    ) -> Self {
        Self {
            status: "swapLocked".to_string(),
            transferred: 0,
            skipped: 0,
            created_names: Vec::new(),
            conflicts: Vec::new(),
            pending_temp_path: Some(pending_temp_path),
            target_path: Some(target_path),
            lock_message: Some(lock_message),
            transferred_source_indices: Vec::new(),
        }
    }
}
