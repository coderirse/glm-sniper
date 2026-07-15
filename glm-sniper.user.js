// ==UserScript==
// @name         智谱 GLM Coding 终极抢购助手
// @namespace    https://github.com/glm-sniper
// @version      5.1
// @description  全自动: 自动提取Auth+商品ID+验证码 → 并发抢购 → 自动支付 (无需手动点击)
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
        // 并发
        concurrency: 8,
        turboConcurrency: 16,
        turboSec: 8,

        // 重试
        maxRetry: 5000,
        burstCount: 40,

        // 延迟 (ms)
        fastDelay: 20,
        slowDelay: 60,
        jitter: 0.35,

        // 恢复
        recoveryMax: 5,
        logMax: 200,

        // 抢购时间
        rushTime: '10:00:00',

        // 验证码预取
        captchaPreFetch: 5,

        // 目标商品: 按优先级排列，脚本自动选第一个未售罄的
        // 'Lite' | 'Pro' | 'Max'  留空=自动选最便宜的
        targetPlan: '',

        // 付费周期: 'monthly' | 'quarterly' | 'yearly'  留空=自动选最便宜的
        targetBilling: '',

        // 支付方式: 'ALI' (支付宝) | 'WX' (微信)
        payType: 'ALI',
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
        const { PREVIEW, CHECK, ...rest } = CFG;
        localStorage.setItem('glm_sniper_cfg', JSON.stringify(rest));
    }
    const CFG = loadCfg();

    // ══════════════════════════════════════════════════════════════
    //  全局状态
    // ══════════════════════════════════════════════════════════════
    let STATE = {
        status: 'init',       // init | ready | retrying | preview_ok | signing | success | failed
        count: 0,
        bizId: null,
        orderId: null,
        payUrl: null,
        auth: null,           // { authorization, org, project }
        products: [],         // 从 batch-preview 获取的商品列表
        targetProduct: null,  // 选中的目标商品
        captchaTickets: [],
        lastPreviewResp: null,
        proactive: false,
        timerId: null,
        logs: [],
        stats: { total: 0, success: 0, errors: 0, startTime: 0 },
    };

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
        if (round <= 80) return jitter(CFG.fastDelay);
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
        if (obj.isSoldOut === true) obj.isSoldOut = false;
        if (obj.soldOut === true) obj.soldOut = false;
        if (obj.isServerBusy === true) obj.isServerBusy = false;
        if (obj.forbidden === true) obj.forbidden = false;
        if (obj.canPurchase === false) obj.canPurchase = true;
        if (obj.disabled === true && (obj.price !== undefined || obj.productId || obj.title)) obj.disabled = false;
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
    //  步骤1: 自动提取登录态 (Cookie + localStorage)
    // ══════════════════════════════════════════════════════════════
    function autoExtractAuth() {
        try {
            // 从 Cookie 提取 JWT
            const cookies = document.cookie.split(';').reduce((acc, c) => {
                const [k, ...v] = c.trim().split('=');
                acc[k] = v.join('=');
                return acc;
            }, {});

            const jwt = cookies['bigmodel_token_production'];
            const org = localStorage.getItem('Bigmodel-Organization');
            const proj = localStorage.getItem('Bigmodel-Project');

            if (!jwt || !org || !proj) {
                log('⚠ 未检测到登录态，请先登录 bigmodel.cn', 'warn');
                return false;
            }

            STATE.auth = {
                authorization: jwt.replace(/^Bearer\s+/i, ''),
                org: org,
                project: proj,
            };
            log('✅ Auth提取成功 (JWT cookie + org/project)');
            return true;
        } catch(e) {
            log('❌ Auth提取失败: ' + e.message, 'error');
            return false;
        }
    }

    // ══════════════════════════════════════════════════════════════
    //  步骤2: 自动获取商品列表 (batch-preview)
    // ══════════════════════════════════════════════════════════════
    async function autoFetchProducts() {
        if (!STATE.auth) {
            log('❌ 无Auth，跳过商品获取');
            return false;
        }

        log('📡 正在获取商品列表...');

        try {
            const resp = await fetch('https://bigmodel.cn/api/biz/pay/batch-preview', {
                method: 'POST',
                credentials: 'include',
                headers: {
                    'Content-Type': 'application/json;charset=utf-8',
                    'Accept': 'application/json, text/plain, */*',
                    'Authorization': STATE.auth.authorization,
                    'Bigmodel-Organization': STATE.auth.org,
                    'Bigmodel-Project': STATE.auth.project,
                },
                body: JSON.stringify({ invitationCode: '' }),
            });

            const data = await resp.json();

            if (data.code !== 200 || !Array.isArray(data.data?.productList)) {
                log('❌ batch-preview 失败: code=' + data.code, 'error');
                return false;
            }

            const rawList = data.data.productList;
            // 转换为易用格式
            STATE.products = rawList.map(item => ({
                id: item.productId,
                name: item.productName || item.title || '',
                monthlyAmount: Number(item.monthlyPayAmount) || 0,
                totalAmount: Number(item.payAmount) || 0,
                originalAmount: Number(item.monthlyOriginalAmount) || 0,
                soldOut: !!(item.soldOut || item.forbidden || item.canPurchase === false),
                billingPeriod: inferBilling(item),
                raw: item,
            }));

            // 过滤已售罄的
            const available = STATE.products.filter(p => !p.soldOut);
            log(`✅ 获取到 ${STATE.products.length} 个商品 (${available.length} 个可购买)`);

            // 自动选择目标商品
            autoSelectTarget();

            return true;
        } catch(e) {
            log('❌ batch-preview 网络错误: ' + e.message, 'error');
            return false;
        }
    }

    function inferBilling(item) {
        const monthly = Number(item.monthlyPayAmount);
        const total = Number(item.payAmount);
        if (isFinite(monthly) && monthly > 0 && isFinite(total) && total > 0) {
            const ratio = total / monthly;
            if (ratio > 6) return 'yearly';
            if (ratio > 1.5) return 'quarterly';
        }
        const discounts = item.campaignDiscountDetails || [];
        for (const d of discounts) {
            const name = d?.campaignName || d?.rewardDetail || '';
            if (name.includes('年')) return 'yearly';
            if (name.includes('季')) return 'quarterly';
        }
        return 'monthly';
    }

    function autoSelectTarget() {
        const available = STATE.products.filter(p => !p.soldOut);
        if (available.length === 0) {
            log('⚠ 所有商品均已售罄!', 'warn');
            return;
        }

        let candidates = available;

        // 按付费周期筛选
        if (CFG.targetBilling) {
            const filtered = candidates.filter(p => p.billingPeriod === CFG.targetBilling);
            if (filtered.length > 0) candidates = filtered;
        }

        // 按套餐名筛选
        if (CFG.targetPlan) {
            const filtered = candidates.filter(p => p.name.includes(CFG.targetPlan));
            if (filtered.length > 0) candidates = filtered;
        }

        // 选最便宜的
        candidates.sort((a, b) => a.totalAmount - b.totalAmount);
        STATE.targetProduct = candidates[0];

        log(`🎯 目标商品: ${STATE.targetProduct.name} | ${STATE.targetProduct.billingPeriod} | ¥${STATE.targetProduct.totalAmount} | id=${STATE.targetProduct.id}`);
    }

    // ══════════════════════════════════════════════════════════════
    //  步骤3: 验证码预取
    // ══════════════════════════════════════════════════════════════
    function hasTencentCaptcha() {
        return typeof window.TencentCaptcha !== 'undefined'
            || (typeof unsafeWindow !== 'undefined' && typeof unsafeWindow.TencentCaptcha !== 'undefined');
    }

    function getCaptchaConstructor() {
        return window.TencentCaptcha || (typeof unsafeWindow !== 'undefined' && unsafeWindow.TencentCaptcha);
    }

    async function produceOneCaptcha() {
        const TC = getCaptchaConstructor();
        if (!TC) return null;

        return new Promise(resolve => {
            try {
                const captcha = new TC('196026326', function(res) {
                    if (res.ret === 0 && res.ticket) {
                        resolve({ ticket: res.ticket, randstr: res.randstr || '', createdAt: Date.now() });
                    } else {
                        resolve(null);
                    }
                }, { mode: 'popup' });
                captcha.show();
                setTimeout(() => {
                    try { captcha.destroy(); } catch(e) {}
                    resolve(null);
                }, 15000);
            } catch(e) {
                resolve(null);
            }
        });
    }

    async function prefetchCaptchas(count) {
        if (!hasTencentCaptcha()) {
            log('⚠ 验证码组件未加载', 'warn');
            return;
        }
        log(`🔑 预取 ${count} 个验证码...`);
        STATE.captchaTickets = [];
        for (let i = 0; i < count; i++) {
            const t = await produceOneCaptcha();
            if (t) {
                STATE.captchaTickets.push(t);
                log(`  ${i + 1}/${count}: ${t.ticket.slice(0, 12)}...`);
            }
            if (i < count - 1) await sleep(600);
        }
        log(`✅ 验证码池: ${STATE.captchaTickets.length} 个`);
        refreshUI();
    }

    function consumeCaptchaTicket() {
        // 过滤过期ticket (4.5分钟)
        STATE.captchaTickets = STATE.captchaTickets.filter(
            t => Date.now() - t.createdAt < 4.5 * 60 * 1000
        );
        if (STATE.captchaTickets.length > 0) {
            return STATE.captchaTickets.shift();
        }
        return null;
    }

    // ══════════════════════════════════════════════════════════════
    //  步骤4: 核心抢购 — 直接调 preview 接口
    // ══════════════════════════════════════════════════════════════
    const _fetch = window.fetch;
    let retryLock = null;

    async function singlePreviewShot(attemptNum) {
        const captcha = consumeCaptchaTicket();
        if (!captcha) {
            return { ok: false, reason: '无验证码', attempt: attemptNum };
        }

        const body = JSON.stringify({
            productId: STATE.targetProduct.id,
            ticket: captcha.ticket,
            randstr: captcha.randstr,
            invitationCode: '',
        });

        try {
            // 随机化请求指纹
            const reqHeaders = {
                'Content-Type': 'application/json;charset=utf-8',
                'Accept': 'application/json, text/plain, */*',
                'Authorization': STATE.auth.authorization,
                'Bigmodel-Organization': STATE.auth.org,
                'Bigmodel-Project': STATE.auth.project,
                'X-Request-Id': randomId(),
                'X-Timestamp': String(Date.now()),
                'Accept-Language': `zh-CN,zh;q=${(0.5 + Math.random() * 0.5).toFixed(1)},en;q=0.5`,
            };

            const resp = await _fetch('https://bigmodel.cn/api/biz/pay/preview', {
                method: 'POST',
                headers: reqHeaders,
                body: body,
                credentials: 'include',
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

            // 成功
            if (data && data.code === 200 && data.data && data.data.bizId) {
                return {
                    ok: true,
                    bizId: data.data.bizId,
                    data: data,
                    text: text,
                    attempt: attemptNum,
                };
            }

            // 失败分类
            const reason = !data
                ? '非JSON'
                : data.code === 555
                    ? '系统繁忙(555)'
                : (data.data && data.data.bizId === null)
                    ? '售罄'
                : data.code === 500 && (data.msg || '').includes('验证码')
                    ? '验证码过期'
                : `code=${data.code}`;

            return { ok: false, reason, attempt: attemptNum };
        } catch(e) {
            if (e.name === 'AbortError') return { ok: false, reason: '取消', attempt: attemptNum };
            return { ok: false, reason: '网络: ' + e.message, attempt: attemptNum };
        }
    }

    async function rushLoop() {
        if (retryLock) {
            log('合并到当前重试队列...');
            return retryLock;
        }

        stopRequested = false;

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

                // 验证码不够了 → 动态降并发
                const effectiveConcurrency = Math.min(curConcurrency, STATE.captchaTickets.length || curConcurrency);
                const batchSize = Math.min(effectiveConcurrency, CFG.maxRetry - totalAttempt);

                if (batchSize === 0) {
                    log('⚠ 验证码耗尽，等待补充...');
                    await sleep(500);
                    continue;
                }

                const controllers = [];
                const promises = [];

                for (let j = 0; j < batchSize; j++) {
                    totalAttempt++;
                    const ac = new AbortController();
                    controllers.push(ac);
                    promises.push(singlePreviewShot(totalAttempt));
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
                    STATE.status = 'preview_ok';
                    STATE.bizId = winner.bizId;
                    STATE.lastPreviewResp = { text: winner.text, data: winner.data };
                    STATE.stats.success++;
                    STATE.stats.total = totalAttempt;
                    refreshUI();
                    log(`✅ 抢到! bizId=${winner.bizId} (第${winner.attempt}次)`);
                    recoveryAttempts = 0;
                    return { ok: true, bizId: winner.bizId, data: winner.data, text: winner.text };
                }

                // 分析失败原因
                const failed = results.filter(r => !r.ok);
                const reasons = failed.map(r => r.reason || '未知');
                STATE.stats.errors += failed.length;

                // 网络错误
                const netErrs = reasons.filter(r => r.startsWith('网络')).length;
                consecNetErr = netErrs === batchSize ? consecNetErr + 1 : 0;
                if (consecNetErr >= 3) {
                    log('⚠ 连续网络错误，暂停3秒...', 'warn');
                    await sleep(3000);
                    consecNetErr = 0;
                }

                // 会话过期
                if (reasons.some(r => r.includes('会话过期'))) {
                    log('❌ 会话过期，请重新登录!', 'error');
                    STATE.status = 'failed';
                    refreshUI();
                    return { ok: false };
                }

                // 限流
                if (reasons.some(r => r.includes('429'))) {
                    throttleCount++;
                    const backoff = Math.min(2000 * Math.pow(2, Math.min(throttleCount, 4)), 16000);
                    log(`限流退避 ${backoff}ms...`, 'warn');
                    await sleep(backoff);
                } else {
                    throttleCount = 0;
                }

                // 验证码相关失败 → 不计入售罄
                const nonCaptchaReasons = reasons.filter(r => r !== '验证码过期' && r !== '无验证码');

                // 连续售罄 → 降速
                const elapsedSec = (now() - STATE.stats.startTime) / 1000;
                if (elapsedSec > 20) {
                    const soldOuts = nonCaptchaReasons.filter(r => r === '售罄').length;
                    consecSoldOut = soldOuts === batchSize ? consecSoldOut + 1 : 0;
                    if (consecSoldOut >= 10) {
                        if (consecSoldOut === 10) log('连续售罄，降速2s...');
                        await sleep(2000);
                        continue;
                    }
                }

                // 补充验证码
                if (STATE.captchaTickets.length < 3 && hasTencentCaptcha()) {
                    log('验证码不足，补充中...');
                    prefetchCaptchas(2);  // 不await，后台跑
                }

                // 日志
                if (totalAttempt <= 5 * curConcurrency || totalAttempt % (30 * curConcurrency) === 0) {
                    log(`#${totalAttempt} [${reasons[0]}] ${elapsedSec.toFixed(0)}s | 验证码:${STATE.captchaTickets.length}`);
                }

                // 自适应延迟
                const delay = getDelay(totalAttempt / curConcurrency);
                if (delay > 0) await sleep(delay);
            }

            if (!stopRequested) {
                STATE.status = 'failed';
                log(`❌ 达到重试上限 ${CFG.maxRetry} 次`);
            } else {
                STATE.status = 'ready';
            }
            refreshUI();
            return { ok: false };
        })();

        try { return await retryLock; }
        finally { retryLock = null; }
    }

    // ══════════════════════════════════════════════════════════════
    //  步骤5: 创建支付订单 (create-sign)
    // ══════════════════════════════════════════════════════════════
    async function createSign(bizId, previewData) {
        STATE.status = 'signing';
        refreshUI();
        log('💳 正在创建支付订单...');

        try {
            // 从 preview 响应中提取 customerId
            const customerId = previewData?.data?.customerId || '';

            const resp = await _fetch('https://bigmodel.cn/api/biz/pay/create-sign', {
                method: 'POST',
                credentials: 'include',
                headers: {
                    'Content-Type': 'application/json;charset=utf-8',
                    'Accept': 'application/json, text/plain, */*',
                    'Authorization': STATE.auth.authorization,
                    'Bigmodel-Organization': STATE.auth.org,
                    'Bigmodel-Project': STATE.auth.project,
                },
                body: JSON.stringify({
                    productId: STATE.targetProduct.id,
                    customerId: customerId,
                    bizId: bizId,
                    payType: CFG.payType,
                    invitationCode: '',
                }),
            });

            const text = await resp.text();
            let data;
            try { data = _nativeParse(text); } catch(e) { data = null; }

            if (data && data.code === 200 && data.data) {
                const payData = data.data;
                STATE.orderId = payData.orderId || '';
                STATE.payUrl = payData.payUrl || payData.qrCode || payData.qrCodeUrl || '';

                log(`✅ 支付订单创建成功! orderId=${STATE.orderId}`);

                if (STATE.payUrl) {
                    log(`🔗 支付链接: ${STATE.payUrl.substring(0, 80)}...`);
                }

                STATE.status = 'success';
                refreshUI();

                // 打开支付
                openPayment(STATE.payUrl, payData);
                return { ok: true, payUrl: STATE.payUrl, orderId: STATE.orderId, data: payData };
            }

            log(`❌ 创建支付失败: code=${data?.code} msg=${data?.msg}`, 'error');

            // 兜底: 跳转到 check 页面让用户手动支付
            const fallbackUrl = `https://bigmodel.cn/api/biz/pay/check?bizId=${encodeURIComponent(bizId)}`;
            log(`尝试备用方案: ${fallbackUrl}`);
            window.open(fallbackUrl, '_blank');

            return { ok: false, error: data?.msg || 'create-sign failed' };
        } catch(e) {
            log('❌ create-sign 网络错误: ' + e.message, 'error');
            STATE.status = 'failed';
            refreshUI();
            return { ok: false, error: e.message };
        }
    }

    function openPayment(payUrl, payData) {
        // 方式1: 如果有支付URL直接打开
        if (payUrl && (payUrl.startsWith('http') || payUrl.startsWith('//'))) {
            log('在新窗口打开支付页面...');
            window.open(payUrl, '_blank');
            return;
        }

        // 方式2: 如果有二维码base64
        if (payUrl && payUrl.startsWith('data:image')) {
            showQRFallback(payUrl, STATE.bizId);
            return;
        }

        // 方式3: 试 check 接口
        const checkUrl = `https://bigmodel.cn/api/biz/pay/check?bizId=${encodeURIComponent(STATE.bizId)}`;
        log('尝试 check 接口获取支付信息...');
        _fetch(checkUrl, { credentials: 'include' })
            .then(r => r.json())
            .then(data => {
                if (data.data && typeof data.data === 'string' && data.data.startsWith('http')) {
                    window.open(data.data, '_blank');
                } else if (data.data?.payUrl) {
                    window.open(data.data.payUrl, '_blank');
                } else if (data.data?.qrCode) {
                    showQRFallback(data.data.qrCode, STATE.bizId);
                } else {
                    // 最终兜底
                    alert(`🎉 已抢到!\nbizId=${STATE.bizId}\norderId=${STATE.orderId}\n\n请刷新页面点击购买按钮进入支付`);
                }
            })
            .catch(() => {
                alert(`🎉 已抢到!\nbizId=${STATE.bizId}\norderId=${STATE.orderId}\n\n请刷新页面点击购买按钮进入支付`);
            });
    }

    function showQRFallback(qrData, bizId) {
        const div = document.createElement('div');
        div.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:999999;background:#fff;padding:30px;border-radius:12px;box-shadow:0 8px 32px rgba(0,0,0,.3);text-align:center';
        div.innerHTML = `
            <h3 style="margin:0 0 15px;color:#333">扫码支付</h3>
            <img src="${qrData}" style="width:200px;height:200px" onerror="this.parentElement.innerHTML+='<p>二维码加载失败</p>'">
            <p style="margin:15px 0 0;color:#666;font-size:13px">bizId: ${bizId}</p>
            <button onclick="this.parentElement.remove()" style="margin-top:10px;padding:6px 20px;border:1px solid #ddd;border-radius:4px;cursor:pointer">关闭</button>
        `;
        document.body.appendChild(div);
    }

    // ══════════════════════════════════════════════════════════════
    //  主流程: 一键抢购
    // ══════════════════════════════════════════════════════════════
    async function startRush() {
        // 初始化检查
        if (!STATE.auth) {
            if (!autoExtractAuth()) {
                alert('请先登录 https://bigmodel.cn');
                return;
            }
        }

        if (!STATE.targetProduct) {
            log('📡 未获取商品列表，正在自动获取...');
            const ok = await autoFetchProducts();
            if (!ok) {
                alert('无法获取商品列表，请刷新页面后重试');
                return;
            }
        }

        if (!STATE.targetProduct || STATE.targetProduct.soldOut) {
            alert('目标商品已售罄或无可用商品');
            return;
        }

        if (STATE.status === 'retrying') {
            log('已经在抢购中...');
            return;
        }
        if (STATE.status === 'success') {
            log('已抢到，无需重复');
            return;
        }

        // 验证码池不够 → 补
        if (STATE.captchaTickets.length < 3) {
            log('验证码不足，正在预取...');
            await prefetchCaptchas(CFG.captchaPreFetch);
            if (STATE.captchaTickets.length === 0) {
                alert('无法获取验证码，请刷新页面后重试');
                return;
            }
        }

        STATE.proactive = true;
        refreshUI();
        log(`🚀 开始抢购! 目标: ${STATE.targetProduct.name} ¥${STATE.targetProduct.totalAmount} | 极速${CFG.turboSec}s/${CFG.turboConcurrency}路 → 正常${CFG.concurrency}路 | 验证码:${STATE.captchaTickets.length}个`);

        // 发出抢购
        const result = await rushLoop();
        STATE.proactive = false;

        if (result.ok) {
            // 自动创建支付
            await sleep(200);
            await createSign(result.bizId, result.data);
        }

        refreshUI();
    }

    function stopRush() {
        stopRequested = true;
        STATE.proactive = false;
        STATE.status = 'ready';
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
        try {
            const t0 = Date.now();
            const resp = await _fetch('https://bigmodel.cn/api/biz/pay/check?bizId=sync', {
                credentials: 'include'
            }).catch(() => null);
            const t1 = Date.now();
            const rtt = t1 - t0;

            if (resp && resp.headers.get('date')) {
                const serverTime = new Date(resp.headers.get('date')).getTime();
                serverTimeOffset = serverTime - (t0 + rtt / 2);
                const bjTime = new Date(Date.now() + serverTimeOffset);
                log(`🕐 时间同步: 偏差${Math.round(serverTimeOffset)}ms | 北京 ${bjTime.toLocaleTimeString('zh-CN', { hour12: false })}`);
                return;
            }
        } catch(e) {}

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
        const nowDate = new Date(nowMs);
        const target = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(),
            parts[0], parts[1], parts[2] || 0);

        const diffSec = (target.getTime() - nowMs) / 1000;

        if (diffSec <= 0) {
            if (diffSec > -30) {
                log(`已过${CFG.rushTime} ${Math.abs(diffSec).toFixed(0)}秒，立即开抢!`);
                startRush();
            } else {
                log(`今天${CFG.rushTime}已过`);
            }
            return;
        }

        scheduleAt(CFG.rushTime);
    }

    function scheduleAt(timeStr) {
        if (STATE.timerId) { clearInterval(STATE.timerId); STATE.timerId = null; }

        const parts = timeStr.split(':').map(Number);
        if (parts.length < 2 || parts[0] > 23 || parts[1] > 59) {
            log('时间格式错误', 'error');
            return;
        }

        const nowMs = getServerNow();
        const nowDate = new Date(nowMs);
        const target = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(),
            parts[0], parts[1], parts[2] || 0);

        if (target.getTime() <= nowMs) {
            log('目标时间已过');
            return;
        }

        const msUntil = target.getTime() - nowMs;
        log(`⏰ 定时: ${timeStr} (${Math.ceil(msUntil / 1000)}秒后)`);

        // 提前30秒: 准备auth + 商品列表
        if (msUntil > 31000) {
            setTimeout(() => {
                log('⏳ 30秒准备...');
                autoExtractAuth();
                autoFetchProducts();
            }, Math.max(0, msUntil - 30000));
        }

        // 提前20秒: 预取验证码
        if (msUntil > 21000) {
            setTimeout(() => {
                log('🔑 20秒前预取验证码...');
                prefetchCaptchas(CFG.captchaPreFetch);
            }, Math.max(0, msUntil - 20000));
        }

        // 提前3秒: 预热连接
        if (msUntil > 4000) {
            setTimeout(() => {
                log('🔥 提前3秒预热...');
                preheat();
            }, Math.max(0, msUntil - 3000));
        }

        // 10ms 精度轮询
        const timerId = setInterval(() => {
            const remaining = target.getTime() - getServerNow();

            if (remaining > 0 && remaining < 60000) {
                const timerEl = shadowRoot?.getElementById('timer-info');
                if (timerEl) timerEl.textContent = `${(remaining / 1000).toFixed(1)}s`;
            }

            if (remaining <= 0) {
                clearInterval(timerId);
                STATE.timerId = null;
                const timerEl = shadowRoot?.getElementById('timer-info');
                if (timerEl) timerEl.textContent = '';
                log('⏰ 时间到!');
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
            for (let i = 0; i < 3; i++) {
                await _fetch('https://bigmodel.cn/api/biz/pay/check?bizId=preheat_' + i, {
                    credentials: 'include'
                }).catch(() => {});
                await sleep(100);
            }
            log('✅ 预热完成');
        } catch(e) {}
    }

    // ══════════════════════════════════════════════════════════════
    //  Vue组件patch (兜底)
    // ══════════════════════════════════════════════════════════════
    function patchVueServerBusy() {
        let attempts = 0;
        const timer = setInterval(() => {
            attempts++;
            if (attempts > 30) { clearInterval(timer); return; }

            const app = document.querySelector('#app');
            const vueRoot = app?.__vue__ || app?.__vue_app__;
            if (!vueRoot) return;

            let patched = 0;
            try {
                const walk = (vm, depth) => {
                    if (!vm || depth > 10) return;
                    if (vm.isServerBusy === true) { vm.isServerBusy = false; patched++; }
                    if (vm.$data?.isServerBusy === true) { vm.$data.isServerBusy = false; patched++; }
                    for (const child of (vm.$children || [])) walk(child, depth + 1);
                };
                walk(vueRoot, 0);
            } catch(e) {}

            if (patched > 0) {
                log(`已解除 isServerBusy (${patched}个组件)`);
                clearInterval(timer);
            }
        }, 500);
    }

    // ══════════════════════════════════════════════════════════════
    //  MutationObserver: 弹窗检测
    // ══════════════════════════════════════════════════════════════
    function setupDialogWatcher() {
        const observer = new MutationObserver(() => {
            if (STATE.status === 'preview_ok' || STATE.status === 'success') return;

            for (const el of document.querySelectorAll('.el-dialog, .el-message-box, [role="dialog"], [class*="modal"]')) {
                const text = el.textContent || '';
                if (/购买人数过多|系统繁忙|稍后再试|请重试/.test(text)) {
                    for (const btn of el.querySelectorAll('button')) {
                        if (/关闭|确定|取消|知道了/.test(btn.textContent || '')) {
                            btn.click();
                            log('已自动关闭错误弹窗');
                            break;
                        }
                    }
                }
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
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
            case 'r': e.preventDefault(); autoExtractAuth(); autoFetchProducts(); log('🔄 已刷新Auth和商品列表'); break;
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
    //  Shadow DOM 面板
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
    width: 400px;
    background: linear-gradient(135deg, #0a0a1a 0%, #1a1a2e 100%);
    color: #e0e0e0;
    border-radius: 14px;
    box-shadow: 0 8px 40px rgba(0,0,0,.7), 0 0 0 1px rgba(255,255,255,.05);
    font-size: 13px; line-height: 1.5;
    user-select: none;
    overflow: hidden;
}
.hd {
    background: linear-gradient(135deg, #e17055, #d63031);
    padding: 10px 16px;
    display: flex; justify-content: space-between; align-items: center;
    cursor: move;
}
.hd .title { font-size: 14px; font-weight: 700; color: #fff; }
.hd button {
    background: rgba(255,255,255,.15); border: none; color: #fff;
    cursor: pointer; padding: 2px 8px; border-radius: 4px; font-size: 14px;
}
.hd button:hover { background: rgba(255,255,255,.3); }
.bd { padding: 14px 16px 16px; }
.st {
    padding: 10px; border-radius: 8px; text-align: center;
    font-weight: 700; margin-bottom: 12px; font-size: 14px;
    transition: all .3s;
}
.st-init { background: #2d3436; border: 1px solid #444; }
.st-ready { background: #0984e3; }
.st-retrying { background: #e17055; animation: pulse .8s infinite; }
.st-preview_ok { background: #fdcb6e; color: #2d3436; }
.st-signing { background: #6c5ce7; }
.st-success { background: #00b894; }
.st-failed { background: #d63031; }
@keyframes pulse { 50% { opacity: .65; } }
.info-row {
    font-size: 11px; padding: 6px 10px; background: #16213e;
    border-radius: 6px; margin-bottom: 8px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    border: 1px solid #2a3a5e;
}
.info-row .label { color: #888; }
.info-row .val { color: #74b9ff; }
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
.row input, .row select {
    padding: 5px 6px; border: 1px solid #3a3a5e; border-radius: 5px;
    background: #0d1117; color: #e0e0e0;
    text-align: center; font-size: 12px; outline: none;
}
.row input { width: 56px; }
.row select { width: 70px; }
.row input:focus, .row select:focus { border-color: #e17055; }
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
.btn-go { background: linear-gradient(135deg, #e17055, #d63031); }
.btn-stop { background: #2d3436; border: 1px solid #555 !important; }
.btn-prep { background: #16213e; border: 1px solid #444 !important; flex: .6 !important; font-size: 11px !important; }
.btn-time-set { background: #6c5ce7; flex: 0 0 auto !important; padding: 5px 10px !important; font-size: 11px !important; }
#timer-info { color: #fdcb6e; font-size: 12px; font-weight: 700; min-width: 40px; }
.logs {
    max-height: 200px; overflow-y: auto;
    background: #0d1117; border-radius: 7px;
    padding: 8px 10px; font-size: 11px; line-height: 1.8;
    border: 1px solid #1a2a3e;
}
.logs div { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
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
</style>
<div class="panel">
  <div class="hd" id="drag">
    <span class="title">🚀 GLM 全自动抢购 v5.1</span>
    <button id="min" title="最小化">−</button>
  </div>
  <div class="bd" id="bd">
    <div class="st st-init" id="st">🔌 初始化中...</div>

    <div class="info-row" id="auth-info">
      <span class="label">登录态:</span> <span class="val" id="auth-status">检测中...</span>
    </div>
    <div class="info-row" id="product-info">
      <span class="label">目标商品:</span> <span class="val" id="product-name">等待获取...</span>
    </div>

    <div class="stats">
      <div><div class="v" id="s-cnt">0</div>重试</div>
      <div><div class="v v-ok" id="s-ok">0</div>成功</div>
      <div><div class="v v-err" id="s-err">0</div>错误</div>
      <div><div class="v" id="s-ticket">0</div>验证码</div>
    </div>

    <div class="row">
      <label>并发</label>
      <input type="number" id="i-conc" value="${CFG.concurrency}" min="1" max="30">
      <label>极速</label>
      <input type="number" id="i-turbo" value="${CFG.turboConcurrency}" min="1" max="50">
      <label>套餐</label>
      <select id="s-plan">
        <option value="">自动</option>
        <option value="Lite" ${CFG.targetPlan==='Lite'?'selected':''}>Lite</option>
        <option value="Pro" ${CFG.targetPlan==='Pro'?'selected':''}>Pro</option>
        <option value="Max" ${CFG.targetPlan==='Max'?'selected':''}>Max</option>
      </select>
    </div>

    <div class="row">
      <label>周期</label>
      <select id="s-billing">
        <option value="">自动</option>
        <option value="monthly" ${CFG.targetBilling==='monthly'?'selected':''}>月付</option>
        <option value="quarterly" ${CFG.targetBilling==='quarterly'?'selected':''}>季付</option>
        <option value="yearly" ${CFG.targetBilling==='yearly'?'selected':''}>年付</option>
      </select>
      <label>定时</label>
      <input type="time" id="i-time" step="1" value="${CFG.rushTime}">
      <button class="btn-time-set" id="b-time">设定</button>
      <span id="timer-info"></span>
    </div>

    <div class="btns">
      <button class="btn-go" id="b-go">▶ 极速抢购</button>
      <button class="btn-stop" id="b-stop" style="display:none">■ 停止</button>
      <button class="btn-prep" id="b-prep">取码+准备</button>
    </div>

    <div class="logs" id="logs"></div>
    <div class="keys">
      <span>Alt+S 抢购</span><span>Alt+X 停止</span>
      <span>Alt+P 取码</span><span>Alt+R 刷新</span>
    </div>
  </div>
</div>`;

        document.body.appendChild(host);

        const $ = id => shadow.getElementById(id);

        $('b-go').onclick = startRush;
        $('b-stop').onclick = stopRush;
        $('b-prep').onclick = async () => {
            autoExtractAuth();
            await autoFetchProducts();
            await prefetchCaptchas(CFG.captchaPreFetch);
            log('✅ 准备完成');
        };
        $('b-time').onclick = () => {
            const v = $('i-time').value;
            if (v) { CFG.rushTime = v; saveCfg(); scheduleAt(v); }
        };

        $('i-conc').onchange = function() { CFG.concurrency = Math.max(1, +this.value || 8); saveCfg(); };
        $('i-turbo').onchange = function() { CFG.turboConcurrency = Math.max(1, +this.value || 16); saveCfg(); };
        $('s-plan').onchange = function() { CFG.targetPlan = this.value; saveCfg(); autoSelectTarget(); refreshUI(); };
        $('s-billing').onchange = function() { CFG.targetBilling = this.value; saveCfg(); autoSelectTarget(); refreshUI(); };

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

        // 启动自动初始化
        log('✅ GLM Sniper v5.1 全自动版已加载');
        initAll();
    }

    async function initAll() {
        // 1. 提取Auth
        autoExtractAuth();

        // 2. 同步时间
        await syncServerTime();

        // 3. 获取商品列表
        if (STATE.auth) {
            await autoFetchProducts();
        }

        // 4. 更新状态
        STATE.status = STATE.auth && STATE.targetProduct ? 'ready' : 'init';
        refreshUI();

        if (STATE.status === 'ready') {
            log('✅ 初始化完成，可直接按 Alt+S 抢购');
            autoSchedule();
        } else {
            log('⚠ 请登录后刷新页面，或检查网络');
        }

        // 5. 设置监控
        setupDialogWatcher();
        patchVueServerBusy();

        // 请求通知权限
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
            Notification.requestPermission();
        }
    }

    // ══════════════════════════════════════════════════════════════
    //  UI 更新
    // ══════════════════════════════════════════════════════════════
    let uiPending = false;
    function refreshUI() {
        if (uiPending) return;
        uiPending = true;
        requestAnimationFrame(() => {
            uiPending = false;
            if (!shadowRoot) return;
            const $ = id => shadowRoot.getElementById(id);

            const statusTexts = {
                init: ['st-init', '🔌 初始化中...'],
                ready: ['st-ready', '✅ 就绪'],
                retrying: ['st-retrying', `⚡重试中 ${STATE.count}/${CFG.maxRetry}`],
                preview_ok: ['st-preview_ok', `🎯 已锁定! bizId=${STATE.bizId}`],
                signing: ['st-signing', '💳 创建支付...'],
                success: ['st-success', `🎉 成功! orderId=${STATE.orderId || STATE.bizId}`],
                failed: ['st-failed', `❌ 失败 (${STATE.count}次)`],
            };
            const stEl = $('st');
            if (stEl) {
                const [cls, text] = statusTexts[STATE.status] || statusTexts.init;
                stEl.className = 'st ' + cls;
                stEl.textContent = text;
            }

            const authEl = $('auth-status');
            if (authEl) {
                authEl.textContent = STATE.auth ? `✅ ${STATE.auth.authorization.slice(-8)}...` : '❌ 未登录';
                authEl.style.color = STATE.auth ? '#00b894' : '#e17055';
            }

            const prodEl = $('product-name');
            if (prodEl) {
                prodEl.textContent = STATE.targetProduct
                    ? `${STATE.targetProduct.name} | ${STATE.targetProduct.billingPeriod} | ¥${STATE.targetProduct.totalAmount}`
                    : '等待获取...';
                prodEl.style.color = STATE.targetProduct ? '#74b9ff' : '#888';
            }

            const cntEl = $('s-cnt'); if (cntEl) cntEl.textContent = STATE.count;
            const okEl = $('s-ok'); if (okEl) okEl.textContent = STATE.stats.success;
            const errEl = $('s-err'); if (errEl) errEl.textContent = STATE.stats.errors;
            const ticketEl = $('s-ticket'); if (ticketEl) ticketEl.textContent = STATE.captchaTickets.length;

            const goBtn = $('b-go');
            const stopBtn = $('b-stop');
            if (goBtn && stopBtn) {
                const retrying = STATE.status === 'retrying' || STATE.status === 'signing';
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
            : entry.msg.includes('成功') || entry.msg.includes('✅') || entry.msg.includes('🎉') ? 'ok'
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
        if (STATE.status === 'retrying' || STATE.status === 'signing') {
            e.preventDefault();
            e.returnValue = '抢购进行中，确定离开吗？';
        }
    });

    // ══════════════════════════════════════════════════════════════
    //  启动
    // ══════════════════════════════════════════════════════════════
    console.log('[GLM-Sniper] v5.1 全自动版注入完成');
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', createPanel);
    } else {
        createPanel();
    }
})();
