use serde::{Deserialize, Serialize};
use std::{
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{Arc, Mutex},
    thread,
};
use tauri::{AppHandle, Emitter, Manager, State, Url, WebviewWindow};

const HOST_SCRIPT: &str = include_str!("powershell-host.ps1");
const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
const MAX_RECORD_BYTES: usize = 64 * 1024;

#[derive(Clone, Default)]
pub struct TerminalManager(Arc<Mutex<TerminalState>>);

struct Session {
    child: Child,
    stdin: ChildStdin,
}

struct ActiveCommand {
    id: String,
    output_bytes: usize,
    truncated: bool,
}

struct TerminalState {
    session: Option<Session>,
    active: Option<ActiveCommand>,
    generation: u64,
    cwd: PathBuf,
}

impl Default for TerminalState {
    fn default() -> Self {
        Self {
            session: None,
            active: None,
            generation: 0,
            cwd: std::env::var_os("USERPROFILE")
                .map(PathBuf::from)
                .or_else(|| std::env::current_dir().ok())
                .unwrap_or_else(|| PathBuf::from("C:\\")),
        }
    }
}

#[derive(Clone, Serialize)]
struct OutputEvent {
    id: String,
    text: String,
}

#[derive(Clone, Serialize)]
pub(super) struct FinishedEvent {
    id: String,
    exit_code: i32,
    cwd: String,
    reason: String,
}

#[derive(Deserialize)]
struct HostRecord {
    kind: String,
    id: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    exit_code: i32,
    #[serde(default)]
    cwd: String,
}

fn validate_request(id: &str, command: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 80 || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return Err("Invalid terminal request identifier.".into());
    }
    if command.trim().is_empty() || command.len() > 64 * 1024 || command.contains('\0') {
        return Err("Enter a command of up to 64 KB, without null characters.".into());
    }
    Ok(())
}

pub(crate) fn ensure_local_window(window: &WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|e| e.to_string())?;
    let dev_url = window.app_handle().config().build.dev_url.as_ref();
    if !is_local_window(window.label(), &url, dev_url, tauri::is_dev()) {
        return Err(format!(
            "Local tools are restricted to Pebble's configured app window (origin: {}). Restart Pebble after updating.",
            url.origin().ascii_serialization()
        ));
    }
    Ok(())
}

fn is_local_window(label: &str, url: &Url, dev_url: Option<&Url>, development: bool) -> bool {
    if label != "main" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let bundled_origin = url.port().is_none()
        && ((url.scheme() == "tauri" && url.host_str() == Some("localhost"))
            || (matches!(url.scheme(), "http" | "https")
                && url.host_str() == Some("tauri.localhost")));
    // `cargo tauri dev` can serve frontendDist over its own HTTP server.
    // Match Tauri's configured development origin, including its exact port,
    // instead of assuming every app window uses the bundled protocol URL.
    bundled_origin
        || (development
            && matches!(url.scheme(), "http" | "https")
            && dev_url.is_some_and(|expected| url.origin() == expected.origin()))
}

// -EncodedCommand avoids passing bootstrap quotes through PowerShell's
// command-line parser. User commands travel separately as JSON over stdin.
fn encoded_script(script: &str) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut result = String::new();
    for chunk in bytes.chunks(3) {
        let a = chunk[0] as usize;
        let b = chunk.get(1).copied().unwrap_or(0) as usize;
        let c = chunk.get(2).copied().unwrap_or(0) as usize;
        result.push(ALPHABET[a >> 2] as char);
        result.push(ALPHABET[((a & 3) << 4) | (b >> 4)] as char);
        result.push(if chunk.len() > 1 {
            ALPHABET[((b & 15) << 2) | (c >> 6)] as char
        } else {
            '='
        });
        result.push(if chunk.len() > 2 {
            ALPHABET[c & 63] as char
        } else {
            '='
        });
    }
    result
}

fn hide_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    let _ = command;
}

fn spawn_shell(cwd: &Path) -> io::Result<Child> {
    let encoded = encoded_script(HOST_SCRIPT);
    let mut last_error = None;
    for executable in ["pwsh.exe", "powershell.exe"] {
        let mut command = Command::new(executable);
        command.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            &encoded,
        ]);
        command
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        hide_console(&mut command);
        match command.spawn() {
            Ok(child) => return Ok(child),
            Err(error) if error.kind() == io::ErrorKind::NotFound => last_error = Some(error),
            Err(error) => return Err(error),
        }
    }
    Err(last_error
        .unwrap_or_else(|| io::Error::new(io::ErrorKind::NotFound, "PowerShell was not found.")))
}

