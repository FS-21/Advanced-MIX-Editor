"""
Advanced MIX Editor (FS-21) — Desktop Build Script
Pure desktop Tauri v2 build pipeline (NO web/PWA/standalone HTML export):
  - Ensures Rust GMD static database (src-tauri/src/mix/gmd_data.rs) is generated & fresh.
  - Ensures FS-21 AME icons exist in src-tauri/icons/.
  - Validates source HTML and syntax-checks bundled JS (via node if available).
  - Assembles clean desktop frontend assets into dist/ (consumed by Tauri frontendDist).
  - Compiles Tauri v2 release binary and copies it to Build/Advanced-MIX-Editor.exe.

Usage:
  python build.py               # Full desktop build (dist/ + Tauri release exe)
  python build.py --no-desktop  # Only prepare dist/ + GMD + validations (skip cargo build)
"""

import os
import re
import shutil
import subprocess
import sys

sys.dont_write_bytecode = True

COMPONENT_DIR = os.path.dirname(os.path.abspath(__file__))
HTML_FILE = os.path.join(COMPONENT_DIR, 'index.html')
JS_DIR = os.path.join(COMPONENT_DIR, 'js')
SCRIPTS_DIR = os.path.join(COMPONENT_DIR, 'Scripts')
DIST_DIR = os.path.join(COMPONENT_DIR, 'dist')
BUILD_DIR = os.path.join(COMPONENT_DIR, 'Build')
TAURI_DIR = os.path.join(COMPONENT_DIR, 'src-tauri')
GMD_DATA_RS = os.path.join(TAURI_DIR, 'src', 'mix', 'gmd_data.rs')
GMD_GENERATOR = os.path.join(SCRIPTS_DIR, 'generate_gmd.py')
ICON_GENERATOR = os.path.join(SCRIPTS_DIR, 'generate_icons.py')
HTML_VALIDATOR = os.path.join(SCRIPTS_DIR, 'validate_html.py')
TRANSLATION_VALIDATOR = os.path.join(SCRIPTS_DIR, 'validate_translations.py')
HYGIENE_VALIDATOR = os.path.join(SCRIPTS_DIR, 'validate_code_hygiene.py')

# Exact modular CSS bundling order
CSS_ORDER = [
    'css/tokens.css',
    'css/chrome.css',
    'css/explorer.css',
    'css/search.css',
    'css/viewer_media.css',
    'css/viewer_audio.css',
    'css/viewer_text_hex.css',
    'css/code_editor.css',
    'css/viewer_video.css',
    'css/viewer_mix.css',
    'css/viewer_shp.css',
    'css/viewer_vxl.css',
    'css/viewer_csf.css',
    'css/viewer_tmp.css',
    'css/viewer_map.css',
    'css/viewer_fnt.css',
    'css/pip.css',
    'css/tasks_panel.css',
    'css/windows.css',
    'css/dialogs.css',
]

# Exact ES module bundling order
JS_ORDER = [
    'core/constants.js',
    'core/state.js',
    'i18n/en.js',
    'i18n/es.js',
    'i18n/ru.js',
    'i18n/de.js',
    'i18n/fr.js',
    'i18n/zh-hans.js',
    'i18n/zh-hant.js',
    'i18n/index.js',
    'core/native_bridge.js',
    'core/hotkeys.js',
    'core/ui.js',
    'core/window_manager.js',
    'dialogs/dialog_base.js',
    'core/update_checker.js',
    'dialogs/file_dialogs.js',
    'dialogs/mix_dialogs.js',
    'dialogs/media_dialogs.js',
    'dialogs/profile_dialogs.js',
    'dialogs/audio_dialogs.js',
    'dialogs/video_dialogs.js',
    'dialogs/shp_dialogs.js',
    'dialogs/shp_editor_dialog.js',
    'dialogs/vxl_dialogs.js',
    'dialogs/csf_dialogs.js',
    'dialogs/map_dialogs.js',
    'dialogs/new_file_dialogs.js',
    'dialogs/index.js',
    'viewers/registry.js',
    'viewers/pip_manager.js',
    'core/task_manager.js',
    'explorer/operations.js',
    'viewers/media_viewer.js',
    'viewers/audio_viewer.js',
    'viewers/ini_highlighter.js',
    'viewers/code_editor.js',
    'viewers/diff_util.js',
    'viewers/text_hex_viewer.js',
    'viewers/video_viewer.js',
    'viewers/mix_viewer.js',
    'viewers/shp_viewer.js',
    'viewers/vxl_renderer.js',
    'viewers/vxl_viewer.js',
    'viewers/csf_viewer.js',
    'viewers/tmp_assets.js',
    'viewers/tmp_viewer.js',
    'viewers/map_viewer.js',
    'viewers/fnt_viewer.js',
    'explorer/mix_repair.js',
    'explorer/pane.js',
    'explorer/search.js',
    'explorer/tabs.js',
    'core/menu_handlers.js',
    'main.js',
]

