#!/usr/bin/env python3
"""
gamechanger.py — расчленяет существующий payload.js на:
- code.js: шапка Tampermonkey + DEV_BRIDGE + загрузчик/вызов payload.js
- payload.js: основная логика (без дублирования DEV_BRIDGE)

Перед записью делает бэкап в logs/backup_<ts>/.
"""

from __future__ import annotations

import argparse
import datetime as dt
import re
import shutil
from pathlib import Path

try:
    from bs4 import BeautifulSoup  # noqa: F401
    HAS_BS4 = True
except ImportError:
    HAS_BS4 = False


BRIDGE_START = "/* === DEV_BRIDGE_INJECTED === */"
BRIDGE_END = "/* === END_DEV_BRIDGE === */"


def extract_between(text: str, start: str, end: str) -> tuple[str, str]:
    i = text.find(start)
    j = text.find(end)
    if i == -1 or j == -1 or j <= i:
        raise ValueError(f"Не найдены маркеры {start!r} .. {end!r}")
    end_pos = j + len(end)
    block = text[i:end_pos]
    remainder = text[:i] + text[end_pos:]
    return block, remainder


def split_userscript(src_text: str) -> tuple[str, str]:
    header_match = re.search(
        r"(// ==UserScript==.*?// ==/UserScript==\s*)",
        src_text,
        flags=re.DOTALL,
    )
    header = header_match.group(1) if header_match else ""
    body = src_text[header_match.end():] if header_match else src_text

    bridge_block, body_without_bridge = extract_between(body, BRIDGE_START, BRIDGE_END)

    # Убираем пустые строки, оставшиеся после вырезания моста
    body_without_bridge = re.sub(r"\n{3,}", "\n\n", body_without_bridge)

    # В code.js оставляем шапку, мост и вызов payload.js с сервера
    loader_call = """
    function loadPayload(code) {
        if (!code) return;
        const runner = new Function('DEV_SERVER', 'devSend', code);
        runner(DEV_SERVER, devSend);
    }

    GM_xmlhttpRequest({
        method: 'GET',
        url: `http://${DEV_SERVER}/code`,
        onload: (r) => {
            if (r.status === 200 && r.responseText) loadPayload(r.responseText);
        }
    });
"""
    code_js = (
        f"{header}(function() {{\n"
        f"    'use strict';\n\n"
        f"    {bridge_block.strip()}\n"
        f"{loader_call}\n"
        f"}})();\n"
    )

    # В payload.js оставляем логику без шапки и без DEV_BRIDGE
    # Если внутри есть вызов devSend('hanzi_telemetry', ...), оставляем как есть
    payload_js = body_without_bridge.strip() + "\n"
    return code_js, payload_js


def main() -> None:
    parser = argparse.ArgumentParser(description="Разбор и перераспределение payload.js / code.js")
    parser.add_argument("--dir", type=Path, default=Path("."), help="Каталог проекта")
    parser.add_argument("--dry-run", action="store_true", help="Только показать размеры кусков")
    args = parser.parse_args()

    root = args.dir.resolve()
    payload_path = root / "payload.js"
    code_path = root / "code.js"

    if not payload_path.exists():
        raise SystemExit(f"Не найден {payload_path}")

    src_text = payload_path.read_text(encoding="utf-8")
    code_js, payload_js = split_userscript(src_text)

    if args.dry_run:
        print(f"bs4={HAS_BS4} code.js={len(code_js)}B payload.js={len(payload_js)}B")
        return

    ts = dt.datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_dir = root / "logs" / f"backup_{ts}"
    backup_dir.mkdir(parents=True, exist_ok=True)

    for p in (code_path, payload_path):
        if p.exists():
            shutil.copy2(p, backup_dir / p.name)

    code_path.write_text(code_js, encoding="utf-8")
    payload_path.write_text(payload_js, encoding="utf-8")
    print(f"OK: backup={backup_dir} code.js={len(code_js)}B payload.js={len(payload_js)}B")


if __name__ == "__main__":
    main()