fn kill_session(mut session: Session) {
    #[cfg(windows)]
    {
        let mut killer = Command::new("taskkill.exe");
        killer
            .args(["/PID", &session.child.id().to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        hide_console(&mut killer);
        let _ = killer.status();
    }
    let _ = session.child.kill();
    let _ = session.child.wait();
}

// Bound memory even when a native program bypasses the host and writes a
// very long line directly to stdout/stderr.
fn read_record(reader: &mut impl BufRead) -> io::Result<Option<String>> {
    let mut bytes = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            break;
        }
        let until_newline = available
            .iter()
            .position(|&b| b == b'\n')
            .map(|n| n + 1)
            .unwrap_or(available.len());
        let count = until_newline.min(MAX_RECORD_BYTES - bytes.len());
        let complete = available.get(count.wrapping_sub(1)) == Some(&b'\n');
        bytes.extend_from_slice(&available[..count]);
        reader.consume(count);
        if complete || bytes.len() == MAX_RECORD_BYTES {
            break;
        }
    }
    Ok(if bytes.is_empty() {
        None
    } else {
        Some(String::from_utf8_lossy(&bytes).into_owned())
    })
}

impl TerminalManager {
    fn publish_output(&self, app: &AppHandle, generation: u64, id: Option<&str>, text: String) {
        let event = {
            let Ok(mut state) = self.0.lock() else {
                return;
            };
            if state.generation != generation {
                return;
            }
            let Some(active) = state.active.as_mut() else {
                return;
            };
            if id.is_some_and(|id| id != active.id) || active.truncated {
                return;
            }
            let remaining = MAX_OUTPUT_BYTES.saturating_sub(active.output_bytes);
            let mut end = text.len().min(remaining);
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            let mut limited = text[..end].to_owned();
            active.output_bytes += end;
            if end < text.len() {
                active.truncated = true;
                limited.push_str("\n[Output limited to 1 MB. The command is still running.]\n");
            }
            OutputEvent {
                id: active.id.clone(),
                text: limited,
            }
        };
        let _ = app.emit_to("main", "pebble:terminal-output", event);
    }

    fn handle_record(&self, app: &AppHandle, generation: u64, line: String) {
        match serde_json::from_str::<HostRecord>(&line) {
            Ok(record) if record.kind == "output" => {
                self.publish_output(app, generation, Some(&record.id), record.text);
            }
            Ok(record) if record.kind == "done" => {
                let event = {
                    let Ok(mut state) = self.0.lock() else {
                        return;
                    };
                    if state.generation != generation
                        || state.active.as_ref().map(|a| a.id.as_str()) != Some(&record.id)
                    {
                        return;
                    }
                    state.active = None;
                    if !record.cwd.is_empty() {
                        state.cwd = PathBuf::from(&record.cwd);
                    }
                    FinishedEvent {
                        id: record.id,
                        exit_code: record.exit_code,
                        cwd: record.cwd,
                        reason: "completed".into(),
                    }
                };
                let _ = app.emit_to("main", "pebble:terminal-finished", event);
            }
            _ => self.publish_output(app, generation, None, line),
        }
    }

    fn session_ended(&self, app: &AppHandle, generation: u64) {
        let (session, active, cwd) = {
            let Ok(mut state) = self.0.lock() else {
                return;
            };
            if state.generation != generation {
                return;
            }
            state.generation += 1;
            (
                state.session.take(),
                state.active.take(),
                state.cwd.display().to_string(),
            )
        };
        if let Some(session) = session {
            kill_session(session);
        }
        if let Some(active) = active {
            let _ = app.emit_to(
                "main",
                "pebble:terminal-finished",
                FinishedEvent {
                    id: active.id,
                    exit_code: -1,
                    cwd,
                    reason: "session-ended".into(),
                },
            );
        }
    }

