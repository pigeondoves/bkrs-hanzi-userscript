# Mobile UserScript & Local Telemetry Bridge (PoC)

**Here's the PoC of using a local server and AI framework to debug complex web extensions.**

---

## English

### Overview
This repository demonstrates a practical workflow for building and debugging complex mobile browser extensions (UserScripts) where native DevTools are unavailable or restricted:
1. **Live Telemetry & Hot-Reload Bridge (`server.py` + `code.js` + `payload.js`):** A lightweight FastAPI server streams fresh code to a mobile browser over Wi-Fi, bypasses strict CSP policies via privileged extension XHR, caches assets, and captures real-time JSONL telemetry (frame gaps, touch input latency, DOM mutations, and parser traces) for AI-assisted diagnostics.
2. **Standalone Extension (`release.js`):** A self-contained Tampermonkey script assembled from the debugged modules. When selecting Chinese text on any page, it shows a floating popup with word/sentence segmentation, pinyin, audio pronunciation, and a `Canvas2D` stroke-order trainer powered by HanziWriter.

### Want an English Dictionary Instead of BKRS?
The built-in dictionary parser targets the Chinese-Russian dictionary **BKRS**. If you want to use an English dictionary backend (such as MDBG, CC-CEDICT, or Pleco web), **feel free to fork this repository** and swap `fetchBkrsHtml` / `parseBkrsEntry` in `payload.js` (then slice a new `release.js`).

### Repository Files
- `release.js` — Standalone production UserScript (no local server required).
- `code.js` — Thin Tampermonkey loader that fetches `payload.js` from your dev server.
- `payload.js` — Full extension logic with live telemetry hooks.
- `server.py` — FastAPI proxy, stroke-data cache, clean A/B benchmark page (`/test`), and JSONL logger.
- `run_dev.sh` — Helper script to launch the server and print session logs on exit.

---

## Русский

### О проекте
Репозиторий представляет собой **PoC (Proof of Concept)** связки локального сервера и ИИ-фреймворка для отладки сложных мобильных расширений (UserScript) в условиях отсутствия полноценного десктопного инспектора:
1. **Стенд живой отладки (`server.py` + `code.js` + `payload.js`):** Локальный FastAPI-сервер по Wi-Fi отдаёт свежий код на телефон, обходит строгий CSP сайтов-носителей, кэширует данные и пишет в реальном времени JSONL-логи (просадки FPS, задержки тач-ввода, мутации DOM, ошибки парсинга) для анализа и точечных правок.
2. **Готовое расширение (`release.js`):** Автономный скрипт для Tampermonkey (Android Firefox / Chrome), собранный из отлаженных модулей. По выделению китайского текста открывает карточку с пословным разбором предложений, пиньинем, озвучкой и рукописным тренажёром на `Canvas2D` (HanziWriter).

### Нужен англо-китайский словарь вместо БКРС?
Сейчас парсер настроен на русскоязычный словарь **БКРС** (`bkrs.info`). Если вам нужен перевод на английский язык — **смело форкайте репозиторий** и замените функции `fetchBkrsHtml` и `parseBkrsEntry` под нужный вам словарь.

### Быстрый старт
- **Для использования:** откройте `release.js` (кнопка **Raw**) в мобильном браузере с установленным Tampermonkey и подтвердите установку.
- **Для разработки и диагностики:**
  ```bash
  python3 -m venv venv
  ./venv/bin/pip install -r requirements.txt
  ./run_dev.sh
  ```
