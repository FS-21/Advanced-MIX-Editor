"""
Translation Parity & Hardcoded-String Validator for Advanced MIX Editor (FS-21)
Uses only Python's standard library.

Validates:
  1. AVAILABLE_LANGUAGES defined in js/i18n/index.js match js/i18n/<code>.js files.
  2. 100% key parity across all locales (0 missing keys, 0 orphan keys, 0 duplicate keys).
  3. Every data-i18n* attribute in index.html exists in every locale.
  4. Every t('...') call and labelKey: '...' across js/**/*.js exists in every locale.
  5. Zero leftover hardcoded Spanish UI strings in index.html or js/**/*.js (outside js/i18n/).

Usage:
  python Scripts/validate_translations.py

Exit code:
  0 = All checks passed
  1 = One or more validation errors found
"""

import os
import re
import sys
from html.parser import HTMLParser

COMPONENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HTML_FILE = os.path.join(COMPONENT_DIR, 'index.html')
JS_DIR = os.path.join(COMPONENT_DIR, 'js')
I18N_DIR = os.path.join(JS_DIR, 'i18n')
I18N_INDEX_FILE = os.path.join(I18N_DIR, 'index.js')

DATA_I18N_ATTRS = frozenset([
    'data-i18n',
    'data-i18n-html',
    'data-i18n-placeholder',
    'data-i18n-title',
    'data-i18n-tooltip',
    'data-i18n-aria-label',
])

UI_TEXT_ATTRS = frozenset([
    'title',
    'placeholder',
    'aria-label',
    'data-tooltip',
])

SPANISH_DIACRITICS_RE = re.compile(r'[áéíóúÁÉÍÓÚñÑ¿¡]')
SPANISH_UI_WORDS_RE = re.compile(
    r'\b(?:'
    r'Carpeta|Carpetas|Pesta[ñn]a|Pesta[ñn]as|Archivo|Archivos|'
    r'Guardar|Cancelar|Aceptar|Eliminar|Renombrar|Duplicar|Sobrescribir|Omitir|'
    r'Recargar|Buscar|Paleta|Paletas|Propiedades|Copiar|Cortar|Pegar|'
    r'Favorita|Favoritas|Herramientas|Ayuda|Edici[oó]n|B[uú]squeda|'
    r'Seleccionar|Mostrar|Abrir|Cerrar|Nuevo|Nueva|Ning[uú]n|Ninguna|Vac[ií]o|'
    r'Sin\s+cambios|No\s+se\s+pudo|Error\s+al'
    r')\b',
    re.IGNORECASE,
)


def read_text(path):
    with open(path, 'r', encoding='utf-8') as f:
        return f.read()


def strip_js_comments_preserve_lines(source):
    """Strip // and /* */ comments while keeping string literals intact and preserving line numbers."""
    out = []
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        if ch == '/' and i + 1 < n and source[i + 1] == '/':
            while i < n and source[i] != '\n':
                i += 1
            continue
        if ch == '/' and i + 1 < n and source[i + 1] == '*':
            i += 2
            while i < n:
                if source[i] == '\n':
                    out.append('\n')
                    i += 1
                elif source[i] == '*' and i + 1 < n and source[i + 1] == '/':
                    i += 2
                    break
                else:
                    i += 1
            continue
        if ch in ('"', "'", '`'):
            quote = ch
            out.append(ch)
            i += 1
            while i < n:
                c = source[i]
                out.append(c)
                if c == '\\' and i + 1 < n:
                    out.append(source[i + 1])
                    i += 2
                    continue
                i += 1
                if c == quote:
                    break
            continue
        out.append(ch)
        i += 1
    return ''.join(out)