    fn execute(&self, app: AppHandle, id: String, command: String) -> Result<(), String> {
        if !cfg!(windows) {
            return Err("This terminal currently supports Windows PowerShell only.".into());
        }
        validate_request(&id, &command)?;
        let mut state = self
            .0
            .lock()
            .map_err(|_| "The terminal state is unavailable.")?;
        if state.active.is_some() {
            return Err("A command is already running. Stop it before running another.".into());
        }
        if state.session.is_none() {
            let mut child = spawn_shell(&state.cwd)
                .map_err(|error| format!("Could not start PowerShell: {error}"))?;
            let stdin = child.stdin.take().expect("piped stdin");
            let stdout = child.stdout.take().expect("piped stdout");
            let stderr = child.stderr.take().expect("piped stderr");
            state.generation += 1;
            let generation = state.generation;
            state.session = Some(Session { child, stdin });
            let manager = self.clone();
            let output_app = app.clone();
            thread::spawn(move || {
                let mut reader = BufReader::new(stdout);
                while let Ok(Some(line)) = read_record(&mut reader) {
                    manager.handle_record(&output_app, generation, line);
                }
                manager.session_ended(&output_app, generation);
            });
            let manager = self.clone();
            thread::spawn(move || {
                let mut reader = BufReader::new(stderr);
                while let Ok(Some(line)) = read_record(&mut reader) {
                    manager.publish_output(&app, generation, None, line);
                }
            });
        }
        let request = serde_json::json!({ "id": id, "command": command }).to_string() + "\n";
        state.active = Some(ActiveCommand {
            id,
            output_bytes: 0,
            truncated: false,
        });
        let session = state.session.as_mut().expect("session was initialized");
        if let Err(error) = session
            .stdin
            .write_all(request.as_bytes())
            .and_then(|_| session.stdin.flush())
        {
            state.active = None;
            if let Some(session) = state.session.take() {
                kill_session(session);
            }
            return Err(format!("Could not send the command to PowerShell: {error}"));
        }
        Ok(())
    }

    pub fn shutdown(&self) -> Option<FinishedEvent> {
        let (session, active, cwd) = {
            let mut state = self.0.lock().ok()?;
            state.generation += 1;
            (
                state.session.take(),
                state.active.take(),
                state.cwd.display().to_string(),
            )
        };
        if let Some(session) = session {
            kill_session(session);
        }
        active.map(|active| FinishedEvent {
            id: active.id,
            exit_code: -1,
            cwd,
            reason: "stopped".into(),
        })
    }
}

#[tauri::command]
pub async fn run_powershell(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, TerminalManager>,
    id: String,
    command: String,
) -> Result<(), String> {
    ensure_local_window(&window)?;
    state.execute(app, id, command)
}

