//! Saving what is unsaved before the app quits (#249).
//!
//! Edits reach the disk 0.3 seconds after the last one, so quitting inside
//! that gap used to drop them. Every way of quitting now asks the frontend,
//! which owns the unsaved edits, and waits for its answer.
//!
//! macOS has two ways out, and holding one back does not hold back the other:
//!
//! - **Closing the window** (the red button, Cmd+W, File → Close Window) is
//!   Tauri's `CloseRequested`; the app exits once its last window is gone.
//! - **Quitting** (Cmd+Q, the app menu, the Dock, logging out, shutting down)
//!   is AppKit's `terminate:`. Tauri never hears of it in time: `tao` does not
//!   implement `applicationShouldTerminate:`, so neither `ExitRequested` nor
//!   `prevent_exit` is involved. `mac::install` adds that method.
//!
//! The frontend is not trusted to answer. If it hasn't loaded, the app quits
//! at once; if it has crashed or is stuck, `TIME_LIMIT` runs out.

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Duration;

use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

/// How long the frontend has to save and answer, which normally takes
/// milliseconds. It asks the user about a save that is stuck after three
/// seconds (`SLOW_SAVE_MS` in `planStore.ts`), so this only runs out when the
/// frontend itself is stuck. Short enough that nobody reaches for Force Quit.
const TIME_LIMIT: Duration = Duration::from_secs(5);

/// What the main thread gets after that to quit in the normal way. Most
/// commands that read or write files run on it, so a disk that stops
/// answering can have it blocked.
const LAST_RESORT: Duration = Duration::from_secs(1);

#[derive(Default)]
pub struct QuitState {
    /// How to reach the frontend; none until it has loaded.
    frontend: Mutex<Option<Channel<()>>>,
    progress: Mutex<Progress>,
}

/// Where the app is between being asked to quit and quitting.
#[derive(Default)]
struct Progress {
    phase: Phase,
    /// Counts the times the frontend was asked, so that a time limit only
    /// ends the attempt it was started for.
    attempt: u32,
    /// macOS asked, and is owed an answer (`NSTerminateLater`).
    macos_waits: bool,
}

#[derive(Default, Clone, Copy, PartialEq, Debug)]
enum Phase {
    #[default]
    Running,
    /// The frontend was asked and has not answered.
    Asked,
    /// Decided. Nothing holds a quit back any more.
    Quitting,
}

/// What to do about being asked to quit.
#[derive(PartialEq, Debug)]
enum Next {
    QuitNow,
    /// Wait, having asked the frontend. Carries the attempt's number.
    Ask(u32),
    /// Wait for the answer already on its way.
    Wait,
}

/// An attempt has ended. The app quits or carries on, and macOS is told which
/// if it was the one asking.
#[derive(PartialEq, Debug)]
struct Outcome {
    quit: bool,
    tell_macos: bool,
}

impl Progress {
    fn ask(&mut self, by_macos: bool) -> Next {
        if self.phase == Phase::Quitting {
            return Next::QuitNow;
        }
        self.macos_waits |= by_macos;
        if self.phase == Phase::Asked {
            return Next::Wait;
        }
        self.phase = Phase::Asked;
        self.attempt += 1;
        Next::Ask(self.attempt)
    }

    /// The frontend's answer. A yes counts even when nothing is waiting for
    /// it: that is the user discarding edits after an earlier no.
    fn answer(&mut self, quit: bool) -> Option<Outcome> {
        match (self.phase, quit) {
            (Phase::Quitting, _) | (Phase::Running, false) => None,
            _ => Some(self.end(quit)),
        }
    }

    fn time_is_up(&mut self, attempt: u32) -> Option<Outcome> {
        (self.phase == Phase::Asked && self.attempt == attempt).then(|| self.end(true))
    }

    fn end(&mut self, quit: bool) -> Outcome {
        self.phase = if quit {
            Phase::Quitting
        } else {
            Phase::Running
        };
        Outcome {
            quit,
            tell_macos: std::mem::take(&mut self.macos_waits),
        }
    }
}

/// A poisoned lock must not stop the app from quitting.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The user, or macOS, wants the app to quit. True if it has to wait: the
/// frontend was asked, and `finish` ends it.
fn hold(app: &AppHandle, by_macos: bool) -> bool {
    let state = app.state::<QuitState>();
    let Some(frontend) = lock(&state.frontend).clone() else {
        return false;
    };
    let next = lock(&state.progress).ask(by_macos);
    if let Next::Ask(attempt) = next {
        let app = app.clone();
        // Not on this thread, which is the main one and may be inside a
        // window event.
        thread::spawn(move || {
            if frontend.send(()).is_ok() {
                thread::sleep(TIME_LIMIT);
            }
            let outcome = lock(&app.state::<QuitState>().progress).time_is_up(attempt);
            if let Some(outcome) = outcome {
                finish(&app, outcome);
                thread::sleep(LAST_RESORT);
                std::process::exit(0);
            }
        });
    }
    next != Next::QuitNow
}

fn finish(app: &AppHandle, outcome: Outcome) {
    #[cfg(target_os = "macos")]
    if outcome.tell_macos {
        mac::reply(outcome.quit);
        return;
    }
    if outcome.quit {
        app.exit(0);
    }
}

/// Tells the backend that the frontend is up, and how to ask it to quit.
#[tauri::command]
pub fn watch_quit(state: tauri::State<QuitState>, on_quit: Channel<()>) {
    *lock(&state.frontend) = Some(on_quit);
}