def extract_js_string_literals(source):
    """Extract (line_no, raw_text) tuples for JS string literals outside comments."""
    results = []
    i = 0
    n = len(source)
    line = 1
    while i < n:
        ch = source[i]
        if ch == '\n':
            line += 1
            i += 1
            continue
        if ch == '/' and i + 1 < n and source[i + 1] == '/':
            while i < n and source[i] != '\n':
                i += 1
            continue
        if ch == '/' and i + 1 < n and source[i + 1] == '*':
            i += 2
            while i < n:
                if source[i] == '\n':
                    line += 1
                    i += 1
                elif source[i] == '*' and i + 1 < n and source[i + 1] == '/':
                    i += 2
                    break
                else:
                    i += 1
            continue
        if ch in ('"', "'"):
            quote = ch
            start_line = line
            buf = []
            i += 1
            while i < n:
                c = source[i]
                if c == '\n':
                    line += 1
                    i += 1
                    break
                if c == '\\' and i + 1 < n:
                    nxt = source[i + 1]
                    if nxt == '\n':
                        line += 1
                    else:
                        buf.append(nxt)
                    i += 2
                    continue
                if c == quote:
                    i += 1
                    break
                buf.append(c)
                i += 1
            results.append((start_line, ''.join(buf)))
            continue
        if ch == '`':
            start_line = line
            buf = []
            i += 1
            brace_depth = 0
            while i < n:
                c = source[i]
                if c == '\n':
                    line += 1
                    buf.append(c)
                    i += 1
                    continue
                if c == '\\' and i + 1 < n:
                    nxt = source[i + 1]
                    if nxt == '\n':
                        line += 1
                    else:
                        buf.append(nxt)
                    i += 2
                    continue
                if brace_depth == 0 and c == '$' and i + 1 < n and source[i + 1] == '{':
                    if buf:
                        results.append((start_line, ''.join(buf)))
                        buf = []
                    brace_depth = 1
                    i += 2
                    continue
                if brace_depth > 0:
                    if c == '{':
                        brace_depth += 1
                    elif c == '}':
                        brace_depth -= 1
                        if brace_depth == 0:
                            start_line = line
                    i += 1
                    continue
                if c == '`':
                    i += 1
                    break
                buf.append(c)
                i += 1
            if buf:
                results.append((start_line, ''.join(buf)))
            continue
        i += 1
    return results


def parse_available_languages(index_path):
    """Parse AVAILABLE_LANGUAGES codes from js/i18n/index.js."""
    if not os.path.exists(index_path):
        return None, f'Missing i18n index module: {index_path}'

    text = strip_js_comments_preserve_lines(read_text(index_path))
    match = re.search(r'AVAILABLE_LANGUAGES\s*=\s*\[(.*?)\]', text, flags=re.DOTALL)
    if not match:
        return None, f'Could not find AVAILABLE_LANGUAGES array in {index_path}'

    codes = re.findall(r'\bcode\s*:\s*[\'"]([^\'"]+)[\'"]', match.group(1))
    if not codes:
        return None, f'AVAILABLE_LANGUAGES in {index_path} contains no language codes'
    return codes, None


def parse_locale_file_keys(filepath):
    """Parse top-level object keys from a locale JS module (handles quoted and unquoted keys)."""
    text = strip_js_comments_preserve_lines(read_text(filepath))
    # Locate the opening '{' of the exported locale object
    eq_match = re.search(r'export\s+const\s+\w+\s*=\s*\{', text)
    if not eq_match:
        return None, [], f'Could not locate `export const LOCALE_* = {{` in {filepath}'

    i = eq_match.end() - 1
    n = len(text)
    keys = []
    duplicates = []
    seen = set()
    depth = 0
    expecting_key = False

    while i < n:
        ch = text[i]
        if ch == '{':
            depth += 1
            if depth == 1:
                expecting_key = True
            i += 1
            continue
        if ch == '}':
            depth -= 1
            i += 1
            if depth == 0:
                break
            continue

        if depth == 1:
            if ch in ' \t\r\n':
                i += 1
                continue
            if ch == ',':
                expecting_key = True
                i += 1
                continue
            if expecting_key:
                key = None
                if ch in ('"', "'"):
                    quote = ch
                    i += 1
                    buf = []
                    while i < n:
                        c = text[i]
                        if c == '\\' and i + 1 < n:
                            buf.append(text[i + 1])
                            i += 2
                            continue
                        if c == quote:
                            i += 1
                            break
                        buf.append(c)
                        i += 1
                    key = ''.join(buf)
                elif re.match(r'[A-Za-z0-9_$]', ch):
                    start = i
                    while i < n and re.match(r'[A-Za-z0-9_$-]', text[i]):
                        i += 1
                    key = text[start:i]
                else:
                    i += 1
                    continue

                # Skip whitespace before ':'
                while i < n and text[i] in ' \t\r\n':
                    i += 1
                if i < n and text[i] == ':':
                    i += 1
                    expecting_key = False
                    if key in seen:
                        duplicates.append(key)
                    else:
                        seen.add(key)
                        keys.append(key)
                continue

        # Skip string values cleanly at depth >= 1
        if ch in ('"', "'", '`'):
            quote = ch
            i += 1
            while i < n:
                c = text[i]
                if c == '\\' and i + 1 < n:
                    i += 2
                    continue
                i += 1
                if c == quote:
                    break
            continue

        i += 1

    return seen, duplicates, None


