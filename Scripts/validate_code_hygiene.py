"""
Code Hygiene, Bundle Integrity & IPC Parity Validator for Advanced MIX Editor (FS-21).
Uses only the Python standard library (compatible with Python 3.9+).

Validates:
  - Bundle asset existence, UTF-8 LF encoding (no BOM), CSS brace balance,
    and lexer-aware JS delimiter balance (raw and stripped via build.py).
  - Zero duplicate top-level JS symbols across JS_ORDER and zero leftover
    import/export lines after ES module stripping.
  - Exact three-way IPC command parity across Rust #[tauri::command] items,
    src-tauri/src/main.rs generate_handler![], and js/core/native_bridge.js.
  - Zero localStorage references across js/ source code.
  - Source cleanliness against disallowed third-party tool names and local paths
    (preserving the binary LMD format header signature constant).
  - Professional, timeless English comment hygiene across Rust, JS, CSS, HTML,
    and build.py (real comment lexing so string literals never false-positive).

Usage:
  python Scripts/validate_code_hygiene.py
  python Scripts/validate_code_hygiene.py --verbose
  python Scripts/validate_code_hygiene.py --max-issues 50
  python Scripts/validate_code_hygiene.py --include-scripts

Exit code:
  0 = All checks passed
  1 = One or more validation errors found
"""

import argparse
import importlib.util
import io
import os
import re
import sys
import tokenize
from html.parser import HTMLParser

COMPONENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD_PY = os.path.join(COMPONENT_DIR, 'build.py')
HTML_FILE = os.path.join(COMPONENT_DIR, 'index.html')
JS_DIR = os.path.join(COMPONENT_DIR, 'js')
CSS_DIR = os.path.join(COMPONENT_DIR, 'css')
SCRIPTS_DIR = os.path.join(COMPONENT_DIR, 'Scripts')
RUST_SRC_DIR = os.path.join(COMPONENT_DIR, 'src-tauri', 'src')
RUST_MAIN_RS = os.path.join(RUST_SRC_DIR, 'main.rs')
NATIVE_BRIDGE_JS = os.path.join(JS_DIR, 'core', 'native_bridge.js')
SELF_REL_PATH = 'Scripts/validate_code_hygiene.py'

SKIP_RUST_REL = frozenset([
    'src-tauri/src/mix/gmd_data.rs',
])

JS_REGEX_PREV_KEYWORDS = frozenset([
    'return', 'case', 'throw', 'else', 'do', 'typeof', 'void', 'delete',
    'in', 'instanceof', 'of', 'new', 'yield', 'await',
])

JS_CONDITION_KEYWORDS = frozenset([
    'if', 'while', 'for', 'with',
])

# Assembled from fragments to avoid embedding literal reference strings in source.
_DISALLOWED_FRAGMENTS = (
    r'\b' + ''.join(('X', 'C', 'C')) + r'\b',
    ''.join(('Open', 'T', 'S')),
    ''.join(('Ven', 'g', 'i')),
    ''.join(('Cluster', 'V', 'Q', 'A')),
    ''.join(('F', 'F', 'mpeg')),
    ''.join(('R', 'A', 'D', 'Video')),
    ''.join(('Cn', 'C', 'Reloaded')),
    ''.join(('expand', 'md', '19')),
    ''.join(('ava', 'tar', '2')),
    ''.join(('a03_', 'p01e_', 'ra2')),
    ''.join(('fsg', 'dim02_', 'fs')),
    ''.join(('javi', 'elillo')),
    ''.join(('C', 'S', 'F', '-', 'Studio')),
)
DISALLOWED_RE = re.compile('|'.join(_DISALLOWED_FRAGMENTS), re.IGNORECASE)

_MARKER_TOKENS = (
    ''.join(('T', 'O', 'D', 'O')),
    ''.join(('F', 'I', 'X', 'M', 'E')),
    ''.join(('H', 'A', 'C', 'K')),
    ''.join(('X', 'X', 'X')),
)
WORKFLOW_MARKER_RE = re.compile(
    r'\b(?:' + '|'.join(_MARKER_TOKENS) + r')\b'
    r'|\b(?:' + ''.join(('Wa', 've')) + '|' + ''.join(('Pha', 'se')) + '|' + ''.join(('Rou', 'nd')) + r')\s+\d+\b'
    r'|(?<![A-Fa-f0-9&])#[1-9]\d{1,4}(?![A-Fa-f0-9])',
    re.IGNORECASE,
)

# Matches ordinal heading prefixes and numbered step markers inside comments.
NUMBERED_COMMENT_RE = re.compile(
    r'^\s*\d{1,2}(?:\.(?!\d)|\))\s+[A-Za-z]'
    r'|\b[Ss]tep\s+\d+(?:\s*[:.\-\)]|\b)'
)

CONVERSATIONAL_COMMENT_RE = re.compile(
    r'\b(?:note\s+to\s+self|oops|hmm+)\b|\b(?:wait|actually)\.\.\.',
    re.IGNORECASE,
)

SPANISH_DIACRITICS_RE = re.compile(r'[\u00e1\u00e9\u00ed\u00f3\u00fa\u00c1\u00c9\u00cd\u00d3\u00da\u00f1\u00d1\u00a1\u00bf]')

