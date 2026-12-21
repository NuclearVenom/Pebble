//! On-demand updates for Pebble's private Scovil runtime. All URLs and
//! download hashes come from the official stable release, never from IPC.
use super::{
    command,
    install::{self, Edition, Status},
    packages, State,
};
use anyhow::{ensure, Context, Result};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, path::Path};
use tauri::{AppHandle, Emitter, Manager};

const LATEST: &str = "https://api.github.com/repos/NuclearVenom/Scovil/releases/latest";

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    size: usize,
    digest: Option<String>,
}

impl Release {
    fn version(&self) -> Result<Version> {
        let version = Version::parse(self.tag_name.trim_start_matches('v'))?;
        ensure!(
            !self.draft
                && !self.prerelease
                && version.pre.is_empty()
                && self.tag_name == format!("v{version}"),
            "Expected a stable Scovil release."
        );
        Ok(version)
    }

    fn asset(&self, name: &str, limit: usize) -> Result<&Asset> {
        let asset = self
            .assets
            .iter()
            .find(|a| a.name == name)
            .context("This Scovil release is missing a file for your platform.")?;
        ensure!(
            (1..=limit).contains(&asset.size),
            "Invalid Scovil update size."
        );
        ensure!(
            asset
                .digest
                .as_deref()
                .and_then(|s| s.strip_prefix("sha256:"))
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())),
            "Missing Scovil release checksum."
        );
        Ok(asset)
    }

    async fn download(&self, asset: &Asset, mut progress: impl FnMut(usize)) -> Result<Vec<u8>> {
        let url = format!(
            "https://github.com/NuclearVenom/Scovil/releases/download/{}/{}",
            self.tag_name, asset.name
        );
        let bytes = install::fetch(&url, asset.size, |n, _| progress(n)).await?;
        verify(asset, &bytes)?;
        Ok(bytes)
    }
}

fn verify(asset: &Asset, bytes: &[u8]) -> Result<()> {
    let actual = format!("sha256:{:x}", Sha256::digest(bytes));
    ensure!(
        bytes.len() == asset.size && asset.digest.as_ref() == Some(&actual),
        "Scovil update checksum mismatch."
    );
    Ok(())
}

async fn latest() -> Result<Release> {
    let mut response = install::download_client()?
        .get(LATEST)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await?
        .error_for_status()
        .context("Could not check GitHub for Scovil updates. Try again later.")?;
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            data.len() + chunk.len() <= 2 << 20,
            "Scovil release metadata is too large."
        );
        data.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&data)?)
}

type Versions = BTreeMap<String, Version>;

#[derive(Deserialize)]
struct Tool {
    id: String,
    version: String,
}

fn versions(tools: Vec<Tool>) -> Result<Versions> {
    let mut result = BTreeMap::new();
    for tool in tools {
        ensure!(
            result
                .insert(tool.id, Version::parse(&tool.version)?)
                .is_none(),
            "Duplicate Scovil tool."
        );
    }
    Ok(result)
}

fn installed(dir: &Path) -> Result<Versions> {
    let output = command(dir, Edition::Air)
        .args(["--offline", "package", "list"])
        .output()?;
    ensure!(
        output.status.success(),
        "Could not check installed Scovil tools."
    );
    versions(serde_json::from_slice(&output.stdout)?)
}

#[derive(Deserialize)]
struct Index {
    packages: Vec<Tool>,
}

struct Plan {
    edition: Edition,
    version: Version,
    release: Release,
    core: Option<(Vec<u8>, Versions)>,
}

fn tools_changed(local: &Versions, remote: &Versions) -> Result<bool> {
    ensure!(
        local
            .iter()
            .all(|(id, v)| remote.get(id).is_some_and(|new| new >= v)),
        "The Scovil release would remove or downgrade an installed tool."
    );
    Ok(local != remote)
}

struct Installation {
    edition: Edition,
    version: Version,
    tools: Option<Versions>,
}

fn snapshot(root: &Path) -> Result<Installation> {
    let edition = install::active(root).context("Install Scovil first.")?;
    let dir = root.join(edition.name());
    Ok(Installation {
        edition,
        version: install::version(&dir)?,
        tools: (edition == Edition::Core)
            .then(|| installed(&dir))
            .transpose()?,
    })
}

async fn check(local: Installation, release: Release) -> Result<Option<Plan>> {
    let Installation {
        edition,
        version: current,
        tools,
    } = local;
    let version = release.version()?;
    if version < current || (edition == Edition::Air && version == current) {
        return Ok(None);
    }
    release.asset(edition.release()?.0, 128 << 20)?;
    let mut core = None;
    if let Some(local) = tools {
        let name = format!("index-{}-x86_64.json", std::env::consts::OS);
        let asset = release.asset(&name, 8 << 20)?;
        let bytes = release.download(asset, |_| {}).await?;
        let index: Index = serde_json::from_slice(&bytes)?;
        let remote = versions(index.packages)?;
        let changed = tools_changed(&local, &remote)?;
        if current == version && !changed {
            return Ok(None);
        }
        core = Some((bytes, remote));
    }
    Ok(Some(Plan {
        edition,
        version,
        release,
        core,
    }))
}

