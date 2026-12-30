import asyncio
import json
import os
import socket
from datetime import datetime
from pathlib import Path
from typing import Set

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Request
from fastapi.responses import PlainTextResponse, JSONResponse
from fastapi.middleware.cors import CORSMiddleware
import uvicorn

app = FastAPI()

# Разрешаем запросы с любых доменов (критично для работы из Tampermonkey)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

PAYLOAD_FILE = Path(os.environ.get("DEV_PAYLOAD_FILE", "payload.js"))
LOG_DIR = Path("logs")
LOG_DIR.mkdir(exist_ok=True)

# Файл текущей сессии (каждый запуск сервера создает новый чистый лог для ИИ)
SESSION_ID = datetime.now().strftime("%Y%m%d_%H%M%S")
SESSION_LOG_FILE = LOG_DIR / f"session_{SESSION_ID}.jsonl"

# Активные подключения телефонов
connected_clients: Set[WebSocket] = set()


def write_ai_log(event_type: str, data: dict):
    """Записывает структурированное событие в JSONL для удобного парсинга ИИ."""
    entry = {
        "timestamp": datetime.now().isoformat(),
        "session_id": SESSION_ID,
        "event": event_type,
        **data
    }
    with open(SESSION_LOG_FILE, "a", encoding="utf-8") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")

    # Красивый вывод в терминал Kali
    color = "\033[92m" if event_type == "log" else "\033[91m" if "err" in event_type else "\033[94m"
    reset = "\033[0m"
    print(f"{color}[{datetime.now().strftime('%H:%M:%S')}] [{event_type.upper()}]{reset} {json.dumps(data, ensure_ascii=False)}")


async def watch_payload_file():
    """Следит за изменением payload.js и мгновенно пушит сигнал обновления в телефон."""
    last_mtime = 0.0
    while True:
        try:
            if PAYLOAD_FILE.exists():
                current_mtime = PAYLOAD_FILE.stat().st_mtime
                if last_mtime != 0.0 and current_mtime != last_mtime:
                    code = PAYLOAD_FILE.read_text(encoding="utf-8")
                    write_ai_log("reload_pushed", {"size_bytes": len(code), "clients": len(connected_clients)})
                    
                    # Рассылаем команду всем подключенным телефонам
                    for ws in list(connected_clients):
                        try:
                            await ws.send_json({"action": "reload", "code": code})
                        except Exception:
                            connected_clients.discard(ws)
                last_mtime = current_mtime
        except Exception as e:
            print(f"Watcher error: {e}")
        await asyncio.sleep(0.3)  # Проверка каждые 300мс


@app.on_event("startup")
async def startup_event():
    asyncio.create_task(watch_payload_file())
    SESSION_LOG_FILE.touch(exist_ok=True)
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        local_ip = s.getsockname()[0]
        s.close()
    except Exception:
        local_ip = "127.0.0.1"
    print(f"\033[93m[*] Лог текущей сессии для ИИ: {SESSION_LOG_FILE}\033[0m")
    print(f"\033[96m[*] Проверь с телефона: http://{local_ip}:8000/payload\033[0m")


@app.get("/payload", response_class=PlainTextResponse)
@app.get("/code", response_class=PlainTextResponse)
async def get_code():
    """Эндпоинт для прямой загрузки скрипта (через GM_xmlhttpRequest)."""
    if not PAYLOAD_FILE.exists():
        return "// payload.js is empty"
    return PAYLOAD_FILE.read_text(encoding="utf-8")


@app.get("/hw.js", response_class=PlainTextResponse)
async def get_hw_js():
    p = Path("hanzi-writer.min.js")
    return p.read_text(encoding="utf-8") if p.exists() else ""


@app.get("/hw-data/{char}")
async def get_hw_data(char: str):
    import urllib.request, urllib.parse
    cache_dir = Path("hw_cache")
    cache_dir.mkdir(exist_ok=True)
    ch = char[0]
    f = cache_dir / f"{ord(ch):x}.json"
    if not f.exists():
        cdn_base = "https://" + "cdn.jsdelivr.net"
        u = cdn_base + "/npm/hanzi-writer-data@2.0/" + urllib.parse.quote(ch) + ".json"
        with urllib.request.urlopen(u, timeout=15) as resp:
            f.write_bytes(resp.read())
    return JSONResponse(json.loads(f.read_text(encoding="utf-8")))


@app.get("/bkrs", response_class=PlainTextResponse)
async def proxy_bkrs(ch: str = ""):
    import urllib.request, urllib.parse
    if not ch:
        return ""
    u = "https://" + "bkrs.info/slovo.php?ch=" + urllib.parse.quote(ch)
    req = urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        return resp.read().decode("utf-8", errors="replace")

@app.get("/code.user.js", response_class=PlainTextResponse)
async def get_code_user_js():
    p = Path("code.js")
    return p.read_text(encoding="utf-8") if p.exists() else ""

@app.get("/test")
async def get_test_page():
    from fastapi.responses import HTMLResponse
    html = """<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BKRS + HanziWriter Clean A/B Benchmark</title>
<style>body{background:#121212;color:#eee;font-family:sans-serif;padding:20px;line-height:1.8;font-size:22px;}
.card{background:#1e1e1e;padding:16px;border-radius:12px;margin-bottom:16px;border:1px solid #333;}</style>
</head><body>
<div style="font-size:14px;color:#90caf9;margin-bottom:12px;">Чистая контрольная страница (без React/Monaco)</div>
<div class="card">我们证明这个策略不需要额外的假设。</div>
<div class="card">对象或假设分解为可验证的事实。</div>
</body></html>"""
    return HTMLResponse(html)

@app.post("/log")
async def receive_http_log(request: Request):
    """Резервный HTTP-приемник логов (на случай, если сайт блокирует WebSocket через CSP)."""
    try:
        body = await request.json()
    except Exception:
        body = {"raw": (await request.body()).decode("utf-8", errors="ignore")}
    
    if not isinstance(body, dict):
        body = {"value": body}
    event_type = body.pop("type", "http_log")
    write_ai_log(event_type, body)
    return JSONResponse({"status": "ok"})


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    connected_clients.add(websocket)
    client_host = websocket.client.host if websocket.client else "unknown"
    write_ai_log("device_connected", {"ip": client_host})

    # Сразу отдаем актуальный код при подключении
    if PAYLOAD_FILE.exists():
        await websocket.send_json({
            "action": "init",
            "code": PAYLOAD_FILE.read_text(encoding="utf-8")
        })

    try:
        while True:
            data = await websocket.receive_json()
            if not isinstance(data, dict):
                data = {"value": data}
            event_type = data.pop("type", "ws_log")
            write_ai_log(event_type, data)
    except WebSocketDisconnect:
        connected_clients.discard(websocket)
        write_ai_log("device_disconnected", {"ip": client_host})
    except Exception as e:
        connected_clients.discard(websocket)
        write_ai_log("ws_error", {"error": str(e)})


if __name__ == "__main__":
    # Запуск на всех интерфейсах (0.0.0.0), чтобы телефон видел ноутбук по Wi-Fi
    uvicorn.run(app, host="0.0.0.0", port=8000, log_level="warning")
