import {
    chat,
    characters,
    this_chid,
    getCurrentChatId,
    getRequestHeaders,
    messageFormatting,
    activateSendButtons,
    deactivateSendButtons,
} from '../../../../script.js';
import { eventSource, event_types } from '../../../events.js';
import { selected_group } from '../../../group-chats.js';

const API_BASE = '/api/plugins/st-native-smooth-server';

function readUidCookie() {
    try {
        const m = document.cookie.match(/(?:^|;\s*)st_ns_uid=([^;]+)/);
        if (m && m[1]) return decodeURIComponent(m[1]).trim() || 'default-user';
    } catch { /* ignore */ }
    return 'default-user';
}

export function installStreamResumeClient(getSettings, hooks = {}) {
    if (globalThis.__stNsStreamResumeInstalled) return;
    globalThis.__stNsStreamResumeInstalled = true;

    // ===================== 5 状态机核心上下文 =====================
    // state: 'LOADING' | 'IDLE' | 'OWNER_STREAMING' | 'RECOVERING' | 'OBSERVER_STREAMING'
    const fsm = {
        state: 'LOADING',
        userHandle: readUidCookie(),
        chatKey: '',
        rawChatKey: '',
        chatEpoch: 1,
        activeJobId: '',
        activeJobEpoch: 0,
        activeGenType: 'normal',
        baseChatLength: 0,
        continuePrefixText: '',
        lockedSaveChatKey: '',
        observerStopConfirmUntil: 0,
        recoverStopConfirmUntil: 0,
        observerDisconnected: false,
        recoverTimer: null,
        recoverStartedAt: 0,
        persistFallbackTimer: null,
        reloading: false,
        authFailed: false,
    };

    let lastGenStart = { type: 'normal', dryRun: false, ts: 0, baseChatLength: 0, active: false };
    let lastPromptReady = null; // { ts, dryRun }
    let pendingProxyLaunch = null; // { chatKey, ts }
    let attachedStream = null; // { jobId, chatKey, chatEpoch, es, domEl, mesId, renderTimer, latestSnapshot }
    const abortedJobIds = new Set();
    const recentOwnEndedJobIds = new Set();
    const seenInChatJobIds = new Set();
    const reconciledMissedJobIds = new Set();
    const recentSelfLaunchOrStopByChat = new Map();

    function markOwnJobEnded(jobId) {
        if (!jobId) return;
        recentOwnEndedJobIds.add(jobId);
        setTimeout(() => recentOwnEndedJobIds.delete(jobId), 20000);
    }

    function snapshotChatJobIdsSeen() {
        if (!Array.isArray(chat)) return;
        for (let i = chat.length - 1; i >= Math.max(0, chat.length - 12); i--) {
            const jid = chat[i]?.extra?.st_ns_job_id;
            if (jid) seenInChatJobIds.add(jid);
        }
    }

    let globalEventSource = null;
    let globalReconnectTimer = null;
    let globalReconnectDelay = 1500;
    let deferredReconcileTimer = null;
    let sseToken = '';
    let sseTokenPromise = null;

    function stripChatKeyPrefix(k) {
        const s = String(k || '').trim();
        if (!s) return '';
        const idx = s.indexOf('::');
        if (idx > 0 && (s.slice(idx + 2).startsWith('char:') || s.slice(idx + 2).startsWith('group:'))) {
            return s.slice(idx + 2);
        }
        return s;
    }

    function qualifyChatKey(rawKey) {
        const clean = stripChatKeyPrefix(rawKey);
        if (!clean) return '';
        const h = fsm.userHandle || readUidCookie() || 'default-user';
        return `${h}::${clean}`;
    }

    function sameChatKey(a, b) {
        const ra = stripChatKeyPrefix(a);
        const rb = stripChatKeyPrefix(b);
        return Boolean(ra && rb && ra === rb);
    }

    function markSelfChatActivity(chatKey) {
        const rk = stripChatKeyPrefix(chatKey);
        if (rk) recentSelfLaunchOrStopByChat.set(rk, Date.now());
    }

    function markJobAbortedLocally(jobId) {
        if (!jobId) return;
        abortedJobIds.add(jobId);
        if (abortedJobIds.size > 60) {
            const first = abortedJobIds.values().next().value;
            if (first) abortedJobIds.delete(first);
        }
    }

    function notifyToast(msg, type = 'info') {
        try {
            if (typeof globalThis.toastr?.[type] === 'function') {
                globalThis.toastr[type](msg, '酒馆伴侣 · 断点续传', { preventDuplicates: true });
                return;
            }
        } catch { /* ignore */ }
        try {
            hooks.onNotice?.(msg, type);
        } catch { /* ignore */ }
    }

    function getActiveChatContext() {
        const fileName = getCurrentChatId?.() || '';
        if (!fileName) return null;
        if (selected_group) {
            const rawChatKey = `group:${selected_group}:${fileName}`;
            return {
                isGroup: true,
                groupId: String(selected_group),
                avatar: '',
                fileName: String(fileName),
                rawChatKey,
                chatKey: qualifyChatKey(rawChatKey),
                charName: 'Assistant',
            };
        }
        if (this_chid !== undefined && this_chid !== null && characters?.[this_chid]) {
            const ch = characters[this_chid];
            const avatar = String(ch.avatar || '');
            if (!avatar) return null;
            const rawChatKey = `char:${avatar}:${fileName}`;
            return {
                isGroup: false,
                groupId: '',
                avatar,
                fileName: String(fileName),
                rawChatKey,
                chatKey: qualifyChatKey(rawChatKey),
                charName: String(ch.name || 'Assistant'),
            };
        }
        return null;
    }

    function hasJobInCurrentChat(jobId) {
        if (!jobId || !Array.isArray(chat)) return false;
        for (let i = chat.length - 1; i >= Math.max(0, chat.length - 8); i--) {
            if (chat[i]?.extra?.st_ns_job_id === jobId) {
                seenInChatJobIds.add(jobId);
                return true;
            }
        }
        return false;
    }

    function isHostChatLoading() {
        return Boolean(globalThis.__stNsIsChatLoading?.() || globalThis.__stNsPendingFullLoad?.());
    }

    function clearTimers() {
        if (fsm.recoverTimer) {
            clearTimeout(fsm.recoverTimer);
            fsm.recoverTimer = null;
        }
        if (fsm.persistFallbackTimer) {
            clearTimeout(fsm.persistFallbackTimer);
            fsm.persistFallbackTimer = null;
        }
        if (deferredReconcileTimer) {
            clearTimeout(deferredReconcileTimer);
            deferredReconcileTimer = null;
        }
    }

    function clearPreviewDom(removeTempBubbles = true) {
        try {
            document.querySelectorAll('#chat .st-ns-attach-badge').forEach((el) => el.remove());
            if (removeTempBubbles) {
                document.querySelectorAll('#chat .st-ns-attach-mes').forEach((el) => el.remove());
            }
        } catch { /* ignore */ }
    }

    function closeAttachedStream(removeTempBubbles = false) {
        if (attachedStream) {
            try { attachedStream.es?.close(); } catch { /* ignore */ }
            if (attachedStream.renderTimer) clearTimeout(attachedStream.renderTimer);
            attachedStream = null;
        }
        clearPreviewDom(removeTempBubbles);
        if (fsm.state === 'RECOVERING') {
            syncActionButtonsByFsm();
        }
    }

    function setRecoverBanner(visible, text = '') {
        let bar = document.getElementById('st_ns_fsm_recover_banner');
        if (!visible) {
            if (bar) bar.remove();
            return;
        }
        if (!bar) {
            bar = document.createElement('div');
            bar.id = 'st_ns_fsm_recover_banner';
            bar.style.cssText = 'position:fixed;left:50%;bottom:86px;transform:translateX(-50%);z-index:9999;background:rgba(28,30,38,0.92);color:#fff;padding:8px 14px;border-radius:10px;font-size:12px;display:flex;align-items:center;gap:10px;box-shadow:0 4px 16px rgba(0,0,0,0.35);border:1px solid rgba(255,255,255,0.16);';
            document.body.appendChild(bar);
        }
        bar.innerHTML = '';
        const span = document.createElement('span');
        span.textContent = text || '后端断连恢复中，已锁定保存防覆盖...';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = '取消等待并解锁';
        btn.style.cssText = 'background:#e05a47;color:#fff;border:none;border-radius:6px;padding:3px 9px;font-size:11px;cursor:pointer;';
        btn.onclick = () => {
            notifyToast('已手动解除恢复锁定，正在与后端重新对齐聊天记录', 'warning');
            triggerSafeReload('manual_unlock_recover');
        };
        bar.appendChild(span);
        bar.appendChild(btn);
    }

    let isSyncingButtons = false;
    let guardedSendBtn = null;
    let guardedStopBtn = null;
    const buttonGuardObserver = typeof MutationObserver === 'function'
        ? new MutationObserver(() => {
            if (isSyncingButtons) return;
            if (fsm.state !== 'IDLE') {
                syncActionButtonsByFsm();
            }
        })
        : null;

    function setAttrIfDiff(el, name, value) {
        if (el.getAttribute(name) !== value) {
            el.setAttribute(name, value);
        }
    }

    function removeAttrIfHas(el, name) {
        if (el.hasAttribute(name)) {
            el.removeAttribute(name);
        }
    }

    function setStyleDisplayIfDiff(el, value, priority = '') {
        if (el.style.getPropertyValue('display') !== value || el.style.getPropertyPriority('display') !== priority) {
            el.style.setProperty('display', value, priority);
        }
    }

    function isRecoverStreamAttached() {
        return fsm.state === 'RECOVERING' && Boolean(attachedStream?.es && attachedStream.es.readyState === 1);
    }

    function isObserverStreamWaiting() {
        return fsm.state === 'OBSERVER_STREAMING'
            && fsm.observerDisconnected
            && !(attachedStream?.es && attachedStream.es.readyState === 1);
    }

    function syncActionButtonsByFsm() {
        isSyncingButtons = true;
        try {
            setAttrIfDiff(document.documentElement, 'data-st-ns-fsm-state', fsm.state);
            if (fsm.state === 'RECOVERING') {
                setAttrIfDiff(document.documentElement, 'data-st-ns-recover-phase', isRecoverStreamAttached() ? 'attached' : 'waiting');
                removeAttrIfHas(document.documentElement, 'data-st-ns-observer-phase');
            } else if (fsm.state === 'OBSERVER_STREAMING') {
                setAttrIfDiff(document.documentElement, 'data-st-ns-observer-phase', isObserverStreamWaiting() ? 'waiting' : 'attached');
                removeAttrIfHas(document.documentElement, 'data-st-ns-recover-phase');
            } else {
                removeAttrIfHas(document.documentElement, 'data-st-ns-recover-phase');
                removeAttrIfHas(document.documentElement, 'data-st-ns-observer-phase');
            }
            const sendBtn = document.getElementById('send_but');
            const stopBtn = document.getElementById('mes_stop');

            if (buttonGuardObserver) {
                if (sendBtn && sendBtn !== guardedSendBtn) {
                    guardedSendBtn = sendBtn;
                    buttonGuardObserver.observe(sendBtn, { attributes: true, attributeFilter: ['style', 'class', 'disabled', 'aria-disabled'] });
                }
                if (stopBtn && stopBtn !== guardedStopBtn) {
                    guardedStopBtn = stopBtn;
                    buttonGuardObserver.observe(stopBtn, { attributes: true, attributeFilter: ['style', 'class', 'disabled'] });
                }
            }

            if (sendBtn) {
                if (sendBtn.dataset.stNsFsmOrigTitle === undefined) {
                    sendBtn.dataset.stNsFsmOrigTitle = sendBtn.getAttribute('title') || '';
                }
                if (fsm.state === 'LOADING') {
                    if (!sendBtn.classList.contains('disabled')) sendBtn.classList.add('disabled');
                    if (!sendBtn.classList.contains('st-ns-fsm-disabled')) sendBtn.classList.add('st-ns-fsm-disabled');
                    setAttrIfDiff(sendBtn, 'aria-disabled', 'true');
                    setAttrIfDiff(sendBtn, 'title', '聊天同步中，请稍候...');
                } else if (fsm.state === 'OWNER_STREAMING' || fsm.state === 'RECOVERING' || fsm.state === 'OBSERVER_STREAMING') {
                    setStyleDisplayIfDiff(sendBtn, 'none', 'important');
                    if (sendBtn.classList.contains('st-ns-fsm-disabled')) sendBtn.classList.remove('st-ns-fsm-disabled');
                    removeAttrIfHas(sendBtn, 'aria-disabled');
                } else {
                    if (sendBtn.classList.contains('st-ns-fsm-disabled')) sendBtn.classList.remove('st-ns-fsm-disabled');
                    removeAttrIfHas(sendBtn, 'aria-disabled');
                    if (!sendBtn.hasAttribute('data-st-ns-boot-lock')) {
                        if (sendBtn.classList.contains('disabled')) sendBtn.classList.remove('disabled');
                        const origTitle = sendBtn.dataset.stNsFsmOrigTitle || '';
                        if (origTitle) setAttrIfDiff(sendBtn, 'title', origTitle);
                        else removeAttrIfHas(sendBtn, 'title');
                    }
                    if (sendBtn.style.getPropertyValue('display') === 'none' && sendBtn.style.getPropertyPriority('display') === 'important') {
                        sendBtn.style.removeProperty('display');
                    }
                }
            }

            if (stopBtn) {
                if (stopBtn.dataset.stNsFsmOrigTitle === undefined) {
                    stopBtn.dataset.stNsFsmOrigTitle = stopBtn.getAttribute('title') || '';
                }
                if (fsm.state === 'OWNER_STREAMING' || fsm.state === 'RECOVERING' || fsm.state === 'OBSERVER_STREAMING') {
                    setStyleDisplayIfDiff(stopBtn, 'flex', 'important');
                    if (!stopBtn.classList.contains('st-ns-fsm-stop-active')) stopBtn.classList.add('st-ns-fsm-stop-active');
                    if (fsm.state === 'RECOVERING') {
                        setAttrIfDiff(
                            stopBtn,
                            'title',
                            isRecoverStreamAttached()
                                ? '正在后台续传，点击可停止生成并保留已生成正文'
                                : '后端断连等待中，3 秒内连点两次可中止恢复并同步聊天',
                        );
                    } else if (fsm.state === 'OBSERVER_STREAMING') {
                        setAttrIfDiff(
                            stopBtn,
                            'title',
                            isObserverStreamWaiting()
                                ? '后端断连等待中，3 秒内连点两次可强制停止并保留已生成正文'
                                : '另一端正在生成中，3 秒内连点两次可强制停止并保留已生成正文',
                        );
                    } else {
                        setAttrIfDiff(stopBtn, 'title', '停止当前生成');
                    }
                } else {
                    if (stopBtn.classList.contains('st-ns-fsm-stop-active')) stopBtn.classList.remove('st-ns-fsm-stop-active');
                    const origStopTitle = stopBtn.dataset.stNsFsmOrigTitle || '';
                    if (origStopTitle) setAttrIfDiff(stopBtn, 'title', origStopTitle);
                    else removeAttrIfHas(stopBtn, 'title');
                    if (fsm.state === 'LOADING') {
                        setStyleDisplayIfDiff(stopBtn, 'none', 'important');
                    } else if (stopBtn.style.getPropertyPriority('display') === 'important') {
                        stopBtn.style.removeProperty('display');
                        stopBtn.style.display = 'none';
                    }
                }
            }
        } finally {
            // 清空本次同步自身触发的 MutationRecord，防止微任务阶段重入死循环
            try { buttonGuardObserver?.takeRecords(); } catch { /* ignore */ }
            isSyncingButtons = false;
        }
    }

    // ===================== 状态迁移函数 =====================

    function enterLoading(reason = '') {
        closeAttachedStream(true);
        clearTimers();
        setRecoverBanner(false);
        fsm.chatEpoch += 1;
        fsm.state = 'LOADING';
        fsm.activeJobId = '';
        fsm.activeJobEpoch = 0;
        fsm.continuePrefixText = '';
        fsm.lockedSaveChatKey = '';
        fsm.observerStopConfirmUntil = 0;
        fsm.recoverStopConfirmUntil = 0;
        fsm.observerDisconnected = false;
        const ctx = getActiveChatContext();
        fsm.chatKey = ctx?.chatKey || '';
        fsm.rawChatKey = ctx?.rawChatKey || '';
        syncActionButtonsByFsm();
        if (reason) console.debug('[st-native-smooth/fsm] -> LOADING:', reason, 'epoch=', fsm.chatEpoch);
    }

    function enterIdle(triggerReconcile = true) {
        closeAttachedStream(true);
        clearTimers();
        setRecoverBanner(false);
        const ctx = getActiveChatContext();
        fsm.state = 'IDLE';
        fsm.chatKey = ctx?.chatKey || '';
        fsm.rawChatKey = ctx?.rawChatKey || '';
        fsm.activeJobId = '';
        fsm.activeJobEpoch = 0;
        fsm.continuePrefixText = '';
        fsm.lockedSaveChatKey = '';
        fsm.observerStopConfirmUntil = 0;
        fsm.recoverStopConfirmUntil = 0;
        fsm.observerDisconnected = false;
        snapshotChatJobIdsSeen();
        try { activateSendButtons(); } catch { /* ignore */ }
        syncActionButtonsByFsm();
        if (triggerReconcile && fsm.chatKey) {
            const ep = fsm.chatEpoch;
            scheduleReconcile(ep, 60);
        }
    }

    function enterOwnerStreaming(jobId, jobEpoch, ctx, genType, baseChatLength) {
        closeAttachedStream(true);
        clearTimers();
        setRecoverBanner(false);
        fsm.state = 'OWNER_STREAMING';
        fsm.chatKey = ctx.chatKey;
        fsm.rawChatKey = ctx.rawChatKey;
        fsm.activeJobId = jobId;
        fsm.activeJobEpoch = Number(jobEpoch) || 0;
        fsm.activeGenType = genType || 'normal';
        fsm.baseChatLength = Number(baseChatLength) || 0;
        fsm.lockedSaveChatKey = '';
        fsm.observerStopConfirmUntil = 0;
        fsm.recoverStopConfirmUntil = 0;
        fsm.observerDisconnected = false;
        syncActionButtonsByFsm();
    }

    function enterRecovering(reason = '') {
        if (fsm.state === 'RECOVERING') return;
        const ctx = getActiveChatContext();
        const lockKey = fsm.rawChatKey || ctx?.rawChatKey || '';
        if (!lockKey) {
            enterIdle(false);
            return;
        }
        clearTimers();
        fsm.state = 'RECOVERING';
        fsm.lockedSaveChatKey = lockKey;
        fsm.recoverStartedAt = Date.now();
        fsm.observerStopConfirmUntil = 0;
        fsm.recoverStopConfirmUntil = 0;
        fsm.observerDisconnected = false;
        try { deactivateSendButtons(); } catch { /* ignore */ }
        syncActionButtonsByFsm();
        console.warn('[st-native-smooth/fsm] -> RECOVERING:', reason, 'job=', fsm.activeJobId, 'lockKey=', lockKey);

        // 25s 仍未重连恢复成功则展示可手动解锁的提示条，杜绝永久死锁
        fsm.recoverTimer = setTimeout(() => {
            if (fsm.state !== 'RECOVERING') return;
            setRecoverBanner(true, '后端超过 25 秒未恢复响应（已锁定保存防半截覆盖）');
        }, 25000);

        // 触发一轮重连/对账探测
        const ep = fsm.chatEpoch;
        scheduleReconcile(ep, 800);
    }

    function enterObserverStreaming(jobSnap, myEpoch) {
        if (myEpoch !== fsm.chatEpoch) return;
        const ctx = getActiveChatContext();
        if (!ctx || !sameChatKey(ctx.rawChatKey, jobSnap.chatKey)) return;
        if (abortedJobIds.has(jobSnap.jobId)) return;
        if (fsm.state === 'OWNER_STREAMING' && fsm.activeJobId === jobSnap.jobId) return;

        // 旁观接入前核对楼层基线：若本页缺少另一端刚发的用户楼，先完整重载拉齐后再进入旁观
        const baseLen = Number(jobSnap.baseChatLength) || 0;
        if (Array.isArray(chat) && chat.length < baseLen) {
            triggerSafeReload('observer_base_behind');
            return;
        }

        clearTimers();
        setRecoverBanner(false);
        fsm.state = 'OBSERVER_STREAMING';
        fsm.chatKey = ctx.chatKey;
        fsm.rawChatKey = ctx.rawChatKey;
        fsm.activeJobId = jobSnap.jobId;
        fsm.activeJobEpoch = Number(jobSnap.epoch) || 0;
        fsm.activeGenType = jobSnap.genType || 'normal';
        fsm.baseChatLength = baseLen;
        fsm.lockedSaveChatKey = ctx.rawChatKey;
        fsm.observerStopConfirmUntil = 0;
        fsm.recoverStopConfirmUntil = 0;
        fsm.observerDisconnected = false;
        try { deactivateSendButtons(); } catch { /* ignore */ }
        syncActionButtonsByFsm();
        attachToRunningJobStream(jobSnap, myEpoch, false);
    }

    async function triggerSafeReload(reason = '', emitRecovered = false) {
        if (fsm.reloading) return;
        const ctx = getActiveChatContext();
        if (!ctx) {
            enterIdle(false);
            return;
        }
        fsm.reloading = true;
        enterLoading(`safe_reload:${reason}`);
        const myEpoch = fsm.chatEpoch;
        try {
            if (typeof globalThis.__stNsReloadCurrentChatFromServer === 'function') {
                await globalThis.__stNsReloadCurrentChatFromServer(() => myEpoch === fsm.chatEpoch);
            }
        } catch (err) {
            console.warn('[st-native-smooth/fsm] 安全重载当前聊天失败:', err);
        } finally {
            fsm.reloading = false;
            if (myEpoch === fsm.chatEpoch) {
                finishLoadingAndReconcile();
                if (emitRecovered) emitRecoveredMessageEvents();
            }
        }
    }

    // 取回/接管的消息由后端写盘、前端仅重载聊天，酒馆不会触发 MESSAGE_RECEIVED 等事件，
    // 导致数据库等依赖这些事件的扩展不自动填表。重载完成后补发一次，行为与正常生成完成一致。
    function emitRecoveredMessageEvents() {
        try {
            const chat = globalThis.SillyTavern?.getContext?.()?.chat;
            if (!Array.isArray(chat) || !chat.length) return;
            const idx = chat.length - 1;
            const last = chat[idx];
            if (!last || last.is_user || last.is_system) return;
            if (last.__stNsRecoveredEmitted) return;
            last.__stNsRecoveredEmitted = true;
            const emit = (name, ...args) => {
                try { return eventSource.emit(event_types[name], ...args); } catch (e) { console.warn('[st-native-smooth/fsm] 补发事件失败', name, e); }
            };
            Promise.resolve(emit('MESSAGE_RECEIVED', idx, 'normal'))
                .then(() => emit('CHARACTER_MESSAGE_RENDERED', idx, 'normal'))
                .then(() => emit('GENERATION_ENDED', chat.length));
        } catch (e) {
            console.warn('[st-native-smooth/fsm] 补发取回事件异常', e);
        }
    }

    // ===================== 纯视觉只读预览渲染（绝不修改 chat 数组） =====================

    function renderPreviewBubble(jobSnap, isRecoverOwner = false) {
        if (!attachedStream || !jobSnap) return;
        if (attachedStream.chatEpoch !== fsm.chatEpoch) return;
        attachedStream.latestSnapshot = jobSnap;

        if (!attachedStream.domEl) {
            const chatEl = document.getElementById('chat');
            if (!chatEl) return;

            const genType = jobSnap.genType || 'normal';
            const baseLen = Number(jobSnap.baseChatLength);
            let targetMes = null;
            let mesId = Math.max(
                Array.isArray(chat) ? chat.length : 0,
                Number.isInteger(baseLen) && baseLen >= 0 ? baseLen : 0,
            );

            if (genType === 'swipe' || genType === 'continue' || genType === 'regenerate') {
                const allBot = chatEl.querySelectorAll('.mes[is_user="false"]:not(.st-ns-attach-mes)');
                const lastBot = allBot[allBot.length - 1] || null;
                if (lastBot) {
                    targetMes = lastBot;
                    mesId = Number(lastBot.getAttribute('mesid'));
                    if (!Number.isFinite(mesId)) mesId = Math.max(0, (chat?.length || 1) - 1);
                }
            } else if (isRecoverOwner && Number.isInteger(baseLen) && baseLen >= 0) {
                // 断连恢复态：若本页还留着原半截旧气泡，原位接管，绝不在下面盖新楼
                const candidate = chatEl.querySelector(`.mes[mesid="${baseLen}"][is_user="false"]:not(.st-ns-attach-mes)`)
                    || (() => {
                        if (Array.isArray(chat) && chat.length > baseLen) {
                            const allBot = chatEl.querySelectorAll('.mes[is_user="false"]:not(.st-ns-attach-mes)');
                            return allBot[allBot.length - 1] || null;
                        }
                        return null;
                    })();
                if (candidate) {
                    targetMes = candidate;
                    mesId = Number(candidate.getAttribute('mesid'));
                    if (!Number.isFinite(mesId)) mesId = baseLen;
                }
            }

            if (genType === 'continue') {
                const existingMsg = Array.isArray(chat) ? chat[mesId] : null;
                fsm.continuePrefixText = existingMsg ? String(existingMsg.mes || '') : '';
            } else {
                fsm.continuePrefixText = '';
            }

            if (targetMes) {
                const nameWrap = targetMes.querySelector('.ch_name');
                if (nameWrap && !nameWrap.querySelector('.st-ns-attach-badge')) {
                    const badge = document.createElement('span');
                    badge.className = 'st-ns-attach-badge';
                    badge.style.cssText = 'font-size:11px;opacity:0.78;margin-left:6px;';
                    badge.textContent = isRecoverOwner ? '后台续传恢复中...' : '另一端生成中（只读预览）...';
                    nameWrap.appendChild(badge);
                }
            } else {
                const existingAttaches = Array.from(chatEl.querySelectorAll(':scope > .mes.st-ns-attach-mes'));
                const reusable = existingAttaches.length > 0 ? existingAttaches[existingAttaches.length - 1] : null;
                if (reusable) {
                    for (let i = 0; i < existingAttaches.length - 1; i++) {
                        try { existingAttaches[i].remove(); } catch { /* ignore */ }
                    }
                    reusable.setAttribute('mesid', String(mesId));
                    const badgeEl = reusable.querySelector('.st-ns-attach-badge');
                    if (badgeEl) {
                        badgeEl.textContent = isRecoverOwner ? '后台续传恢复中...' : '另一端生成中（只读预览）...';
                    }
                    targetMes = reusable;
                } else {
                    const wrapper = document.createElement('div');
                    wrapper.className = 'mes st-ns-attach-mes';
                    wrapper.setAttribute('mesid', String(mesId));
                    wrapper.setAttribute('is_user', 'false');
                    wrapper.setAttribute('is_system', 'false');
                    wrapper.innerHTML = `
                        <div class="mes_block">
                            <div class="ch_name flex-container justifySpaceBetween">
                                <span class="name_text"></span>
                                <span class="st-ns-attach-badge" style="font-size:11px;opacity:0.78;"></span>
                            </div>
                            <div class="mes_reasoning_details" style="display:none;">
                                <div class="mes_reasoning_header"><span class="mes_reasoning_header_title">思考过程</span></div>
                                <div class="mes_reasoning"></div>
                            </div>
                            <div class="mes_text"></div>
                        </div>
                    `;
                    wrapper.querySelector('.name_text').textContent = jobSnap.charName || 'Assistant';
                    wrapper.querySelector('.st-ns-attach-badge').textContent = isRecoverOwner ? '后台续传恢复中...' : '另一端生成中（只读预览）...';
                    chatEl.appendChild(wrapper);
                    targetMes = wrapper;
                }
            }

            attachedStream.domEl = targetMes;
            attachedStream.mesId = mesId;
        }

        const domEl = attachedStream.domEl;
        const mesId = attachedStream.mesId;
        const charName = jobSnap.charName || 'Assistant';
        const rawContent = String(jobSnap.content || '');
        const displayContent = (jobSnap.genType === 'continue' && fsm.continuePrefixText)
            ? `${fsm.continuePrefixText}${rawContent}`
            : rawContent;
        const reasoningText = String(jobSnap.reasoning || '');

        const textEl = domEl.querySelector('.mes_text');
        if (textEl) {
            if (displayContent) {
                try {
                    textEl.innerHTML = messageFormatting(displayContent, charName, false, false, mesId);
                } catch {
                    textEl.textContent = displayContent;
                }
            } else if (!reasoningText) {
                textEl.textContent = '后台生成中，等待首字响应...';
            }
        }

        const reasoningWrap = domEl.querySelector('.mes_reasoning_details');
        const reasoningEl = domEl.querySelector('.mes_reasoning');
        if (reasoningWrap && reasoningEl && reasoningText) {
            reasoningWrap.style.display = '';
            try {
                reasoningEl.innerHTML = messageFormatting(reasoningText, charName, false, false, mesId, {}, true);
            } catch {
                reasoningEl.textContent = reasoningText;
            }
        }

        const chatEl = document.getElementById('chat');
        if (chatEl && chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 220) {
            chatEl.scrollTop = chatEl.scrollHeight;
        }
    }

    function scheduleRenderPreview(jobSnap, isRecoverOwner) {
        if (!attachedStream) return;
        attachedStream.latestSnapshot = jobSnap;
        if (attachedStream.renderTimer) return;
        attachedStream.renderTimer = setTimeout(() => {
            if (!attachedStream) return;
            attachedStream.renderTimer = null;
            renderPreviewBubble(attachedStream.latestSnapshot, isRecoverOwner);
        }, 50);
    }

    async function attachToRunningJobStream(jobSnap, myEpoch, isRecoverOwner) {
        if (!jobSnap?.jobId) return;
        if (myEpoch !== fsm.chatEpoch) return;
        if (attachedStream?.jobId === jobSnap.jobId && attachedStream.chatEpoch === myEpoch) return;

        closeAttachedStream(false);
        const tok = await ensureSseToken();
        if (!tok || myEpoch !== fsm.chatEpoch) return;
        if (fsm.state !== 'RECOVERING' && fsm.state !== 'OBSERVER_STREAMING') return;

        const es = new EventSource(`${API_BASE}/gen-attach?jobId=${encodeURIComponent(jobSnap.jobId)}&t=${encodeURIComponent(tok)}`, {
            withCredentials: true,
        });
        attachedStream = {
            jobId: jobSnap.jobId,
            chatKey: jobSnap.chatKey,
            chatEpoch: myEpoch,
            es,
            domEl: null,
            mesId: Array.isArray(chat) ? chat.length : 0,
            renderTimer: null,
            latestSnapshot: jobSnap,
        };

        es.onopen = () => {
            if (myEpoch !== fsm.chatEpoch) return;
            fsm.recoverStopConfirmUntil = 0;
            fsm.observerDisconnected = false;
            syncActionButtonsByFsm();
        };

        es.addEventListener('init', (ev) => {
            if (myEpoch !== fsm.chatEpoch) return;
            try {
                renderPreviewBubble(JSON.parse(ev.data), isRecoverOwner);
            } catch { /* ignore */ }
        });

        es.addEventListener('delta', (ev) => {
            if (myEpoch !== fsm.chatEpoch) return;
            try {
                const snap = JSON.parse(ev.data);
                scheduleRenderPreview({ ...(attachedStream?.latestSnapshot || jobSnap), ...snap }, isRecoverOwner);
            } catch { /* ignore */ }
        });

        es.addEventListener('done', (ev) => {
            if (myEpoch !== fsm.chatEpoch) return;
            let finalSnap = attachedStream?.latestSnapshot || jobSnap;
            try { finalSnap = JSON.parse(ev.data); } catch { /* ignore */ }
            closeAttachedStream(true);
            setRecoverBanner(false);

            if (finalSnap?.status === 'error' && finalSnap?.error) {
                notifyToast(`后台生成出错: ${finalSnap.error}`, 'error');
            }
            if (finalSnap?.savedByServer || finalSnap?.persisted) {
                triggerSafeReload('attach_done_persisted', !!isRecoverOwner);
                return;
            }
            // 发起端在线完成或点停时可能晚 100~500ms 写盘，等 chat_persisted 或 2.5s 兜底重载
            if (fsm.persistFallbackTimer) clearTimeout(fsm.persistFallbackTimer);
            const waitEpoch = fsm.chatEpoch;
            fsm.persistFallbackTimer = setTimeout(() => {
                fsm.persistFallbackTimer = null;
                if (waitEpoch !== fsm.chatEpoch) return;
                if (fsm.state === 'OBSERVER_STREAMING' || fsm.state === 'RECOVERING') {
                    triggerSafeReload('persist_fallback_timeout', !!isRecoverOwner);
                }
            }, 2500);
        });

        es.onerror = () => {
            if (myEpoch !== fsm.chatEpoch) {
                closeAttachedStream(false);
                return;
            }
            if (fsm.state === 'OBSERVER_STREAMING') {
                fsm.observerDisconnected = true;
            }
            if (es.readyState === EventSource.CLOSED) {
                sseToken = '';
                closeAttachedStream(false);
                syncActionButtonsByFsm();
                if (!fsm.authFailed) {
                    scheduleReconcile(myEpoch, 1500);
                }
            } else {
                syncActionButtonsByFsm();
            }
        };
    }

    // ===================== SSE 鉴权与全局事件 =====================

    async function ensureSseToken() {
        if (fsm.authFailed) return '';
        if (sseToken) return sseToken;
        if (sseTokenPromise) return sseTokenPromise;
        sseTokenPromise = (async () => {
            try {
                const resp = await fetch(`${API_BASE}/gen-sse-token`, { credentials: 'same-origin' });
                if (resp.status === 401) {
                    fsm.authFailed = true;
                    return '';
                }
                const data = await resp.json().catch(() => null);
                if (resp.ok && data?.token) {
                    sseToken = String(data.token);
                    if (data.userHandle) fsm.userHandle = String(data.userHandle);
                    return sseToken;
                }
            } catch { /* ignore */ }
            return '';
        })();
        const tok = await sseTokenPromise;
        sseTokenPromise = null;
        return tok;
    }

    function scheduleGlobalEventsReconnect() {
        if (fsm.authFailed || globalReconnectTimer) return;
        const delay = globalReconnectDelay;
        globalReconnectDelay = Math.min(8000, Math.round(globalReconnectDelay * 1.5));
        globalReconnectTimer = setTimeout(() => {
            globalReconnectTimer = null;
            connectGlobalEvents();
        }, delay);
    }

    async function connectGlobalEvents() {
        if (fsm.authFailed || globalEventSource) return;
        const tok = await ensureSseToken();
        if (!tok) {
            if (!fsm.authFailed) scheduleGlobalEventsReconnect();
            return;
        }
        globalEventSource = new EventSource(`${API_BASE}/gen-events?t=${encodeURIComponent(tok)}`, { withCredentials: true });

        globalEventSource.addEventListener('snapshot', (ev) => {
            globalReconnectDelay = 1500;
            try {
                const data = JSON.parse(ev.data);
                if (data?.userHandle) fsm.userHandle = String(data.userHandle);
            } catch { /* ignore */ }
            if (fsm.state !== 'LOADING') {
                reconcileWithServer(fsm.chatEpoch);
            }
        });

        globalEventSource.onerror = () => {
            sseToken = '';
            try { globalEventSource?.close(); } catch { /* ignore */ }
            globalEventSource = null;
            if (!fsm.authFailed) scheduleGlobalEventsReconnect();
        };

        globalEventSource.addEventListener('gen_started', (ev) => {
            try {
                const snap = JSON.parse(ev.data);
                if (abortedJobIds.has(snap.jobId)) return;
                const cur = getActiveChatContext();
                if (!cur || !sameChatKey(cur.rawChatKey, snap.chatKey)) return;
                const recentSelfTs = recentSelfLaunchOrStopByChat.get(cur.rawChatKey) || 0;
                const isSelfLaunching = (pendingProxyLaunch && sameChatKey(pendingProxyLaunch.chatKey, snap.chatKey) && (Date.now() - pendingProxyLaunch.ts < 8000))
                    || (Date.now() - recentSelfTs < 3000);

                if (fsm.state === 'IDLE' && !isSelfLaunching) {
                    enterObserverStreaming(snap, fsm.chatEpoch);
                } else if (fsm.state === 'RECOVERING' && fsm.activeJobId === snap.jobId) {
                    setRecoverBanner(false);
                    attachToRunningJobStream(snap, fsm.chatEpoch, true);
                }
            } catch { /* ignore */ }
        });

        globalEventSource.addEventListener('gen_detached', (ev) => {
            try {
                const snap = JSON.parse(ev.data);
                if (fsm.state === 'OWNER_STREAMING' && fsm.activeJobId === snap.jobId) {
                    fsm.activeJobEpoch = Number(snap.epoch) || (fsm.activeJobEpoch + 1);
                    enterRecovering('server_gen_detached');
                }
            } catch { /* ignore */ }
        });

        globalEventSource.addEventListener('chat_persisted', (ev) => {
            try {
                const data = JSON.parse(ev.data);
                const cur = getActiveChatContext();
                if (!cur || !sameChatKey(cur.rawChatKey, data.chatKey || data.rawChatKey)) return;

                // 后端写盘广播携带最新乐观锁版本号：立即同步到本页版本表，避免下一次原生保存带着旧版本被 409 拦截
                if (data.rev) {
                    try {
                        const revMap = globalThis.__stNsChatRevMap instanceof Map
                            ? globalThis.__stNsChatRevMap
                            : (globalThis.__stNsChatRevMap = new Map());
                        const rawKey = String(data.rawChatKey || '');
                        if (rawKey.startsWith('char:')) {
                            revMap.set(rawKey, String(data.rev));
                        } else if (rawKey.startsWith('group:')) {
                            const idx = rawKey.lastIndexOf(':');
                            const fileName = idx >= 0 ? rawKey.slice(idx + 1) : '';
                            if (fileName) revMap.set(`groupFile:${fileName.replace(/\.jsonl$/i, '')}`, String(data.rev));
                        }
                    } catch { /* ignore */ }
                }

                if (fsm.state === 'OWNER_STREAMING' && data.jobId && data.jobId === fsm.activeJobId && data.source !== 'server') {
                    return;
                }
                if (fsm.state === 'RECOVERING' || fsm.state === 'OBSERVER_STREAMING') {
                    triggerSafeReload(`chat_persisted:${data.source || ''}`);
                } else if (fsm.state === 'IDLE' && data.jobId && !hasJobInCurrentChat(data.jobId)) {
                    // 忽略本页自己刚刚原生保存触发的回环广播，避免本页收尾无意义重绘
                    if (recentOwnEndedJobIds.has(data.jobId) && data.source !== 'server') {
                        return;
                    }
                    triggerSafeReload('idle_chat_persisted_sync');
                }
            } catch { /* ignore */ }
        });

        globalEventSource.addEventListener('gen_aborted', (ev) => {
            try {
                const snap = JSON.parse(ev.data);
                const cur = getActiveChatContext();
                if (!cur || !sameChatKey(cur.rawChatKey, snap.chatKey)) return;
                if (fsm.state === 'OBSERVER_STREAMING' || fsm.state === 'RECOVERING') {
                    if (snap.savedByServer) {
                        triggerSafeReload('gen_aborted_saved');
                    } else {
                        // 若另一端在线点停后保存了半截字，等待 chat_persisted 或 1.2s 兜底重载
                        if (fsm.persistFallbackTimer) clearTimeout(fsm.persistFallbackTimer);
                        const waitEpoch = fsm.chatEpoch;
                        fsm.persistFallbackTimer = setTimeout(() => {
                            fsm.persistFallbackTimer = null;
                            if (waitEpoch === fsm.chatEpoch && (fsm.state === 'OBSERVER_STREAMING' || fsm.state === 'RECOVERING')) {
                                triggerSafeReload('gen_aborted_fallback');
                            }
                        }, 1200);
                    }
                }
            } catch { /* ignore */ }
        });

        globalEventSource.addEventListener('gen_notice', (ev) => {
            try {
                const data = JSON.parse(ev.data);
                if (data?.message) notifyToast(data.message, 'warning');
            } catch { /* ignore */ }
        });
    }

    // ===================== 与服务端对账（核心自愈入口） =====================

    function scheduleReconcile(expectedEpoch, delayMs = 600) {
        if (deferredReconcileTimer) clearTimeout(deferredReconcileTimer);
        deferredReconcileTimer = setTimeout(() => {
            deferredReconcileTimer = null;
            if (expectedEpoch !== fsm.chatEpoch) return;
            reconcileWithServer(expectedEpoch);
        }, delayMs);
    }

    function finishLoadingAndReconcile() {
        if (fsm.reloading || isHostChatLoading()) return;
        const ctx = getActiveChatContext();
        fsm.chatKey = ctx?.chatKey || '';
        fsm.rawChatKey = ctx?.rawChatKey || '';
        snapshotChatJobIdsSeen();
        if (!fsm.rawChatKey || fsm.authFailed) {
            enterIdle(false);
            return;
        }
        reconcileWithServer(fsm.chatEpoch, { fromLoading: true });
    }

    async function reconcileWithServer(expectedEpoch = fsm.chatEpoch, opts = {}) {
        const fromLoading = Boolean(opts?.fromLoading);
        if (fsm.authFailed || fsm.reloading) return;
        if (expectedEpoch !== fsm.chatEpoch) return;

        // 宿主仍在加载时绝不碰楼层或解锁发送；非 LOADING 主动对账时若仍处于 LOADING 也先等待
        if (isHostChatLoading() || (!fromLoading && fsm.state === 'LOADING')) {
            scheduleReconcile(expectedEpoch, 600);
            return;
        }

        const ctx = getActiveChatContext();
        if (!ctx?.rawChatKey) {
            if (fromLoading && fsm.state === 'LOADING') enterIdle(false);
            return;
        }
        // 聊天尚未载入内存且 DOM 无楼层时等待
        if (Array.isArray(chat) && chat.length === 0 && document.querySelectorAll('#chat > .mes').length === 0) {
            if (fromLoading) {
                enterIdle(false);
            } else {
                scheduleReconcile(expectedEpoch, 600);
            }
            return;
        }

        const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
        const timeoutId = abortCtrl ? setTimeout(() => { try { abortCtrl.abort(); } catch { /* ignore */ } }, 2500) : null;
        try {
            const resp = await fetch(`${API_BASE}/gen-status?chatKey=${encodeURIComponent(ctx.rawChatKey)}`, {
                credentials: 'same-origin',
                ...(abortCtrl ? { signal: abortCtrl.signal } : {}),
            });
            if (timeoutId) clearTimeout(timeoutId);
            if (resp.status === 401) {
                fsm.authFailed = true;
                enterIdle(false);
                return;
            }
            if (!resp.ok || expectedEpoch !== fsm.chatEpoch) {
                if (fromLoading && expectedEpoch === fsm.chatEpoch && fsm.state === 'LOADING') {
                    enterIdle(false);
                }
                return;
            }
            const data = await resp.json();
            if (expectedEpoch !== fsm.chatEpoch) return;
            if (data?.userHandle) fsm.userHandle = String(data.userHandle);

            const runningList = Array.isArray(data.running) ? data.running : [];
            const completedList = Array.isArray(data.completed) ? data.completed : [];

            // 1) RECOVERING 态对账：决定原位接管 / 重载收口 / 任务丢失退出防死锁
            if (fsm.state === 'RECOVERING') {
                const targetRunning = runningList.find((j) => j.jobId === fsm.activeJobId) || runningList[0] || null;
                if (targetRunning && !abortedJobIds.has(targetRunning.jobId)) {
                    setRecoverBanner(false);
                    fsm.activeJobId = targetRunning.jobId;
                    fsm.activeJobEpoch = Number(targetRunning.epoch) || fsm.activeJobEpoch;
                    attachToRunningJobStream(targetRunning, expectedEpoch, true);
                    return;
                }
                const targetDone = completedList.find((j) => j.jobId === fsm.activeJobId)
                    || completedList.find((j) => j.savedByServer && !hasJobInCurrentChat(j.jobId))
                    || null;
                if (targetDone) {
                    if (targetDone.status === 'error') {
                        notifyToast(`后端恢复生成失败: ${targetDone.error || '未知错误'}，已还原聊天记录`, 'error');
                    }
                    triggerSafeReload('recover_found_completed', true);
                    return;
                }
                // 后端已重启连通但查无此任务（如 V1 未持久化或未落盘即崩溃），立即解锁并重载还原防死锁
                notifyToast('后端重启后未能找回该次中断的生成任务，已还原至上次保存状态', 'warning');
                triggerSafeReload('recover_job_lost');
                return;
            }

            // 2) OWNER_STREAMING 态唤醒对账：检查手机锁屏/切后台是否已导致后端接管
            if (fsm.state === 'OWNER_STREAMING') {
                const curJob = runningList.find((j) => j.jobId === fsm.activeJobId);
                if (curJob && curJob.detached) {
                    enterRecovering('reconcile_owner_detached');
                    attachToRunningJobStream(curJob, expectedEpoch, true);
                    return;
                }
                const doneJob = completedList.find((j) => j.jobId === fsm.activeJobId);
                if (doneJob && doneJob.savedByServer && !hasJobInCurrentChat(doneJob.jobId) && !seenInChatJobIds.has(doneJob.jobId) && !reconciledMissedJobIds.has(doneJob.jobId)) {
                    reconciledMissedJobIds.add(doneJob.jobId);
                    triggerSafeReload('owner_wake_server_saved');
                }
                return;
            }

            // 3) IDLE / OBSERVER_STREAMING 对账
            if (runningList.length > 0 && !abortedJobIds.has(runningList[0].jobId)) {
                enterObserverStreaming(runningList[0], expectedEpoch);
                return;
            }
            const missedSaved = completedList.find((j) => (
                j.savedByServer
                && !hasJobInCurrentChat(j.jobId)
                && !seenInChatJobIds.has(j.jobId)
                && !reconciledMissedJobIds.has(j.jobId)
                && (j.content || j.reasoning)
            ));
            if (missedSaved) {
                reconciledMissedJobIds.add(missedSaved.jobId);
                triggerSafeReload('reconcile_missed_saved');
                return;
            }
            if (fsm.state === 'OBSERVER_STREAMING') {
                // 旁观目标已结束且无遗漏，重载收口回 IDLE
                triggerSafeReload('observer_finished_reconcile');
                return;
            }
            if (fromLoading && fsm.state === 'LOADING' && expectedEpoch === fsm.chatEpoch) {
                // 确认后端无运行中任务且无遗漏后，才点亮发送按钮进入 IDLE
                enterIdle(false);
            }
        } catch {
            if (timeoutId) clearTimeout(timeoutId);
            if (fromLoading && expectedEpoch === fsm.chatEpoch && fsm.state === 'LOADING') {
                enterIdle(false);
            } else if ((fsm.state === 'RECOVERING' || fsm.state === 'OBSERVER_STREAMING') && expectedEpoch === fsm.chatEpoch) {
                if (fsm.state === 'OBSERVER_STREAMING') {
                    fsm.observerDisconnected = true;
                    syncActionButtonsByFsm();
                }
                scheduleReconcile(expectedEpoch, 1500);
            }
        }
    }

    // ===================== 域名匹配辅助 =====================

    function parseRelayDomainEntry(rawItem) {
        let s = String(rawItem || '').trim().toLowerCase();
        if (!s) return null;
        if (s.startsWith('*.')) s = s.slice(2);
        const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`;
        try {
            const parsed = new URL(withScheme);
            if (!parsed.hostname) return null;
            return {
                host: parsed.host.toLowerCase(),
                hostname: parsed.hostname.toLowerCase(),
                hasPort: Boolean(parsed.port),
            };
        } catch {
            const clean = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0];
            if (!clean) return null;
            const hostname = clean.replace(/:\d+$/, '');
            return { host: clean, hostname, hasPort: clean !== hostname };
        }
    }

    function shouldEnableV2ForUrl(targetUrl, settings) {
        if (!settings?.v2StreamResume) return false;
        const allowList = String(settings.v2RelayDomains || '').trim();
        if (!allowList) return !settings?.v2ExplicitOnly;
        try {
            const target = new URL(String(targetUrl || '').trim());
            const targetHost = target.host.toLowerCase();
            const targetHostname = target.hostname.toLowerCase();
            const items = allowList.split(/[\s,;]+/).map(parseRelayDomainEntry).filter(Boolean);
            return items.some((item) => {
                if (item.hasPort) return targetHost === item.host;
                return targetHostname === item.hostname || targetHostname.endsWith(`.${item.hostname}`);
            });
        } catch {
            return false;
        }
    }

    // ===================== 1. 监听 SillyTavern 生成生命周期 =====================

    eventSource.on(event_types.GENERATION_STARTED, (type, _params, dryRun) => {
        if (dryRun) return;
        lastPromptReady = null;
        lastGenStart = {
            type: String(type || 'normal'),
            dryRun: false,
            ts: Date.now(),
            baseChatLength: Array.isArray(chat) ? chat.length : 0,
            active: true,
        };
    });

    if (event_types.CHAT_COMPLETION_PROMPT_READY) {
        eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, (eventData) => {
            if (eventData?.dryRun) return;
            lastPromptReady = { ts: Date.now(), dryRun: false };
        });
    }

    eventSource.on(event_types.GENERATION_STOPPED, () => {
        const ctx = getActiveChatContext();
        if (ctx?.rawChatKey) markSelfChatActivity(ctx.rawChatKey);
        if (fsm.state === 'OWNER_STREAMING') {
            if (fsm.activeJobId && fsm.activeJobId !== 'pending') {
                markJobAbortedLocally(fsm.activeJobId);
                markOwnJobEnded(fsm.activeJobId);
            }
            enterIdle(false);
        }
        lastGenStart.active = false;
        lastPromptReady = null;
        if (pendingProxyLaunch) pendingProxyLaunch.aborted = true;
    });

    eventSource.on(event_types.GENERATION_ENDED, () => {
        lastGenStart.active = false;
        lastPromptReady = null;
        pendingProxyLaunch = null;
        if (fsm.state !== 'OWNER_STREAMING' || !fsm.activeJobId || fsm.activeJobId === 'pending') return;
        const finishedJobId = fsm.activeJobId;
        const finishedEpoch = fsm.activeJobEpoch;
        const finishedCtx = getActiveChatContext();
        const sawCleanEnd = Boolean(fsm.sawCleanStreamEnd);
        markOwnJobEnded(finishedJobId);
        enterIdle(false);
        setTimeout(async () => {
            try {
                const resp = await fetch(`${API_BASE}/gen-client-saved`, {
                    method: 'POST',
                    headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                    credentials: 'same-origin',
                    body: JSON.stringify({ jobId: finishedJobId, epoch: finishedEpoch }),
                });
                if (resp.status === 409) {
                    // 后端已接管写入，重载一次确保一致
                    triggerSafeReload('client_saved_409');
                }
            } catch {
                // 若流未正常结束且连 /gen-client-saved 都网络失败（后端被杀），切入 RECOVERING 保护当前半截状态
                if (!sawCleanEnd && !abortedJobIds.has(finishedJobId) && fsm.state === 'IDLE' && finishedCtx?.rawChatKey) {
                    fsm.activeJobId = finishedJobId;
                    fsm.activeJobEpoch = finishedEpoch;
                    fsm.rawChatKey = finishedCtx.rawChatKey;
                    fsm.chatKey = finishedCtx.chatKey;
                    enterRecovering('gen_ended_server_unreachable');
                }
            }
        }, 120);
    });

    // ===================== 2. 统一点击拦截（旁观/恢复保护 + 分状态 #mes_stop） =====================

    document.addEventListener('click', (ev) => {
        const target = ev.target;
        if (!(target instanceof Element)) return;

        // 2.1 LOADING / RECOVERING / OBSERVER_STREAMING 期间锁定发送、重生成、编辑、删除操作
        if (fsm.state === 'LOADING' || fsm.state === 'RECOVERING' || fsm.state === 'OBSERVER_STREAMING') {
            if (target.closest('#send_but, #option_regenerate, #option_continue, #mes_continue, #mes_impersonate, .swipe_right, .swipe_left, .mes_edit, .mes_edit_done, .mes_edit_delete, #option_delete_mes')) {
                ev.preventDefault();
                ev.stopImmediatePropagation();
                notifyToast(
                    fsm.state === 'LOADING'
                        ? '聊天同步中，请稍候完成后再操作'
                        : (fsm.state === 'RECOVERING'
                            ? '后端断连恢复中，请稍候完成后再操作'
                            : '另一端正在生成中，暂不可发送、编辑或删楼'),
                    'info',
                );
                return;
            }
        }

        // 2.2 停止按钮 #mes_stop 分状态处理
        const stopBtn = target.closest('#mes_stop');
        if (!stopBtn) return;

        // 托管/恢复/旁观状态下仅允许用户真实手指/鼠标点击（isTrusted === true），拦截脚本模拟点击或返回键 Escape 误停
        if (fsm.state !== 'IDLE' && !ev.isTrusted) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            console.warn(`[st-native-smooth] 已拦截非用户真实点击的 #mes_stop 触发 (isTrusted=false, state=${fsm.state})`);
            return;
        }

        const ctx = getActiveChatContext();
        if (fsm.state === 'LOADING') {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            return;
        }

        // 旁观端停止：第 1 次拦截防误杀，3 秒内第 2 次确认强停（有正文则后端落盘保留）
        if (fsm.state === 'OBSERVER_STREAMING') {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            const now = Date.now();
            if (now > fsm.observerStopConfirmUntil) {
                fsm.observerStopConfirmUntil = now + 3000;
                notifyToast('当前消息由另一端发起，3 秒内再点一次「停止」可强制停止并保留已生成正文', 'warning');
                return;
            }
            fsm.observerStopConfirmUntil = 0;
            const targetJobId = fsm.activeJobId || attachedStream?.jobId || '';
            if (targetJobId) markJobAbortedLocally(targetJobId);
            if (ctx?.rawChatKey) markSelfChatActivity(ctx.rawChatKey);
            fetch(`${API_BASE}/gen-abort`, {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({
                    jobId: targetJobId,
                    chatKey: ctx?.rawChatKey || '',
                    allowSavePartial: true,
                    forceObserver: true,
                    triggerSource: 'OBSERVER_STREAMING',
                    isTrusted: Boolean(ev.isTrusted),
                }),
            }).then(() => {
                triggerSafeReload('observer_force_abort');
            }).catch(() => {
                triggerSafeReload('observer_force_abort_err');
            });
            return;
        }

        // 断连恢复态停止：未连上续传流（等待期）需 3 秒内二次确认防误触；已连上续传则直接停并保留非空正文
        if (fsm.state === 'RECOVERING') {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            if (!isRecoverStreamAttached()) {
                const now = Date.now();
                if (now > fsm.recoverStopConfirmUntil) {
                    fsm.recoverStopConfirmUntil = now + 3000;
                    notifyToast('正在等待后端重连，3 秒内再点一次「停止」将中止恢复并保留已有正文', 'warning');
                    return;
                }
            }
            fsm.recoverStopConfirmUntil = 0;
            const targetJobId = fsm.activeJobId || attachedStream?.jobId || '';
            if (targetJobId) markJobAbortedLocally(targetJobId);
            if (ctx?.rawChatKey) markSelfChatActivity(ctx.rawChatKey);
            fetch(`${API_BASE}/gen-abort`, {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({
                    jobId: targetJobId,
                    chatKey: ctx?.rawChatKey || '',
                    allowSavePartial: true,
                    forceObserver: false,
                    triggerSource: 'RECOVERING',
                    isTrusted: Boolean(ev.isTrusted),
                }),
            }).then(() => {
                triggerSafeReload('recover_user_abort');
            }).catch(() => {
                triggerSafeReload('recover_user_abort_err');
            });
            return;
        }

        // OWNER_STREAMING（谁发谁停谁存）：包含正在等待首字响应头 (pending) 期间，立即通知后端掐断且绝不抢写盘
        if (fsm.state === 'OWNER_STREAMING') {
            const targetJobId = (fsm.activeJobId && fsm.activeJobId !== 'pending') ? fsm.activeJobId : '';
            if (pendingProxyLaunch) {
                pendingProxyLaunch.aborted = true;
                pendingProxyLaunch.abortTrusted = Boolean(ev.isTrusted);
            }
            if (targetJobId) {
                markJobAbortedLocally(targetJobId);
                markOwnJobEnded(targetJobId);
            }
            if (ctx?.rawChatKey) markSelfChatActivity(ctx.rawChatKey);
            fetch(`${API_BASE}/gen-abort`, {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({
                    jobId: targetJobId,
                    chatKey: ctx?.rawChatKey || '',
                    allowSavePartial: false,
                    forceObserver: false,
                    triggerSource: 'OWNER_STREAMING',
                    isTrusted: Boolean(ev.isTrusted),
                }),
            }).catch(() => {});
        }
    }, true);

    // ===================== 3. 劫持 /api/backends/chat-completions/generate =====================

    const origFetch = window.fetch.bind(window);
    window.fetch = async function stNsStreamResumeFetch(input, init = {}) {
        const method = String(init?.method || input?.method || 'GET').toUpperCase();
        if (method !== 'POST') {
            return origFetch(input, init);
        }
        const url = typeof input === 'string' ? input : (input?.url || '');
        if (!url.includes('/api/backends/chat-completions/generate')) {
            return origFetch(input, init);
        }
        if (true) {
            const settings = getSettings();
            const isKeepAlive = Boolean(settings?.keepAliveGen || settings?.v2StreamResume);
            if (isKeepAlive && !lastGenStart.dryRun && typeof init?.body === 'string') {
                let parsedBody = null;
                try { parsedBody = JSON.parse(init.body); } catch { /* ignore */ }
                if (parsedBody) {
                    const isRecentStart = lastGenStart.active || (Date.now() - lastGenStart.ts < 120000);
                    const skipMainType = ['quiet', 'impersonate'].includes(lastGenStart.type);
                    const ctx = getActiveChatContext();
                    const stCtx = globalThis.SillyTavern?.getContext?.();
                    const mainStreamEnabled = stCtx?.chatCompletionSettings?.stream_openai !== false;
                    const promptReadyRequired = Boolean(event_types.CHAT_COMPLETION_PROMPT_READY);
                    const promptReadyValid = !promptReadyRequired || (
                        lastPromptReady && !lastPromptReady.dryRun && (Date.now() - lastPromptReady.ts < 60000)
                    );
                    const isBackgroundSubRequest = Boolean(parsedBody?.json_schema)
                        || (mainStreamEnabled && parsedBody?.stream === false)
                        || !promptReadyValid;

                    const isMainChatJob = Boolean(
                        isRecentStart
                        && !skipMainType
                        && fsm.state === 'IDLE'
                        && !isBackgroundSubRequest
                        && ctx?.rawChatKey
                    );

                    const headers = new Headers(init?.headers || {});
                    headers.set('Content-Type', 'application/json');

                    if (isMainChatJob) {
                        const targetUrl = parsedBody.custom_url || parsedBody.reverse_proxy || '';
                        const enableV2 = shouldEnableV2ForUrl(targetUrl, settings);
                        const genType = lastGenStart.type || 'normal';
                        const baseLen = Number(lastGenStart.baseChatLength) || 0;
                        const isStreamReq = parsedBody.stream !== false;
                        const proxyBody = JSON.stringify({
                            payload: parsedBody,
                            meta: {
                                chatKey: ctx.rawChatKey,
                                avatar: ctx.avatar,
                                groupId: ctx.groupId,
                                fileName: ctx.fileName,
                                charName: ctx.charName,
                                genType,
                                baseChatLength: baseLen,
                                enableV2,
                            },
                        });

                        const launchCtx = { chatKey: ctx.rawChatKey, ts: Date.now(), aborted: false };
                        pendingProxyLaunch = launchCtx;
                        markSelfChatActivity(ctx.rawChatKey);
                        // 发包前立即进入 OWNER_STREAMING('pending')，封死等首字响应头期间点停止/断网竞态
                        enterOwnerStreaming('pending', 0, ctx, genType, baseLen);
                        fsm.sawCleanStreamEnd = false;
                        const capturedLaunchEpoch = fsm.chatEpoch;
                        let resp;
                        try {
                            resp = await origFetch(`${API_BASE}/gen-proxy`, {
                                ...init,
                                method: 'POST',
                                headers,
                                body: proxyBody,
                                credentials: 'same-origin',
                            });
                        } catch (err) {
                            const wasAborted = launchCtx.aborted || err?.name === 'AbortError';
                            if (pendingProxyLaunch === launchCtx) pendingProxyLaunch = null;
                            if (fsm.state === 'OWNER_STREAMING' && fsm.chatEpoch === capturedLaunchEpoch) {
                                if (wasAborted) {
                                    enterIdle(false);
                                } else {
                                    enterRecovering(`proxy_launch_err:${err?.message || ''}`);
                                }
                            }
                            throw err;
                        }

                        if (pendingProxyLaunch === launchCtx) pendingProxyLaunch = null;

                        if (resp.status === 409) {
                            if (fsm.state === 'OWNER_STREAMING' && fsm.chatEpoch === capturedLaunchEpoch) {
                                enterIdle(false);
                            }
                            notifyToast('当前聊天正在另一端生成中，已为您同步接收画面', 'warning');
                            reconcileWithServer(fsm.chatEpoch);
                            return resp;
                        }
                        if (!resp.ok) {
                            if (fsm.state === 'OWNER_STREAMING' && fsm.chatEpoch === capturedLaunchEpoch) {
                                enterIdle(false);
                            }
                            return resp;
                        }

                        const jobId = resp.headers.get('x-st-ns-job-id') || '';
                        const jobEpoch = Number(resp.headers.get('x-st-ns-epoch') || 0);

                        if (launchCtx.aborted && jobId) {
                            // 若在等待首字响应头期间用户已经点过停止，拿到 jobId 后立刻补发精确停止并退出
                            markJobAbortedLocally(jobId);
                            markOwnJobEnded(jobId);
                            fetch(`${API_BASE}/gen-abort`, {
                                method: 'POST',
                                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                                credentials: 'same-origin',
                                body: JSON.stringify({
                                    jobId,
                                    chatKey: ctx.rawChatKey,
                                    allowSavePartial: false,
                                    forceObserver: false,
                                    triggerSource: 'OWNER_PENDING_LAUNCH',
                                    isTrusted: Boolean(launchCtx.abortTrusted),
                                }),
                            }).catch(() => {});
                            if (fsm.state === 'OWNER_STREAMING' && fsm.chatEpoch === capturedLaunchEpoch) {
                                enterIdle(false);
                            }
                            return resp;
                        }

                        if (jobId) {
                            if (fsm.state === 'OWNER_STREAMING' && fsm.chatEpoch === capturedLaunchEpoch) {
                                fsm.activeJobId = jobId;
                                fsm.activeJobEpoch = jobEpoch;
                            } else {
                                enterOwnerStreaming(jobId, jobEpoch, ctx, genType, baseLen);
                                fsm.sawCleanStreamEnd = false;
                            }

                            // 监听流式读取通道：若后端进程被杀/网络异常断流（且非用户主动停止），0ms 立即转入 RECOVERING 锁定保存防污染硬盘
                            if (isStreamReq && resp.body && typeof resp.body.getReader === 'function') {
                                const origReader = resp.body.getReader();
                                const decoder = new TextDecoder();
                                let sawDoneMarker = false;
                                let tailText = '';
                                const capturedEpoch = fsm.chatEpoch;
                                const wrappedStream = new ReadableStream({
                                    async pull(controller) {
                                        try {
                                            const { done, value } = await origReader.read();
                                            if (done) {
                                                if (!sawDoneMarker
                                                    && !abortedJobIds.has(jobId)
                                                    && fsm.state === 'OWNER_STREAMING'
                                                    && fsm.activeJobId === jobId
                                                    && fsm.chatEpoch === capturedEpoch) {
                                                    enterRecovering('stream_eof_without_done');
                                                }
                                                controller.close();
                                                return;
                                            }
                                            if (value) {
                                                const chunkStr = decoder.decode(value, { stream: true });
                                                tailText = (tailText + chunkStr).slice(-320);
                                                if (tailText.includes('[DONE]') || /"finish_reason"\s*:\s*"[^"]+"/.test(tailText)) {
                                                    sawDoneMarker = true;
                                                    if (fsm.activeJobId === jobId) fsm.sawCleanStreamEnd = true;
                                                }
                                                controller.enqueue(value);
                                            }
                                        } catch (streamErr) {
                                            const isUserAbort = abortedJobIds.has(jobId) || (streamErr?.name === 'AbortError' && abortedJobIds.has(jobId));
                                            if (!isUserAbort
                                                && !sawDoneMarker
                                                && fsm.state === 'OWNER_STREAMING'
                                                && fsm.activeJobId === jobId
                                                && fsm.chatEpoch === capturedEpoch) {
                                                enterRecovering(`stream_read_error:${streamErr?.message || ''}`);
                                            }
                                            controller.error(streamErr);
                                        }
                                    },
                                    cancel(reason) {
                                        if (!sawDoneMarker
                                            && !abortedJobIds.has(jobId)
                                            && !launchCtx.aborted
                                            && fsm.state === 'OWNER_STREAMING'
                                            && fsm.activeJobId === jobId
                                            && fsm.chatEpoch === capturedEpoch) {
                                            enterRecovering('stream_cancelled_without_done');
                                        }
                                        return origReader.cancel(reason).catch(() => {});
                                    },
                                });
                                return new Response(wrappedStream, {
                                    status: resp.status,
                                    statusText: resp.statusText,
                                    headers: resp.headers,
                                });
                            }
                        }
                        return resp;
                    }

                    // 旁路/扩展请求（如数据库交火、填表、摘要等）：100% 放行原生请求，不走托管代理
                    return origFetch(input, init);
                }
            }
        }

        return origFetch(input, init);
    };

    // ===================== 4. 切换聊天、唤醒对账与全局桥接钩子 =====================

    eventSource.on(event_types.CHAT_CHANGED, () => {
        if (fsm.reloading) return;
        const cur = getActiveChatContext();
        const curRaw = cur?.rawChatKey || '';
        const switchedChat = !sameChatKey(curRaw, fsm.rawChatKey);
        if (switchedChat) {
            enterLoading('chat_changed_switched');
        }
        if (!isHostChatLoading()) {
            finishLoadingAndReconcile();
        }
    });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && !fsm.authFailed && fsm.state !== 'LOADING') {
            if (!globalEventSource) connectGlobalEvents();
            reconcileWithServer(fsm.chatEpoch);
        }
    }, { passive: true });

    window.addEventListener('online', () => {
        if (!fsm.authFailed && fsm.state !== 'LOADING') {
            if (!globalEventSource) connectGlobalEvents();
            reconcileWithServer(fsm.chatEpoch);
        }
    }, { passive: true });

    // 暴露给 index.js 与诊断测试的稳定接口
    globalThis.__stNsIsStreamSaveLocked = (rawChatKey = '') => {
        if (fsm.state !== 'RECOVERING' && fsm.state !== 'OBSERVER_STREAMING') return false;
        if (!fsm.lockedSaveChatKey) return false;
        if (!rawChatKey) return true;
        return sameChatKey(rawChatKey, fsm.lockedSaveChatKey);
    };

    globalThis.__stNsOnChatLoadingStart = (reason = 'host_load') => {
        if (fsm.reloading) return;
        enterLoading(reason);
    };

    globalThis.__stNsOnChatLoadingDone = () => {
        if (fsm.reloading || isHostChatLoading()) return;
        if (fsm.state === 'LOADING') {
            finishLoadingAndReconcile();
        } else if (fsm.state === 'IDLE') {
            reconcileWithServer(fsm.chatEpoch);
        }
    };

    globalThis.__stNsSyncStreamResume = () => {
        globalThis.__stNsOnChatLoadingDone();
    };

    globalThis.__stNsGetFsmState = () => ({
        state: fsm.state,
        userHandle: fsm.userHandle,
        chatKey: fsm.chatKey,
        rawChatKey: fsm.rawChatKey,
        chatEpoch: fsm.chatEpoch,
        activeJobId: fsm.activeJobId,
        lockedSaveChatKey: fsm.lockedSaveChatKey,
        reloading: fsm.reloading,
    });

    syncActionButtonsByFsm();
    let networkStarted = false;
    const startStreamResumeNetwork = () => {
        if (networkStarted) return;
        networkStarted = true;
        connectGlobalEvents();
        // 初始若宿主未处于加载且已有聊天则向后端核对状态后再决定进入 IDLE 或 OBSERVER_STREAMING
        setTimeout(() => {
            if (fsm.state === 'LOADING' && !isHostChatLoading()) {
                const ctx = getActiveChatContext();
                if (ctx?.rawChatKey && ((Array.isArray(chat) && chat.length > 0) || document.querySelectorAll('#chat > .mes').length > 0)) {
                    finishLoadingAndReconcile();
                }
            }
        }, 400);
    };
    globalThis.__stNsStartStreamResumeNetwork = startStreamResumeNetwork;
    if (!hooks?.deferNetworkUntilAppReady) {
        startStreamResumeNetwork();
    }

    return {
        syncCurrentChatState: () => reconcileWithServer(fsm.chatEpoch),
        getState: () => globalThis.__stNsGetFsmState(),
    };
}
