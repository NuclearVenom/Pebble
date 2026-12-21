//! Accept only individual Scovil calls with literal JSON arguments. Rebuild
//! the program from the verified catalog and parsed data, never from JS source.
use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::Path,
};

const OPERATIONS: &[&str] = &[
    "archive.create",
    "archive.extract",
    "archive.extract-all",
    "archive.list",
    "csv.json",
    "data.format",
    "data.pointer",
    "data.validate",
    "fs.compare",
    "fs.copy",
    "fs.duplicates",
    "fs.inspect",
    "fs.join",
    "fs.sha256",
    "image.batch",
    "image.compress",
    "image.convert",
    "image.crop",
    "image.flip",
    "image.info",
    "image.remove-background",
    "image.resize",
    "image.rotate",
    "image.watermark",
    "media.compress",
    "media.frame",
    "media.mp3",
    "media.probe",
    "media.trim",
    "media.wav",
    "pdf.compress",
    "pdf.delete",
    "pdf.extract",
    "pdf.from-images",
    "pdf.info",
    "pdf.merge",
    "pdf.render",
    "pdf.reorder",
    "pdf.rotate",
    "pdf.split",
    "pdf.text",
    "pdf.text-docx",
    "text.base64",
    "text.clean",
    "text.count",
    "text.eol",
    "text.read",
    "text.replace",
    "text.search",
    "text.sort",
    "text.urldecode",
    "text.urlencode",
    "text.write",
];

pub(super) struct Catalog(BTreeMap<String, InputSchema>);

#[derive(Deserialize)]
struct InputSchema {
    required: Vec<String>,
    properties: BTreeMap<String, Value>,
}

impl InputSchema {
    fn validate(&self, name: &str, fields: &serde_json::Map<String, Value>) -> Result<()> {
        for key in &self.required {
            ensure!(fields.contains_key(key), "Missing {key} in {name}.");
        }
        for (key, value) in fields {
            let kind = self.properties.get(key).and_then(|s| s["type"].as_str());
            let valid = match kind {
                Some("integer") => value.is_u64() || value.is_i64(),
                Some("number") => value.is_number(),
                Some("array") => value.is_array(),
                Some("string") => value.is_string(),
                Some("boolean") => value.is_boolean(),
                _ => false,
            };
            ensure!(
                key != "overwrite" && valid,
                "Invalid {key} option for {name}."
            );
        }
        Ok(())
    }
}

fn method(id: &str) -> String {
    let mut parts = id.split('-');
    let mut name = parts.next().unwrap().to_owned();
    for part in parts {
        let mut chars = part.chars();
        if let Some(first) = chars.next() {
            name.push(first.to_ascii_uppercase());
            name.extend(chars);
        }
    }
    name
}

pub(super) fn catalog(dir: &Path) -> Result<Catalog> {
    let manifest: Value = serde_json::from_slice(&fs::read(dir.join("tools.json"))?)?;
    let mut tools = BTreeMap::new();
    for op in manifest["operations"]
        .as_array()
        .context("Missing Scovil operations.")?
    {
        let id = op["id"]
            .as_str()
            .context("Missing Scovil operation name.")?;
        if OPERATIONS.contains(&id) {
            tools.insert(
                method(id),
                serde_json::from_value(op["inputSchema"].clone())?,
            );
        }
    }
    ensure!(
        tools.len() == OPERATIONS.len(),
        "Unsupported Scovil catalog."
    );
    Ok(Catalog(tools))
}

impl Catalog {
    pub fn summary(&self) -> String {
        let mut summary = String::new();
        for (name, schema) in &self.0 {
            let mut fields = Vec::new();
            for key in schema.properties.keys() {
                if key == "overwrite" {
                    continue;
                }
                let optional = !schema.required.contains(key);
                fields.push(format!("{key}{}", if optional { "?" } else { "" }));
            }
            summary.push_str(&format!("{}({})\n", name, fields.join(",")));
        }
        summary
    }
}

pub(super) fn safe_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    !stem.is_empty()
        && name.len() <= 140
        && !name.ends_with(['.', ' '])
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || " ._-()".contains(c))
        && !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")))
}

pub(super) fn output_name(name: &str) -> bool {
    safe_name(name)
        && name.rsplit_once('.').is_some_and(|(_, ext)| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "pdf"
                    | "docx"
                    | "zip"
                    | "png"
                    | "jpg"
                    | "jpeg"
                    | "bmp"
                    | "webp"
                    | "gif"
                    | "mp4"
                    | "mp3"
                    | "wav"
                    | "txt"
                    | "md"
                    | "json"
                    | "csv"
                    | "tsv"
            )
        })
}