#[tauri::command]
pub async fn scovil_check_update(
    window: tauri::WebviewWindow,
    app: AppHandle,
) -> Result<Option<String>, String> {
    crate::terminal::ensure_local_window(&window)?;
    async fn run(app: AppHandle) -> Result<Option<String>> {
        // Release the runtime before either network request. A slow update
        // server should never keep the user from processing attachments.
        let local = tauri::async_runtime::spawn_blocking(move || {
            let _guard = app.state::<State>().inner().begin()?;
            snapshot(&install::root(&app)?)
        })
        .await??;
        Ok(check(local, latest().await?)
            .await?
            .map(|p| p.version.to_string()))
    }
    run(app).await.map_err(|e| e.to_string())
}

// The platform index can publish new workers before the bundled Core
// archive is refreshed. Rebuild only inside staging in that case.
fn refresh_core(
    dir: &Path,
    index: &[u8],
    expected: &Versions,
    report: &mut impl FnMut(usize),
) -> Result<()> {
    if installed(dir)? != *expected {
        fs::rename(dir.join(".scovil"), dir.with_file_name("bundled-state"))?;
        fs::write(dir.join("air.json"), index)?;
        packages::pin_updated_catalog(dir)?;
        packages::switch_tools(dir, Edition::Core, |event| {
            report(80 + 17 * event.completed / event.total);
        })?;
        ensure!(
            installed(dir)? == *expected,
            "Scovil could not install every tool."
        );
        let output = command(dir, Edition::Core).arg("capabilities").output()?;
        ensure!(
            output.status.success(),
            "Could not refresh the Scovil tool list."
        );
        let caps: serde_json::Value = serde_json::from_slice(&output.stdout)?;
        let file = dir.join("tools.json");
        let mut tools: serde_json::Value = serde_json::from_slice(&fs::read(&file)?)?;
        tools["operations"] = caps["operations"].clone();
        fs::write(file, serde_json::to_vec(&tools)?)?;
    }
    Ok(())
}

fn apply(root: &Path, plan: Plan, bytes: &[u8], mut report: impl FnMut(usize)) -> Result<Status> {
    let edition = plan.edition;
    ensure!(
        install::active(root) == Some(edition),
        "Scovil edition changed. Check again."
    );
    let staging = tempfile::tempdir_in(root)?;
    let dir = staging.path().join("release");
    fs::create_dir(&dir)?;
    install::extract(bytes, &dir)?;
    ensure!(
        install::version(&dir)? == plan.version,
        "Unexpected Scovil Manager version."
    );
    report(80);
    packages::pin_updated_catalog(&dir)?;
    if let Some((index, expected)) = plan.core {
        refresh_core(&dir, &index, &expected, &mut report)?;
    } else {
        // The Air check only looks at the Manager. Preserve any packages
        // explicitly kept on this device when installing the new release.
        let kept = installed(&root.join("air"))?;
        for (i, id) in kept.keys().enumerate() {
            let output = command(&dir, edition)
                .args(["package", "install", "--", id])
                .output()?;
            ensure!(
                output.status.success(),
                "Could not restore the local {id} tool. Update cancelled."
            );
            report(80 + 17 * (i + 1) / kept.len());
        }
    }
    report(98);
    let status = install::commit(root, edition, staging.path())?;
    report(100);
    Ok(status)
}

#[derive(Serialize, Clone)]
struct Progress<'a> {
    version: &'a str,
    percent: usize,
}