/// The frontend's answer: `quit` once nothing unsaved is left, or not, which
/// also stops the time limit. It says no as soon as it has a question for the
/// user, who may take as long as they like, and yes if they then discard.
#[tauri::command]
pub fn answer_quit(window: tauri::WebviewWindow, state: tauri::State<QuitState>, quit: bool) {
    if !quit {
        // Quitting from the Dock doesn't bring the window up, and the
        // question is in it. A hidden app has to be shown before its window
        // can take the focus.
        #[cfg(target_os = "macos")]
        let _ = window.app_handle().show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    let outcome = lock(&state.progress).answer(quit);
    if let Some(outcome) = outcome {
        finish(window.app_handle(), outcome);
    }
}

/// Holds back closing the window, which quits the app.
pub fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
        if hold(window.app_handle(), false) {
            api.prevent_close();
        }
    }
}

#[cfg(target_os = "macos")]
pub mod mac {
    use std::sync::OnceLock;

    use dispatch2::DispatchQueue;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{ffi, sel, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSApplicationTerminateReply};
    use tauri::AppHandle;

    /// The delegate method below gets no context of its own.
    static APP: OnceLock<AppHandle> = OnceLock::new();

    /// Adds `applicationShouldTerminate:` to the app delegate `tao` made.
    /// Call it on the main thread, once the app has launched.
    ///
    /// If `tao` ever brings its own, this adds nothing and says so: quitting
    /// works as it did, without waiting for a save.
    pub fn install(app: &AppHandle) {
        let _ = APP.set(app.clone());
        let added = MainThreadMarker::new()
            .and_then(|mtm| NSApplication::sharedApplication(mtm).delegate())
            .is_some_and(|delegate| {
                let delegate: &AnyObject = (*delegate).as_ref();
                let class: *const AnyClass = delegate.class();
                // Safety: the function has the signature the encoding gives
                // (an integer, from the receiver, the selector and an
                // object), which is AppKit's for this method. The class is
                // registered and never freed, and adding a method to it is
                // allowed at any time.
                unsafe {
                    let method: Imp = std::mem::transmute::<
                        extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> _,
                        Imp,
                    >(should_terminate);
                    ffi::class_addMethod(
                        class.cast_mut(),
                        sel!(applicationShouldTerminate:),
                        method,
                        c"Q@:@".as_ptr(),
                    )
                    .as_bool()
                }
            });
        if !added {
            eprintln!("quit: could not hold back quitting, so a last-moment edit may be lost");
        }
    }

    /// "Later" rather than "no", so that logging out or shutting down waits
    /// for the save and then carries on. A no would call it off.
    extern "C-unwind" fn should_terminate(
        _: &AnyObject,
        _: Sel,
        _: *mut AnyObject,
    ) -> NSApplicationTerminateReply {
        match APP.get() {
            Some(app) if super::hold(app, true) => NSApplicationTerminateReply::TerminateLater,
            _ => NSApplicationTerminateReply::TerminateNow,
        }
    }

    /// Gives macOS the answer `should_terminate` put off. Through the main
    /// queue and not Tauri's `run_on_main_thread`, whose closures run inside
    /// `tao`'s event handler, which terminating enters again.
    pub fn reply(quit: bool) {
        DispatchQueue::main().exec_async(move || {
            if let Some(mtm) = MainThreadMarker::new() {
                NSApplication::sharedApplication(mtm).replyToApplicationShouldTerminate(quit);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const QUIT: Outcome = Outcome {
        quit: true,
        tell_macos: false,
    };

    #[test]
    fn a_quit_waits_for_the_answer_and_then_nothing_holds_it_back() {
        let mut progress = Progress::default();
        assert_eq!(progress.ask(false), Next::Ask(1));
        assert_eq!(progress.answer(true), Some(QUIT));
        // What closing the last window or `app.exit` leads to.
        assert_eq!(progress.ask(true), Next::QuitNow);
    }

    #[test]
    fn quitting_again_while_waiting_asks_only_once() {
        let mut progress = Progress::default();
        assert_eq!(progress.ask(false), Next::Ask(1));
        assert_eq!(progress.ask(false), Next::Wait);
        assert_eq!(progress.answer(true), Some(QUIT));
        assert_eq!(progress.answer(true), None);
    }

    #[test]
    fn macos_gets_exactly_one_reply_whichever_route_came_first() {
        let mut progress = Progress::default();
        // The window is closed, then Cmd+Q.
        assert_eq!(progress.ask(false), Next::Ask(1));
        assert_eq!(progress.ask(true), Next::Wait);
        let reply = |quit| {
            Some(Outcome {
                quit,
                tell_macos: true,
            })
        };
        assert_eq!(progress.answer(false), reply(false));
        assert_eq!(progress.answer(true), Some(QUIT));

        let mut progress = Progress::default();
        progress.ask(true);
        assert_eq!(progress.time_is_up(1), reply(true));
        assert_eq!(progress.answer(true), None);
    }

    #[test]
    fn staying_stops_the_limit_and_discarding_later_quits() {
        let mut progress = Progress::default();
        progress.ask(false);
        let stayed = progress.answer(false).unwrap();
        assert!(!stayed.quit);
        assert_eq!(progress.time_is_up(1), None);
        // Said again, as when the question is still open: nothing to do.
        assert_eq!(progress.answer(false), None);
        assert_eq!(progress.answer(true), Some(QUIT));
    }

    #[test]
    fn a_limit_only_ends_its_own_attempt() {
        let mut progress = Progress::default();
        progress.ask(false);
        progress.answer(false);
        assert_eq!(progress.ask(false), Next::Ask(2));
        assert_eq!(progress.time_is_up(1), None);
        // No answer at all this time, as after a crash.
        assert_eq!(progress.time_is_up(2), Some(QUIT));
        assert_eq!(progress.ask(false), Next::QuitNow);
    }
}