REQUIRED_ICONS = [
    '32x32.png',
    '128x128.png',
    '128x128@2x.png',
    'icon.png',
    'icon.ico',
]

LICENSE_HEADER = """<!--
    Advanced MIX Editor
    Copyright (C) 2026 FS-21

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU Lesser General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU Lesser General Public License for more details.

    You should have received a copy of the GNU Lesser General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.
-->
"""


def read_text(path):
    with open(path, 'r', encoding='utf-8') as f:
        return f.read()


def ensure_gmd_data():
    """Run Scripts/generate_gmd.py if gmd_data.rs is missing or local gmd.*.ini sources are newer."""
    if not os.path.exists(GMD_GENERATOR):
        if os.path.exists(GMD_DATA_RS):
            print('[INFO] generate_gmd.py not found; using existing gmd_data.rs.')
            return
        print('[ERROR] Neither Scripts/generate_gmd.py nor src-tauri/src/mix/gmd_data.rs exists.')
        sys.exit(1)

    candidate_dirs = []
    for env_key in ('AME_GMD_SOURCE_DIR', 'AME_GMD_DIR'):
        env_gmd_dir = os.environ.get(env_key)
        if env_gmd_dir:
            candidate_dirs.append(env_gmd_dir)
    candidate_dirs.append(os.path.join(COMPONENT_DIR, 'data', 'gmd'))
    candidate_dirs.append(os.path.join(COMPONENT_DIR, 'data'))

    found_dir = None
    found_inis = []
    for d in candidate_dirs:
        if not os.path.isdir(d):
            continue
        inis = [
            os.path.join(d, fname)
            for fname in os.listdir(d)
            if fname.lower().startswith('gmd.') and fname.lower().endswith('.ini')
        ]
        if inis:
            found_dir = d
            found_inis = inis
            break

    needs_gen = not os.path.exists(GMD_DATA_RS)
    if not needs_gen and found_inis:
        target_mtime = os.path.getmtime(GMD_DATA_RS)
        if os.path.getmtime(GMD_GENERATOR) > target_mtime:
            needs_gen = True
        elif any(os.path.getmtime(p) > target_mtime for p in found_inis):
            needs_gen = True

    if needs_gen:
        print('Generating GMD static Rust database (gmd_data.rs)...')
        cmd = [sys.executable, GMD_GENERATOR]
        if found_dir:
            cmd.extend(['--source-dir', found_dir])
        res = subprocess.run(cmd, cwd=COMPONENT_DIR)
        if res.returncode != 0:
            print('[ERROR] generate_gmd.py failed. Build aborted.')
            sys.exit(1)
        print('[OK] gmd_data.rs is up to date.')
    elif not found_inis:
        print('[OK] Using pre-generated gmd_data.rs (no local gmd.*.ini sources).')
    else:
        print('[OK] gmd_data.rs is already up to date.')


