import asyncio
import json
import os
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

PAYLOAD_FILE = Path("payload.js")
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
    print(f"\033[93m[*] Лог текущей сессии для ИИ: {SESSION_LOG_FILE}\033[0m")


@app.get("/payload", response_class=PlainTextResponse)
@app.get("/code", response_class=PlainTextResponse)
async def get_code():
    """Эндпоинт для прямой загрузки скрипта (через GM_xmlhttpRequest)."""
    if not PAYLOAD_FILE.exists():
        return "// payload.js is empty"
    return PAYLOAD_FILE.read_text(encoding="utf-8")


@app.post("/log")
async def receive_http_log(request: Request):
    """Резервный HTTP-приемник логов (на случай, если сайт блокирует WebSocket через CSP)."""
    try:
        body = await request.json()
    except Exception:
        body = {"raw": (await request.body()).decode("utf-8", errors="ignore")}
    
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
