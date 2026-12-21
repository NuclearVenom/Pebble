//! Manage the portable Scovil installation owned by Pebble. Only package
//! identifiers cross IPC. The release determines URLs, hashes and paths.
use super::{
    command,
    install::{self, Edition},
    State,
};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, path::Path};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Deserialize)]
struct RuntimeStatus {
    mode: Edition,
    installed: Vec<String>,
}

#[derive(Deserialize)]
struct Tools {
    operations: Vec<Operation>,
}

#[derive(Deserialize)]
struct Operation {
    package: String,
    id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inventory {
    edition: Edition,
    storage_bytes: u64,
    packages: BTreeMap<String, Vec<String>>,
    installed: Vec<String>,
}

fn storage_bytes(dir: &Path) -> Result<u64> {
    let mut total = 0;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_file() {
            total += entry.metadata()?.len();
        } else if kind.is_dir() {
            total += storage_bytes(&entry.path())?;
        }
    }
    Ok(total)
}

fn runtime_status(dir: &Path, edition: Edition) -> Result<RuntimeStatus> {
    let output = command(dir, edition).arg("status").output()?;
    ensure!(
        output.status.success(),
        "Could not read Scovil's tool list."
    );
    let status: RuntimeStatus = serde_json::from_slice(&output.stdout)?;
    ensure!(status.mode == edition, "Unexpected Scovil edition.");
    Ok(status)
}

fn inventory(root: &Path) -> Result<Inventory> {
    let edition = install::active(root).context("Install Scovil first.")?;
    let dir = root.join(edition.name());
    let status = runtime_status(&dir, edition)?;
    let tools: Tools = serde_json::from_slice(&fs::read(dir.join("tools.json"))?)?;
    let mut packages = BTreeMap::<String, Vec<String>>::new();
    for op in tools.operations {
        packages.entry(op.package).or_default().push(op.id);
    }
    Ok(Inventory {
        edition,
        storage_bytes: storage_bytes(&dir)?,
        packages,
        installed: status.installed,
    })
}

#[tauri::command]
pub async fn scovil_inventory(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Inventory, String> {
    crate::terminal::ensure_local_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = app.state::<State>().inner().begin()?;
        inventory(&install::root(&app)?)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

// Air ships an index file and Core embeds that same release index in
// portable state. Query Scovil so both sources work after changing modes.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Package {
    id: String,
    url: String,
    sha256: String,
    download_bytes: usize,
}

fn read_catalog(dir: &Path) -> Result<(Vec<Package>, String)> {
    let output = command(dir, Edition::Air)
        .args(["--offline", "package", "search", ""])
        .output()?;
    ensure!(
        output.status.success(),
        "Could not read the Scovil catalog."
    );
    let mut packages: Vec<Package> = serde_json::from_slice(&output.stdout)?;
    packages.sort_by(|a, b| a.id.cmp(&b.id));
    ensure!(
        !packages.is_empty()
            && packages.iter().all(|pkg| !pkg.id.is_empty()
                && !pkg.id.starts_with('-')
                && pkg
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
                && pkg
                    .url
                    .starts_with("https://github.com/NuclearVenom/Scovil/releases/download/")
                && (1..=128 << 20).contains(&pkg.download_bytes)
                && pkg.sha256.len() == 64),
        "Invalid package in Scovil catalog."
    );
    let digest = Sha256::digest(serde_json::to_vec(&packages)?);
    Ok((packages, format!("{digest:x}")))
}

// Called only on a verified release in the update staging directory.
pub(super) fn pin_updated_catalog(dir: &Path) -> Result<()> {
    let (_, digest) = read_catalog(dir)?;
    fs::write(dir.join(".pebble-catalog.sha256"), digest)?;
    Ok(())
}

fn catalog(dir: &Path) -> Result<Vec<Package>> {
    let (packages, digest) = read_catalog(dir)?;
    // SHA-256 of the sorted v0.1.0 download fields above, serialized as
    // compact JSON. This covers every package URL, size and checksum.
    let base = if cfg!(windows) {
        "c0d3f0532256403a4f8b7a63a0b3beecf7b6a9abe39ccadcccc26bf7cf74356a"
    } else {
        "cf2c78d0afc92d6be643f1a672b9da8acb786e39cef7d81708f3a8bfdd7f4ff3"
    };
    let pin = dir.join(".pebble-catalog.sha256");
    let expected = if pin.try_exists()? {
        fs::read_to_string(pin)?
    } else {
        base.to_owned()
    };
    ensure!(
        digest == expected,
        "Invalid Scovil catalog. Reinstall Scovil."
    );
    Ok(packages)
}

fn package(root: &Path, id: &str) -> Result<Package> {
    ensure!(
        install::active(root) == Some(Edition::Air),
        "Only Air supports individual tool changes."
    );
    catalog(&root.join("air"))?
        .into_iter()
        .find(|p| p.id == id)
        .context("Unknown Scovil tool.")
}

#[derive(Clone, Serialize)]
pub(super) struct SwitchProgress {
    edition: Edition,
    id: String,
    pub(super) completed: usize,
    pub(super) total: usize,
}

pub(super) fn switch_tools(
    dir: &Path,
    edition: Edition,
    mut report: impl FnMut(SwitchProgress),
) -> Result<()> {
    let packages = catalog(dir)?;
    let total = packages.len();
    let set_mode = || -> Result<()> {
        let output = command(dir, Edition::Air)
            .args(["--offline", "init", "--mode", edition.name()])
            .output()?;
        ensure!(
            output.status.success(),
            "Scovil could not activate the requested edition."
        );
        Ok(())
    };
    // Core disallows removal. Enter Air first. In the other direction,
    // enter Core only after Scovil has verified all its local workers.
    if edition == Edition::Air {
        set_mode()?;
    }
    for (completed, pkg) in packages.iter().enumerate() {
        report(SwitchProgress {
            edition,
            id: pkg.id.clone(),
            completed,
            total,
        });
        let mut cmd = command(dir, Edition::Air);
        if edition == Edition::Air {
            cmd.args(["--offline", "package", "remove"]);
        } else {
            // Scovil reuses a locally installed package with the same hash.
            cmd.args(["package", "install"]);
        }
        let output = cmd.arg(&pkg.id).output()?;
        ensure!(
            output.status.success(),
            "Could not {} {}. Your previous edition is still active.",
            if edition == Edition::Air {
                "remove"
            } else {
                "install"
            },
            pkg.id
        );
    }
    if edition == Edition::Core {
        set_mode()?;
    }
    let status = runtime_status(dir, edition)?;
    ensure!(
        if edition == Edition::Core {
            packages
                .iter()
                .all(|pkg| status.installed.contains(&pkg.id))
        } else {
            status.installed.is_empty()
        },
        "Scovil could not verify the new tool set."
    );
    report(SwitchProgress {
        edition,
        id: String::new(),
        completed: total,
        total,
    });
    Ok(())
}

#[derive(Clone, Serialize)]
struct Progress<'a> {
    id: &'a str,
    downloaded: usize,
    total: usize,
}

