//! The file side of saving the report PDF (`pdf.rs` does the printing): where
//! the print engine writes, how a whole PDF is told from a failed one, and how
//! it gets the chosen name.
//!
//! The engine writes to a new file beside the chosen one, which is moved over
//! it only once it holds a whole PDF. A save that fails therefore leaves a PDF
//! already there as it was, and can't be mistaken for one that worked (#305).

use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// How often the file is looked at, and how long it may take.
#[derive(Clone, Copy)]
struct Patience {
    poll: Duration,
    /// For a file that is gone, or has stopped growing short of a whole PDF.
    stalled: Duration,
    /// For everything, a file the engine hasn't written to yet included.
    timeout: Duration,
}

const PATIENCE: Patience = Patience {
    poll: Duration::from_millis(150),
    stalled: Duration::from_secs(5),
    timeout: Duration::from_secs(30),
};

/// One save in progress. Dropping it removes the file it created, unless that
/// file has been moved to the chosen name.
pub(crate) struct PdfFile {
    target: PathBuf,
    unfinished: PathBuf,
    moved: bool,
}

impl PdfFile {
    /// Refuses, before anything is printed, a chosen file that may not be
    /// replaced or a folder that can't be written to, then creates the file
    /// for the print engine to write.
    pub(crate) fn create(target: &Path) -> Result<PdfFile, String> {
        may_be_replaced(target)?;
        let folder = match target.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => parent,
            _ => Path::new("."),
        };

        // Not made from the chosen name, which may be as long as a name can
        // be. Two saves at once, or a file an earlier run left, don't share it.
        static SAVES: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| since.as_nanos());
        let unfinished = folder.join(format!(
            ".report-{}-{}-{nanos}.tmp",
            std::process::id(),
            SAVES.fetch_add(1, Ordering::Relaxed),
        ));

        // `create_new`: only a file made here is ever removed.
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&unfinished)
            .map_err(|e| {
                let folder = folder.display();
                match e.kind() {
                    ErrorKind::PermissionDenied => format!(
                        "Couldn't save the PDF: you aren't allowed to create files in {folder}."
                    ),
                    ErrorKind::ReadOnlyFilesystem => {
                        format!("Couldn't save the PDF: {folder} is on a read-only disk.")
                    }
                    ErrorKind::StorageFull => {
                        format!("Couldn't save the PDF: the disk holding {folder} is full.")
                    }
                    _ => format!("Couldn't save the PDF in {folder}: {e}"),
                }
            })?;

        Ok(PdfFile {
            target: target.to_path_buf(),
            unfinished,
            moved: false,
        })
    }

    /// Where the print engine is to write.
    pub(crate) fn path(&self) -> &Path {
        &self.unfinished
    }

    /// Blocks until the print engine has written a whole PDF, then moves it to
    /// the chosen name, replacing what is there.
    pub(crate) fn finish(self) -> Result<(), String> {
        self.finish_with(PATIENCE)
    }

    fn finish_with(mut self, patience: Patience) -> Result<(), String> {
        wait_for_pdf(&self.unfinished, patience)?;
        fs::rename(&self.unfinished, &self.target)
            .map_err(|e| format!("Couldn't save the PDF as {}: {e}", self.target.display()))?;
        self.moved = true;
        Ok(())
    }
}

impl Drop for PdfFile {
    fn drop(&mut self) {
        if !self.moved {
            let _ = fs::remove_file(&self.unfinished);
        }
    }
}

/// A move over a file needs only the folder's permission, so a locked or
/// read-only file is refused here rather than silently replaced. Opening it to
/// write, without writing, is what finds both.
fn may_be_replaced(target: &Path) -> Result<(), String> {
    let opened: io::Result<()> = match fs::metadata(target) {
        Ok(_) => OpenOptions::new().write(true).open(target).map(drop),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    };
    opened.map_err(|e| {
        let target = target.display();
        match e.kind() {
            ErrorKind::PermissionDenied => {
                format!("Couldn't save the PDF: {target} is locked or read-only.")
            }
            ErrorKind::ReadOnlyFilesystem => {
                format!("Couldn't save the PDF: {target} is on a read-only disk.")
            }
            _ => format!("Couldn't save the PDF as {target}: {e}"),
        }
    })
}

