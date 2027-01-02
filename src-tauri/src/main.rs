// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod config;
mod error;
mod fs_ops;
mod media;
mod mix;
mod search;
mod state;

use std::sync::atomic::Ordering;
use std::time::Duration;

use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize};

use crate::config::WindowGeometry;

const MIN_LOGICAL_WIDTH: f64 = 700.0;
const MIN_LOGICAL_HEIGHT: f64 = 560.0;
const DEFAULT_MAX_LOGICAL_WIDTH: f64 = 1360.0;
const DEFAULT_MAX_LOGICAL_HEIGHT: f64 = 860.0;
const CHROME_HEIGHT_LOGICAL: f64 = 40.0;

#[derive(Debug, Clone, Copy)]
pub(crate) struct MonitorRect {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) scale_factor: f64,
}

pub(crate) fn rect_intersection_area(
    ax: i32,
    ay: i32,
    aw: u32,
    ah: u32,
    bx: i32,
    by: i32,
    bw: u32,
    bh: u32,
) -> i64 {
    let x1 = (ax as i64).max(bx as i64);
    let y1 = (ay as i64).max(by as i64);
    let x2 = (ax as i64 + aw as i64).min(bx as i64 + bw as i64);
    let y2 = (ay as i64 + ah as i64).min(by as i64 + bh as i64);
    (x2 - x1).max(0) * (y2 - y1).max(0)
}

pub(crate) fn compute_clamped_window_geometry(
    saved: Option<&WindowGeometry>,
    monitors: &[MonitorRect],
    primary: Option<MonitorRect>,
) -> Option<WindowGeometry> {
    let chosen = if let Some(sw) = saved {
        monitors
            .iter()
            .copied()
            .filter_map(|m| {
                let area = rect_intersection_area(
                    sw.x, sw.y, sw.width, sw.height, m.x, m.y, m.width, m.height,
                );
                if area > 0 {
                    Some((area, m))
                } else {
                    None
                }
            })
            .max_by_key(|(area, _)| *area)
            .map(|(_, m)| m)
            .or(primary)
            .or_else(|| monitors.first().copied())?
    } else {
        primary.or_else(|| monitors.first().copied())?
    };

    let scale = chosen.scale_factor.max(1.0);
    let min_phys_w = ((MIN_LOGICAL_WIDTH * scale).round() as u32)
        .min(chosen.width)
        .max(1);
    let min_phys_h = ((MIN_LOGICAL_HEIGHT * scale).round() as u32)
        .min(chosen.height)
        .max(1);
    let chrome_h = (CHROME_HEIGHT_LOGICAL * scale).round() as u32;
    let max_inner_w = chosen.width.max(1);
    let max_inner_h = chosen
        .height
        .saturating_sub(chrome_h)
        .max(min_phys_h)
        .min(chosen.height)
        .max(1);

    if let Some(sw) = saved {
        let w = sw.width.clamp(min_phys_w, max_inner_w);
        let h = sw.height.clamp(min_phys_h, max_inner_h);
        let max_x = chosen.x + (chosen.width.saturating_sub(w) as i32);
        let max_y = chosen.y + (chosen.height.saturating_sub(h.saturating_add(chrome_h)) as i32);
        let x = sw.x.clamp(chosen.x, max_x.max(chosen.x));
        let y = sw.y.clamp(chosen.y, max_y.max(chosen.y));
        Some(WindowGeometry {
            x,
            y,
            width: w,
            height: h,
            maximized: sw.maximized,
        })
    } else {
        let cap_w = (DEFAULT_MAX_LOGICAL_WIDTH * scale).round() as u32;
        let cap_h = (DEFAULT_MAX_LOGICAL_HEIGHT * scale).round() as u32;
        let w = ((chosen.width as f64 * 0.82).round() as u32)
            .min(cap_w)
            .max(min_phys_w)
            .min(max_inner_w);
        let h = ((chosen.height as f64 * 0.82).round() as u32)
            .min(cap_h)
            .max(min_phys_h)
            .min(max_inner_h);
        let x = chosen.x + ((chosen.width.saturating_sub(w)) / 2) as i32;
        let y = chosen.y + ((chosen.height.saturating_sub(h.saturating_add(chrome_h))) / 2) as i32;
        Some(WindowGeometry {
            x,
            y,
            width: w,
            height: h,
            maximized: false,
        })
    }
}

pub(crate) fn monitor_to_rect(mon: &tauri::Monitor) -> MonitorRect {
    let wa = mon.work_area();
    MonitorRect {
        x: wa.position.x,
        y: wa.position.y,
        width: wa.size.width,
        height: wa.size.height,
        scale_factor: mon.scale_factor(),
    }
}

