pub mod install;
pub mod packages;
mod script;
#[cfg(test)]
mod tests;
pub mod update;

use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::{self, Read},
    path::Path,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use tempfile::NamedTempFile;

#[derive(Default)]
pub struct State {
    busy: AtomicBool,
    cancelled: AtomicBool,
}

struct Guard<'a>(&'a State);

impl Drop for Guard<'_> {
    fn drop(&mut self) {
        self.0.busy.store(false, Ordering::Release);
    }
}

impl State {
    fn begin(&self) -> Result<Guard<'_>> {
        ensure!(
            !self.busy.swap(true, Ordering::AcqRel),
            "Scovil is busy. Try again in a moment."
        );
        self.cancelled.store(false, Ordering::Release);
        Ok(Guard(self))
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }
}

#[tauri::command]
pub fn scovil_cancel(state: tauri::State<'_, State>) {
    state.cancel();
}

#[derive(Deserialize)]
struct Job {
    files: Vec<Upload>,
    script: String,
}

#[derive(Deserialize)]
struct Upload {
    name: String,
    size: usize,
}

#[derive(Serialize, Debug)]
pub struct Download {
    name: String,
    bytes: u64,
}

// One raw IPC message: a single JSON header line, then the original file bytes.
// The model only gets aliases and metadata. The webview cannot supply local paths.
fn stage(data: &[u8], workspace: &Path, dir: &Path) -> Result<script::Program> {
    let newline = data
        .iter()
        .take(65536)
        .position(|b| *b == b'\n')
        .context("Missing file metadata.")?;
    let job: Job = serde_json::from_slice(&data[..newline])?;
    ensure!(
        (1..=5).contains(&job.files.len()),
        "Attach one to five files."
    );
    let mut bytes = &data[newline + 1..];
    let mut inputs = HashMap::new();
    for (i, file) in job.files.iter().enumerate() {
        ensure!(
            (1..=10 * 1024 * 1024).contains(&file.size) && file.size <= bytes.len(),
            "Invalid file size."
        );
        let ext = file
            .name
            .rsplit_once('.')
            .map(|(_, s)| s)
            .filter(|s| (1..=10).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_alphanumeric()))
            .unwrap_or("bin")
            .to_ascii_lowercase();
        let alias = format!("file{}.{ext}", i + 1);
        let base = if script::safe_name(&file.name) {
            &file.name
        } else {
            &alias
        };
        let subdir = format!("upload{}", i + 1);
        fs::create_dir(workspace.join(&subdir))?;
        let path = format!("{subdir}/{base}");
        fs::write(workspace.join(&path), &bytes[..file.size])?;
        inputs.insert(alias, path);
        bytes = &bytes[file.size..];
    }
    ensure!(bytes.is_empty(), "Unexpected attachment bytes.");
    script::compile(&script::catalog(dir)?, &job.script, inputs)
}