#[tauri::command]
pub async fn scovil_update(
    window: tauri::WebviewWindow,
    app: AppHandle,
    version: String,
) -> Result<Status, String> {
    crate::terminal::ensure_local_window(&window)?;
    async fn run(app: AppHandle, version: String) -> Result<Status> {
        let _guard = app.state::<State>().inner().begin()?;
        let root = install::root(&app)?;
        // Recheck in native code. The webview supplies only the user's
        // expected version, never the download URL, checksum or executable.
        let plan = check(snapshot(&root)?, latest().await?)
            .await?
            .context("Scovil is already up to date.")?;
        ensure!(
            plan.version.to_string() == version,
            "The release changed. Check again."
        );
        let events = app.clone();
        let report = move |percent| {
            let _ = events.emit_to(
                "main",
                "scovil-update-progress",
                Progress {
                    version: &version,
                    percent,
                },
            );
        };
        let asset = plan.release.asset(plan.edition.release()?.0, 128 << 20)?;
        let bytes = plan
            .release
            .download(asset, |n| report(75 * n / asset.size))
            .await?;
        tauri::async_runtime::spawn_blocking(move || apply(&root, plan, &bytes, report)).await?
    }
    run(app, version).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn core_checks_for_additions_and_newer_tools() -> Result<()> {
        let local = Versions::from([("pdf".into(), Version::parse("0.9.0")?)]);
        let mut remote = local.clone();
        assert!(!tools_changed(&local, &remote)?);
        remote.insert("audio".into(), Version::parse("0.1.0")?);
        assert!(tools_changed(&local, &remote)?);
        remote.remove("audio");
        remote.insert("pdf".into(), Version::parse("0.10.0")?);
        assert!(tools_changed(&local, &remote)?);
        assert!(tools_changed(&remote, &local).is_err());
        assert!(tools_changed(&local, &Versions::new()).is_err());
        Ok(())
    }

    #[test]
    fn air_ignores_tools_and_rejects_downgrades() -> Result<()> {
        let root = tempfile::tempdir()?;
        let dir = root.path().join("air");
        fs::create_dir(&dir)?;
        fs::write(root.path().join("active"), br#""air""#)?;
        fs::write(install::executable(&dir), b"")?;
        fs::write(dir.join("air.json"), b"")?;
        fs::write(dir.join("tools.json"), br#"{"version":"0.10.0"}"#)?;
        for tag in ["v0.9.0", "v0.10.0"] {
            let release = Release {
                tag_name: tag.into(),
                draft: false,
                prerelease: false,
                assets: vec![],
            };
            assert!(
                tauri::async_runtime::block_on(check(snapshot(root.path())?, release))?.is_none()
            );
        }
        Ok(())
    }

    #[test]
    fn rejects_bad_downloads_and_unstable_tags() {
        let release = Release {
            tag_name: "v0.2.0-beta".into(),
            draft: false,
            prerelease: false,
            assets: vec![Asset {
                name: "archive".into(),
                size: 3,
                digest: Some(format!("sha256:{:x}", Sha256::digest(b"abc"))),
            }],
        };
        assert!(release.version().is_err());
        let asset = release.asset("archive", 4).unwrap();
        assert!(verify(asset, b"abc").is_ok());
        assert!(verify(asset, b"bad").is_err());
        assert!(release.asset("archive", 2).is_err());
        assert!(release.asset("../archive", 4).is_err());
    }

    #[test]
    #[ignore = "uses live Scovil GitHub releases and local base archives"]
    fn live_scovil_updates() -> Result<()> {
        let dist = std::path::PathBuf::from(std::env::var_os("SCOVIL_RELEASE_DIR").unwrap());
        for edition in [Edition::Air, Edition::Core] {
            let temp = tempfile::tempdir()?;
            let root = temp.path();
            let name = edition.release()?.0;
            install::activate(root, edition, &fs::read(dist.join(name))?)?;
            let dir = root.join(edition.name());
            if edition == Edition::Air {
                let worker = dist.join(format!(
                    "utilities-0.1.0-{}-x86_64.zip",
                    std::env::consts::OS
                ));
                let result = command(&dir, edition)
                    .args(["--offline", "package", "install", "--from"])
                    .arg(worker)
                    .output()?;
                assert!(result.status.success());
            }
            let manifest = dir.join("tools.json");
            let mut tools: serde_json::Value = serde_json::from_slice(&fs::read(&manifest)?)?;
            tools["version"] = serde_json::json!("0.0.1");
            fs::write(&manifest, serde_json::to_vec(&tools)?)?;
            let plan = tauri::async_runtime::block_on(async {
                check(snapshot(root)?, latest().await?).await
            })?
            .context("Expected an update")?;
            let version = plan.version.to_string();
            let asset = plan.release.asset(name, 128 << 20)?;
            let bytes = tauri::async_runtime::block_on(plan.release.download(asset, |_| {}))?;
            let mut events = vec![];
            let updated = apply(root, plan, &bytes, |n| events.push(n))?;
            assert_eq!(updated.version, version);
            assert_eq!(events.last(), Some(&100));
            assert_eq!(install::active(root), Some(edition));
            let local = installed(&dir)?;
            if edition == Edition::Air {
                assert!(local.contains_key("utilities"));
            } else {
                assert!(local.len() >= 7);
                // Simulate an older bundle with one fewer tool at the same
                // Manager version. Exercise the independent index refresh.
                for args in [
                    ["init", "--mode", "air"],
                    ["package", "remove", "utilities"],
                ] {
                    let output = command(&dir, edition).args(args).output()?;
                    assert!(output.status.success());
                }
                let plan = tauri::async_runtime::block_on(async {
                    check(snapshot(root)?, latest().await?).await
                })?
                .context("Expected a tool-only update")?;
                assert_eq!(plan.version.to_string(), version);
                let (index, expected) = plan.core.unwrap();
                let mut steps = vec![];
                refresh_core(&dir, &index, &expected, &mut |step| steps.push(step))?;
                assert!(!steps.is_empty());
                assert_eq!(installed(&dir)?, local);
                assert_eq!(install::status(root)?.version, version);
            }
            assert!(tauri::async_runtime::block_on(async {
                check(snapshot(root)?, latest().await?).await
            })?
            .is_none());
            println!(
                "{edition:?} upgraded to {version}, {} tools installed",
                local.len()
            );
        }
        Ok(())
    }
}