pub(super) struct Program {
    pub source: String,
    pub outputs: Vec<String>,
}

pub(super) fn compile(
    catalog: &Catalog,
    script: &str,
    mut inputs: HashMap<String, String>,
) -> Result<Program> {
    let mut source = String::from("let result;\n");
    let mut outputs = Vec::<String>::new();
    let mut used = Vec::new();
    let mut names: Vec<String> = inputs.keys().cloned().collect();
    let mut has_result = false;
    let lines: Vec<_> = script
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    ensure!(
        (1..=16).contains(&lines.len()) && script.len() <= 16384,
        "Use 1–16 Scovil calls."
    );
    for line in lines {
        let (name, literal) = line
            .strip_prefix("await scovil.")
            .and_then(|s| s.trim_end_matches(';').strip_suffix(')'))
            .and_then(|s| s.split_once('('))
            .context("Expected a Scovil call with JSON arguments.")?;
        let (name, schema) = catalog
            .0
            .get_key_value(name)
            .context("Unsupported Scovil operation.")?;
        let mut args: Value = serde_json::from_str(literal).context("Expected JSON arguments.")?;
        let fields = args.as_object_mut().context("Expected a JSON object.")?;
        schema.validate(name, fields)?;
        let mut resolve = |value: &mut Value| -> Result<()> {
            let alias = value.as_str().context("Expected a file alias.")?;
            let path = inputs
                .get(alias)
                .context("Only attached files or earlier outputs can be used.")?;
            used.push(alias.to_owned());
            *value = json!(path);
            Ok(())
        };
        for key in ["input", "overlay"] {
            if let Some(v) = fields.get_mut(key) {
                resolve(v)?;
            }
        }
        if let Some(v) = fields.get_mut("inputs") {
            let files = v.as_array_mut().context("Expected an array of files.")?;
            ensure!((1..=32).contains(&files.len()), "Expected 1–32 inputs.");
            for f in files {
                resolve(f)?;
            }
        }
        for key in ["output", "directory"] {
            if let Some(v) = fields.get(key) {
                let path = v.as_str().context("Expected an output name.")?;
                ensure!(
                    if key == "directory" {
                        safe_name(path) && !path.contains('.')
                    } else {
                        output_name(path)
                    },
                    "Use a simple output name with a supported extension."
                );
                ensure!(
                    !names.iter().any(|n| n.eq_ignore_ascii_case(path)),
                    "Use a new name for each output."
                );
                names.push(path.to_owned());
                if key == "output" {
                    inputs.insert(path.to_owned(), path.to_owned());
                }
                outputs.push(path.to_owned());
            }
        }
        let argument = if let Some(binding) = fields.remove("text") {
            ensure!(has_result, "Read an input before processing text.");
            let value = match binding.as_str() {
                Some("$text") => "result.text",
                Some("$json") => "JSON.stringify(result, null, 2)",
                _ => anyhow::bail!("Text must come from a previous Scovil call."),
            };
            format!("{{...{args}, text: {value}}}")
        } else {
            args.to_string()
        };
        source.push_str(&format!("result = await scovil.{name}({argument});\n"));
        has_result = true;
    }
    // Only leaf results are delivered. Intermediate files stay in the job folder.
    outputs.retain(|name| !used.contains(name));
    ensure!(
        !outputs.is_empty(),
        "The Scovil script produced no downloadable result."
    );
    source.push_str("return true;\n");
    Ok(Program { source, outputs })
}

#[test]
fn only_catalog_calls_on_known_files_are_compiled() {
    let schema = serde_json::from_value(json!({
        "required":["input","output"],
        "properties":{"input":{"type":"string"},"output":{"type":"string"},
            "size":{"type":"integer"},"overwrite":{"type":"boolean"}}
    }))
    .unwrap();
    let catalog = Catalog(BTreeMap::from([("image.compress".to_owned(), schema)]));
    let check = |source: &str| {
        compile(
            &catalog,
            source,
            HashMap::from([("file1.png".into(), "upload1/pic.png".into())]),
        )
    };
    let valid =
        r#"await scovil.image.compress({"input":"file1.png","output":"ok.jpg","size":100000});"#;
    assert_eq!(check(valid).unwrap().outputs, ["ok.jpg"]);
    for bad in [
        valid.replace("100000", r#""100kb""#),
        valid.replace("ok.jpg", "../escape.jpg"),
        valid.replace("file1.png", "other.png"),
        valid.replace("image.compress", "fs.delete"),
        valid.replace("100000", r#"100000,"overwrite":true"#),
        format!("{valid} alert(1);"),
        format!("{valid}\n{valid}"),
    ] {
        assert!(check(&bad).is_err());
    }
}
