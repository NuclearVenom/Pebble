<div align="center">

# <img src="src/logo.svg" width="44" height="44" align="top"> Pebble

A lightweight, always-on-top AI overlay for your desktop.<br />
Press <kbd>Alt</kbd>+<kbd>Space</kbd> anywhere, ask anything, get a streamed answer — then press <kbd>Escape</kbd> to dismiss.

<br>

<table>
  <tr>
    <td align="center">
      <a href="https://github.com/NuclearVenom/Pebble/releases/download/v1.2.0/Pebble_1.2.0_x64-setup.exe">
        <img src="https://img.shields.io/badge/Download_EXE_(Recommended)-229944?style=for-the-badge&logo=windows&logoColor=white" alt="Download EXE">
      </a>
    </td>
    <td align="center">
      <a href="https://github.com/NuclearVenom/Pebble/releases/download/v1.2.0/Pebble_1.2.0_x64_en-US.msi">
        <img src="https://img.shields.io/badge/Download_MSI_Installer-557755?style=for-the-badge&logo=windows&logoColor=white" alt="Download MSI">
      </a>
    </td>
  </tr>
</table>

<br>

<a href="https://github.com/NuclearVenom/Pebble/releases/latest">
  <img alt="Latest Release" src="https://img.shields.io/github/v/release/NuclearVenom/Pebble?label=release&color=A47FFC" /></a>
<a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-darkgreen" /></a>
<a href="https://github.com/NuclearVenom/Pebble/issues"><img alt="Issues" src="https://img.shields.io/github/issues/NuclearVenom/Pebble?&color=6c8ebf" /></a>
</div>
<br>

>**Note:** Windows may display a security warning because this experimental beta is not currently digitally signed. Only install Pebble builds obtained directly from this repository.

---

## Table of Contents

