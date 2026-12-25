//! The log an agent or a curious person reads when something fails. Codes and keys are hidden.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use tokenshare_p2p::private::redact;
use tracing_subscriber::fmt::MakeWriter;

/// One older file of this size is kept beside the current one.
const LARGEST: u64 = 2_000_000;

pub struct Log {
    path: PathBuf,
    file: Mutex<Option<File>>,
}

impl Log {
    /// The app has to open even where its log can't be written.
    pub fn open(path: &Path) -> Self {
        let _ = path.parent().map(fs::create_dir_all);
        Self { path: path.into(), file: Mutex::new(append(path).ok()) }
    }
}

fn append(path: &Path) -> io::Result<File> {
    OpenOptions::new().create(true).append(true).open(path)
}

pub struct LogLine<'a> {
    path: &'a Path,
    file: MutexGuard<'a, Option<File>>,
}

impl Write for LogLine<'_> {
    /// Called with one whole event at a time.
    fn write(&mut self, event: &[u8]) -> io::Result<usize> {
        let text = redact(&String::from_utf8_lossy(event));
        let _ = io::stderr().write_all(text.as_bytes());
        if self.file.as_ref().and_then(|f| f.metadata().ok()).is_some_and(|m| m.len() > LARGEST) {
            // Windows can't rename a file that is open.
            *self.file = None;
            let _ = fs::rename(self.path, self.path.with_extension("old.log"));
            *self.file = append(self.path).ok();
        }
        if let Some(file) = self.file.as_mut() {
            let _ = file.write_all(text.as_bytes());
        }
        Ok(event.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl<'a> MakeWriter<'a> for Log {
    type Writer = LogLine<'a>;

    fn make_writer(&'a self) -> LogLine<'a> {
        LogLine { path: &self.path, file: self.file.lock().unwrap_or_else(|e| e.into_inner()) }
    }
}
