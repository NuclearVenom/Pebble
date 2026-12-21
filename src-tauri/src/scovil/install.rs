use super::{script, State};
use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use tempfile::NamedTempFile;

// Keep the original installation directory stable across in-place updates.
const BASE_VERSION: &str = "0.1.0";
const MAX_ARCHIVE: usize = 16 << 20;

#[derive(Clone, Copy, PartialEq, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Edition {
    Air,
    Core,
}

impl Edition {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Air => "air",
            Self::Core => "core",
        }
    }

    // SHA256SUMS from Scovil v0.1.0. The Air archive also pins its worker catalog.
    pub(super) fn release(self) -> Result<(&'static str, &'static str, usize)> {
        match (std::env::consts::OS, std::env::consts::ARCH, self) {
            ("windows", "x86_64", Self::Air) => Ok((
                "scovil-air-windows-x86_64.zip",
                "4913ff08a9cd61ed27099e1a258d3a08b6071ed460c4351aa0c8f3f20eec8c43",
                3_725_132,
            )),
            ("windows", "x86_64", Self::Core) => Ok((
                "scovil-core-windows-x86_64.zip",
                "c6149d6f42bc9379425ab3d3ea16d981244671eb47f1c1bf3ffd4a3ff2c7cb08",
                9_029_500,
            )),
            ("linux", "x86_64", Self::Air) => Ok((
                "scovil-air-linux-x86_64.tar.gz",
                "1cba396a490fd1d297c67b47586dafd8a210a3376ccaadb15982fc1969d004a7",
                3_871_314,
            )),
            ("linux", "x86_64", Self::Core) => Ok((
                "scovil-core-linux-x86_64.tar.gz",
                "954ad6de35ef29956f628988d612e38aed6e8b32b716bc104f95515255495ec1",
                8_632_789,
            )),
            _ => bail!("Scovil requires 64-bit x86 Windows or Linux."),
        }
    }
}

pub(super) fn root(app: &AppHandle) -> Result<PathBuf> {
    Ok(app
        .path()
        .app_local_data_dir()?
        .join("scovil")
        .join(BASE_VERSION))
}

pub(super) fn executable(dir: &Path) -> PathBuf {
    dir.join(if cfg!(windows) {
        "scovil.exe"
    } else {
        "scovil"
    })
}

fn complete(dir: &Path, edition: Edition) -> bool {
    executable(dir).is_file()
        && dir.join("tools.json").is_file()
        && match edition {
            Edition::Air => {
                dir.join("air.json").is_file() || dir.join(".scovil/state.json").is_file()
            }
            Edition::Core => dir.join(".scovil/state.json").is_file(),
        }
}

pub(super) fn active(root: &Path) -> Option<Edition> {
    let edition: Edition = serde_json::from_slice(&fs::read(root.join("active")).ok()?).ok()?;
    complete(&root.join(edition.name()), edition).then_some(edition)
}

#[derive(Serialize)]
pub struct Status {
    pub(super) version: String,
    edition: Option<Edition>,
    tools: String,
}

pub(super) fn version(dir: &Path) -> Result<semver::Version> {
    #[derive(Deserialize)]
    struct Manifest {
        version: String,
    }
    let manifest: Manifest = serde_json::from_slice(&fs::read(dir.join("tools.json"))?)?;
    Ok(semver::Version::parse(&manifest.version)?)
}

pub(super) fn status(root: &Path) -> Result<Status> {
    Edition::Air.release()?;
    let edition = active(root);
    let tools = match edition {
        Some(e) => script::catalog(&root.join(e.name()))?.summary(),
        None => String::new(),
    };
    Ok(Status {
        version: match edition {
            Some(e) => version(&root.join(e.name()))?.to_string(),
            None => BASE_VERSION.to_owned(),
        },
        edition,
        tools,
    })
}

#[tauri::command]
pub async fn scovil_status(app: AppHandle) -> Result<Status, String> {
    root(&app)
        .and_then(|r| status(&r))
        .map_err(|e| e.to_string())
}

