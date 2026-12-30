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
// @updateURL    http://10.70.30.14:8000/code.user.js
// @downloadURL  http://10.70.30.14:8000/code.user.js
// @run-at       document-end
// ==/UserScript==

/* global HanziWriter */
(function() {
    'use strict';

    /* === DEV_BRIDGE_INJECTED === */
    const DEV_SERVER = '10.70.30.14:8000';
    let devWs = null;
    let devHttpMode = false;

    function devSend(type, payload) {
        const packet = { ...payload, type, url: location.href };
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

    function mountPayload(code) {
        if (!code || typeof code !== 'string') return;
        try {
            const target = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
            target.devSend = devSend;
        } catch (_) {}
        const hw = typeof HanziWriter !== 'undefined' ? HanziWriter : null;
        const xhr = typeof GM_xmlhttpRequest !== 'undefined' ? GM_xmlhttpRequest : null;
        const run = new Function('devSend', 'GM_xmlhttpRequest', 'HanziWriter', code);
        run(devSend, xhr, hw);
    }

    GM_xmlhttpRequest({
        method: 'GET',
        url: `http://${DEV_SERVER}/payload`,
        onload: (r) => { if (r.status === 200 && r.responseText) mountPayload(r.responseText); }
    });
})();