def ensure_icons():
    """Ensure all 5 Tauri icon assets exist, regenerating if any are missing."""
    icons_dir = os.path.join(TAURI_DIR, 'icons')
    missing = [name for name in REQUIRED_ICONS if not os.path.exists(os.path.join(icons_dir, name))]
    if missing:
        if not os.path.exists(ICON_GENERATOR):
            print(f'[ERROR] Missing icons ({missing}) and Scripts/generate_icons.py not found.')
            sys.exit(1)
        print(f'Generating missing icons: {", ".join(missing)}...')
        res = subprocess.run([sys.executable, ICON_GENERATOR], cwd=COMPONENT_DIR)
        if res.returncode != 0:
            print('[ERROR] generate_icons.py failed. Build aborted.')
            sys.exit(1)
    else:
        print('[OK] All Tauri icon assets present.')


def strip_es_module_syntax(script_content):
    """Strip ES module import/export declarations safely for clean desktop bundling."""
    # Remove single-line or multi-line `import ... from '...';`
    script_content = re.sub(
        r'^[ \t]*import[ \t]+(?:\{[^}]*\}|\*[ \t]+as[ \t]+[\w$]+|[\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*[ \t]+as[ \t]+[\w$]+))?)[ \t]+from[ \t]+[\'"][^\'"]+[\'"];?[ \t]*(?:\r?\n|$)',
        '',
        script_content,
        flags=re.MULTILINE,
    )
    # Remove bare side-effect imports `import '...';`
    script_content = re.sub(
        r'^[ \t]*import[ \t]+[\'"][^\'"]+[\'"];?[ \t]*(?:\r?\n|$)',
        '',
        script_content,
        flags=re.MULTILINE,
    )
    # Remove single-line or multi-line barrel re-exports `export { ... } from '...';`
    script_content = re.sub(
        r'^[ \t]*export[ \t]+\{[^}]*\}[ \t]+from[ \t]+[\'"][^\'"]+[\'"];?[ \t]*(?:\r?\n|$)',
        '',
        script_content,
        flags=re.MULTILINE,
    )
    # Remove wildcard barrel re-exports `export * from '...';` / `export * as ns from '...';`
    script_content = re.sub(
        r'^[ \t]*export[ \t]+\*(?:[ \t]+as[ \t]+[\w$]+)?[ \t]+from[ \t]+[\'"][^\'"]+[\'"];?[ \t]*(?:\r?\n|$)',
        '',
        script_content,
        flags=re.MULTILINE,
    )
    # Remove `export` prefix on declarations (`export const`, `export async function`, etc.)
    script_content = re.sub(
        r'^([ \t]*)export[ \t]+(?:default[ \t]+)?(async[ \t]+)?(function|const|let|var|class)[ \t]+',
        r'\1\2\3 ',
        script_content,
        flags=re.MULTILINE,
    )
    # Remove local `export { ... };` blocks
    script_content = re.sub(
        r'^[ \t]*export[ \t]+\{[^}]*\};?[ \t]*(?:\r?\n|$)',
        '',
        script_content,
        flags=re.MULTILINE,
    )
    return script_content


def validate_js_syntax(js_bundle):
    """Run `node -c` on the assembled JS bundle if Node.js is installed."""
    node_bin = shutil.which('node')
    if not node_bin:
        print('[INFO] Node.js not found in PATH — skipping JS syntax pre-check.')
        return

    tmp_js = os.path.join(COMPONENT_DIR, '.ame_syntax_check.js')
    try:
        with open(tmp_js, 'w', encoding='utf-8') as f:
            f.write(js_bundle)
        res = subprocess.run(
            [node_bin, '-c', tmp_js],
            capture_output=True,
            text=True,
            cwd=COMPONENT_DIR,
            timeout=30,
        )
        if res.returncode != 0:
            print('\n[ERROR] JavaScript syntax error detected during desktop build!')
            print('=' * 60)
            print(res.stderr)
            print('=' * 60)
            sys.exit(1)
        print('[OK] JavaScript syntax validated with Node.js.')
    finally:
        if os.path.exists(tmp_js):
            os.remove(tmp_js)