async fn download(pkg: &Package, mut report: impl FnMut(Progress<'_>)) -> Result<Vec<u8>> {
    let total = pkg.download_bytes;
    let bytes = install::fetch(&pkg.url, total, |downloaded, _| {
        report(Progress {
            id: &pkg.id,
            downloaded,
            total,
        });
    })
    .await
    .context("Tool download failed. Check your internet connection and retry.")?;
    ensure!(
        format!("{:x}", Sha256::digest(&bytes)) == pkg.sha256,
        "Scovil tool checksum mismatch."
    );
    Ok(bytes)
}

fn change(root: &Path, pkg: Package, archive: Option<Vec<u8>>) -> Result<Inventory> {
    let dir = root.join("air");
    let mut cmd = command(&dir, Edition::Air);
    cmd.args(["--offline", "package"]);
    // Let Scovil perform its own validation, health checks, transaction
    // and physical removal. Never edit the manager's internal state file.
    let output = if let Some(bytes) = archive {
        let temp = tempfile::tempdir_in(root)?;
        let path = temp.path().join("tool.zip");
        fs::write(&path, bytes)?;
        cmd.args(["install", "--from"]).arg(path).output()?
    } else {
        cmd.arg("remove").arg(&pkg.id).output()?
    };
    ensure!(
        output.status.success(),
        "Scovil could not update the {} tool.",
        pkg.id
    );
    inventory(root)
}

#[tauri::command]
pub async fn scovil_change_tool(
    window: tauri::WebviewWindow,
    app: AppHandle,
    id: String,
    install: bool,
) -> Result<Inventory, String> {
    async fn update(app: AppHandle, id: String, add: bool) -> Result<Inventory> {
        let _guard = app.state::<State>().inner().begin()?;
        let root = install::root(&app)?;
        let pkg = package(&root, &id)?;
        let archive = if add {
            Some(
                download(&pkg, |progress| {
                    let _ = app.emit_to("main", "scovil-tool-progress", progress);
                })
                .await?,
            )
        } else {
            None
        };
        tauri::async_runtime::spawn_blocking(move || change(&root, pkg, archive)).await?
    }
    crate::terminal::ensure_local_window(&window)?;
    update(app, id, install).await.map_err(|e| e.to_string())
}

fn uninstall(root: &Path) -> Result<install::Status> {
    // root is the version subdirectory. Remove *all* bundled editions
    // and portable caches, leaving sibling Pebble data and Downloads alone.
    let dir = root.parent().context("Missing Scovil install directory.")?;
    ensure!(
        dir.ends_with("scovil") && fs::symlink_metadata(dir)?.is_dir(),
        "Invalid Scovil install directory."
    );
    fs::remove_dir_all(dir).context("Close any running Scovil tools and retry uninstalling.")?;
    install::status(root)
}

#[tauri::command]
pub async fn scovil_uninstall(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<install::Status, String> {
    crate::terminal::ensure_local_window(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = app.state::<State>().inner().begin()?;
        uninstall(&install::root(&app)?)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uninstall_is_scoped_to_pebbles_scovil_directory() -> Result<()> {
        let data = tempfile::tempdir()?;
        let root = data.path().join("scovil/0.1.0");
        fs::create_dir_all(root.join("air/.scovil"))?;
        fs::create_dir_all(root.join("core"))?;
        fs::write(data.path().join("saved"), b"keep")?;
        assert!(uninstall(&root.join("air")).is_err());
        assert!(root.exists());
        uninstall(&root)?;
        assert!(!data.path().join("scovil").exists());
        assert_eq!(fs::read(data.path().join("saved"))?, b"keep");
        Ok(())
    }

    #[test]
    #[ignore = "downloads tools from GitHub and uses SCOVIL_RELEASE_DIR"]
    fn manage_released_tools() -> Result<()> {
        let release = std::path::PathBuf::from(std::env::var_os("SCOVIL_RELEASE_DIR").unwrap());
        let data = tempfile::tempdir()?;
        let root = data.path().join("scovil/0.1.0");
        for edition in [Edition::Core, Edition::Air] {
            let ext = if cfg!(windows) {
                "windows-x86_64.zip"
            } else {
                "linux-x86_64.tar.gz"
            };
            let file = release.join(format!("scovil-{}-{ext}", edition.name()));
            install::activate(&root, edition, &fs::read(file)?)?;
            let info = inventory(&root)?;
            assert_eq!(info.packages.len(), 7);
            assert_eq!(info.packages.values().map(Vec::len).sum::<usize>(), 66);
            if edition == Edition::Core {
                assert_eq!(info.installed.len(), 7);
                assert!(package(&root, "images").is_err());
                install::switch(&root, Edition::Air, |_| {})?;
                assert!(inventory(&root)?.installed.is_empty());
                assert!(!root.join("core").exists());
                assert!(package(&root, "images").is_ok());
            } else {
                assert!(info.installed.is_empty());
            }
        }
        let base = inventory(&root)?.storage_bytes;
        assert!(package(&root, "../other").is_err());
        // An altered download entry must fail before any network access.
        // A failed switch must preserve both the active marker and runtime.
        let index = root.join("air/air.json");
        let original = fs::read(&index)?;
        let mut altered: serde_json::Value = serde_json::from_slice(&original)?;
        altered["packages"][0]["downloadBytes"] = serde_json::json!(1);
        fs::write(&index, serde_json::to_vec(&altered)?)?;
        assert!(install::switch(&root, Edition::Core, |_| {}).is_err());
        assert_eq!(install::active(&root), Some(Edition::Air));
        assert!(!root.join("core").exists());
        assert_eq!(fs::read_dir(&root)?.count(), 2);
        fs::write(index, original)?;
        let pkg = package(&root, "images")?;
        let mut events = vec![];
        let bytes = tauri::async_runtime::block_on(download(&pkg, |e| events.push(e.downloaded)))?;
        assert_eq!(events.first(), Some(&0));
        assert_eq!(events.last(), Some(&pkg.download_bytes));
        let added = change(&root, pkg, Some(bytes))?;
        assert_eq!(added.installed, ["images"]);
        assert!(added.storage_bytes > base);
        // The staging ZIP has been deleted. Air must still work offline.
        let workspace = tempfile::tempdir()?;
        let dir = root.join("air");
        fs::write(
            workspace.path().join("source.png"),
            include_bytes!("../../icons/128x128.png"),
        )?;
        let script = workspace.path().join("compress.js");
        fs::write(
            &script,
            r#"await scovil.image.compress({"input":"source.png","output":"out.jpg","size":100000});"#,
        )?;
        let output = command(&dir, Edition::Air)
            .args(["--offline", "--workspace"])
            .arg(workspace.path())
            .arg("run")
            .arg(script)
            .output()?;
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(fs::read(workspace.path().join("out.jpg"))?.starts_with(&[0xff, 0xd8]));
        let removed = change(&root, package(&root, "images")?, None)?;
        assert!(removed.installed.is_empty());
        assert!(removed.storage_bytes < added.storage_bytes);
        let caps = command(&dir, Edition::Air).arg("capabilities").output()?;
        let caps: serde_json::Value = serde_json::from_slice(&caps.stdout)?;
        assert!(caps["operations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|op| op["id"] == "image.compress" && op["onDemand"] == true));
        for edition in [Edition::Core, Edition::Air] {
            let mut progress = vec![];
            install::switch(&root, edition, |event| {
                assert_eq!(event.edition, edition);
                assert_eq!(event.total, 7);
                progress.push(event.completed);
            })?;
            assert_eq!(progress, (0..=7).collect::<Vec<_>>());
            let info = inventory(&root)?;
            assert_eq!(info.edition, edition);
            if edition == Edition::Core {
                assert_eq!(info.installed.len(), 7);
                assert!(!root.join("air").exists());
            } else {
                assert!(info.installed.is_empty());
                assert!(!root.join("core").exists());
                assert!(info.storage_bytes < added.storage_bytes);
                assert!(package(&root, "images").is_ok());
            }
        }
        uninstall(&root)?;
        assert!(!root.exists());
        Ok(())
    }
}