- [ Pebble](#-pebble)
  - [Table of Contents](#table-of-contents)
  - [What is Pebble?](#what-is-pebble)
  - [Key Features](#key-features)
  - [Installation](#installation)
    - [Download a pre-built release (recommended)](#download-a-pre-built-release-recommended)
    - [Build from source](#build-from-source)
  - [API Key Setup](#api-key-setup)
    - [1. Create a Groq API Key](#1-create-a-groq-api-key)
    - [2. Set the API Key](#2-set-the-api-key)
      - [Windows — PowerShell](#windows--powershell)
      - [Windows — Command Prompt](#windows--command-prompt)
      - [Linux / macOS](#linux--macos)
    - [3. Using Multiple API Keys](#3-using-multiple-api-keys)
    - [Protecting Your API Key](#protecting-your-api-key)
  - [Quick Start](#quick-start)
  - [Building from Source](#building-from-source)
    - [Prerequisites](#prerequisites)
    - [Run in development mode](#run-in-development-mode)
    - [Build a release bundle](#build-a-release-bundle)
  - [Architecture](#architecture)
    - [Rust backend](#rust-backend)
    - [Window layout](#window-layout)
    - [Streaming](#streaming)
    - [Markdown + LaTeX](#markdown--latex)
    - [Copy buttons](#copy-buttons)
    - [Web search](#web-search)
    - [API key fallback](#api-key-fallback)
    - [A documented gotcha for contributors](#a-documented-gotcha-for-contributors)
  - [Rich Content Rendering](#rich-content-rendering)
  - [Chat Mode](#chat-mode)
  - [Dashboard](#dashboard)
  - [Auto-Updater](#auto-updater)
  - [Notes and Known Caveats](#notes-and-known-caveats)
  - [Security](#security)
  - [Configuration](#configuration)
  - [Roadmap](#roadmap)
  - [Contributing](#contributing)
  - [License](#license)
  - [Citation](#citation)
  - [Acknowledgements](#acknowledgements)

---

## What is Pebble?

Pebble is a desktop utility that surfaces an AI assistant as a small, transparent, always-on-top overlay — no browser tab, no app window, no taskbar entry. A global keyboard shortcut (`Alt+Space`) pops it into view wherever you are, you type, and a streamed answer appears below. Press `Escape` and it vanishes completely.

Beyond plain question-and-answer, Pebble renders **rich content blocks** — math with quantum notation, chemical equations, 2D molecules, function plots, data charts, diagrams, geographic maps, 3D molecular structures, phylogenetic trees, chess positions, and more — each loaded on demand, only when a block of that type actually appears. None of these libraries are bundled at startup.

Pebble also includes **web search**, **multi-turn chat mode**, **persistent chat history**, and an in-app **automatic updater**.

---

## Key Features

- **Global shortcut** — `Alt+Space` opens Pebble from any application; `Escape` closes it
- **Streamed responses** — answers appear word-by-word as they arrive from the Groq API
- **File attachments** — use **+** or drop files onto Pebble to ask questions about documents or edit files locally with Scovil
- **PowerShell terminal** — review and run code blocks in a matching side panel, with AI command explanations, risk labels, live output, and command history
- **Rich content rendering** — 17+ semantic block types (math, chemistry, diagrams, maps, 3D structures, …) loaded lazily on demand
- **Web search** — automatically triggered for time-sensitive or lookup queries; can also be forced manually
- **Chat mode** — multi-turn conversation with token-budget tracking and automatic turn eviction
- **Persistent chat history** — saves and restores conversations across sessions via localStorage
- **API key fallback** — supports multiple `GROQ_API_KEY*` environment variables and falls back automatically if one fails
- **Automatic updates** — checks GitHub Releases every 6 hours; shows an in-app update bar with one-click install
- **Frosted-glass UI** — transparent, undecorated window with `backdrop-filter` blur; no taskbar entry, no window chrome
- **No bundler, no build step** — plain HTML/CSS/JS loaded as ES modules; `cargo tauri dev` is the only command you need

---

## Installation

### Download a pre-built release (recommended)

Download the installer for your platform from the [latest release](https://github.com/NuclearVenom/Pebble/releases/latest) or by clicking the button above:

| Platform | Installer |
|---|---|
| Windows | `.exe` / `.msi` installer |
| macOS | `.dmg` disk image |
| Linux | `.AppImage` / `.deb` |

> **Note:** macOS builds are not notarised. You may need to right-click → Open on first launch.

### Build from source

See [Building from source](#building-from-source) below.

---

## API Key Setup

Pebble currently uses the **Groq API** to generate AI responses. You need at least one Groq API key before using Pebble.

### 1. Create a Groq API Key

Create an API key from the [Groq Console](https://console.groq.com/keys).

Sign in to your Groq account (or create one), create a new API key, and copy it.

> **Keep your API key private.** Never publish it, commit it to GitHub, include it in screenshots, or share it with anyone else.

### 2. Set the API Key

Pebble reads API keys from your operating system's environment variables.

The primary variable is:

```text
GROQ_API_KEY
```

#### Windows — PowerShell

Open PowerShell and run:

```powershell
setx GROQ_API_KEY "gsk_your_key_here"
```

Replace `gsk_your_key_here` with your actual API key.

For example:

```powershell
setx GROQ_API_KEY "gsk_XXXXXXXXXXXXXXXXXXXXXXXX"
```

`setx` saves the variable for future processes. **Completely close and reopen Pebble** after setting the key. You may also need to open a new terminal window before the variable becomes available there.

To verify it from a new PowerShell window:

```powershell
$env:GROQ_API_KEY
```

#### Windows — Command Prompt

You can use the same `setx` command from Command Prompt:

```cmd
setx GROQ_API_KEY "gsk_your_key_here"
```

Then open a new Command Prompt window and verify it with:

```cmd
echo %GROQ_API_KEY%
```

#### Linux / macOS

Add the variable to your current shell session:

```bash
export GROQ_API_KEY="gsk_your_key_here"
```

To make it persistent, add the same line to your shell's startup file, such as `~/.bashrc`, `~/.zshrc`, or the appropriate configuration file for your shell.

Then restart Pebble from a process that has access to the updated environment.

### 3. Using Multiple API Keys

Pebble supports multiple Groq API keys for automatic fallback.

Any environment variable whose name begins with `GROQ_API_KEY` is detected, for example:

```text
GROQ_API_KEY
GROQ_API_KEY_1
GROQ_API_KEY_2
GROQ_API_KEY_BACKUP
```

Pebble sorts the discovered variables and tries them in order. If a key is invalid, unauthorised, rate-limited, or otherwise rejected, Pebble automatically attempts the next available key.

For example, on Windows:

```powershell
setx GROQ_API_KEY "gsk_primary_key"
setx GROQ_API_KEY_1 "gsk_backup_key"
setx GROQ_API_KEY_2 "gsk_another_backup_key"
```

A failed key is **not permanently blacklisted**. Every new question starts with a fresh attempt, allowing a temporarily rate-limited key to be used again later.

### Protecting Your API Key

Pebble reads API keys from your operating system environment and does not write their values to disk. Key values are masked when displayed in Pebble's dashboard.

**Never commit API keys to the repository or include them in bug reports, screenshots, logs, or public discussions.**

If you suspect that a key has been exposed, revoke it from the [Groq Console](https://console.groq.com/keys) and create a new one.



## Quick Start

1. Set your Groq API key:

   ```bash
   # Linux / macOS
   export GROQ_API_KEY=gsk_...

   # Windows (PowerShell)
   $env:GROQ_API_KEY = "gsk_..."
   ```

2. run the Pebble app.
3. Press `Alt+Space` to open Pebble.
4. Type your question and press `Enter`.
5. Press `Escape` to dismiss.

Attach files by dragging them onto the overlay or clicking **+** on the right of the search bar. You can select multiple files, remove individual attachments with **×**, then type a question and press `Enter`. Pressing `Enter` with only files attached asks Pebble to summarize them.

The response panel displays **Processing file...** while attachments are being read and while an answer using them is starting. The indicator clears when reading finishes or the response starts streaming.

Pebble stays open when you click outside the search bar, including when switching to Explorer to drag a file. Press `Escape` while Pebble is focused or press `Alt+Space` again to dismiss it.

For **document questions**, Pebble reads plain text, source code, Markdown, JSON, CSV, text-based PDFs and Word `.docx` documents. Attach up to **5 files** of **10 MB each**. The reader accepts **120,000 extracted characters total** and **200 pages per PDF**. PDF and DOCX readers load from jsDelivr when first needed. Scanned images require OCR before Pebble can answer questions about their text.

Extracted contents are sent to Groq with your question and remain available in chat follow-ups and regeneration. When a chat is saved, those contents are included in the local saved chat. Filenames appear in the conversation rather than the full attached document text.

### Edit files with Scovil

1. Click the Pebble logo and expand **Install Scovil**. Choose **Air** for everyday use or **Core** to keep all seven packages available offline. One click starts the download. Pebble shows the transferred size, percentage and estimated time remaining, verifies the archive and checks that Scovil starts. The dashboard displays **Scovil Air** or **Scovil Core** when ready.
2. Click the logo to return to the prompt. Attach files using **+** or drag and drop. Try “Merge these PDFs in this order”, “Compress this photo to 100 KB” or “Resize this image to 800 pixels wide and convert it to a PDF”.
3. Press **Enter**. Pebble runs the generated Scovil calls locally and shows the names and sizes of the results in **Downloads**. Existing names get a numeric suffix. A split PDF or batch operation can produce a folder. Attach the originals again for another edit.

Hover over either edition for a quick comparison. The info icon opens the FAQ beside the dashboard. Clicking a dashboard control dismisses the FAQ and performs that action. The FAQ also offers **Install from archive…** for the original x86-64 Windows ZIP or Linux tar.gz from [Scovil v0.1.0](https://github.com/NuclearVenom/Scovil/releases/tag/v0.1.0). Both installation methods verify the pinned SHA-256 checksum.

#### Manage Scovil tools

Expand **Scovil Air** or **Scovil Core** and click the tool count. The side panel shows the installed edition’s tool packages, operations and storage use. Hover over a tool for a short description. Click its name to expand or collapse the list of operations. Hover over or focus a dashboard action icon to reveal its label.

- In Air, use the download icon to keep a tool on the device. The trash icon removes its local copy. Cloud tools download on demand and still process files locally.
- **Switch to Air** removes all local tool packages, including tools you previously downloaded in Air. The manager stays on your device. You can switch to Air offline.
- **Switch to Core** installs all seven packages, reusing matching local copies and downloading missing tools. The progress bar above the buttons tracks the number of tools processed. Pebble verifies the new setup before replacing the previous edition.
- Pebble checks for Scovil updates in the background every six hours while Scovil is installed. A glowing green dot beside the Scovil heading and on the green arrows button means an update is available. Click **Update Scovil** to install it. The progress bar shows the target version. Air restores any tools you chose to keep locally.
- **Check for Scovil Updates** runs an immediate check. Air checks the Manager version on the latest stable [Scovil release](https://github.com/NuclearVenom/Scovil/releases/latest). Core also compares package names and versions against the release index for this platform.
- Pebble verifies update files against the SHA-256 digests from the official GitHub release and checks the new runtime in a temporary directory before activation. Scovil updates are separate from Pebble application updates.
- **Uninstall Scovil** asks for confirmation before removing Pebble’s Scovil installation and tools. Your files, chats and any separately installed copy of Scovil stay in place.

#### File limits and privacy

File tasks have the same five-file and 10 MB per-file limits. They can use scanned PDFs, raster images, ZIP files, supported audio and video, CSV, JSON and text without extracting document contents for chat. Groq receives your instruction, filenames and file sizes to choose the workflow and write a script. For requests routed to document chat, the text-sharing behavior above still applies. Both editions need Groq for planning. Air also needs access to GitHub for missing tools. Media operations require FFmpeg and FFprobe, and rendering PDF pages as images requires Poppler's `pdftoppm` on PATH.

Pebble accepts an allowlist of Scovil calls with JSON arguments. It rebuilds the script in Rust, uses a temporary workspace containing copies of the attachments, and saves only final outputs. Scripts cannot choose arbitrary local paths, overwrite files, delete originals or run shell commands. Ordinary replies, web results and restored chats never run scripts. Scovil's native workers run under your OS account.

**Multiple API keys:** Any environment variable whose name starts with `GROQ_API_KEY` is picked up automatically — `GROQ_API_KEY`, `GROQ_API_KEY_1`, `GROQ_API_KEY_BACKUP`, etc. Pebble tries them in sorted order and falls through to the next if one is invalid, rate-limited, or otherwise rejected. Each key gets a fresh attempt on every new question (rate limits are often transient).

---

## Building from Source

### Prerequisites

- **Rust + Cargo** (stable, 1.77+) — [rustup.rs](https://rustup.rs)
- **Tauri CLI v2** — `cargo install tauri-cli --version "^2.0"`
- **A Groq API key** set as `GROQ_API_KEY` in your environment ([console.groq.com/keys](https://console.groq.com/keys))
- **An internet connection** — Pebble loads `marked` and `KaTeX` from jsDelivr on first use and calls the Groq API directly
- Platform system dependencies for Tauri (Linux only — see [Tauri prerequisites](https://tauri.app/start/prerequisites/))

There is no `npm install` step. The frontend is plain HTML/CSS/JS with no build tool.

### Run in development mode

```bash
cargo tauri dev
```

Run from the project root. This compiles the Rust backend and opens the Pebble window. The frontend is served directly from `src/` with no build step.

### Test file workflows

Run `node --test tests/*.test.mjs` and `cargo test --manifest-path src-tauri/Cargo.toml --locked` from the project root. The frontend tests simulate Groq and native calls.

To exercise the actual runtime, set `SCOVIL_RELEASE_DIR` to a folder containing the original Scovil v0.1.0 Air archive, Core archive and `images-0.1.0-<platform>.zip` for your platform. Then run `cargo test --manifest-path src-tauri/Cargo.toml --locked -- released_runtime --ignored`. This test uses temporary installation and download folders, with a local registry for Air.

To verify the live GitHub downloads, progress reports and automatic setup, run `cargo test --manifest-path src-tauri/Cargo.toml --locked -- live_download_and_setup --ignored --nocapture`. This downloads both editions into a temporary installation.

With `SCOVIL_RELEASE_DIR` set, run `cargo test --manifest-path src-tauri/Cargo.toml --locked -- manage_released_tools --ignored` to test an Air tool download from GitHub, offline use, edition switching, tool removal and uninstall in a temporary directory.

To test Scovil updates, include the original Utilities package ZIP in that folder and run `cargo test --manifest-path src-tauri/Cargo.toml --locked -- live_scovil_updates --ignored --nocapture`. The test simulates an older Manager in temporary installations, downloads the latest stable release and verifies local tool retention and subsequent update checks.

### Build a release bundle

```bash
cargo tauri build
```

Produces platform-native installers in `src-tauri/target/release/bundle/`.

> **Tip:** Pebble uses aggressive release-profile settings (`opt-level = "z"`, `lto = true`, `strip = true`) for a minimal binary size.

---

## Architecture

```
pebble/
├── src-tauri/          Rust / Tauri backend
│   ├── src/main.rs     Global shortcut, Tauri commands, auto-updater plugin
│   ├── src/scovil/     Release installer, script validation and local file jobs
│   ├── tauri.conf.json Window config, updater endpoint
│   └── capabilities/   Tauri permission declarations
└── src/                Frontend (plain HTML/CSS/JS — no bundler)
    ├── index.html      Window markup
    ├── style.css       All styles
    ├── main.js         Core logic — streaming, markdown/LaTeX, geometry, Groq
    ├── web-search.js   Web search heuristics, citation extraction
    ├── scovil.js       Scovil dashboard, model prompts and file task routing
    ├── scovil-tools.js Tool inventory, operation lists and download progress
    ├── chat-store.js   Persistent chat history (localStorage)
    ├── updater.js      Auto-update logic (Tauri plugin-updater)
    ├── clipboard.js    Shared copy-button widget
    └── renderers/      Rich content block system
        ├── blocktypes.js   Central type catalog
        ├── registry.js     Lazy module loading + render cache
        ├── catalog.js      Wires each type to its module
        ├── shell.js        Shared block UI + viewport gating
        └── <name>/         One folder per renderer
```

### Rust backend

The Rust side (`src-tauri/`) is deliberately thin. It owns three responsibilities:

1. **Global shortcut** — registers `Alt+Space` OS-wide via `tauri-plugin-global-shortcut`; emits a `toggle-widget` event to the frontend when pressed. The frontend owns all show/hide/positioning logic.
2. **Tauri commands** exposed to the frontend:
   - `get_groq_keys` — scans the environment for every variable starting with `GROQ_API_KEY`, sorted for a stable order
   - `open_url` — opens a URL in the system browser; restricted to `http`/`https` only
   - `get_app_version` — returns the current version from `Cargo.toml`
3. **Auto-updater** — loaded via `tauri-plugin-updater`; the check/download/install logic lives in `src/updater.js`

### Window layout

The window is transparent, undecorated, always-on-top, and hidden from the taskbar/dock. It starts hidden and is shown/positioned/resized entirely from JS via the Tauri window API (exposed globally as `window.__TAURI__` since there's no bundler to import from `@tauri-apps/api`).

- **Two separate shapes** — the capsule (input) and the panel (answer) are independent floating pieces with a real gap, not one merged card. `#panel`'s `overflow: hidden` clips the scrollbar to the rounded corners.
- **Positioning** — the capsule is horizontally centred and sits 20% from the top of the current monitor. Only the window's *height* changes as content grows — the top-left corner never moves. Growth is capped at 90% of screen height; past that the panel scrolls internally.
- **Dashboard** — the capsule itself morphs downward (not a separate element) when you click the logo, using the same height-transition approach the answer panel already uses. The search input and a "Pebble" title crossfade in the same slot, so opening the dashboard replaces the search bar rather than just adding content below it.

### Streaming

The frontend calls the Groq Chat Completions endpoint directly with `stream: true` and parses the server-sent events itself — no extra dependency. A system prompt is sent with every request identifying the model as "Pebble", crediting the creator, and pointing to the GitHub repository — see `SYSTEM_PROMPT` in `main.js`.

### Markdown + LaTeX

`$…$`, `$$…$$`, `\(…\)`, and `\[…\]` are extracted from the raw text before it goes to `marked`, rendered with KaTeX, then spliced back in. This prevents markdown's emphasis rules (`_`, `*`) from mangling expressions like `$x_i$`. Each match is bounded to a single paragraph so a dropped closing delimiter only affects that paragraph.

### Copy buttons

The response is rendered block-by-block via `marked`'s lexer, so each top-level block — paragraph, list, table, blockquote, or code block — carries its own hover-revealed copy button. Code blocks copy the exact fenced source; all other blocks copy the raw markdown (including original LaTeX delimiters, not rendered symbols). A separate always-present button copies the whole response.

### Web search

`web-search.js` uses a regex-based heuristic on the prompt text — zero API calls, zero tokens — to decide whether the query needs current information. If so, the request is sent with Groq's built-in `browser_search` tool. The user can also force search on any response via the panel action button. Citations from the response are rendered as a collapsible source list; clicking a source opens it in the system browser.

### API key fallback

`get_groq_keys` returns every environment variable starting with `GROQ_API_KEY`, sorted for a stable order. Each question tries them in that order and uses the first one that returns a successful response — a key that's invalid, unauthorised, or rate-limited falls through to the next, with no permanent blacklisting (rate limits are transient, so every key gets a fresh attempt on the next question).

### A documented gotcha for contributors

`.dash-keys-list` used to have its own `transition: height`. Expanding the key list measured `dashboard-content`'s `scrollHeight` immediately after setting that height, but a CSS transition doesn't jump to its target value — the element was still animating from ~0 at the exact synchronous moment JS read it, so the capsule kept sizing for a list that hadn't grown yet. Fixed by removing that inner transition entirely; `#capsule`'s own height transition provides the smooth growth and the inner element snaps instantly so it can be measured accurately. **Any future element whose size needs to be measured and immediately used to size something else should not itself have a competing `transition` on the property being measured.**

---

## Rich Content Rendering

Pebble recognises a vocabulary of **semantic fenced code blocks** and routes each to a dedicated renderer instead of showing plain code. Renderers are lazy-loaded on demand — none of these libraries load at startup.

| Fence | Renders | Status | Library |
|---|---|---|---|
| ` ```math ` (or ` ```latex `, ` ```tex `) | LaTeX math — braket/quantum notation, SI-unit macros | Full | KaTeX |
| ` ```chem ` (or `\ce{...}` inline anywhere) | mhchem chemistry equations | Full | KaTeX + mhchem |
| ` ```molecule ` (or ` ```smiles `) | 2D molecular structure from SMILES | Full | SmilesDrawer |
| ` ```svg ` | Sanitised inline SVG illustration | Full | DOMPurify |
| ` ```mermaid ` | Flowcharts, sequence/class/state/ER diagrams | Full | Mermaid |
| ` ```plot ` (or ` ```chart `) | Function/line/scatter/bar charts from a JSON spec | Full | Chart.js |
| ` ```dot ` (or ` ```graphviz `) | Graphviz graph from DOT source | Full | @viz-js/viz (WASM) |
| ` ```fasta ` | DNA/RNA/protein sequence viewer | Full | none (native) |
| ` ```newick ` | Phylogenetic tree | Full | none (native) |
| ` ```geojson ` | Interactive vector map | Full | Leaflet |
| ` ```pdb ` (or ` ```mmcif `) | Interactive 3D molecular structure | Full | 3Dmol.js |
| ` ```fen ` | Static chess position | Full | none (native) |
| ` ```pgn ` | Chess game — move list + final position | Partial | chess.js |
| ` ```chemfig ` | Structural formula (needs TeX engine) | Placeholder | — |
| ` ```tikz ` | TikZ diagram (needs TeX engine) | Placeholder | — |
| ` ```circuit ` | CircuiTikZ circuit (needs TeX engine) | Placeholder | — |
| ` ```cif ` | Crystal structure | Placeholder | — |
| ` ```lilypond ` | Sheet music | Placeholder | — |
| ` ```fits ` | Astronomical image data | Placeholder | — |

**Placeholder** blocks show the original source with an explanation rather than a partial rendering.

The system prompt currently teaches the model a curated subset — `math`, `chem`, `molecule`, `mermaid`, and `plot` — rather than all working types. This is deliberate: a model reaching for a fence it uses inconsistently produces a worse result than not reaching for it at all. The remaining renderers still work when a fenced block names them; they're just not actively encouraged until their reliability has been verified in the same way. See [`docs/RENDERERS.md`](docs/RENDERERS.md#current-system-prompt-scope-separate-from-renderer-status) for the reasoning.

For the full renderer architecture, security model, lazy-loading internals, viewport gating, and instructions for adding a new renderer, see [`docs/RENDERERS.md`](docs/RENDERERS.md).

---

## Chat Mode

Press **Continue conversation** after a response to enter multi-turn chat mode:

- Subsequent questions extend the same conversation thread
- The **copy icon** below each user message copies that prompt's text, including in restored chats; its tooltip reads **Copy prompt**
- The panel footer shows an estimated token counter
- Older turns are automatically evicted once the estimated context approaches ~95 k tokens
- Save with the **Save** button, or enable **Auto-save** in the dashboard for automatic saving

Saved chats are stored in localStorage (up to 50 chats). The dashboard shows a collapsible saved-chat list with timestamps and delete buttons.

## PowerShell Terminal

Click the **PowerShell icon** beside a completed code block's copy icon (tooltip: **Run in terminal**). Pebble moves the response to the left and opens a matching terminal panel on the right. The AI summarizes the selected command's purpose and assigns **Safe**, **Check before execution**, or **⚠ Caution**. Click **Run command** after reviewing it. Opening or selecting a block never runs it automatically.

In chat mode, the action buttons also include an **Open terminal** PowerShell icon, so you can enter commands without selecting a response block. Commands tagged **⚠ Caution** show a warning after **Enter** or **Run command**, with the exact command and its explanation. Type exactly `execute`, then press **Enter** or click **Execute** to run it. **Cancel** or **Escape** cancels and preserves the command. Every execution with this tag needs a fresh typed confirmation, even when its explanation is cached.

Command explanations and risk tags use the existing Groq API key. Reviews request a strict JSON schema containing the purpose and one of the three risk tags; an incomplete reply is retried once within the same timeout. Up to 100 assessments are cached in memory for the current app session, including duplicate requests that are still loading. **Review** requests a fresh assessment. Editing a command triggers a new review. The displayed risk tag comes from the AI's assessment of the whole command. If the AI is unavailable or still returns an invalid assessment, the panel explicitly says so and uses **⚠ Caution**, requiring typed confirmation before execution. Ratings are estimates.

- Commands share a persistent PowerShell session: variables, functions and directory changes carry over between runs.
- The input clears after PowerShell accepts a command. Canceled confirmations and launch errors preserve the text; **Up** recalls submitted commands.
- Click a prior command block to select and reuse it; a thin white outline marks the selected block. **Up/Down** recall previously run commands and restore your unfinished draft. **Enter** runs a reviewed command; **Shift+Enter** inserts a newline.
- Output streams live into a separate block for each run. Its copy icon copies that run's output. Output is limited to 1 MB per command, with a visible truncation notice; the command can continue running until stopped.
- **Stop** terminates the PowerShell session and its normal child-process tree. Closing the terminal, dismissing Pebble or quitting also stops the session. Reopening starts a fresh session; the command history and explanation cache remain in memory until Pebble exits.
- The terminal retains the latest 30 output blocks and up to 100 command-history entries. These are not written to saved chats or localStorage.

Commands execute locally as your current Windows user. The runner uses non-interactive PowerShell: programs requiring interactive input need an external terminal. All staged blocks run as PowerShell, so code in other languages needs an appropriate interpreter command. Semantic visualization blocks such as plots and diagrams keep their existing renderers.

---

## Dashboard

Click the Pebble logo to open the dashboard — the capsule morphs downward to reveal:

- **Developer credit** and live Groq API status (checked on open, not continuously)
- **GitHub** button — opens the repository in your system browser
- **Check for update** button — triggers an immediate update check regardless of the 6-hour throttle
- **API keys** — collapsible list of every `GROQ_API_KEY*` variable found (values masked: first 6 + last 4 characters)
- **Install Scovil** — compare Air and Core, open the FAQ, [manage tools](#manage-scovil-tools) or select an edition for [local file tasks](#edit-files-with-scovil)
- **Auto-save chats** toggle
- **Saved chats** — collapsible list with timestamps and delete buttons

Click the logo again (or press `Escape`) to close the dashboard.

---

## Auto-Updater

Pebble checks for new releases every 6 hours via the GitHub Releases endpoint. When a new version is found:

- An **update bar** appears above the capsule (only when the widget is open — never an intrusive popup)
- Click **Update now** to download and install; progress is shown inline
- The app restarts automatically after installation
- Trigger a manual check any time from the **Check for update** button in the dashboard

Updates are verified with a minisign public key embedded in `tauri.conf.json`. The endpoint is:

```
https://github.com/NuclearVenom/Pebble/releases/latest/download/latest.json
```

> **Note:** The updater returns no result in `cargo tauri dev`. The update bar only appears in production builds.

---

## Notes and Known Caveats

- **Stateless by default** — each `Enter` sends a fresh, independent request unless chat mode is active. Asking a new question while one is still streaming cancels the old one.
- **Resets on close** — `Alt+Space` again (or `Escape`) always resets to a fresh state.
- **No key found** — if no `GROQ_API_KEY*` variable is found, the panel reports this on the first submission.
- **All keys fail** — if several keys are found and all fail, the error shown is from the last one tried.
- **Logo is a pre-rasterised PNG** (`src/logo.png`) — the SVG's blur+threshold filter distorts at ~19 px in the webview, so it's baked in at high resolution and scaled down as a normal image. `src-tauri/icons/` was generated from `src/pebble-logo.svg` by the same process.
- **Math paragraph bounding** — `\(…\)` / `\[…\]` / `$$…$$` are each bounded to a single paragraph. A dropped closing delimiter only affects one paragraph rather than swallowing everything up to the next delimiter.
- **Windows: transparent window fringing** — there is a known upstream Tauri/WebView2 issue ([#11321](https://github.com/tauri-apps/tauri/issues/11321), [#8308](https://github.com/tauri-apps/tauri/issues/8308)) where transparent windows with rounded corners can show a faint antialiased fringe. Pebble uses a crisp 1 px hairline instead of a blurred drop shadow to minimise this, and `"backgroundColor": "#0f0f11"` is set explicitly. If you still see fringing, this is the upstream cause.
- **Windows: native title bar** — `decorations: false` + `shadow: false` has a known issue on some setups ([#14859](https://github.com/tauri-apps/tauri/issues/14859)). Try `"shadow": true` in `src-tauri/tauri.conf.json` as a workaround.
- **Frosted-glass blur** — depends on your OS/compositor supporting `backdrop-filter` for a transparent window. On Linux without compositing it renders as a flat dark-tinted shape instead — it still looks correct.
- **Copying non-code blocks** copies the original markdown source (including LaTeX delimiters), not plain rendered text. This avoids content duplication where KaTeX embeds both a visual rendering and a hidden MathML annotation.
- **GeoJSON tiles** — the `geojson` renderer has no default tile provider, so it renders vector geometry without any network request. A tile layer can be configured separately. The renderer briefly attaches the map to a hidden off-screen element to measure it correctly; `map.invalidateSize()` is called once it's in its final place — worth a check if a map ever renders with the wrong size.
- **Chemistry inline detection** — `\ce{...}` and `\pu{...}` are found by scanning raw response text directly (not only through the ` ```chem ` fence), so chemistry renders correctly even written inline, in single-backtick code, or inside a table cell.
- **`chemfig` / `tikz` / `circuit`** — these require a full TeX engine (realistically a WASM LaTeX build). They are registered as placeholders; `svg` is the practical stand-in for hand-authored diagrams.

---

## Security

- **API keys** are read from your OS environment and never written to disk by Pebble. Key values are masked in the dashboard UI.
- **`open_url`** is restricted to `http://` and `https://` only — it cannot launch local programs or arbitrary URI schemes.
- **SVG blocks** are sanitised through DOMPurify with an explicit config blocking `<script>`, `<foreignObject>`, `<iframe>`, `<embed>`, `<object>`, `on*` handlers, and `javascript:` hrefs.
- **Mermaid** is initialised with `securityLevel: "strict"`, disabling raw HTML labels and script execution inside diagrams.
- **Plot expression evaluation** uses a small hand-written recursive-descent parser — not `eval()` or `new Function()`. It has no access to JS globals or the DOM.
- **Updates** are verified with a minisign public key before installation.
- **Terminal execution** requires an explicit user action in the local Pebble window. AI response HTML is sanitized before rendering, terminal output is displayed as plain text, and remote window origins cannot invoke the terminal commands. Risk ratings help review commands; they do not restrict what a user-selected command can do.
- **Tauri capabilities** (`capabilities/default.json`) explicitly enumerate every permission the frontend may use.
- **CSP** is currently set to `null` in `tauri.conf.json`. The application loads scripts from jsDelivr CDN at runtime; a stricter CSP would require bundling those libraries.

See [SECURITY.md](SECURITY.md) to report a vulnerability.

---

## Configuration

Pebble has no configuration file. Everything is controlled via:

| Method | What it configures |
|---|---|
| `GROQ_API_KEY` (environment variable) | Primary Groq API key |
| `GROQ_API_KEY_*` (any suffix) | Additional fallback keys |
| Dashboard UI | Chat preferences and Scovil edition |
| `src-tauri/tauri.conf.json` | Window properties, update endpoint, CSP |

---

## Roadmap

Pebble's roadmap is intentionally capability-oriented rather than release-oriented. Features may be introduced incrementally and in an order determined by development priorities, stability, and technical dependencies.

**Planned future capabilities:**

- More advanced glassmorphism / liquid-glass UI and floating panels
- Offline and local LLM support
- Support for multiple AI providers — Gemini, OpenRouter, additional Groq models, and others
- Flexible model and provider selection from the UI
- A more capable multi-turn AI agent with broader tool-use awareness
- Remote tool execution and more advanced tool orchestration
- Ability for the AI to work with files and folders where explicitly permitted
- A larger and more discoverable renderer ecosystem
- Move-by-move chess game replay (completing the `pgn` renderer)
- Full implementations of deferred renderers (`chemfig`, `tikz`, `circuit`, `cif`, `lilypond`) as suitable lightweight engines become available

---

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting a pull request.

---

## License

MIT — see [LICENSE](LICENSE).

---

## Citation

If you use Pebble in published work, you can cite it as:

```bibtex
@software{pebble2026,
  author  = {Ghosh, Ranasurya},
  title   = {Pebble: A Lightweight Always-On-Top AI Desktop Overlay},
  year    = {2026},
  version = {1.2.0},
  url     = {https://github.com/NuclearVenom/Pebble}
}
```

Or see [CITATION.cff](CITATION.cff) for a machine-readable citation.

---

## Acknowledgements

Pebble is built on top of a number of excellent open-source libraries and services:

- [Tauri](https://tauri.app) — Rust/WebView desktop framework
- [Groq](https://groq.com) — AI inference API
- [KaTeX](https://katex.org) — LaTeX math rendering
- [marked](https://marked.js.org) — Markdown parsing
- [Mermaid](https://mermaid.js.org) — diagram rendering
- [Chart.js](https://www.chartjs.org) — charting
- [SmilesDrawer](https://github.com/reymond-group/smilesDrawer) — 2D molecular structures
- [3Dmol.js](https://3dmol.csb.pitt.edu) — 3D molecular visualization
- [Leaflet](https://leafletjs.com) — interactive maps
- [@viz-js/viz](https://github.com/nicktindall/viz.js) — WASM Graphviz layout
- [chess.js](https://github.com/jhlywa/chess.js) — chess PGN parsing
- [DOMPurify](https://github.com/cure53/DOMPurify) — SVG sanitisation

---

<br>
<p align="center">Developed and maintained by <strong>Ranasurya Ghosh</strong><br />
<a href="https://github.com/NuclearVenom/Pebble">github.com/NuclearVenom/Pebble</a></p>