# Technical terms where a matching word + number is domain-specific rather than workflow tracking.
ALLOWED_TECH_COMMENT_RE = re.compile(
    r'\b(?:sine|square|saw|triangle|pcm|adpcm|riff|audio)\s+wave\s+\d+\b'
    r'|\bround\s+(?:0|1|2)\s+(?:key|hash|sha|crc|half|up|down|to)\b',
    re.IGNORECASE,
)


def to_rel(path):
    return os.path.relpath(path, COMPONENT_DIR).replace('\\', '/')


def load_build_module():
    spec = importlib.util.spec_from_file_location('ame_build_module', BUILD_PY)
    if spec is None or spec.loader is None:
        raise RuntimeError(f'Unable to load build script: {BUILD_PY}')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def read_checked_utf8_lf(path, rel, issues):
    if not os.path.isfile(path):
        issues.append(f'{rel}:1: missing file')
        return None
    with open(path, 'rb') as f:
        raw = f.read()
    if raw.startswith(b'\xef\xbb\xbf'):
        issues.append(f'{rel}:1: UTF-8 BOM detected (expected UTF-8 without BOM)')
        raw = raw[3:]
    crlf_count = raw.count(b'\r\n')
    if crlf_count:
        first_line = raw[:raw.index(b'\r\n')].count(b'\n') + 1
        issues.append(f'{rel}:{first_line}: CRLF line endings detected ({crlf_count} line(s); expected LF)')
    elif b'\r' in raw:
        first_line = raw[:raw.index(b'\r')].count(b'\n') + 1
        issues.append(f'{rel}:{first_line}: stray CR byte detected (expected LF)')
    try:
        return raw.decode('utf-8')
    except UnicodeDecodeError as exc:
        issues.append(f'{rel}:1: invalid UTF-8 byte sequence ({exc})')
        return None


def iter_files(root_dir, extensions):
    if not os.path.isdir(root_dir):
        return
    for dirpath, dirnames, filenames in os.walk(root_dir):
        dirnames.sort()
        for fn in sorted(filenames):
            if fn.endswith(extensions):
                yield os.path.join(dirpath, fn)


def lex_css(source, rel):
    """Lex CSS source, returning (balance_errors, comments) with (start_line, text)."""
    n = len(source)
    i = 0
    line = 1
    stack = []
    errors = []
    comments = []

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ''

        if ch == '\n':
            line += 1
            i += 1
            continue

        if ch == '/' and nxt == '*':
            start_line = line
            j = source.find('*/', i + 2)
            if j == -1:
                errors.append(f'{rel}:{start_line}: unterminated CSS block comment')
                break
            blk = source[i:j + 2]
            comments.append((start_line, blk))
            line += blk.count('\n')
            i = j + 2
            continue

        if ch in ("'", '"'):
            quote = ch
            start_line = line
            i += 1
            while i < n:
                c = source[i]
                if c == '\\':
                    if i + 1 < n and source[i + 1] == '\n':
                        line += 1
                    i += 2
                    continue
                if c == '\n':
                    errors.append(f'{rel}:{start_line}: unterminated CSS string literal')
                    line += 1
                    i += 1
                    break
                if c == quote:
                    i += 1
                    break
                i += 1
            else:
                errors.append(f'{rel}:{start_line}: EOF inside CSS string literal')
            continue

        if ch in '{([':
            stack.append((ch, line))
            i += 1
            continue

        if ch in '})]':
            expected = {'}': '{', ')': '(', ']': '['}[ch]
            if not stack:
                errors.append(f'{rel}:{line}: unexpected closing {ch!r}')
            else:
                top_ch, top_line = stack.pop()
                if top_ch != expected:
                    errors.append(
                        f'{rel}:{line}: mismatched {ch!r} for {top_ch!r} opened at line {top_line}'
                    )
            i += 1
            continue

        i += 1

    for top_ch, top_line in stack:
        errors.append(f'{rel}:{top_line}: unclosed {top_ch!r}')

    return errors, comments