def assemble_desktop_dist():
    """Validate HTML/JS and assemble clean desktop frontend assets into dist/."""
    print('\nAssembling desktop frontend assets into dist/...')

    if SCRIPTS_DIR not in sys.path:
        sys.path.insert(0, SCRIPTS_DIR)

    # Validate source index.html
    if os.path.exists(HTML_VALIDATOR):
        from validate_html import validate_html_file  # type: ignore
        errors, _ = validate_html_file(HTML_FILE)
        if errors:
            print('[ERROR] Source index.html failed validation. Build aborted.')
            sys.exit(1)

    # Validate 7-language translation parity & i18n keys
    if os.path.exists(TRANSLATION_VALIDATOR):
        from validate_translations import validate_translations  # type: ignore
        t_errors, _ = validate_translations()
        if t_errors:
            print('[ERROR] Translation parity validation failed. Build aborted.')
            sys.exit(1)

    # Validate repository code hygiene, IPC parity, bundle balance & comments
    if os.path.exists(HYGIENE_VALIDATOR):
        hygiene_res = subprocess.run(
            [sys.executable, '-B', HYGIENE_VALIDATOR],
            cwd=COMPONENT_DIR,
        )
        if hygiene_res.returncode != 0:
            print('[ERROR] Code hygiene validation failed. Build aborted.')
            sys.exit(1)

    if not os.path.exists(HTML_FILE):
        print(f'[ERROR] Missing {HTML_FILE}')
        sys.exit(1)

    html_content = read_text(HTML_FILE)

    # Inline modular CSS sheets in exact CSS_ORDER
    css_parts = []
    for css_rel in CSS_ORDER:
        css_path = os.path.join(COMPONENT_DIR, *css_rel.split('/'))
        if not os.path.exists(css_path):
            print(f'[ERROR] Missing CSS module: {css_path}')
            sys.exit(1)
        css_parts.append(f'/* === {css_rel} === */\n{read_text(css_path)}')

    css_content = '\n\n'.join(css_parts)
    style_block = f'<style>\n{css_content}\n</style>\n'
    css_injected = {'done': False}

    def _replace_css_link(match):
        tag = match.group(0)
        has_stylesheet = re.search(r'\brel=["\']stylesheet["\']', tag, flags=re.IGNORECASE)
        href_match = re.search(r'\bhref=["\']([^"\']+)["\']', tag, flags=re.IGNORECASE)
        if not has_stylesheet or not href_match:
            return tag
        href = href_match.group(1).strip()
        if href.startswith('css/') or href in ('styles.css', 'refinements.css'):
            if not css_injected['done']:
                css_injected['done'] = True
                return style_block
            return ''
        return tag

    html_content = re.sub(
        r'[ \t]*<link\b[^>]*>[ \t]*(?:\r?\n)?',
        _replace_css_link,
        html_content,
        flags=re.IGNORECASE,
    )
    if not css_injected['done']:
        print('[WARNING] Could not find any <link rel="stylesheet" href="css/..."> tag in index.html')

    # Bundle JS modules in exact JS_ORDER
    js_parts = []
    for js_name in JS_ORDER:
        js_path = os.path.join(JS_DIR, *js_name.split('/'))
        if not os.path.exists(js_path):
            print(f'[ERROR] Missing JS module: {js_path}')
            sys.exit(1)
        cleaned = strip_es_module_syntax(read_text(js_path))
        js_parts.append(f'// --- {js_name} ---\n{cleaned}\n')

    js_bundle = '\n'.join(js_parts)
    validate_js_syntax(js_bundle)

    # Embed bundled JS into index.html
    script_block = f'<script>\n{js_bundle}\n</script>'
    html_content, replaced_js = re.subn(
        r'<script\s+type=["\']module["\']\s+src=["\']js/main\.js["\']\s*>\s*</script>',
        lambda _: script_block,
        html_content,
        count=1,
    )
    if replaced_js == 0:
        print('[ERROR] Could not find <script type="module" src="js/main.js"></script> in index.html')
        sys.exit(1)

    # Write clean desktop dist/ directory (no web/PWA manifests or service workers)
    if os.path.exists(DIST_DIR):
        shutil.rmtree(DIST_DIR)
    os.makedirs(DIST_DIR, exist_ok=True)

    dist_index = os.path.join(DIST_DIR, 'index.html')
    with open(dist_index, 'w', encoding='utf-8') as f:
        f.write(LICENSE_HEADER + html_content)

    icon_svg = os.path.join(COMPONENT_DIR, 'icon.svg')
    if os.path.exists(icon_svg):
        shutil.copy2(icon_svg, os.path.join(DIST_DIR, 'icon.svg'))

    # Post-bundle HTML validation
    if os.path.exists(HTML_VALIDATOR):
        from validate_html import validate_html_file  # type: ignore
        errors, _ = validate_html_file(dist_index)
        if errors:
            print('[ERROR] Assembled dist/index.html failed structural validation.')
            sys.exit(1)

    size_kb = os.path.getsize(dist_index) / 1024.0
    print(f'[OK] Desktop dist/ ready ({dist_index}, {size_kb:.1f} KB).')