fn command(dir: &Path, edition: install::Edition) -> Command {
    let mut command = Command::new(install::executable(dir));
    if edition == install::Edition::Core {
        command.arg("--offline");
    }
    command
        .current_dir(dir)
        .args(["--portable", "--json"])
        .stdin(Stdio::null());

    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_uppercase()
            .starts_with("GROQ_API_KEY")
        {
            command.env_remove(key);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

fn execute(
    dir: &Path,
    edition: install::Edition,
    workspace: &Path,
    source: &str,
    cancelled: &AtomicBool,
) -> Result<()> {
    let script = workspace.join("pebble.js");
    fs::write(&script, source)?;
    let mut errors = tempfile::tempfile()?;
    let mut child = command(dir, edition)
        .args(["--timeout-ms", "120000", "--workspace"])
        .arg(workspace)
        .arg("run")
        .arg(script)
        .stdout(Stdio::null())
        .stderr(errors.try_clone()?)
        .spawn()
        .context("Unable to start Scovil.")?;
    let start = Instant::now();
    loop {
        if cancelled.load(Ordering::Acquire) || start.elapsed() > Duration::from_secs(135) {
            let _ = child.kill();
            let _ = child.wait();
            bail!("Scovil was cancelled or timed out.");
        }
        if let Some(status) = child.try_wait()? {
            if status.success() {
                return Ok(());
            }
            use std::io::Seek;
            errors.rewind()?;
            let mut detail = String::new();
            errors.take(4096).read_to_string(&mut detail)?;
            let parsed = serde_json::from_str::<serde_json::Value>(&detail).unwrap_or_default();
            let msg = parsed["error"]["message"].as_str().unwrap_or(detail.trim());
            bail!(
                "Scovil failed. {}",
                msg.chars().take(450).collect::<String>()
            );
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn inspect(path: &Path, depth: usize) -> Result<u64> {
    let meta = fs::symlink_metadata(path)?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .context("Invalid output name.")?;
    if meta.is_file() {
        ensure!(script::output_name(name), "Unsupported output file type.");
        return Ok(meta.len());
    }
    ensure!(
        meta.is_dir() && depth < 24 && script::safe_name(name),
        "Unsafe output folder."
    );
    let mut size = 0;
    for entry in fs::read_dir(path)? {
        size += inspect(&entry?.path(), depth + 1)?;
    }
    ensure!(size > 0, "Scovil returned an empty folder.");
    Ok(size)
}

fn copy_folder(from: &Path, to: &Path) -> Result<()> {
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let dest = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            fs::create_dir(&dest)?;
            copy_folder(&entry.path(), &dest)?;
        } else {
            let mut file = fs::File::options()
                .write(true)
                .create_new(true)
                .open(dest)?;
            io::copy(&mut fs::File::open(entry.path())?, &mut file)?;
        }
    }
    Ok(())
}

fn publish(source: &Path, downloads: &Path, name: &str, bytes: u64) -> Result<Download> {
    let mut staged = if source.is_file() {
        let mut file = NamedTempFile::new_in(downloads)?;
        io::copy(&mut fs::File::open(source)?, &mut file)?;
        Some(file)
    } else {
        None
    };
    let (stem, suffix) = name
        .rsplit_once('.')
        .map(|(a, b)| (a, format!(".{b}")))
        .unwrap_or((name, String::new()));
    for i in 0..10000 {
        let candidate = if i == 0 {
            name.to_owned()
        } else {
            format!("{stem} ({i}){suffix}")
        };
        let dest = downloads.join(&candidate);
        if let Some(file) = staged.take() {
            match file.persist_noclobber(&dest) {
                Ok(_) => (),
                Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => {
                    staged = Some(e.file);
                    continue;
                }
                Err(e) => return Err(e.into()),
            }
        } else {
            match fs::create_dir(&dest) {
                Ok(()) => copy_folder(source, &dest)?,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e.into()),
            }
        }
        return Ok(Download {
            name: candidate,
            bytes,
        });
    }
    bail!("Too many Downloads files with the same name.")
}

fn run(
    root: &Path,
    downloads: &Path,
    data: &[u8],
    cancelled: &AtomicBool,
) -> Result<Vec<Download>> {
    let edition = install::active(root).context("Install Scovil in the dashboard first.")?;
    let dir = root.join(edition.name());
    let temp = tempfile::tempdir_in(root)?;
    let workspace = temp.path();
    let program = stage(data, workspace, &dir)?;
    execute(&dir, edition, workspace, &program.source, cancelled)?;
    let outputs = program
        .outputs
        .iter()
        .map(|name| {
            let path = workspace.join(name);
            let size = inspect(&path, 0).context("Could not verify the Scovil output.")?;
            Ok((path, name, size))
        })
        .collect::<Result<Vec<_>>>()?;
    ensure!(!cancelled.load(Ordering::Acquire), "Cancelled.");
    fs::create_dir_all(downloads)?;
    outputs
        .into_iter()
        .map(|(path, name, size)| {
            publish(&path, downloads, name, size).context("Could not save the result to Downloads.")
        })
        .collect()
}

#[tauri::command]
pub async fn scovil_run(
    window: tauri::WebviewWindow,
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<Vec<Download>, String> {
    crate::terminal::ensure_local_window(&window)?;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Missing uploads.".into());
    };
    if bytes.len() > (50 << 20) + 65536 {
        return Err("Uploads are too large.".into());
    }
    let data = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<_> {
        let state = app.state::<State>();
        let _guard = state.begin()?;
        run(
            &install::root(&app)?,
            &app.path().download_dir()?,
            &data,
            &state.cancelled,
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))
}