def lex_js(source, rel):
    """Lexer-aware JS scanner handling comments, strings, nested templates, and regexes.

    Returns dict with keys:
      errors: list[str]
      comments: list[(line, text)]
      code_mask: str (comments/strings/regexes replaced with spaces preserving newlines)
      top_decls: list[(name, line)]
      bare_module_lines: list[(line, snippet)]
      local_storage_lines: list[int]
    """
    n = len(source)
    i = 0
    line = 1
    stack = []  # tuples of (open_ch, open_line, kind, meta)
    errors = []
    comments = []
    comment_spans = []
    code_chunks = []
    tokens_at_depth0 = []
    local_storage_lines = []
    last_sig = None  # ('open'|'close'|'ident'|'num'|'str'|'punct', value)
    pending_cond_kw = False

    def emit_masked(text):
        if '\n' in text:
            code_chunks.append(''.join('\n' if c == '\n' else ' ' for c in text))
        else:
            code_chunks.append(' ' * len(text))

    def can_start_regex():
        if last_sig is None:
            return True
        kind, val = last_sig
        if kind == 'open':
            return True
        if kind == 'punct':
            return val not in ('++', '--')
        if kind == 'ident':
            return val in JS_REGEX_PREV_KEYWORDS
        if kind == 'close':
            return val in ('cond_)', 'stmt_}')
        return False

    def scan_template_body(start_pos, start_line):
        pos = start_pos
        ln = start_line
        buf_start = start_pos
        while pos < n:
            c = source[pos]
            if c == '\\':
                if pos + 1 < n and source[pos + 1] == '\n':
                    ln += 1
                pos += 2
                continue
            if c == '\n':
                ln += 1
                pos += 1
                continue
            if c == '$' and pos + 1 < n and source[pos + 1] == '{':
                emit_masked(source[buf_start:pos + 2])
                stack.append(('{', ln, 'tpl', None))
                return pos + 2, ln, 'expr'
            if c == '`':
                emit_masked(source[buf_start:pos + 1])
                return pos + 1, ln, 'end'
            pos += 1
        emit_masked(source[buf_start:n])
        errors.append(f'{rel}:{start_line}: unterminated template literal')
        return n, ln, 'eof'

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ''

        if ch == '\n':
            code_chunks.append('\n')
            line += 1
            i += 1
            continue

        if ch in ' \t\r':
            code_chunks.append(ch)
            i += 1
            continue

        if ch == '/' and nxt == '/':
            start_line = line
            j = source.find('\n', i + 2)
            if j == -1:
                j = n
            text = source[i:j]
            comments.append((start_line, text))
            comment_spans.append((i, j))
            emit_masked(text)
            i = j
            continue

        if ch == '/' and nxt == '*':
            start_line = line
            j = source.find('*/', i + 2)
            if j == -1:
                errors.append(f'{rel}:{start_line}: unterminated block comment')
                comment_spans.append((i, n))
                emit_masked(source[i:n])
                break
            blk = source[i:j + 2]
            comments.append((start_line, blk))
            comment_spans.append((i, j + 2))
            emit_masked(blk)
            line += blk.count('\n')
            i = j + 2
            continue

        if ch in ("'", '"'):
            quote = ch
            start_line = line
            start_pos = i
            i += 1
            while i < n:
                c = source[i]
                if c == '\\':
                    if i + 1 < n and source[i + 1] == '\n':
                        line += 1
                    i += 2
                    continue
                if c == '\n':
                    errors.append(f'{rel}:{start_line}: unterminated string literal')
                    break
                if c == quote:
                    i += 1
                    break
                i += 1
            else:
                errors.append(f'{rel}:{start_line}: EOF inside string literal')
            emit_masked(source[start_pos:i])
            if not stack:
                tokens_at_depth0.append(('str', quote, start_line))
            last_sig = ('str', quote)
            pending_cond_kw = False
            continue

        if ch == '`':
            start_line = line
            code_chunks.append(' ')
            i, line, outcome = scan_template_body(i + 1, start_line)
            if outcome == 'expr':
                last_sig = ('open', '{')
            else:
                if not stack:
                    tokens_at_depth0.append(('str', '`', start_line))
                last_sig = ('str', '`')
            pending_cond_kw = False
            continue

        if ch == '/' and can_start_regex():
            start_line = line
            start_pos = i
            i += 1
            in_class = False
            while i < n:
                c = source[i]
                if c == '\\':
                    if i + 1 < n and source[i + 1] == '\n':
                        errors.append(f'{rel}:{start_line}: newline escape inside regex literal')
                        break
                    i += 2
                    continue
                if c == '[':
                    in_class = True
                    i += 1
                    continue
                if c == ']':
                    in_class = False
                    i += 1
                    continue
                if c == '\n':
                    errors.append(f'{rel}:{start_line}: unterminated regex literal')
                    break
                if c == '/' and not in_class:
                    i += 1
                    while i < n and source[i].isalpha():
                        i += 1
                    break
                i += 1
            emit_masked(source[start_pos:i])
            if not stack:
                tokens_at_depth0.append(('str', '/', start_line))
            last_sig = ('str', '/')
            pending_cond_kw = False
            continue

        if ch in '([{':
            if not stack:
                tokens_at_depth0.append(('open', ch, line))
            meta = 'cond' if (ch == '(' and pending_cond_kw) else None
            stack.append((ch, line, 'code', meta))
            code_chunks.append(ch)
            last_sig = ('open', ch)
            pending_cond_kw = False
            i += 1
            continue

        if ch in ')]}':
            expected = {')': '(', ']': '[', '}': '{'}[ch]
            if not stack:
                errors.append(f'{rel}:{line}: unexpected closing {ch!r}')
                code_chunks.append(ch)
                last_sig = ('close', ch)
                i += 1
                continue
            top_ch, top_line, top_kind, top_meta = stack.pop()
            if top_ch != expected:
                errors.append(
                    f'{rel}:{line}: mismatched {ch!r} for {top_ch!r} opened at line {top_line}'
                )
            if ch == '}' and top_kind == 'tpl':
                code_chunks.append(' ')
                i, line, outcome = scan_template_body(i + 1, line)
                if outcome == 'expr':
                    last_sig = ('open', '{')
                else:
                    last_sig = ('str', '`')
                pending_cond_kw = False
                continue
            code_chunks.append(ch)
            if not stack:
                tokens_at_depth0.append(('close', ch, line))
            if ch == ')' and top_meta == 'cond':
                last_sig = ('close', 'cond_)')
            elif ch == '}':
                last_sig = ('close', 'stmt_}')
            else:
                last_sig = ('close', ch)
            pending_cond_kw = False
            i += 1
            continue

        if ch.isalpha() or ch in '_$':
            j = i + 1
            while j < n and (source[j].isalnum() or source[j] in '_$'):
                j += 1
            word = source[i:j]
            code_chunks.append(word)
            if word == 'localStorage':
                local_storage_lines.append(line)
            if not stack:
                tokens_at_depth0.append(('ident', word, line))
            is_member = last_sig == ('punct', '.')
            pending_cond_kw = (not is_member) and (word in JS_CONDITION_KEYWORDS)
            last_sig = ('ident', word)
            i = j
            continue

        if ch.isdigit():
            j = i + 1
            while j < n and (source[j].isalnum() or source[j] in '._'):
                j += 1
            num = source[i:j]
            code_chunks.append(num)
            if not stack:
                tokens_at_depth0.append(('num', num, line))
            last_sig = ('num', num)
            pending_cond_kw = False
            i = j
            continue

        two = source[i:i + 2]
        if two in ('++', '--', '=>', '?.', '??', '&&', '||', '==', '!=', '<=', '>=', '**'):
            code_chunks.append(two)
            if not stack:
                tokens_at_depth0.append(('punct', two, line))
            last_sig = ('punct', two)
            pending_cond_kw = False
            i += 2
            continue

        code_chunks.append(ch)
        if not stack:
            tokens_at_depth0.append(('punct', ch, line))
        last_sig = ('punct', ch)
        pending_cond_kw = False
        i += 1

    for top_ch, top_line, _, _ in stack:
        errors.append(f'{rel}:{top_line}: unclosed {top_ch!r}')

    top_decls = _extract_depth0_decls(tokens_at_depth0)
    code_mask = ''.join(code_chunks)
    bare_module_lines = _find_bare_module_lines(code_mask, source)

    return {
        'errors': errors,
        'comments': comments,
        'comment_spans': comment_spans,
        'code_mask': code_mask,
        'top_decls': top_decls,
        'bare_module_lines': bare_module_lines,
        'local_storage_lines': local_storage_lines,
    }


