use super::install::{activate, active, Edition};
use super::*;
use serde_json::json;
use std::path::PathBuf;

fn packet(script: &str, files: &[(&str, &[u8])]) -> Vec<u8> {
    let metadata: Vec<_> = files
        .iter()
        .map(|(name, bytes)| json!({"name":name,"size":bytes.len()}))
        .collect();
    let mut bytes = json!({"files": metadata, "script":script})
        .to_string()
        .into_bytes();
    bytes.push(b'\n');
    for (_, file) in files {
        bytes.extend_from_slice(file);
    }
    bytes
}

#[test]
fn rejects_untrusted_archives_and_unsafe_names() {
    let root = tempfile::tempdir().unwrap();
    assert!(activate(root.path(), Edition::Air, b"invalid").is_err());
    assert_eq!(active(root.path()), None);
    for name in [
        "../outside.pdf",
        "C:\\test.pdf",
        "LPT1.pdf",
        "a.exe",
        "a.pdf:evil",
        "a.pdf.lnk",
        ".secret",
        "a\r.txt",
    ] {
        assert!(!script::output_name(name), "{name}");
    }
}

#[test]
fn publishes_without_overwriting() -> Result<()> {
    let dest = tempfile::tempdir()?;
    let input = dest.path().join("original");
    fs::write(&input, "new")?;
    fs::write(dest.path().join("file.txt"), "keep")?;
    assert_eq!(
        publish(&input, dest.path(), "file.txt", 3)?.name,
        "file (1).txt"
    );
    assert_eq!(fs::read(dest.path().join("file.txt"))?, b"keep");
    assert_eq!(fs::read(dest.path().join("file (1).txt"))?, b"new");
    Ok(())
}

#[test]
#[ignore = "set SCOVIL_RELEASE_DIR to the v0.1.0 release assets"]
fn released_runtime() -> Result<()> {
    let release = PathBuf::from(std::env::var_os("SCOVIL_RELEASE_DIR").unwrap());
    let root = tempfile::tempdir()?;
    let downloads = tempfile::tempdir()?;
    let root = root.path();
    let downloads = downloads.path();
    let ext = if cfg!(windows) {
        "windows-x86_64.zip"
    } else {
        "linux-x86_64.tar.gz"
    };
    let archive =
        |edition: Edition| fs::read(release.join(format!("scovil-{}-{ext}", edition.name())));
    activate(root, Edition::Core, &archive(Edition::Core)?)?;
    assert_eq!(active(root), Some(Edition::Core));
    let run_task = |script: &str, files: &[(&str, &[u8])]| {
        run(
            root,
            downloads,
            &packet(script, files),
            &AtomicBool::new(false),
        )
    };
    let png = include_bytes!("../../icons/128x128.png");
    let files = [("café.png", png.as_slice())];
    let result = run_task(
        r#"await scovil.image.compress({"input":"file1.png","output":"small.jpg","size":100000});"#,
        &files,
    )?;
    assert!(result[0].bytes > 0 && result[0].bytes <= 100000);
    assert!(fs::read(downloads.join("small.jpg"))?.starts_with(&[0xff, 0xd8]));
    let result = run_task(
        r#"await scovil.image.compress({"input":"file1.png","output":"tmp.jpg","size":100000});
await scovil.pdf.fromImages({"inputs":["tmp.jpg"],"output":"photo.pdf"});"#,
        &files,
    )?;
    assert_eq!(result.len(), 1);
    assert!(!downloads.join("tmp.jpg").exists());
    let pdf = fs::read(downloads.join("photo.pdf"))?;
    assert!(pdf.starts_with(b"%PDF"));
    run_task(
        r#"await scovil.pdf.merge({"inputs":["file1.pdf","file2.pdf"],"output":"joined.pdf"});"#,
        &[("book.pdf", &pdf), ("book.pdf", &pdf)],
    )?;
    run_task(
        r#"await scovil.pdf.split({"input":"file1.pdf","directory":"pages"});"#,
        &[("joined.pdf", &fs::read(downloads.join("joined.pdf"))?)],
    )?;
    assert_eq!(fs::read_dir(downloads.join("pages"))?.count(), 2);
    run_task(
        r#"await scovil.text.read({"input":"file1.txt"});
await scovil.text.sort({"text":"$text","unique":true});
await scovil.text.write({"text":"$text","output":"sorted.txt"});"#,
        &[("a.txt", b"b\na\na")],
    )?;
    assert_eq!(fs::read(downloads.join("sorted.txt"))?, b"a\nb");
    for script in [
        r#"await scovil.fs.delete({"inputs":["file1.png"],"confirm":true});"#,
        r#"await scovil.image.compress({"input":"../file1.png","output":"no.jpg"});"#,
        r#"await scovil.image.compress({"input":"file1.png","output":"../no.jpg"});"#,
        r#"await scovil.image.compress({"input":"file1.png","output":"no.jpg","overwrite":true});"#,
        r#"await scovil.image.compress({"input":"file1.png","output":"no.jpg"});console.log(1);"#,
        r#"await scovil.image.compress({"input":"file1.png","output":"no.jpg"});
await scovil.image.convert({"input":"file1.png","output":"invalid.pdf"});"#,
    ] {
        assert!(run_task(script, &files).is_err(), "{script}");
        assert!(!downloads.join("no.jpg").exists());
    }
    assert!(activate(root, Edition::Air, b"corrupt").is_err());
    assert_eq!(active(root), Some(Edition::Core));
    activate(root, Edition::Air, &archive(Edition::Air)?)?;
    assert_eq!(active(root), Some(Edition::Air));
    // Exercise Air's on-demand acquisition with the official worker ZIP as
    // a local registry mirror so the test never needs GitHub or user state.
    let air = root.join("air");
    let mirror = tempfile::tempdir()?;
    let mut catalog: serde_json::Value = serde_json::from_slice(&fs::read(air.join("air.json"))?)?;
    let packages = catalog["packages"].as_array_mut().unwrap();
    packages.retain(|p| p["id"] == "images");
    let asset = packages[0]["url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap();
    fs::copy(release.join(asset), mirror.path().join(asset))?;
    packages[0]["url"] = json!(asset);
    let index = mirror.path().join("index.json");
    fs::write(&index, serde_json::to_vec(&catalog)?)?;
    let registry = Command::new(install::executable(&air))
        .args(["--portable", "--offline", "registry", "add", "mirror"])
        .arg(index)
        .output()?;
    assert!(
        registry.status.success(),
        "{}",
        String::from_utf8_lossy(&registry.stderr)
    );
    let result = run_task(
        r#"await scovil.image.compress({"input":"file1.png","output":"small.jpg","size":100000});"#,
        &files,
    )?;
    assert_eq!(result[0].name, "small (1).jpg");
    assert!(result[0].bytes > 0 && result[0].bytes <= 100000);
    let state: serde_json::Value =
        serde_json::from_slice(&fs::read(air.join(".scovil/state.json"))?)?;
    assert_eq!(state["installed"], json!({}));
    assert!(!root.join("core").exists());
    assert_eq!(fs::read_dir(root)?.count(), 2);
    Ok(())
}