pub(super) fn download_client() -> Result<reqwest::Client> {
    // Pebble's updater uses the same provider, but it may not have run yet.
    let _ = rustls::crypto::ring::default_provider().install_default();
    Ok(reqwest::Client::builder()
        .https_only(true)
        .user_agent(concat!("Pebble/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(120))
        .connect_timeout(Duration::from_secs(15))
        .build()?)
}

#[test]
fn client_works_before_updater_initializes() {
    download_client().unwrap();
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    edition: Edition,
    downloaded: usize,
    total: usize,
    eta_seconds: Option<u64>,
}

fn remaining_time(downloaded: usize, total: usize, elapsed: Duration) -> Option<u64> {
    if downloaded >= total {
        return Some(0);
    }
    if downloaded == 0 || elapsed < Duration::from_millis(250) {
        return None;
    }
    Some((elapsed.as_secs_f64() * (total - downloaded) as f64 / downloaded as f64).ceil() as u64)
}

#[test]
fn estimates_from_transferred_bytes_only() {
    assert_eq!(remaining_time(0, 100, Duration::from_secs(1)), None);
    assert_eq!(remaining_time(10, 100, Duration::from_millis(20)), None);
    assert_eq!(remaining_time(25, 100, Duration::from_secs(2)), Some(6));
    assert_eq!(remaining_time(99, 100, Duration::from_secs(2)), Some(1));
    assert_eq!(remaining_time(100, 100, Duration::from_secs(2)), Some(0));
}

async fn download(edition: Edition, mut report: impl FnMut(Progress)) -> Result<Vec<u8>> {
    // The published byte count is pinned alongside the checksum, so redirects
    // or responses without Content-Length still have a known total.
    let (name, _, total) = edition.release()?;
    let url =
        format!("https://github.com/NuclearVenom/Scovil/releases/download/v{BASE_VERSION}/{name}");
    fetch(&url, total, |downloaded, elapsed| {
        report(Progress {
            edition,
            downloaded,
            total,
            eta_seconds: remaining_time(downloaded, total, elapsed),
        });
    })
    .await
}

pub(super) async fn fetch(
    url: &str,
    total: usize,
    mut report: impl FnMut(usize, Duration),
) -> Result<Vec<u8>> {
    report(0, Duration::ZERO);
    let mut response = download_client()?
        .get(url)
        .send()
        .await?
        .error_for_status()?;
    let mut bytes = Vec::with_capacity(total);
    let start = Instant::now();
    let mut last = Duration::ZERO;
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= total,
            "Scovil archive is too large."
        );
        bytes.extend_from_slice(&chunk);
        let elapsed = start.elapsed();
        if elapsed - last >= Duration::from_millis(100) || bytes.len() == total {
            report(bytes.len(), elapsed);
            last = elapsed;
        }
    }
    ensure!(bytes.len() == total, "Incomplete Scovil download.");
    Ok(bytes)
}

#[test]
#[ignore = "downloads both Scovil editions from GitHub"]
fn live_download_and_setup() -> Result<()> {
    let root = tempfile::tempdir()?;
    for edition in [Edition::Air, Edition::Core] {
        let mut events = Vec::new();
        let bytes = tauri::async_runtime::block_on(download(edition, |event| events.push(event)))?;
        let total = bytes.len();
        assert_eq!(events.first().unwrap().downloaded, 0);
        assert_eq!(events.last().unwrap().downloaded, total);
        assert!(events
            .iter()
            .all(|e| e.total == total && e.edition == edition));
        assert!(events
            .windows(2)
            .all(|w| w[0].downloaded <= w[1].downloaded));
        let status = activate(root.path(), edition, &bytes)?;
        assert_eq!(status.edition, Some(edition));
        assert!(status.tools.contains("pdf.merge"));
        println!(
            "{edition:?} ready after {} progress events ({total} bytes)",
            events.len()
        );
    }
    Ok(())
}

fn check_runtime(dir: &Path, edition: Edition) -> Result<()> {
    script::catalog(dir)?;
    // Capability discovery is local. In Air it checks on-demand availability
    // without fetching any worker or processing a user document.
    let output = super::command(dir, edition)
        .arg("capabilities")
        .output()
        .context("Could not start Scovil. Check the runtime requirements for this device.")?;
    ensure!(output.status.success(), "Scovil could not load its tools.");
    let info: serde_json::Value = serde_json::from_slice(&output.stdout)?;
    ensure!(
        info["mode"] == edition.name(),
        "Scovil started in the wrong edition."
    );
    let operations = info["operations"]
        .as_array()
        .context("Missing Scovil tool list.")?;
    for id in ["image.compress", "pdf.merge"] {
        ensure!(
            operations
                .iter()
                .any(|tool| tool["id"] == id
                    && (tool["available"] == true || tool["onDemand"] == true)),
            "Scovil could not load {id}."
        );
    }
    Ok(())
}

pub(super) fn extract(bytes: &[u8], dir: &Path) -> Result<()> {
    #[cfg(target_os = "windows")]
    zip::ZipArchive::new(std::io::Cursor::new(bytes))?.extract(dir)?;
    #[cfg(target_os = "linux")]
    tar::Archive::new(flate2::read::GzDecoder::new(bytes)).unpack(dir)?;
    Ok(())
}