#[tauri::command]
pub async fn stop_powershell(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, TerminalManager>,
) -> Result<(), String> {
    ensure_local_window(&window)?;
    if let Some(event) = state.shutdown() {
        let _ = app.emit_to("main", "pebble:terminal-finished", event);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_terminal_requests() {
        assert!(validate_request("request-1", "Write-Output 'hello'").is_ok());
        assert!(validate_request("", "Get-Date").is_err());
        assert!(validate_request("request/1", "Get-Date").is_err());
        assert!(validate_request("request-1", " \n ").is_err());
        assert!(validate_request("request-1", "bad\0command").is_err());
        assert!(validate_request("request-1", &"x".repeat(65537)).is_err());
    }

    #[test]
    fn allows_bundled_and_configured_development_origins_only() {
        let url = |value: &str| Url::parse(value).unwrap();
        for bundled in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "https://tauri.localhost/",
        ] {
            assert!(is_local_window("main", &url(bundled), None, false));
        }
        for origin in [
            "http://localhost:1430/",
            "http://127.0.0.1:1430/",
            "http://[::1]:1430/",
        ] {
            let configured = url(origin);
            let current = configured.join("index.html?preview=1").unwrap();
            assert!(is_local_window("main", &current, Some(&configured), true));
            assert!(!is_local_window("main", &current, Some(&configured), false));
            assert!(!is_local_window("other", &current, Some(&configured), true));
            assert!(!is_local_window("main", &current, None, true));
        }
        let configured = url("http://127.0.0.1:1430/");
        for rejected in [
            "http://127.0.0.1:1431/",
            "http://localhost:1430/",
            "https://example.com/",
            "https://tauri.localhost.evil.com/",
            "file:///C:/index.html",
            "http://user@127.0.0.1:1430/",
        ] {
            assert!(!is_local_window(
                "main",
                &url(rejected),
                Some(&configured),
                true
            ));
        }
    }

    #[test]
    fn encodes_bootstrap_and_bounds_output_records() {
        assert_eq!(encoded_script("A"), "QQA=");
        let input = "x".repeat(MAX_RECORD_BYTES + 7) + "\nnext\n";
        let mut reader = BufReader::new(input.as_bytes());
        assert_eq!(
            read_record(&mut reader).unwrap().unwrap().len(),
            MAX_RECORD_BYTES
        );
        assert_eq!(read_record(&mut reader).unwrap().unwrap(), "xxxxxxx\n");
        assert_eq!(read_record(&mut reader).unwrap().unwrap(), "next\n");
    }

    #[test]
    #[cfg(windows)]
    fn powershell_streams_and_retains_variables_and_working_directory() {
        let cwd = std::env::temp_dir();
        let mut child = spawn_shell(&cwd).expect("PowerShell should start");
        let stdin = child.stdin.take().unwrap();
        let mut session = Session { child, stdin };
        let mut reader = BufReader::new(session.child.stdout.take().unwrap());
        // Drain startup diagnostics so stderr can never stall the child.
        let stderr = session.child.stderr.take().unwrap();
        thread::spawn(move || {
            let _ = io::copy(&mut BufReader::new(stderr), &mut io::sink());
        });
        let mut results = Vec::new();
        for (id, command) in [
            ("first", "$pebbleTestValue = 42; Write-Output 'first chunk'; Start-Sleep -Milliseconds 30; Write-Output 'second chunk'"),
            ("second", "Set-Location $env:SystemRoot; Write-Output ('value=' + $pebbleTestValue); Write-Output 'café 世界'"),
            ("third", "Write-Output ('cwd=' + (Get-Location).Path); Write-Error 'expected test error' -ErrorAction Continue"),
        ] {
            writeln!(session.stdin, "{}", serde_json::json!({ "id": id, "command": command })).unwrap();
            session.stdin.flush().unwrap();
            let mut output = String::new();
            loop {
                let line = read_record(&mut reader).unwrap().expect("PowerShell exited unexpectedly");
                let event: HostRecord = serde_json::from_str(&line).unwrap();
                if event.kind == "done" {
                    results.push((output, event.exit_code, event.cwd));
                    break;
                }
                output.push_str(&event.text);
            }
        }
        kill_session(session);
        assert!(results[0].0.contains("first chunk") && results[0].0.contains("second chunk"));
        assert!(results[1].0.contains("value=42") && results[1].0.contains("café 世界"));
        assert_eq!(results[1].1, 0);
        assert_eq!(
            results[1].2.to_lowercase(),
            std::env::var("SystemRoot").unwrap().to_lowercase()
        );
        assert!(results[2].0.contains(&format!("cwd={}", results[1].2)));
        assert_eq!(results[2].1, 1);
        assert!(results[2].0.contains("expected test error"));
    }

    #[test]
    #[cfg(windows)]
    fn powershell_streams_before_completion_and_can_be_stopped() {
        let mut child = spawn_shell(&std::env::temp_dir()).unwrap();
        let stdin = child.stdin.take().unwrap();
        let mut session = Session { child, stdin };
        let mut reader = BufReader::new(session.child.stdout.take().unwrap());
        let stderr = session.child.stderr.take().unwrap();
        thread::spawn(move || {
            let _ = io::copy(&mut BufReader::new(stderr), &mut io::sink());
        });
        let started = std::time::Instant::now();
        writeln!(session.stdin, "{}", serde_json::json!({ "id": "cancel-test", "command": "Write-Output 'started'; Start-Sleep -Seconds 10" })).unwrap();
        session.stdin.flush().unwrap();
        let first: HostRecord =
            serde_json::from_str(&read_record(&mut reader).unwrap().unwrap()).unwrap();
        let first_output_elapsed = started.elapsed();
        let stopping = std::time::Instant::now();
        kill_session(session);
        assert_eq!(first.kind, "output");
        assert!(first.text.contains("started"));
        assert!(
            first_output_elapsed.as_secs() < 7,
            "output was buffered until command completion"
        );
        assert!(
            stopping.elapsed().as_secs() < 5,
            "PowerShell did not stop promptly"
        );
    }
}
