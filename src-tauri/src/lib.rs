mod account_changes;
mod commands;
mod migrate;
mod opened;
#[cfg(target_os = "macos")]
mod pdf;
// Only macOS prints, but its tests run wherever CI does.
#[cfg(any(target_os = "macos", test))]
mod pdf_file;
mod quit;
mod refresh;
#[cfg(test)]
mod released_files;
mod settings;
mod storage;
mod tax_figures;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::SnapshotState::default())
        .manage(opened::Session::default())
        .manage(commands::HouseholdWrites::default())
        .manage(commands::MonteCarloState::default())
        .manage(quit::QuitState::default())
        .setup(|_app| {
            #[cfg(target_os = "macos")]
            quit::mac::install(_app.handle());
            Ok(())
        })
        .on_window_event(quit::on_window_event)
        .invoke_handler(tauri::generate_handler![
            commands::run_projection,
            commands::run_projections,
            commands::run_monte_carlos,
            commands::cancel_monte_carlo,
            commands::run_backtest,
            commands::run_backtest_cohort,
            commands::get_monte_carlo_limits,
            commands::load_plan,
            commands::create_plan,
            commands::create_sample_plan,
            commands::load_plan_named,
            commands::save_plan,
            commands::settle_accounts,
            commands::list_plans,
            commands::list_ignored_files,
            commands::list_unreadable_files,
            commands::restore_unreadable_file,
            commands::get_household,
            commands::set_active_plan,
            commands::duplicate_plan,
            commands::delete_plan,
            commands::list_snapshots,
            commands::restore_snapshot,
            commands::refresh_household,
            commands::get_presets,
            commands::get_tax_figures,
            commands::save_tax_figures,
            commands::engine_version,
            commands::get_storage_info,
            commands::choose_storage_dir,
            commands::set_storage_dir,
            commands::get_monte_carlo_paths,
            commands::set_monte_carlo_paths,
            commands::reveal_storage_dir,
            commands::export_plans,
            commands::export_text_file,
            commands::export_report_pdf,
            quit::watch_quit,
            quit::answer_quit,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
