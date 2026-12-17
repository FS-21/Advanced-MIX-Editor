"""
HTML Structure Validator for Advanced MIX Editor (FS-21)
Uses only Python's standard library (html.parser).
Validates balanced tags, nesting hierarchy, and duplicate element IDs.
"""

import os
import re
import sys
from html.parser import HTMLParser

COMPONENT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_HTML = os.path.join(COMPONENT_DIR, 'index.html')

VOID_ELEMENTS = frozenset([
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr',
])

SVG_ELEMENTS = frozenset([
    'circle', 'ellipse', 'line', 'path', 'polygon', 'polyline',
    'rect', 'use', 'stop', 'clippath', 'defs', 'g',
    'lineargradient', 'radialgradient', 'symbol', 'text', 'tspan',
])

OPTIONAL_CLOSE = frozenset([
    'li', 'dt', 'dd', 'p', 'option', 'thead', 'tbody', 'tfoot',
    'tr', 'th', 'td', 'optgroup', 'colgroup',
])


class HTMLStructureValidator(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tag_stack = []
        self.issues = []
        self.ids_seen = {}
        self._in_svg = 0

    def _pos(self):
        line, _ = self.getpos()
        return line

    def _add_issue(self, line, severity, message):
        self.issues.append({
            'line': line,
            'severity': severity,
            'message': message,
        })

    def _check_id(self, line, attrs_dict):
        elem_id = attrs_dict.get('id')
        if elem_id:
            if elem_id in self.ids_seen:
                self._add_issue(
                    line,
                    'ERROR',
                    f'Duplicate id="{elem_id}" (first defined at line {self.ids_seen[elem_id]})',
                )
            else:
                self.ids_seen[elem_id] = line

    def _check_external(self, line, tag, attrs):
        for attr_name, attr_val in attrs:
            if not attr_val:
                continue
            attr_name = attr_name.lower()
            if attr_name in ('src', 'href') and re.match(r'^(https?:)?//', attr_val.strip(), re.I):
                if tag == 'a' and attr_name == 'href':
                    continue
                self._add_issue(
                    line,
                    'WARN',
                    f'External reference in <{tag} {attr_name}="{attr_val}"> (desktop app should be 100% offline)',
                )

    def handle_starttag(self, tag, attrs):
        tag = tag.lower()
        line = self._pos()
        attrs_dict = dict(attrs)
        if tag == 'svg':
            self._in_svg += 1
        self._check_id(line, attrs_dict)
        self._check_external(line, tag, attrs)
        if tag in VOID_ELEMENTS:
            return
        self.tag_stack.append((tag, line))

    def handle_startendtag(self, tag, attrs):
        tag = tag.lower()
        line = self._pos()
        attrs_dict = dict(attrs)
        self._check_id(line, attrs_dict)
        self._check_external(line, tag, attrs)

    def handle_endtag(self, tag):
        tag = tag.lower()
        line = self._pos()
        if tag == 'svg':
            self._in_svg = max(0, self._in_svg - 1)
        if tag in VOID_ELEMENTS:
            return
        if not self.tag_stack:
            self._add_issue(line, 'ERROR', f'Extra closing </{tag}> with empty tag stack')
            return
        if self.tag_stack[-1][0] == tag:
            self.tag_stack.pop()
            return
        found_idx = None
        for idx in range(len(self.tag_stack) - 1, -1, -1):
            if self.tag_stack[idx][0] == tag:
                found_idx = idx
                break
        if found_idx is not None:
            for uc_tag, uc_line in self.tag_stack[found_idx + 1:]:
                if uc_tag in OPTIONAL_CLOSE:
                    self._add_issue(uc_line, 'WARN', f'<{uc_tag}> (L{uc_line}) implicitly closed by </{tag}> (L{line})')
                elif self._in_svg and uc_tag in SVG_ELEMENTS:
                    pass
                else:
                    self._add_issue(uc_line, 'ERROR', f'Unclosed <{uc_tag}> (L{uc_line}) before </{tag}> (L{line})')
            self.tag_stack = self.tag_stack[:found_idx]
        else:
            top_tag, top_line = self.tag_stack[-1]
            self._add_issue(line, 'ERROR', f'Unexpected </{tag}>; expected </{top_tag}> (opened L{top_line})')

    def finalize(self):
        for tag, line in self.tag_stack:
            if tag in OPTIONAL_CLOSE:
                self._add_issue(line, 'WARN', f'<{tag}> (L{line}) not explicitly closed at EOF')
            elif self._in_svg and tag in SVG_ELEMENTS:
                pass
            else:
                self._add_issue(line, 'ERROR', f'Unclosed <{tag}> (L{line}) at EOF')


def validate_html_file(filepath):
    if not os.path.exists(filepath):
        print(f'[ERROR] HTML file not found: {filepath}')
        return [{'line': 0, 'severity': 'ERROR', 'message': 'File not found'}], []

    with open(filepath, 'r', encoding='utf-8') as f:
        content = f.read()

    validator = HTMLStructureValidator()
    try:
        validator.feed(content)
    except Exception as e:
        print(f'[ERROR] HTML parse failure: {e}')
        return [{'line': 0, 'severity': 'ERROR', 'message': str(e)}], []
    validator.finalize()

    errors = [i for i in validator.issues if i['severity'] == 'ERROR']
    warnings = [i for i in validator.issues if i['severity'] == 'WARN']

    if errors:
        print(f'[FAIL] HTML validation found {len(errors)} error(s) in {os.path.basename(filepath)}:')
        for err in errors:
            print(f'  Line {err["line"]}: {err["message"]}')
    else:
        print(f'[OK] HTML structure valid ({os.path.basename(filepath)}, {len(warnings)} warning(s)).')

    for warn in warnings:
        print(f'  [WARN] Line {warn["line"]}: {warn["message"]}')

    return errors, warnings


if __name__ == '__main__':
    target = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_HTML
    errs, _ = validate_html_file(target)
    sys.exit(1 if errs else 0)