fn restore_and_bind_main_window(app: &tauri::App, saved_window: Option<WindowGeometry>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    let monitors: Vec<MonitorRect> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(monitor_to_rect)
        .collect();
    let primary = window
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| window.current_monitor().ok().flatten())
        .map(|m| monitor_to_rect(&m));

    if let Some(geom) = compute_clamped_window_geometry(saved_window.as_ref(), &monitors, primary) {
        let _ = window.set_size(PhysicalSize::new(geom.width, geom.height));
        let _ = window.set_position(PhysicalPosition::new(geom.x, geom.y));
        let state = app.state::<state::AppState>();
        {
            let mut guard = state
                .window_geometry
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *guard = Some(geom.clone());
        }
        // Defer maximize() and show() until frontend calls show_main_window (or fallback timer fires)
        // because calling maximize() while hidden on Win32 forces the window visible prematurely.
        state.pending_maximize.store(geom.maximized, Ordering::SeqCst);
    }

    let fallback_app = app.handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(1200));
        commands::fs::reveal_main_window(&fallback_app);
    });

    commands::windows::bind_window_lifecycle(app.handle(), &window, true);
}

fn main() {
    commands::updater::handle_startup_relaunch_and_cleanup();

    #[cfg(target_os = "windows")]
    {
        // Force Chromium/WebView2 engine to render in pure sRGB color space without monitor ICC distortion,
        // and disable HTTP disk caching so local embedded assets are always loaded fresh.
        std::env::set_var(
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "--force-color-profile=srgb --disable-http-cache",
        );
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            let cli_args: Vec<String> =
                commands::updater::filter_internal_cli_args(args.into_iter().skip(1));
            let mode = config::load_config().prefs.single_instance_mode;
            if mode.eq_ignore_ascii_case("window") {
                let bootstrap = commands::windows::WindowBootstrap {
                    kind: "cli".to_string(),
                    tabs: Vec::new(),
                    activate_index: 0,
                    cli_args,
                    pip_payload: None,
                };
                let app_clone = app.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let _ = commands::windows::spawn_app_window_internal(
                        &app_clone, bootstrap, None, None, None, None, false, false,
                    );
                });
                return;
            }
            let state = app.state::<state::AppState>();
            if let Some(target_label) = commands::windows::resolve_last_focused_window(app, &state)
            {
                if let Some(window) = app.get_webview_window(&target_label) {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                    state.record_window_focus(&target_label);
                }
                let _ = app.emit_to(target_label.as_str(), "single-instance", cli_args);
            }
        }))
        .register_asynchronous_uri_scheme_protocol("amemedia", |ctx, req, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let resp = commands::video::handle_amemedia_request(&app, req);
                responder.respond(resp);
            });
        })
        .setup(|app| {
            let initial_cfg = config::load_config();
            let saved_window = initial_cfg.window.clone();
            app.manage(state::AppState::new(app.handle().clone(), saved_window.clone()));
            restore_and_bind_main_window(app, saved_window);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // Filesystem, navigation, watchers, native dialogs & app exit / task guards (18)
            commands::fs::get_initial_paths,
            commands::fs::list_location,
            commands::fs::watch_location,
            commands::fs::unwatch_location,
            commands::fs::inspect_path,
            commands::fs::create_folder,
            commands::fs::rename_disk_item,
            commands::fs::delete_disk_items,
            commands::fs::pick_folder,
            commands::fs::pick_mix_files,
            commands::fs::pick_save_mix,
            commands::fs::open_in_os_explorer,
            commands::fs::open_url,
            commands::fs::show_main_window,
            commands::fs::force_exit_app,
            commands::fs::cancel_all_background_jobs,
            commands::fs::set_active_tasks_flag,
            commands::fs::confirm_abort_and_exit_app,
            commands::fs::write_os_file_clipboard,
            commands::fs::read_os_file_clipboard,
            commands::fs::probe_os_file_clipboard,
            commands::fs::clear_os_file_clipboard_if_seq,
            // Cross-platform self-updater (3)
            commands::updater::get_self_update_capability,
            commands::updater::start_self_update,
            commands::updater::cancel_self_update,
            // MIX archive mutations, unified transfer & swap recovery (10)
            commands::mix::create_mix,
            commands::mix::update_mix_options,
            commands::mix::verify_mix_checksum,
            commands::mix::rename_mix_entry,
            commands::mix::delete_mix_entries,
            commands::mix::duplicate_mix_entries,
            commands::mix::transfer_items,
            commands::mix::retry_swap_pending,
            commands::mix::save_pending_as_copy,
            commands::mix::cancel_pending_swap,
            // MIX diagnostics & non-destructive repair (2)
            commands::repair::analyze_mix_health,
            commands::repair::repair_mix_to_copy,
            // Parallel wildcard / regex search (2)
            commands::search::start_search,
            commands::search::cancel_search,
            // INI config, game detection & OS file associations (6)
            commands::config::load_app_config,
            commands::config::save_app_config,
            commands::config::detect_installed_games,
            commands::config::register_file_associations,
            commands::config::unregister_file_associations,
            commands::config::check_file_associations,
            // Images, palettes & viewer session pinning (11)
            commands::media::inspect_image,
            commands::media::preview_image_rgba,
            commands::media::read_palette,
            commands::media::discover_context_palettes,
            commands::media::pick_palette_file,
            commands::media::convert_palette,
            commands::media::save_edited_palette,
            commands::media::extract_palette_from_image,
            commands::media::preview_image_with_palette,
            commands::media::save_image_with_palette,
            commands::media::set_viewer_session_pinned,
            // Blank file creator (1)
            commands::create::create_blank_file,
            // Audio inspection, playback, conversion, clip clipboard & BAG/IDX banks (12)
            commands::audio::inspect_audio,
            commands::audio::decode_audio_wav,
            commands::audio::convert_audio,
            commands::audio::batch_convert_audio,
            commands::audio::copy_audio_clip_to_clipboard,
            commands::audio::read_audio_clip_from_clipboard,
            commands::audio::save_edited_audio_wav,
            commands::audio::inspect_bag_summary,
            commands::audio::create_bag,
            commands::audio::rename_bag_entry,
            commands::audio::delete_bag_entries,
            commands::audio::compact_bag,
            // Text, Hex, CSF string table, LMD, GMD & GMC inspection and editing (10)
            commands::inspect::stat_media_target,
            commands::inspect::read_text_preview,
            commands::inspect::save_text_file,
            commands::inspect::read_hex_chunk,
            commands::inspect::search_hex_bytes,
            commands::inspect::save_hex_patches,
            commands::inspect::parse_csf,
            commands::inspect::parse_lmd,
            commands::inspect::parse_gmd,
            commands::inspect::parse_gmc,
            // Video playback sessions, subtitles, frame extraction, streaming conversion, demux & preflight (21)
            commands::video::inspect_video,
            commands::video::open_video_session,
            commands::video::close_video_session,
            commands::video::load_video_subtitles_from_target,
            commands::video::pick_video_subtitle_file,
            commands::video::decode_video_frame,
            commands::video::decode_video_audio_wav,
            commands::video::save_video_frame_png,
            commands::video::start_video_convert_job,
            commands::video::create_video_staging_dir,
            commands::video::stage_video_frame,
            commands::video::stage_video_frames_raw,
            commands::video::start_staged_video_convert_job,
            commands::video::start_streaming_video_convert_job,
            commands::video::push_streaming_video_frames,
            commands::video::finish_streaming_video_input,
            commands::video::open_video_demux_session,
            commands::video::read_video_demux_packets,
            commands::video::close_video_demux_session,
            commands::video::get_video_convert_preflight_info,
            commands::video::cancel_video_job,
            // SHP sprite sessions, clipboard, export, conversion & frame editing (21)
            commands::shp::open_shp_session,
            commands::shp::close_shp_session,
            commands::shp::render_shp_frame,
            commands::shp::get_shp_frame_indices,
            commands::shp::render_shp_thumbnails,
            commands::shp::shp_clipboard_copy,
            commands::shp::shp_clipboard_info,
            commands::shp::shp_clipboard_clear,
            commands::shp::shp_clipboard_paste,
            commands::shp::export_shp_frames,
            commands::shp::export_shp_sprite_sheet,
            commands::shp::export_shp_gif,
            commands::shp::detect_image_sequence,
            commands::shp::create_shp_from_images,
            commands::shp::batch_convert_shp,
            commands::shp::shp_edit_frames,
            commands::shp::shp_insert_external_images,
            commands::shp::shp_save_session,
            commands::shp::shp_pick_external_images,
            commands::shp::shp_session_undo,
            commands::shp::shp_session_redo,
            // VXL / HVA / VPL 3D viewer, inspector, capture, exporter & editors (24)
            commands::vxl::inspect_vxl_assembly,
            commands::vxl::close_vxl_session,
            commands::vxl::get_vxl_part_mesh,
            commands::vxl::get_vxl_normal_tables,
            commands::vxl::read_vpl_binary,
            commands::vxl::generate_vpl_tables,
            commands::vxl::save_vpl_file,
            commands::vxl::create_new_vpl_file,
            commands::vxl::inspect_hva,
            commands::vxl::bind_vxl_hva,
            commands::vxl::pick_vxl_companion_file,
            commands::vxl::begin_vxl_capture,
            commands::vxl::push_vxl_capture_frame,
            commands::vxl::finish_vxl_capture,
            commands::vxl::cancel_vxl_capture,
            commands::vxl::export_vxl_geometry,
            commands::vxl::export_hva_data,
            commands::vxl::vxl_clipboard_copy,
            commands::vxl::vxl_clipboard_info,
            commands::vxl::vxl_clipboard_clear,
            commands::vxl::lookup_vxl_turret_offset,
            commands::vxl::edit_vxl_file,
            commands::vxl::edit_hva_file,
            commands::vxl::audit_vxl_batch,
            // CSF string table creator, editor, import/export & diff (7)
            commands::csf::save_csf_document,
            commands::csf::create_csf_file,
            commands::csf::csf_preview_import,
            commands::csf::csf_export_file,
            commands::csf::csf_diff_against,
            commands::csf::csf_pick_import_file,
            commands::csf::csf_pick_export_file,
            // Multi-window lifecycle, native PiP windows, tab transfer, merge, drop probing & task sync (17)
            commands::windows::get_window_label,
            commands::windows::take_window_bootstrap,
            commands::windows::list_app_windows,
            commands::windows::report_window_summary,
            commands::windows::create_app_window,
            commands::windows::transfer_tabs_to_window,
            commands::windows::request_merge_all_windows,
            commands::windows::probe_tab_drop_target,
            commands::windows::probe_file_drop_target,
            commands::windows::dispatch_file_drop,
            commands::windows::create_pip_window,
            commands::windows::list_pip_windows,
            commands::windows::control_pip_window,
            commands::windows::arrange_pip_windows,
            commands::windows::broadcast_tasks_snapshot,
            commands::windows::dispatch_tasks_action,
            commands::windows::request_tasks_snapshot,
            // TMP terrain inspection, rendering, pick & depth audit buffers, thumbs, editing, layers, clipboard & export (14)
            commands::tmp::open_tmp_session,
            commands::tmp::close_tmp_session,
            commands::tmp::render_tmp_composite,
            commands::tmp::render_tmp_tile_thumbs,
            commands::tmp::get_tmp_pick_buffer,
            commands::tmp::get_tmp_depth_audit_buffer,
            commands::tmp::update_tmp_tile_meta,
            commands::tmp::edit_tmp_structure,
            commands::tmp::undo_redo_tmp_session,
            commands::tmp::save_tmp_session,
            commands::tmp::export_tmp_png,
            commands::tmp::export_tmp_layer_png,
            commands::tmp::import_tmp_layer_image,
            commands::tmp::tmp_tile_clipboard,
            // Map inspector sessions, VFS probe, preview rendering, PreviewPack injection, image export & async jobs (10)
            commands::map::open_map_session,
            commands::map::close_map_session,
            commands::map::reload_map_session,
            commands::map::probe_map_vfs,
            commands::map::render_map_preview,
            commands::map::inject_map_preview,
            commands::map::export_map_image,
            commands::map::start_map_export_job,
            commands::map::start_map_inject_job,
            commands::map::cancel_map_job,
            // Font inspection, glyph editing, coverage, visual diff, conversion, TTF import & PNG export (14)
            commands::fnt::open_fnt_session,
            commands::fnt::close_fnt_session,
            commands::fnt::get_fnt_glyphs,
            commands::fnt::compare_fnt_sessions,
            commands::fnt::fnt_edit_op,
            commands::fnt::fnt_undo_redo,
            commands::fnt::fnt_check_coverage,
            commands::fnt::fnt_save_session,
            commands::fnt::fnt_convert_session,
            commands::fnt::list_system_fonts,
            commands::fnt::pick_font_face_file,
            commands::fnt::read_font_face_bytes,
            commands::fnt::pick_fnt_file,
            commands::fnt::export_fnt_png
        ])
        .run(tauri::generate_context!())
        .expect("error while running Advanced MIX Editor");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_window_geometry_defaults_and_clamping_across_dpi() {
        // 1080p at 150% DPI: work area 1920x1020
        let mon_1080_150 = MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1020,
            scale_factor: 1.5,
        };
        let def = compute_clamped_window_geometry(None, &[mon_1080_150], Some(mon_1080_150))
            .expect("default geometry");
        assert!(def.width <= mon_1080_150.width);
        assert!(def.height <= mon_1080_150.height);
        assert!(def.x >= 0 && def.y >= 0);
        assert!(!def.maximized);

        // Saved geometry on disconnected monitor -> falls back and clamps into primary
        let offscreen = WindowGeometry {
            x: 5000,
            y: -2000,
            width: 4000,
            height: 3000,
            maximized: true,
        };
        let clamped = compute_clamped_window_geometry(
            Some(&offscreen),
            &[mon_1080_150],
            Some(mon_1080_150),
        )
        .expect("clamped geometry");
        assert!(clamped.width <= mon_1080_150.width);
        assert!(clamped.height <= mon_1080_150.height);
        assert!(clamped.x >= mon_1080_150.x);
        assert!(clamped.y >= mon_1080_150.y);
        assert!(clamped.maximized);
    }
}