/// The print job reports nothing back to this side, so this watches the file
/// until it holds a whole PDF. Its size settling is not enough: with the disk
/// nearly full, the print engine stops short and reports success.
fn wait_for_pdf(path: &Path, patience: Patience) -> Result<(), String> {
    let started = Instant::now();
    let mut last_size = None;
    let mut changed = started;
    loop {
        std::thread::sleep(patience.poll);

        let size = fs::metadata(path).ok().map(|meta| meta.len());
        if size != last_size {
            last_size = size;
            changed = Instant::now();
        } else if size.is_some_and(|size| size > 0) && is_whole_pdf(path) {
            return Ok(());
        }

        // Gone means the engine gave up and took the file with it, as it does
        // on a full disk. Empty only means it hasn't started writing.
        if size != Some(0) && changed.elapsed() >= patience.stalled {
            return Err("The PDF couldn't be written. Check that the disk isn't full.".to_string());
        }
        if started.elapsed() >= patience.timeout {
            return Err("Saving the PDF took too long.".to_string());
        }
    }
}

/// A PDF starts with its version and ends with an end-of-file marker.
fn is_whole_pdf(path: &Path) -> bool {
    let read = || -> io::Result<bool> {
        let mut file = File::open(path)?;
        let mut head = [0; 5];
        file.read_exact(&mut head)?;
        let length = file.seek(SeekFrom::End(0))?;
        file.seek(SeekFrom::Start(length.saturating_sub(32)))?;
        let mut tail = Vec::new();
        file.read_to_end(&mut tail)?;
        Ok(&head == b"%PDF-" && tail.trim_ascii_end().ends_with(b"%%EOF"))
    };
    read().unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    const WHOLE: &[u8] = b"%PDF-1.3\nthe new report\n%%EOF\n";
    const CUT_SHORT: &[u8] = b"%PDF-1.3\nthe new rep";
    const OLD: &[u8] = b"%PDF-1.3\nthe old report\n%%EOF\n";

    /// Only for a test that expects the wait to give up: a busy machine can
    /// overrun limits this short while a PDF is still on its way.
    const QUICK: Patience = Patience {
        poll: Duration::from_millis(5),
        stalled: Duration::from_millis(100),
        timeout: Duration::from_millis(400),
    };

    /// For a test that expects the PDF to arrive. The wait ends as soon as the
    /// file is whole, so the length of the limits costs a passing test nothing.
    const UNHURRIED: Patience = Patience {
        poll: Duration::from_millis(5),
        stalled: Duration::from_secs(30),
        timeout: Duration::from_secs(60),
    };

    struct Folder(PathBuf);

    impl Folder {
        fn new(tag: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("retirement-pdf-{tag}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Folder(dir)
        }

        /// The report already saved there.
        fn with_old_report(tag: &str) -> (Self, PathBuf) {
            let folder = Folder::new(tag);
            let target = folder.0.join("report.pdf");
            fs::write(&target, OLD).unwrap();
            (folder, target)
        }

        fn names(&self) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(&self.0)
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }

        fn set_mode(&self, path: &Path, mode: u32) {
            fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            self.set_mode(&self.0, 0o755);
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// What the print engine does: it removes the file it was given and writes
    /// a new one under that name.
    fn print(file: &PdfFile, contents: &[u8]) {
        fs::remove_file(file.path()).unwrap();
        fs::write(file.path(), contents).unwrap();
    }

    #[test]
    fn an_existing_pdf_is_replaced() {
        let (folder, target) = Folder::with_old_report("replaced");
        let file = PdfFile::create(&target).unwrap();
        print(&file, WHOLE);
        // As the app calls it. Where CI runs there is no other caller.
        file.finish().unwrap();
        assert_eq!(fs::read(&target).unwrap(), WHOLE);
        assert_eq!(folder.names(), ["report.pdf"]);
    }

    #[test]
    fn a_new_name_is_saved_to() {
        let folder = Folder::new("new-name");
        // As long as a name may be.
        let name = format!("{}.pdf", "r".repeat(251));
        let target = folder.0.join(&name);
        let file = PdfFile::create(&target).unwrap();
        print(&file, WHOLE);
        file.finish_with(UNHURRIED).unwrap();
        assert_eq!(folder.names(), [name]);
    }

    #[test]
    fn a_read_only_file_is_left_alone() {
        let (folder, target) = Folder::with_old_report("read-only");
        folder.set_mode(&target, 0o444);
        let error = PdfFile::create(&target).err().unwrap();
        assert!(error.contains("locked or read-only"), "{error}");
        assert_eq!(fs::read(&target).unwrap(), OLD);
        assert_eq!(folder.names(), ["report.pdf"]);
    }

    /// Finder's "Locked" box.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_locked_file_is_left_alone() {
        let (folder, target) = Folder::with_old_report("locked");
        let chflags = |flag: &str| {
            let status = std::process::Command::new("chflags")
                .arg(flag)
                .arg(&target)
                .status()
                .unwrap();
            assert!(status.success());
        };
        chflags("uchg");
        let error = PdfFile::create(&target).err();
        let names = folder.names();
        chflags("nouchg");
        let error = error.unwrap();
        assert!(error.contains("locked or read-only"), "{error}");
        assert_eq!(fs::read(&target).unwrap(), OLD);
        assert_eq!(names, ["report.pdf"]);
    }

    #[test]
    fn a_folder_without_permission_is_refused_before_printing() {
        let folder = Folder::new("no-permission");
        folder.set_mode(&folder.0, 0o555);
        let error = PdfFile::create(&folder.0.join("report.pdf")).err().unwrap();
        assert!(error.contains("aren't allowed to create files"), "{error}");
        assert!(folder.names().is_empty());
    }

    #[test]
    fn a_name_that_cannot_be_moved_to_leaves_no_temporary_file() {
        let folder = Folder::new("cannot-move");
        let target = folder.0.join("report.pdf");
        let file = PdfFile::create(&target).unwrap();
        print(&file, WHOLE);
        // Something took the name while the report was printing.
        fs::create_dir(&target).unwrap();
        let error = file.finish_with(UNHURRIED).unwrap_err();
        assert!(error.starts_with("Couldn't save the PDF as"), "{error}");
        assert_eq!(folder.names(), ["report.pdf"]);
        assert!(target.is_dir());
    }

    /// The old report stays, and nothing else, however the printing fails.
    fn fails(tag: &str, engine: impl FnOnce(&PdfFile)) -> String {
        let (folder, target) = Folder::with_old_report(tag);
        let file = PdfFile::create(&target).unwrap();
        engine(&file);
        let error = file.finish_with(QUICK).unwrap_err();
        assert_eq!(fs::read(&target).unwrap(), OLD);
        assert_eq!(folder.names(), ["report.pdf"]);
        error
    }

    #[test]
    fn a_pdf_cut_short_is_not_saved() {
        let error = fails("cut-short", |file| print(file, CUT_SHORT));
        assert!(error.contains("disk isn't full"), "{error}");
    }

    #[test]
    fn a_print_that_removes_the_file_is_reported() {
        let error = fails("removed", |file| fs::remove_file(file.path()).unwrap());
        assert!(error.contains("disk isn't full"), "{error}");
    }

    #[test]
    fn a_print_that_never_writes_times_out() {
        let error = fails("nothing", |_| {});
        assert!(error.contains("took too long"), "{error}");
    }

    #[test]
    fn a_slow_write_is_waited_for() {
        let folder = Folder::new("slow");
        let target = folder.0.join("report.pdf");
        let file = PdfFile::create(&target).unwrap();
        let unfinished = file.path().to_path_buf();
        let engine = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            fs::write(&unfinished, CUT_SHORT).unwrap();
            // Long enough that the wait is sure to look at the half a file.
            std::thread::sleep(Duration::from_millis(300));
            fs::write(&unfinished, WHOLE).unwrap();
        });
        file.finish_with(UNHURRIED).unwrap();
        engine.join().unwrap();
        assert_eq!(fs::read(&target).unwrap(), WHOLE);
    }

    /// The print call itself failing: `finish` is never reached.
    #[test]
    fn a_save_given_up_on_removes_only_its_own_file() {
        let (folder, target) = Folder::with_old_report("given-up");
        let first = PdfFile::create(&target).unwrap();
        let second = PdfFile::create(&target).unwrap();
        assert_ne!(first.path(), second.path());
        drop(first);
        assert!(second.path().exists());
        drop(second);
        assert_eq!(folder.names(), ["report.pdf"]);
        assert_eq!(fs::read(&target).unwrap(), OLD);
    }
}
