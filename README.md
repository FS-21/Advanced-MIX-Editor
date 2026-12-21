# Advanced MIX Editor (AME)

[![Latest Release](https://img.shields.io/github/v/release/FS-21/Advanced-MIX-Editor?display_name=tag&style=flat-square&color=00d98e)](https://github.com/FS-21/Advanced-MIX-Editor/releases/latest)
[![Build & Release](https://img.shields.io/github/actions/workflow/status/FS-21/Advanced-MIX-Editor/build-and-release.yml?branch=main&style=flat-square)](https://github.com/FS-21/Advanced-MIX-Editor/actions)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg?style=flat-square)](LICENSE)
[![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20Linux%20%7C%20macOS-informational?style=flat-square)](https://github.com/FS-21/Advanced-MIX-Editor/releases)

![Advanced MIX Editor](docs/preview.jpg)

## 📖 Introduction

**Advanced MIX Editor (AME)** is a fast, cross-platform desktop archive manager, asset inspector, editor, and format converter built for classic **Command & Conquer** games — *Tiberian Dawn (TD)*, *Red Alert 1 (RA1)*, *Tiberian Sun (TS)*, *Red Alert 2 (RA2)*, and *Yuri's Revenge (YR)*.

AME was created with a clear goal: **to serve as a modern, open-source, cross-platform replacement for the classic XCC Mixer**. It preserves the fast dual-pane archive workflow that C&C modders have relied on for decades, while modernizing every layer of the experience — native 64-bit Rust performance, unlimited tabs, safe atomic MIX writing, arbitrary-depth nested MIX-in-MIX editing, built-in visual editors and converters for almost every C&C asset format, and detachable floating preview windows.

> **Experiment & Vision:** This project is part of an exploration into **"AI-Vibe Coding"** methodologies using **Antigravity**. Developed by **FS-21** (*C&C Reloaded* modder and lead developer) with **Rust + Tauri v2**.

---

## ✨ Highlights & Workspace Features

- **🗂️ Multi-Tab & Dual-Pane Split View (`Ctrl+\`):** Open unlimited tabs across local folders, `.mix`/`.mmx`/`.yro` archives, nested MIXes, and `.bag`/`.idx` audio banks. Toggle Split View in any tab for effortless side-by-side drag-and-drop copying, moving, or comparing — and even tear off or merge tabs across multiple desktop windows.
- **⚡ Real-Time Editing Inside MIX & Nested MIX Archives:** Browse, add, rename, duplicate, delete, and **edit assets live directly inside `.mix` files — including nested MIX-in-MIX archives at arbitrary depth — without extracting and repacking manually**. Edit `.ini`/text, `.shp`, `.tmp`, `.vxl`/`.hva`/`.vpl`, `.pal`, `.csf`, `.fnt`, audio waveforms, or hex patches in place and hit `Ctrl+S` to save atomically back through the entire nested archive chain with live pane refresh.
- **🪟 Live Inspector & Detachable Picture-in-Picture (PiP):** Click any supported file to preview, play, or edit it right inside the **Inspector** panel without leaving your archive listing. Need more room or want to compare assets side by side? **Pop any inspector (or the Task Queue) out into an independent floating PiP window** — you can detach multiple PiP windows at once, resize or maximize them, or minimize them as quick-restore chips in the status bar while continuing to browse. Any file can also be reinterpreted on the fly via **View As** (e.g., open any binary in **Hex Dump** or **Text**).
- **🔎 Instant Pane Filter & Global Recursive Nested Search (`Ctrl+Shift+F`):** Filter the current folder or archive instantly with `*`/`?` wildcards (`Ctrl+F`), or open the dedicated **Search** tab to search recursively across multiple folders and **inside nested `.mix` archives (up to depth 8)** using wildcards, `;`-separated multi-patterns, 8-hex MIX IDs, or RegEx. Add scopes dynamically (*Add active pane*, drag-and-drop folders/MIXes, or persistent ★ Favorites) and jump straight to any match — even deep inside a nested MIX.
- **🎨 Built-In Visual Editors for Classic C&C Assets:** Play, inspect, and edit **SHP** sprite animations, **TMP** terrain tilesets (*Tiberian Sun*, *Red Alert 2*, or custom tileset formats, including Z-Data & Extra layers), **3D VXL / HVA / VPL** voxel models & animations, **PAL** palettes, **FNT** bitmap fonts (with TTF/OTF import), **CSF** string tables, and **MAP** HD isometric previews + `[PreviewPack]` + INI — all in one unified desktop suite.
- **🎬 Native VQA & Bink v1 (`.bik`) Decoders + Optimized Multi-Threaded Encoders:** Play Westwood **VQA** (8-bit & 15-bit Hi-Color) and **Bink 1** (`BIKb–BIKi`) cinematics directly inside `.mix` archives or folders, and convert modern or classic videos into **VQA**, **Bink v1 (`.bik`)**, **AVI**, or **PNG + WAV** using highly optimized, multi-threaded pure-Rust encoders (with C&C resolution presets like `640×400`, `640×480`, `800×600`, and `140×110` Sidebar — zero external binaries).
- **🔊 C&C Modding Audio Converter, Waveform Editor & `.bag`/`.idx` Banks:** Stream and edit audio waveforms (`AUD`, `WAV`, `VOC`, `MP3`, `OGG`, `FLAC`) and batch-convert any source into standard C&C modding audio formats — **Westwood `.aud` (TD/RA1/TS)**, **WAV IMA-ADPCM 4-bit (RA2/YR)**, and **WAV PCM 16-bit** with ready-to-use `22,050 Hz Mono` C&C defaults — plus full editing and compaction of `.bag`/`.idx` sound banks.
- **🛡️ Pure-Rust MIX Engine & Diagnostics:** Full support for Classic TD and Extended MIX headers (`0x00010000` Westwood SHA-1 checksum, `0x00020000` Blowfish + RSA encryption), strict signed `i32` `SubBlock` ordering, 16-byte TS/RA2/YR alignment, ~24,000 embedded GMD filenames, and an atomic streaming writer with automatic backup recovery and locked-file handling. Built-in anomaly diagnostics detect overlapping entries, recover orphan LMD names, and repair broken archives non-destructively to a clean copy.
- **➕ Blank Asset Creator (`New...`) & Background Task Queue:** Create blank `.mix`, `.bag`/`.idx`, `.ini`/text, `.pal`, `.shp`, `.tmp`, `.pcx`/`.png`/`.bmp`, silent `.wav`/`.aud`, `.vxl`, `.hva`, `.fnt`, `.csf`, or binary files directly inside folders or archives. Heavy tasks (batch video conversion, HD map rendering, `[PreviewPack]` injection) run in the background **Task Queue** with live thumbnails, FPS, progress, output size, and ETA without freezing the UI.
- **🎮 Automatic Game Path Detection & OS Integration:** On-demand Windows Registry & Steam library scanning (*Steam*, *Westwood Retail*, *EA App / Origin / Ultimate Collection*, and *The First Decade*), native OS drag-and-drop, `.mix`/`.mmx`/`.yro` file associations, and automatic GitHub Releases update checks.

---

## 🔍 Supported Formats & Built-In Inspectors

Every built-in inspector runs natively inside the **Inspector** drawer or as a detached **PiP** window, with a single unified metadata/properties section and zero external dependencies:

| Inspector | Supported Formats | View / Play | Edit | Convert / Export / Generate |
| :--- | :--- | :---: | :---: | :---: |
| **MIX Archives & Databases** | `.mix`, `.mmx`, `.yro`, `LMD`, `GMD`, `GMC` | ✅ | ✅ (Archive) | Repair / Copy Listing |
| **Audio Banks** | `.bag` / `.idx` | ✅ | ✅ | Compact / Extract |
| **Audio** | `.aud`, `.wav`, `.voc`, `.mp3`, `.ogg`, `.flac` | ✅ | ✅ (Waveform) | `WAV PCM` / `IMA-ADPCM` / `AUD` |
| **Video** | `.vqa`, `.bik` (Bink 1), `.avi`, `.mkv`, `.mp4`, `.webm` | ✅ | — | `VQA` / `BIK` / `AVI` / `PNG+WAV` |
| **Sprites** | `.shp` (TD/RA1, TS/RA2, Dune II) | ✅ | ✅ (Multi-Frame) | `SHP` / `PNG` / Sheet / `GIF` |
| **3D Voxels** | `.vxl`, `.hva`, `.vpl` | ✅ | ✅ (`VXL`/`HVA`/`VPL`) | Turntable / `SHP` / `GIF` / 3D Mesh |
| **Terrain Tilesets** | `.tmp`, `.tem`, `.sno`, `.urb`, `.ubn`, `.des`, `.lun` (TS, RA2, custom & TD/RA1) | ✅ | ✅ (Tiles & Z-Data) | `PNG` / Extra & Z-Data Layers |
| **Maps** | `.map`, `.mpr`, `.yrm` | ✅ (HD Isometric) | ✅ (`INI` + `PreviewPack`) | HD Map Preview `PNG`/`JPG` |
| **Images** | `.pcx`, `.dds`, `.cps`, `.png`, `.bmp`, `.tga`, `.jpg`, `.gif`, `.webp`, `.ico`, `.svg` | ✅ | Palette Quantize | `PCX`/`PNG`/`BMP`/`PAL` Extract |
| **Palettes** | `.pal` (Westwood 6-bit, 8-bit, JASC-PAL) | ✅ | ✅ (256-Color Studio) | `6-bit` / `8-bit` / `JASC-PAL` |
| **String Tables** | `.csf` (v2 / v3, Ares Neutral) | ✅ | ✅ (Full Editor) | `TXT` / `CSV` / `TSV` / `JSON` / `.str` |
| **Bitmap Fonts** | `.fnt` (Westwood) | ✅ | ✅ (Glyph Pixel Editor) | `TTF`/`OTF` Import / Compare |
| **Code & Text** | `.ini`, `.txt`, `.cfg`, `.pkt`, `.str`, `.json`, `.xml`, `.md`, `.log` | ✅ | ✅ (Syntax + Diff) | Encoding & `CRLF`/`LF` Save |
| **Hex Dump** | Any file (`View As → Hex Dump`) | ✅ | ✅ (Patch + Diff) | In-Place Patch / Save As |

### What Each Inspector Can Do

- **🌍 Maps & HD Map Preview Generator (`MAP`, `MPR`, `YRM`):** Renders full HD isometric map previews natively (terrain tiles, overlays, smudges, bridges, buildings, units, infantry, trees, shadows, alpha lights, and start markers) by automatically resolving game VFS archives from your configured profiles. Export full or local-bounds `PNG`/`JPG` previews, render batches of maps at once, inject `[PreviewPack]` thumbnails directly into maps via the Task Queue, or switch to the built-in **INI Editor** tab to inspect and edit the map text with syntax highlighting and live Diff.
- **🔤 Bitmap Font Editor (`FNT`):** Inspect and edit Westwood `.fnt` fonts pixel by pixel with pencil/eraser/fill/eyedropper tools, Undo/Redo, multi-glyph batch actions, live multi-line preview text, character coverage auditing, side-by-side two-font visual comparison, and **TrueType / OpenType (`.ttf`/`.otf`)** font rasterization and import.
- **🖼️ Sprite Viewer & Multi-Frame Editor (`SHP`):** Play TS/RA2, TD/RA1, and Dune II sprite animations with configurable FPS, paired-shadow compositing, house-color remap swatches, isometric game grids, bounding-box overlay, and frame thumbnails. Open the built-in **SHP Editor** to reorder, duplicate, crop/trim, or insert images with Undo/Redo and pixel-art scalers (*Smart*, *Scale2x*, *xBR 4x*, *hq4x*, *xBRZ*, *OmniScale*, *ScaleFX*, *Super-xBR*, *Reloaded RA2*), export frames/sprite sheets/GIFs, or build new `.shp` files from image sequences.
- **🧊 3D Voxel, Animation & Lighting Studio (`VXL`, `HVA`, `VPL`):** Interactive WebGL2/Canvas2D 3D voxel assembly viewer that automatically discovers and attaches companion parts (`tur`, `barl`, `hva`). Includes TS/RA2 lighting & AO presets, house remap, HVA animation editing and bone gizmos, section renaming/resizing, turntable/GIF/SHP/3D geometry export, batch VXL/HVA auditing, and a built-in **VPL** shading lookup-table editor and preset generator.
- **🏞️ Terrain Tileset Editor (`TMP`, `TEM`, `SNO`, `URB`, `UBN`, `DES`, `LUN`):** Isometric terrain tileset viewer and editor supporting **Tiberian Sun (`48×24`)**, **Red Alert 2 / Yuri's Revenge (`60×30`)**, and **custom tileset sizes** (plus read-only viewing of classic TD/RA1 tilesets), with **Normal**, **Z-Data**, **Real Z-Data Test**, and **Depth Audit** visualization modes, Extra and Z-Data layer import/export, tile movement/clipboard, cell metadata editing, and Undo/Redo.
- **🎬 Video Player & Optimized Multi-Threaded Converter (`VQA`, `BIK`, `AVI`, `MKV`, `MP4`, `WebM`):** Native decoders play Westwood **VQA** (v1/v2 8-bit & v3 15-bit Hi-Color), **Bink v1** (`BIKb–BIKi`), **AVI MJPEG**, and modern containers with frame stepping, zoom/fit, fullscreen cinema mode, and PNG frame capture. Built-in multi-threaded, SIMD/parallel-optimized pure-Rust encoders convert single or batch videos to **VQA Hi-Color 15-bit**, **VQA 8-bit**, **Bink v1 `.bik`**, **AVI (MJPEG + PCM)**, or **PNG Sequence + WAV** with C&C resolution presets (`640×400` TS, `640×480` RA2, `800×600` YR, `140×110` Sidebar), target-size bitrate budgeting, and WebCodecs GPU decoding.
- **🔊 Audio Player, Waveform Editor & Converter (`AUD`, `WAV`, `VOC`, `MP3`, `OGG`, `FLAC`):** Interactive waveform player with click-to-scrub, loop, autoplay, and constant-memory HTTP Range streaming for multi-hour / large audio files. Includes a waveform range editor (`Right-drag` to select, `Cut / Copy / Paste / Delete / Trim / Export Clip / Save` with Undo/Redo and OS clipboard) plus single and batch conversion to **WAV PCM 16-bit**, **WAV IMA-ADPCM 4-bit (RA2/YR)**, and **Westwood AUD (TD/RA1/TS)** with C&C-standard `22,050 Hz Mono` defaults.
- **🎵 Audio Banks (`BAG` / `IDX`):** Displays a unified bank summary card (paired `.bag`+`.idx` files, sound count, PCM vs. IMA-ADPCM breakdown, payload size, dead space) plus a filterable, sortable sound contents table with codec badges and hover specs. Double-click to open the bank inside the Explorer and preview, insert, rename, duplicate, delete, or compact sounds.
- **📦 MIX Archives (`MIX`, `MMX`, `YRO`) & Databases (`LMD`, `GMD`, `GMC`):** Shows a unified archive summary card (header format, game algorithm, entry/nested/unknown counts, Blowfish/SHA-1/LMD flags, size, location, and anomaly alerts) together with a live filterable, sortable (`Name`, `Type`, `Size`) contents table. Dedicated viewers inspect `local mix database.dat`, `global mix database.dat`, and `global mix cache.dat` (classic & v5).
- **🎨 Images & Palettes (`PCX`, `DDS`, `CPS`, `PNG`, `BMP`, `TGA`, `JPG`, `GIF`, `WEBP`, `ICO`, `SVG`, `PAL`):** Pixel-accurate HiDPI image viewer with alpha-channel isolation, live palette preview/quantization (*Perceptual Redmean*, *Exact 3D*, *Dithering*, *Direct Index*), and palette extraction. The **Palette Studio** edits 256-color `Westwood 6-bit`, `8-bit`, and `JASC-PAL` palettes with swap/move/gradient/reverse tools, side-by-side reference comparison, ★ Favorites, and format conversion.
- **💬 String Tables (`CSF`):** Full binary **CSF v2/v3** (including Ares Language Neutral `-1`) inspector and editor with paginated category/regex filtering, duplicate & conflict auditing, Find & Replace, batch key rename, file Diff/Merge, and multi-format import/export (`TXT`, `Keys TXT`, `CSV`, `TSV`, `JSON`, `.str`).
- **📝 Code & Text (`INI`, `TXT`, `CFG`, `PKT`, `STR`, etc.):** Syntax-highlighted INI/text editor with section jump dropdown, Find & Replace, Go-to-Line, word wrap, encoding (`CP1252`/`UTF-8`/`UTF-16`) and `CRLF`/`LF` switching, persistent read-only lock, inline live Diff view (with Undo/Redo), and fullscreen modal editing.
- **🔢 Hex Dump (Any File):** Virtual-paged hex & ASCII viewer and non-destructive patch editor (locked read-only by default per file to prevent accidental edits), responsive narrow-panel `HEX | ASCII` toggle (`Tab`), click-to-copy multi-type Data Inspector (`u8`, `i8`, `u16/u32 LE & BE`, `f32 LE`, binary), hex/ASCII/UTF-16LE search, Go-to-Offset, Undo/Redo, and live byte-range Diff view.

---

## 📦 Download & Portable Use

Download the latest ready-to-run build from [**GitHub Releases**](https://github.com/FS-21/Advanced-MIX-Editor/releases/latest):

- **Windows:** Standalone portable `Advanced-MIX-Editor.exe` or `Advanced-MIX-Editor-windows-x64.zip` (zero installer or runtime dependencies).
- **Linux:** `.AppImage`, `.deb`, and `.rpm` packages.
- **macOS:** `.dmg` application bundle.

**100% Native & Self-Contained:** Everything — MIX encryption/hashing, video encoders (`VQA`/`BIK`/`AVI`), audio codecs (`AUD`/`IMA-ADPCM`), 3D voxel rendering, isometric map rendering, and font/image processing — runs natively in pure Rust + WebView with **zero external binaries** (no FFmpeg, no .NET, no Java). Settings, shortcuts, saved game paths, favorites, and PiP layouts are stored portably in `Advanced-MIX-Editor.ini` next to the executable (falling back to the OS user config folder if the directory is read-only).

---

## ⌨️ Useful Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl+\` | Toggle dual-pane Split View |
| `Ctrl+I` / `Ctrl+Shift+J` | Toggle Inspector / Task Queue drawer |
| `Ctrl+Shift+F` | Open Global Search tab |
| `Ctrl+T` / `Ctrl+W` | New tab / Close tab |
| `Ctrl+O` / `Ctrl+Shift+O` | Open MIX archive / Open folder |
| `Ctrl+R` / `Ctrl+[` / `Ctrl+]` | Open palette picker / Cycle palettes |
| `F2` / `Delete` | Rename / Delete selected items |
| `Space` | Play / Pause in Audio, Video, or SHP inspector |
| `Tab` | Switch between HEX and ASCII panes in Hex Dump |
| `Ctrl+S` | Save changes in active inspector/editor |
| `F1` | Open Keyboard Shortcuts reference |

*(All keyboard shortcuts are customizable in **Preferences → Shortcuts**).*

---

## 🌐 Internationalization (i18n)

Fully localized across **7 languages** with 100% key parity verified during every build:

- **English** (`en`) · **Spanish** (`es`) · **Russian** (`ru`) · **German** (`de`) · **French** (`fr`) · **Simplified Chinese** (`zh-hans`) · **Traditional Chinese** (`zh-hant`)

---

## 🔗 Related FS-21 C&C Modding Tools

- [**Advanced SHP Editor (ASE)**](https://github.com/FS-21/Advanced-SHP-Editor) — Multi-layer SHP (Format 80) sprite editor & sequence manager for TS / RA2 / YR.
- [**Advanced TMP Editor (ATE)**](https://github.com/FS-21/Advanced-TMP-Editor) — Isometric `.tmp` terrain tile & procedural Z-Data editor for TS / RA2 / YR.

---

## 🔨 Building from Source

### Prerequisites
- **Python 3.9+** (standard library only — zero pip dependencies)
- **Rust & Cargo** ([rustup.rs](https://rustup.rs/))
- **Node.js** *(optional — used for JS syntax validation during bundling)*
- **Linux only:** `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libgtk-3-dev rpm`

### Commands

```bash
# Run all Rust unit & integration tests (282 tests)
cargo test --manifest-path src-tauri/Cargo.toml

# Assemble desktop assets into dist/, run all validators, and compile release binary to Build/
python build.py

# Prepare & validate dist/ only (HTML, i18n parity, code hygiene, JS syntax)
python build.py --no-desktop
```

---

## 🙏 Acknowledgments & Technical References

While **Advanced MIX Editor** is an independent, ground-up **Rust + Tauri v2** implementation, its broad format support builds upon decades of public format documentation and reverse-engineering work by the Command & Conquer modding community. Special thanks to:

- **Olaf van der Spek** (*XCC Utilities / XCC Mixer*), **Vodrix** ([`Vodrix/xcc`](https://github.com/Vodrix/xcc), including Tomsons/Omniblade fixes), and **triatomic** ([`triatomic/XCC-Tacitus`](https://github.com/triatomic/XCC-Tacitus)) — for pioneering C&C archive tooling, modernizing the XCC Mixer lineage, and documenting `.mix`, `.lmd`, `.gmd`, `.aud`, `.vqa`, and classic asset formats.
- **zzattack / CNCMaps** ([`zzattack/ccmaps-net`](https://github.com/zzattack/ccmaps-net)) — for open-source isometric map rendering research (`.map` / `.mpr` / `.yrm`).
- **Nyerguds** ([`Nyerguds/WWFontEditor`](https://github.com/Nyerguds/WWFontEditor)) & **MagicShiba** ([`MagicShiba/Ra2FontEditor`](https://github.com/MagicShiba/Ra2FontEditor)) — for classic and RA2/YR `.fnt` bitmap font specification references.
- **Rampastring** ([`Rampastring/ClusterVQA-Sharp`](https://github.com/Rampastring/ClusterVQA-Sharp)) & the original **ClusterVQA** authors — for Hi-Color 15-bit VQA encoding research.
- **ThomasSneddon** ([`ThomasSneddon/vxl-renderer`](https://github.com/ThomasSneddon/vxl-renderer)), **11EJDE11** ([`11EJDE11/MixVFS`](https://github.com/11EJDE11/MixVFS)), **OpenTS**, **ModEnc**, **MultimediaWiki**, and the wider C&C modding community — for open format specifications and ongoing preservation of `.shp`, `.tmp`, `.vxl`, `.hva`, `.vpl`, `.csf`, `.bag`/`.idx`, and Bink v1 technical knowledge.

---
*Created for the C&C Modding community.*

## 📜 License & Legal Disclaimer

This project is licensed under the **GNU General Public License v3.0 or later (`GPL-3.0-or-later`)**. See [LICENSE](LICENSE) for details.

**Command & Conquer** (including *Tiberian Dawn*, *Red Alert*, *Tiberian Sun*, *Red Alert 2*, and *Yuri's Revenge*) is a trademark or registered trademark of Electronic Arts Inc. This project is an unofficial, community-developed tool by **FS-21** and is not affiliated with, endorsed by, or sponsored by Electronic Arts.