def _extract_depth0_decls(tokens):
    """Extract top-level identifier declarations from depth-0 JS tokens."""
    decls = []
    m = len(tokens)
    k = 0
    while k < m:
        kind, val, ln = tokens[k]
        if kind != 'ident':
            k += 1
            continue

        prev_is_dot = k > 0 and tokens[k - 1][:2] == ('punct', '.')
        if prev_is_dot:
            k += 1
            continue

        if val == 'export':
            k += 1
            continue

        if val == 'async' and k + 1 < m and tokens[k + 1][:2] == ('ident', 'function'):
            k += 1
            val = 'function'

        if val == 'function':
            prev_tok = tokens[k - 1][:2] if k > 0 else None
            if prev_tok in (('punct', '='), ('punct', ':'), ('punct', ','), ('punct', '?'), ('open', '(')):
                k += 1
                continue
            j = k + 1
            if j < m and tokens[j][:2] == ('punct', '*'):
                j += 1
            if j < m and tokens[j][0] == 'ident':
                decls.append((tokens[j][1], tokens[j][2]))
                k = j + 1
                continue

        if val == 'class':
            if k + 1 < m and tokens[k + 1][0] == 'ident':
                decls.append((tokens[k + 1][1], tokens[k + 1][2]))
                k += 2
                continue

        if val in ('const', 'let', 'var'):
            j = k + 1
            if j < m and tokens[j][0] == 'ident':
                decls.append((tokens[j][1], tokens[j][2]))
                k = j + 1
                continue

        k += 1
    return decls


def _find_bare_module_lines(code_mask, raw_source):
    """Detect remaining top-level import/export keywords after module stripping."""
    hits = []
    mask_lines = code_mask.splitlines()
    raw_lines = raw_source.splitlines()
    pat = re.compile(r'^\s*(?:import(?!\s*\()|export)\b')
    for idx, ml in enumerate(mask_lines):
        if pat.match(ml):
            snippet = raw_lines[idx].strip() if idx < len(raw_lines) else ml.strip()
            hits.append((idx + 1, snippet[:100]))
    return hits


