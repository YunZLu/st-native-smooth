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
        // 发起端原流断连后由 fetch 包装器在原 ReadableStream 上无缝续传（不回退到预览气泡/前端定稿）
        ownerStreamResuming: false,
        // 强制结束挂起的宿主生成时，屏蔽随之而来的 GENERATION_STOPPED / GENERATION_ENDED 生命周期处理
        suppressLifecycleUntil: 0,
    };

    let lastGenStart = { type: 'normal', dryRun: false, ts: 0, baseChatLength: 0, active: false };
    let lastPromptReady = null; // { ts, dryRun }
    let pendingProxyLaunch = null; // { chatKey, ts }
    let attachedStream = null; // { jobId, chatKey, chatEpoch, es, domEl, mesId, renderTimer, latestSnapshot }
    const abortedJobIds = new Set();
    const recentOwnEndedJobIds = new Set();
    const seenInChatJobIds = new Set();
    const reconciledMissedJobIds = new Set();
    const finalizingJobIds = new Set();
    const recentSelfLaunchOrStopByChat = new Map();

    function computeMesSignature(msg) {
        if (!msg || typeof msg !== 'object') return '';
        const role = msg.is_user ? 'U' : 'A';
        const sendDate = String(msg.send_date || '');
        const head = String(msg.mes || '').slice(0, 64);
        return `${role}:${sendDate}:${head}`;
    }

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
        fsm.ownerStreamResuming = false;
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
        fsm.ownerStreamResuming = false;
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
        fsm.ownerStreamResuming = false;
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

    // 重载排队：重载期间到达的新重载请求（如 client_finalized_sync 恰好落在 409 重载 / chat_persisted 重载途中）
    // 不能直接丢弃，否则本次重载拉取的仍是定稿前的旧聊天，定稿后的新楼层只写进了磁盘而内存里缺失（表现为「没有正文」）。
    // 这里合并为一次后续重载，并让调用方等待后续重载完成后再继续（例如补发 CHARACTER_MESSAGE_RENDERED）。
    let queuedSafeReload = null;

    async function triggerSafeReload(reason = '', emitRecovered = false) {
        if (fsm.reloading) {
            if (!queuedSafeReload) {
                let resolveFn = null;
                const promise = new Promise((resolve) => { resolveFn = resolve; });
                queuedSafeReload = { reason, emitRecovered: Boolean(emitRecovered), promise, resolve: resolveFn, epoch: fsm.chatEpoch };
            } else {
                queuedSafeReload.reason = reason || queuedSafeReload.reason;
                queuedSafeReload.emitRecovered = queuedSafeReload.emitRecovered || Boolean(emitRecovered);
            }
            return queuedSafeReload.promise;
        }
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
            const queued = queuedSafeReload;
            queuedSafeReload = null;
            if (queued) {
                try {
                    if (queued.epoch === fsm.chatEpoch) {
                        await triggerSafeReload(queued.reason, queued.emitRecovered);
                    }
                } catch { /* ignore */ }
                try { queued.resolve(); } catch { /* ignore */ }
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
            if (finalSnap?.needsClientFinalize || finalSnap?.status === 'pending_client_finalize') {
                finalizePendingRawJob(finalSnap, myEpoch, { isRecoverOwner: !!isRecoverOwner });
                return;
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
                } else if (fsm.state === 'RECOVERING' && fsm.activeJobId === snap.jobId && !fsm.ownerStreamResuming) {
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

                // 后端写盘广播携带最新内容哈希（v0.7）：立即同步到本页 base 表
                if (data.baseHash) {
                    try {
                        const baseMap = globalThis.__stNsChatBaseMap instanceof Map
                            ? globalThis.__stNsChatBaseMap
                            : (globalThis.__stNsChatBaseMap = new Map());
                        const rawKey = String(data.rawChatKey || '');
                        if (rawKey.startsWith('char:')) {
                            baseMap.set(rawKey, String(data.baseHash));
                        } else if (rawKey.startsWith('group:')) {
                            const sepIdx = rawKey.lastIndexOf(':');
                            const fileName = sepIdx >= 0 ? rawKey.slice(sepIdx + 1) : '';
                            if (fileName) baseMap.set('groupFile:' + fileName.replace(/\.jsonl$/i, ''), String(data.baseHash));
                        }
                    } catch { /* ignore */ }
                }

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
                            const sepIdx = rawKey.lastIndexOf(':');
                            const fileName = sepIdx >= 0 ? rawKey.slice(sepIdx + 1) : '';
                            if (fileName) revMap.set('groupFile:' + fileName.replace(/\.jsonl$/i, ''), String(data.rev));
                        }
                    } catch { /* ignore */ }
                }

                if (fsm.state === 'OWNER_STREAMING' && data.jobId && data.jobId === fsm.activeJobId && data.source !== 'server') {
                    return;
                }
                if (fsm.ownerStreamResuming) return;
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

        globalEventSource.addEventListener('gen_raw_ready', (ev) => {
            try {
                const snap = JSON.parse(ev.data);
                const cur = getActiveChatContext();
                if (!cur || !sameChatKey(cur.rawChatKey, snap.chatKey)) return;
                // 原流无缝续传期间由续传协程负责把帧补进酒馆流；宿主聊天仍在加载时交给加载完成后的对账处理
                if (fsm.ownerStreamResuming || isHostChatLoading()) return;
                // 本页正在 OWNER 流式生成：原生流会自己收尾并保存，若此时再定稿会把同一条回复重复插进聊天
                if (fsm.state === 'OWNER_STREAMING') return;
                if (fsm.state !== 'LOADING') {
                    finalizePendingRawJob(snap, fsm.chatEpoch, { isRecoverOwner: fsm.state === 'RECOVERING' });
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

    // ===================== 原始响应解析与单条精确落盘定稿 =====================

    function mergeToolCallDeltaClient(toolCalls, deltaTool, fallbackIdx = 0) {
        if (!deltaTool || typeof deltaTool !== 'object') return;
        const idx = Number.isInteger(deltaTool.index) && deltaTool.index >= 0 ? deltaTool.index : fallbackIdx;
        while (toolCalls.length <= idx) {
            toolCalls.push({ id: '', type: 'function', function: { name: '', arguments: '' } });
        }
        const entry = toolCalls[idx];
        if (typeof deltaTool.id === 'string' && deltaTool.id) entry.id = deltaTool.id;
        if (typeof deltaTool.type === 'string' && deltaTool.type) entry.type = deltaTool.type;
        if (deltaTool.function && typeof deltaTool.function === 'object') {
            if (typeof deltaTool.function.name === 'string') entry.function.name += deltaTool.function.name;
            if (typeof deltaTool.function.arguments === 'string') entry.function.arguments += deltaTool.function.arguments;
        }
    }

    function parseRawResponseToDraft(rawPayload, jobSnap) {
        let text = '';
        let reasoning = '';
        const toolCalls = [];
        const images = [];

        const consumeParsedObj = (obj) => {
            if (!obj || typeof obj !== 'object') return;
            if (Array.isArray(obj.candidates)) {
                const parts = obj.candidates[0]?.content?.parts;
                if (Array.isArray(parts)) {
                    for (const part of parts) {
                        if (part?.inlineData && !part.thought && part.inlineData.data) {
                            images.push(`data:${part.inlineData.mimeType || 'image/png'};base64,${part.inlineData.data}`);
                        } else if (typeof part?.text === 'string') {
                            if (part.thought) reasoning += part.text;
                            else text += part.text;
                        } else if (part?.functionCall && typeof part.functionCall === 'object') {
                            const fc = part.functionCall;
                            toolCalls.push({
                                id: typeof fc.id === 'string' ? fc.id : '',
                                type: 'function',
                                function: {
                                    name: String(fc.name || ''),
                                    arguments: typeof fc.args === 'string' ? fc.args : JSON.stringify(fc.args ?? {}),
                                },
                            });
                        }
                    }
                }
            } else if (Array.isArray(obj.choices)) {
                const choice = obj.choices[0];
                const delta = choice?.delta;
                if (delta) {
                    if (typeof delta.content === 'string') text += delta.content;
                    else if (Array.isArray(delta.content)) {
                        for (const p of delta.content) {
                            if (typeof p?.text === 'string') text += p.text;
                        }
                    }
                    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
                    else if (typeof delta.reasoning === 'string') reasoning += delta.reasoning;
                    else if (typeof delta.thinking === 'string') reasoning += delta.thinking;
                    if (Array.isArray(delta.tool_calls)) {
                        for (let i = 0; i < delta.tool_calls.length; i++) {
                            mergeToolCallDeltaClient(toolCalls, delta.tool_calls[i], i);
                        }
                    }
                } else if (choice?.message && typeof choice.message === 'object') {
                    if (typeof choice.message.content === 'string') text += choice.message.content;
                    if (typeof choice.message.reasoning_content === 'string') reasoning += choice.message.reasoning_content;
                    else if (typeof choice.message.reasoning === 'string') reasoning += choice.message.reasoning;
                    if (Array.isArray(choice.message.tool_calls)) {
                        for (let i = 0; i < choice.message.tool_calls.length; i++) {
                            mergeToolCallDeltaClient(toolCalls, choice.message.tool_calls[i], i);
                        }
                    }
                }
            }
        };

        if (rawPayload?.isStream) {
            const frames = Array.isArray(rawPayload.rawFrames) ? rawPayload.rawFrames : [];
            for (const f of frames) {
                const rawText = String(f?.raw || '');
                const dataLines = [];
                for (const line of rawText.split(/\r?\n/)) {
                    if (line.startsWith('data:')) {
                        dataLines.push(line.slice(5).trimStart());
                    }
                }
                const dataStr = dataLines.join('\n').trim();
                if (!dataStr || dataStr === '[DONE]') continue;
                try {
                    consumeParsedObj(JSON.parse(dataStr));
                } catch { /* ignore non-JSON frame */ }
            }
        } else if (typeof rawPayload?.rawBody === 'string' && rawPayload.rawBody.trim()) {
            try {
                consumeParsedObj(JSON.parse(rawPayload.rawBody));
            } catch { /* ignore */ }
        }

        // 输出通道伪工具兜底解包：若原始帧未经过服务端解包（如旧版本暂存的原始响应），
        // actual_content 工具调用参数里的正文就是本轮真正正文，不应落成空正文 + 伪工具调用
        if (!text && toolCalls.length > 0) {
            const remaining = [];
            for (const tc of toolCalls) {
                const rawName = String(tc?.function?.name || '').trim().toLowerCase();
                const bare = rawName.replace(/^.*[.:/]/, '').replace(/^.*__/, '');
                if (bare === 'actual_content') {
                    let argsObj = null;
                    try { argsObj = JSON.parse(String(tc?.function?.arguments || '')); } catch { argsObj = null; }
                    const extracted = argsObj && typeof argsObj === 'object'
                        ? (typeof argsObj.content === 'string' ? argsObj.content
                            : (typeof argsObj.actual_content === 'string' ? argsObj.actual_content : null))
                        : null;
                    if (typeof extracted === 'string' && extracted.length > 0) {
                        text = extracted;
                        continue;
                    }
                }
                remaining.push(tc);
            }
            if (text) toolCalls.splice(0, toolCalls.length, ...remaining);
        }

        if (!text && !reasoning && toolCalls.length === 0) {
            text = String(jobSnap?.content || '');
            reasoning = String(jobSnap?.reasoning || '');
        }
        return { text, reasoning, toolCalls, images };
    }

    async function finalizePendingRawJob(jobSnap, expectedEpoch = fsm.chatEpoch, opts = {}) {
        const jobId = String(jobSnap?.jobId || '').trim();
        if (!jobId || finalizingJobIds.has(jobId)) return false;
        if (expectedEpoch !== fsm.chatEpoch) return false;
        if (hasJobInCurrentChat(jobId)) return false;
        // 本页仍在 OWNER 流式/续传中：由原流原生收尾保存，禁止并行定稿造成重复楼层
        if (fsm.state === 'OWNER_STREAMING' || fsm.ownerStreamResuming) return false;

        const ctx = getActiveChatContext();
        if (!ctx?.rawChatKey || !sameChatKey(ctx.rawChatKey, jobSnap.chatKey)) return false;

        finalizingJobIds.add(jobId);
        let restoreLiveChatOnFailure = null;
        try {
            const rawResp = await fetch(`${API_BASE}/gen-pending-raw?jobId=${encodeURIComponent(jobId)}`, {
                credentials: 'same-origin',
            });
            if (!rawResp.ok) {
                return false;
            }
            const rawPayload = await rawResp.json();
            if (expectedEpoch !== fsm.chatEpoch) return false;

            const draft = parseRawResponseToDraft(rawPayload, jobSnap);
            const genType = String(jobSnap.genType || 'normal');
            const nowStr = new Date().toISOString();
            const liveChat = Array.isArray(chat) ? chat : [];
            const lastIdx = liveChat.length - 1;
            const lastMsg = lastIdx >= 0 ? liveChat[lastIdx] : null;

            let targetIdx = liveChat.length;
            let workingMsg;
            if (genType === 'continue' && lastMsg && !lastMsg.is_user) {
                targetIdx = lastIdx;
                workingMsg = {
                    ...structuredClone(lastMsg),
                    mes: `${String(lastMsg.mes || '')}${draft.text}`,
                    extra: {
                        ...(lastMsg.extra && typeof lastMsg.extra === 'object' ? structuredClone(lastMsg.extra) : {}),
                        st_ns_job_id: jobId,
                        ...(draft.reasoning ? { reasoning: `${String(lastMsg.extra?.reasoning || '')}${draft.reasoning}` } : {}),
                        ...(draft.toolCalls.length > 0 ? { tool_calls: draft.toolCalls } : {}),
                    },
                };
            } else if (genType === 'swipe' && lastMsg && !lastMsg.is_user) {
                targetIdx = lastIdx;
                const swipes = Array.isArray(lastMsg.swipes) ? [...lastMsg.swipes] : [String(lastMsg.mes || '')];
                swipes.push(draft.text);
                const newSwipeId = swipes.length - 1;
                const swipeInfo = Array.isArray(lastMsg.swipe_info) ? structuredClone(lastMsg.swipe_info) : [];
                if (draft.reasoning) {
                    swipeInfo[newSwipeId] = { ...(swipeInfo[newSwipeId] || {}), extra: { reasoning: draft.reasoning } };
                }
                workingMsg = {
                    ...structuredClone(lastMsg),
                    mes: draft.text,
                    swipes,
                    swipe_id: newSwipeId,
                    swipe_info: swipeInfo,
                    extra: {
                        ...(lastMsg.extra && typeof lastMsg.extra === 'object' ? structuredClone(lastMsg.extra) : {}),
                        st_ns_job_id: jobId,
                        ...(draft.reasoning ? { reasoning: draft.reasoning } : {}),
                        ...(draft.toolCalls.length > 0 ? { tool_calls: draft.toolCalls } : {}),
                    },
                };
            } else {
                if (genType === 'regenerate' && lastMsg && !lastMsg.is_user) {
                    targetIdx = lastIdx;
                }
                workingMsg = {
                    name: jobSnap.charName || ctx.charName || 'Assistant',
                    is_user: false,
                    is_system: false,
                    send_date: nowStr,
                    mes: draft.text,
                    extra: {
                        api: 'custom',
                        ...(jobSnap.model ? { model: jobSnap.model } : {}),
                        st_ns_job_id: jobId,
                        ...(draft.reasoning ? { reasoning: draft.reasoning } : {}),
                        ...(draft.toolCalls.length > 0 ? { tool_calls: draft.toolCalls } : {}),
                    },
                    swipes: [draft.text],
                    swipe_id: 0,
                };
            }

            // 暂放入内存 chat[] 跑完酒馆前端 MESSAGE_RECEIVED 扩展/工具提取管线，再取出定稿对象。
            // 定稿写入期间必须让 chat[] 与磁盘定稿保持一致（不回填旧快照）：MESSAGE_RECEIVED 会触发部分扩展的
            // 防抖保存，若此时 chat[] 已还原为缺楼层的旧数据，而 /gen-finalize-message 成功后 CAS base 已更新为
            // 定稿后文件哈希，该保存会通过 CAS 校验并把刚写盘的定稿整份覆盖回旧楼层（丢失已接收内容）。
            const hadPrevAtTarget = targetIdx < liveChat.length;
            const prevSnapshot = hadPrevAtTarget ? structuredClone(liveChat[targetIdx]) : null;
            liveChat[targetIdx] = workingMsg;
            try {
                await eventSource.emit(event_types.MESSAGE_RECEIVED, targetIdx, genType);
            } catch (err) {
                console.warn('[st-native-smooth/fsm] MESSAGE_RECEIVED 预处理异常:', err);
            }
            const finalizedMes = structuredClone(liveChat[targetIdx]);
            liveChat[targetIdx] = finalizedMes;
            let reloadedDuringFinalize = false;
            restoreLiveChatOnFailure = () => {
                if (reloadedDuringFinalize) return;
                if (hadPrevAtTarget) liveChat[targetIdx] = prevSnapshot;
                else if (liveChat.length > targetIdx) liveChat.length = targetIdx;
            };

            const getFinalizeBase = () => {
                try {
                    const baseMap = globalThis.__stNsChatBaseMap instanceof Map ? globalThis.__stNsChatBaseMap : null;
                    if (!baseMap) return '';
                    const rawKey = String(ctx.rawChatKey || '');
                    if (rawKey.startsWith('char:')) return baseMap.get(rawKey) || '';
                    if (rawKey.startsWith('group:')) {
                        const sepIdx = rawKey.lastIndexOf(':');
                        const fileName = sepIdx >= 0 ? rawKey.slice(sepIdx + 1) : '';
                        return fileName ? (baseMap.get('groupFile:' + fileName.replace(/\.jsonl$/i, '')) || '') : '';
                    }
                } catch { /* ignore */ }
                return '';
            };
            const applyFinalizeHeaders = (resp) => {
                try {
                    const hBase = resp.headers.get('X-ST-NS-Chat-Base') || '';
                    const hRev = resp.headers.get('X-ST-NS-Chat-Rev') || '';
                    const rawKey = String(ctx.rawChatKey || '');
                    if (hBase) {
                        const baseMap = globalThis.__stNsChatBaseMap instanceof Map ? globalThis.__stNsChatBaseMap : (globalThis.__stNsChatBaseMap = new Map());
                        if (rawKey.startsWith('char:')) baseMap.set(rawKey, hBase);
                        else if (rawKey.startsWith('group:')) {
                            const sepIdx = rawKey.lastIndexOf(':');
                            const fileName = sepIdx >= 0 ? rawKey.slice(sepIdx + 1) : '';
                            if (fileName) baseMap.set('groupFile:' + fileName.replace(/\.jsonl$/i, ''), hBase);
                        }
                    }
                    if (hRev) {
                        const revMap = globalThis.__stNsChatRevMap instanceof Map ? globalThis.__stNsChatRevMap : (globalThis.__stNsChatRevMap = new Map());
                        if (rawKey.startsWith('char:')) revMap.set(rawKey, hRev);
                        else if (rawKey.startsWith('group:')) {
                            const sepIdx = rawKey.lastIndexOf(':');
                            const fileName = sepIdx >= 0 ? rawKey.slice(sepIdx + 1) : '';
                            if (fileName) revMap.set('groupFile:' + fileName.replace(/\.jsonl$/i, ''), hRev);
                        }
                    }
                } catch { /* ignore */ }
            };
            const submitFinalize = async (forceAfterReload = false) => {
                const baseHash = getFinalizeBase();
                const headers = { ...getRequestHeaders(), 'Content-Type': 'application/json', 'X-ST-NS-Client': '2' };
                if (baseHash) headers['X-ST-NS-Chat-Base'] = baseHash;
                return fetch(`${API_BASE}/gen-finalize-message`, {
                    method: 'POST',
                    headers,
                    credentials: 'same-origin',
                    body: JSON.stringify({
                        jobId,
                        chatKey: ctx.rawChatKey,
                        epoch: Number(jobSnap.epoch) || 0,
                        genType,
                        baseChatLength: Number(jobSnap.baseChatLength) || 0,
                        lastMesSignature: String(jobSnap.lastMesSignature || ''),
                        finalizedMes,
                        forceAfterReload,
                        baseHash,
                        meta: {
                            avatar: ctx.avatar,
                            groupId: ctx.groupId,
                            fileName: ctx.fileName,
                        },
                    }),
                });
            };

            let finResp = await submitFinalize(Boolean(opts.forceAfterReload));
            if (finResp.status === 409) {
                const conflictData = await finResp.json().catch(() => null);
                if (conflictData?.code === 'conflict_chat_modified' || conflictData?.code === 'stale_base' || conflictData?.error === 'stale_base') {
                    notifyToast('检测到聊天记录已被其他端更新，正在同步最新楼层后落盘', 'warning');
                    reloadedDuringFinalize = true;
                    // 与其它重载串行：若已有重载在途先等它结束，期间置 fsm.reloading 让新的 triggerSafeReload 排队，
                    // 避免两次全量重载交错拉取（一次拿到定稿前旧聊天）导致内存楼层与磁盘不一致。
                    const waitReloadIdle = async () => {
                        const t0 = Date.now();
                        while (fsm.reloading && Date.now() - t0 < 4000) await sleepMs(50);
                    };
                    await waitReloadIdle();
                    const prevReloading = fsm.reloading;
                    fsm.reloading = true;
                    try {
                        if (typeof globalThis.__stNsReloadCurrentChatFromServer === 'function') {
                            await globalThis.__stNsReloadCurrentChatFromServer(() => expectedEpoch === fsm.chatEpoch);
                        }
                    } finally {
                        fsm.reloading = prevReloading;
                    }
                    if (!fsm.reloading && queuedSafeReload) {
                        const q = queuedSafeReload;
                        queuedSafeReload = null;
                        try {
                            if (q.epoch === fsm.chatEpoch) await triggerSafeReload(q.reason, q.emitRecovered);
                        } catch { /* ignore */ }
                        try { q.resolve(); } catch { /* ignore */ }
                    }
                    if (genType === 'normal') {
                        finResp = await submitFinalize(true);
                    }
                }
            }

            if (finResp.ok) {
                applyFinalizeHeaders(finResp);
                seenInChatJobIds.add(jobId);
                closeAttachedStream(true);
                setRecoverBanner(false);
                await triggerSafeReload('client_finalized_sync', false);
                try {
                    const reloadedChat = globalThis.SillyTavern?.getContext?.()?.chat;
                    if (Array.isArray(reloadedChat) && reloadedChat.length > 0) {
                        const idx = reloadedChat.length - 1;
                        reloadedChat[idx].__stNsRecoveredEmitted = true;
                        await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, idx, genType);
                        await eventSource.emit(event_types.GENERATION_ENDED, reloadedChat.length);
                    }
                } catch { /* ignore */ }
                return true;
            }
            try { restoreLiveChatOnFailure?.(); } catch { /* ignore */ }
            return false;
        } catch (err) {
            console.warn('[st-native-smooth/fsm] finalizePendingRawJob 失败:', err);
            try { restoreLiveChatOnFailure?.(); } catch { /* ignore */ }
            return false;
        } finally {
            finalizingJobIds.delete(jobId);
        }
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
            const pendingFinalizeList = Array.isArray(data.pendingFinalize) ? data.pendingFinalize : [];
            const completedList = Array.isArray(data.completed) ? data.completed : [];

            const pendingForChat = pendingFinalizeList.find((j) => (
                !hasJobInCurrentChat(j.jobId)
                && !seenInChatJobIds.has(j.jobId)
                && !finalizingJobIds.has(j.jobId)
            )) || null;

            // 1) RECOVERING 态对账：决定原位接管 / 原始响应定稿 / 重载收口 / 任务丢失退出防死锁
            if (fsm.state === 'RECOVERING') {
                if (fsm.ownerStreamResuming) {
                    // 发起端原流无缝续传进行中：只同步服务端 epoch，不挂预览气泡、不抢跑前端定稿
                    const curResuming = runningList.find((j) => j.jobId === fsm.activeJobId)
                        || pendingFinalizeList.find((j) => j.jobId === fsm.activeJobId);
                    if (curResuming) fsm.activeJobEpoch = Number(curResuming.epoch) || fsm.activeJobEpoch;
                    return;
                }
                const targetRunning = runningList.find((j) => j.jobId === fsm.activeJobId) || runningList[0] || null;
                if (targetRunning && !abortedJobIds.has(targetRunning.jobId)) {
                    setRecoverBanner(false);
                    fsm.activeJobId = targetRunning.jobId;
                    fsm.activeJobEpoch = Number(targetRunning.epoch) || fsm.activeJobEpoch;
                    attachToRunningJobStream(targetRunning, expectedEpoch, true);
                    return;
                }
                const targetPending = pendingFinalizeList.find((j) => j.jobId === fsm.activeJobId) || pendingForChat;
                if (targetPending) {
                    setRecoverBanner(false);
                    await finalizePendingRawJob(targetPending, expectedEpoch, { isRecoverOwner: true });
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
                if (pendingForChat && pendingForChat.jobId === fsm.activeJobId) {
                    enterRecovering('reconcile_owner_pending_finalize');
                    await finalizePendingRawJob(pendingForChat, expectedEpoch, { isRecoverOwner: true });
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
            if (pendingForChat) {
                await finalizePendingRawJob(pendingForChat, expectedEpoch, { isRecoverOwner: false });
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
            lastMesSignature: Array.isArray(chat) && chat.length > 0 ? computeMesSignature(chat[chat.length - 1]) : '',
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
        if (Date.now() < fsm.suppressLifecycleUntil) return;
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
        if (Date.now() < fsm.suppressLifecycleUntil) return;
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

    // ===================== 发起端原流无缝续传（后端被杀/重启后仍在原 ReadableStream 上继续喂帧） =====================
    // 目的：不把截断流当成正常结束交给酒馆（否则酒馆会拿半截 tool_calls 去执行工具、或把半截正文当完整回复保存），
    // 而是进入 RECOVERING 后持续轮询服务端已恢复任务的原始响应帧，把缺失帧按序补进原流，最后补 [DONE]，
    // 让酒馆的 StreamingProcessor / 工具调用递归 / 原生保存流程像从未断线一样继续跑完。
    function sleepMs(ms) {
        return new Promise((r) => setTimeout(r, ms));
    }

    async function resumeOwnerStreamIntoController(controller, resumeState, jobId, deliveredUpTo, capturedEpoch, encoder) {
        fsm.ownerStreamResuming = true;
        if (!fsm.activeJobId || fsm.activeJobId === 'pending') fsm.activeJobId = jobId;
        if (!fsm.lockedSaveChatKey) {
            const ctx0 = getActiveChatContext();
            if (ctx0?.rawChatKey) fsm.lockedSaveChatKey = ctx0.rawChatKey;
        }
        let jobSnap = null;
        let missPolls = 0;
        let lastDeliveredSeq = Number.isFinite(deliveredUpTo) ? deliveredUpTo : -1;
        while (!resumeState.cancelled && fsm.chatEpoch === capturedEpoch && fsm.ownerStreamResuming) {
            let rawOk = false;
            try {
                const rawResp = await fetch(`${API_BASE}/gen-pending-raw?jobId=${encodeURIComponent(jobId)}`, {
                    credentials: 'same-origin',
                });
                if (rawResp.ok) {
                    rawOk = true;
                    missPolls = 0;
                    const payload = await rawResp.json();
                    if (payload?.job) jobSnap = payload.job;
                    const frames = Array.isArray(payload?.rawFrames) ? payload.rawFrames : [];
                    for (const f of frames) {
                        const seqNum = Number(f?.seq);
                        const seq = Number.isFinite(seqNum) ? seqNum : null;
                        if (seq !== null && seq <= lastDeliveredSeq) continue;
                        const rawText = String(f?.raw || '');
                        if (!rawText) continue;
                        try {
                            controller.enqueue(encoder.encode(rawText.endsWith('\n\n') ? rawText : `${rawText}\n\n`));
                        } catch {
                            return;
                        }
                        if (seq !== null && seq > lastDeliveredSeq) lastDeliveredSeq = seq;
                    }
                    const status = String(jobSnap?.status || payload?.job?.status || '');
                    if (status && status !== 'running') break;
                }
            } catch { /* 后端尚未重启完成，继续等待 */ }

            if (!rawOk) {
                missPolls += 1;
                // 连续多次取不到原始帧时确认任务是否真的丢失（后端已启动但查无此任务）
                if (missPolls >= 3 && missPolls % 4 === 0) {
                    try {
                        const ctxNow = getActiveChatContext();
                        const stResp = await fetch(`${API_BASE}/gen-status?chatKey=${encodeURIComponent(ctxNow?.rawChatKey || '')}`, {
                            credentials: 'same-origin',
                        });
                        if (stResp.ok) {
                            const stData = await stResp.json();
                            const all = [
                                ...(Array.isArray(stData.running) ? stData.running : []),
                                ...(Array.isArray(stData.pendingFinalize) ? stData.pendingFinalize : []),
                                ...(Array.isArray(stData.completed) ? stData.completed : []),
                            ];
                            if (!all.some((j) => j?.jobId === jobId)) {
                                console.warn('[st-native-smooth/fsm] 原流续传未找回任务，结束挂起生成并回退对账:', jobId);
                                fsm.ownerStreamResuming = false;
                                fsm.suppressLifecycleUntil = Date.now() + 1500;
                                try { globalThis.SillyTavern?.getContext?.()?.stopGeneration?.(); } catch { /* ignore */ }
                                try { controller.close(); } catch { /* ignore */ }
                                setTimeout(() => {
                                    if (fsm.chatEpoch === capturedEpoch) reconcileWithServer(fsm.chatEpoch);
                                }, 80);
                                return;
                            }
                        }
                    } catch { /* ignore */ }
                }
            }
            await sleepMs(rawOk ? 360 : 600);
        }

        if (resumeState.cancelled || fsm.chatEpoch !== capturedEpoch) {
            try { controller.close(); } catch { /* ignore */ }
            return;
        }
        // 任务已结束/待前端定稿：恢复 OWNER_STREAMING 语义（epoch 对齐服务端），让酒馆原生流程保存并触发 GENERATION_ENDED 收尾
        const ctx = getActiveChatContext();
        if (ctx) {
            enterOwnerStreaming(
                jobId,
                Number(jobSnap?.epoch) || fsm.activeJobEpoch || 0,
                ctx,
                jobSnap?.genType || fsm.activeGenType || 'normal',
                Number(jobSnap?.baseChatLength) || fsm.baseChatLength || 0,
            );
            fsm.sawCleanStreamEnd = true;
        }
        fsm.ownerStreamResuming = false;
        setRecoverBanner(false);
        try {
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
        } catch { /* ignore */ }
    }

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
            const isKeepAlive = settings?.enabled !== false && Boolean(settings?.keepAliveGen || settings?.v2StreamResume);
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

                    // 工具调用多轮递归：上一轮主聊任务已干净收尾（[DONE]/finish_reason）后，酒馆会再次发
                    // /api/backends/chat-completions/generate 发起下一轮；此时 FSM 仍停在 OWNER_STREAMING
                    // （GENERATION_ENDED 要等整条工具链结束才触发），必须把递归轮也识别为主聊任务并托管。
                    const prevRoundEndedClean = fsm.state === 'OWNER_STREAMING'
                        && Boolean(fsm.sawCleanStreamEnd)
                        && Boolean(fsm.activeJobId)
                        && fsm.activeJobId !== 'pending'
                        && !fsm.ownerStreamResuming;

                    const isMainChatJob = Boolean(
                        isRecentStart
                        && !skipMainType
                        && (fsm.state === 'IDLE' || prevRoundEndedClean)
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
                        const lastSig = String(lastGenStart.lastMesSignature || '');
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
                                lastMesSignature: lastSig,
                                enableV2,
                            },
                        });

                        const launchCtx = { chatKey: ctx.rawChatKey, ts: Date.now(), aborted: false };
                        pendingProxyLaunch = launchCtx;
                        markSelfChatActivity(ctx.rawChatKey);
                        if (prevRoundEndedClean) {
                            // 上一轮（如工具调用轮）已结束：本地标记收尾并通知后端前端已接管，再开启新一轮托管
                            const prevJobId = fsm.activeJobId;
                            const prevJobEpoch = fsm.activeJobEpoch;
                            markOwnJobEnded(prevJobId);
                            fetch(`${API_BASE}/gen-client-saved`, {
                                method: 'POST',
                                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                                credentials: 'same-origin',
                                body: JSON.stringify({ jobId: prevJobId, epoch: prevJobEpoch }),
                            }).catch(() => {});
                        }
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

                            // 监听流式读取通道：若后端进程被杀/网络异常断流（且非用户主动停止），0ms 立即转入 RECOVERING 锁定保存防污染硬盘；
                            // 并在原 ReadableStream 上无缝续传服务端恢复出的原始帧（避免酒馆把截断流当作正常结束去保存/执行残缺工具调用）
                            if (isStreamReq && resp.body && typeof resp.body.getReader === 'function') {
                                const origReader = resp.body.getReader();
                                const decoder = new TextDecoder();
                                const encoder = new TextEncoder();
                                let sawDoneMarker = false;
                                let tailText = '';
                                let forwardedSeq = -1;
                                let forwardedEvents = 0;
                                let sawAnyId = false;
                                let sseProbeBuf = '';
                                const resumeState = { cancelled: false };
                                const capturedEpoch = fsm.chatEpoch;
                                const trackForwarded = (chunkStr) => {
                                    sseProbeBuf = (sseProbeBuf + chunkStr).slice(-16384);
                                    let sepIdx;
                                    while ((sepIdx = sseProbeBuf.search(/\r?\n\r?\n/)) !== -1) {
                                        const evText = sseProbeBuf.slice(0, sepIdx);
                                        const sepLen = sseProbeBuf[sepIdx] === '\r' ? 4 : 2;
                                        sseProbeBuf = sseProbeBuf.slice(sepIdx + sepLen);
                                        const idMatch = /(?:^|\n)id:\s*(\d+)/.exec(evText);
                                        if (idMatch) {
                                            sawAnyId = true;
                                            const n = Number(idMatch[1]);
                                            if (Number.isFinite(n) && n > forwardedSeq) forwardedSeq = n;
                                        } else if (/(?:^|\n)data:\s*/.test(evText)) {
                                            forwardedEvents += 1;
                                        }
                                    }
                                };
                                const getDeliveredUpTo = () => (sawAnyId ? forwardedSeq : (forwardedEvents - 1));
                                const wrappedStream = new ReadableStream({
                                    async pull(controller) {
                                        try {
                                            const { done, value } = await origReader.read();
                                            if (done) {
                                                if (!sawDoneMarker
                                                    && !resumeState.cancelled
                                                    && !abortedJobIds.has(jobId)
                                                    && fsm.state === 'OWNER_STREAMING'
                                                    && fsm.activeJobId === jobId
                                                    && fsm.chatEpoch === capturedEpoch) {
                                                    enterRecovering('stream_eof_without_done');
                                                    fsm.ownerStreamResuming = true;
                                                    await resumeOwnerStreamIntoController(controller, resumeState, jobId, getDeliveredUpTo(), capturedEpoch, encoder);
                                                    return;
                                                }
                                                controller.close();
                                                return;
                                            }
                                            if (value) {
                                                const chunkStr = decoder.decode(value, { stream: true });
                                                tailText = (tailText + chunkStr).slice(-320);
                                                trackForwarded(chunkStr);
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
                                                && !resumeState.cancelled
                                                && fsm.state === 'OWNER_STREAMING'
                                                && fsm.activeJobId === jobId
                                                && fsm.chatEpoch === capturedEpoch) {
                                                enterRecovering(`stream_read_error:${streamErr?.message || ''}`);
                                                fsm.ownerStreamResuming = true;
                                                try {
                                                    await resumeOwnerStreamIntoController(controller, resumeState, jobId, getDeliveredUpTo(), capturedEpoch, encoder);
                                                } catch (resumeErr) {
                                                    console.warn('[st-native-smooth/fsm] 原流续传异常:', resumeErr);
                                                    try { controller.close(); } catch { /* ignore */ }
                                                }
                                                return;
                                            }
                                            controller.error(streamErr);
                                        }
                                    },
                                    cancel(reason) {
                                        resumeState.cancelled = true;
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