class HtmlI18nScanner(HTMLParser):
    def __init__(self):
        super().__init__()
        self.i18n_keys = []       # (line, attr, key)
        self.spanish_hits = []    # (line, context)
        self._skip_depth = 0
        self._in_lang_select = False

    def _line(self):
        ln, _ = self.getpos()
        return ln

    def handle_starttag(self, tag, attrs):
        tag_low = tag.lower()
        if tag_low in ('script', 'style'):
            self._skip_depth += 1
        if tag_low == 'select' and dict(attrs).get('id') == 'langSelector':
            self._in_lang_select = True
        self._inspect_attrs(tag_low, attrs)

    def handle_startendtag(self, tag, attrs):
        self._inspect_attrs(tag.lower(), attrs)

    def handle_endtag(self, tag):
        tag_low = tag.lower()
        if tag_low in ('script', 'style'):
            self._skip_depth = max(0, self._skip_depth - 1)
        if tag_low == 'select' and self._in_lang_select:
            self._in_lang_select = False

    def _inspect_attrs(self, tag_low, attrs):
        ln = self._line()
        for name, val in attrs:
            if val is None:
                continue
            attr_low = name.lower()
            if attr_low in DATA_I18N_ATTRS:
                key = val.strip()
                if key:
                    self.i18n_keys.append((ln, attr_low, key))
            elif attr_low in UI_TEXT_ATTRS and val.strip():
                if has_spanish_leak(val):
                    self.spanish_hits.append((ln, f'<{tag_low} {attr_low}="{val.strip()}">'))

    def handle_data(self, data):
        if self._skip_depth > 0 or self._in_lang_select:
            return
        text = data.strip()
        if not text:
            return
        if has_spanish_leak(text):
            self.spanish_hits.append((self._line(), f'text "{text[:80]}"'))


def has_spanish_leak(text):
    if not text or not text.strip():
        return False
    if SPANISH_DIACRITICS_RE.search(text):
        return True
    if SPANISH_UI_WORDS_RE.search(text):
        return True
    return False


def scan_js_sources():
    """Scan all js/**/*.js outside js/i18n/ for t('...') keys, labelKey values, and Spanish leaks."""
    js_keys = []       # (rel_path, line_no, key)
    spanish_hits = []  # (rel_path, line_no, snippet)

    t_call_re = re.compile(r'(?<![.$\w])t\s*\(\s*([\'"])([^\'"\\]+)\1')
    label_key_re = re.compile(r'\blabelKey\s*:\s*([\'"])([^\'"\\]+)\1')

    for root, _, files in os.walk(JS_DIR):
        abs_root = os.path.abspath(root)
        if abs_root == os.path.abspath(I18N_DIR) or abs_root.startswith(os.path.abspath(I18N_DIR) + os.sep):
            continue
        for fname in sorted(files):
            if not fname.endswith('.js'):
                continue
            fpath = os.path.join(root, fname)
            rel_path = os.path.relpath(fpath, COMPONENT_DIR).replace('\\', '/')
            raw = read_text(fpath)
            no_comments = strip_js_comments_preserve_lines(raw)

            for m in t_call_re.finditer(no_comments):
                line_no = no_comments.count('\n', 0, m.start()) + 1
                js_keys.append((rel_path, line_no, m.group(2)))

            for m in label_key_re.finditer(no_comments):
                line_no = no_comments.count('\n', 0, m.start()) + 1
                js_keys.append((rel_path, line_no, m.group(2)))

            for line_no, literal in extract_js_string_literals(raw):
                if has_spanish_leak(literal):
                    snippet = literal.replace('\n', ' ')[:80]
                    spanish_hits.append((rel_path, line_no, snippet))

    return js_keys, spanish_hits