def lex_rust_comments(source):
    """Extract real Rust comments and produce a comment-masked source preserving lines.

    Handles raw strings (r#\"...\"#), raw byte strings (br#\"...\"#), byte/normal strings,
    char literals (distinct from lifetimes like 'a / 'static / '_), line comments (//, ///, //!),
    and nested block comments (/* /* ... */ */).
    """
    n = len(source)
    i = 0
    line = 1
    comments = []
    masked = []

    def push_blank(text):
        if '\n' in text:
            masked.append(''.join('\n' if c == '\n' else ' ' for c in text))
        else:
            masked.append(' ' * len(text))

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ''

        if ch == '\n':
            masked.append('\n')
            line += 1
            i += 1
            continue

        # Line comments (//, ///, //!)
        if ch == '/' and nxt == '/':
            start_line = line
            j = source.find('\n', i + 2)
            if j == -1:
                j = n
            text = source[i:j]
            comments.append((start_line, text))
            push_blank(text)
            i = j
            continue

        # Nested Rust block comments (/* ... */)
        if ch == '/' and nxt == '*':
            start_line = line
            start_pos = i
            depth = 1
            i += 2
            while i < n and depth > 0:
                if source[i] == '\n':
                    line += 1
                    i += 1
                elif source[i] == '/' and i + 1 < n and source[i + 1] == '*':
                    depth += 1
                    i += 2
                elif source[i] == '*' and i + 1 < n and source[i + 1] == '/':
                    depth -= 1
                    i += 2
                else:
                    i += 1
            blk = source[start_pos:i]
            comments.append((start_line, blk))
            push_blank(blk)
            continue

        # Raw strings: r"...", r#"..."#, br"...", br#"..."#, cr"...", cr#"..."#
        raw_start = None
        if ch == 'r' and (i == 0 or not (source[i - 1].isalnum() or source[i - 1] == '_')):
            raw_start = i + 1
        elif ch in ('b', 'c') and nxt == 'r' and (i == 0 or not (source[i - 1].isalnum() or source[i - 1] == '_')):
            raw_start = i + 2
        if raw_start is not None:
            j = raw_start
            while j < n and source[j] == '#':
                j += 1
            hashes = j - raw_start
            if j < n and source[j] == '"':
                end_delim = '"' + ('#' * hashes)
                end_pos = source.find(end_delim, j + 1)
                if end_pos == -1:
                    chunk = source[i:n]
                    masked.append(chunk)
                    line += chunk.count('\n')
                    break
                end_pos += len(end_delim)
                chunk = source[i:end_pos]
                masked.append(chunk)
                line += chunk.count('\n')
                i = end_pos
                continue

        # Standard / byte / C string literals
        if ch == '"' or (ch in ('b', 'c') and nxt == '"' and (i == 0 or not (source[i - 1].isalnum() or source[i - 1] == '_'))):
            start_pos = i
            i += 2 if ch in ('b', 'c') else 1
            while i < n:
                c = source[i]
                if c == '\\':
                    if i + 1 < n and source[i + 1] == '\n':
                        line += 1
                    i += 2
                    continue
                if c == '\n':
                    line += 1
                if c == '"':
                    i += 1
                    break
                i += 1
            masked.append(source[start_pos:i])
            continue

        # Char or byte char literals without confusing lifetimes ('a, 'static, '_)
        if ch == "'" or (ch == 'b' and nxt == "'" and (i == 0 or not (source[i - 1].isalnum() or source[i - 1] == '_'))):
            qpos = i + 1 if ch == 'b' else i
            if qpos + 1 < n and source[qpos + 1] == '\\':
                end_q = qpos + 2
                while end_q < n and source[end_q] != "'" and source[end_q] != '\n' and (end_q - qpos) <= 12:
                    end_q += 1
                if end_q < n and source[end_q] == "'":
                    masked.append(source[i:end_q + 1])
                    i = end_q + 1
                    continue
            elif qpos + 2 < n and source[qpos + 1] != '\n' and source[qpos + 2] == "'":
                masked.append(source[i:qpos + 3])
                i = qpos + 3
                continue

        masked.append(ch)
        i += 1

    return comments, ''.join(masked)