def build_desktop():
    """Compile Tauri v2 release binary and copy executable to Build/."""
    if not os.path.isdir(TAURI_DIR):
        print('[ERROR] src-tauri directory not found.')
        sys.exit(1)

    cargo_bin = shutil.which('cargo')
    user_cargo = os.path.expanduser(
        '~/.cargo/bin/cargo.exe' if sys.platform == 'win32' else '~/.cargo/bin/cargo'
    )
    if not cargo_bin and os.path.exists(user_cargo):
        cargo_bin = user_cargo

    env = os.environ.copy()
    cargo_dir = os.path.expanduser('~/.cargo/bin')
    if os.path.exists(cargo_dir) and cargo_dir not in env.get('PATH', ''):
        env['PATH'] = cargo_dir + os.pathsep + env.get('PATH', '')

    if not cargo_bin:
        print('\n' + '-' * 60)
        print('  [INFO] Rust/Cargo compiler was not detected on this system.')
        print('  Install Rust from https://rustup.rs/ to compile the desktop executable.')
        print('  Desktop frontend assets were prepared in dist/.')
        print('-' * 60)
        return

    try:
        check = subprocess.run([cargo_bin, '--version'], capture_output=True, env=env, text=True)
        if check.returncode != 0:
            print('[WARNING] Cargo is unavailable; skipping desktop executable build.')
            return
    except Exception:
        print('[WARNING] Cargo could not be invoked; skipping desktop executable build.')
        return

    print('\n' + '=' * 60)
    print(f'  Building Advanced MIX Editor Desktop Release ({cargo_bin})...')
    print('=' * 60)

    # Touch main.rs so Tauri re-embeds updated dist/ assets cleanly
    main_rs = os.path.join(TAURI_DIR, 'src', 'main.rs')
    if os.path.exists(main_rs):
        os.utime(main_rs, None)

    res = subprocess.run([cargo_bin, 'build', '--release'], cwd=TAURI_DIR, env=env)
    if res.returncode != 0:
        print('\n[ERROR] Cargo release build failed.')
        sys.exit(res.returncode)

    target_dir = os.path.join(TAURI_DIR, 'target', 'release')
    candidates = [
        'advanced-mix-editor.exe',
        'Advanced-MIX-Editor.exe',
        'advanced-mix-editor',
        'Advanced-MIX-Editor',
    ]
    found_bin = None
    for name in candidates:
        p = os.path.join(target_dir, name)
        if os.path.exists(p):
            found_bin = p
            break

    if not found_bin:
        print('[ERROR] Compiled binary not found in src-tauri/target/release/.')
        sys.exit(1)

    os.makedirs(BUILD_DIR, exist_ok=True)
    dest_name = 'Advanced-MIX-Editor.exe' if sys.platform == 'win32' else 'advanced-mix-editor'
    dest_path = os.path.join(BUILD_DIR, dest_name)
    shutil.copy2(found_bin, dest_path)
    size_mb = os.path.getsize(dest_path) / (1024 * 1024)
    print(f'\n[SUCCESS] Desktop executable ready:\n  {dest_path} ({size_mb:.2f} MB)')


if __name__ == '__main__':
    print('=== Advanced MIX Editor v1.2.16 — Desktop Build ===')
    ensure_gmd_data()
    ensure_icons()
    assemble_desktop_dist()
    if '--no-desktop' not in sys.argv:
        build_desktop()
