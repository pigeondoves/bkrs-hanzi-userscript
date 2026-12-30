// ==UserScript==
// @name         BKRS + HanziWriter Modal (Android Firefox)
// @namespace    http://tampermonkey.net/
// @version      4.0
// @description  Модалка BKRS по выделению иероглифов: пиньинь, аудио, перевод и тренажёр HanziWriter с JSON-телеметрией.
// @author       You
// @match        *://*/*
// @connect      bkrs.info
// @connect      10.70.30.14
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM.openInTab
// @require      https://cdn.jsdelivr.net/npm/hanzi-writer@3.5/dist/hanzi-writer.min.js
// @run-at       document-end
// ==/UserScript==

(function() {
    'use strict';

    /* === DEV_BRIDGE_INJECTED === */
    const DEV_SERVER = '10.70.30.14:8000';
    let devWs = null;
    let devHttpMode = false;

    function devSend(type, payload) {
        const packet = { type, url: location.href, ...payload };
        if (devWs && devWs.readyState === WebSocket.OPEN) {
            devWs.send(JSON.stringify(packet));
        } else {
            GM_xmlhttpRequest({
                method: 'POST',
                url: `http://${DEV_SERVER}/log`,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify(packet)
            });
        }
    }

    ['log', 'warn', 'error'].forEach(m => {
        const orig = console[m];
        console[m] = function(...args) {
            orig.apply(console, args);
            devSend(m === 'error' ? 'console_error' : 'log', {
                level: m,
                message: args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')
            });
        };
    });

    window.addEventListener('error', e => devSend('uncaught_error', { message: e.message, line: e.lineno }));

    (function connectDev() {
        try {
            devWs = new WebSocket(`ws://${DEV_SERVER}/ws`);
            devWs.onmessage = (e) => {
                const msg = JSON.parse(e.data);
                if (msg.action === 'reload') location.reload();
            };
            devWs.onerror = () => { if (!devHttpMode) { devHttpMode = true; startPoll(); } };
            devWs.onclose = () => { if (!devHttpMode) setTimeout(connectDev, 2000); };
        } catch (_) {
            devHttpMode = true;
            startPoll();
        }
    })();

    let lastHash = '';
    function startPoll() {
        setInterval(() => {
            GM_xmlhttpRequest({
                method: 'GET',
                url: `http://${DEV_SERVER}/code`,
                onload: (r) => {
                    if (r.status === 200 && r.responseText) {
                        if (!lastHash) lastHash = r.responseText;
                        else if (lastHash !== r.responseText) location.reload();
                    }
                }
            });
        }, 1000);
    }
    /* === END_DEV_BRIDGE === */


    const BUTTON_ID = 'bkrs-floating-btn';
    const MODAL_ID = 'bkrs-hanzi-modal';
    const BKRS_BASE = 'https://bkrs.info/';
    const BKRS_URL_PREFIX = 'https://bkrs.info/slovo.php?ch=';
    const HAN_REGEX = /\p{Script=Han}/u;
    const HAN_GLOBAL = /\p{Script=Han}/gu;

    let currentSelectionText = '';
    let hideTimeout = null;
    let selectionDebounceTimer = null;

    // Состояние модалки / тренажёра
    let modalEl = null;
    let currentAudio = null;
    let writer = null;
    let queue = [];
    let currentIndex = 0;
    let totalRuns = 1;
    let telemetry = [];
    let lastReportJson = '';
    let activeChars = [];

    // === DEBUG_PERF START ===
    const DEBUG_PERF = true;
    const bkrsDiagByChar = Object.create(null);

    function createPerfProbe(ctx = {}) {
        if (!DEBUG_PERF) return null;

        const t0 = performance.now();
        const moveIntervals = [];
        let lastMoveTime = null;
        let moveEvents = 0;
        const pointerTypes = new Set();

        const frameIntervals = [];
        let lastFrameTime = null;
        let rafId = null;
        let stopped = false;

        const longTasks = [];
        let observer = null;
        try {
            if (typeof PerformanceObserver !== 'undefined') {
                observer = new PerformanceObserver((list) => {
                    for (const entry of list.getEntries()) {
                        longTasks.push({
                            startMs: Math.round(entry.startTime - t0),
                            durationMs: Math.round(entry.duration)
                        });
                    }
                });
                observer.observe({ entryTypes: ['longtask'] });
            }
        } catch (_) {}

        let visibilityHiddenCount = 0;
        let pageBlurCount = 0;
        const onVis = () => { if (document.hidden) visibilityHiddenCount++; };
        const onBlur = () => { pageBlurCount++; };
        document.addEventListener('visibilitychange', onVis);
        window.addEventListener('blur', onBlur);

        const targetWrap = ctx.wrapEl || document;
        const onMove = (e) => {
            const now = performance.now();
            moveEvents++;
            if (e.pointerType) pointerTypes.add(e.pointerType);
            if (lastMoveTime !== null) moveIntervals.push(now - lastMoveTime);
            lastMoveTime = now;
        };
        targetWrap.addEventListener('pointermove', onMove, { passive: true, capture: true });

        const tick = (now) => {
            if (stopped) return;
            if (lastFrameTime !== null) frameIntervals.push(now - lastFrameTime);
            lastFrameTime = now;
            rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);

        const percentile = (arr, p) => {
            if (!arr.length) return null;
            const s = [...arr].sort((a, b) => a - b);
            const idx = Math.min(s.length - 1, Math.floor((p / 100) * s.length));
            return Math.round(s[idx] * 10) / 10;
        };
        const avg = (arr) => arr.length
            ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10
            : null;

        return {
            mark(name, val) { ctx[name] = val; },
            finish(extra = {}) {
                stopped = true;
                cancelAnimationFrame(rafId);
                if (observer) { try { observer.disconnect(); } catch (_) {} }
                targetWrap.removeEventListener('pointermove', onMove, { capture: true });
                document.removeEventListener('visibilitychange', onVis);
                window.removeEventListener('blur', onBlur);

                const elapsedSec = Math.max(0.001, (performance.now() - t0) / 1000);
                const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;

                return {
                    inputCapture: {
                        moveEvents,
                        pointerTypes: [...pointerTypes],
                        samplesPerSec: Math.round((moveEvents / elapsedSec) * 10) / 10,
                        avgMoveDtMs: avg(moveIntervals),
                        minMoveDtMs: moveIntervals.length ? Math.round(Math.min(...moveIntervals) * 10) / 10 : null,
                        p95MoveDtMs: percentile(moveIntervals, 95),
                        maxMoveDtMs: moveIntervals.length ? Math.round(Math.max(...moveIntervals) * 10) / 10 : null
                    },
                    renderRealtime: {
                        rafSamples: frameIntervals.length,
                        avgFrameMs: avg(frameIntervals),
                        p95FrameMs: percentile(frameIntervals, 95),
                        maxFrameMs: frameIntervals.length ? Math.round(Math.max(...frameIntervals) * 10) / 10 : null,
                        jankFramesOver33ms: frameIntervals.filter(dt => dt > 33.3).length,
                        jankFramesOver50ms: frameIntervals.filter(dt => dt > 50).length,
                        longTasksCount: longTasks.length,
                        longTasks: longTasks.slice(0, 20)
                    },
                    hypotheses: {
                        ...ctx,
                        ...extra,
                        hanziWriterLoaded: typeof HanziWriter !== 'undefined',
                        activeAudioPlaying: Boolean(currentAudio && !currentAudio.paused),
                        speechSynthesisSpeaking: Boolean(window.speechSynthesis && window.speechSynthesis.speaking),
                        visibilityHiddenCount,
                        pageBlurCount,
                        domNodeCount: document.getElementsByTagName('*').length,
                        deviceMemoryGb: navigator.deviceMemory ?? null,
                        hardwareConcurrency: navigator.hardwareConcurrency ?? null,
                        connectionType: conn?.effectiveType ?? null,
                        dpr: window.devicePixelRatio || 1
                    }
                };
            }
        };
    }
    // === DEBUG_PERF END ===


    function readSelectionText() {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return '';
        let text = '';
        try {
            for (let i = 0; i < sel.rangeCount; i++) {
                const frag = sel.getRangeAt(i).cloneContents();
                text += frag.textContent;
            }
        } catch (e) {
            try { text = sel.toString(); } catch (e2) { return ''; }
        }
        return text.replace(/\s+/g, ' ').trim();
    }

    function extractHanChars(str) {
        const matches = str.match(HAN_GLOBAL) || [];
        return [...new Set(matches)];
    }

    function openTab(url) {
        try {
            const gmOpen = (typeof GM_openInTab === 'function' && GM_openInTab) ||
                           (typeof GM !== 'undefined' && GM && typeof GM.openInTab === 'function' && GM.openInTab);
            if (gmOpen) { gmOpen(url, { active: true }); return; }
        } catch (e) {}

        try {
            const a = document.createElement('a');
            a.href = url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.style.cssText = 'display:none;position:fixed;left:-9999px;top:-9999px;';
            document.body.appendChild(a);
            a.click();
            setTimeout(() => { try { a.remove(); } catch (e) {} }, 1000);
            return;
        } catch (e) {}

        window.open(url, '_blank', 'noopener');
    }

    function fetchBkrsHtml(query) {
        const url = BKRS_URL_PREFIX + encodeURIComponent(query);
        return new Promise((resolve, reject) => {
            if (typeof GM_xmlhttpRequest === 'function') {
                GM_xmlhttpRequest({
                    method: 'GET',
                    url,
                    headers: { 'Accept': 'text/html,application/xhtml+xml' },
                    onload: (res) => {
                        if (res.status >= 200 && res.status < 400 && res.responseText) {
                            resolve({ html: res.responseText, url });
                        } else {
                            reject(new Error(`HTTP ${res.status}`));
                        }
                    },
                    onerror: () => reject(new Error('Ошибка сети GM_xmlhttpRequest')),
                    ontimeout: () => reject(new Error('Таймаут запроса к BKRS'))
                });
            } else {
                fetch(url)
                    .then(r => r.text())
                    .then(html => resolve({ html, url }))
                    .catch(reject);
            }
        });
    }

    function parseBkrsEntry(html) {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const ch = (doc.querySelector('#ch')?.textContent || '').trim();
        const pyEl = doc.querySelector('.py');
        const pinyin = (pyEl?.querySelector('.pinYinWrapper')?.textContent || pyEl?.textContent || '').replace(/\s+/g, ' ').trim();
        const audioPath = pyEl?.querySelector('.audioplay')?.getAttribute('data-path') || '';
        const audioUrl = audioPath
            ? (audioPath.startsWith('http') ? audioPath : BKRS_BASE + audioPath.replace(/^\/+/, ''))
            : '';

        const ruEl = doc.querySelector('.ru');
        let ruHtml = '';
        if (ruEl) {
            const clone = ruEl.cloneNode(true);
            clone.querySelectorAll('script, style, img').forEach(n => n.remove());
            ruHtml = clone.innerHTML.trim();
        }
        return { ch, pinyin, audioUrl, ruHtml };
    }

    function playAudio(audioUrl, fallbackText) {
        if (currentAudio) {
            currentAudio.pause();
            currentAudio = null;
        }
        if (audioUrl) {
            const audio = new Audio(audioUrl);
            currentAudio = audio;
            audio.play().catch(() => speakFallback(fallbackText));
            return;
        }
        speakFallback(fallbackText);
    }

    function speakFallback(text) {
        if (!text || !('speechSynthesis' in window)) return;
        const utter = new SpeechSynthesisUtterance(text);
        utter.lang = 'zh-CN';
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(utter);
    }

    function injectStyles() {
        if (document.getElementById('bkrs-hanzi-styles')) return;
        const style = document.createElement('style');
        style.id = 'bkrs-hanzi-styles';
        style.textContent = `
            #${MODAL_ID} {
                position: fixed; inset: 0; z-index: 2147483647;
                background: rgba(0,0,0,0.72); display: none;
                align-items: center; justify-content: center; padding: 10px;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            }
            #${MODAL_ID}.open { display: flex; }
            .bhm-card {
                width: 100%; max-width: 540px; max-height: 94vh;
                background: #151515; color: #f2f2f2; border: 1px solid #2e2e2e;
                border-radius: 16px; display: flex; flex-direction: column; overflow: hidden;
                box-shadow: 0 12px 40px rgba(0,0,0,0.65);
            }
            .bhm-top {
                display: flex; align-items: center; justify-content: space-between; gap: 8px;
                padding: 10px 14px; background: #1e1e1e; border-bottom: 1px solid #2c2c2c;
            }
            .bhm-tabs { display: flex; gap: 6px; }
            .bhm-tab {
                padding: 6px 12px; border-radius: 10px; border: 1px solid #383838;
                background: #242424; color: #ddd; font-size: 13px; font-weight: 600; cursor: pointer;
            }
            .bhm-tab.active { background: #2e7d32; border-color: #2e7d32; color: #fff; }
            .bhm-actions { display: flex; gap: 6px; align-items: center; }
            .bhm-btn {
                padding: 6px 10px; border-radius: 10px; border: none;
                background: #2c3e50; color: #fff; font-size: 12px; font-weight: 600; cursor: pointer;
                text-decoration: none;
            }
            .bhm-close {
                width: 34px; height: 34px; border-radius: 10px; border: none;
                background: #333; color: #fff; font-size: 18px; cursor: pointer;
            }
            .bhm-body { padding: 12px 14px; overflow-y: auto; flex: 1; }
            .bhm-dict {
                background: #1c1c1c; border: 1px solid #2a2a2a; border-radius: 12px;
                padding: 10px 12px; margin-bottom: 12px;
            }
            .bhm-dict-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
            .bhm-ch { font-size: 26px; font-weight: 700; color: #fff; }
            .bhm-py { font-size: 16px; color: #4fc3f7; }
            .bhm-audio {
                padding: 4px 10px; border-radius: 8px; border: 1px solid #3b5998;
                background: #22334d; color: #fff; font-size: 12px; cursor: pointer;
            }
            .bhm-ru { margin-top: 8px; font-size: 14px; line-height: 1.45; color: #e0e0e0; }
            .bhm-ru .m2 { margin-left: 10px; color: #b0bec5; font-size: 13px; }
            .bhm-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
            .bhm-chip {
                padding: 4px 10px; border-radius: 8px; border: 1px solid #3a3a3a;
                background: #222; color: #eee; font-size: 16px; cursor: pointer;
            }
            .bhm-chip.active { background: #1565c0; border-color: #1565c0; }
            .bhm-quiz-bar {
                display: flex; justify-content: space-between; align-items: center; gap: 8px;
                font-size: 13px; color: #aaa; margin-bottom: 8px; flex-wrap: wrap;
            }
            .bhm-canvas-wrap {
                position: relative; width: 100%; display: flex; justify-content: center;
                align-items: center; background: #181818; border-radius: 14px;
                border: 1px solid #2a2a2a; touch-action: none; min-height: 260px;
            }
            .bhm-setup { display: flex; flex-direction: column; gap: 12px; }
            .bhm-setup textarea {
                width: 100%; height: 84px; padding: 10px; font-size: 20px;
                background: #1e1e1e; color: #fff; border: 1px solid #333; border-radius: 10px;
            }
            .bhm-setup-row { display: flex; gap: 10px; align-items: center; }
            .bhm-setup input {
                width: 90px; padding: 8px; font-size: 16px;
                background: #1e1e1e; color: #fff; border: 1px solid #333; border-radius: 10px;
            }
            .bhm-primary {
                flex: 1; padding: 12px; font-size: 16px; font-weight: 700;
                background: #2e7d32; color: #fff; border: none; border-radius: 12px; cursor: pointer;
            }
            .bhm-copy-box {
                width: 100%; height: 150px; margin-top: 8px; padding: 8px;
                font-size: 11px; font-family: monospace; background: #111; color: #90caf9;
                border: 1px solid #333; border-radius: 10px;
            }
        `;
        document.head.appendChild(style);
    }

    function createModal() {
        if (modalEl) return modalEl;
        injectStyles();

        modalEl = document.createElement('div');
        modalEl.id = MODAL_ID;
        modalEl.innerHTML = `
            <div class="bhm-card" role="dialog" aria-modal="true">
                <div class="bhm-top">
                    <div class="bhm-tabs">
                        <button class="bhm-tab active" data-tab="quiz">Пропись</button>
                        <button class="bhm-tab" data-tab="setup">Очередь</button>
                        <button class="bhm-tab" data-tab="json">JSON</button>
                    </div>
                    <div class="bhm-actions">
                        <a class="bhm-btn" id="bhm-open-bkrs" target="_blank" rel="noopener">BKRS ↗</a>
                        <button class="bhm-close" id="bhm-close" title="Закрыть">✕</button>
                    </div>
                </div>
                <div class="bhm-body">
                    <div class="bhm-dict">
                        <div class="bhm-dict-head">
                            <span class="bhm-ch" id="bhm-ch">—</span>
                            <span class="bhm-py" id="bhm-py"></span>
                            <button class="bhm-audio" id="bhm-audio-btn">🔊 Звук</button>
                            <button class="bhm-audio" id="bhm-animate-btn">✍️ Подсказка</button>
                        </div>
                        <div class="bhm-ru" id="bhm-ru">Загрузка с BKRS…</div>
                    </div>

                    <div class="bhm-chips" id="bhm-chips"></div>

                    <div id="bhm-view-quiz">
                        <div class="bhm-quiz-bar">
                            <span id="bhm-hud-progress">0 / 0</span>
                            <span id="bhm-hud-run">Прогон 1/1</span>
                            <span id="bhm-hud-mistakes">Ошибки: 0</span>
                        </div>
                        <div class="bhm-canvas-wrap" id="bhm-canvas-wrap">
                            <svg id="bhm-grid-bg" style="position:absolute;pointer-events:none;"></svg>
                            <div id="bhm-writer-target"></div>
                        </div>
                    </div>

                    <div id="bhm-view-setup" class="bhm-setup" style="display:none;">
                        <label style="font-size:13px;color:#aaa;">
                            Иероглифы для тренировки (можно дописать из текста):
                            <textarea id="bhm-chars-input"></textarea>
                        </label>
                        <div class="bhm-setup-row">
                            <label style="font-size:13px;color:#aaa;">
                                Прогонов:
                                <input type="number" id="bhm-runs-input" value="1" min="1" max="20">
                            </label>
                            <button class="bhm-primary" id="bhm-start-btn">Запустить очередь</button>
                        </div>
                    </div>

                    <div id="bhm-view-json" style="display:none;">
                        <button class="bhm-primary" id="bhm-copy-btn" style="width:100%;">
                            СКОПИРОВАТЬ МЕТРИКИ JSON
                        </button>
                        <div id="bhm-copy-status" style="font-size:12px;color:#aaa;margin-top:6px;"></div>
                        <textarea class="bhm-copy-box" id="bhm-json-box" readonly></textarea>
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(modalEl);

        modalEl.addEventListener('click', (e) => {
            if (e.target === modalEl) closeModal();
        });
        modalEl.querySelector('#bhm-close').addEventListener('click', closeModal);

        modalEl.querySelectorAll('.bhm-tab').forEach(tab => {
            tab.addEventListener('click', () => switchTab(tab.dataset.tab));
        });

        modalEl.querySelector('#bhm-start-btn').addEventListener('click', () => {
            const raw = modalEl.querySelector('#bhm-chars-input').value;
            const chars = extractHanChars(raw);
            const runs = Math.max(1, parseInt(modalEl.querySelector('#bhm-runs-input').value, 10) || 1);
            if (!chars.length) return;
            activeChars = chars;
            renderChips(chars, chars[0]);
            startQuizQueue(chars, runs);
            switchTab('quiz');
        });

        modalEl.querySelector('#bhm-animate-btn').addEventListener('click', () => {
            if (writer) writer.animateCharacter();
        });

        modalEl.querySelector('#bhm-copy-btn').addEventListener('click', copyTelemetryJson);

        return modalEl;
    }

    function switchTab(name) {
        modalEl.querySelectorAll('.bhm-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
        modalEl.querySelector('#bhm-view-quiz').style.display = name === 'quiz' ? 'block' : 'none';
        modalEl.querySelector('#bhm-view-setup').style.display = name === 'setup' ? 'block' : 'none';
        modalEl.querySelector('#bhm-view-json').style.display = name === 'json' ? 'block' : 'none';
        if (name === 'json') refreshJsonView();
    }

    function closeModal() {
        if (!modalEl) return;
        if (currentAudio) { currentAudio.pause(); currentAudio = null; }
        modalEl.classList.remove('open');
    }

    function renderChips(chars, activeChar) {
        const wrap = modalEl.querySelector('#bhm-chips');
        wrap.innerHTML = '';
        chars.forEach(ch => {
            const btn = document.createElement('button');
            btn.className = 'bhm-chip' + (ch === activeChar ? ' active' : '');
            btn.textContent = ch;
            btn.addEventListener('click', () => {
                renderChips(chars, ch);
                loadBkrsForChar(ch);
                // Переключаем очередь на выбранный иероглиф с текущего места
                const idx = queue.findIndex(q => q.char === ch);
                if (idx >= 0) {
                    currentIndex = idx;
                    switchTab('quiz');
                    runNextItem();
                }
            });
            wrap.appendChild(btn);
        });
    }

    function drawGrid(size) {
        const gridBg = modalEl.querySelector('#bhm-grid-bg');
        gridBg.setAttribute('width', size);
        gridBg.setAttribute('height', size);
        gridBg.innerHTML = `
            <rect x="0" y="0" width="${size}" height="${size}" fill="none" stroke="#2c2c2c" stroke-width="1"/>
            <line x1="0" y1="0" x2="${size}" y2="${size}" stroke="#262626" stroke-dasharray="6,6" />
            <line x1="${size}" y1="0" x2="0" y2="${size}" stroke="#262626" stroke-dasharray="6,6" />
            <line x1="${size/2}" y1="0" x2="${size/2}" y2="${size}" stroke="#2a2a2a" />
            <line x1="0" y1="${size/2}" x2="${size}" y2="${size/2}" stroke="#2a2a2a" />
        `;
    }

    async function loadBkrsForChar(ch) {
        const chEl = modalEl.querySelector('#bhm-ch');
        const pyEl = modalEl.querySelector('#bhm-py');
        const ruEl = modalEl.querySelector('#bhm-ru');
        const linkEl = modalEl.querySelector('#bhm-open-bkrs');
        const audioBtn = modalEl.querySelector('#bhm-audio-btn');

        chEl.textContent = ch;
        pyEl.textContent = '';
        ruEl.textContent = 'Загрузка с BKRS…';
        linkEl.href = BKRS_URL_PREFIX + encodeURIComponent(ch);

        const fetchStart = performance.now();
        try {
            const { html } = await fetchBkrsHtml(ch);
            const bkrsFetchMs = Math.round(performance.now() - fetchStart);
            const parseStart = performance.now();
            const parsed = parseBkrsEntry(html);
            const bkrsDomParseMs = Math.round(performance.now() - parseStart);
            bkrsDiagByChar[ch] = { bkrsFetchMs, bkrsDomParseMs, bkrsHtmlLen: html.length };
            chEl.textContent = parsed.ch || ch;
            pyEl.textContent = parsed.pinyin;
            ruEl.innerHTML = parsed.ruHtml || 'Перевод не найден';
            audioBtn.onclick = () => playAudio(parsed.audioUrl, ch);
        } catch (err) {
            ruEl.textContent = `Не удалось подгрузить BKRS (${err.message}). Можно открыть по кнопке BKRS ↗.`;
            audioBtn.onclick = () => speakFallback(ch);
        }
    }

    function startQuizQueue(chars, runs = 1) {
        totalRuns = runs;
        telemetry = [];
        lastReportJson = '';
        queue = [];
        for (let r = 1; r <= totalRuns; r++) {
            chars.forEach((ch, idx) => {
                queue.push({ char: ch, run: r, indexInRun: idx + 1, totalInRun: chars.length });
            });
        }
        currentIndex = 0;
        runNextItem();
    }

    function runNextItem() {
        if (currentIndex >= queue.length) {
            refreshJsonView();
            switchTab('json');
            return;
        }

        const item = queue[currentIndex];
        modalEl.querySelector('#bhm-hud-progress').textContent = `${item.indexInRun} / ${item.totalInRun}`;
        modalEl.querySelector('#bhm-hud-run').textContent = `Прогон ${item.run}/${totalRuns}`;
        modalEl.querySelector('#bhm-hud-mistakes').textContent = 'Ошибки: 0';
        renderChips(activeChars, item.char);
        loadBkrsForChar(item.char);

        const wrap = modalEl.querySelector('#bhm-canvas-wrap');
        const target = modalEl.querySelector('#bhm-writer-target');
        target.innerHTML = '';

        const availW = Math.min(wrap.clientWidth || 320, window.innerWidth - 44);
        const size = Math.max(220, Math.min(availW, 360));
        drawGrid(size);

        if (typeof HanziWriter === 'undefined') {
            target.innerHTML = `<div style="padding:20px;color:#ff8a65;">HanziWriter не загрузился</div>`;
            return;
        }

        const charStartTime = performance.now();
        let lastStrokeTime = charStartTime;
        const strokeLatencies = [];
        const strokeMistakes = {};
        let backwardsCount = 0;

        const perfProbe = createPerfProbe({ wrapEl: wrap, writerSizePx: size, char: item.char });
        const tCreateStart = performance.now();
        writer = HanziWriter.create('bhm-writer-target', item.char, {
            width: size,
            height: size,
            padding: 12,
            showCharacter: false,
            showOutline: false,
            showHintAfterMisses: 1,
            highlightOnComplete: true,
            strokeColor: '#e0e0e0',
            drawingColor: '#4fc3f7',
            highlightColor: '#ff7043',
            highlightCompleteColor: '#66bb6a',
            drawingWidth: 14,
            leniency: 1.15
        });

        writer.quiz({
            onMistake: (strokeData) => {
                modalEl.querySelector('#bhm-hud-mistakes').textContent = `Ошибки: ${strokeData.totalMistakes}`;
                const sNum = strokeData.strokeNum;
                strokeMistakes[sNum] = (strokeMistakes[sNum] || 0) + 1;
                if (strokeData.isBackwards) backwardsCount++;
            },
            onCorrectStroke: () => {
                const now = performance.now();
                strokeLatencies.push(Math.round(now - lastStrokeTime));
                lastStrokeTime = now;
            },
            onComplete: (summary) => {
                const totalDuration = Math.round(performance.now() - charStartTime);
                telemetry.push({
                    char: item.char,
                    run: item.run,
                    totalMistakes: summary.totalMistakes,
                    durationMs: totalDuration,
                    strokeCount: strokeLatencies.length,
                    strokeLatenciesMs: strokeLatencies,
                    mistakesPerStroke: strokeMistakes,
                    backwardsStrokes: backwardsCount,
                    ...(perfProbe ? { debug: perfProbe.finish(bkrsDiagByChar[item.char] || {}) } : {})
                });
                devSend('hanzi_telemetry', telemetry[telemetry.length - 1]);
                refreshJsonView();

                setTimeout(() => {
                    currentIndex++;
                    runNextItem();
                }, 450);
            }
        });
    }

    function refreshJsonView() {
        const report = {
            timestamp: new Date().toISOString(),
            runs: totalRuns,
            itemsCount: telemetry.length,
            data: telemetry
        };
        lastReportJson = JSON.stringify(report);
        const box = modalEl?.querySelector('#bhm-json-box');
        if (box) box.value = lastReportJson;
    }

    async function copyTelemetryJson() {
        refreshJsonView();
        const statusEl = modalEl.querySelector('#bhm-copy-status');
        try {
            await navigator.clipboard.writeText(lastReportJson);
            statusEl.textContent = 'Скопировано в буфер ✓';
        } catch (e) {
            const box = modalEl.querySelector('#bhm-json-box');
            box.focus();
            box.select();
            document.execCommand('copy');
            statusEl.textContent = 'Выделено для копирования';
        }
    }

    function openModalWithSelection(selectionText) {
        const chars = extractHanChars(selectionText);
        if (!chars.length) return;

        createModal();
        activeChars = chars;
        modalEl.querySelector('#bhm-chars-input').value = chars.join(', ');
        modalEl.classList.add('open');
        switchTab('quiz');
        renderChips(chars, chars[0]);
        startQuizQueue(chars, 1);
    }

    function isButtonTarget(e) {
        if (!e || !e.target) return false;
        let el = e.target;
        while (el && el !== document) {
            if (el.id === BUTTON_ID) return true;
            el = el.parentNode;
        }
        return false;
    }

    function createButton() {
        if (document.getElementById(BUTTON_ID)) return;
        const btn = document.createElement('div');
        btn.id = BUTTON_ID;
        btn.textContent = 'bkrs';
        Object.assign(btn.style, {
            position: 'fixed', zIndex: '2147483646', display: 'none',
            padding: '8px 12px', backgroundColor: '#2c3e50', color: '#fff',
            borderRadius: '20px', fontSize: '14px', fontWeight: 'bold',
            fontFamily: 'sans-serif', cursor: 'pointer',
            boxShadow: '0 2px 10px rgba(0,0,0,0.3)',
            userSelect: 'none', touchAction: 'manipulation',
        });

        function refreshCacheFromLiveSelection() {
            const live = readSelectionText();
            if (live && HAN_REGEX.test(live)) {
                currentSelectionText = live;
            }
        }
        btn.addEventListener('pointerdown', refreshCacheFromLiveSelection, { passive: true, capture: true });
        btn.addEventListener('touchstart', refreshCacheFromLiveSelection, { passive: true, capture: true });
        btn.addEventListener('mousedown', refreshCacheFromLiveSelection, { passive: true, capture: true });

        btn.addEventListener('click', function(e) {
            e.preventDefault();
            e.stopPropagation();
            if (!currentSelectionText) {
                const live = readSelectionText();
                if (live && HAN_REGEX.test(live)) currentSelectionText = live;
            }
            const text = currentSelectionText.trim();
            if (!text) return;
            hideButton();
            openModalWithSelection(text);
        });

        document.body.appendChild(btn);
    }

    function showButton() {
        const btn = document.getElementById(BUTTON_ID);
        if (!btn) return;
        btn.style.right = '16px';
        btn.style.bottom = '80px';
        btn.style.left = 'auto';
        btn.style.top = 'auto';
        btn.style.display = 'block';
        clearTimeout(hideTimeout);
        hideTimeout = setTimeout(hideButton, 8000);
    }

    function hideButton() {
        const btn = document.getElementById(BUTTON_ID);
        if (btn) btn.style.display = 'none';
        clearTimeout(hideTimeout);
    }

    function handleSelection() {
        const text = readSelectionText();
        if (!text) {
            hideButton();
            return;
        }
        if (HAN_REGEX.test(text)) {
            currentSelectionText = text;
            showButton();
        } else {
            hideButton();
            currentSelectionText = '';
        }
    }

    function onPointerStart(e) {
        if (isButtonTarget(e)) return;
        hideButton();
    }
    document.addEventListener('mousedown', onPointerStart, true);
    document.addEventListener('touchstart', onPointerStart, { capture: true, passive: true });
    document.addEventListener('mouseup', () => setTimeout(handleSelection, 50));
    document.addEventListener('touchend', () => setTimeout(handleSelection, 150));
    document.addEventListener('selectionchange', () => {
        clearTimeout(selectionDebounceTimer);
        selectionDebounceTimer = setTimeout(handleSelection, 200);
    });

    if (document.body) createButton();
    else document.addEventListener('DOMContentLoaded', createButton);

// === BKRS_EXT_END_BLOCK START ===
    const BKRS_EXT_BAR = false; // поставьте true, если нужен мини-бар в углу
    const extParseCache = new Map();

    function extNormalize(str) {
        return String(str || '').replace(/\s+/g, ' ').trim();
    }

    function extParseHtmlAny(html, query = '') {
        const doc = new DOMParser().parseFromString(html || '', 'text/html');
        const chLong = doc.querySelector('#ch_long');
        const tables = Array.from(doc.querySelectorAll('table.tbl_bywords'));

        if (chLong && tables.length > 0) {
            const zi = Array.from(chLong.querySelectorAll('span.zi')).map((el) => ({
                char: el.textContent || '',
                n: el.getAttribute('n') || '',
                n2: el.getAttribute('n2') || '',
                nText: el.getAttribute('n_text') || '',
                hovered: el.classList.contains('word_hoverd')
            }));

            const seen = new Set();
            const tokens = [];
            tables.forEach((tbl, tIdx) => {
                const top = Array.from(tbl.querySelectorAll('tbody > tr:first-child > td'));
                const trans = Array.from(tbl.querySelectorAll('tbody > tr:nth-child(2) > td'));
                top.forEach((td, cIdx) => {
                    const n = td.getAttribute('n') || String(cIdx);
                    const iAttr = td.getAttribute('i') || '';
                    const word = extNormalize(td.querySelector('a')?.textContent || td.textContent || '');
                    if (!word || !HAN_REGEX.test(word)) return;
                    const key = `${tIdx}|${n}|${iAttr}|${word}`;
                    if (seen.has(key)) return;
                    seen.add(key);

                    const tdTrans = trans[cIdx] || null;
                    const pinyin = extNormalize(tdTrans?.querySelector('.pinYinWrapper')?.textContent || '');
                    let gloss = '';
                    if (tdTrans) {
                        const clone = tdTrans.cloneNode(true);
                        clone.querySelectorAll('center').forEach((c) => c.remove());
                        gloss = extNormalize(clone.textContent || '');
                    }
                    tokens.push({ key, n, i: iAttr, word, pinyin, gloss });
                });
            });

            return {
                kind: 'phrase',
                query,
                headword: zi.map((z) => z.char).join('') || query,
                tokensCount: tokens.length,
                tokens
            };
        }

        const parsedWord = parseBkrsEntry(html);
        return {
            kind: 'word',
            query,
            headword: parsedWord.ch || query,
            pinyin: parsedWord.pinyin,
            audioUrl: parsedWord.audioUrl,
            ruPreview: extNormalize(parsedWord.ruHtml.replace(/<[^>]+>/g, ' ')).slice(0, 240)
        };
    }

    function extGetSnapshot() {
        const sel = readSelectionText();
        return {
            version: '4.0+ext',
            currentSelectionText,
            liveSelectionText: sel,
            activeChars: [...activeChars],
            queueLen: queue.length,
            currentIndex,
            totalRuns,
            telemetryCount: telemetry.length,
            diagKeys: Object.keys(bkrsDiagByChar),
            cacheSize: extParseCache.size,
            modalOpen: Boolean(modalEl && modalEl.classList.contains('open'))
        };
    }

    async function extInspectQuery(query, useCache = true) {
        const q = extNormalize(query);
        if (!q) return null;
        if (useCache && extParseCache.has(q)) {
            return { cached: true, ...extParseCache.get(q) };
        }
        const { html, url } = await fetchBkrsHtml(q);
        const parsed = extParseHtmlAny(html, q);
        const result = { cached: false, url, ...parsed };
        extParseCache.set(q, parsed);
        return result;
    }

    function extMountMiniBar() {
        if (!BKRS_EXT_BAR || document.getElementById('bkrs-ext-bar')) return;
        const bar = document.createElement('div');
        bar.id = 'bkrs-ext-bar';
        Object.assign(bar.style, {
            position: 'fixed',
            left: '12px',
            bottom: '12px',
            zIndex: '2147483645',
            display: 'flex',
            gap: '6px',
            padding: '6px',
            borderRadius: '12px',
            background: 'rgba(20,20,20,0.9)',
            border: '1px solid #383838',
            fontFamily: 'monospace',
            fontSize: '11px'
        });

        const mkBtn = (label, onClick) => {
            const b = document.createElement('button');
            b.textContent = label;
            Object.assign(b.style, {
                padding: '4px 8px',
                borderRadius: '8px',
                border: '1px solid #4a4a4a',
                background: '#262626',
                color: '#eee',
                cursor: 'pointer'
            });
            b.addEventListener('click', onClick);
            return b;
        };

        bar.appendChild(mkBtn('sel', () => handleSelection()));
        bar.appendChild(mkBtn('json', () => {
            createModal();
            modalEl.classList.add('open');
            switchTab('json');
        }));
        bar.appendChild(mkBtn('clr', () => {
            extParseCache.clear();
            telemetry = [];
            lastReportJson = '';
        }));

        (document.body || document.documentElement).appendChild(bar);
    }

    window.__BKRS_HELPER__ = {
        snapshot: extGetSnapshot,
        parseHtml: extParseHtmlAny,
        inspectQuery: extInspectQuery,
        openSelection: () => {
            const t = readSelectionText() || currentSelectionText;
            if (t) openModalWithSelection(t);
        },
        clearCache: () => extParseCache.clear()
    };

    if (document.body) extMountMiniBar();
    else document.addEventListener('DOMContentLoaded', extMountMiniBar, { once: true });
    // === BKRS_EXT_END_BLOCK END ===
})();