// Both releases contain the same manager. Let Scovil change modes and
// manage packages in a private copy, leaving the active runtime usable if
// a download, package check or mode change fails.
fn copy_runtime(from: &Path, to: &Path) -> Result<()> {
    ensure!(
        fs::symlink_metadata(from)?.is_dir(),
        "Invalid Scovil directory."
    );
    fs::create_dir(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let dest = to.join(entry.file_name());
        if kind.is_dir() {
            copy_runtime(&entry.path(), &dest)?;
        } else {
            ensure!(kind.is_file(), "Unexpected link in Scovil installation.");
            fs::copy(entry.path(), dest)?;
        }
    }
    Ok(())
}

pub(super) fn commit(root: &Path, edition: Edition, staging: &Path) -> Result<Status> {
    let unpacked = staging.join("release");
    ensure!(complete(&unpacked, edition), "Incomplete Scovil release.");
    check_runtime(&unpacked, edition)?;
    let mut marker = NamedTempFile::new_in(root)?;
    marker.write_all(&serde_json::to_vec(&edition)?)?;

    let target = root.join(edition.name());
    let previous = staging.join("previous");
    if target.exists() {
        fs::rename(&target, &previous)?;
    }
    if let Err(err) = fs::rename(&unpacked, &target) {
        if previous.exists() {
            fs::rename(previous, &target)?;
        }
        return Err(err.into());
    }
    if let Err(err) = marker.persist(root.join("active")) {
        fs::rename(&target, &unpacked)?;
        if previous.exists() {
            fs::rename(previous, &target)?;
        }
        return Err(err.into());
    }
    // Old versions of Pebble kept the inactive edition and all its workers.
    // Discard that copy too, so switching to Air actually frees the space.
    let other = root.join(if edition == Edition::Air {
        "core"
    } else {
        "air"
    });
    if other.try_exists()? {
        fs::remove_dir_all(other).context("Could not clear the previous Scovil installation.")?;
    }
    status(root)
}

pub(super) fn activate(root: &Path, edition: Edition, bytes: &[u8]) -> Result<Status> {
    let (_, expected, size) = edition.release()?;
    ensure!(
        bytes.len() == size && format!("{:x}", Sha256::digest(bytes)) == expected,
        "Scovil checksum mismatch. Use the original v0.1.0 archive for this platform."
    );
    fs::create_dir_all(root)?;
    let staging = tempfile::tempdir_in(root)?;
    let unpacked = staging.path().join("release");
    fs::create_dir(&unpacked)?;
    extract(bytes, &unpacked)?;
    commit(root, edition, staging.path())
}

pub(super) fn switch(
    root: &Path,
    edition: Edition,
    report: impl FnMut(super::packages::SwitchProgress),
) -> Result<Status> {
    let current = active(root).context("Install Scovil first.")?;
    ensure!(current != edition, "Scovil is already using this edition.");
    let staging = tempfile::tempdir_in(root)?;
    let dir = staging.path().join("release");
    copy_runtime(&root.join(current.name()), &dir)?;
    super::packages::switch_tools(&dir, edition, report)?;
    commit(root, edition, staging.path())
}

#[tauri::command]
pub async fn scovil_install(
    window: tauri::WebviewWindow,
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<Status, String> {
    async fn install(app: AppHandle, edition: Edition, local: Option<Vec<u8>>) -> Result<Status> {
        let root = root(&app)?;
        let _guard = app.state::<State>().inner().begin()?;
        if local.is_none() && active(&root).is_some() {
            let events = app.clone();
            return tauri::async_runtime::spawn_blocking(move || {
                switch(&root, edition, |progress| {
                    let _ = events.emit_to("main", "scovil-switch-progress", progress);
                })
            })
            .await?;
        }
        let bytes = match local {
            Some(bytes) => bytes,
            None => download(edition, |progress| {
                let _ = app.emit_to("main", "scovil-install-progress", progress);
            })
            .await
            .context(
                "Could not download Scovil from GitHub. Check your connection and try again.",
            )?,
        };
        tauri::async_runtime::spawn_blocking(move || activate(&root, edition, &bytes)).await?
    }

    crate::terminal::ensure_local_window(&window)?;
    let edition = match request
        .headers()
        .get("x-scovil-edition")
        .and_then(|v| v.to_str().ok())
    {
        Some("air") => Edition::Air,
        Some("core") => Edition::Core,
        _ => return Err("Choose Air or Core.".into()),
    };
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(data) if data.len() <= MAX_ARCHIVE => Some(data.clone()),
        tauri::ipc::InvokeBody::Raw(_) => return Err("Scovil archive is too large.".into()),
        _ => None,
    };
    install(app, edition, bytes)
        .await
        .map_err(|e| e.to_string())
}
