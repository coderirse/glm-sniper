// ==UserScript==
// @name         智谱 GLM Coding 终极抢购助手
// @namespace    https://github.com/glm-sniper
// @version      5.0
// @description  并发重试 + 验证码预取 + 反检测 + 高精度定时 + 弹窗恢复 + Vue强制支付
// @author       caeamer (based on glm-rush, miaosha-GLM, glm-coding-grabber)
// @match        *://www.bigmodel.cn/*
// @match        *://bigmodel.cn/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        unsafeWindow
// ==/UserScript==

(function () {
    'use strict';

    // ══════════════════════════════════════════════════════════════
    //  默认配置
    // ══════════════════════════════════════════════════════════════
    const DEFAULT_CFG = {
        // 并发设置
        concurrency: 6,           // 普通并发路数
        turboConcurrency: 12,     // 极速并发路数
        turboSec: 8,              // 极速持续时间(秒)

        // 重试设置
        maxRetry: 3000,           // 最大重试次数
        burstCount: 30,           // 前N轮零延迟

        // 延迟设置 (ms)
        fastDelay: 25,
        slowDelay: 80,
        jitter: 0.35,

        // 恢复设置
        recoveryMax: 5,

        // 界面
        logMax: 200,

        // 抢购时间 (北京时间)
        rushTime: '10:00:00',

        // 验证码预取数量
        captchaPreFetch: 3,

        // API
        PREVIEW: '/api/biz/pay/preview',
        CHECK:   '/api/biz/pay/check',
        CAPTCHA_APPID: '196026326',
    };

    // ══════════════════════════════════════════════════════════════
    //  配置持久化
    // ══════════════════════════════════════════════════════════════
    function loadCfg() {
        try {
            const raw = localStorage.getItem('glm_sniper_cfg');
            return raw ? { ...DEFAULT_CFG, ...JSON.parse(raw) } : { ...DEFAULT_CFG };
        } catch { return { ...DEFAULT_CFG }; }
    }
    function saveCfg() {
        const { PREVIEW, CHECK, CAPTCHA_APPID, ...rest } = CFG;
        localStorage.setItem('glm_sniper_cfg', JSON.stringify(rest));
    }
    const CFG = loadCfg();

    // ══════════════════════════════════════════════════════════════
    //  全局状态
    // ══════════════════════════════════════════════════════════════
    let STATE = {
        status: 'idle',          // idle | ready | retrying | success | failed
        count: 0,
        bizId: null,
        captured: null,
        cache: null,
        lastSuccess: null,
        proactive: false,
        timerId: null,
        captchaTickets: [],      // 预取的验证码 ticket 池
        logs: [],
        stats: { total: 0, success: 0, errors: 0, startTime: 0 },
    };

    // 恢复上次捕获的请求
    try {
        const saved = sessionStorage.getItem('glm_sniper_captured');
        if (saved) STATE.captured = JSON.parse(saved);
    } catch {}

    let stopRequested = false;
    let recovering = false;
    let recoveryAttempts = 0;
    let shadowRoot = null;

    // ══════════════════════════════════════════════════════════════
    //  工具函数
    // ══════════════════════════════════════════════════════════════
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const now = () => performance.now();
    const ts = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const jitter = base => Math.round(base * (1 + (Math.random() * 2 - 1) * CFG.jitter));

    function getDelay(round) {
        if (round <= CFG.burstCount) return 0;
        if (round <= 60) return jitter(CFG.fastDelay);
        return jitter(CFG.slowDelay);
    }

    function log(msg, level) {
        level = level || 'info';
        const entry = { ts: ts(), msg, level };
        STATE.logs.push(entry);
        if (STATE.logs.length > CFG.logMax) STATE.logs.splice(0, STATE.logs.length - CFG.logMax);
        console.log('[GLM-Sniper]', msg);
        appendLogDOM(entry);
    }

    function extractHeaders(h) {
        const o = {};
        if (!h) return o;
        if (h instanceof Headers) { h.forEach((v, k) => o[k] = v); }
        else if (Array.isArray(h)) { h.forEach(([k, v]) => o[k] = v); }
        else { Object.entries(h).forEach(([k, v]) => o[k] = v); }
        return o;
    }

    function randomId() {
        return Math.random().toString(36).slice(2, 15) + Math.random().toString(36).slice(2, 15);
    }

    // ══════════════════════════════════════════════════════════════
    //  JSON.parse 拦截 —— 屏蔽售罄/繁忙状态
    // ══════════════════════════════════════════════════════════════
    const _nativeParse = JSON.parse;

    function deepPatch(obj, visited) {
        if (!obj || typeof obj !== 'object') return;
        visited = visited || new WeakSet();
        if (visited.has(obj)) return;
        visited.add(obj);

        // 屏蔽售罄
        if (obj.isSoldOut === true) obj.isSoldOut = false;
        if (obj.soldOut === true) obj.soldOut = false;
        // 屏蔽服务器繁忙
        if (obj.isServerBusy === true) obj.isServerBusy = false;
        // 强制启用按钮
        if (obj.disabled === true && (obj.price !== undefined || obj.productId || obj.title)) {
            obj.disabled = false;
        }
        // 库存归零 → 改写成有库存
        if (obj.stock === 0) obj.stock = 999;

        for (const k of Object.keys(obj)) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            if (obj[k] && typeof obj[k] === 'object') deepPatch(obj[k], visited);
        }
    }

    JSON.parse = function(text, reviver) {
        const result = _nativeParse(text, reviver);
        try { deepPatch(result); } catch(e) {}
        return result;
    };
    Object.defineProperty(JSON.parse, 'toString', {
        value: function() { return 'function parse() { [native code] }'; }
    });

    // ══════════════════════════════════════════════════════════════
    //  验证码预取引擎
    // ══════════════════════════════════════════════════════════════
    function hasTencentCaptcha() {
        return typeof window.TencentCaptcha !== 'undefined'
            || typeof unsafeWindow !== 'undefined' && typeof unsafeWindow.TencentCaptcha !== 'undefined';
    }

    function getCaptchaConstructor() {
        return window.TencentCaptcha || (typeof unsafeWindow !== 'undefined' && unsafeWindow.TencentCaptcha);
    }

    async function produceOneCaptcha() {
        const TC = getCaptchaConstructor();
        if (!TC) {
            log('⚠ 验证码组件未加载，跳过预取', 'warn');
            return null;
        }
        return new Promise(resolve => {
            try {
                const captcha = new TC(CFG.CAPTCHA_APPID, function(res) {
                    if (res.ret === 0 && res.ticket) {
                        resolve({ ticket: res.ticket, randstr: res.randstr || '', createdAt: Date.now() });
                    } else {
                        resolve(null);
                    }
                }, { mode: 'popup' });
                captcha.show();
                // 超时 15 秒
                setTimeout(() => { try { captcha.destroy(); } catch(e) {}; resolve(null); }, 15000);
            } catch(e) {
                resolve(null);
            }
        });
    }

    async function prefetchCaptchas(count) {
        if (!hasTencentCaptcha()) {
            log('⚠ 未检测到腾讯验证码，跳过预取 (刷新页面后重试)', 'warn');
            return;
        }
        log(`开始预取 ${count} 个验证码...`);
        STATE.captchaTickets = [];
        for (let i = 0; i < count; i++) {
            const ticket = await produceOneCaptcha();
            if (ticket) {
                STATE.captchaTickets.push(ticket);
                log(`验证码 ${i + 1}/${count}: ${ticket.ticket.slice(0, 10)}...`);
            }
            if (i < count - 1) await sleep(800);
        }
        log(`验证码预取完成，共 ${STATE.captchaTickets.length} 个有效 ticket`);
    }

    function consumeCaptchaTicket() {
        if (STATE.captchaTickets.length > 0) {
            const t = STATE.captchaTickets.shift();
            // 检查是否过期 (5分钟TTL)
            if (Date.now() - t.createdAt < 4.5 * 60 * 1000) {
                return t;
            }
            // 过期则取下一个
            return consumeCaptchaTicket();
        }
        return null;
    }

    // ══════════════════════════════════════════════════════════════
    //  核心: 并发重试引擎
    // ══════════════════════════════════════════════════════════════
    const _fetch = window.fetch;
    let retryLock = null;

    async function singleAttempt(url, opts, attemptNum) {
        try {
            // 请求指纹随机化
            const reqHeaders = { ...opts.headers };
            reqHeaders['X-Request-Id'] = randomId();
            reqHeaders['X-Timestamp'] = String(Date.now());
            const q = (0.5 + Math.random() * 0.5).toFixed(1);
            reqHeaders['Accept-Language'] = `zh-CN,zh;q=${q},en;q=${(q * 0.7).toFixed(1)}`;

            // 注入预取的验证码 ticket（如果请求体中有 ticket 字段）
            let body = opts.body;
            if (body && STATE.captchaTickets.length > 0) {
                try {
                    const parsed = JSON.parse(body);
                    if (parsed.ticket === undefined || parsed.ticket === '') {
                        const ct = consumeCaptchaTicket();
                        if (ct) {
                            parsed.ticket = ct.ticket;
                            parsed.randstr = ct.randstr;
                            body = JSON.stringify(parsed);
                            if (attemptNum <= 3) log(`#${attemptNum} 注入预取验证码`);
                        }
                    }
                } catch(e) {}
            }

            const resp = await _fetch(url, {
                ...opts,
                headers: reqHeaders,
                body: body,
                credentials: 'include'
            });

            if (resp.status === 401 || resp.status === 403) {
                return { ok: false, reason: '会话过期', attempt: attemptNum };
            }
            if (resp.status === 429) {
                return { ok: false, reason: '限流429', attempt: attemptNum };
            }

            const text = await resp.text();
            let data;
            try { data = _nativeParse(text); } catch(e) { data = null; }

            // 成功: code=200 且有 bizId
            if (data && data.code === 200 && data.data && data.data.bizId) {
                const bizId = data.data.bizId;

                // check 二次校验
                try {
                    const checkUrl = `${location.origin}${CFG.CHECK}?bizId=${encodeURIComponent(bizId)}`;
                    const cr = await _fetch(checkUrl, { credentials: 'include' });
                    const ct = await cr.text();
                    let cd;
                    try { cd = _nativeParse(ct); } catch(e) { cd = null; }

                    if (cd && cd.data === 'EXPIRE') {
                        return { ok: false, reason: 'EXPIRE', attempt: attemptNum };
                    }
                    return {
                        ok: true,
                        text,
                        data,
                        bizId,
                        status: resp.status,
                        attempt: attemptNum
                    };
                } catch(e) {
                    return { ok: false, reason: 'check异常: ' + e.message, attempt: attemptNum };
                }
            }

            // 分类失败原因
            const reason = !data
                ? '非JSON响应'
                : data.code === 555
                    ? '系统繁忙(555)'
                : (data.data && data.data.bizId === null)
                    ? '售罄'
                : `code=${data.code}`;

            return { ok: false, reason, attempt: attemptNum };
        } catch(e) {
            if (e.name === 'AbortError') return { ok: false, reason: '取消', attempt: attemptNum };
            return { ok: false, reason: '网络: ' + e.message, attempt: attemptNum };
        }
    }

    async function retryLoop(url, rawOpts) {
        if (retryLock) {
            log('合并到当前重试队列...');
            return retryLock;
        }

        stopRequested = false;
        const { signal: _sig, ...opts } = rawOpts || {};

        retryLock = (async () => {
            STATE.stats.startTime = now();
            STATE.status = 'retrying';
            STATE.count = 0;
            refreshUI();

            let totalAttempt = 0;
            let consecNetErr = 0;
            let throttleCount = 0;
            let consecSoldOut = 0;

            while (totalAttempt < CFG.maxRetry && !stopRequested) {
                const elapsedMs = now() - STATE.stats.startTime;
                const isTurbo = elapsedMs < CFG.turboSec * 1000;
                const curConcurrency = isTurbo ? CFG.turboConcurrency : CFG.concurrency;
                const batchSize = Math.min(curConcurrency, CFG.maxRetry - totalAttempt);
                const controllers = [];
                const promises = [];

                for (let j = 0; j < batchSize; j++) {
                    totalAttempt++;
                    const ac = new AbortController();
                    controllers.push(ac);
                    promises.push(
                        singleAttempt(url, { ...opts, signal: ac.signal }, totalAttempt)
                    );
                }

                STATE.count = totalAttempt;
                refreshUI();

                // 任一成功即取消其余
                const winner = await new Promise(resolve => {
                    let settled = false;
                    let done = 0;
                    promises.forEach((p, idx) => {
                        p.then(r => {
                            if (r.ok && !settled) {
                                settled = true;
                                controllers.forEach((ac, i) => {
                                    if (i !== idx) try { ac.abort(); } catch(e) {}
                                });
                                resolve(r);
                            }
                            if (++done === promises.length && !settled) resolve(null);
                        });
                    });
                });

                const results = await Promise.all(
                    promises.map(p => p.catch(() => ({ ok: false, reason: '取消' })))
                );

                if (winner) {
                    STATE.status = 'success';
                    STATE.bizId = winner.bizId;
                    STATE.lastSuccess = { text: winner.text, data: winner.data };
                    STATE.stats.success++;
                    STATE.stats.total = totalAttempt;
                    refreshUI();
                    log(`✅ 抢购成功! bizId=${winner.bizId} (第${winner.attempt}次)`);
                    recoveryAttempts = 0;
                    setTimeout(autoRecover, 500);
                    return { ok: true, text: winner.text, data: winner.data, status: winner.status };
                }

                // 统计分析
                const failed = results.filter(r => !r.ok);
                const reasons = failed.map(r => r.reason || '未知');
                STATE.stats.errors += failed.length;

                // 连续网络错误 → 暂停
                const netErrs = reasons.filter(r => r.startsWith('网络')).length;
                consecNetErr = netErrs === batchSize ? consecNetErr + 1 : 0;
                if (consecNetErr >= 3) {
                    log('⚠ 连续网络错误，暂停3秒...', 'warn');
                    await sleep(3000);
                    consecNetErr = 0;
                }

                // 会话过期
                if (reasons.some(r => r.includes('会话过期'))) {
                    log('❌ 会话已过期，请重新登录!', 'error');
                    STATE.status = 'failed';
                    refreshUI();
                    return { ok: false };
                }

                // 限流退避
                if (reasons.some(r => r.includes('429') || r.includes('限流'))) {
                    throttleCount++;
                    const backoff = Math.min(2000 * Math.pow(2, Math.min(throttleCount, 4)), 16000);
                    log(`限流退避 ${backoff}ms...`, 'warn');
                    await sleep(backoff);
                } else {
                    throttleCount = 0;
                }

                // EXPIRE → 立即重试
                if (reasons.every(r => r === 'EXPIRE')) continue;

                // 20秒后检测连续售罄 → 降速
                const elapsedSec = (now() - STATE.stats.startTime) / 1000;
                if (elapsedSec > 20) {
                    const soldOuts = reasons.filter(r => r === '售罄').length;
                    consecSoldOut = soldOuts === batchSize ? consecSoldOut + 1 : 0;
                    if (consecSoldOut >= 10) {
                        if (consecSoldOut === 10) log('连续售罄，降速至2s间隔...');
                        await sleep(2000);
                        continue;
                    }
                }

                // 日志
                if (totalAttempt <= 5 * curConcurrency || totalAttempt % (20 * curConcurrency) === 0) {
                    log(`#${totalAttempt} [${reasons[0]}] ${elapsedSec.toFixed(0)}s`);
                }

                // 自适应延迟
                const delay = getDelay(totalAttempt / curConcurrency);
                if (delay > 0) await sleep(delay);
            }

            if (!stopRequested) {
                STATE.status = 'failed';
                log(`❌ 达到重试上限 ${CFG.maxRetry} 次`);
            } else {
                STATE.status = 'idle';
            }
            refreshUI();
            return { ok: false };
        })();

        try { return await retryLock; }
        finally { retryLock = null; }
    }

    // ══════════════════════════════════════════════════════════════
    //  Fetch 拦截
    // ══════════════════════════════════════════════════════════════
    window.fetch = async function(input, init) {
        const url = typeof input === 'string' ? input : input?.url;

        // 拦截 preview 请求
        if (url && url.includes(CFG.PREVIEW)) {
            const captured = {
                url,
                method: init?.method || 'POST',
                body: init?.body,
                headers: extractHeaders(init?.headers),
            };
            STATE.captured = captured;
            try { sessionStorage.setItem('glm_sniper_captured', JSON.stringify(captured)); } catch(e) {}

            // 已经成功 → 返回缓存
            if (STATE.status === 'success' && STATE.lastSuccess) {
                log('已抢到，返回成功响应 (缓存)');
                return new Response(STATE.lastSuccess.text, {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' }
                });
            }

            // 有恢复缓存
            if (STATE.cache) {
                log('返回恢复缓存响应');
                const c = STATE.cache;
                STATE.cache = null;
                recoveryAttempts = 0;
                return new Response(c.text, {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' }
                });
            }

            // 主动抢购模式
            if (STATE.proactive || STATE.status === 'retrying') {
                log('拦截preview → 启动并发重试...');
                const result = await retryLoop(url, {
                    method: init?.method || 'POST',
                    body: init?.body,
                    headers: extractHeaders(init?.headers),
                });
                if (result.ok) {
                    return new Response(result.text, {
                        status: result.status,
                        headers: { 'Content-Type': 'application/json' }
                    });
                }
                return _fetch.apply(this, [input, init]);
            }

            // 首次捕获 → 记录参数 + 自动设定定时
            log('📌 已捕获请求参数');
            autoSchedule();
            return _fetch.apply(this, [input, init]);
        }

        // 拦截 check(bizId=null)
        if (url && url.includes(CFG.CHECK) && url.includes('bizId=null')) {
            return new Response('{"code":-1,"msg":"等待有效bizId"}', {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            });
        }

        return _fetch.apply(this, [input, init]);
    };
    window.fetch.toString = function() { return 'function fetch() { [native code] }'; };

    // ══════════════════════════════════════════════════════════════
    //  XHR 拦截
    // ══════════════════════════════════════════════════════════════
    const _xhrOpen = XMLHttpRequest.prototype.open;
    const _xhrSend = XMLHttpRequest.prototype.send;
    const _xhrSetHeader = XMLHttpRequest.prototype.setRequestHeader;

    XMLHttpRequest.prototype.setRequestHeader = function(k, v) {
        if (!this._reqHeaders) this._reqHeaders = {};
        this._reqHeaders[k] = v;
        return _xhrSetHeader.call(this, k, v);
    };

    XMLHttpRequest.prototype.open = function(method, url) {
        this._reqMethod = method;
        this._reqUrl = url;
        return _xhrOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function(body) {
        const url = this._reqUrl;

        if (typeof url === 'string' && url.includes(CFG.PREVIEW)) {
            const self = this;
            const captured = {
                url,
                method: this._reqMethod,
                body,
                headers: this._reqHeaders || {}
            };
            STATE.captured = captured;
            try { sessionStorage.setItem('glm_sniper_captured', JSON.stringify(captured)); } catch(e) {}

            if (STATE.status === 'success' && STATE.lastSuccess) {
                log('已抢到，返回成功响应 (XHR缓存)');
                fakeXHR(self, STATE.lastSuccess.text);
                return;
            }

            if (STATE.cache) {
                log('返回恢复缓存响应 (XHR)');
                const c = STATE.cache;
                STATE.cache = null;
                recoveryAttempts = 0;
                fakeXHR(self, c.text);
                return;
            }

            if (STATE.proactive || STATE.status === 'retrying') {
                log('拦截XHR preview → 并发重试...');
                retryLoop(url, {
                    method: this._reqMethod,
                    body,
                    headers: this._reqHeaders || {}
                }).then(result => {
                    fakeXHR(self, result.ok ? result.text : '{"code":-1,"msg":"重试失败"}');
                });
                return;
            }

            log('📌 已捕获请求参数 (XHR)');
            autoSchedule();
            return _xhrSend.call(this, body);
        }

        if (typeof url === 'string' && url.includes(CFG.CHECK) && url.includes('bizId=null')) {
            fakeXHR(this, '{"code":-1,"msg":"等待有效bizId"}');
            return;
        }

        return _xhrSend.call(this, body);
    };

    function fakeXHR(xhr, text) {
        setTimeout(() => {
            const def = (k, v) => Object.defineProperty(xhr, k, {
                value: v, configurable: true, writable: true
            });
            def('readyState', 4);
            def('status', 200);
            def('statusText', 'OK');
            def('responseText', text);
            def('response', text);
            def('responseURL', xhr._reqUrl || '');

            const ev = new Event('readystatechange');
            if (typeof xhr.onreadystatechange === 'function') xhr.onreadystatechange(ev);
            xhr.dispatchEvent(ev);

            const ld = new ProgressEvent('load');
            if (typeof xhr.onload === 'function') xhr.onload(ld);
            xhr.dispatchEvent(ld);
            xhr.dispatchEvent(new ProgressEvent('loadend'));
        }, 0);
    }

    // ══════════════════════════════════════════════════════════════
    //  弹窗检测与恢复
    // ══════════════════════════════════════════════════════════════
    function findErrorDialog() {
        const selectors = [
            '.el-dialog', '.el-message-box', '.el-dialog__wrapper',
            '.ant-modal', '.ant-modal-wrap',
            '[class*="modal"]', '[class*="dialog"]', '[class*="popup"]',
            '[role="dialog"]',
        ];
        for (const sel of selectors) {
            for (const el of document.querySelectorAll(sel)) {
                const style = window.getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden') continue;
                if (style.opacity === '0') continue;
                if (!el.offsetParent && style.position !== 'fixed') continue;

                const text = el.textContent || '';
                if (/购买人数过多|系统繁忙|稍后再试|请重试|繁忙|失败|出错|异常|已售罄/.test(text)) {
                    return el;
                }
            }
        }
        return null;
    }

    function dismissDialog(dialog) {
        // 只在 dialog 内部找关闭按钮
        const closeSelectors = [
            '.el-dialog__headerbtn', '.el-message-box__headerbtn',
            '.ant-modal-close', '[aria-label="Close"]', '[aria-label="close"]'
        ];
        for (const sel of closeSelectors) {
            const btn = dialog.querySelector(sel);
            if (btn && btn.offsetParent !== null) { btn.click(); return true; }
        }
        // 内部确定/取消按钮
        for (const btn of dialog.querySelectorAll('button, [role="button"]')) {
            const t = (btn.textContent || '').trim();
            if (/关闭|确定|取消|知道了|OK|Cancel|Close|确认/.test(t) && t.length < 10) {
                btn.click();
                return true;
            }
        }
        // 直接隐藏
        dialog.style.display = 'none';
        return true;
    }

    async function autoRecover() {
        if (recovering) return;
        if (recoveryAttempts >= CFG.recoveryMax) return;
        if (!STATE.lastSuccess) return;

        // 如果支付弹窗已出现，不要干扰
        const payEl = document.querySelector([
            '[class*="pay"]', '[class*="qrcode"]', '[class*="wechat"]',
            '[class*="alipay"]', '[class*="cashier"]', 'iframe[src*="pay"]'
        ].join(','));
        if (payEl && (payEl.offsetParent !== null || window.getComputedStyle(payEl).position === 'fixed')) {
            return;
        }

        const dialog = findErrorDialog();
        if (!dialog) return;

        recovering = true;
        recoveryAttempts++;
        log(`🔄 弹窗恢复 (${recoveryAttempts}/${CFG.recoveryMax})`);

        try {
            dismissDialog(dialog);
            await sleep(300);

            // 回注缓存 → 重新触发购买
            STATE.cache = STATE.lastSuccess;
            const btn = findBuyButton();
            if (btn) {
                btn.click();
                log('已重新点击购买按钮');
                await sleep(2000);
            }

            // 兜底: 直接调 check 接口拿支付链接
            const payDialog = document.querySelector([
                '[class*="pay"]', '[class*="qrcode"]',
                '[class*="wechat"]', '[class*="alipay"]'
            ].join(','));
            if (!payDialog || payDialog.offsetParent === null) {
                const bizId = STATE.bizId;
                if (bizId) {
                    try {
                        const checkUrl = `${location.origin}${CFG.CHECK}?bizId=${encodeURIComponent(bizId)}`;
                        const resp = await _fetch(checkUrl, { credentials: 'include' });
                        const data = await resp.json();
                        log('check响应: ' + JSON.stringify(data).substring(0, 200));

                        if (data.data && typeof data.data === 'string' && data.data.startsWith('http')) {
                            log('获取到支付链接，跳转!');
                            window.open(data.data, '_blank');
                        } else if (data.data && data.data.payUrl) {
                            window.open(data.data.payUrl, '_blank');
                        } else if (data.data && data.data.qrCode) {
                            showQRFallback(data.data.qrCode, bizId);
                        }
                    } catch(e) {
                        log('check调用失败: ' + e.message, 'error');
                    }
                }

                // 终极兜底
                if (!document.querySelector('[class*="pay"], [class*="qrcode"]')) {
                    log('所有策略已尝试，请手动操作');
                    setTimeout(() => {
                        alert(`🎉 已抢到！bizId=${STATE.bizId}\n\n请刷新页面后点击购买按钮进入支付`);
                    }, 1000);
                }
            } else {
                log('✅ 支付弹窗已出现!');
            }
        } finally {
            recovering = false;
        }
    }

    function showQRFallback(qrData, bizId) {
        const div = document.createElement('div');
        div.style.cssText = [
            'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%)',
            'z-index:999999;background:#fff;padding:30px;border-radius:12px',
            'box-shadow:0 8px 32px rgba(0,0,0,.3);text-align:center'
        ].join(';');
        div.innerHTML = `
            <h3 style="margin:0 0 15px;color:#333">扫码支付</h3>
            <img src="${qrData}" style="width:200px;height:200px"
                 onerror="this.parentElement.innerHTML+='<p>二维码加载失败</p>'">
            <p style="margin-top:15px;color:#666;font-size:13px">bizId: ${bizId}</p>
            <button onclick="this.parentElement.remove()"
                    style="margin-top:10px;padding:6px 20px;border:1px solid #ddd;border-radius:4px;cursor:pointer">关闭</button>
        `;
        document.body.appendChild(div);
        log('已显示兜底支付二维码');
    }

    function setupDialogWatcher() {
        const observer = new MutationObserver(() => {
            if (STATE.lastSuccess && !recovering && recoveryAttempts < CFG.recoveryMax) {
                const d = findErrorDialog();
                if (d) autoRecover();
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }

    // ══════════════════════════════════════════════════════════════
    //  Vue 组件操作
    // ══════════════════════════════════════════════════════════════
    function findVueRoot() {
        const app = document.querySelector('#app');
        return app && (app.__vue__ || app.__vue_app__);
    }

    function walkVueComponents(vm, fn, depth) {
        if (!vm || depth > 10) return;
        fn(vm, depth);
        const children = vm.$children || [];
        for (let i = 0; i < children.length; i++) {
            walkVueComponents(children[i], fn, depth + 1);
        }
    }

    /** 解除 Vue 组件的 isServerBusy */
    function patchVueServerBusy() {
        let attempts = 0;
        const timer = setInterval(() => {
            attempts++;
            if (attempts > 30) { clearInterval(timer); return; }

            const root = findVueRoot();
            if (!root) return;

            let patched = 0;
            try {
                walkVueComponents(root, vm => {
                    if (vm.isServerBusy === true) {
                        vm.isServerBusy = false;
                        patched++;
                    }
                    // 遍历 $data
                    if (vm.$data) {
                        if (vm.$data.isServerBusy === true) {
                            vm.$data.isServerBusy = false;
                            patched++;
                        }
                    }
                }, 0);
            } catch(e) {}

            if (patched > 0) {
                log(`已解除 isServerBusy (${patched}个组件)`);
                clearInterval(timer);
            }
        }, 500);
    }

    /** 强制弹出支付窗口 */
    function forcePayDialog(responseData) {
        const root = findVueRoot();
        if (!root) return;

        let payComp = null;
        try {
            walkVueComponents(root, vm => {
                if (payComp) return;
                if (vm.payDialogVisible !== undefined) { payComp = vm; return; }
                if (vm.$data && 'payDialogVisible' in vm.$data) { payComp = vm; return; }
            }, 0);
        } catch(e) {}

        if (!payComp) {
            log('未找到支付组件');
            return;
        }
        if (payComp.payDialogVisible) {
            log('支付弹窗已显示');
            return;
        }

        const data = responseData && responseData.data;
        if (data) {
            try {
                payComp.priceData = data;
                payComp.payDialogVisible = true;
                log('✅ 强制弹出支付窗口 (Vue)');
            } catch(e) {
                log('强制支付失败: ' + e.message, 'error');
            }
        }
    }

    // ══════════════════════════════════════════════════════════════
    //  抢购控制
    // ══════════════════════════════════════════════════════════════
    function findBuyButton() {
        // 优先匹配 buy-btn 类
        for (const el of document.querySelectorAll('button.buy-btn')) {
            if (el.offsetParent !== null) return el;
        }
        // 通用匹配
        for (const el of document.querySelectorAll('button, [role="button"]')) {
            const t = (el.textContent || '').trim();
            if (/购买|抢购|下单|特惠|订阅|立即/.test(t) && t.length < 15 && el.offsetParent !== null) {
                return el;
            }
        }
        return null;
    }

    async function startRush() {
        if (!STATE.captured) {
            alert('请先手动点击一次"购买"或"订阅"按钮，让脚本捕获请求参数');
            return;
        }
        if (STATE.status === 'success') {
            log('已经抢到了，无需重复');
            return;
        }
        if (STATE.status === 'retrying') {
            log('已经在抢购中...');
            return;
        }

        STATE.proactive = true;
        refreshUI();
        log(`🚀 启动抢购! 极速${CFG.turboSec}s/${CFG.turboConcurrency}路 → 正常${CFG.concurrency}路`);

        const { url, method, body, headers } = STATE.captured;
        const result = await retryLoop(url, { method, body, headers });
        STATE.proactive = false;

        if (result.ok) {
            STATE.cache = { text: result.text, data: result.data };
            log('抢购成功! 触发支付流程...');

            // 浏览器通知
            try {
                if (Notification.permission === 'granted') {
                    new Notification('🎉 GLM 抢购成功!', {
                        body: `bizId=${STATE.bizId}`,
                        requireInteraction: true
                    });
                }
            } catch(e) {}

            // 关错误弹窗
            const errDlg = findErrorDialog();
            if (errDlg) { dismissDialog(errDlg); await sleep(300); }

            // 自动点购买按钮触发支付
            const btn = findBuyButton();
            if (btn) { btn.click(); log('已自动点击购买按钮'); }
            else { alert('已获取到商品! 请立即手动点击购买按钮!'); }

            // 兜底: 强制 Vue 弹窗
            await sleep(1500);
            forcePayDialog(result.data);
        }
        refreshUI();
    }

    function stopRush() {
        stopRequested = true;
        STATE.proactive = false;
        STATE.status = 'idle';
        STATE.count = 0;
        if (STATE.timerId) { clearInterval(STATE.timerId); STATE.timerId = null; }
        log('⏹ 已停止');
        refreshUI();
    }

    // ══════════════════════════════════════════════════════════════
    //  服务器时间同步
    // ══════════════════════════════════════════════════════════════
    let serverTimeOffset = 0;

    async function syncServerTime() {
        // 方法1: 服务器 HTTP Date 头
        try {
            const t0 = Date.now();
            const resp = await _fetch(location.origin + '/api/biz/pay/check?bizId=sync', {
                credentials: 'include'
            }).catch(() => null);
            const t1 = Date.now();
            const rtt = t1 - t0;

            if (resp && resp.headers.get('date')) {
                const serverTime = new Date(resp.headers.get('date')).getTime();
                serverTimeOffset = serverTime - (t0 + rtt / 2);
                const bjTime = new Date(Date.now() + serverTimeOffset);
                log(`🕐 时间同步: 偏差${serverTimeOffset > 0 ? '+' : ''}${Math.round(serverTimeOffset)}ms | 北京 ${bjTime.toLocaleTimeString('zh-CN', { hour12: false })}`);
                return;
            }
        } catch(e) {}

        // 方法2: WorldTimeAPI
        try {
            const resp = await fetch('https://worldtimeapi.org/api/timezone/Asia/Shanghai');
            const data = await resp.json();
            serverTimeOffset = new Date(data.datetime).getTime() - Date.now();
            log(`🕐 时间同步(备用): 偏差${Math.round(serverTimeOffset)}ms`);
        } catch(e) {
            log('⚠ 时间同步失败，使用本地时钟', 'warn');
        }
    }

    function getServerNow() {
        return Date.now() + serverTimeOffset;
    }

    // ══════════════════════════════════════════════════════════════
    //  定时抢购
    // ══════════════════════════════════════════════════════════════
    function autoSchedule() {
        if (STATE.timerId) return;
        if (STATE.status === 'retrying') return;
        if (STATE.status === 'success') return;

        const parts = CFG.rushTime.split(':').map(Number);
        const nowMs = getServerNow();
        const now = new Date(nowMs);
        const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(),
            parts[0], parts[1], parts[2] || 0);

        const diffSec = (target.getTime() - nowMs) / 1000;

        if (diffSec <= 0) {
            if (diffSec > -30) {
                log(`已过${CFG.rushTime} ${Math.abs(diffSec).toFixed(0)}秒，立即开抢!`);
                startRush();
            } else {
                log(`今天${CFG.rushTime}已过 (${Math.abs(diffSec).toFixed(0)}秒前)`);
            }
            return;
        }

        if (diffSec > 86400) {
            log('定时异常 (>24h)，请检查系统时间');
            return;
        }

        scheduleAt(CFG.rushTime);
        log(`⏰ 已自动定时: ${CFG.rushTime} (${Math.ceil(diffSec)}秒后)`);
    }

    function scheduleAt(timeStr) {
        if (STATE.timerId) { clearInterval(STATE.timerId); STATE.timerId = null; }

        const parts = timeStr.split(':').map(Number);
        if (parts.length < 2 || parts[0] > 23 || parts[1] > 59) {
            log('时间格式错误', 'error');
            return;
        }

        const nowMs = getServerNow();
        const now = new Date(nowMs);
        const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(),
            parts[0], parts[1], parts[2] || 0);

        if (target.getTime() <= nowMs) {
            log('目标时间已过');
            return;
        }

        const msUntil = target.getTime() - nowMs;
        log(`⏰ 定时: ${timeStr} (${Math.ceil(msUntil / 1000)}秒后)`);

        // 提前3秒预热
        if (msUntil > 4000) {
            setTimeout(() => {
                log('⏳ 提前3秒预热...');
                preheat();
            }, Math.max(0, msUntil - 3000));
        }

        // 提前20秒预取验证码
        if (msUntil > 21000) {
            setTimeout(() => {
                log('🔑 提前20秒预取验证码...');
                prefetchCaptchas(CFG.captchaPreFetch);
            }, Math.max(0, msUntil - 20000));
        }

        // 10ms精度轮询
        const timerId = setInterval(() => {
            const remaining = target.getTime() - getServerNow();

            // 更新倒计时
            if (remaining > 0 && remaining < 60000) {
                const timerEl = shadowRoot?.getElementById('timer-info');
                if (timerEl) {
                    timerEl.textContent = `${(remaining / 1000).toFixed(1)}s`;
                }
            }

            if (remaining <= 0) {
                clearInterval(timerId);
                STATE.timerId = null;
                const timerEl = shadowRoot?.getElementById('timer-info');
                if (timerEl) timerEl.textContent = '';
                log('⏰ 时间到! 自动启动!');
                startRush();
            }
        }, 10);

        STATE.timerId = timerId;
    }

    // ══════════════════════════════════════════════════════════════
    //  连接预热
    // ══════════════════════════════════════════════════════════════
    async function preheat() {
        try {
            log('🔥 预热连接...');
            for (let i = 0; i < 3; i++) {
                await _fetch(location.origin + '/api/biz/pay/check?bizId=preheat_' + i, {
                    credentials: 'include'
                }).catch(() => {});
                await sleep(150);
            }
            await _fetch(location.origin + CFG.PREVIEW, {
                method: 'HEAD',
                credentials: 'include'
            }).catch(() => {});
            log('✅ 预热完成');
        } catch(e) {
            log('预热部分失败', 'warn');
        }
    }

    // ══════════════════════════════════════════════════════════════
    //  快捷键
    // ══════════════════════════════════════════════════════════════
    document.addEventListener('keydown', function(e) {
        if (!e.altKey) return;
        switch (e.key.toLowerCase()) {
            case 's': e.preventDefault(); startRush(); break;
            case 'x': e.preventDefault(); stopRush(); break;
            case 'h': e.preventDefault(); togglePanel(); break;
            case 'p': e.preventDefault(); prefetchCaptchas(CFG.captchaPreFetch); break;
            case 't': e.preventDefault(); syncServerTime(); break;
        }
    });

    function togglePanel() {
        if (shadowRoot) {
            const bd = shadowRoot.getElementById('bd');
            if (bd) bd.style.display = bd.style.display === 'none' ? '' : 'none';
        }
    }

    // ══════════════════════════════════════════════════════════════
    //  Shadow DOM 浮动面板
    // ══════════════════════════════════════════════════════════════
    function createPanel() {
        const host = document.createElement('div');
        host.id = 'glm-sniper-host';

        const shadow = host.attachShadow({ mode: 'closed' });
        shadowRoot = shadow;

        shadow.innerHTML = `
<style>
:host {
    all: initial;
    position: fixed; top: 10px; right: 10px; z-index: 999999;
    font-family: 'Segoe UI', Consolas, 'Courier New', monospace;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
.panel {
    width: 380px;
    background: linear-gradient(135deg, #0a0a1a 0%, #1a1a2e 100%);
    color: #e0e0e0;
    border-radius: 14px;
    box-shadow: 0 8px 40px rgba(0,0,0,.7), 0 0 0 1px rgba(255,255,255,.05);
    font-size: 13px; line-height: 1.5;
    user-select: none;
    overflow: hidden;
}
.hd {
    background: linear-gradient(135deg, #6c3ce0, #0984e3);
    padding: 10px 16px;
    display: flex; justify-content: space-between; align-items: center;
    cursor: move;
}
.hd .title { font-size: 14px; font-weight: 700; letter-spacing: .5px; color: #fff; }
.hd .version { font-size: 10px; opacity: .7; color: #fff; }
.hd .btns-row { display: flex; gap: 6px; }
.hd button {
    background: rgba(255,255,255,.15); border: none; color: #fff;
    cursor: pointer; padding: 2px 8px; border-radius: 4px;
    font-size: 14px; line-height: 1.4;
}
.hd button:hover { background: rgba(255,255,255,.3); }
.bd { padding: 14px 16px 16px; }
.st {
    padding: 10px; border-radius: 8px; text-align: center;
    font-weight: 700; margin-bottom: 12px;
    transition: all .3s; font-size: 14px;
}
.st-idle { background: #2d3436; border: 1px solid #444; }
.st-ready { background: #6c5ce7; border: 1px solid #7c6cf7; }
.st-retrying { background: #e17055; animation: pulse .8s infinite; }
.st-success { background: #00b894; }
.st-failed { background: #d63031; }
@keyframes pulse { 50% { opacity: .65; } }
.cap {
    font-size: 11px; padding: 6px 10px; background: #16213e;
    border-radius: 6px; margin-bottom: 12px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    border: 1px solid #2a3a5e;
}
.stats {
    display: grid; grid-template-columns: repeat(4, 1fr);
    gap: 6px; margin-bottom: 12px; font-size: 11px; text-align: center;
}
.stats div {
    background: #16213e; border-radius: 6px; padding: 6px 4px;
    border: 1px solid #2a3a5e;
}
.stats .v { font-size: 17px; font-weight: 700; color: #74b9ff; }
.stats .v-ok { color: #00b894; }
.stats .v-err { color: #e17055; }
.row {
    display: flex; align-items: center; gap: 6px;
    margin-bottom: 10px; font-size: 12px; flex-wrap: wrap;
}
.row label { color: #aaa; white-space: nowrap; }
.row input[type=number], .row input[type=time] {
    width: 58px; padding: 5px 6px;
    border: 1px solid #3a3a5e; border-radius: 5px;
    background: #0d1117; color: #e0e0e0;
    text-align: center; font-size: 12px; outline: none;
}
.row input:focus { border-color: #6c5ce7; }
.btns {
    display: flex; gap: 8px; margin-bottom: 12px;
}
.btns button {
    flex: 1; padding: 9px;
    border: none; border-radius: 7px;
    cursor: pointer; font-weight: 700; font-size: 13px;
    color: #fff; transition: all .2s;
}
.btns button:hover { opacity: .85; transform: translateY(-1px); }
.btn-go { background: linear-gradient(135deg, #0984e3, #6c5ce7); }
.btn-stop { background: linear-gradient(135deg, #d63031, #e17055); }
.btn-heat { background: #2d3436; border: 1px solid #555 !important; flex: .6 !important; }
.btn-captcha { background: #16213e; border: 1px solid #6c5ce7 !important; flex: .8 !important; font-size: 11px !important; }
.btn-time-set { background: #6c5ce7; flex: 0 0 auto !important; padding: 5px 10px !important; font-size: 11px !important; }
#timer-info { color: #fdcb6e; font-size: 12px; font-weight: 700; min-width: 40px; }
.logs {
    max-height: 200px; overflow-y: auto;
    background: #0d1117; border-radius: 7px;
    padding: 8px 10px; font-size: 11px; line-height: 1.8;
    border: 1px solid #1a2a3e;
}
.logs div {
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.logs .ok { color: #00b894; }
.logs .warn { color: #fdcb6e; }
.logs .err { color: #e17055; }
.logs .info { color: #aaa; }
.logs::-webkit-scrollbar { width: 4px; }
.logs::-webkit-scrollbar-thumb { background: #333; border-radius: 2px; }
.keys {
    font-size: 10px; color: #555; text-align: center;
    margin-top: 8px; display: flex; gap: 12px;
    justify-content: center; flex-wrap: wrap;
}
.keys span { white-space: nowrap; }
</style>
<div class="panel">
  <div class="hd" id="drag">
    <span class="title">⚡ GLM 抢购 v5.0</span>
    <div class="btns-row">
      <button id="min" title="最小化">−</button>
    </div>
  </div>
  <div class="bd" id="bd">
    <div class="st st-idle" id="st">🟢 等待中</div>
    <div class="cap" id="cap">${STATE.captured ? '✅ 已恢复上次捕获的请求' : '📌 请先手动点一次"购买"按钮'}</div>

    <div class="stats">
      <div><div class="v" id="s-cnt">0</div>重试</div>
      <div><div class="v v-ok" id="s-ok">0</div>成功</div>
      <div><div class="v v-err" id="s-err">0</div>错误</div>
      <div><div class="v" id="s-ticket">0</div>验证码</div>
    </div>

    <div class="row">
      <label>并发</label>
      <input type="number" id="i-conc" value="${CFG.concurrency}" min="1" max="20">
      <label>极速</label>
      <input type="number" id="i-turbo" value="${CFG.turboConcurrency}" min="1" max="50">
      <label>上限</label>
      <input type="number" id="i-max" value="${CFG.maxRetry}" min="10" max="9999" step="50">
    </div>

    <div class="row">
      <label>定时</label>
      <input type="time" id="i-time" step="1" value="${CFG.rushTime}">
      <button class="btn-time-set" id="b-time">设定</button>
      <span id="timer-info"></span>
    </div>

    <div class="btns">
      <button class="btn-go" id="b-go">▶ 极速抢购</button>
      <button class="btn-stop" id="b-stop" style="display:none">■ 停止</button>
      <button class="btn-heat" id="b-heat">预热</button>
      <button class="btn-captcha" id="b-captcha">取验证码</button>
    </div>

    <div class="logs" id="logs"></div>
    <div class="keys">
      <span>Alt+S 抢购</span><span>Alt+X 停止</span>
      <span>Alt+H 隐藏</span><span>Alt+P 取码</span>
    </div>
  </div>
</div>`;

        document.body.appendChild(host);

        // 事件绑定
        const $ = id => shadow.getElementById(id);

        $('b-go').onclick = startRush;
        $('b-stop').onclick = stopRush;
        $('b-heat').onclick = preheat;
        $('b-captcha').onclick = () => prefetchCaptchas(CFG.captchaPreFetch);
        $('b-time').onclick = () => {
            const v = $('i-time').value;
            if (v) { CFG.rushTime = v; saveCfg(); scheduleAt(v); }
        };

        $('i-conc').onchange = function() { CFG.concurrency = Math.max(1, +this.value || 5); saveCfg(); };
        $('i-turbo').onchange = function() { CFG.turboConcurrency = Math.max(1, +this.value || 10); saveCfg(); };
        $('i-max').onchange = function() { CFG.maxRetry = Math.max(10, +this.value || 2000); saveCfg(); };

        $('min').onclick = function() {
            const bd = $('bd');
            const hidden = bd.style.display === 'none';
            bd.style.display = hidden ? '' : 'none';
            this.textContent = hidden ? '−' : '+';
        };

        // 拖拽
        let sx, sy, sl, st;
        $('drag').onmousedown = function(e) {
            if (e.target.tagName === 'BUTTON') return;
            sx = e.clientX; sy = e.clientY;
            const rect = host.getBoundingClientRect();
            sl = rect.left; st = rect.top;
            const onMove = e => {
                host.style.left = (sl + e.clientX - sx) + 'px';
                host.style.top = (st + e.clientY - sy) + 'px';
                host.style.right = 'auto';
            };
            const onUp = () => {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
            };
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
        };

        // 初始化
        log('✅ GLM Sniper v5.0 已加载');
        if (STATE.captured) log('📌 已恢复上次请求参数，可直接抢购');

        setupDialogWatcher();
        patchVueServerBusy();
        syncServerTime();

        // 请求通知权限
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
            Notification.requestPermission();
        }
    }

    // ══════════════════════════════════════════════════════════════
    //  UI 更新 (rAF 节流)
    // ══════════════════════════════════════════════════════════════
    let uiPending = false;
    function refreshUI() {
        if (uiPending) return;
        uiPending = true;
        requestAnimationFrame(() => {
            uiPending = false;
            if (!shadowRoot) return;
            const $ = id => shadowRoot.getElementById(id);

            const stEl = $('st');
            if (stEl) {
                const isTurbo = STATE.stats.startTime &&
                    (now() - STATE.stats.startTime) < CFG.turboSec * 1000;
                const statusMap = {
                    idle: ['st-idle', '🟢 等待中'],
                    retrying: ['st-retrying', `${isTurbo ? '⚡极速' : '🔄'}重试 ${STATE.count}/${CFG.maxRetry}`],
                    success: ['st-success', `✅ 成功! bizId=${STATE.bizId}`],
                    failed: ['st-failed', `❌ 失败 (${STATE.count}次)`],
                };
                const [cls, text] = statusMap[STATE.status] || statusMap.idle;
                stEl.className = 'st ' + cls;
                stEl.textContent = text;
            }

            const capEl = $('cap');
            if (capEl) {
                capEl.textContent = STATE.captured
                    ? `已捕获: ${STATE.captured.method} ...${(STATE.captured.url || '').split('?')[0].slice(-30)}`
                    : '📌 请先手动点一次"购买"按钮';
            }

            const cntEl = $('s-cnt'); if (cntEl) cntEl.textContent = STATE.count;
            const okEl = $('s-ok'); if (okEl) okEl.textContent = STATE.stats.success;
            const errEl = $('s-err'); if (errEl) errEl.textContent = STATE.stats.errors;
            const ticketEl = $('s-ticket');
            if (ticketEl) ticketEl.textContent = STATE.captchaTickets.length;

            const goBtn = $('b-go');
            const stopBtn = $('b-stop');
            if (goBtn && stopBtn) {
                const retrying = STATE.status === 'retrying';
                goBtn.style.display = retrying ? 'none' : '';
                stopBtn.style.display = retrying ? '' : 'none';
            }
        });
    }

    function appendLogDOM(entry) {
        if (!shadowRoot) return;
        const el = shadowRoot.getElementById('logs');
        if (!el) return;
        const div = document.createElement('div');
        div.className = entry.level === 'error' ? 'err'
            : entry.level === 'warn' ? 'warn'
            : entry.msg.includes('成功') || entry.msg.includes('✅') ? 'ok'
            : 'info';
        div.textContent = entry.ts + ' ' + entry.msg;
        el.appendChild(div);
        while (el.children.length > CFG.logMax) el.removeChild(el.firstChild);
        el.scrollTop = el.scrollHeight;
    }

    // ══════════════════════════════════════════════════════════════
    //  离开保护
    // ══════════════════════════════════════════════════════════════
    window.addEventListener('beforeunload', function(e) {
        if (STATE.status === 'retrying') {
            e.preventDefault();
            e.returnValue = '抢购进行中，确定离开吗？';
        }
    });

    // ══════════════════════════════════════════════════════════════
    //  启动
    // ══════════════════════════════════════════════════════════════
    console.log('[GLM-Sniper] v5.0 注入完成');
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', createPanel);
    } else {
        createPanel();
    }
})();