def validate_translations():
    errors = []
    warnings = []

    print('=' * 70)
    print('  Translation Parity & i18n Validator — Advanced MIX Editor')
    print('=' * 70)

    # 1. Load AVAILABLE_LANGUAGES from js/i18n/index.js
    lang_codes, err = parse_available_languages(I18N_INDEX_FILE)
    if err:
        print(f'[ERROR] {err}')
        errors.append(err)
        return errors, warnings

    print(f'  Languages declared ({len(lang_codes)}): {", ".join(lang_codes)}')

    # 2. Parse each locale file js/i18n/<code>.js
    locales = {}
    for code in lang_codes:
        locale_file = os.path.join(I18N_DIR, f'{code}.js')
        if not os.path.exists(locale_file):
            msg = f'Missing locale file: js/i18n/{code}.js'
            print(f'  [ERROR] {msg}')
            errors.append(msg)
            continue

        key_set, dups, parse_err = parse_locale_file_keys(locale_file)
        if parse_err:
            print(f'  [ERROR] {parse_err}')
            errors.append(parse_err)
            continue

        if dups:
            msg = f'Duplicate keys in js/i18n/{code}.js: {", ".join(sorted(set(dups)))}'
            print(f'  [ERROR] {msg}')
            errors.append(msg)

        locales[code] = key_set
        print(f'  [OK] js/i18n/{code}.js: {len(key_set)} keys')

    if len(locales) != len(lang_codes):
        return errors, warnings

    # 3. 100% Parity check across all declared languages
    all_keys = set().union(*locales.values())
    en_keys = locales.get('en', all_keys)
    parity_ok = True

    for code in lang_codes:
        missing = sorted(all_keys - locales[code])
        if missing:
            parity_ok = False
            preview = ', '.join(missing[:15])
            suffix = f' (+{len(missing) - 15} more)' if len(missing) > 15 else ''
            msg = f'Locale "{code}" is missing {len(missing)} key(s): {preview}{suffix}'
            print(f'  [ERROR] {msg}')
            errors.append(msg)

        if code != 'en':
            orphans = sorted(locales[code] - en_keys)
            if orphans:
                parity_ok = False
                preview = ', '.join(orphans[:15])
                suffix = f' (+{len(orphans) - 15} more)' if len(orphans) > 15 else ''
                msg = f'Locale "{code}" has {len(orphans)} orphan key(s) absent from "en": {preview}{suffix}'
                print(f'  [ERROR] {msg}')
                errors.append(msg)

    if parity_ok:
        print(f'  [OK] 100% key parity across all {len(lang_codes)} locales ({len(all_keys)} keys each).')

    # 4. Scan index.html for data-i18n* attributes & Spanish leaks
    html_scanner = HtmlI18nScanner()
    if os.path.exists(HTML_FILE):
        html_scanner.feed(read_text(HTML_FILE))
        missing_html = []
        for ln, attr, key in html_scanner.i18n_keys:
            for code in lang_codes:
                if key not in locales[code]:
                    missing_html.append((ln, attr, key, code))
        if missing_html:
            for ln, attr, key, code in missing_html[:25]:
                msg = f'index.html:{ln} ({attr}="{key}") missing in locale "{code}"'
                print(f'  [ERROR] {msg}')
                errors.append(msg)
            if len(missing_html) > 25:
                errors.append(f'... and {len(missing_html) - 25} more missing HTML i18n keys')
        else:
            unique_html = len({k for _, _, k in html_scanner.i18n_keys})
            print(f'  [OK] index.html: {len(html_scanner.i18n_keys)} attributes ({unique_html} unique keys) verified across all locales.')

        if html_scanner.spanish_hits:
            for ln, ctx in html_scanner.spanish_hits[:25]:
                msg = f'Leftover Spanish UI string in index.html:{ln}: {ctx}'
                print(f'  [ERROR] {msg}')
                errors.append(msg)
        else:
            print('  [OK] index.html: 0 hardcoded Spanish strings detected.')
    else:
        msg = f'Missing index.html at {HTML_FILE}'
        print(f'  [ERROR] {msg}')
        errors.append(msg)

    # 5. Scan js/**/*.js (excluding js/i18n/) for t('...') calls & Spanish leaks
    js_keys, js_spanish = scan_js_sources()
    missing_js = []
    for rel_path, ln, key in js_keys:
        for code in lang_codes:
            if key not in locales[code]:
                missing_js.append((rel_path, ln, key, code))

    if missing_js:
        for rel_path, ln, key, code in missing_js[:30]:
            msg = f'{rel_path}:{ln} t("{key}") missing in locale "{code}"'
            print(f'  [ERROR] {msg}')
            errors.append(msg)
        if len(missing_js) > 30:
            errors.append(f'... and {len(missing_js) - 30} more missing JS i18n keys')
    else:
        unique_js = len({k for _, _, k in js_keys})
        print(f'  [OK] js/**/*.js: {len(js_keys)} references ({unique_js} unique keys) verified across all locales.')

    if js_spanish:
        for rel_path, ln, snippet in js_spanish[:30]:
            msg = f'Leftover Spanish string literal in {rel_path}:{ln}: "{snippet}"'
            print(f'  [ERROR] {msg}')
            errors.append(msg)
        if len(js_spanish) > 30:
            errors.append(f'... and {len(js_spanish) - 30} more hardcoded Spanish literals in JS')
    else:
        print('  [OK] js/**/*.js: 0 hardcoded Spanish UI strings detected.')

    print('=' * 70)
    if errors:
        print(f'  RESULT: [FAIL] {len(errors)} error(s) found.')
    else:
        print('  RESULT: [PASS] All 7 languages and UI strings are 100% consistent!')
    print('=' * 70)

    return errors, warnings


if __name__ == '__main__':
    errs, _ = validate_translations()
    sys.exit(1 if errs else 0)