class _HtmlCommentCollector(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.comments = []

    def handle_comment(self, data):
        line, _ = self.getpos()
        self.comments.append((line, data))


def lex_html_comments(source):
    collector = _HtmlCommentCollector()
    collector.feed(source)
    collector.close()
    return collector.comments


def lex_python_comments(source, rel):
    comments = []
    try:
        reader = io.StringIO(source).readline
        for tok in tokenize.generate_tokens(reader):
            if tok.type == tokenize.COMMENT:
                comments.append((tok.start[0], tok.string))
    except (tokenize.TokenError, IndentationError) as exc:
        comments.append((1, f'# tokenizer warning in {rel}: {exc}'))
    return comments


def _clean_comment_line(raw_line, style):
    s = raw_line.strip()
    if style == 'slash':
        s = re.sub(r'^/(?:/[!/]?|\*[!*]?)\s*', '', s)
        s = re.sub(r'\s*\*/$', '', s)
        s = re.sub(r'^\*+\s?', '', s)
    elif style == 'css':
        s = re.sub(r'^/\*+\s*', '', s)
        s = re.sub(r'\s*\*+/$', '', s)
        s = re.sub(r'^\*+\s?', '', s)
    elif style == 'hash':
        s = re.sub(r'^#+\s*', '', s)
    elif style == 'html':
        s = re.sub(r'^<!--\s*', '', s)
        s = re.sub(r'\s*-->$', '', s)
    return s.strip()


def inspect_comment_block(rel, start_line, text, style, issues):
    lines = text.splitlines()
    for offset, raw_line in enumerate(lines):
        ln = start_line + offset
        body = _clean_comment_line(raw_line, style)
        if not body:
            continue
        # Skip purely decorative banner separator lines (==== / ---- / ****)
        if re.fullmatch(r'[=\-_*~#./\\|]+', body):
            continue

        if NUMBERED_COMMENT_RE.search(body):
            issues.append(f'{rel}:{ln}: numbered comment/step -> {body[:90]!r}')
            continue

        if SPANISH_DIACRITICS_RE.search(body):
            issues.append(f'{rel}:{ln}: non-English Spanish diacritic in comment -> {body[:90]!r}')
            continue

        if CONVERSATIONAL_COMMENT_RE.search(body):
            issues.append(f'{rel}:{ln}: conversational comment phrasing -> {body[:90]!r}')
            continue

        cleaned_for_wf = ALLOWED_TECH_COMMENT_RE.sub('', body)
        m = WORKFLOW_MARKER_RE.search(cleaned_for_wf)
        if m:
            issues.append(f'{rel}:{ln}: workflow marker {m.group(0)!r} -> {body[:90]!r}')


def check_bundle_and_symbols(build_mod):
    issues = []
    css_comments = {}
    js_comments = {}
    js_sources = {}
    local_storage_issues = []

    css_order = list(getattr(build_mod, 'CSS_ORDER', []))
    js_order = list(getattr(build_mod, 'JS_ORDER', []))
    strip_fn = getattr(build_mod, 'strip_es_module_syntax')

    if not css_order:
        issues.append('build.py:1: CSS_ORDER is empty')
    if not js_order:
        issues.append('build.py:1: JS_ORDER is empty')

    for css_rel in css_order:
        rel = css_rel.replace('\\', '/')
        full = os.path.join(COMPONENT_DIR, rel.replace('/', os.sep))
        src = read_checked_utf8_lf(full, rel, issues)
        if src is None:
            continue
        errs, comments = lex_css(src, rel)
        issues.extend(errs)
        css_comments[rel] = comments

    seen_symbols = {}
    for mod in js_order:
        rel = 'js/' + mod.replace('\\', '/')
        full = os.path.join(JS_DIR, mod.replace('/', os.sep))
        src = read_checked_utf8_lf(full, rel, issues)
        if src is None:
            continue
        js_sources[rel] = src

        raw_info = lex_js(src, rel)
        issues.extend(raw_info['errors'])
        if not rel.startswith('js/i18n/'):
            js_comments[rel] = raw_info['comments']
        for ln in raw_info['local_storage_lines']:
            local_storage_issues.append(f'{rel}:{ln}: forbidden localStorage reference')

        stripped = strip_fn(src)
        str_info = lex_js(stripped, f'{rel} [stripped]')
        issues.extend(str_info['errors'])
        for ln, snippet in str_info['bare_module_lines']:
            issues.append(f'{rel}:{ln}: leftover module statement after strip -> {snippet!r}')

        for sym, ln in str_info['top_decls']:
            if sym in seen_symbols:
                prev_rel, prev_ln = seen_symbols[sym]
                issues.append(
                    f'{rel}:{ln}: duplicate top-level JS symbol {sym!r} '
                    f'(first declared at {prev_rel}:{prev_ln})'
                )
            else:
                seen_symbols[sym] = (rel, ln)

    # Also scan any JS files under js/ outside JS_ORDER for localStorage
    for fp in iter_files(JS_DIR, ('.js',)):
        rel = to_rel(fp)
        if rel in js_sources:
            continue
        src = read_checked_utf8_lf(fp, rel, issues)
        if src is None:
            continue
        info = lex_js(src, rel)
        for ln in info['local_storage_lines']:
            local_storage_issues.append(f'{rel}:{ln}: forbidden localStorage reference')

    stats = {
        'css_count': len(css_order),
        'js_count': len(js_order),
        'unique_js_symbols': len(seen_symbols),
    }
    return issues, local_storage_issues, css_comments, js_comments, stats


def check_ipc_parity():
    issues = []
    defined = {}  # name -> (rel, line)

    cmd_attr_re = re.compile(r'#\[\s*tauri::command(?:\s*\([^)]*\))?\s*\]')
    next_attr_re = re.compile(r'^\s*#\[[\s\S]*?\]\s*')
    fn_sig_re = re.compile(
        r'^\s*pub(?:\s*\([^)]*\))?\s+(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b'
        r'|^\s*(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b'
    )

    for fp in iter_files(RUST_SRC_DIR, ('.rs',)):
        rel = to_rel(fp)
        if rel in SKIP_RUST_REL:
            continue
        with open(fp, 'r', encoding='utf-8') as f:
            src = f.read()
        _, masked = lex_rust_comments(src)
        for m in cmd_attr_re.finditer(masked):
            pos = m.end()
            while True:
                am = next_attr_re.match(masked[pos:])
                if am:
                    pos += am.end()
                else:
                    break
            fm = fn_sig_re.match(masked[pos:])
            ln = masked[:m.start()].count('\n') + 1
            if not fm:
                issues.append(f'{rel}:{ln}: #[tauri::command] not followed by a function signature')
                continue
            name = fm.group(1) or fm.group(2)
            if name in defined:
                prev_rel, prev_ln = defined[name]
                issues.append(
                    f'{rel}:{ln}: duplicate #[tauri::command] {name!r} (also at {prev_rel}:{prev_ln})'
                )
            else:
                defined[name] = (rel, ln)

    registered = {}  # name -> line in main.rs
    if not os.path.isfile(RUST_MAIN_RS):
        issues.append('src-tauri/src/main.rs:1: missing main.rs')
    else:
        with open(RUST_MAIN_RS, 'r', encoding='utf-8') as f:
            main_src = f.read()
        _, main_masked = lex_rust_comments(main_src)
        gm = re.search(r'generate_handler!\s*\[', main_masked)
        if not gm:
            issues.append('src-tauri/src/main.rs:1: generate_handler![...] block not found')
        else:
            start = gm.end()
            depth = 1
            idx = start
            while idx < len(main_masked) and depth > 0:
                if main_masked[idx] == '[':
                    depth += 1
                elif main_masked[idx] == ']':
                    depth -= 1
                idx += 1
            block = main_masked[start:idx - 1]
            base_line = main_masked[:start].count('\n') + 1
            for item_m in re.finditer(r'([A-Za-z_][A-Za-z0-9_:]*)', block):
                path_expr = item_m.group(1)
                cmd_name = path_expr.split('::')[-1]
                ln = base_line + block[:item_m.start()].count('\n')
                if cmd_name in registered:
                    issues.append(
                        f'src-tauri/src/main.rs:{ln}: duplicate handler entry {cmd_name!r} '
                        f'(also at line {registered[cmd_name]})'
                    )
                else:
                    registered[cmd_name] = ln

    bridged = {}  # name -> first line in native_bridge.js
    if not os.path.isfile(NATIVE_BRIDGE_JS):
        issues.append('js/core/native_bridge.js:1: missing native_bridge.js')
    else:
        with open(NATIVE_BRIDGE_JS, 'r', encoding='utf-8') as f:
            nb_src = f.read()
        # Strip JS comments while keeping string literals intact for command extraction.
        nb_no_comments = _strip_js_comments_keep_strings(nb_src)
        inv_re = re.compile(
            r'\b(?:_bridgeInvoke|invokeBinary|core\.invoke)\s*\(\s*[\'"]([a-z][a-z0-9_]*)[\'"]'
        )
        for im in inv_re.finditer(nb_no_comments):
            cmd_name = im.group(1)
            ln = nb_no_comments[:im.start()].count('\n') + 1
            bridged.setdefault(cmd_name, ln)

    def_set = set(defined.keys())
    reg_set = set(registered.keys())
    brg_set = set(bridged.keys())

    for name in sorted(def_set - reg_set):
        rel, ln = defined[name]
        issues.append(f'{rel}:{ln}: #[tauri::command] {name!r} is not registered in generate_handler![]')
    for name in sorted(reg_set - def_set):
        ln = registered[name]
        issues.append(f'src-tauri/src/main.rs:{ln}: registered handler {name!r} has no #[tauri::command]')
    for name in sorted(reg_set - brg_set):
        ln = registered[name]
        issues.append(f'src-tauri/src/main.rs:{ln}: IPC command {name!r} is missing from native_bridge.js')
    for name in sorted(brg_set - reg_set):
        ln = bridged[name]
        issues.append(f'js/core/native_bridge.js:{ln}: bridged command {name!r} is not registered in main.rs')

    stats = {
        'defined': len(def_set),
        'registered': len(reg_set),
        'bridged': len(brg_set),
    }
    return issues, stats


def _strip_js_comments_keep_strings(source):
    spans = lex_js(source, 'native_bridge.js')['comment_spans']
    if not spans:
        return source
    out = []
    pos = 0
    for start, end in spans:
        out.append(source[pos:start])
        blk = source[start:end]
        out.append(''.join('\n' if c == '\n' else ' ' for c in blk))
        pos = end
    out.append(source[pos:])
    return ''.join(out)


def check_cleanliness(include_scripts=False):
    issues = []
    scanned = 0
    targets = []
    for fp in iter_files(RUST_SRC_DIR, ('.rs',)):
        if to_rel(fp) not in SKIP_RUST_REL:
            targets.append(fp)
    targets.extend(iter_files(JS_DIR, ('.js',)))
    targets.extend(iter_files(CSS_DIR, ('.css',)))
    for single in (HTML_FILE, BUILD_PY):
        if os.path.isfile(single):
            targets.append(single)
    if include_scripts:
        for fp in iter_files(SCRIPTS_DIR, ('.py',)):
            if to_rel(fp) != SELF_REL_PATH:
                targets.append(fp)

    for fp in targets:
        rel = to_rel(fp)
        scanned += 1
        with open(fp, 'r', encoding='utf-8', errors='replace') as f:
            for ln, line_text in enumerate(f, 1):
                for m in DISALLOWED_RE.finditer(line_text):
                    # Preserve the binary local database file signature constant.
                    if rel == 'src-tauri/src/mix/lmd.rs' and 'LMD_HEADER_SIGNATURE' in line_text:
                        continue
                    issues.append(
                        f'{rel}:{ln}: disallowed reference {m.group(0)!r} -> {line_text.strip()[:90]!r}'
                    )
    return issues, scanned


def check_comment_hygiene(css_comments, js_comments, include_scripts=False):
    issues = []
    encoding_issues = []
    files_checked = 0

    # Rust sources (excluding generated static database)
    for fp in iter_files(RUST_SRC_DIR, ('.rs',)):
        rel = to_rel(fp)
        if rel in SKIP_RUST_REL:
            continue
        src = read_checked_utf8_lf(fp, rel, encoding_issues)
        if src is None:
            continue
        files_checked += 1
        comments, _ = lex_rust_comments(src)
        for ln, text in comments:
            inspect_comment_block(rel, ln, text, 'slash', issues)

    # JS sources (excluding locale dictionaries)
    for fp in iter_files(JS_DIR, ('.js',)):
        rel = to_rel(fp)
        if rel.startswith('js/i18n/'):
            continue
        files_checked += 1
        comments = js_comments.get(rel)
        if comments is None:
            src = read_checked_utf8_lf(fp, rel, encoding_issues)
            if src is None:
                continue
            comments = lex_js(src, rel)['comments']
        for ln, text in comments:
            inspect_comment_block(rel, ln, text, 'slash', issues)

    # CSS sources
    for fp in iter_files(CSS_DIR, ('.css',)):
        rel = to_rel(fp)
        files_checked += 1
        comments = css_comments.get(rel)
        if comments is None:
            src = read_checked_utf8_lf(fp, rel, encoding_issues)
            if src is None:
                continue
            _, comments = lex_css(src, rel)
        for ln, text in comments:
            inspect_comment_block(rel, ln, text, 'css', issues)

    # index.html
    html_src = read_checked_utf8_lf(HTML_FILE, 'index.html', encoding_issues)
    if html_src is not None:
        files_checked += 1
        for ln, text in lex_html_comments(html_src):
            inspect_comment_block('index.html', ln, text, 'html', issues)

    # build.py
    build_src = read_checked_utf8_lf(BUILD_PY, 'build.py', encoding_issues)
    if build_src is not None:
        files_checked += 1
        for ln, text in lex_python_comments(build_src, 'build.py'):
            inspect_comment_block('build.py', ln, text, 'hash', issues)

    if include_scripts:
        for fp in iter_files(SCRIPTS_DIR, ('.py',)):
            rel = to_rel(fp)
            if rel == SELF_REL_PATH:
                continue
            py_src = read_checked_utf8_lf(fp, rel, encoding_issues)
            if py_src is None:
                continue
            files_checked += 1
            for ln, text in lex_python_comments(py_src, rel):
                inspect_comment_block(rel, ln, text, 'hash', issues)

    return issues, encoding_issues, files_checked


def print_section(title, issues, summary_ok, max_issues, verbose):
    if not issues:
        print(f'[OK]   {title}: {summary_ok}')
        return
    print(f'[FAIL] {title}: {len(issues)} issue(s)')
    limit = len(issues) if verbose or max_issues <= 0 else max_issues
    for msg in issues[:limit]:
        print(f'       {msg}')
    remaining = len(issues) - limit
    if remaining > 0:
        print(f'       ... and {remaining} more (use --verbose or --max-issues 0 to show all)')


def main(argv=None):
    parser = argparse.ArgumentParser(
        description='Validate bundle integrity, symbol uniqueness, IPC parity, cleanliness, and comment hygiene.'
    )
    parser.add_argument(
        '--verbose',
        action='store_true',
        help='Print every issue without truncation.',
    )
    parser.add_argument(
        '--max-issues',
        type=int,
        default=30,
        help='Maximum issues displayed per section unless --verbose is set (0 = unlimited).',
    )
    parser.add_argument(
        '--include-scripts',
        action='store_true',
        help='Also scan other Python scripts in Scripts/ for cleanliness and comment hygiene.',
    )
    args = parser.parse_args(argv)

    # Ensure deterministic UTF-8 output on Windows consoles when possible.
    if hasattr(sys.stdout, 'reconfigure'):
        try:
            sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass

    build_mod = load_build_module()

    bundle_issues, ls_issues, css_comments, js_comments, b_stats = check_bundle_and_symbols(build_mod)
    ipc_issues, ipc_stats = check_ipc_parity()
    clean_issues, clean_scanned = check_cleanliness(include_scripts=args.include_scripts)
    comment_issues, extra_enc_issues, comment_files = check_comment_hygiene(
        css_comments,
        js_comments,
        include_scripts=args.include_scripts,
    )
    bundle_issues.extend(extra_enc_issues)

    print_section(
        'Bundle, Encoding & Symbols',
        bundle_issues,
        f"{b_stats['css_count']} CSS + {b_stats['js_count']} JS balanced, "
        f"{b_stats['unique_js_symbols']} unique top-level JS symbols, UTF-8 LF",
        args.max_issues,
        args.verbose,
    )
    print_section(
        'IPC Command Parity',
        ipc_issues,
        f"{ipc_stats['defined']} defined / {ipc_stats['registered']} registered / {ipc_stats['bridged']} bridged",
        args.max_issues,
        args.verbose,
    )
    print_section(
        'localStorage Ban',
        ls_issues,
        '0 localStorage references in js/',
        args.max_issues,
        args.verbose,
    )
    print_section(
        'Source Cleanliness',
        clean_issues,
        f'{clean_scanned} files scanned (sole allowed binary signature constant preserved)',
        args.max_issues,
        args.verbose,
    )
    print_section(
        'Comment Hygiene',
        comment_issues,
        f'{comment_files} files scanned, 0 violations',
        args.max_issues,
        args.verbose,
    )

    total = len(bundle_issues) + len(ipc_issues) + len(ls_issues) + len(clean_issues) + len(comment_issues)
    if total == 0:
        print('[PASS] All code hygiene checks passed.')
        return 0
    print(f'[FAIL] {total} total hygiene issue(s) detected.')
    return 1


if __name__ == '__main__':
    sys.exit(main())
