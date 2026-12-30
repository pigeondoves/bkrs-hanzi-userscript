/* global HanziWriter, devSend, GM_xmlhttpRequest, unsafeWindow */
(function(gmXhrArg, hwArg) {
    'use strict';
    const gmXhr = gmXhrArg || (typeof GM_xmlhttpRequest !== 'undefined' ? GM_xmlhttpRequest : null);
    const injectedHW = hwArg || (typeof HanziWriter !== 'undefined' ? HanziWriter : null);
    const DEV_BASE = 'http://' + '10.70.30.14:8000';
    let cachedHW = null;
    const logDev = (t, d) => { try { if (typeof devSend === 'function') devSend(t, d); } catch (_) {} };

    function ensureHW(cb) {
        const direct = injectedHW || (typeof HanziWriter !== 'undefined' && HanziWriter) || window.HanziWriter || cachedHW;
        if (direct && typeof direct.create === 'function') { cachedHW = direct; cb(direct); return; }
        fetch(DEV_BASE + '/hw.js').then(r => r.text()).then(code => {
            const sb = {};
            const fn = new Function('window','self','globalThis','module','exports','define',
                code + '; return (typeof HanziWriter !== "undefined" ? HanziWriter : sb.HanziWriter);');
            cachedHW = fn(sb, sb, sb, undefined, undefined, undefined);
            logDev('hw_loaded', { ok: Boolean(cachedHW), bytes: code.length });
            cb(cachedHW);
        }).catch(e => { logDev('hw_load_err', { error: e.message }); cb(null); });
    }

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


    function httpGetText(url) {
        return new Promise((resolve, reject) => {
            if (typeof gmXhr === 'function') {
                gmXhr({
                    method: 'GET',
                    url,
                    headers: { 'Accept': 'text/html,application/json,*/*' },
                    onload: (r) => (r.status >= 200 && r.status < 400) ? resolve(r.responseText) : reject(new Error('HTTP ' + r.status)),
                    onerror: () => reject(new Error('GM_XHR network error')),
                    ontimeout: () => reject(new Error('GM_XHR timeout'))
                });
                return;
            }
            fetch(url).then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); }).then(resolve).catch(reject);
        });
    }

    function fetchBkrsHtml(query) {
        const url = (typeof gmXhr === 'function' ? BKRS_URL_PREFIX : DEV_BASE + '/bkrs?ch=') + encodeURIComponent(query);
        return httpGetText(url).then(html => ({ html, url }));
    }

    function parseBkrsEntry(html) {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const ch = (doc.querySelector('#ch')?.textContent || '').trim();
        const pyEl = doc.querySelector('.py');
        const pinyin = (pyEl?.querySelector('.pinYinWrapper')?.textContent || pyEl?.textContent || '').replace(/\s+/g, ' ').trim();
        const ap = pyEl?.querySelector('.audioplay')?.getAttribute('data-path') || '';
        const audioUrl = ap ? (ap.startsWith('http') ? ap : BKRS_BASE + ap.replace(/^\/+/, '')) : '';
        const ruEl = doc.querySelector('.ru');
        let ruHtml = '';
        if (ruEl) { const c = ruEl.cloneNode(true); c.querySelectorAll('script,style,img').forEach(n => n.remove()); ruHtml = c.innerHTML.trim(); }
        return { ch, pinyin, audioUrl, ruHtml };
    }

    function parseBkrsPhrase(html, query) {
        const doc = new DOMParser().parseFromString(html || '', 'text/html');
        const tables = Array.from(doc.querySelectorAll('table.tbl_bywords'));
        if (!tables.length) return null;
        const seen = new Set(), tokens = [], norm = s => String(s || '').replace(/\s+/g, ' ').trim();
        tables.forEach((tbl, tIdx) => {
            const top = Array.from(tbl.querySelectorAll('tbody > tr:first-child > td'));
            const tr = Array.from(tbl.querySelectorAll('tbody > tr:nth-child(2) > td'));
            top.forEach((td, cIdx) => {
                const word = norm(td.querySelector('a')?.textContent || td.textContent || '');
                if (!word || !HAN_REGEX.test(word)) return;
                const key = `${tIdx}|${td.getAttribute('n') || cIdx}|${word}`;
                if (seen.has(key)) return;
                seen.add(key);
                const tdT = tr[cIdx] || null;
                const pyNode = tdT?.querySelector('.pinYinWrapper, center, .py');
                const pinyin = norm(pyNode?.textContent || '');
                let gloss = '';
                if (tdT) {
                    const cl = tdT.cloneNode(true);
                    cl.querySelectorAll('center, .pinYinWrapper, .py').forEach(c => c.remove());
                    gloss = norm(cl.textContent || '');
                }
                tokens.push({ word, pinyin, gloss });
            });
        });
        return tokens.length ? { query, tokens } : null;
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
                loadBkrsForChar(ch, Boolean(lastPhraseQuery));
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


    let lastPhraseQuery = '';

    async function loadBkrsForChar(query, isFromPhraseCard = false) {
        const chEl = modalEl.querySelector('#bhm-ch');
        const pyEl = modalEl.querySelector('#bhm-py');
        const ruEl = modalEl.querySelector('#bhm-ru');
        const linkEl = modalEl.querySelector('#bhm-open-bkrs');
        const audioBtn = modalEl.querySelector('#bhm-audio-btn');

        if (!isFromPhraseCard) lastPhraseQuery = '';

        chEl.textContent = query;
        pyEl.textContent = '';
        ruEl.textContent = 'Загрузка с BKRS…';
        linkEl.href = BKRS_URL_PREFIX + encodeURIComponent(query);

        logDev('bkrs_req', { query, isFromPhraseCard });
        try {
            const { html } = await fetchBkrsHtml(query);
            const phrase = parseBkrsPhrase(html, query);
            if (phrase) {
                lastPhraseQuery = query;
                logDev('bkrs_parsed', { query, kind: 'phrase', tokensCount: phrase.tokens.length, tokens: phrase.tokens.slice(0, 20) });
                chEl.textContent = query.length > 18 ? query.slice(0, 18) + '…' : query;
                pyEl.textContent = `Фраза (${phrase.tokens.length} сл.)`;
                audioBtn.onclick = () => speakFallback(query);

                const grid = document.createElement('div');
                Object.assign(grid.style, { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '6px' });
                phrase.tokens.forEach((tok) => {
                    const card = document.createElement('button');
                    card.type = 'button';
                    Object.assign(card.style, { background: '#232830', border: '1px solid #384252', borderRadius: '8px', padding: '6px 8px', cursor: 'pointer', textAlign: 'left', minWidth: '64px', color: '#fff' });
                    const z = document.createElement('div'); z.style.cssText = 'font-size:18px;font-weight:700;'; z.textContent = tok.word;
                    const p = document.createElement('div'); p.style.cssText = 'font-size:11px;color:#4fc3f7;'; p.textContent = tok.pinyin;
                    const r = document.createElement('div'); r.style.cssText = 'font-size:11px;color:#cfd8dc;margin-top:2px;max-width:170px;'; r.textContent = tok.gloss;
                    card.append(z, p, r);
                    card.addEventListener('click', () => {
                        const wChars = extractHanChars(tok.word);
                        if (wChars.length) { activeChars = wChars; renderChips(wChars, wChars[0]); startQuizQueue(wChars, 1); }
                        loadBkrsForChar(tok.word, true);
                    });
                    grid.appendChild(card);
                });
                ruEl.innerHTML = '';
                ruEl.appendChild(grid);
                return;
            }

            const parsed = parseBkrsEntry(html);
            const qChars = extractHanChars(query);
            if (!parsed.ruHtml && qChars.length > 1) {
                lastPhraseQuery = query;
                logDev('bkrs_parsed', { query, kind: 'char_fallback', chars: qChars });
                chEl.textContent = query.length > 18 ? query.slice(0, 18) + '…' : query;
                pyEl.textContent = `Посимвольно (${qChars.length})`;
                audioBtn.onclick = () => speakFallback(query);

                const grid = document.createElement('div');
                Object.assign(grid.style, { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '6px' });
                qChars.forEach((c) => {
                    const card = document.createElement('button');
                    card.type = 'button';
                    Object.assign(card.style, { background: '#232830', border: '1px solid #384252', borderRadius: '8px', padding: '6px 10px', cursor: 'pointer', color: '#fff', fontSize: '20px', fontWeight: '700' });
                    card.textContent = c;
                    card.addEventListener('click', () => {
                        activeChars = [c];
                        renderChips([c], c);
                        startQuizQueue([c], 1);
                        loadBkrsForChar(c, true);
                    });
                    grid.appendChild(card);
                });
                ruEl.innerHTML = '';
                ruEl.appendChild(grid);
                return;
            }
            logDev('bkrs_parsed', { query, kind: 'word', ch: parsed.ch, pinyin: parsed.pinyin, hasRu: Boolean(parsed.ruHtml) });
            chEl.textContent = parsed.ch || query;
            pyEl.textContent = parsed.pinyin;
            ruEl.innerHTML = parsed.ruHtml || 'Перевод не найден';

            if (lastPhraseQuery && lastPhraseQuery !== query) {
                const backBtn = document.createElement('button');
                backBtn.type = 'button';
                backBtn.textContent = `← К фразе (${lastPhraseQuery.slice(0, 10)}${lastPhraseQuery.length > 10 ? '…' : ''})`;
                Object.assign(backBtn.style, {
                    display: 'inline-block', marginBottom: '8px', padding: '4px 10px',
                    borderRadius: '8px', border: '1px solid #4fc3f7', background: '#1d354d',
                    color: '#fff', fontSize: '12px', fontWeight: '600', cursor: 'pointer'
                });
                backBtn.addEventListener('click', () => loadBkrsForChar(lastPhraseQuery, false));
                ruEl.prepend(backBtn);
            }

            audioBtn.onclick = () => playAudio(parsed.audioUrl, query);
        } catch (err) {
            logDev('bkrs_err', { query, error: err.message });
            ruEl.textContent = `Не удалось подгрузить BKRS (${err.message}). Можно открыть по кнопке BKRS ↗.`;
            audioBtn.onclick = () => speakFallback(query);
        }
    }

    if (typeof PerformanceObserver !== 'undefined') {
        try {
            new PerformanceObserver((list) => {
                list.getEntries().forEach((e) => {
                    if (e.duration >= 80 && modalEl && modalEl.classList.contains('open')) {
                        logDev('hw_longtask', { durMs: Math.round(e.duration), name: e.name });
                    }
                });
            }).observe({ entryTypes: ['longtask'] });
        } catch (_) {}
    }

    const abProbe = {
        activeStroke: null,
        rafRunning: false,
        lastRafTs: 0,
        outsideMutations: 0,
        longTasks: [],
        winMoves: 0,
        targetMoves: 0
    };

    if (typeof PerformanceObserver !== 'undefined') {
        try {
            new PerformanceObserver((list) => {
                list.getEntries().forEach((e) => {
                    if (e.duration >= 50 && modalEl && modalEl.classList.contains('open')) {
                        abProbe.longTasks.push(Math.round(e.duration));
                        if (abProbe.activeStroke) abProbe.activeStroke.longTasks.push(Math.round(e.duration));
                    }
                });
            }).observe({ entryTypes: ['longtask'] });
        } catch (_) {}
    }

    if (typeof MutationObserver !== 'undefined') {
        try {
            new MutationObserver((muts) => {
                if (!modalEl || !modalEl.classList.contains('open')) return;
                for (const m of muts) {
                    if (m.target && !modalEl.contains(m.target)) {
                        abProbe.outsideMutations++;
                        if (abProbe.activeStroke) abProbe.activeStroke.outsideMutations++;
                    }
                }
            }).observe(document.documentElement, { childList: true, subtree: true, attributes: true });
        } catch (_) {}
    }

    window.addEventListener('touchmove', () => {
        if (abProbe.activeStroke) abProbe.winMoves++;
    }, { capture: true, passive: true });

    function startStrokeRafWatch(st) {
        let prev = performance.now();
        function step(now) {
            if (abProbe.activeStroke !== st) return;
            const gap = Math.round(now - prev);
            if (gap > st.maxRafGapMs) st.maxRafGapMs = gap;
            prev = now;
            requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
    }

    function markWriterResponded(outcome, char) {
        const st = abProbe.activeStroke || abProbe.lastFinishedStroke;
        if (!st || st.reported) return;
        st.reported = true;
        clearTimeout(st.silentTimer);
        abProbe.strokeLogs = abProbe.strokeLogs || [];
        abProbe.strokeLogs.push({
            host: location.hostname,
            char,
            outcome,
            durMs: st.durMs || Math.round(performance.now() - st.t0),
            pts: st.pts,
            pxLen: Math.round(st.pxLen),
            maxRafGapMs: st.maxRafGapMs,
            maxInputDelayMs: st.maxInputDelayMs,
            droppedMoves: Math.max(0, abProbe.winMoves - abProbe.targetMoves),
            outsideMutations: st.outsideMutations,
            longTasks: st.longTasks
        });
    }

    const hwDataCache = new Map();
    function preloadHwChars(chars) {
        chars.forEach((ch) => {
            if (hwDataCache.has(ch)) return;
            const pr = httpGetText(DEV_BASE + '/hw-data/' + encodeURIComponent(ch))
                .then(txt => JSON.parse(txt))
                .catch(() => null);
            hwDataCache.set(ch, pr);
        });
    }

    function startQuizQueue(chars, runs = 1) {
        preloadHwChars(chars);
        totalRuns = runs; telemetry = []; lastReportJson = ''; queue = [];
        for (let r = 1; r <= totalRuns; r++) chars.forEach((ch, idx) => queue.push({ char: ch, run: r, indexInRun: idx + 1, totalInRun: chars.length }));
        currentIndex = 0; runNextItem();
    }

    let quizGen = 0;
    function runNextItem() {
        const myGen = ++quizGen;
        if (currentIndex >= queue.length) { refreshJsonView(); switchTab('json'); return; }
        const item = queue[currentIndex];
        modalEl.querySelector('#bhm-hud-progress').textContent = `${item.indexInRun} / ${item.totalInRun}`;
        modalEl.querySelector('#bhm-hud-run').textContent = `Прогон ${item.run}/${totalRuns}`;
        modalEl.querySelector('#bhm-hud-mistakes').textContent = 'Ошибки: 0';
        renderChips(activeChars, item.char);
        if (currentIndex > 0) loadBkrsForChar(item.char, Boolean(lastPhraseQuery));

        if (writer && typeof writer.cancelQuiz === 'function') {
            try { writer.cancelQuiz(); } catch (_) {}
            writer = null;
        }
        const wrap = modalEl.querySelector('#bhm-canvas-wrap');
        const target = modalEl.querySelector('#bhm-writer-target');
        target.innerHTML = '';

        if (!wrap.dataset.abBound) {
            wrap.dataset.abBound = '1';
            wrap.addEventListener('touchstart', (e) => {
                if (e.touches && e.touches.length > 1) {
                    e.stopImmediatePropagation();
                    e.preventDefault();
                    return;
                }
                const t = e.touches[0];
                const delay = e.timeStamp ? Math.max(0, Math.round(performance.now() - e.timeStamp)) : 0;
                const st = {
                    char: wrap.dataset.curChar || '',
                    t0: performance.now(),
                    durMs: 0,
                    pts: 1,
                    pxLen: 0,
                    lastX: t ? t.clientX : 0,
                    lastY: t ? t.clientY : 0,
                    maxRafGapMs: 0,
                    maxInputDelayMs: delay,
                    outsideMutations: 0,
                    longTasks: [],
                    reported: false,
                    silentTimer: null
                };
                abProbe.winMoves = 0;
                abProbe.targetMoves = 0;
                abProbe.activeStroke = st;
                startStrokeRafWatch(st);
            }, { capture: true, passive: false });

            wrap.addEventListener('touchmove', (e) => {
                if (e.cancelable) e.preventDefault();
                const st = abProbe.activeStroke;
                if (!st) return;
                abProbe.targetMoves++;
                const delay = e.timeStamp ? Math.max(0, Math.round(performance.now() - e.timeStamp)) : 0;
                if (delay > st.maxInputDelayMs) st.maxInputDelayMs = delay;
                const t = e.touches[0];
                if (t) {
                    st.pts++;
                    st.pxLen += Math.hypot(t.clientX - st.lastX, t.clientY - st.lastY);
                    st.lastX = t.clientX;
                    st.lastY = t.clientY;
                }
            }, { passive: true });

            const finishTouch = (evName) => {
                const st = abProbe.activeStroke;
                if (!st) return;
                st.durMs = Math.round(performance.now() - st.t0);
                abProbe.activeStroke = null;
                abProbe.lastFinishedStroke = st;
                st.silentTimer = setTimeout(() => {
                    if (st.reported) return;
                    st.reported = true;
                    abProbe.strokeLogs = abProbe.strokeLogs || [];
                    abProbe.strokeLogs.push({ type: 'silent',
                        host: location.hostname,
                        char: st.char,
                        endEvent: evName,
                        durMs: st.durMs,
                        pts: st.pts,
                        pxLen: Math.round(st.pxLen),
                        maxRafGapMs: st.maxRafGapMs,
                        maxInputDelayMs: st.maxInputDelayMs,
                        droppedMoves: Math.max(0, abProbe.winMoves - abProbe.targetMoves),
                        outsideMutations: st.outsideMutations,
                        longTasks: st.longTasks
                    });
                }, 250);
            };
            wrap.addEventListener('touchend', () => finishTouch('touchend'), { passive: true });
            wrap.addEventListener('touchcancel', () => finishTouch('touchcancel'), { passive: true });
        }
        wrap.dataset.curChar = item.char;

        const availW = Math.min(wrap.clientWidth || 320, window.innerWidth - 44);
        const size = Math.max(220, Math.min(availW, 360));
        drawGrid(size);

        ensureHW((hwRef) => {
            if (!hwRef) { target.textContent = 'HanziWriter не загрузился'; return; }
            const charStartTime = performance.now();
            let lastStrokeTime = charStartTime;
            const strokeLatencies = [], strokeMistakes = {};
            let backwardsCount = 0;

            const t0 = performance.now();
            if (myGen !== quizGen) return;
            target.innerHTML = '';
            writer = hwRef.create('bhm-writer-target', item.char, {
                renderer: 'canvas', width: size, height: size, padding: 12, showCharacter: false, showOutline: false, showHintAfterMisses: 1,
                highlightOnComplete: true, strokeColor: '#e0e0e0', drawingColor: '#4fc3f7', highlightColor: '#ff7043',
                highlightCompleteColor: '#66bb6a', drawingWidth: 14, leniency: 1.15,
                charDataLoader: (char, onComplete) => {
                    const cached = hwDataCache.get(char);
                    const req = cached || httpGetText(DEV_BASE + '/hw-data/' + encodeURIComponent(char)).then(txt => JSON.parse(txt));
                    req.then(json => {
                        if (!json) return;
                        logDev('hw_chardata_ok', { char, strokes: json.strokes?.length || 0, cached: Boolean(cached) });
                        onComplete(json);
                    }).catch(e => logDev('hw_chardata_err', { char, error: e.message }));
                }
            });

            logDev('hw_created', { char: item.char, createMs: Math.round(performance.now() - t0), renderer: 'canvas' });
            writer.quiz({
                onMistake: (s) => {
                    markWriterResponded('mistake', item.char);
                    modalEl.querySelector('#bhm-hud-mistakes').textContent = `Ошибки: ${s.totalMistakes}`;
                    strokeMistakes[s.strokeNum] = (strokeMistakes[s.strokeNum] || 0) + 1;
                    if (s.isBackwards) backwardsCount++;
                },
                onCorrectStroke: () => {
                    markWriterResponded('correct', item.char);
                    const now = performance.now();
                    strokeLatencies.push(Math.round(now - lastStrokeTime));
                    lastStrokeTime = now;
                },
                onComplete: (summary) => {
                    telemetry.push({
                        char: item.char, run: item.run, totalMistakes: summary.totalMistakes,
                        durationMs: Math.round(performance.now() - charStartTime),
                        strokeCount: strokeLatencies.length, strokeLatenciesMs: strokeLatencies,
                        mistakesPerStroke: strokeMistakes, backwardsStrokes: backwardsCount
                    });
                    if (abProbe.strokeLogs && abProbe.strokeLogs.length) {
                        logDev('hw_char_perf', { char: item.char, strokes: abProbe.strokeLogs.splice(0) });
                    }
                    setTimeout(() => { currentIndex++; runNextItem(); }, 300);
                }
            });
        });
    }

    let lastOpenTs = 0;
    function openModalWithSelection(selectionText) {
        const now = Date.now();
        if (now - lastOpenTs < 300) return;
        lastOpenTs = now;
        const chars = extractHanChars(selectionText);
        if (!chars.length) return;
        createModal();
        activeChars = chars;
        modalEl.querySelector('#bhm-chars-input').value = chars.join(', ');
        modalEl.classList.add('open');
        switchTab('quiz');
        renderChips(chars, chars[0]);
        loadBkrsForChar(selectionText.trim());
        startQuizQueue(chars, 1);
    }

    let selOverlayEl = null, activeRange = null, isPointerSelecting = false;
    function removeSelOverlay() { if (selOverlayEl) { selOverlayEl.remove(); selOverlayEl = null; } }

    function adjustRange(dir, delta) {
        if (!activeRange) return;
        const sel = window.getSelection();
        if (!sel) return;
        try {
            const r = activeRange.cloneRange();
            if (dir === 'left') {
                if (delta > 0 && r.startContainer.nodeType === Node.TEXT_NODE && r.startOffset > 0) r.setStart(r.startContainer, r.startOffset - 1);
                else if (delta < 0 && r.startContainer.nodeType === Node.TEXT_NODE && r.startOffset + 1 < r.endOffset) r.setStart(r.startContainer, r.startOffset + 1);
            } else {
                if (delta > 0 && r.endContainer.nodeType === Node.TEXT_NODE && r.endOffset < r.endContainer.length) r.setEnd(r.endContainer, r.endOffset + 1);
                else if (delta < 0 && r.endContainer.nodeType === Node.TEXT_NODE && r.endOffset - 1 > r.startOffset) r.setEnd(r.endContainer, r.endOffset - 1);
            }
            sel.removeAllRanges(); sel.addRange(r); activeRange = r;
            const upd = readSelectionText();
            if (upd && HAN_REGEX.test(upd)) { currentSelectionText = upd; renderSelOverlay(r, upd); }
        } catch (e) { logDev('sel_adjust_err', { error: e.message }); }
    }

    function renderSelOverlay(range, text) {
        const rect = range.getBoundingClientRect();
        if (!rect || (rect.width === 0 && rect.height === 0)) return;
        removeSelOverlay();
        const box = document.createElement('div');
        Object.assign(box.style, {
            position: 'fixed', zIndex: '2147483646',
            left: `${Math.max(8, Math.min(window.innerWidth - 280, rect.left))}px`,
            top: `${Math.min(window.innerHeight - 64, Math.max(88, rect.bottom + 48))}px`,
            display: 'inline-flex', alignItems: 'center', gap: '4px', padding: '4px 6px',
            borderRadius: '10px', background: 'rgba(24,28,36,0.96)', border: '1px solid #4fc3f7',
            boxShadow: '0 4px 16px rgba(0,0,0,0.45)', color: '#fff', fontFamily: 'sans-serif',
            fontSize: '14px', userSelect: 'none', touchAction: 'manipulation'
        });
        const mkAdj = (lbl, fn) => {
            const b = document.createElement('button'); b.textContent = lbl;
            Object.assign(b.style, { padding: '4px 7px', borderRadius: '6px', border: '1px solid #3a4a5e', background: '#222b38', color: '#90caf9', fontSize: '12px', fontWeight: 'bold', cursor: 'pointer' });
            b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); fn(); });
            return b;
        };
        const mainBtn = document.createElement('div');
        mainBtn.textContent = text.length > 14 ? text.slice(0, 14) + '…' : text;
        Object.assign(mainBtn.style, { padding: '4px 10px', borderRadius: '6px', background: '#1565c0', color: '#fff', fontWeight: 'bold', cursor: 'pointer', maxWidth: '150px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
        mainBtn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); const c = currentSelectionText || text; removeSelOverlay(); openModalWithSelection(c); });
        box.append(mkAdj('◀+', () => adjustRange('left', 1)), mkAdj('▶-', () => adjustRange('left', -1)), mainBtn, mkAdj('-◀', () => adjustRange('right', -1)), mkAdj('+▶', () => adjustRange('right', 1)));
        document.body.appendChild(box);
        selOverlayEl = box;
    }

    function handleSelection() {
        if (modalEl && modalEl.classList.contains('open')) return;
        const text = readSelectionText();
        if (!text || !HAN_REGEX.test(text)) { removeSelOverlay(); activeRange = null; return; }
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) { activeRange = sel.getRangeAt(0).cloneRange(); currentSelectionText = text; renderSelOverlay(activeRange, text); }
    }

    document.addEventListener('touchstart', e => { if (selOverlayEl && selOverlayEl.contains(e.target)) return; isPointerSelecting = true; clearTimeout(selectionDebounceTimer); }, { capture: true, passive: true });
    document.addEventListener('mousedown', e => { if (selOverlayEl && selOverlayEl.contains(e.target)) return; isPointerSelecting = true; clearTimeout(selectionDebounceTimer); }, true);
    document.addEventListener('touchend', e => { if (selOverlayEl && selOverlayEl.contains(e.target)) return; isPointerSelecting = false; clearTimeout(selectionDebounceTimer); selectionDebounceTimer = setTimeout(handleSelection, 300); }, { capture: true, passive: true });
    document.addEventListener('mouseup', e => { if (selOverlayEl && selOverlayEl.contains(e.target)) return; isPointerSelecting = false; clearTimeout(selectionDebounceTimer); selectionDebounceTimer = setTimeout(handleSelection, 120); }, true);
    document.addEventListener('selectionchange', () => { clearTimeout(selectionDebounceTimer); selectionDebounceTimer = setTimeout(handleSelection, isPointerSelecting ? 600 : 350); });

    logDev('payload_boot', { href: location.href, fromNextClean: true });
})(typeof GM_xmlhttpRequest !== 'undefined' ? GM_xmlhttpRequest : null, typeof HanziWriter !== 'undefined' ? HanziWriter : null);
