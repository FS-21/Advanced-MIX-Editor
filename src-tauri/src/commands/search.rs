use std::sync::Arc;

use tauri::{AppHandle, State};

use crate::error::AmeResult;
use crate::search::{spawn_search, SearchScope};
use crate::state::AppState;

#[tauri::command]
pub fn start_search(
    app: AppHandle,
    state: State<'_, AppState>,
    search_id: String,
    query: String,
    use_regex: bool,
    include_nested_mix: bool,
    scopes: Vec<SearchScope>,
) -> AmeResult<()> {
    let cancel_flag = state.register_search(&search_id);
    if let Err(e) = spawn_search(
        app,
        search_id.clone(),
        query,
        use_regex,
        include_nested_mix,
        scopes,
        Arc::clone(&cancel_flag),
    ) {
        state.finish_search(&search_id, &cancel_flag);
        return Err(e);
    }
    Ok(())
}

#[tauri::command]
pub fn cancel_search(state: State<'_, AppState>, search_id: String) -> AmeResult<()> {
    state.cancel_search(&search_id);
    Ok(())
}
