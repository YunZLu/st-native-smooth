import { extension_settings } from '../../../extensions.js';
import { eventSource, event_types } from '../../../events.js';
import { power_user } from '../../../power-user.js';
import { saveSettingsDebounced, showMoreMessages, chat, chat_metadata, characters, this_chid, printMessages, getCurrentChatId, getRequestHeaders, selectCharacterById, openCharacterChat, updateMessageElement, refreshSwipeButtons } from '../../../../script.js';
import { selected_group, openGroupById } from '../../../group-chats.js';
import { background_settings } from '../../../backgrounds.js';
import { getActiveLoaderHandles } from '../../../action-loader.js';
import { installStreamResumeClient } from './stream-resume-client.js';

const EXTENSION_NAME = 'st-native-smooth';
const ST_NS_PLUGIN_BUILD = '0.7.0';
const ST_NS_CACHE_SCHEMA = 'v2';
const TAIL_CACHE_DB = 'st_native_smooth_cache';
const TAIL_CACHE_STORE = 'chat_tails';
const CDN_CACHE_STORE = 'cdn_resources';
const TAIL_CACHE_COUNT = 5;
const USER_SCOPE_ID = (() => {
    try {
        const m = document.cookie.match(/(?:^|;\s*)st_ns_uid=([^;]+)/);
        if (m && m[1]) return decodeURIComponent(m[1]);
    } catch { /* ignore */ }
    return 'default-user';
})();
const withUserScope = (k) => `${k}::${USER_SCOPE_ID}`;

const LAST_TAIL_LS_KEY = withUserScope('st_ns_last_tail_v1');
const LAST_ACTIVE_CHAT_KEY = withUserScope('st_ns_last_active_chat_v1');
const LAST_CHAT_DOM_KEY = withUserScope('st_ns_last_chat_dom_v1');
const BG_POSTER_LS_KEY = withUserScope('st_ns_bg_poster_v1');
const PLAYLIST_ACTIVE_LS_KEY = withUserScope('st_ns_playlist_active_v1');
const PLAYLIST_POSTER_LS_KEY = withUserScope('st_ns_playlist_poster_v1');
const PLAYLIST_POSTER_PATH_LS_KEY = withUserScope('st_ns_playlist_poster_path_v1');
const PL_POSTER_CACHE_LS_KEY = withUserScope('st_ns_pl_poster_cache_v1');
const COMP_POSTER_CACHE_LS_KEY = withUserScope('st_ns_comp_poster_cache_v1');
const VIDEO_RESUME_TIME_LS_KEY = withUserScope('st_ns_video_resume_time_v1');
const VIDEO_RESUME_PATH_LS_KEY = withUserScope('st_ns_video_resume_path_v1');
const VIDEO_RESUME_POSTER_META_LS_KEY = withUserScope('st_ns_video_poster_meta_v1');
const VIDEO_RESUME_NAME_LS_KEY = withUserScope('st_ns_video_resume_name_v1');
const VIDEO_PROGRESS_MAP_LS_KEY = withUserScope('st_ns_video_progress_map_v1');
const EFFECTIVE_BG_LS_KEY = withUserScope('st_ns_effective_bg_v1');
const DISABLE_EARLY_PREVIEW_LS_KEY = withUserScope('st_ns_disable_early_preview_v1');
try { document.documentElement.dataset.stNsAcuGate = '1'; } catch { /* ignore */ }
const HIDE_ACU_PET_LS_KEY = withUserScope('st_ns_hide_acu_desk_pet_v1');
const QRA_ENABLED_LS_KEY = withUserScope('st_ns_qra_enabled_v1');
const FAVORITE_PLAYLIST_ID = 'pl_favorites';
const TEMP_PLAYLIST_ID = 'pl_default';

// 移动端控制台日志环状缓冲（默认暂停监听，开启后最多保留 300 条，避免非调试期性能消耗）
const consoleLogBuffer = [];
const MAX_CONSOLE_LOGS = 300;
let consoleListenEnabled = false;
let onConsoleLogAdded = null;
const origConsoleFns = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
};
let consoleErrorListenersBound = false;

const formatConsoleArg = (arg) => {
    if (arg === null) return 'null';
    if (arg === undefined) return 'undefined';
    if (typeof arg === 'string') return arg;
    if (arg instanceof Error) return arg.stack || arg.message || String(arg);
    try { return JSON.stringify(arg); } catch { return String(arg); }
};

const pushConsoleLog = (level, args) => {
    if (!consoleListenEnabled) return;
    const d = new Date();
    const ts = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
    const text = Array.from(args).map(formatConsoleArg).join(' ').slice(0, 800);
    consoleLogBuffer.push({ ts, level, text });
    if (consoleLogBuffer.length > MAX_CONSOLE_LOGS) {
        consoleLogBuffer.shift();
    }
    try { onConsoleLogAdded?.(); } catch { /* ignore */ }
};

function setConsoleListenEnabled(enabled) {
    consoleListenEnabled = Boolean(enabled);
    if (consoleListenEnabled) {
        for (const lvl of ['log', 'info', 'warn', 'error']) {
            const orig = origConsoleFns[lvl];
            if (typeof orig !== 'function') continue;
            console[lvl] = function (...args) {
                pushConsoleLog(lvl, args);
                return orig.apply(console, args);
            };
        }
        if (!consoleErrorListenersBound) {
            consoleErrorListenersBound = true;
            window.addEventListener('error', (ev) => {
                pushConsoleLog('error', [ev?.message || 'Script Error', ev?.filename ? `(${ev.filename}:${ev.lineno})` : '']);
            });
            window.addEventListener('unhandledrejection', (ev) => {
                pushConsoleLog('error', ['UnhandledRejection:', ev?.reason || 'unknown']);
            });
        }
    } else {
        for (const lvl of ['log', 'info', 'warn', 'error']) {
            if (typeof origConsoleFns[lvl] === 'function') {
                console[lvl] = origConsoleFns[lvl];
            }
        }
    }
}

// 模块解析即同步锁死首帧静图，杜绝刷新瞬间先闪现酒馆主题原生壁纸
// v0.7：统一读取 effectiveBg 快照（6.6.3），与后端 EARLY_BOOT_SCRIPT / 末尾 installAnimatedBgOptimizer 共用同一判定
try {
    let eb = null;
    try {
        const rawEb = localStorage.getItem(EFFECTIVE_BG_LS_KEY);
        if (rawEb) eb = JSON.parse(rawEb);
    } catch { /* ignore */ }
    if (eb && typeof eb === 'object') {
        if (eb.enabled !== false && eb.mode && eb.mode !== 'native') {
            const resumePath = localStorage.getItem(VIDEO_RESUME_PATH_LS_KEY) || '';
            const posterOk = !eb.posterPath || !resumePath || eb.posterPath === resumePath;
            if (posterOk) {
                document.documentElement.dataset.stNsPlaylistBoot = '1';
                document.documentElement.style.setProperty('--st-ns-playlist-poster', eb.posterRef ? `url("${eb.posterRef}")` : 'none');
            }
        }
    } else if (localStorage.getItem(PLAYLIST_ACTIVE_LS_KEY) === '1') {
        const bootPoster = localStorage.getItem(PLAYLIST_POSTER_LS_KEY) || '';
        const bootPosterPath = localStorage.getItem(PLAYLIST_POSTER_PATH_LS_KEY) || '';
        const resumePath = localStorage.getItem(VIDEO_RESUME_PATH_LS_KEY) || '';
        if (bootPoster && (!resumePath || bootPosterPath === resumePath)) {
            document.documentElement.dataset.stNsPlaylistBoot = '1';
            document.documentElement.style.setProperty('--st-ns-playlist-poster', `url("${bootPoster}")`);
        } else if (bootPoster && resumePath && bootPosterPath !== resumePath) {
            localStorage.removeItem(PLAYLIST_POSTER_LS_KEY);
            localStorage.removeItem(PLAYLIST_POSTER_PATH_LS_KEY);
        }
    }
} catch { /* ignore */ }

function getLastMesFingerprint(msg) {
    if (!msg) return '';
    const txt = typeof msg.mes === 'string' ? msg.mes : '';
    return `${msg.send_date || ''}|${msg.is_user ? 1 : 0}|${msg.swipe_id ?? ''}|${txt.length}|${txt.slice(0, 64)}|${txt.slice(-64)}`;
}

function slimTailEntry(value) {
    if (!value || !value.header || !Array.isArray(value.tail)) return value;
    const h = value.header;
    const meta = h.chat_metadata && typeof h.chat_metadata === 'object' ? h.chat_metadata : {};
    return {
        ...value,
        header: {
            user_name: h.user_name || 'unused',
            character_name: h.character_name || 'unused',
            ...(h.create_date ? { create_date: h.create_date } : {}),
            // 仅保留 integrity（极小且关键）：避免酒馆 getChat 在尾楼秒开阶段发现缺少 integrity 而随机重铸，
            // 也避免后续任何保存携带随机 integrity 与磁盘不一致
            chat_metadata: meta.integrity ? { integrity: meta.integrity } : {},
        },
    };
}

function getLastTailLocal(key) {
    if (!key) return null;
    try {
        const raw = localStorage.getItem(LAST_TAIL_LS_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed?.key === key && parsed?.value?.header && Array.isArray(parsed?.value?.tail) && parsed.value.tail.length > 0) {
            return parsed.value;
        }
    } catch { /* ignore */ }
    return null;
}

function saveLastTailLocal(key, value) {
    if (!key || !value?.header || !Array.isArray(value?.tail) || value.tail.length === 0) return;
    try {
        const slim = slimTailEntry(value);
        let payload = JSON.stringify({ key, value: slim });
        if (payload.length > 180 * 1024 && slim.tail.length > 2) {
            payload = JSON.stringify({ key, value: { ...slim, tail: slim.tail.slice(-2) } });
        }
        if (payload.length <= 180 * 1024) {
            localStorage.setItem(LAST_TAIL_LS_KEY, payload);
        }
    } catch { /* ignore */ }
}
const CSS_SNAPSHOT_KEY = withUserScope(`st_native_smooth_css_snapshot_v2_${ST_NS_PLUGIN_BUILD}`);
const CSS_SNAPSHOT_IDB_KEY = `__css_snapshot_v2_${ST_NS_PLUGIN_BUILD}__`;
const CSS_SNAPSHOT_MAX_BYTES = 1024 * 1024; // 同步快照上限 1MB，完整缓存现代化界面全部主骨架与菜单抽屉样式
const CSS_SNAPSHOT_IDB_MAX_BYTES = 1536 * 1024;
const CDN_CACHE_MAX_BYTES = 8 * 1024 * 1024; // 单文件最大缓存 8MB
// 仅属于运行时瞬时状态的 CSS 变量，绝不能进入样式快照 / SSR 内联样式，否则刷新后会残留（如输入框卡在键盘抬升位置）
const TRANSIENT_CSS_VAR_NAMES = [
    'st-ns-playlist-poster',
    'st-ns-vv-h',
    'st-ns-textarea-max-h',
    'st-ns-kb-h',
    'st-ns-ime-lift',
    'st-ns-topbar-bottom',
    'st-ns-playerbar-bottom',
    'doc-height',
];
const TRANSIENT_CSS_VAR_SET = new Set(TRANSIENT_CSS_VAR_NAMES.map((n) => `--${n}`));
const TRANSIENT_CSS_VAR_RE = /--(?:st-ns-playlist-poster|st-ns-vv-h|st-ns-textarea-max-h|st-ns-kb-h|st-ns-ime-lift|st-ns-topbar-bottom|st-ns-playerbar-bottom|doc-height)\s*:[^;{}]+;?/gi;
function stripTransientCssVars(cssText) {
    return String(cssText || '').replace(TRANSIENT_CSS_VAR_RE, '');
}

const CDN_CACHE_HOSTS = new Set([
    'cdn.jsdelivr.net',
    'testingcf.jsdelivr.net',
    'fastly.jsdelivr.net',
    'gcore.jsdelivr.net',
    'cdn.jsdmirror.com',
    'unpkg.com',
    'cdnjs.cloudflare.com',
    'cdn.bootcdn.net',
    'lib.baomitu.com',
    'npm.elemecdn.com',
    'fontsapi.zeoseven.com',
    'fonts.googleapis.com',
    'fonts.gstatic.com',
    'raw.githubusercontent.com',
]);

const DEFAULT_SETTINGS = {
    enabled: true,
    imeGuard: true,
    chatVirtualization: true,
    tableOpt: true,
    iframeOpt: true,
    smartTruncation: true,
    instantLastFloor: true,
    tailCacheInstantLoad: true,
    autoRestoreLastChat: true,
    bgAnimatedDefer: true,
    deferredAnimatedBgUrl: '',
    nativeBgFile: '',
    nativeBgUrl: '',
    companionBgFile: '',
    companionBgUrl: '',
    mp4BgEnabled: true,
    mp4BgSound: true,
    mp4BgVolume: 0.5,
    smbBgEnabled: false,
    videoSourceMode: 'none', // 'none' | 'smb' | 'local' | 'playlist'
    folderBrowseType: 'smb', // 'smb' | 'local'（独立控制文件夹浏览来源，不打断播放）
    videoFolderRecursive: true,
    videoFitMode: 'blur_fill', // 'blur_fill' | 'contain' | 'cover'
    videoRotateLandscape: false,
    videoSkipLandscape: false,
    localVideoDir: '/storage/emulated/0/Download',
    videoResumePath: '',
    videoResumeName: '',
    videoResumeTime: 0,
    videoProgressMap: {},
    videoResumePoster: '',
    videoPlaylist: [],
    videoPlaylists: [{ id: 'pl_default', name: '默认列表', items: [] }],
    activePlaylistId: 'pl_default',
    playerBarVisible: true,
    playerBarCollapsed: false,
    smbUrl: '',
    smbPort: 445,
    smbDomain: '',
    smbUser: '',
    smbPass: '',
    webUrl: '',
    webUser: '',
    webPass: '',
    webProtocol: 'auto', // 'auto' | 'webdav' | 'http'
    smbOrder: 'sequence',
    smbCacheMode: 'preload', // 'off' | 'current' | 'preload'
    smbCacheMaxMB: 1024,
    videoMaxKBps: 1536,
    videoGenMaxKBps: 512,
    videoSlowThresholdKBps: 100,
    videoSlowDurationSec: 5,
    pausePrefetchDuringGen: true,
    backgroundPrewarmCache: true,
    cssSnapshot: true,
    cdnLocalCache: true,
    cdnCacheTtlHours: 168,
    autoLoadOnScroll: true,
    instantMenus: true,
    panelIsolation: true,
    smartTruncationCount: 25,
    scrollOpt: true,
    typingOpt: true,
    blurMode: 'smart', // 'smart' | 'off' | 'native'
    snappyUi: true,
    thScriptStagger: true,
    keepAliveGen: true,
    v2StreamResume: false,
    v2ExplicitOnly: false,
    v2RelayDomains: '',
    // v0.7 安全改造相关（安全层：base 注入 + CAS + 写前快照不受 enabled 影响）
    previewLayerEnabled: true,
    casRequireBase: true,
    tieredRendering: true,
    previewRangeFetch: true,
    conflictDialog: true,
    // 插件主动拦截保存期间（尾楼缓存/后台同步/尾楼残片等保护窗口）屏蔽酒馆原生“聊天无法保存”红色报错提示
    hideSaveLockedErrorToast: true,
    // 聊天瘦身：自动清理数据库插件在首楼重复写入的配置镜像与多余旧模板归档（不碰正文/变量/表格快照）
    autoSlimChat: true,
    autoSlimMinMB: 1,
    // 极限瘦身：只保留继续聊天所需的当前状态，丢弃旧表格快照/旧 swipe 分支/旧变量快照（默认关闭，手动开启）
    extremeSlimChat: false,
};

let settings = { ...DEFAULT_SETTINGS };
let cleanupFns = [];

// ===================== v0.7 聊天内容哈希 CAS / 冲突处理 =====================
const ST_NS_CLIENT_VERSION = '2';

function stNsBaseMap() {
    return globalThis.__stNsChatBaseMap instanceof Map ? globalThis.__stNsChatBaseMap : (globalThis.__stNsChatBaseMap = new Map());
}
function stNsSetChatBase(key, hash) {
    if (!key || !hash) return;
    stNsBaseMap().set(key, String(hash));
}
function stNsGetChatBase(key) {
    return key ? (stNsBaseMap().get(key) || '') : '';
}
function stNsDeleteChatBase(key) {
    if (key) stNsBaseMap().delete(key);
}
function stNsFormatConflictStamp(d = new Date()) {
    const p = (n, l = 2) => String(n).padStart(l, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

let stNsConflictDialogOpen = false;

// ===================== 尾楼秒开定位钉（Tail Pin） =====================
// 背景：用户关闭了酒馆“生成时自动滚到底部”（power_user.auto_scroll_chat_to_bottom=false）时，
// 酒馆 scrollChatToBottom() 直接 return，不会滚动。尾楼秒开流程中：
//   1) stNsPreviewStart 把历史占位插到 #chat 顶部；
//   2) 酒馆 printMessages 把尾楼 .mes 追加到占位之后（但不会滚动）；
//   3) 后台全量到达后 loadFullChatInBackground 会 chatEl.innerHTML='' + printMessages() 重绘，scrollTop 归 0；
//   4) 随后占位铺设/文字预取用锚点补偿“忠实”保留当前视口——如果当前恰好在顶部，就会一直停在 #0/#1..#10 占位附近。
// 之前只有服务端内联脚本的启动钉（仅刷新且命中 DOM 快照时安装、20s 过期、任意点击即释放），切换聊天和慢速加载都覆盖不到。
// 这里在前端统一维护一把“钉在尾楼底部”的锁：秒开/预览/全量重绘/占位铺设期间每帧检查，只要没到底就贴回底部；
// 用户真正上滑（touchmove/wheel/滚动条拖动/翻页键）、进入编辑/键盘/生成/发送，或流程稳定 1.2s 后自动释放。
const stNsTailPin = {
    active: false,
    until: 0,
    settleAt: 0,
    raf: 0,
    bound: false,
    chatEl: null,
    chatKey: '',
    releasedReason: '',
};
const stNsIsTailLoadBusy = () => {
    try {
        if (globalThis.__stNsPreviewActive) return true;
        if (globalThis.__stNsChatSyncing) return true;
        if (globalThis.__stNsPendingFullLoad?.()) return true;
        if (document.querySelector('#chat > .mes[data-st-ns-chat-preview="1"]')) return true;
    } catch { /* ignore */ }
    return false;
};
function stNsTailPinIsActive() {
    if (!stNsTailPin.active) return false;
    if (globalThis.__stNsUserBootScrolled) { stNsTailPinRelease('user_scrolled'); return false; }
    if (Date.now() > stNsTailPin.until) { stNsTailPinRelease('timeout'); return false; }
    const chatEl = (stNsTailPin.chatEl && stNsTailPin.chatEl.isConnected) ? stNsTailPin.chatEl : document.getElementById('chat');
    if (!chatEl) return false;
    stNsTailPin.chatEl = chatEl;
    const ds = document.documentElement?.dataset || {};
    if (ds.stNsEditing === '1' || ds.stNsOtherFocus === '1' || ds.stNsKbOpen === '1') return false;
    if (document.body?.classList?.contains('st-ns-sending') || document.body?.classList?.contains('st-ns-swiping')) return false;
    if (globalThis.__stNsGenerating) {
        // 兜底自愈：若 UI 未在生成且无在途保存，修正假阳性 __stNsGenerating
        if (typeof isStGenerationActive === 'function' && !isStGenerationActive()
            && !(typeof globalThis.__stNsChatSaveInFlight === 'function' && globalThis.__stNsChatSaveInFlight() > 0)) {
            globalThis.__stNsGenerating = false;
        } else {
            return false;
        }
    }
    return true;
}
function stNsTailPinSnapNow() {
    if (!stNsTailPinIsActive()) return false;
    const chatEl = stNsTailPin.chatEl;
    if (!chatEl) return false;
    const max = Math.max(0, chatEl.scrollHeight - chatEl.clientHeight);
    if (Math.abs((chatEl.scrollTop || 0) - max) > 1) {
        chatEl.scrollTop = max;
        return true;
    }
    return false;
}
function stNsTailPinTick() {
    stNsTailPin.raf = 0;
    if (!stNsTailPin.active) return;
    if (!stNsTailPinIsActive()) { stNsTailPinRelease('inactive'); return; }
    const now = performance.now();
    // 节流贴底（每 120ms 最多读一次 scrollHeight），避免 60fps 每帧强制同步布局回流拖慢长聊天加载
    if (!stNsTailPin.lastSnapAt || now - stNsTailPin.lastSnapAt >= 120) {
        stNsTailPin.lastSnapAt = now;
        stNsTailPinSnapNow();
    }
    // 预览/全量/同步都结束且连续 1.2s 没有新的高度变化后自动释放：此时视口已稳定在底部，
    // 后续占位升级/预载的锚点捕获会命中 atBottom=true，继续保持在底部，不需要长期劫持滚动。
    if (stNsIsTailLoadBusy()) {
        stNsTailPin.settleAt = 0;
    } else if (!stNsTailPin.settleAt) {
        stNsTailPin.settleAt = now;
    } else if (now - stNsTailPin.settleAt > 1200) {
        stNsTailPinSnapNow();
        stNsTailPinRelease('settled');
        return;
    }
    stNsTailPin.raf = window.setTimeout(stNsTailPinTick, 120);
}
function stNsTailPinBind() {
    if (stNsTailPin.bound) return;
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;
    stNsTailPin.bound = true;
    const releaseByUser = (reason) => {
        if (!stNsTailPin.active) return;
        stNsTailPin.releasedReason = reason;
        try { globalThis.__stNsUserBootScrolled = true; } catch { /* ignore */ }
        stNsTailPinRelease(reason);
    };
    chatEl.addEventListener('touchmove', () => releaseByUser('user_touchmove'), { passive: true, capture: true });
    chatEl.addEventListener('wheel', () => releaseByUser('user_wheel'), { passive: true, capture: true });
    chatEl.addEventListener('pointerdown', (ev) => {
        // 仅右侧滚动条拖动视为用户接管滚动；点在消息上的普通点击/长按不释放，避免误伤自动贴底
        if (ev && typeof ev.offsetX === 'number' && chatEl.clientWidth > 0 && ev.offsetX >= chatEl.clientWidth - 24) {
            releaseByUser('user_scrollbar');
        }
    }, { passive: true, capture: true });
    document.addEventListener('keydown', (ev) => {
        if (!stNsTailPin.active) return;
        if (ev.key === 'ArrowUp' || ev.key === 'PageUp' || ev.key === 'Home') releaseByUser('user_key');
    }, { capture: true, passive: true });
}
function stNsTailPinStart(reason = 'tail_load', maxMs = 180000, chatKey = '') {
    try {
        stNsTailPinBind();
        const resolvedKey = chatKey || stNsTailPin.chatKey || '';
        if (chatKey && chatKey !== stNsTailPin.chatKey) {
            // 切换到新聊天时重置用户上滑标记；同一聊天内若用户已主动上滑看历史，绝不再拉回底部
            stNsTailPin.chatKey = chatKey;
            globalThis.__stNsUserBootScrolled = false;
        } else if (globalThis.__stNsUserBootScrolled) {
            return;
        }
        if (resolvedKey && !stNsTailPin.chatKey) stNsTailPin.chatKey = resolvedKey;
        const chatEl = document.getElementById('chat');
        if (!chatEl) return;
        stNsTailPin.chatEl = chatEl;
        stNsTailPin.active = true;
        stNsTailPin.until = Date.now() + maxMs;
        stNsTailPin.settleAt = 0;
        stNsTailPin.lastSnapAt = 0;
        stNsTailPin.releasedReason = '';
        stNsTailPinSnapNow();
        if (!stNsTailPin.raf) stNsTailPin.raf = window.setTimeout(stNsTailPinTick, 120);
    } catch { /* ignore */ }
}
function stNsTailPinRelease(reason = '') {
    if (reason) stNsTailPin.releasedReason = reason;
    stNsTailPin.active = false;
    stNsTailPin.settleAt = 0;
    if (stNsTailPin.raf) {
        clearTimeout(stNsTailPin.raf);
        stNsTailPin.raf = 0;
    }
}
globalThis.__stNsTailPinActive = stNsTailPinIsActive;
globalThis.__stNsTailPinStart = stNsTailPinStart;
globalThis.__stNsTailPinRelease = stNsTailPinRelease;
globalThis.__stNsTailPinSnapNow = stNsTailPinSnapNow;
globalThis.__stNsTailPinDebug = () => ({
    active: stNsTailPin.active,
    reason: stNsTailPin.releasedReason,
    distBottom: (() => {
        const c = document.getElementById('chat');
        return c ? Math.round(c.scrollHeight - c.scrollTop - c.clientHeight) : null;
    })(),
    untilIn: Math.max(0, stNsTailPin.until - Date.now()),
});

// ===================== v0.7 预览期占位 + /chat-range 按段取历史（Tier 0 / 1P） =====================
const stNsPreview = {
    active: false, total: 0, tailLen: 0, avatar: '', file: '', base: '',
    ranges: new Map(), pending: new Set(), scrollBound: false, observer: null,
    prefetchTimer: 0, scrollRaf: 0, recheckTimer: 0,
};

function stNsPreviewText(raw, maxLen = 2000) {
    let text = String(raw || '');
    // 问题 20：预览期图片不渲染，用占位文字保留“这里有一张图”的语义
    text = text
        .replace(/<img\b[^>]*>/gi, ' [图片] ')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' [图片] ');
    return text.slice(0, maxLen);
}
// 预览取段对齐：按 20 楼一段，返回包含该楼层的段起点。
// 注意不能用 floor((floor-10)/20)*20：那会把 20 的整数倍楼层（如 500）算进上一段 480-499，
// 导致用户停在 #500 时请求回来的段里根本没有可见楼层，文字预览迟迟不出现。
function stNsPreviewSegmentStart(firstFloor) {
    return Math.max(0, Math.floor(Math.max(0, Number(firstFloor) || 0) / 20) * 20);
}
function stNsPreviewPlaceholders() {
    return Array.from(document.querySelectorAll('#chat > .st-ns-floor-skel'));
}
function stNsPreviewCleanup() {
    stNsPreview.active = false;
    globalThis.__stNsPreviewActive = false;
    stNsPreview.ranges.clear();
    stNsPreview.pending.clear();
    if (stNsPreview.prefetchTimer) {
        clearTimeout(stNsPreview.prefetchTimer);
        stNsPreview.prefetchTimer = 0;
    }
    if (stNsPreview.recheckTimer) {
        clearTimeout(stNsPreview.recheckTimer);
        stNsPreview.recheckTimer = 0;
    }
    if (stNsPreview.scrollRaf) {
        cancelAnimationFrame(stNsPreview.scrollRaf);
        stNsPreview.scrollRaf = 0;
    }
    document.querySelectorAll('#chat > .st-ns-floor-skel').forEach((el) => el.remove());
    // 占位移除会让 scrollHeight 骤降、scrollTop 被浏览器钳制；若正处于尾楼定位钉期间立即贴回底部
    try { if (globalThis.__stNsTailPinActive?.()) globalThis.__stNsTailPinSnapNow?.(); } catch { /* ignore */ }
}
// 找到视口内第一个预览占位（按楼层顺序，含已升级 1P 的节点），作为取段与预取的基准
function stNsPreviewFirstVisibleFloor() {
    const chatEl = document.getElementById('chat');
    if (!chatEl) return null;
    const skels = chatEl.querySelectorAll(':scope > .st-ns-floor-skel');
    if (!skels.length) return null;
    const topEdge = chatEl.getBoundingClientRect().top;
    // 占位按楼层号有序：二分查找首个 bottom >= topEdge 的节点，避免快速滚动时逐楼测矩形
    let lo = 0;
    let hi = skels.length - 1;
    let first = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const r = skels[mid].getBoundingClientRect();
        if (r.bottom >= topEdge) {
            first = mid;
            hi = mid - 1;
        } else {
            lo = mid + 1;
        }
    }
    if (first < 0) return null;
    const n = Number(skels[first].dataset.stNsMesid);
    return Number.isFinite(n) ? n : null;
}
function stNsPreviewStart(info) {
    try {
        if (!settings.enabled || !settings.previewRangeFetch) { stNsPreviewCleanup(); return; }
        const chatEl = document.getElementById('chat');
        if (!chatEl) return;
        stNsPreviewCleanup();
        try { globalThis.__stNsTieredTeardown?.(); } catch { /* ignore */ }
        const total = Number(info?.total) || 0;
        const tailLen = Number(info?.tailLen) || 0;
        const missing = total - tailLen;
        if (missing <= 0) return;
        stNsPreview.active = true;
        globalThis.__stNsPreviewActive = true;
        stNsPreview.total = total;
        stNsPreview.tailLen = tailLen;
        stNsPreview.avatar = info?.avatar || '';
        stNsPreview.file = info?.file || '';
        stNsPreview.base = info?.base || '';
        const frag = document.createDocumentFragment();
        const startFloor = 0;
        const endFloor = Math.min(total - tailLen, total);
        for (let i = startFloor; i < endFloor; i++) {
            const el = document.createElement('div');
            el.className = 'st-ns-floor-skel';
            el.dataset.stNsMesid = String(i);
            el.dataset.stNsTier = '0';
            el.textContent = `#${i}`;
            frag.appendChild(el);
        }
        const firstMes = chatEl.querySelector(':scope > .mes:not([data-st-ns-chat-preview="1"])');
        const moreBtn = document.getElementById('show_more_messages');
        const refNode = (moreBtn && moreBtn.parentElement === chatEl) ? (moreBtn.nextSibling || null) : firstMes;
        if (refNode) chatEl.insertBefore(frag, refNode);
        else chatEl.insertBefore(frag, chatEl.firstChild);
        stNsPreviewBindScroll();
        stNsPreviewBindObserver();
        // 秒开一开始就把视图钉在尾楼（仅当用户未在当前聊天主动上滑时）：不依赖酒馆的“自动滚到底部”设置，
        // 也不依赖 CHAT_CHANGED 的 2s 临时贴底，直到全量重绘 + 占位铺设稳定后再释放。
        stNsTailPinStart('preview', 180000, `${info?.avatar || ''}:${info?.file || ''}`);
        // 尾楼稳定后预取“尾楼所在段 + 上方 20 楼一段”（20 楼对齐）：用户一上滑就有 Tier 1P 文字。
        // 不再因 CHAT_CHANGED 同步门控直接放弃；同步期间 /chat-range 只是轻量读取与占位文字替换，不会与同步抢主线程。
        if (stNsPreview.prefetchTimer) clearTimeout(stNsPreview.prefetchTimer);
        const prefetchKeyOf = (s) => `${s}-${Math.min(stNsPreview.total - 1, s + 19)}`;
        const prefetchReady = (s) => s < 0 || stNsPreview.ranges.has(prefetchKeyOf(s)) || stNsPreview.pending.has(prefetchKeyOf(s));
        const prefetchSeq = (attempt) => {
            stNsPreview.prefetchTimer = window.setTimeout(() => {
                stNsPreview.prefetchTimer = 0;
                if (!stNsPreview.active) return;
                const missingCount = stNsPreview.total - stNsPreview.tailLen;
                if (missingCount <= 0) return;
                const segStart = stNsPreviewSegmentStart(missingCount - 1);
                const preStart = segStart - 20;
                stNsPreviewRequestRange(segStart, { preload: false });
                if (preStart >= 0) stNsPreviewRequestRange(preStart, { preload: true });
                // 并发位被占/请求在途时短间隔重试，确保尾楼段和上方 20 楼一定被预取到
                if ((!prefetchReady(segStart) || !prefetchReady(preStart)) && attempt < 25) prefetchSeq(attempt + 1);
            }, attempt === 0 ? 300 : 400);
        };
        prefetchSeq(0);
    } catch { /* ignore */ }
}
function stNsPreviewBindScroll() {
    if (stNsPreview.scrollBound) return;
    stNsPreview.scrollBound = true;
    const onScroll = () => {
        if (!stNsPreview.active) return;
        if (stNsPreview.scrollRaf) return;
        // rAF 合帧：滚动事件很密，每帧最多算一次可见楼与取段
        stNsPreview.scrollRaf = requestAnimationFrame(() => {
            stNsPreview.scrollRaf = 0;
            if (!stNsPreview.active) return;
            // 旧实现在这里判断 scrollTop > 900 就直接返回：从底部（scrollTop 数万像素）上滑时永远不会取段，
            // 只能看到启动预取的那一段文字；这里改为完全按“视口内第一个占位楼”取段 + 向上预取一段。
            const firstVisible = stNsPreviewFirstVisibleFloor();
            if (firstVisible === null) return;
            stNsPreviewEnsureAround(firstVisible);
        });
    };
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
}
// 确保视口所在段已请求，并在其就绪/在途时向上多预取一段（最多提前 1 段，避免把整部聊天拉进内存）
function stNsPreviewEnsureAround(firstFloor) {
    if (!stNsPreview.active) return;
    const total = stNsPreview.total;
    const segStart = stNsPreviewSegmentStart(firstFloor);
    const keyOf = (s) => `${s}-${Math.min(total - 1, s + 19)}`;
    const isReady = (s) => s >= 0 && (stNsPreview.ranges.has(keyOf(s)) || stNsPreview.pending.has(keyOf(s)));
    if (!isReady(segStart)) {
        stNsPreviewRequestRange(segStart, { preload: false });
        // 并发已满/正在同步时本次可能没发出：稍后重查一次，保证用户停下后视野段一定会被请求
        stNsPreviewScheduleRecheck();
        return;
    }
    if (segStart > 0 && !isReady(segStart - 20)) {
        // 预取并发位可能被启动时的尾部预取占满：没发出去就稍后重查，避免“上滑预加载”被静默丢掉
        if (!stNsPreviewRequestRange(segStart - 20, { preload: true })) stNsPreviewScheduleRecheck();
    }
}
function stNsPreviewScheduleRecheck() {
    if (!stNsPreview.active || stNsPreview.recheckTimer) return;
    stNsPreview.recheckTimer = window.setTimeout(() => {
        stNsPreview.recheckTimer = 0;
        if (!stNsPreview.active) return;
        const f = stNsPreviewFirstVisibleFloor();
        if (f !== null) stNsPreviewEnsureAround(f);
    }, 180);
}
function stNsPreviewRequestRange(firstFloor, opts) {
    const start = stNsPreviewSegmentStart(firstFloor);
    const end = Math.min(stNsPreview.total - 1, start + 19);
    if (end < start) return false;
    const key = `${start}-${end}`;
    if (stNsPreview.ranges.has(key) || stNsPreview.pending.has(key)) return false;
    const isPreload = Boolean(opts && opts.preload);
    // 可见段请求优先（上限 3），预取段让位（上限 2）
    if (stNsPreview.pending.size >= (isPreload ? 2 : 3)) return false;
    stNsPreview.pending.add(key);
    stNsPreviewFetchRange(start, end, key);
    return true;
}
async function stNsPreviewFetchRange(start, end, key) {
    try {
        const rawFetch = globalThis.__stNsOrigFetch || globalThis.fetch;
        const res = await rawFetch('/api/plugins/st-native-smooth-server/chat-range', {
            method: 'POST',
            cache: 'no-store',
            headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar_url: stNsPreview.avatar, file_name: stNsPreview.file, start, end, slim: 1 }),
        });
        if (!res.ok) return;
        const data = await res.json().catch(() => null);
        if (!data || !stNsPreview.active) return;
        const respBase = data.baseHash || res.headers.get('X-ST-NS-Chat-Base') || '';
        // base 不一致：预览内容已过期，丢弃该段（全量到达后以真 .mes 为准）
        if (stNsPreview.base && respBase && respBase !== stNsPreview.base) return;
        const msgs = Array.isArray(data.messages) ? data.messages : [];
        stNsPreview.ranges.set(key, msgs);
        const baseFloor = Number.isFinite(Number(data.start)) ? Number(data.start) : start;
        const chatEl = document.getElementById('chat');
        if (!chatEl) return;
        // 整段 20 楼从 #N 变成 2000 字文字后高度会暴涨（上方楼层撑开会把视口顶飞），统一走锚点补偿
        const apply = () => {
            for (let i = 0; i < msgs.length; i++) {
                const floor = baseFloor + i;
                const el = chatEl.querySelector(`:scope > .st-ns-floor-skel[data-st-ns-mesid="${floor}"]`);
                if (!el || el.dataset.stNsTier !== '0') continue;
                const m = msgs[i] || {};
                const name = String(m.name || (m.is_user ? 'You' : 'AI'));
                const text = stNsPreviewText(m.mes, 2000);
                el.dataset.stNsTier = '1p';
                el.textContent = `#${floor} ${name}: ${text}`;
                // 离屏锁定的占位被填入 2000 字预览后高度会变（84px → 最多 220px）：解锁让其真实布局，
                // 离开 1200px 余量后由 mesHeightIo 按新高度重新锁定
                if (el.dataset.stNsCv === '1') delete el.dataset.stNsCv;
            }
        };
        if (globalThis.__stNsAnchor?.withAnchor) {
            try { globalThis.__stNsAnchor.withAnchor(apply); } catch { apply(); }
        } else {
            apply();
        }
    } catch { /* 旧后端或网络失败：静默降级为占位 */ } finally {
        stNsPreview.pending.delete(key);
        if (stNsPreview.active) stNsPreviewScheduleRecheck();
    }
}
function stNsPreviewBindObserver() {
    if (stNsPreview.observer) return;
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;
    stNsPreview.observer = new MutationObserver((mutations) => {
        if (!stNsPreview.active) return;
        for (const m of mutations) {
            for (const node of m.addedNodes) {
                if (node.nodeType !== 1) continue;
                if (node.matches?.('.mes[mesid]')) {
                    let id = node.getAttribute('mesid');
                    // 尾楼秒开期间酒馆只拿到 5 条尾楼残片，printMessages 会把它们按 0..4 编号渲染（实际是第 total-tailLen 楼起）；
                    // 旧逻辑直接按这个临时编号删除同号占位，会把中段（如 #3/#4）的占位误删留下楼层断档。
                    // 这里把尾楼真 .mes 校正为真实楼层号，再去重占位。
                    const missing = stNsPreview.total - stNsPreview.tailLen;
                    const numericId = Number(id);
                    if (stNsPreview.total > 0 && missing > 0 && Number.isFinite(numericId) && numericId < missing
                        && globalThis.__stNsPendingFullLoad?.()) {
                        const realNodes = Array.from(chatEl.querySelectorAll(':scope > .mes:not([data-st-ns-chat-preview="1"])'));
                        const idx = Math.max(0, realNodes.indexOf(node));
                        const newId = Math.min(stNsPreview.total - 1, missing + idx);
                        node.setAttribute('mesid', String(newId));
                        if (node.dataset) node.dataset.mesid = String(newId);
                        const idDisplay = node.querySelector('.mesIDDisplay');
                        if (idDisplay) idDisplay.textContent = `#${newId}`;
                        id = String(newId);
                    }
                    chatEl.querySelectorAll(`:scope > .st-ns-floor-skel[data-st-ns-mesid="${id}"]`).forEach((el) => el.remove());
                }
            }
        }
        if (!chatEl.querySelector(':scope > .st-ns-floor-skel')) {
            stNsPreview.active = false;
            globalThis.__stNsPreviewActive = false;
        }
    });
    stNsPreview.observer.observe(chatEl, { childList: true });
}
globalThis.__stNsPreviewStart = stNsPreviewStart;
globalThis.__stNsPreviewEnd = stNsPreviewCleanup;

// R3/R5/R6 兼容桥：删楼重编号/扩展更新占位楼层/CHAT_CHANGED 重活让路
function installChatCompatBridge() {
    if (globalThis.__stNsCompatBridgeInstalled) return;
    globalThis.__stNsCompatBridgeInstalled = true;
    const safeOn = (evt, fn) => { try { if (evt) eventSource.on(evt, fn); } catch { /* ignore */ } };
    safeOn(event_types.MESSAGE_DELETED, () => {
        try { if (stNsPreviewPlaceholders().length) stNsPreviewCleanup(); } catch { /* ignore */ }
    });
    // 扩展批量重渲染（如删楼后前端助手逐楼 emit CHARACTER_MESSAGE_RENDERED）时，绝不能把每个占位都升级成完整 .mes：
    // 653 楼 × 单楼 updateMessageElement（64MB 聊天约 0.8s/楼）会把主线程卡死数分钟并导致渲染进程崩溃。
    // 只在单次事件（非风暴）且楼层位于视口附近时升级；其余仅原地刷新占位文字，滚动到附近后由 tiered 模块按需升级。
    let extUpdateBurstAt = 0;
    let extUpdateBurstCount = 0;
    const onExtUpdate = (mesid) => {
        try {
            const idx = Number(mesid);
            if (!Number.isFinite(idx)) return;
            const now = performance.now();
            if (now - extUpdateBurstAt > 500) { extUpdateBurstAt = now; extUpdateBurstCount = 0; }
            extUpdateBurstCount++;
            const isBurst = extUpdateBurstCount > 3;
            const tieredEl = document.querySelector(`#chat > .st-ns-floor-skel[data-st-ns-owner="tiered"][data-st-ns-mesid="${idx}"]`);
            if (tieredEl) {
                // R3 / 问题 24：扩展更新占位楼层后，视口附近的立即按 chat[idx] 升级为真 .mes（受 __stNsChatSyncing 门控）
                if (!isBurst && globalThis.__stNsTieredUpgradeFloorIfNear?.(idx)) return;
                // 离屏 / 事件风暴期间只原地刷新占位文字，不再逐楼升级
                if (globalThis.__stNsTieredRefreshFloor?.(idx)) return;
            }
            const el = document.querySelector(`#chat > .st-ns-floor-skel[data-st-ns-mesid="${idx}"]`);
            if (!el) return;
            stNsPreviewRequestRange(idx);
        } catch { /* ignore */ }
    };
    safeOn(event_types.MESSAGE_UPDATED, onExtUpdate);
    safeOn(event_types.CHARACTER_MESSAGE_RENDERED, onExtUpdate);
    safeOn(event_types.USER_MESSAGE_RENDERED, onExtUpdate);
    // 数据库撤销楼层/删楼后按 chat[] 校正占位编号与 HUD
    safeOn(event_types.MESSAGE_DELETED, () => {
        try { globalThis.__stNsTieredResync?.('message_deleted'); } catch { /* ignore */ }
    });
    // CHAT_CHANGED 重活期间暂停 Tier 2，结束后空闲恢复
    safeOn(event_types.CHAT_CHANGED, () => {
        try { globalThis.__stNsChatSettled = false; } catch { /* ignore */ }
        window.setTimeout(() => {
            try {
                if (!globalThis.__stNsChatSyncing && !pendingFullLoad && !globalThis.__stNsPreviewActive) {
                    globalThis.__stNsChatSettled = true;
                }
            } catch { /* ignore */ }
        }, 400);
    });
    // 首屏聊天 settle 标记：无尾楼预览/无后台全量加载时立即视为已稳定（供 P7 启动静图切换使用）
    window.setTimeout(() => {
        try {
            if (!pendingFullLoad && !globalThis.__stNsPreviewActive) globalThis.__stNsChatSettled = true;
        } catch { /* ignore */ }
    }, 1200);
}

async function stNsCreateConflictCopy(saveBody) {
    try {
        if (!saveBody || !saveBody.avatar_url || !saveBody.file_name || !Array.isArray(saveBody.chat)) return false;
        const origFile = String(saveBody.file_name).replace(/\.jsonl$/i, '');
        const stamp = stNsFormatConflictStamp();
        const header0 = saveBody.chat[0] && typeof saveBody.chat[0] === 'object' ? saveBody.chat[0] : {};
        const rawFetch = globalThis.__stNsOrigFetch || globalThis.fetch;
        for (let n = 1; n <= 50; n++) {
            const copyName = `${origFile} - 冲突副本 #${n} - ${stamp}`;
            const newHeader = {
                ...header0,
                chat_metadata: {
                    ...(header0.chat_metadata && typeof header0.chat_metadata === 'object' ? header0.chat_metadata : {}),
                    integrity: (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `stns-${Date.now()}-${Math.random().toString(16).slice(2)}`),
                    main_chat: origFile,
                },
            };
            const body = {
                ch_name: saveBody.ch_name,
                file_name: copyName,
                avatar_url: saveBody.avatar_url,
                chat: [newHeader, ...saveBody.chat.slice(1)],
                force: false,
            };
            const res = await rawFetch('/api/chats/save', {
                method: 'POST',
                cache: 'no-cache',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json', 'X-ST-NS-Client': ST_NS_CLIENT_VERSION, 'X-ST-NS-Chat-Base': '' },
                body: JSON.stringify(body),
            });
            if (res.ok) {
                const data = await res.json().catch(() => null);
                const newKey = `char:${String(saveBody.avatar_url)}:${copyName}`;
                if (data?.baseHash) stNsSetChatBase(newKey, data.baseHash);
                const newRev = res.headers.get('X-ST-NS-Chat-Rev');
                if (newRev) {
                    const revMap = globalThis.__stNsChatRevMap instanceof Map ? globalThis.__stNsChatRevMap : (globalThis.__stNsChatRevMap = new Map());
                    revMap.set(newKey, newRev);
                }
                if (globalThis.toastr?.success) globalThis.toastr.success(`已创建副本：${copyName}`, '酒馆伴侣', { timeOut: 4000 });
                try { await openCharacterChat(copyName); } catch { /* ignore */ }
                return true;
            }
            if (res.status === 409) {
                const err = await res.json().catch(() => null);
                if (err?.error === 'file_exists') continue;
            }
            if (globalThis.toastr?.error) globalThis.toastr.error('创建冲突副本失败，请检查后端日志', '酒馆伴侣');
            return false;
        }
        return false;
    } catch (err) {
        console.warn('[st-native-smooth] 创建冲突副本异常:', err);
        return false;
    }
}

function stNsHandleStaleBaseConflict(errBody, chatKey, saveBody) {
    try {
        // 本地版本只是磁盘版本的严格前缀（其他设备只在尾部追加了新消息）：静默重载并轻提示，不弹窗
        if (errBody?.appendOnly) {
            if (globalThis.toastr?.info) globalThis.toastr.info('已合并其他设备的新消息', '酒馆伴侣', { timeOut: 2500, preventDuplicates: true });
            Promise.resolve(globalThis.__stNsReloadCurrentChatFromServer?.()).catch(() => {});
            return;
        }
        if (stNsConflictDialogOpen) return;
        const diskMsgs = Number(errBody?.diskMsgCount);
        const localMsgs = Array.isArray(saveBody?.chat) ? Math.max(0, saveBody.chat.length - 1) : 0;
        // 空聊天（两边都是 0 楼，仅 header 归一化差异）不弹冲突框：直接忽略本次保存，磁盘与页面都不变
        if (localMsgs === 0 && diskMsgs === 0) return;
        if (settings.conflictDialog === false) {
            if (globalThis.toastr?.warning) globalThis.toastr.warning('聊天记录已在其他页面或后端更新，请刷新或重进聊天同步最新内容。', '酒馆伴侣 · 数据保护', { timeOut: 7000 });
            return;
        }
        stNsConflictDialogOpen = true;
        if (!document.getElementById('st_ns_conflict_style')) {
            const styleEl = document.createElement('style');
            styleEl.id = 'st_ns_conflict_style';
            styleEl.textContent = `
#st_ns_conflict_modal{position:fixed;inset:0;z-index:2147483647;box-sizing:border-box;width:min(440px,calc(100vw - 24px));max-width:calc(100vw - 24px);height:auto;max-height:calc(100vh - 24px);max-height:calc(100dvh - 24px - env(safe-area-inset-top,0px) - env(safe-area-inset-bottom,0px));margin:auto;padding:0;border:0;border-radius:14px;background:transparent;color:inherit;overflow:visible;}
#st_ns_conflict_modal::backdrop{background:rgba(0,0,0,.5);}
#st_ns_conflict_modal .st-ns-conflict-box{box-sizing:border-box;width:100%;max-height:inherit;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;background:var(--SmartThemeBlurTintColor,#1e1e2e);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);color:var(--SmartThemeBodyColor,#eee);border:1px solid var(--SmartThemeBorderColor,#555);border-radius:14px;padding:16px 18px;box-shadow:inset 0 0 0 100vmax rgba(18,18,22,.55),0 12px 40px rgba(0,0,0,.45);font-size:14px;line-height:1.55;}
@media (max-width:600px){#st_ns_conflict_modal{inset:auto 0 0 0;top:auto;bottom:0;margin:0 auto calc(12px + env(safe-area-inset-bottom,0px));}}
`;
            (document.head || document.documentElement).appendChild(styleEl);
        }
        const useDialog = typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal === 'function';
        const overlay = document.createElement(useDialog ? 'dialog' : 'div');
        overlay.id = useDialog ? 'st_ns_conflict_modal' : 'st_ns_conflict_fallback';
        if (useDialog) {
            overlay.setAttribute('aria-modal', 'true');
            overlay.setAttribute('aria-labelledby', 'st_ns_conflict_title');
        } else {
            overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;overflow-y:auto;';
        }
        const box = document.createElement('div');
        box.className = 'st-ns-conflict-box';
        box.style.cssText = useDialog ? '' : 'max-width:440px;width:100%;max-height:calc(100vh - 32px);overflow-y:auto;box-sizing:border-box;background:var(--SmartThemeBlurTintColor,#1e1e2e);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);color:var(--SmartThemeBodyColor,#eee);border:1px solid var(--SmartThemeBorderColor,#555);border-radius:12px;padding:16px 18px;box-shadow:inset 0 0 0 100vmax rgba(18,18,22,.55),0 12px 40px rgba(0,0,0,.45);font-size:14px;line-height:1.55;';
        const title = document.createElement('div');
        title.id = 'st_ns_conflict_title';
        title.textContent = '检测到聊天记录冲突';
        title.style.cssText = 'font-weight:700;font-size:16px;margin-bottom:8px;';
        const desc = document.createElement('div');
        desc.textContent = `磁盘上的聊天已被其他页面或设备修改（磁盘 ${Number.isFinite(diskMsgs) ? diskMsgs : '?'} 楼，本页待保存 ${localMsgs} 楼）。原聊天文件不会被覆盖，请选择处理方式：`;
        desc.style.cssText = 'margin-bottom:12px;opacity:.92;';
        const mkBtn = (id, text, primary) => {
            const b = document.createElement('button');
            b.id = id; b.type = 'button'; b.textContent = text;
            b.style.cssText = `display:block;width:100%;margin:6px 0;padding:9px 12px;border-radius:8px;cursor:pointer;border:1px solid var(--SmartThemeBorderColor,#555);background:${primary ? 'var(--SmartThemeQuoteColor,#3b82f6)' : 'transparent'};color:${primary ? '#fff' : 'inherit'};font-size:14px;`;
            return b;
        };
        const close = () => {
            stNsConflictDialogOpen = false;
            try { if (useDialog && overlay.open) overlay.close(); } catch { /* ignore */ }
            overlay.remove();
        };
        const btnCopy = mkBtn('st_ns_conflict_copy', '新建副本聊天（保存本页版本到新文件并切换）', true);
        const btnRefresh = mkBtn('st_ns_conflict_refresh', '刷新楼层（放弃本页未保存修改，载入磁盘最新内容）', false);
        const btnCancel = mkBtn('st_ns_conflict_cancel', '取消（留在当前页，不保存）', false);
        btnCopy.addEventListener('click', async () => {
            btnCopy.disabled = true;
            btnCopy.textContent = '正在创建副本...';
            const ok = await stNsCreateConflictCopy(saveBody);
            if (ok) {
                close();
            } else {
                btnCopy.disabled = false;
                btnCopy.textContent = '新建副本聊天（保存本页版本到新文件并切换）';
            }
        });
        btnRefresh.addEventListener('click', async () => {
            close();
            try { await globalThis.__stNsReloadCurrentChatFromServer?.(); } catch { /* ignore */ }
            if (globalThis.toastr?.info) globalThis.toastr.info('已载入磁盘最新聊天记录', '酒馆伴侣', { timeOut: 2500 });
        });
        btnCancel.addEventListener('click', close);
        box.append(title, desc, btnCopy, btnRefresh, btnCancel);
        overlay.appendChild(box);
        overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
        if (useDialog) {
            overlay.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
        }
        document.body.appendChild(overlay);
        if (useDialog) {
            try { overlay.showModal(); } catch { /* ignore */ }
        }
    } catch (err) {
        console.warn('[st-native-smooth] 冲突处理异常:', err);
    }
}

/**
 * 读取并合并扩展配置
 */
function loadSettings() {
    if (!extension_settings[EXTENSION_NAME]) {
        extension_settings[EXTENSION_NAME] = { ...DEFAULT_SETTINGS };
    }
    settings = Object.assign({}, DEFAULT_SETTINGS, extension_settings[EXTENSION_NAME]);
    if (!extension_settings[EXTENSION_NAME].videoSourceMode && settings.smbBgEnabled) {
        settings.videoSourceMode = 'smb';
    }
    if (!extension_settings[EXTENSION_NAME].videoFitMode && extension_settings[EXTENSION_NAME].videoLandscapeMode) {
        const legacy = extension_settings[EXTENSION_NAME].videoLandscapeMode;
        if (legacy === 'skip') {
            settings.videoFitMode = 'blur_fill';
            settings.videoSkipLandscape = true;
        } else {
            settings.videoFitMode = legacy;
        }
    }
    if (!extension_settings[EXTENSION_NAME].folderBrowseType) {
        settings.folderBrowseType = settings.videoSourceMode === 'local' ? 'local' : 'smb';
    }
    if (!Array.isArray(settings.videoPlaylists) || settings.videoPlaylists.length === 0) {
        const legacyItems = Array.isArray(settings.videoPlaylist) ? settings.videoPlaylist : [];
        settings.videoPlaylists = [{ id: TEMP_PLAYLIST_ID, name: '临时列表', items: legacyItems, locked: true }];
    }
    ensureFavoritePlaylist();
    if (!settings.activePlaylistId || !settings.videoPlaylists.some((p) => p.id === settings.activePlaylistId)) {
        const firstNonEmpty = settings.videoPlaylists.find((p) => Array.isArray(p.items) && p.items.length > 0);
        settings.activePlaylistId = (firstNonEmpty || settings.videoPlaylists[0]).id;
    }
    extension_settings[EXTENSION_NAME] = settings;
}

function ensureFavoritePlaylist() {
    if (!Array.isArray(settings.videoPlaylists)) {
        settings.videoPlaylists = [];
    }
    const favIdx = settings.videoPlaylists.findIndex((p) => p.id === FAVORITE_PLAYLIST_ID);
    let fav;
    if (favIdx < 0) {
        fav = { id: FAVORITE_PLAYLIST_ID, name: '喜欢', items: [], locked: true };
        settings.videoPlaylists.unshift(fav);
    } else {
        fav = settings.videoPlaylists[favIdx];
        fav.locked = true;
        if (!Array.isArray(fav.items)) fav.items = [];
        if (favIdx !== 0) {
            settings.videoPlaylists.splice(favIdx, 1);
            settings.videoPlaylists.unshift(fav);
        }
    }

    const tempIdx = settings.videoPlaylists.findIndex((p) => p.id === TEMP_PLAYLIST_ID);
    let tempPl;
    if (tempIdx < 0) {
        tempPl = { id: TEMP_PLAYLIST_ID, name: '临时列表', items: [], locked: true };
        settings.videoPlaylists.splice(1, 0, tempPl);
    } else {
        tempPl = settings.videoPlaylists[tempIdx];
        tempPl.locked = true;
        if (tempPl.name === '默认列表') tempPl.name = '临时列表';
        if (!Array.isArray(tempPl.items)) tempPl.items = [];
        if (tempIdx !== 1) {
            settings.videoPlaylists.splice(tempIdx, 1);
            settings.videoPlaylists.splice(1, 0, tempPl);
        }
    }
    return fav;
}

function getActivePlaylistObj() {
    ensureFavoritePlaylist();
    if (settings.videoPlaylists.length === 0) {
        settings.videoPlaylists = [{ id: FAVORITE_PLAYLIST_ID, name: '喜欢', items: [], locked: true }];
    }
    let found = settings.videoPlaylists.find((p) => p.id === settings.activePlaylistId);
    if (!found) {
        const firstNonEmpty = settings.videoPlaylists.find((p) => Array.isArray(p.items) && p.items.length > 0);
        found = firstNonEmpty || settings.videoPlaylists[0];
        settings.activePlaylistId = found.id;
    }
    if (!Array.isArray(found.items)) found.items = [];
    return found;
}

function getSourceTypeBadge(sourceType) {
    if (sourceType === 'local') return '本地';
    if (sourceType === 'web') return '网络';
    if (sourceType === 'gallery_blob' || sourceType === 'fs_handle') return '相册';
    return 'SMB';
}

const galleryBlobUrlMap = new Map();
const FS_HANDLE_DB_NAME = 'st_ns_fs_handles_v1';
function openFsHandleDb() {
    return new Promise((resolve, reject) => {
        try {
            const req = indexedDB.open(FS_HANDLE_DB_NAME, 1);
            req.onupgradeneeded = () => {
                if (!req.result.objectStoreNames.contains('handles')) {
                    req.result.createObjectStore('handles');
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        } catch (err) {
            reject(err);
        }
    });
}
async function saveFsHandle(key, handle) {
    try {
        const db = await openFsHandleDb();
        await new Promise((resolve, reject) => {
            const tx = db.transaction('handles', 'readwrite');
            tx.objectStore('handles').put(handle, key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    } catch { /* ignore */ }
}
async function loadFsHandle(key) {
    try {
        const db = await openFsHandleDb();
        return await new Promise((resolve) => {
            const tx = db.transaction('handles', 'readonly');
            const req = tx.objectStore('handles').get(key);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
        });
    } catch {
        return null;
    }
}

function getVideoProgressMap() {
    if (!settings.videoProgressMap || typeof settings.videoProgressMap !== 'object') {
        settings.videoProgressMap = {};
    }
    try {
        const raw = localStorage.getItem(VIDEO_PROGRESS_MAP_LS_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
                Object.assign(settings.videoProgressMap, parsed);
            }
        }
    } catch { /* ignore */ }
    return settings.videoProgressMap;
}

function getSavedProgressForPath(filePath) {
    if (!filePath) return 0;
    const map = getVideoProgressMap();
    const val = Number(map[filePath]);
    if (Number.isFinite(val) && val > 0) return val;
    try {
        const savedPath = localStorage.getItem(VIDEO_RESUME_PATH_LS_KEY) || settings.videoResumePath || '';
        if (savedPath === filePath) {
            return Number(localStorage.getItem(VIDEO_RESUME_TIME_LS_KEY) ?? settings.videoResumeTime ?? 0) || 0;
        }
    } catch { /* ignore */ }
    return 0;
}

function setSavedProgressForPath(filePath, sec, flushLs = false) {
    if (!filePath) return;
    const t = Math.max(0, Math.floor(Number(sec) || 0));
    const map = getVideoProgressMap();
    if (t <= 0) {
        delete map[filePath];
    } else {
        delete map[filePath];
        map[filePath] = t;
        const keys = Object.keys(map);
        if (keys.length > 500) {
            for (let i = 0; i < keys.length - 500; i++) {
                delete map[keys[i]];
            }
        }
    }
    if (flushLs) {
        try {
            localStorage.setItem(VIDEO_PROGRESS_MAP_LS_KEY, JSON.stringify(map));
        } catch { /* ignore */ }
    }
}

function formatPlaylistDisplayPath(item) {
    if (!item) return '';
    if (item.sourceType === 'web') {
        const raw = String(item.webUrl || item.path || '').trim();
        let p = raw;
        try {
            const u = new URL(raw);
            p = decodeURIComponent(u.pathname || '');
        } catch {
            try { p = decodeURIComponent(raw); } catch { /* ignore */ }
        }
        p = p.replace(/^\/+(?:dav|dev)(?:\/+|$)/i, '').replace(/^\/+/, '');
        return p || item.name || raw;
    }
    if (item.sourceType === 'local') {
        const raw = String(item.path || '').replace(/\\/g, '/');
        const dlMatch = raw.match(/\/(downloads?(?:\/.*)?)$/i);
        if (dlMatch) return dlMatch[1].replace(/^\/+/, '');
        const stMatch = raw.match(/\/storage\/emulated\/\d+\/(.+)$/i) || raw.match(/\/storage\/(.+)$/i);
        if (stMatch) return stMatch[1].replace(/^\/+/, '');
        return raw.replace(/^\/+/, '') || item.name || '';
    }
    // SMB：从共享的文件夹路径开始
    let sharePrefix = '';
    const smbRaw = String(item.smbUrl || '').trim().replace(/\\/g, '/').replace(/^smb:\/\//i, '').replace(/^\/+/, '');
    if (smbRaw) {
        const parts = smbRaw.split('/').filter(Boolean);
        if (parts.length >= 2) sharePrefix = parts[1];
    }
    const rel = String(item.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (sharePrefix && rel && !rel.startsWith(`${sharePrefix}/`)) {
        return `${sharePrefix}/${rel}`;
    }
    return rel || item.name || '';
}

/**
 * 读取/写入挂载在 <html> 上的状态标志（零修改 document.body.classList，避免触发全局 MutationObserver）
 */
function setRootFlag(key, active) {
    const root = document.documentElement;
    if (!root) return;
    if (active) {
        if (root.dataset[key] !== '1') root.dataset[key] = '1';
    } else if (root.dataset[key] !== undefined) {
        delete root.dataset[key];
    }
}

function isUserScrolling() {
    return document.documentElement?.dataset?.stNsScrolling === '1';
}

function isUserTyping() {
    return document.documentElement?.dataset?.stNsTyping === '1';
}

// 以酒馆真实 UI 状态判断是否正在生成：避免某些插件在启动期触发一次 GENERATION_STARTED 却未发 ENDED，
// 导致 __stNsGenerating 永久为 true 而卡死向上回填/后台预热
function isStGenerationActive() {
    const stopBtn = document.getElementById('mes_stop');
    if (stopBtn) {
        const disp = stopBtn.style.display || getComputedStyle(stopBtn).display;
        if (disp && disp !== 'none') return true;
    }
    return Boolean(document.querySelector('#chat .mes_streaming'));
}

/**
 * 将当前配置同步到 <html> dataset，由纯 CSS 驱动零开销生效（绝不触碰 body.classList）
 */
function applyBodyFlags() {
    const root = document.documentElement;
    const body = document.body;
    if (!root) return;

    // 清理旧版残留于 body 上的属性与状态类
    if (body) {
        body.classList.remove('st-ns-scrolling', 'st-ns-typing');
        delete body.dataset.stNsIme;
        delete body.dataset.stNsChatCv;
        delete body.dataset.stNsTableOpt;
        delete body.dataset.stNsIframeOpt;
        delete body.dataset.stNsScrollOpt;
        delete body.dataset.stNsTypingOpt;
        delete body.dataset.stNsBlur;
        delete body.dataset.stNsSnappy;
        delete body.dataset.stNsInstantMenus;
        delete body.dataset.stNsPanelIsolation;
        delete body.dataset.stNsSyncing;
    }

    if (!settings.enabled) {
        delete root.dataset.stNsIme;
        delete root.dataset.stNsChatCv;
        delete root.dataset.stNsTableOpt;
        delete root.dataset.stNsIframeOpt;
        delete root.dataset.stNsScrollOpt;
        delete root.dataset.stNsTypingOpt;
        delete root.dataset.stNsBlur;
        delete root.dataset.stNsSnappy;
        delete root.dataset.stNsBgDefer;
        delete root.dataset.stNsInstantMenus;
        delete root.dataset.stNsPanelIsolation;
        delete root.dataset.stNsAutoLoad;
        delete root.dataset.stNsScrolling;
        delete root.dataset.stNsTyping;
        delete root.dataset.stNsDrawerBusy;
        delete root.dataset.stNsDrawerOpen;
        globalThis.__stNsDisableKbFilter = true;
        globalThis.__stNsDisableDomGuard = true;
        return;
    }

    globalThis.__stNsDisableKbFilter = false;
    globalThis.__stNsDisableDomGuard = false;
    root.dataset.stNsIme = settings.imeGuard ? '1' : '0';
    root.dataset.stNsChatCv = settings.chatVirtualization ? '1' : '0';
    root.dataset.stNsTableOpt = settings.tableOpt ? '1' : '0';
    root.dataset.stNsIframeOpt = settings.iframeOpt ? '1' : '0';
    root.dataset.stNsScrollOpt = settings.scrollOpt ? '1' : '0';
    root.dataset.stNsTypingOpt = settings.typingOpt ? '1' : '0';
    root.dataset.stNsBlur = settings.blurMode || 'smart';
    root.dataset.stNsSnappy = settings.snappyUi ? '1' : '0';
    root.dataset.stNsBgDefer = settings.bgAnimatedDefer ? '1' : '0';
    root.dataset.stNsInstantMenus = settings.instantMenus ? '1' : '0';
    root.dataset.stNsPanelIsolation = settings.panelIsolation ? '1' : '0';
    root.dataset.stNsAutoLoad = settings.autoLoadOnScroll ? '1' : '0';
}

/**
 * 安装输入框与输入法 (IME) 防抖/防缩小循环保护
 * 解决移动端软键盘弹出时 --doc-height / dvh / field-sizing 互相拉扯导致的跳动和无法输入问题
 */
function installImeGuard() {
    const textarea = document.getElementById('send_textarea');
    if (!textarea) return () => {};

    const NON_TEXT_INPUT_TYPES = new Set([
        'hidden', 'checkbox', 'radio', 'range', 'file',
        'button', 'submit', 'reset', 'image', 'color',
    ]);

    const KB_OPEN_THRESHOLD = 100;
    const OTHER_PENDING_MS = 550;
    // 键盘预抬升的“校准值”单独存一个 key：不读写旧的 st_ns_last_kb_h_v1（其他页面/旧版代码可能还在用它），
    // 也不碰聊天、尾楼等任何其他缓存；每个界面上下文只占一条，最多保留最近 4 个上下文。
    const KB_CAL_KEY = 'st_ns_kb_cal_v1';
    const KB_CAL_VERSION = 2;
    // 预抬升比稳态目标略高一点：Chrome 自动平移 visualViewport 时自身会多留约 20px，
    // 预抬升略高于目标值可让稳态抬升（目标 - vvTop）保持非负，最终位置仍严格等于目标值。
    const KB_CAL_PRELIFT_MARGIN = 24;
    // 无底边栏上下文（快捷方式/全屏）额外保留的固定间隔：与 Chrome 标签页（有底边栏）实测的自然间隔一致，
    // 让快捷方式不再紧贴键盘。Chrome 标签页（bottomBar > 0）的 20px 间隔来自 Chrome 自动平移 visualViewport
    // 的余量，不能再叠加，否则会与 Chrome 的平移互相追逐导致页面抖动、输入框多次调整位置。
    const KB_CAL_GAP = 20;
    // 校准值按“键盘关闭时的 innerHeight”（界面上下文）分键保存，每条为 [closedWinH, target, bottomBar]：
    // - bottomBar：该上下文键盘展开时“被 Chrome 重复扣掉”的底部工具栏高度（快捷方式/无底栏为 0）；
    // - target：输入框相对自然位置需要向上平移的距离 = 自然底边 - 键盘可见高度 - bottomBar，使输入框底边正好贴住键盘顶边。
    // 某上下文第一次打开键盘时不做抬升，等键盘高度/vvTop 稳定后用 100lvh 探针实测一次并写入校准值；
    // 之后该上下文每次打开键盘都直接用“抬升 = target - 当前 vvTop”，一次校准后无需二次校准。
    // 换到另一种页面高度（如 Chrome 标签 640 与快捷方式 752）时各自独立校准，互不影响。
    const readSavedKbCal = () => {
        try {
            const raw = localStorage.getItem(KB_CAL_KEY) || '';
            if (!raw.startsWith('{')) return [];
            const o = JSON.parse(raw);
            if (o?.v !== KB_CAL_VERSION) return [];
            const list = Array.isArray(o.entries) ? o.entries : [];
            const out = [];
            for (const item of list) {
                const w = Math.round(Number(Array.isArray(item) ? item[0] : NaN));
                const t = Math.round(Number(Array.isArray(item) ? item[1] : NaN));
                const b = Math.round(Number(Array.isArray(item) ? item[2] : NaN));
                if (Number.isFinite(w) && w > 0 && Number.isFinite(t) && t >= 40 && t <= w * 0.75 && Number.isFinite(b) && b >= 0 && b <= 120) out.push([w, t, b]);
            }
            return out.slice(0, 4);
        } catch {
            return [];
        }
    };
    const getCachedKbCal = (closedWinH) => {
        const w = Math.round(Number(closedWinH) || 0);
        if (w <= 0) return null;
        for (const [ew, t, b] of kbCalByWinH) {
            if (Math.abs(ew - w) <= 8) return { target: t, bottomBar: b };
        }
        return null;
    };
    const saveKbCal = (target, bottomBar, closedWinH) => {
        const w = Math.round(Number(closedWinH) || 0);
        const t = Math.round(Number(target) || 0);
        const b = Math.round(Number(bottomBar) || 0);
        if (w <= 0 || !(t >= 40) || t > w * 0.75 || !(b >= 0) || b > 120) return;
        const idx = kbCalByWinH.findIndex(([ew]) => Math.abs(ew - w) <= 8);
        if (idx >= 0 && Math.abs(kbCalByWinH[idx][1] - t) < 6 && Math.abs(kbCalByWinH[idx][2] - b) < 4) return;
        const next = kbCalByWinH.filter(([ew]) => Math.abs(ew - w) > 8);
        next.unshift([w, t, b]);
        kbCalByWinH = next.slice(0, 4);
        try { localStorage.setItem(KB_CAL_KEY, JSON.stringify({ v: KB_CAL_VERSION, entries: kbCalByWinH })); } catch { /* ignore */ }
    };
    let kbCalByWinH = readSavedKbCal();
    // 仅在校准那一帧用一次 100lvh 探针测该上下文的底部工具栏高度（之后不再调用）
    let lvhProbeEl = null;
    const measureLvhOpenBottomBar = (winH) => {
        if (!(winH > 0)) return 0;
        try {
            if (!lvhProbeEl || !lvhProbeEl.isConnected) {
                lvhProbeEl = document.createElement('div');
                lvhProbeEl.setAttribute('aria-hidden', 'true');
                lvhProbeEl.style.cssText = 'position:absolute;left:-9999px;top:0;width:1px;height:100lvh;visibility:hidden;pointer-events:none;';
                (document.body || document.documentElement).appendChild(lvhProbeEl);
            }
            // Chrome 对视口单位变化不会让已有元素失效重排：先摘出布局树再放回，强制按当前视口解析 100lvh
            lvhProbeEl.style.display = 'none';
            void lvhProbeEl.offsetHeight;
            lvhProbeEl.style.display = '';
            const h = lvhProbeEl.getBoundingClientRect().height;
            const raw = h - winH;
            if (!(raw > 0)) return 0;
            // 底部工具栏正常 40~72px；明显偏大说明 100lvh 还没跟上键盘展开，按减半兜底
            return Math.round(raw > 88 ? raw / 2 : raw);
        } catch {
            return 0;
        }
    };
    // 最近一次“键盘稳定关闭状态”下的 window.innerHeight（同一浏览器界面上下文里应保持不变）
    let lastClosedWinH = 0;
    let kbCalTimer = 0;
    let lastCalKey = '';
    let lastImeLiftPx = -1;
    // Chrome 标签页（有底边栏）展开键盘后会把 visualViewport 向下平移（vv.offsetTop > 0），
    // 导致整页内容跟着键盘上移/下移；这里用 body 的反向 translate3d 抵消这段平移，让页面视觉上纹丝不动，
    // 只由 #form_sheld 的 --st-ns-ime-lift 抬升输入框（与无底栏的快捷方式表现一致）。
    let lastBodyPanY = -1;
    let bodyPanRaf = 0;
    // VirtualKeyboard API 的 overlaysContent 模式：键盘只覆盖内容、不缩放/不平移 visualViewport，
    // 由本扩展按 vk.boundingRect.top（键盘顶边在布局视口里的准确 y）直接抬升输入框；
    // 同时锁住 #sheld 高度，避免 Chrome 隐藏底栏时 innerHeight 640→696 让聊天区变高。
    let vkOverlayOn = false;
    // 键盘展开时（overlaysContent）把 #sheld 高度锁回“键盘关闭时的布局高度”：关闭时 #sheld 底边 ≈ 关闭键盘的 innerHeight
    const computeSheldLockH = (sheldEl) => {
        if (!sheldEl) return 0;
        const baseWin = lastClosedWinH || Math.round(window.innerHeight || 0);
        const top = sheldEl.getBoundingClientRect().top - (lastBodyPanY > 0 ? lastBodyPanY : 0);
        const h = baseWin - top;
        return h > 100 ? Math.round(h * 100) / 100 : 0;
    };
    const getVkOverlayRect = () => {
        if (!vkOverlayOn) return null;
        try {
            const vk = navigator.virtualKeyboard;
            const r = vk && vk.boundingRect;
            if (!r) return null;
            return { h: Math.round(r.height || 0), top: Math.round(r.top || 0) };
        } catch {
            return null;
        }
    };
    const setBodyPanComp = (px) => {
        const next = Math.max(0, Math.round(px || 0));
        if (next === lastBodyPanY) return;
        lastBodyPanY = next;
        const bodyEl = document.body;
        if (!bodyEl) return;
        if (next > 0) {
            bodyEl.style.transform = `translate3d(0, ${next}px, 0)`;
        } else {
            bodyEl.style.removeProperty('transform');
        }
    };
    const stopBodyPanLoop = () => {
        if (bodyPanRaf) {
            cancelAnimationFrame(bodyPanRaf);
            bodyPanRaf = 0;
        }
    };
    // 键盘展开/收起动画期间每帧跟随 vv.offsetTop 更新反向平移（只读 offsetTop + 写 GPU transform，不触发重排）
    const bodyPanLoop = () => {
        bodyPanRaf = 0;
        if (!settings.enabled || !settings.imeGuard) {
            setBodyPanComp(0);
            return;
        }
        const curW = window.innerWidth || 0;
        if (!(curW > 0 && curW <= 1000)) {
            setBodyPanComp(0);
            return;
        }
        const vv = window.visualViewport;
        const scale = vv ? (vv.scale || 1) : 1;
        const top = vv && scale <= 1.01 ? Math.round(vv.offsetTop || 0) : 0;
        setBodyPanComp(top);
        const winH = Math.round(window.innerHeight || 0);
        const vh = vv ? Math.round(vv.height) : winH;
        if (top > 0 || wasKbOpen || (winH > 0 && vh < winH - 60)) {
            bodyPanRaf = requestAnimationFrame(bodyPanLoop);
        }
    };
    const startBodyPanLoop = () => {
        if (!bodyPanRaf) bodyPanRaf = requestAnimationFrame(bodyPanLoop);
    };
    let lastKbPadPx = -1;
    let minKbVvHeight = 0;
    let preLiftFallbackTimer = 0;
    let preLiftActiveUntil = 0;
    let kbClosingUntil = 0;
    let vvSettleSyncTimer = 0;
    let lastMainTextareaPointerAt = 0;
    let lastMainTextareaPointerTouch = false;
    let lastMainActionPointerAt = 0;

    const isTouchLikePointer = (ev) => {
        const pt = String(ev?.pointerType || '').toLowerCase();
        if (pt === 'touch' || pt === 'pen') return true;
        if (pt === 'mouse') return false;
        return Boolean(
            window.matchMedia?.('(pointer: coarse)')?.matches
            || ('ontouchstart' in window)
            || (navigator.maxTouchPoints > 0),
        );
    };

    const clearPreLiftState = () => {
        clearTimeout(preLiftFallbackTimer);
        preLiftFallbackTimer = 0;
        preLiftActiveUntil = 0;
    };

    const triggerPreLift = () => {
        const curW = window.innerWidth || 0;
        if (curW <= 0 || curW > 1000) return;
        if (wasKbOpen || isKeyboardCurrentlyOpen()) return;
        // 只有当前界面上下文（关闭键盘时的 innerHeight）与缓存测量时一致，才用缓存做预抬升；
        // 带底边栏的 Chrome 标签与无底边栏的快捷方式 innerHeight 不同，跨上下文复用会把输入框抬得过高/过低
        // 预抬升只在键盘关闭状态下触发，此时 window.innerHeight 就是当前上下文，优先用它（lastClosedWinH 可能滞后）
        const ctxWinH = Math.round(window.innerHeight || 0) || lastClosedWinH;
        const cal = getCachedKbCal(ctxWinH);
        if (!cal) return;
        const preLiftMargin = vkOverlayOn ? 0 : KB_CAL_PRELIFT_MARGIN;
        const preLiftH = Math.round(cal.target + KB_CAL_GAP + preLiftMargin);
        if (!(preLiftH >= 80) || preLiftH > ctxWinH * 0.8) return;
        const now = Date.now();
        // 仅允许真实用户点击主输入框（650ms 内）触发预抬升，拦截启动/切聊天/发消息等 JS 自动 .focus()
        if (!lastMainTextareaPointerTouch || (now - lastMainTextareaPointerAt) > 650) return;
        kbClosingUntil = 0;
        preLiftActiveUntil = now + 400;
        setImeLift(preLiftH);
        clearTimeout(preLiftFallbackTimer);
        preLiftFallbackTimer = window.setTimeout(() => {
            preLiftActiveUntil = 0;
            if (!isKeyboardCurrentlyOpen() && !wasKbOpen) {
                setImeLift(0);
                setKbChatPad(0);
            }
        }, 400);
    };

    // 切换移动端 viewport 为 resizes-visual：键盘弹起时不缩小 Layout Viewport，彻底免除全页重排卡顿
    const viewportMetaEl = document.querySelector('meta[name="viewport"]');
    const origViewportContent = viewportMetaEl ? (viewportMetaEl.getAttribute('content') || '') : '';
    let isVisualViewportMode = false;
    const syncViewportMetaMode = (enableMobile) => {
        if (!viewportMetaEl || !origViewportContent) return;
        const targetVisual = Boolean(enableMobile && settings.enabled && settings.imeGuard);
        if (targetVisual === isVisualViewportMode) return;
        isVisualViewportMode = targetVisual;
        if (targetVisual) {
            const nextContent = /interactive-widget=/i.test(origViewportContent)
                ? origViewportContent.replace(/interactive-widget=[^,\s]+/gi, 'interactive-widget=resizes-visual')
                : `${origViewportContent}, interactive-widget=resizes-visual`;
            viewportMetaEl.setAttribute('content', nextContent);
        } else {
            viewportMetaEl.setAttribute('content', origViewportContent);
        }
    };

    let isComposing = false;
    let lockedMinHeight = '';
    let docHeightRaf = 0;
    let lastVvHeight = 0;
    let lastDocHeight = 0;
    let lastWidth = window.innerWidth || 0;
    let baselineHeight = Math.max(
        Math.round(window.visualViewport ? window.visualViewport.height : 0),
        Math.round(window.innerHeight || 0),
    ) || 0;
    let wasKbOpen = false;
    let kbClosedAt = 0;
    let otherKbDismissed = false;
    let wasMainChatNearBottom = false;
    let lastVisualHeightOverride = 0;
    let lastVisualTopOffset = 0;
    let imeAnimTimer = 0;
    let docHeightSettleTimer = 0;
    let focusReconcileRaf = 0;
    let otherInputPending = false;
    let otherInputPendingTimer = 0;
    let iframeKeyboardOpen = false;
    let cachedSheldEl = null;
    let cachedChatEl = null;
    let cachedTopBarEl = null;
    let cachedTopBarHeight = 0;
    let cachedTopDistance = 0;
    const getSheldEl = () => (cachedSheldEl && cachedSheldEl.isConnected ? cachedSheldEl : (cachedSheldEl = document.getElementById('sheld')));
    const getChatEl = () => (cachedChatEl && cachedChatEl.isConnected ? cachedChatEl : (cachedChatEl = document.getElementById('chat')));
    const getTopBarEl = () => (cachedTopBarEl && cachedTopBarEl.isConnected ? cachedTopBarEl : (cachedTopBarEl = document.getElementById('top-bar')));
    const refreshStaticInsets = () => {
        const topBar = getTopBarEl();
        const topBarRectH = topBar ? Math.round(topBar.getBoundingClientRect().height) : 0;
        if (topBarRectH > 0) {
            cachedTopBarHeight = topBarRectH;
        } else {
            const rawTopBar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--topBarBlockSize'));
            cachedTopBarHeight = Number.isFinite(rawTopBar) && rawTopBar > 0 ? rawTopBar : 42;
        }
        const rawTopDist = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--top-distance'));
        cachedTopDistance = Number.isFinite(rawTopDist) ? rawTopDist : 0;
    };
    const captureChatNearBottom = () => {
        const chatEl = getChatEl();
        if (!chatEl) {
            wasMainChatNearBottom = false;
            return;
        }
        wasMainChatNearBottom = (chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight) < 72;
    };
    const beginOtherInputPending = (fromIframe = false) => {
        otherKbDismissed = false;
        otherInputPending = true;
        if (fromIframe) iframeKeyboardOpen = true;
        setRootFlag('stNsOtherFocus', true);
        clearTimeout(otherInputPendingTimer);
        otherInputPendingTimer = window.setTimeout(() => {
            otherInputPending = false;
            reconcileOtherFocus();
        }, OTHER_PENDING_MS);
    };
    const clearOtherInputPending = () => {
        clearTimeout(otherInputPendingTimer);
        otherInputPending = false;
    };
    const isElementVisible = (el) => Boolean(el && el.nodeType === 1 && el.isConnected && el.getClientRects().length > 0);

    const isMainInputNode = (el) => Boolean(
        el && (el === textarea || (el.nodeType === 1 && el.ownerDocument === document && el.closest('#form_sheld, #send_form'))),
    );

    const isNonMainTextInput = (el) => {
        if (!el || el.nodeType !== 1 || !el.isConnected) return false;
        if (isMainInputNode(el)) return false;
        if (el.tagName === 'TEXTAREA') return true;
        if (el.tagName === 'INPUT') {
            const type = String(el.getAttribute('type') || 'text').toLowerCase();
            return !NON_TEXT_INPUT_TYPES.has(type);
        }
        if (el.isContentEditable) return true;
        return false;
    };

    const isVisibleNonMainIframe = (el) => Boolean(
        el && el.nodeType === 1 && el.tagName === 'IFRAME' && isElementVisible(el) && !el.closest('#form_sheld, #send_form'),
    );

    const boundIframeDocs = new WeakSet();
    const iframeCleanups = [];

    const bindIframeDocEvents = (iframeEl) => {
        if (!isVisibleNonMainIframe(iframeEl)) return null;
        let doc = null;
        try {
            doc = iframeEl.contentDocument || iframeEl.contentWindow?.document || null;
        } catch {
            return null;
        }
        if (!doc || boundIframeDocs.has(doc)) return doc;
        boundIframeDocs.add(doc);

        const onFramePointerDown = (ev) => {
            if (!settings.enabled || !settings.imeGuard) return;
            const t = ev.target;
            if (!t || t.nodeType !== 1) return;
            const editable = t.closest('input, textarea, [contenteditable]');
            if (editable && isNonMainTextInput(editable)) {
                beginOtherInputPending(true);
            } else if (!t.closest('label')) {
                clearOtherInputPending();
                iframeKeyboardOpen = false;
                otherKbDismissed = false;
                setRootFlag('stNsOtherFocus', false);
            }
        };

        const onFrameFocusIn = (ev) => {
            if (!settings.enabled || !settings.imeGuard) return;
            if (isNonMainTextInput(ev.target)) {
                beginOtherInputPending(true);
            } else {
                clearOtherInputPending();
                iframeKeyboardOpen = false;
                scheduleFocusReconcile();
            }
        };

        const onFrameFocusOut = () => {
            if (!settings.enabled || !settings.imeGuard) return;
            scheduleFocusReconcile();
        };

        const onFrameClick = (ev) => {
            if (!settings.enabled || !settings.imeGuard) return;
            const t = ev.target;
            if (!t || t.nodeType !== 1) return;
            if (t.closest('input, textarea, [contenteditable], label')) return;
            const fae = doc.activeElement;
            if (fae && isNonMainTextInput(fae)) {
                try { fae.blur?.(); } catch { /* ignore */ }
            }
            clearOtherInputPending();
            iframeKeyboardOpen = false;
            otherKbDismissed = false;
            setRootFlag('stNsOtherFocus', false);
        };

        doc.addEventListener('pointerdown', onFramePointerDown, { capture: true, passive: true });
        doc.addEventListener('focusin', onFrameFocusIn, { capture: true, passive: true });
        doc.addEventListener('focusout', onFrameFocusOut, { capture: true, passive: true });
        doc.addEventListener('click', onFrameClick, { capture: true, passive: true });
        iframeCleanups.push(() => {
            try {
                doc.removeEventListener('pointerdown', onFramePointerDown, { capture: true });
                doc.removeEventListener('focusin', onFrameFocusIn, { capture: true });
                doc.removeEventListener('focusout', onFrameFocusOut, { capture: true });
                doc.removeEventListener('click', onFrameClick, { capture: true });
            } catch { /* ignore */ }
        });
        return doc;
    };

    const getIframeFocusedEditable = (iframeEl) => {
        const doc = bindIframeDocEvents(iframeEl);
        if (!doc) return { sameOrigin: false, isEditable: false };
        try {
            const fae = doc.activeElement;
            return { sameOrigin: true, isEditable: Boolean(fae && isNonMainTextInput(fae)) };
        } catch {
            return { sameOrigin: false, isEditable: false };
        }
    };

    const scanAndBindIframes = () => {
        document.querySelectorAll('#chat iframe, .drawer-content iframe, dialog.popup iframe').forEach(bindIframeDocEvents);
    };
    scanAndBindIframes();
    const onIframeRendered = () => {
        if (settings.enabled && settings.imeGuard) {
            scanAndBindIframes();
        }
    };
    eventSource.on('message_iframe_render_ended', onIframeRendered);
    eventSource.on(event_types.APP_READY, onIframeRendered);

    const markImeAnimating = (durationMs = 200) => {
        setRootFlag('stNsImeAnim', true);
        clearTimeout(imeAnimTimer);
        imeAnimTimer = window.setTimeout(() => {
            setRootFlag('stNsImeAnim', false);
        }, durationMs);
    };

    const isKeyboardCurrentlyOpen = () => {
        if (vkOverlayOn) {
            const vr = getVkOverlayRect();
            if (vr && vr.h > KB_OPEN_THRESHOLD) return true;
        }
        const vv = window.visualViewport;
        const winH = Math.round(window.innerHeight || 0);
        const vvH = Math.round(vv ? vv.height : winH);
        const vvTop = Math.round(vv ? (vv.offsetTop || 0) : 0);
        if (!vvH) return false;
        if (winH > 0 && (vvH + vvTop) < winH - 90) return true;
        const refH = Math.max(baselineHeight, winH);
        return refH > 0 && vvH < refH - KB_OPEN_THRESHOLD;
    };

    const reconcileOtherFocus = () => {
        if (!settings.enabled || !settings.imeGuard) {
            clearOtherInputPending();
            iframeKeyboardOpen = false;
            otherKbDismissed = false;
            setRootFlag('stNsOtherFocus', false);
            return false;
        }
        const ae = document.activeElement;
        if (ae === textarea || (ae && ae.nodeType === 1 && ae.closest('#form_sheld, #send_form'))) {
            clearOtherInputPending();
            iframeKeyboardOpen = false;
            otherKbDismissed = false;
            setRootFlag('stNsOtherFocus', false);
            return false;
        }
        // 手指按下非主输入框后的保护窗口：确保软键盘弹起前第 0ms 就隐藏主输入框，绝不先跳上去再消失
        if (otherInputPending) {
            setRootFlag('stNsOtherFocus', true);
            return true;
        }
        const kbOpen = isKeyboardCurrentlyOpen();
        // 只要软键盘已收起（即便手机浏览器仍把光标留在原非主输入框/iframe 上），立刻恢复显示主输入框
        if (!kbOpen || otherKbDismissed) {
            iframeKeyboardOpen = false;
            setRootFlag('stNsOtherFocus', false);
            return false;
        }
        if (isNonMainTextInput(ae) && isElementVisible(ae)) {
            setRootFlag('stNsOtherFocus', true);
            return true;
        }
        if (isVisibleNonMainIframe(ae)) {
            const info = getIframeFocusedEditable(ae);
            if (info.sameOrigin) {
                const next = Boolean(info.isEditable || iframeKeyboardOpen);
                setRootFlag('stNsOtherFocus', next);
                return next;
            }
            setRootFlag('stNsOtherFocus', true);
            return true;
        }
        iframeKeyboardOpen = false;
        setRootFlag('stNsOtherFocus', false);
        return false;
    };

    const scheduleFocusReconcile = () => {
        if (focusReconcileRaf) return;
        focusReconcileRaf = requestAnimationFrame(() => {
            focusReconcileRaf = 0;
            reconcileOtherFocus();
        });
    };

    const releaseMainTextareaLock = () => {
        document.documentElement.style.removeProperty('--st-ns-textarea-max-h');
        textarea.style.removeProperty('--st-ns-textarea-max-h');
        if (isComposing || textarea.style.minHeight) {
            isComposing = false;
            textarea.style.minHeight = '';
        }
    };

    const commitDocHeight = (pxH) => {
        if (!pxH || pxH === lastDocHeight) return;
        lastDocHeight = pxH;
        const doc = document.documentElement;
        const nextDocH = `${pxH}px`;
        if (doc.style.getPropertyValue('--doc-height') !== nextDocH) {
            doc.style.setProperty('--doc-height', nextDocH);
        }
    };

    let cachedFormSheldEl = null;
    const getFormSheldEl = () => (cachedFormSheldEl && cachedFormSheldEl.isConnected ? cachedFormSheldEl : (cachedFormSheldEl = document.getElementById('form_sheld')));
    // 输入框在“未抬升”状态下的布局底边：offsetTop/offsetHeight 不受 translate3d 抬升与过渡动画影响；
    // #form_sheld 是 position:absolute; bottom:30px，不贴布局视口底边，校准目标必须用它而不是 winH
    const getFormNaturalBottom = (fallbackWinH) => {
        const el = getFormSheldEl();
        if (el) {
            const h = el.offsetHeight;
            if (h > 0) {
                const op = el.offsetParent;
                // body 被反向平移抵消 vvTop 时，offsetParent 的 getBoundingClientRect 会带上这段平移，需要扣掉
                const baseTop = op ? op.getBoundingClientRect().top - (lastBodyPanY > 0 ? lastBodyPanY : 0) : 0;
                return baseTop + el.offsetTop + h;
            }
        }
        return fallbackWinH > 0 ? fallbackWinH : 0;
    };

    const setImeLift = (px) => {
        const next = Math.max(0, Math.round(px || 0));
        if (next === lastImeLiftPx) return;
        lastImeLiftPx = next;
        setRootFlag('stNsImeLifting', next > 0);
        // 关键：只把抬升变量写在 #form_sheld 自身（CSS 规则同元素解析），不要写 <html>。
        // 写 <html> 的自定义属性会让整页（2 万+ 节点、大量 :has() 规则）重新计算样式，手机上一次就是 700ms~1s。
        const formEl = getFormSheldEl();
        if (formEl) {
            formEl.style.setProperty('--st-ns-ime-lift', `${next}px`);
        } else {
            document.documentElement.style.setProperty('--st-ns-ime-lift', `${next}px`);
        }
        if (document.documentElement.style.getPropertyValue('--st-ns-ime-lift')) {
            document.documentElement.style.removeProperty('--st-ns-ime-lift');
        }
    };

    let baseChatPadBottomPx = null;
    const setKbChatPad = (px) => {
        const next = Math.max(0, Math.round(px || 0));
        if (next === lastKbPadPx) return;
        lastKbPadPx = next;
        const chatEl = document.getElementById('chat');
        if (!chatEl) return;
        if (next > 0) {
            if (baseChatPadBottomPx === null) {
                const rawPad = parseFloat(getComputedStyle(chatEl).paddingBottom);
                baseChatPadBottomPx = Number.isFinite(rawPad) ? rawPad : 0;
            }
            chatEl.style.paddingBottom = `${Math.round(baseChatPadBottomPx + next)}px`;
        } else {
            chatEl.style.paddingBottom = '';
            baseChatPadBottomPx = null;
        }
    };

    // ===== 编辑楼层（正文/思考区 textarea）键盘避让 =====
    // 编辑框位于 #chat 内部而非底部 #form_sheld；键盘展开（overlaysContent 或 resizes-visual）时
    // 给 #chat 补底部可滚动留白、限制编辑框最大高度并把它滚到键盘上方，否则尾楼编辑框会被键盘遮住且拉不上来。
    let trackedEditTa = null;
    let currentEditKbPadPx = 0;
    let lastEditKbTopLayout = 0;

    const getActiveEditTextarea = () => {
        const ae = document.activeElement;
        if (!ae || ae.nodeType !== 1) return null;
        if (!ae.matches?.('textarea.edit_textarea, textarea.reasoning_edit_textarea')) return null;
        if (!ae.closest?.('#chat')) return null;
        return ae;
    };

    const clearEditKeyboardOverrides = (ta) => {
        const targets = new Set();
        if (trackedEditTa) targets.add(trackedEditTa);
        if (ta) targets.add(ta);
        for (const el of targets) {
            try { el.style.removeProperty('max-height'); } catch { /* ignore */ }
        }
        trackedEditTa = null;
        currentEditKbPadPx = 0;
        lastEditKbTopLayout = 0;
    };

    const computeKbTopLayout = (winH, currentH, vvTop, vkRect, vkOpen) => {
        const ctxWinH = lastClosedWinH || winH;
        const cal = getCachedKbCal(ctxWinH);
        if (vkOpen && vkRect && vkRect.top > 0) {
            const barOffset = (lastClosedWinH > 0 && winH <= lastClosedWinH)
                ? (cal ? cal.bottomBar : measureLvhOpenBottomBar(winH || baselineHeight)) : 0;
            return Math.round(vkRect.top + barOffset);
        }
        const bar = cal ? cal.bottomBar : 0;
        return Math.round(currentH + vvTop + bar);
    };

    const revealEditAboveKb = (ta, kbTopLayout) => {
        const chatEl = getChatEl();
        if (!chatEl || !ta || !ta.isConnected) return;
        const chatRect = chatEl.getBoundingClientRect();
        if (!(chatRect.height > 40)) return;
        const safeTop = chatRect.top + 8;
        const safeBottom = Math.max(safeTop + 80, Math.min(chatRect.bottom, kbTopLayout) - 10);
        const taRect = ta.getBoundingClientRect();
        if (taRect.height > safeBottom - safeTop) {
            if (taRect.top < safeTop || taRect.top > safeBottom - 80) chatEl.scrollTop += taRect.top - safeTop;
            return;
        }
        if (taRect.bottom > safeBottom) {
            chatEl.scrollTop += taRect.bottom - safeBottom;
        } else if (taRect.top < safeTop) {
            chatEl.scrollTop += taRect.top - safeTop;
        }
    };

    const applyEditKeyboardAvoidance = (ta, kbTopLayout) => {
        const chatEl = getChatEl();
        if (!chatEl || !ta || !ta.isConnected) return;
        if (trackedEditTa && trackedEditTa !== ta) {
            try { trackedEditTa.style.removeProperty('max-height'); } catch { /* ignore */ }
        }
        trackedEditTa = ta;
        lastEditKbTopLayout = Math.round(kbTopLayout || 0);
        const chatRect = chatEl.getBoundingClientRect();
        if (!(chatRect.height > 40)) return;
        const safeTop = chatRect.top + 8;
        const safeBottom = Math.max(safeTop + 80, Math.min(chatRect.bottom, lastEditKbTopLayout) - 10);
        const visibleH = Math.max(100, safeBottom - safeTop);
        // 编辑框限高：为编辑操作条（底部克隆按钮/边距）预留空间，整框落在键盘上方
        const maxH = Math.max(110, Math.min(Math.round(visibleH - 48), Math.round(visibleH * 0.78)));
        const maxHStr = `${maxH}px`;
        if (ta.style.maxHeight !== maxHStr) ta.style.maxHeight = maxHStr;
        // #chat 底部补足被键盘遮挡的留白，保证尾楼也能滚到键盘上方（不被键盘遮住且可继续上滑）
        const padPx = Math.max(0, Math.round(chatRect.bottom - safeBottom) + 28);
        currentEditKbPadPx = padPx;
        setKbChatPad(padPx);
        revealEditAboveKb(ta, lastEditKbTopLayout);
    };

    const clearVisualSheldOverrides = (sheldEl) => {
        if (!sheldEl) return;
        if (lastVisualHeightOverride !== 0 || sheldEl.style.height || sheldEl.style.maxHeight) {
            lastVisualHeightOverride = 0;
            sheldEl.style.removeProperty('height');
            sheldEl.style.removeProperty('max-height');
        }
        if (lastVisualTopOffset !== 0 || sheldEl.style.top) {
            lastVisualTopOffset = 0;
            sheldEl.style.removeProperty('top');
        }
        if (sheldEl.style.bottom) sheldEl.style.removeProperty('bottom');
    };

    // 分离式 GPU 输入框架构：移动端通过 interactive-widget=resizes-visual 保持网页总高度纹丝不动（0 重排），
    // 仅使用 GPU transform: translate3d 独立升降 #form_sheld，并在稳态后轻补 #chat 底部占位方便用户滑动查看尾楼
    const syncViewportMetrics = () => {
        if (docHeightRaf) {
            cancelAnimationFrame(docHeightRaf);
            docHeightRaf = 0;
        }
        if (!settings.enabled || !settings.imeGuard) {
            clearEditKeyboardOverrides();
            stopBodyPanLoop();
            setBodyPanComp(0);
            setKbChatPad(0);
            return;
        }

        const doc = document.documentElement;
        const curW = window.innerWidth || 0;
        const winH = Math.round(window.innerHeight || 0);
        const vv = window.visualViewport;
        const currentH = Math.round(vv ? vv.height : winH);
        const vvTop = Math.round(vv ? (vv.offsetTop || 0) : 0);
        const isMobileWidth = curW > 0 && curW <= 1000;
        syncViewportMetaMode(isMobileWidth);

        if (curW !== lastWidth) {
            lastWidth = curW;
            baselineHeight = Math.max(currentH, winH);
            wasKbOpen = false;
            otherKbDismissed = false;
            refreshStaticInsets();
        } else {
            const maxCur = Math.max(currentH, winH);
            if (maxCur > baselineHeight) {
                baselineHeight = maxCur;
            } else if (
                !wasKbOpen
                && currentH >= baselineHeight - 96
                && currentH >= winH - 16
                && document.activeElement !== textarea
                && !isNonMainTextInput(document.activeElement)
                && !iframeKeyboardOpen
            ) {
                // 仅允许小幅地址栏伸缩微调 baselineHeight，绝不被 200px+ 软键盘高度污染
                baselineHeight = currentH;
            }
        }

        const isMainFocused = document.activeElement === textarea;
        if (!isMainFocused) {
            releaseMainTextareaLock();
        }

        const visualBottomGap = Math.max(0, Math.round(winH - (currentH + vvTop)));
        // overlaysContent 模式：键盘顶边由 VirtualKeyboard API 直接给出（布局视口坐标），visualViewport 不变
        const vkRect = getVkOverlayRect();
        const vkOpen = !!(vkRect && vkRect.h > KB_OPEN_THRESHOLD && vkRect.top > 0);
        const vkTopPx = vkOpen ? vkRect.top : 0;
        // 若 visualViewport 已贴合视口底边（gap <= 24px），说明软键盘必定已收起，顺便校准被地址栏伸缩污染的 baselineHeight
        if (visualBottomGap <= 24 && currentH > 0 && winH > 0 && Math.abs(currentH - winH) <= 24) {
            baselineHeight = Math.max(currentH, winH);
        }
        const refH = Math.max(baselineHeight, winH);
        // 注意：Chrome 展开键盘后会自动把 visualViewport 向下平移（vvTop 最大可达 winH - currentH），
        // 此时 visualBottomGap = winH - (currentH + vvTop) 会变成 0，不能再要求 gap > 24 才算键盘展开，
        // 否则会被误判成“键盘刚收起”而触发 blur，表现为点输入框后输入法弹出又立刻自动收起。
        const isKbOpenNow = vkOpen || (currentH > 0 && (
            visualBottomGap > 90
            || (refH > 0 && currentH < refH - KB_OPEN_THRESHOLD)
        ));
        const kbJustOpened = isKbOpenNow && !wasKbOpen;
        const kbJustClosed = !isKbOpenNow && wasKbOpen;
        wasKbOpen = isKbOpenNow;
        // 记录“键盘稳定关闭状态”的 innerHeight 作为预抬升缓存的界面上下文指纹：
        // 键盘收起后 Chrome 底边栏可能延迟恢复，故只在键盘关闭满 500ms 后才采样，避免采到过渡帧的高度
        if (!isKbOpenNow && winH > 0 && (Date.now() - kbClosedAt) > 500) {
            // overlaysContent 键盘展开瞬间 Chrome 会隐藏底栏使 innerHeight 变大（如 640→696），不能把它当成新的关闭上下文
            const vkBusy = vkOverlayOn && lastClosedWinH > 0 && winH > lastClosedWinH
                && ((vkRect && vkRect.h > 0) || document.activeElement === textarea);
            if (!vkBusy) lastClosedWinH = winH;
        }

        if (kbJustOpened) {
            otherKbDismissed = false;
            const ae = document.activeElement;
            if (isNonMainTextInput(ae) || isVisibleNonMainIframe(ae)) {
                clearOtherInputPending();
                if (isVisibleNonMainIframe(ae)) iframeKeyboardOpen = true;
            }
        } else if (kbJustClosed) {
            // 软键盘收起瞬间：立即释放隐藏锁，并在主输入框仍保留假焦点时主动 blur，避免下次点击不触发 focusin
            kbClosedAt = Date.now();
            clearOtherInputPending();
            iframeKeyboardOpen = false;
            otherKbDismissed = true;
            setRootFlag('stNsOtherFocus', false);
            if (document.activeElement === textarea) {
                try { textarea.blur(); } catch { /* ignore */ }
            }
        }

        reconcileOtherFocus();
        setRootFlag('stNsKbOpen', isKbOpenNow);

        // 彻底解除任何旧的行内 #sheld 高度覆盖，保证网页主体在键盘升降期间 0 重排
        const sheldElNow = getSheldEl();
        clearVisualSheldOverrides(sheldElNow);
        if (sheldElNow && isKbOpenNow && vkOpen && isMobileWidth) {
            const lockH = computeSheldLockH(sheldElNow);
            if (lockH > 0) {
                sheldElNow.style.setProperty('height', `${lockH}px`, 'important');
                sheldElNow.style.setProperty('max-height', `${lockH}px`, 'important');
            }
        }

        if (doc.style.getPropertyValue('--st-ns-vv-h')) {
            doc.style.removeProperty('--st-ns-vv-h');
        }

        if (isMobileWidth && isKbOpenNow && currentH > 0) {
            clearPreLiftState();
            // 抵消 Chrome 键盘展开后的 visualViewport 平移：页面（聊天、顶栏、弹窗）保持不动
            setBodyPanComp(vvTop);
            startBodyPanLoop();
            if (!minKbVvHeight || currentH < minKbVvHeight) {
                minKbVvHeight = currentH;
            }
            const nowTs = Date.now();
            const kbStartingToClose = (minKbVvHeight > 0 && currentH > minKbVvHeight + 16) || nowTs < kbClosingUntil;
            if (minKbVvHeight > 0 && currentH > minKbVvHeight + 16) {
                kbClosingUntil = nowTs + 320;
            }
            // 按上下文校准的抬升：已校准则用“目标 - 当前 vvTop + 固定间隔”，输入框底边距键盘顶边 KB_CAL_GAP（两种界面一致）；
            // 未校准则本次不抬升，等键盘高度/vvTop 稳定后实测一次并写入该上下文的校准值（一次校准，之后直接复用）
            const calCtxWinH = lastClosedWinH || winH;
            const cal = getCachedKbCal(calCtxWinH);
            let liftPx = 0;
            if (kbStartingToClose) {
                clearTimeout(kbCalTimer);
                kbCalTimer = 0;
                lastCalKey = '';
            } else if (vkOpen && vkTopPx > 0) {
                // overlaysContent：键盘不改变/不平移页面，这里按真实键盘顶边抬升输入框：
                // 底部工具栏可见时（当前 innerHeight 仍等于关闭键盘的上下文高度）vk.boundingRect 的底边含被键盘遮住的底栏，
                // 需补回该上下文的 bottomBar；底栏隐藏时（innerHeight 变大）vkTop 已等于真实键盘顶边。
                const formNaturalBottom = getFormNaturalBottom(winH || refH);
                const barOffset = (lastClosedWinH > 0 && winH <= lastClosedWinH)
                    ? (cal ? cal.bottomBar : measureLvhOpenBottomBar(winH || refH)) : 0;
                const realKbTop = vkTopPx + barOffset;
                if (cal) {
                    liftPx = Math.max(0, Math.round(formNaturalBottom - realKbTop + KB_CAL_GAP));
                    if (liftPx > (winH || refH) * 0.75) liftPx = 0;
                    clearTimeout(kbCalTimer);
                    kbCalTimer = 0;
                } else {
                    // 该上下文首次（未校准）：本次不抬升，稳定 360ms 后按真实键盘顶边保存校准值
                    const calKey = `${vkTopPx}:${winH}`;
                    if (calKey !== lastCalKey) {
                        lastCalKey = calKey;
                        clearTimeout(kbCalTimer);
                        kbCalTimer = window.setTimeout(() => {
                            kbCalTimer = 0;
                            if (!wasKbOpen) return;
                            const curWinH = Math.round(window.innerHeight || 0);
                            const off = (lastClosedWinH > 0 && curWinH <= lastClosedWinH)
                                ? measureLvhOpenBottomBar(winH || refH) : 0;
                            const fb = getFormNaturalBottom(winH || refH);
                            const target = Math.round(fb - (vkTopPx + off));
                            saveKbCal(target, off, calCtxWinH);
                        }, 360);
                    }
                }
            } else if (cal) {
                const formNaturalBottom = getFormNaturalBottom(winH || refH);
                const target = formNaturalBottom - currentH - cal.bottomBar;
                liftPx = Math.max(0, Math.round(target + KB_CAL_GAP));
                if (liftPx > (winH || refH) * 0.75) liftPx = 0;
                clearTimeout(kbCalTimer);
                kbCalTimer = 0;
            } else {
                // 首次（未校准）：保持不抬升；等键盘高度与 vvTop 稳定 360ms 后测量底部工具栏并保存校准值
                const calKey = `${currentH}:${vvTop}`;
                if (calKey !== lastCalKey) {
                    lastCalKey = calKey;
                    clearTimeout(kbCalTimer);
                    kbCalTimer = window.setTimeout(() => {
                        kbCalTimer = 0;
                        if (!wasKbOpen) return;
                        const bottomBar = measureLvhOpenBottomBar(winH || refH);
                        const formNaturalBottom = getFormNaturalBottom(winH || refH);
                        const target = Math.round(formNaturalBottom - currentH - bottomBar);
                        saveKbCal(target, bottomBar, calCtxWinH);
                    }, 360);
                }
            }
            const activeEditTa = getActiveEditTextarea();
            if (activeEditTa) {
                // 编辑楼层：键盘避让走 #chat 内部滚动 + 底部留白，不抬升底部主输入框
                const kbTopLayout = computeKbTopLayout(winH || refH, currentH, vvTop, vkRect, vkOpen);
                applyEditKeyboardAvoidance(activeEditTa, kbTopLayout);
                setImeLift(0);
            } else {
                if (trackedEditTa) clearEditKeyboardOverrides();
                if (liftPx > 0 && (isMainFocused || document.activeElement === textarea)) {
                    setImeLift(liftPx);
                } else {
                    setImeLift(0);
                    if (kbStartingToClose) setKbChatPad(0);
                }
            }
            lastVvHeight = currentH;
            if (isMobileWidth && (window.scrollY || window.scrollX || doc.scrollTop)) {
                try { window.scrollTo(0, 0); } catch { /* ignore */ }
            }
        } else {
            clearEditKeyboardOverrides();
            minKbVvHeight = 0;
            kbClosingUntil = 0;
            clearTimeout(kbCalTimer);
            kbCalTimer = 0;
            lastCalKey = '';
            if (isMobileWidth && vvTop > 0) {
                setBodyPanComp(vvTop);
                startBodyPanLoop();
            } else {
                stopBodyPanLoop();
                setBodyPanComp(0);
            }
            if (kbJustClosed || !isMainFocused || Date.now() >= preLiftActiveUntil) {
                clearPreLiftState();
                setImeLift(0);
                setKbChatPad(0);
            }
            if (lastVvHeight !== 0) {
                lastVvHeight = 0;
                if (isMobileWidth && (window.scrollY || window.scrollX || doc.scrollTop)) {
                    try { window.scrollTo(0, 0); } catch { /* ignore */ }
                }
            }
        }

        // 仅当焦点在酒馆主输入框时锁定最大高度避免 dvh 抖动（写在 textarea 自身，避免整页重算）
        if (isMainFocused && currentH > 0) {
            const maxH = Math.max(84, Math.min(220, Math.round(currentH * 0.34)));
            const nextMaxH = `${maxH}px`;
            if (textarea.style.getPropertyValue('--st-ns-textarea-max-h') !== nextMaxH) {
                textarea.style.setProperty('--st-ns-textarea-max-h', nextMaxH);
            }
            if (doc.style.getPropertyValue('--st-ns-textarea-max-h')) {
                doc.style.removeProperty('--st-ns-textarea-max-h');
            }
        }

        // 键盘稳态后再异步给 #chat 底部垫片留白（供用户自主上滑查看被遮住的尾楼），不重排全页 --doc-height
        clearTimeout(docHeightSettleTimer);
        docHeightSettleTimer = window.setTimeout(() => {
            if (!wasKbOpen) {
                commitDocHeight(winH || currentH);
                setKbChatPad(0);
            } else if (isMobileWidth) {
                if (getActiveEditTextarea()) {
                    setKbChatPad(currentEditKbPadPx);
                } else {
                    const padLift = Math.max(0, lastImeLiftPx);
                    setKbChatPad(padLift > 0 ? padLift : 0);
                }
            }
        }, 200);
    };

    const scheduleViewportSync = () => {
        if (docHeightRaf) return;
        docHeightRaf = requestAnimationFrame(syncViewportMetrics);
    };

    const onPointerDownCapture = (ev) => {
        if (!settings.enabled || !settings.imeGuard) return;
        const target = ev.target;
        if (!(target instanceof Element)) return;

        // 1. 点击主输入区/发送栏：仅记录真实点击手势与恢复状态标志，不在 pointerdown 移走输入框，避免 pointerup/click 落空打断点击与焦点
        if (isMainInputNode(target)) {
            if (target === textarea || target.closest('#send_textarea')) {
                lastMainTextareaPointerAt = Date.now();
                lastMainTextareaPointerTouch = isTouchLikePointer(ev);
                lastMainActionPointerAt = 0;
            } else {
                // 点击了发送按钮 (#send_but) 或输入栏其他功能按钮：记录时间戳，防止随后 focusout(relatedTarget=null) 瞬间把输入框撤下来导致 click 落空无法发送
                lastMainTextareaPointerAt = 0;
                lastMainTextareaPointerTouch = false;
                lastMainActionPointerAt = Date.now();
            }
            clearOtherInputPending();
            iframeKeyboardOpen = false;
            otherKbDismissed = false;
            setRootFlag('stNsOtherFocus', false);
            requestAnimationFrame(captureChatNearBottom);
            return;
        }
        lastMainTextareaPointerAt = 0;
        lastMainTextareaPointerTouch = false;
        lastMainActionPointerAt = 0;

        // 2. 点击任何非主输入文本控件（即便上次收起键盘后它仍保持焦点）：在键盘弹起前第 0ms 同步隐藏主输入框
        const editableTarget = target.closest('input, textarea, [contenteditable]');
        if (editableTarget && isNonMainTextInput(editableTarget)) {
            iframeKeyboardOpen = false;
            beginOtherInputPending(false);
            return;
        }

        // 3. 点击非输入区时仅清 pending 标志；真正点击（非滑动）后再释放卡住的 iframe/输入框焦点
        if (!target.closest('label, iframe')) {
            clearOtherInputPending();
        }
    };

    const onClickCapture = (ev) => {
        if (!settings.enabled || !settings.imeGuard) return;
        const target = ev.target;
        if (!(target instanceof Element)) return;
        if (isMainInputNode(target)) {
            clearOtherInputPending();
            iframeKeyboardOpen = false;
            otherKbDismissed = false;
            setRootFlag('stNsOtherFocus', false);
            if (target === textarea || target.closest('#send_textarea')) {
                triggerPreLift();
            }
            return;
        }
        if (target.closest('input, textarea, [contenteditable], label, iframe')) return;
        clearOtherInputPending();
        iframeKeyboardOpen = false;
        otherKbDismissed = false;
        const ae = document.activeElement;
        if (ae && ae !== textarea && ae !== document.body && ae !== document.documentElement) {
            if (ae.tagName === 'IFRAME') {
                try {
                    const doc = ae.contentDocument;
                    if (doc?.activeElement && isNonMainTextInput(doc.activeElement)) {
                        doc.activeElement.blur?.();
                    }
                } catch { /* ignore */ }
                try { ae.blur?.(); } catch { /* ignore */ }
            } else if (isNonMainTextInput(ae) && !ae.closest('#chat .mes')) {
                try { ae.blur?.(); } catch { /* ignore */ }
            }
        }
        setRootFlag('stNsOtherFocus', false);
        scheduleFocusReconcile();
    };

    const onMainFocusIn = () => {
        if (!settings.enabled || !settings.imeGuard) return;
        // 最高优先级：仅在真实用户点击后聚焦时才先用 GPU transform 拉到缓存展开位置，其余非关键读布局延后到 rAF
        clearOtherInputPending();
        iframeKeyboardOpen = false;
        otherKbDismissed = false;
        setRootFlag('stNsOtherFocus', false);
        triggerPreLift();
        markImeAnimating(180);
        requestAnimationFrame(captureChatNearBottom);
        scheduleViewportSync();
    };

    const onMainFocusOut = (ev) => {
        if (!settings.enabled || !settings.imeGuard) return;
        // 若用户刚按下发送栏按钮（如 <div id="send_but">，不可聚焦导致 relatedTarget 为 null），绝不在 focusout 瞬间撤下输入框，保证 click 稳定命中发送
        if ((Date.now() - lastMainActionPointerAt) < 450) {
            return;
        }
        // 最高优先级：失焦瞬间立刻回到收起键盘的缓存基线位置（0px）
        const nextTarget = ev?.relatedTarget;
        if (!isMainInputNode(nextTarget)) {
            clearPreLiftState();
            lastMainTextareaPointerAt = 0;
            lastMainTextareaPointerTouch = false;
            setImeLift(0);
            setKbChatPad(0);
        }
        markImeAnimating(120);
        isComposing = false;
        textarea.style.minHeight = lockedMinHeight || '';
        document.documentElement.style.removeProperty('--st-ns-textarea-max-h');
        scheduleFocusReconcile();
    };

    const onDocFocusIn = (ev) => {
        if (!settings.enabled || !settings.imeGuard) return;
        const target = ev.target;
        if (isMainInputNode(target)) {
            clearOtherInputPending();
            iframeKeyboardOpen = false;
            otherKbDismissed = false;
            setRootFlag('stNsOtherFocus', false);
            return;
        }
        if (isNonMainTextInput(target)) {
            iframeKeyboardOpen = false;
            beginOtherInputPending(false);
            if (target.matches?.('textarea.edit_textarea, textarea.reasoning_edit_textarea') && target.closest?.('#chat')) {
                scheduleViewportSync();
            }
            return;
        }
        if (isVisibleNonMainIframe(target)) {
            const info = getIframeFocusedEditable(target);
            if (info.sameOrigin) {
                if (info.isEditable) {
                    beginOtherInputPending(true);
                } else {
                    clearOtherInputPending();
                    iframeKeyboardOpen = false;
                    scheduleFocusReconcile();
                }
            } else if (isKeyboardCurrentlyOpen()) {
                otherKbDismissed = false;
                iframeKeyboardOpen = true;
                setRootFlag('stNsOtherFocus', true);
            } else {
                scheduleFocusReconcile();
            }
            return;
        }
        scheduleFocusReconcile();
    };

    const onDocFocusOut = () => {
        if (!settings.enabled || !settings.imeGuard) return;
        scheduleFocusReconcile();
        if (document.activeElement !== textarea) {
            releaseMainTextareaLock();
        }
    };

    // 中文/日文等输入法组词期间锁定 minHeight，防止候选词栏变化引起输入框缩小-放大死循环
    const onCompositionStart = () => {
        if (!settings.enabled || !settings.imeGuard) return;
        isComposing = true;
        const h = textarea.offsetHeight;
        if (h > 0) {
            lockedMinHeight = textarea.style.minHeight;
            textarea.style.minHeight = `${h}px`;
        }
    };

    const onCompositionEnd = () => {
        if (!isComposing) return;
        isComposing = false;
        requestAnimationFrame(() => {
            textarea.style.minHeight = lockedMinHeight;
        });
    };

    // 打字状态标记：挂载在 <html> 上，零触发 document.body MutationObserver
    let typingTimer = 0;
    const onInput = () => {
        if (!settings.enabled || !settings.typingOpt) return;
        setRootFlag('stNsTyping', true);
        clearTimeout(typingTimer);
        typingTimer = window.setTimeout(() => {
            setRootFlag('stNsTyping', false);
        }, 260);
    };

    // 编辑楼层输入时（field-sizing 撑高/内容变化）重新确保编辑框仍完整落在键盘上方
    const onDocEditInput = (ev) => {
        if (!settings.enabled || !settings.imeGuard) return;
        const t = ev.target;
        if (!t || t.nodeType !== 1) return;
        if (!t.matches?.('textarea.edit_textarea, textarea.reasoning_edit_textarea')) return;
        if (!t.closest?.('#chat')) return;
        if (!wasKbOpen || !lastEditKbTopLayout) return;
        requestAnimationFrame(() => {
            if (!settings.enabled || !settings.imeGuard || !wasKbOpen || !t.isConnected) return;
            if (document.activeElement !== t) return;
            revealEditAboveKb(t, lastEditKbTopLayout);
        });
    };

    const onVirtualKeyboardGeometry = () => {
        if (!settings.enabled || !settings.imeGuard) return;
        markImeAnimating(180);
        // overlaysContent 模式下键盘出现/收起/候选栏变化不会触发 visualViewport 事件，geometrychange 是唯一信号：
        // 先立刻锁住 #sheld 高度（避免 Chrome 隐藏底栏导致 innerHeight 640→696 时聊天区瞬间变高），再同步抬升
        try {
            const vr = getVkOverlayRect();
            const sheld = getSheldEl();
            if (vr && vr.h > KB_OPEN_THRESHOLD && sheld) {
                const lockH = computeSheldLockH(sheld);
                if (lockH > 0) {
                    sheld.style.setProperty('height', `${lockH}px`, 'important');
                    sheld.style.setProperty('max-height', `${lockH}px`, 'important');
                }
            }
        } catch { /* ignore */ }
        scheduleViewportSync();
        clearTimeout(vvSettleSyncTimer);
        vvSettleSyncTimer = window.setTimeout(() => {
            vvSettleSyncTimer = 0;
            if (settings.enabled && settings.imeGuard) syncViewportMetrics();
        }, 180);
    };

    const onVisualViewportChange = () => {
        if (!settings.enabled || !settings.imeGuard) return;
        markImeAnimating(180);
        // 键盘动画期间每帧可能触发多次 resize/scroll：先立即更新反向平移（避免页面跟着 vvTop 抖动），其余合并到下一帧同步
        {
            const vvNow = window.visualViewport;
            const curWNow = window.innerWidth || 0;
            const topNow = vvNow && curWNow > 0 && curWNow <= 1000 && (vvNow.scale || 1) <= 1.01
                ? Math.round(vvNow.offsetTop || 0) : 0;
            if (topNow > 0) {
                setBodyPanComp(topNow);
                startBodyPanLoop();
            } else if (lastBodyPanY > 0) {
                // 键盘收起时 Chrome 会把 vvTop 归零：必须同一时刻撤掉 body 反向平移，否则页面会向下闪一帧
                setBodyPanComp(0);
            }
        }
        // 键盘动画期间每帧可能触发多次 resize/scroll：合并到下一帧只同步一次，避免重复读写样式/布局
        scheduleViewportSync();
        // 兜底复核：防止部分安卓浏览器在键盘收起动画末帧延迟更新 visualViewport.height 导致输入框未归位
        clearTimeout(vvSettleSyncTimer);
        vvSettleSyncTimer = window.setTimeout(() => {
            vvSettleSyncTimer = 0;
            if (settings.enabled && settings.imeGuard) {
                syncViewportMetrics();
            }
        }, 180);
    };

    const onWindowBlur = () => {
        if (!settings.enabled || !settings.imeGuard) return;
        const ae = document.activeElement;
        if (isVisibleNonMainIframe(ae)) {
            const info = getIframeFocusedEditable(ae);
            if (info.sameOrigin && info.isEditable) {
                beginOtherInputPending(true);
            }
        }
    };

    document.addEventListener('pointerdown', onPointerDownCapture, { capture: true, passive: true });
    document.addEventListener('click', onClickCapture, { capture: true, passive: true });
    textarea.addEventListener('focusin', onMainFocusIn, { passive: true });
    textarea.addEventListener('focusout', onMainFocusOut, { passive: true });
    textarea.addEventListener('compositionstart', onCompositionStart, { passive: true });
    textarea.addEventListener('compositionend', onCompositionEnd, { passive: true });
    textarea.addEventListener('input', onInput, { passive: true });
    document.addEventListener('focusin', onDocFocusIn, { capture: true, passive: true });
    document.addEventListener('focusout', onDocFocusOut, { capture: true, passive: true });
    document.addEventListener('input', onDocEditInput, { capture: true, passive: true });
    window.addEventListener('focus', scheduleFocusReconcile, { passive: true });
    window.addEventListener('blur', onWindowBlur, { passive: true });

    if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', onVisualViewportChange, { passive: true });
        window.visualViewport.addEventListener('scroll', onVisualViewportChange, { passive: true });
    }
    window.addEventListener('resize', onVisualViewportChange, { passive: true });

    // 启用 VirtualKeyboard overlaysContent：键盘只覆盖不改变视口/不平移页面，由本扩展直接按键盘顶边抬升输入框
    try {
        const vk = navigator.virtualKeyboard;
        if ((window.innerWidth || 0) <= 1000 && vk && 'overlaysContent' in vk) {
            vk.overlaysContent = true;
            vkOverlayOn = true;
            vk.addEventListener('geometrychange', onVirtualKeyboardGeometry);
        }
    } catch {
        vkOverlayOn = false;
    }

    // 初始化一次稳定高度变量与 resizes-visual 分离模式
    syncViewportMetaMode((window.innerWidth || 0) <= 1000);
    scheduleViewportSync();

    return () => {
        clearPreLiftState();
        clearTimeout(vvSettleSyncTimer);
        vvSettleSyncTimer = 0;
        syncViewportMetaMode(false);
        try {
            const vk = navigator.virtualKeyboard;
            if (vk && vkOverlayOn) {
                vk.removeEventListener('geometrychange', onVirtualKeyboardGeometry);
                vk.overlaysContent = false;
            }
        } catch { /* ignore */ }
        vkOverlayOn = false;
        clearEditKeyboardOverrides();
        setImeLift(0);
        setKbChatPad(0);
        stopBodyPanLoop();
        setBodyPanComp(0);
        eventSource.removeListener('message_iframe_render_ended', onIframeRendered);
        eventSource.removeListener(event_types.APP_READY, onIframeRendered);
        while (iframeCleanups.length) {
            const fn = iframeCleanups.pop();
            try { fn?.(); } catch { /* ignore */ }
        }
        document.removeEventListener('pointerdown', onPointerDownCapture, { capture: true });
        document.removeEventListener('click', onClickCapture, { capture: true });
        textarea.removeEventListener('focusin', onMainFocusIn);
        textarea.removeEventListener('focusout', onMainFocusOut);
        textarea.removeEventListener('compositionstart', onCompositionStart);
        textarea.removeEventListener('compositionend', onCompositionEnd);
        textarea.removeEventListener('input', onInput);
        document.removeEventListener('focusin', onDocFocusIn, { capture: true });
        document.removeEventListener('focusout', onDocFocusOut, { capture: true });
        document.removeEventListener('input', onDocEditInput, { capture: true });
        window.removeEventListener('focus', scheduleFocusReconcile);
        window.removeEventListener('blur', onWindowBlur);
        if (window.visualViewport) {
            window.visualViewport.removeEventListener('resize', onVisualViewportChange);
            window.visualViewport.removeEventListener('scroll', onVisualViewportChange);
        }
        window.removeEventListener('resize', onVisualViewportChange);
        if (docHeightRaf) cancelAnimationFrame(docHeightRaf);
        if (focusReconcileRaf) cancelAnimationFrame(focusReconcileRaf);
        clearTimeout(typingTimer);
        clearTimeout(imeAnimTimer);
        clearTimeout(docHeightSettleTimer);
        clearTimeout(otherInputPendingTimer);
        clearTimeout(kbCalTimer);
        kbCalTimer = 0;
        setRootFlag('stNsImeAnim', false);
        setRootFlag('stNsKbOpen', false);
        setRootFlag('stNsOtherFocus', false);
        document.documentElement.style.removeProperty('--st-ns-vv-h');
        document.documentElement.style.removeProperty('--st-ns-textarea-max-h');
        document.documentElement.style.removeProperty('--st-ns-ime-lift');
        getFormSheldEl()?.style.removeProperty('--st-ns-ime-lift');
        textarea.style.removeProperty('--st-ns-textarea-max-h');
        clearVisualSheldOverrides(getSheldEl());
        textarea.style.minHeight = '';
    };
}

/**
 * 安装聊天列表滚动优化：使用 passive 监听，在滑动期间关闭重元素命中测试与模糊合成
 */
function installScrollOptimizer() {
    const chatEl = document.getElementById('chat');
    if (!chatEl) return () => {};

    let scrollTimer = 0;
    let isUserTouchingChat = false;
    let anchorMesEl = null;
    let lockedMesId = '';
    let anchorRelTop = 0;
    let selfAdjustingScroll = false;
    let ignoreSelfScrollUntil = 0;
    let anchorRaf = 0;
    let scanHeightTimer = 0;
    let observedResizeList = [];

    const findAnchorAtViewport = () => {
        const rect = chatEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        const formRect = document.getElementById('form_sheld')?.getBoundingClientRect();
        const visibleBottom = (formRect && formRect.top > rect.top + 40)
            ? Math.min(rect.bottom, formRect.top)
            : rect.bottom;
        const midX = rect.left + rect.width * 0.5;
        // 优先取视角末尾可见楼层（避开底部输入栏遮挡，如 631 楼），未命中再退回视口中上区域
        const probeYs = [
            Math.max(rect.top + 8, visibleBottom - 24),
            Math.max(rect.top + 8, visibleBottom - 64),
            rect.top + (visibleBottom - rect.top) * 0.5,
        ];
        for (const y of probeYs) {
            const hit = document.elementFromPoint(midX, y);
            const mes = hit?.closest?.('#chat > .mes') || null;
            if (mes) return mes;
        }
        return null;
    };

    const anchorRo = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
        scheduleAnchorCompensate();
    }) : null;

    const refreshObservedNeighbors = (centerEl) => {
        if (!anchorRo) return;
        for (const el of observedResizeList) {
            try { anchorRo.unobserve(el); } catch { /* ignore */ }
        }
        observedResizeList = [];
        if (!centerEl || !centerEl.isConnected) return;
        // 仅观察基准楼层及上方最多 10 条、下方 2 条邻居，避免全量监听导致卡顿
        observedResizeList.push(centerEl);
        let prev = centerEl.previousElementSibling;
        for (let i = 0; i < 10 && prev; i++) {
            if (prev.classList?.contains('mes')) observedResizeList.push(prev);
            prev = prev.previousElementSibling;
        }
        let next = centerEl.nextElementSibling;
        for (let i = 0; i < 2 && next; i++) {
            if (next.classList?.contains('mes')) observedResizeList.push(next);
            next = next.nextElementSibling;
        }
        for (const el of observedResizeList) {
            try { anchorRo.observe(el); } catch { /* ignore */ }
        }
    };

    const captureViewportAnchor = () => {
        if (!chatEl) return;
        const curTop = chatEl.scrollTop || 0;
        if ((chatEl.scrollHeight - curTop - chatEl.clientHeight) < 28) {
            anchorMesEl = null;
            lockedMesId = '';
            refreshObservedNeighbors(null);
            return;
        }
        const best = findAnchorAtViewport();
        // 尾楼（正在生成/重新生成/滑动切换的那一楼）交给酒馆自己管理，不做锚定，避免重新生成后视角被钉在旧位置
        if (best && !best.classList.contains('last_mes') && best.nextElementSibling) {
            const rect = chatEl.getBoundingClientRect();
            anchorMesEl = best;
            lockedMesId = best.getAttribute('mesid') || '';
            anchorRelTop = best.getBoundingClientRect().top - rect.top;
            refreshObservedNeighbors(best);
        }
    };

    const compensateAnchorShift = () => {
        if (!settings.enabled || selfAdjustingScroll || isUserTouchingChat) return;
        const ds = document.documentElement.dataset;
        if (ds.stNsScrolling === '1' || ds.stNsImeAnim === '1' || ds.stNsKbOpen === '1') return;
        if (document.body.classList.contains('st-ns-sending')) return;
        if (chatEl.querySelector('.edit_textarea, .reasoning_edit_textarea')) return;

        let targetMes = anchorMesEl && anchorMesEl.isConnected ? anchorMesEl : null;
        if (!targetMes && lockedMesId) {
            targetMes = chatEl.querySelector(`:scope > .mes[mesid="${lockedMesId}"]`);
            if (targetMes) anchorMesEl = targetMes;
        }
        if (!targetMes) return;
        if (targetMes.classList.contains('last_mes') || !targetMes.nextElementSibling) return;

        const rect = chatEl.getBoundingClientRect();
        const newRelTop = targetMes.getBoundingClientRect().top - rect.top;
        const diff = newRelTop - anchorRelTop;
        if (Math.abs(diff) > 1 && Math.abs(diff) < 60000) {
            selfAdjustingScroll = true;
            ignoreSelfScrollUntil = performance.now() + 90;
            chatEl.scrollTop = Math.max(0, (chatEl.scrollTop || 0) + diff);
            anchorRelTop = targetMes.getBoundingClientRect().top - rect.top;
            requestAnimationFrame(() => { selfAdjustingScroll = false; });
        }
    };

    const scheduleAnchorCompensate = () => {
        if (anchorRaf || (!anchorMesEl && !lockedMesId)) return;
        anchorRaf = requestAnimationFrame(() => {
            anchorRaf = 0;
            compensateAnchorShift();
        });
    };

    // 仅监听直接子楼层增删（subtree: false），绝不监听属性/子树变化
    const anchorMo = typeof MutationObserver === 'function' ? new MutationObserver((mutations) => {
        for (const m of mutations) {
            if (m.addedNodes.length > 0 || m.removedNodes.length > 0) {
                if (anchorMesEl || lockedMesId) scheduleAnchorCompensate();
                // 新插入的楼层（回填/自动加载）也需要尽快纳入高度测量，测量后才会启用离屏虚拟化
                clearTimeout(scanHeightTimer);
                scanHeightTimer = window.setTimeout(() => scanMesForHeight(), 120);
                break;
            }
        }
    }) : null;
    if (anchorMo) {
        anchorMo.observe(chatEl, { childList: true, subtree: false });
    }

    // 记忆已渲染 .mes 的真实高度到 contain-intrinsic-size（直接读取 IO 自带几何信息，零额外重排）
    // 仅对“已被真实测量过”的楼层打上 data-st-ns-cv="1" 后才启用 content-visibility:hidden，
    // 这样离屏跳过时使用的就是真实高度，滚回视野不会突然撑开导致尾楼被推走。
    // 这里必须用 hidden + IO 双向切换，不能用 content-visibility:auto：
    // auto 在输入框聚焦/键盘展开时会触发 Chrome 邻近度重算的同步连锁布局（实测 22 次 × ~100ms = 2.3s+），
    // 是键盘展开/收起卡顿的主因；hidden 由本回调在进入 rootMargin 时解除、离开时重新锁定，开销固定且无连锁重排。
    const measuredBoxH = new WeakMap();
    let cachedSkelPadV = null;
    let cachedMesPadV = null;
    const getPadV = (el, isSkel) => {
        if (isSkel && cachedSkelPadV !== null) return cachedSkelPadV;
        if (!isSkel && cachedMesPadV !== null) return cachedMesPadV;
        let padV = 0;
        try {
            const cs = getComputedStyle(el);
            padV = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
            if (isSkel) padV += (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
        } catch { /* ignore */ }
        if (isSkel) cachedSkelPadV = padV;
        else cachedMesPadV = padV;
        return padV;
    };
    const mesHeightIo = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
        // 严格读写分离：Phase 1 只读（boundingClientRect + 缓存样式），Phase 2 批量写入，彻底避免 2000+ 节点循环内强制同步回流
        const writes = [];
        for (const entry of entries) {
            const el = entry.target;
            if (!el || el.classList?.contains('last_mes')) continue;
            const h = Math.round(entry.boundingClientRect?.height || 0);
            if (h <= 40) continue;
            const locked = el.dataset.stNsCv === '1';
            const prevH = measuredBoxH.get(el);
            const needSize = prevH !== h || !el.style.containIntrinsicSize;
            let wantSize = '';
            if (needSize) {
                const isSkel = Boolean(el.classList?.contains('st-ns-floor-skel'));
                const padV = getPadV(el, isSkel);
                const contentH = Math.max(1, Math.round(h - padV));
                wantSize = `${contentH}px`;
            }
            const nextLock = entry.isIntersecting ? (locked ? false : null) : (!locked ? true : null);
            if (needSize || nextLock !== null) {
                writes.push({ el, h, needSize, wantSize, nextLock });
            }
        }
        if (writes.length === 0) return;
        let toggled = false;
        for (const w of writes) {
            if (w.needSize) {
                measuredBoxH.set(w.el, w.h);
                if (w.el.style.containIntrinsicSize !== w.wantSize) {
                    w.el.style.setProperty('contain-intrinsic-size', w.wantSize);
                }
            }
            if (w.nextLock === true) {
                w.el.dataset.stNsCv = '1';
                toggled = true;
            } else if (w.nextLock === false) {
                delete w.el.dataset.stNsCv;
                toggled = true;
            }
        }
        // 解锁/锁定会让可见区高度发生微小变化，浏览器原生滚动锚定会随之修正 scrollTop 并派发 scroll 事件；
        // 这些不是用户滚动，若被当成用户滚动会重置 idleFor / 置 stNsScrolling=1，把 Tier 2 升级拖后数秒。
        if (toggled && !isUserTouchingChat && document.documentElement?.dataset?.stNsScrolling !== '1') {
            ignoreSelfScrollUntil = performance.now() + 160;
        }
    }, { root: chatEl, rootMargin: '1200px 0px' }) : null;
    const observedMesSet = new WeakSet();
    const scanMesForHeight = () => {
        if (!mesHeightIo) return;
        // 占位节点（预览期 + tiered）同样纳入离屏虚拟化：1650+ 个占位全量参与布局/绘制会让每次升级卡 3s+
        const list = chatEl.querySelectorAll(':scope > .mes:not(.last_mes), :scope > .st-ns-floor-skel');
        for (const m of list) {
            if (!observedMesSet.has(m)) {
                observedMesSet.add(m);
                mesHeightIo.observe(m);
            }
        }
    };
    scanMesForHeight();

    const clearCurrentAnchor = () => {
        anchorMesEl = null;
        lockedMesId = '';
        if (anchorRaf) {
            cancelAnimationFrame(anchorRaf);
            anchorRaf = 0;
        }
        refreshObservedNeighbors(null);
    };

    const onChatTouchStart = () => {
        isUserTouchingChat = true;
        clearCurrentAnchor();
    };
    const onChatTouchEnd = () => {
        isUserTouchingChat = false;
    };
    // 重新生成 / 滑动切换 / 删除楼层 / 开始生成：酒馆会重建尾楼并自行滚到底，立即释放锚点防止把视角钉在旧位置
    for (const evName of ['GENERATION_STARTED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_SENT', 'CHAT_CHANGED']) {
        try { if (event_types[evName]) eventSource.on(event_types[evName], () => clearCurrentAnchor()); } catch { /* ignore */ }
    }

    const onScroll = () => {
        if (!settings.enabled || selfAdjustingScroll || performance.now() < ignoreSelfScrollUntil) return;
        // 滑动与惯性滚动期间立即释放旧锚点，绝不把用户滑上去的视角拉回旧楼层
        if (anchorMesEl || lockedMesId) clearCurrentAnchor();
        setRootFlag('stNsScrolling', true);
        clearTimeout(scrollTimer);
        scrollTimer = window.setTimeout(() => {
            setRootFlag('stNsScrolling', false);
            captureViewportAnchor();
            scanMesForHeight();
        }, 160);
    };

    globalThis.__stNsGetAnchorForLoad = () => {
        let el = (anchorMesEl && anchorMesEl.isConnected) ? anchorMesEl : (findAnchorNodeAtViewport() || findAnchorAtViewport());
        if (!el) return null;
        return { el, beforeTop: el.getBoundingClientRect().top };
    };
    globalThis.__stNsApplyAnchorAfterLoad = (snap) => {
        if (!snap?.el || !snap.el.isConnected) return;
        const afterTop = snap.el.getBoundingClientRect().top;
        const diff = afterTop - snap.beforeTop;
        if (Math.abs(diff) > 1 && Math.abs(diff) < 200000) {
            selfAdjustingScroll = true;
            ignoreSelfScrollUntil = performance.now() + 90;
            chatEl.scrollTop = Math.max(0, (chatEl.scrollTop || 0) + diff);
            requestAnimationFrame(() => { selfAdjustingScroll = false; });
        }
        const rect = chatEl.getBoundingClientRect();
        anchorMesEl = snap.el;
        lockedMesId = snap.el.getAttribute('mesid') || '';
        anchorRelTop = snap.el.getBoundingClientRect().top - rect.top;
        refreshObservedNeighbors(snap.el);
    };

    // v0.7 统一锚点原语 __stNsAnchor：占位铺设 / Tier 升级 / 预览替换 / 回填全部走同一套 capture → restore
    // 不依赖 anchorRo 的邻居窗口；自身滚动写入复用 selfAdjustingScroll + ignoreSelfScrollUntil，避免误触发 stNsScrolling
    const findAnchorNodeAtViewport = () => {
        const rect = chatEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        const topEdge = rect.top + 4;
        const children = chatEl.children;
        if (!children.length) return null;
        // 楼层节点按文档顺序排列、bottom 单调递增：二分查找首个 bottom >= topEdge 的子节点，
        // 避免每次锚点捕获从 0 开始逐楼测矩形（1600+ 楼聊天里每次 Tier 升级都做 O(n) 布局查询）
        let lo = 0;
        let hi = children.length - 1;
        let first = children.length;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (children[mid].getBoundingClientRect().bottom >= topEdge) {
                first = mid;
                hi = mid - 1;
            } else {
                lo = mid + 1;
            }
        }
        for (let i = first; i < children.length; i++) {
            const el = children[i];
            if (!el.classList) continue;
            const isMes = el.classList.contains('mes');
            const isSkel = el.classList.contains('st-ns-floor-skel');
            if (!isMes && !isSkel) continue;
            if (el.classList.contains('last_mes') || el.hasAttribute('data-st-ns-chat-preview')) continue;
            const r = el.getBoundingClientRect();
            if (r.bottom >= topEdge) return el;
        }
        return null;
    };
    const anchorFloorIdOf = (el) => {
        if (!el || !el.classList) return null;
        if (el.classList.contains('st-ns-floor-skel')) {
            const n = Number(el.dataset.stNsMesid);
            return Number.isFinite(n) ? n : null;
        }
        if (el.classList.contains('mes')) {
            const n = Number(el.getAttribute('mesid'));
            return Number.isFinite(n) ? n : null;
        }
        return null;
    };
    const findFloorNodeById = (id) => {
        if (id === null || id === undefined) return null;
        return chatEl.querySelector(`:scope > .mes[mesid="${id}"]:not([data-st-ns-chat-preview="1"]), :scope > .st-ns-floor-skel[data-st-ns-mesid="${id}"]`);
    };
    const captureAnchorSnap = () => {
        const scrollTop = chatEl.scrollTop || 0;
        const scrollHeight = chatEl.scrollHeight;
        const atBottom = (scrollHeight - scrollTop - chatEl.clientHeight) < 28;
        if (atBottom) {
            return { atBottom: true, scrollTop, scrollHeight, el: null, beforeTop: 0 };
        }
        // 统一锚点优先取“视口顶部第一个楼层/占位节点”：scrollOpt 的 anchorMesEl 取的是视口末尾的 .mes，
        // 若顶部占位升级为真 .mes（高度暴涨）而锚在下方 .mes 上，补偿会把视口整体推下去，导致滚到顶后被弹回中间
        const el = findAnchorNodeAtViewport() || ((anchorMesEl && anchorMesEl.isConnected) ? anchorMesEl : null);
        return {
            atBottom: false,
            scrollTop,
            scrollHeight,
            el: el || null,
            anchorId: anchorFloorIdOf(el),
            beforeTop: el ? el.getBoundingClientRect().top : 0,
        };
    };
    const restoreAnchorSnap = (snap) => {
        if (!snap || !chatEl) return;
        let adjusted = false;
        try {
            let pinActive = false;
            try { pinActive = Boolean(globalThis.__stNsTailPinActive?.()); } catch { pinActive = false; }
            if (pinActive) {
                // 尾楼秒开定位钉期间：无论锚点捕获时视口在顶部还是中部，占位铺设/文字预取/升级后都直接贴回尾楼底部，
                // 否则顶部锚点补偿会把用户永久钉在 #0/#1..#10 占位附近
                const target = Math.max(0, chatEl.scrollHeight - chatEl.clientHeight);
                if (Math.abs(target - (chatEl.scrollTop || 0)) > 0.5) {
                    chatEl.scrollTop = target;
                    adjusted = true;
                }
            } else if (snap.atBottom) {
                const target = Math.max(0, chatEl.scrollHeight - chatEl.clientHeight);
                if (Math.abs(target - (chatEl.scrollTop || 0)) > 0.5) {
                    chatEl.scrollTop = target;
                    adjusted = true;
                }
            } else if (snap.el && snap.el.isConnected) {
                const diff = snap.el.getBoundingClientRect().top - snap.beforeTop;
                if (Math.abs(diff) > 0.5 && Math.abs(diff) < 400000) {
                    chatEl.scrollTop = Math.max(0, (chatEl.scrollTop || 0) + diff);
                    adjusted = true;
                }
            } else if (snap.anchorId !== null && snap.anchorId !== undefined) {
                // 锚点占位本身被升级替换成真 .mes 时，旧节点已脱离文档；按楼层号找替换后的节点，保持它的视口位置不变。
                // 不能用 scrollHeight 差值兜底：被替换的正是锚点所在楼层时，高度增长发生在视口内而非视口上方，按差值加 scrollTop 会把视口推走。
                const repl = findFloorNodeById(snap.anchorId);
                if (repl) {
                    const diff = repl.getBoundingClientRect().top - snap.beforeTop;
                    if (Math.abs(diff) > 0.5 && Math.abs(diff) < 400000) {
                        chatEl.scrollTop = Math.max(0, (chatEl.scrollTop || 0) + diff);
                        adjusted = true;
                    }
                } else {
                    const diff = chatEl.scrollHeight - (snap.scrollHeight || 0);
                    if (Math.abs(diff) > 0.5) {
                        chatEl.scrollTop = Math.max(0, (snap.scrollTop || 0) + diff);
                        adjusted = true;
                    }
                }
            } else {
                const diff = chatEl.scrollHeight - (snap.scrollHeight || 0);
                if (Math.abs(diff) > 0.5) {
                    chatEl.scrollTop = Math.max(0, (snap.scrollTop || 0) + diff);
                    adjusted = true;
                }
            }
        } catch { /* ignore */ }
        if (adjusted) {
            // 只有真正改写了 scrollTop 才进入“自身调整”窗口，避免铺设期间窗口无限续期吞掉用户滚动
            selfAdjustingScroll = true;
            ignoreSelfScrollUntil = performance.now() + 160;
            requestAnimationFrame(() => { selfAdjustingScroll = false; });
        }
        // 外部（占位升级/铺设）改了 DOM 高度后，重设 scrollOpt 锚点基准，防止其 ResizeObserver 补偿再按旧基准二次偏移
        if (anchorMesEl && anchorMesEl.isConnected) {
            try {
                const rect = chatEl.getBoundingClientRect();
                anchorRelTop = anchorMesEl.getBoundingClientRect().top - rect.top;
            } catch { /* ignore */ }
        }
    };
    globalThis.__stNsAnchor = {
        __owner: 'scrollOpt',
        capture: captureAnchorSnap,
        restore: restoreAnchorSnap,
        withAnchor: (fn) => {
            const snap = captureAnchorSnap();
            try {
                return fn();
            } finally {
                restoreAnchorSnap(snap);
            }
        },
        isTouching: () => isUserTouchingChat || document.documentElement?.dataset?.stNsScrolling === '1',
        isSelfAdjusting: () => selfAdjustingScroll || performance.now() < ignoreSelfScrollUntil,
        beginManual: () => {
            try { document.documentElement.dataset.stNsAnchorManual = '1'; } catch { /* ignore */ }
        },
        endManual: () => {
            try { delete document.documentElement.dataset.stNsAnchorManual; } catch { /* ignore */ }
        },
    };
    globalThis.__stNsScanMesForHeight = scanMesForHeight;

    const PET_DRAG_SELECTOR = '#izumi-floating-window-v1, #daoyuan-feature-orb, #bp-switch-bubble, .acu-desk-pet-layer';
    let petDragTimer = 0;
    let pausedVideosDuringDrag = [];
    let dragEl = null;
    let dragActive = false;
    let dragStartX = 0;
    let dragStartY = 0;
    let dragLastX = 0;
    let dragLastY = 0;
    let dragPointerId = 1;
    let dragBaseTransform = '';
    let dragBypassProxy = false;

    const endPetDrag = (ev) => {
        if (dragBypassProxy) return;
        clearTimeout(petDragTimer);
        const finishedEl = dragEl;
        const wasActive = dragActive;
        const finalX = ev?.clientX ?? ev?.changedTouches?.[0]?.clientX ?? dragLastX;
        const finalY = ev?.clientY ?? ev?.changedTouches?.[0]?.clientY ?? dragLastY;
        const pid = ev?.pointerId ?? dragPointerId;
        const baseTf = dragBaseTransform;

        dragEl = null;
        dragActive = false;
        setRootFlag('stNsDraggingPet', false);

        if (wasActive && finishedEl && finishedEl.isConnected) {
            finishedEl.style.transform = baseTf;
            // 松手时一次性同步最终坐标给原脚本完成落位与持久化
            dragBypassProxy = true;
            try {
                const moveInit = { bubbles: true, cancelable: true, clientX: finalX, clientY: finalY, pointerId: pid, isPrimary: true, buttons: 1 };
                finishedEl.dispatchEvent(new PointerEvent('pointermove', moveInit));
                finishedEl.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: finalX, clientY: finalY, buttons: 1 }));
            } catch { /* ignore */ } finally {
                dragBypassProxy = false;
            }
        }

        if (pausedVideosDuringDrag.length > 0) {
            const list = pausedVideosDuringDrag.splice(0, pausedVideosDuringDrag.length);
            for (const v of list) {
                try {
                    if (v && v.isConnected && v.paused) v.play()?.catch?.(() => {});
                } catch { /* ignore */ }
            }
        }
    };

    const onPetPointerDown = (ev) => {
        if (!settings.enabled || dragBypassProxy) return;
        const target = ev.target;
        const petEl = target && target.nodeType === 1 ? target.closest(PET_DRAG_SELECTOR) : null;
        if (!petEl) return;
        if (dragEl === petEl) return;

        const pt = ev.touches?.[0] || ev;
        dragEl = petEl;
        dragActive = false;
        dragStartX = pt.clientX || 0;
        dragStartY = pt.clientY || 0;
        dragLastX = dragStartX;
        dragLastY = dragStartY;
        dragPointerId = ev.pointerId ?? 1;
        dragBaseTransform = petEl.style.transform || '';

        setRootFlag('stNsDraggingPet', true);
        if (pausedVideosDuringDrag.length === 0) {
            document.querySelectorAll('video').forEach((v) => {
                if (!v.paused) {
                    try {
                        v.pause();
                        pausedVideosDuringDrag.push(v);
                    } catch { /* ignore */ }
                }
            });
        }
        clearTimeout(petDragTimer);
        petDragTimer = window.setTimeout(() => endPetDrag(null), 4000);
    };

    const onPetPointerMoveCapture = (ev) => {
        if (!dragEl || dragBypassProxy) return;
        const pt = ev.touches?.[0] || ev;
        const cx = pt.clientX;
        const cy = pt.clientY;
        if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;

        const dx = cx - dragStartX;
        const dy = cy - dragStartY;
        if (!dragActive) {
            if ((dx * dx + dy * dy) < 16) return;
            dragActive = true;
        }
        dragLastX = cx;
        dragLastY = cy;
        // 屏蔽原脚本每帧重排级 pointermove 回调，仅用 GPU translate3d 0ms 跟手位移
        ev.stopImmediatePropagation();
        dragEl.style.transform = `${dragBaseTransform ? `${dragBaseTransform} ` : ''}translate3d(${Math.round(dx)}px, ${Math.round(dy)}px, 0)`;
    };

    chatEl.addEventListener('scroll', onScroll, { passive: true });
    chatEl.addEventListener('touchstart', onChatTouchStart, { passive: true });
    chatEl.addEventListener('pointerdown', onChatTouchStart, { passive: true });
    chatEl.addEventListener('load', scheduleAnchorCompensate, true);
    window.addEventListener('touchend', onChatTouchEnd, { passive: true });
    window.addEventListener('touchcancel', onChatTouchEnd, { passive: true });
    window.addEventListener('pointerup', onChatTouchEnd, { passive: true });
    window.addEventListener('pointercancel', onChatTouchEnd, { passive: true });
    chatEl.addEventListener('touchmove', onScroll, { passive: true });
    document.addEventListener('pointerdown', onPetPointerDown, { capture: true, passive: true });
    document.addEventListener('touchstart', onPetPointerDown, { capture: true, passive: true });
    window.addEventListener('pointermove', onPetPointerMoveCapture, { capture: true, passive: true });
    window.addEventListener('touchmove', onPetPointerMoveCapture, { capture: true, passive: true });
    window.addEventListener('mousemove', onPetPointerMoveCapture, { capture: true, passive: true });
    window.addEventListener('pointerup', endPetDrag, { capture: true, passive: true });
    window.addEventListener('pointercancel', endPetDrag, { capture: true, passive: true });
    window.addEventListener('touchend', endPetDrag, { capture: true, passive: true });
    window.addEventListener('touchcancel', endPetDrag, { capture: true, passive: true });

    return () => {
        chatEl.removeEventListener('scroll', onScroll);
        chatEl.removeEventListener('touchstart', onChatTouchStart);
        chatEl.removeEventListener('pointerdown', onChatTouchStart);
        chatEl.removeEventListener('load', scheduleAnchorCompensate, true);
        window.removeEventListener('touchend', onChatTouchEnd);
        window.removeEventListener('touchcancel', onChatTouchEnd);
        window.removeEventListener('pointerup', onChatTouchEnd);
        window.removeEventListener('pointercancel', onChatTouchEnd);
        chatEl.removeEventListener('touchmove', onScroll);
        if (anchorMo) anchorMo.disconnect();
        if (anchorRo) anchorRo.disconnect();
        if (mesHeightIo) mesHeightIo.disconnect();
        if (anchorRaf) cancelAnimationFrame(anchorRaf);
        delete globalThis.__stNsGetAnchorForLoad;
        delete globalThis.__stNsApplyAnchorAfterLoad;
        if (globalThis.__stNsAnchor && globalThis.__stNsAnchor.__owner === 'scrollOpt') delete globalThis.__stNsAnchor;
        delete globalThis.__stNsScanMesForHeight;
        document.removeEventListener('pointerdown', onPetPointerDown, { capture: true });
        document.removeEventListener('touchstart', onPetPointerDown, { capture: true });
        window.removeEventListener('pointermove', onPetPointerMoveCapture, { capture: true });
        window.removeEventListener('touchmove', onPetPointerMoveCapture, { capture: true });
        window.removeEventListener('mousemove', onPetPointerMoveCapture, { capture: true });
        window.removeEventListener('pointerup', endPetDrag, { capture: true });
        window.removeEventListener('pointercancel', endPetDrag, { capture: true });
        window.removeEventListener('touchend', endPetDrag, { capture: true });
        window.removeEventListener('touchcancel', endPetDrag, { capture: true });
        clearTimeout(scrollTimer);
        clearTimeout(scanHeightTimer);
        clearTimeout(petDragTimer);
        endPetDrag(null);
        setRootFlag('stNsScrolling', false);
        setRootFlag('stNsDraggingPet', false);
    };
}

/**
 * 大聊天首屏消息数智能限制：
 * 开启“秒开最后一楼”时，首屏仅让原生 printMessages() 渲染最后 2 条消息（瞬开），
 * 随后由 installInstantLastFloor() 在后台按小批次向上无感回填至目标条数。
 */
function applySmartTruncation() {
    if (!settings.enabled || !settings.smartTruncation) return;
    const cap = Math.max(3, Number(settings.smartTruncationCount) || 25);
    const target = settings.instantLastFloor ? 2 : cap;
    if (!power_user.chat_truncation || power_user.chat_truncation > target || settings.instantLastFloor) {
        power_user.chat_truncation = target;
        const slider = document.getElementById('chat_truncation');
        const counter = document.getElementById('chat_truncation_counter');
        if (slider) slider.value = String(cap);
        if (counter) counter.value = String(cap);
    }
}

/**
 * 安装“秒开最后一楼 + 后台向上渐进回填”控制器
 * 页面保持在底部不动，上方历史消息在空闲帧分批插入并自动锚定 scrollTop。
 */
function installInstantLastFloor() {
    let backfillToken = 0;
    let pendingTimer = 0;
    let inFlight = false;
    let stickToBottom = false;
    let stickTimer = 0;
    let lastMesObserver = null;

    const chatEl = document.getElementById('chat');

    const stopSticking = () => {
        stickToBottom = false;
        if (stickTimer) {
            clearTimeout(stickTimer);
            stickTimer = 0;
        }
        if (lastMesObserver) {
            lastMesObserver.disconnect();
            lastMesObserver = null;
        }
    };

    const snapToBottom = () => {
        if (!chatEl || !stickToBottom) return;
        chatEl.scrollTop = chatEl.scrollHeight - chatEl.clientHeight;
    };

    const startStickingToBottom = () => {
        stopSticking();
        if (!chatEl) return;
        stickToBottom = true;
        snapToBottom();

        const abortStickOnGesture = () => {
            stopSticking();
        };
        chatEl.addEventListener('wheel', abortStickOnGesture, { passive: true, once: true });
        chatEl.addEventListener('touchmove', abortStickOnGesture, { passive: true, once: true });
        chatEl.addEventListener('pointerdown', (ev) => {
            if (ev && typeof ev.offsetX === 'number' && chatEl.clientWidth > 0 && ev.offsetX >= chatEl.clientWidth - 22) {
                stopSticking();
            }
        }, { passive: true, once: true });

        // 监听最后两楼在异步注入数据库卡片 / iframe / 图片后的高度撑开，自动贴紧最底部
        if (typeof ResizeObserver === 'function') {
            lastMesObserver = new ResizeObserver(() => {
                if (stickToBottom) {
                    requestAnimationFrame(snapToBottom);
                }
            });
            const lastMes = chatEl.querySelector(':scope > .mes:last-child');
            const prevMes = lastMes?.previousElementSibling;
            if (lastMes) lastMesObserver.observe(lastMes);
            if (prevMes?.classList?.contains('mes')) lastMesObserver.observe(prevMes);
        }

        // 2 秒后自动结束强贴底，避免干扰用户后续浏览
        stickTimer = window.setTimeout(stopSticking, 2000);
    };

    const scheduleStep = (fn, delayMs = 0) => {
        if (delayMs > 0) {
            pendingTimer = window.setTimeout(fn, delayMs);
        } else if (typeof requestIdleCallback === 'function') {
            pendingTimer = requestIdleCallback(fn, { timeout: 220 });
        } else {
            pendingTimer = window.setTimeout(fn, 24);
        }
    };

    const ensureShowMoreBeforeFirstMes = () => {
        if (!chatEl) return null;
        const btn = document.getElementById('show_more_messages');
        const firstMes = chatEl.querySelector(':scope > .mes');
        if (btn && firstMes && (btn.compareDocumentPosition(firstMes) & Node.DOCUMENT_POSITION_PRECEDING)) {
            chatEl.insertBefore(btn, firstMes);
        }
        return btn;
    };

    const runBackfill = async (token) => {
        if (token !== backfillToken) return;
        if (!settings.enabled || !settings.smartTruncation || !settings.instantLastFloor) return;
        // v0.7 分层渲染开启时：不再使用 showMoreMessages 回填，统一由 installTieredRendering 铺占位 + 升级
        if (stNsTieredEnabled()) return;

        const showMoreBtn = ensureShowMoreBeforeFirstMes();
        if (!chatEl || !showMoreBtn) return;

        const targetTotal = Math.max(2, Number(settings.smartTruncationCount) || 25);
        const currentCount = chatEl.querySelectorAll(':scope > .mes').length;
        if (currentCount >= targetTotal) return;

        // 若正在全量同步、用户刚滚动/点击过、正在打字、打开了主抽屉或操作数据库/仪表盘，主动让出主线程
        const acuEl = document.getElementById('acu-app-v2');
        const acuDataEl = document.getElementById('acu-data-area');
        const acuDataOpen = acuDataEl
            && acuDataEl.offsetParent !== null
            && getComputedStyle(acuDataEl).visibility !== 'hidden'
            && acuDataEl.clientHeight > 20;
        const acuOpen = (acuEl && acuEl.offsetParent !== null) || acuDataOpen;
        const hasOpenDrawer = document.documentElement?.dataset?.stNsDrawerOpen === '1'
            || document.documentElement?.dataset?.stNsDrawerBusy === '1'
            || !!document.querySelector('#top-settings-holder > .drawer > .drawer-content.openDrawer');
        const needScrollableBoot = currentCount <= 2 || chatEl.scrollHeight <= chatEl.clientHeight + 60;
        if (pendingFullLoad
            || (!needScrollableBoot && globalThis.__stNsChatSyncing)
            || isStGenerationActive()
            || document.documentElement?.dataset?.stNsImeAnim === '1'
            || (performance.now() - lastScrollAt < 650)
            || (performance.now() - lastPointerAt < 1800)
            || isUserTyping()
            || isUserScrolling()
            || hasOpenDrawer
            || acuOpen) {
            scheduleStep(() => runBackfill(token), needScrollableBoot ? 300 : 800);
            return;
        }

        if (inFlight) return;
        inFlight = true;

        try {
            const chunk = needScrollableBoot ? 4 : 1;

            const prevScrollHeight = chatEl.scrollHeight;
            const prevScrollTop = chatEl.scrollTop;
            const wasAtBottom = stickToBottom || (prevScrollHeight - prevScrollTop - chatEl.clientHeight) <= 16;
            const anchorSnap = wasAtBottom ? null : globalThis.__stNsGetAnchorForLoad?.();

            await showMoreMessages(chunk);

            // 若期间切换了聊天，不再操作旧视图
            if (token !== backfillToken) return;

            // 严格锚定楼层线，让用户视野保持“页面不动”
            if (wasAtBottom) {
                chatEl.scrollTop = chatEl.scrollHeight - chatEl.clientHeight;
            } else if (anchorSnap) {
                globalThis.__stNsApplyAnchorAfterLoad?.(anchorSnap);
            } else {
                chatEl.scrollTop = prevScrollTop + (chatEl.scrollHeight - prevScrollHeight);
            }
        } catch (err) {
            console.debug('[st-native-smooth] upward backfill error', err);
            return;
        } finally {
            inFlight = false;
        }

        if (token === backfillToken && document.getElementById('show_more_messages')) {
            const isLargeChat = Array.isArray(chat) && chat.length > 100;
            scheduleStep(() => runBackfill(token), isLargeChat ? 1500 : 600);
        }
    };

    const onChatChanged = () => {
        backfillToken++;
        if (pendingTimer) {
            clearTimeout(pendingTimer);
            if (typeof cancelIdleCallback === 'function') {
                try { cancelIdleCallback(pendingTimer); } catch { /* ignore */ }
            }
            pendingTimer = 0;
        }
        applySmartTruncation();
        startStickingToBottom();
        if (stNsTieredEnabled()) return;
        if (!settings.enabled || !settings.smartTruncation || !settings.instantLastFloor) return;
        const token = backfillToken;
        // 首屏稳定后尽快开始向上补齐，避免仅剩 2 楼时无法上滑
        scheduleStep(() => runBackfill(token), 350);
    };

    let autoLoadInFlight = false;
    let lastAutoLoadAt = 0;
    let lastScrollAt = 0;
    let lastPointerAt = 0;
    let autoLoadCheckRaf = 0;
    const onPointerMark = () => {
        lastPointerAt = performance.now();
        globalThis.__stNsLastPointerAt = lastPointerAt;
    };
    const onChatScrollMark = () => {
        lastScrollAt = performance.now();
        if (stNsTieredEnabled()) return;
        if (!settings.enabled || !settings.autoLoadOnScroll || autoLoadCheckRaf || autoLoadInFlight || inFlight || pendingFullLoad) {
            return;
        }
        autoLoadCheckRaf = requestAnimationFrame(() => {
            autoLoadCheckRaf = 0;
            maybeAutoLoadOlder();
        });
    };

    // 向上滑动接近顶部时自动无感加载历史消息（rAF 合并，先判 scrollTop 再读 scrollHeight，避免滚动中强制回流）
    let swipeGuardUntil = 0;
    let swipeWasNearBottom = false;
    let swipeAnchorMesId = null;
    let swipeAnchorOffset = 0;
    let swipeEndTimer = 0;
    let sendGuardUntil = 0;
    let sendEndTimer = 0;
    let sendScrollTimers = [];
    let sendUserScrolled = false;

    const clearSwipeGuardClass = () => {
        clearTimeout(swipeEndTimer);
        swipeEndTimer = 0;
        document.body.classList.remove('st-ns-swiping');
    };

    const clearSendGuardClass = () => {
        clearTimeout(sendEndTimer);
        sendEndTimer = 0;
        for (const tid of sendScrollTimers) clearTimeout(tid);
        sendScrollTimers = [];
        document.body.classList.remove('st-ns-sending');
    };

    const onSendScrollGuard = () => {
        if (!chatEl) return;
        const distFromBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight;
        const shouldPinBottom = distFromBottom < 420 || Boolean(power_user?.auto_scroll_chat_to_bottom);
        clearSendGuardClass();
        sendUserScrolled = false;
        sendGuardUntil = performance.now() + 1200;
        document.body.classList.add('st-ns-sending');
        sendEndTimer = window.setTimeout(clearSendGuardClass, 1200);

        if (shouldPinBottom) {
            const snapBottom = () => {
                if (!chatEl || sendUserScrolled) return;
                chatEl.scrollTop = Math.max(0, chatEl.scrollHeight - chatEl.clientHeight);
            };
            requestAnimationFrame(snapBottom);
            sendScrollTimers.push(window.setTimeout(snapBottom, 120));
            sendScrollTimers.push(window.setTimeout(snapBottom, 380));
        }
    };

    const maybeAutoLoadOlder = async () => {
        if (!settings.enabled || !settings.autoLoadOnScroll) return;
        if (stNsTieredEnabled()) return;
        if (pendingFullLoad) return;
        if (!chatEl || autoLoadInFlight || inFlight) return;
        // 编辑楼层或 Swipe 切换楼层期间禁止自动加载历史消息，防止高度突变导致 scrollTop 跌入顶部阈值而连环加载并跳到上方楼层
        if (chatEl.querySelector('.edit_textarea, .reasoning_edit_textarea')) return;
        if (document.body.dataset.swiping === 'true' || document.body.classList.contains('st-ns-swiping') || performance.now() < swipeGuardUntil) return;
        if (document.body.classList.contains('st-ns-sending') || performance.now() < sendGuardUntil) return;
        const now = performance.now();
        if (now - lastAutoLoadAt < 250) return;
        if (chatEl.scrollTop > 480) return;
        const showMoreBtn = ensureShowMoreBeforeFirstMes();
        if (!showMoreBtn) return;
        if (chatEl.scrollHeight <= chatEl.clientHeight + 40 && chatEl.scrollTop > 8) return;

        lastAutoLoadAt = now;
        autoLoadInFlight = true;

        try {
            const prevScrollHeight = chatEl.scrollHeight;
            const prevScrollTop = chatEl.scrollTop;
            const anchorSnap = globalThis.__stNsGetAnchorForLoad?.();
            await showMoreMessages(15);
            if (anchorSnap) {
                globalThis.__stNsApplyAnchorAfterLoad?.(anchorSnap);
            } else {
                chatEl.scrollTop = prevScrollTop + (chatEl.scrollHeight - prevScrollHeight);
            }
            lastAutoLoadAt = performance.now();
        } catch (err) {
            console.debug('[st-native-smooth] auto load on scroll error', err);
        } finally {
            autoLoadInFlight = false;
        }
    };

    const onUserInteract = () => {
        if (stickToBottom) stopSticking();
        if (performance.now() < sendGuardUntil) sendUserScrolled = true;
    };

    const onShowMoreClickCapture = (e) => {
        const target = e.target;
        if (!(target instanceof Element) || !target.closest('#show_more_messages')) return;
        backfillToken++;
        stopSticking();
        // v0.7 分层渲染：捕获阶段接管 #show_more_messages 点击，不再触发酒馆原生 showMoreMessages(15)
        if (stNsTieredEnabled()) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            try { globalThis.__stNsTieredSchedulePave?.('show_more_click'); } catch { /* ignore */ }
            return;
        }
        if (settings.enabled && settings.smartTruncation && settings.instantLastFloor) {
            const cap = Math.max(3, Number(settings.smartTruncationCount) || 25);
            power_user.chat_truncation = cap;
            window.setTimeout(() => {
                if (settings.enabled && settings.smartTruncation && settings.instantLastFloor) {
                    power_user.chat_truncation = 2;
                }
            }, 0);
        }
    };

    const onSwipeClickCapture = (e) => {
        const target = e.target;
        if (!(target instanceof Element)) return;
        const btn = target.closest('.swipe_right, .swipe_left');
        if (!btn || !chatEl) return;
        const mesEl = btn.closest('.mes');
        swipeGuardUntil = performance.now() + 1400;
        document.body.classList.add('st-ns-swiping');
        clearTimeout(swipeEndTimer);
        swipeEndTimer = window.setTimeout(clearSwipeGuardClass, 1400);

        const distFromBottom = chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight;
        swipeWasNearBottom = distFromBottom < 360;
        swipeAnchorMesId = mesEl?.getAttribute('mesid') ?? null;
        if (mesEl) {
            swipeAnchorOffset = mesEl.getBoundingClientRect().top - chatEl.getBoundingClientRect().top;
        }
    };

    const restoreSwipeScrollPosition = () => {
        if (!chatEl) return;
        if (swipeWasNearBottom) {
            chatEl.scrollTop = chatEl.scrollHeight - chatEl.clientHeight;
        } else if (swipeAnchorMesId !== null) {
            const mesEl = chatEl.querySelector(`.mes[mesid="${CSS.escape(String(swipeAnchorMesId))}"]`);
            if (mesEl) {
                const curOffset = mesEl.getBoundingClientRect().top - chatEl.getBoundingClientRect().top;
                const delta = curOffset - swipeAnchorOffset;
                // 只做小幅视口修正，绝不因离屏重排/高度异常把 scrollTop 推飞
                if (Math.abs(delta) > 8 && Math.abs(delta) < 4000) {
                    chatEl.scrollTop = Math.max(0, (chatEl.scrollTop || 0) + delta);
                }
            }
        }
    };

    const onMessageSwipedGuard = () => {
        if (performance.now() > swipeGuardUntil + 400) return;
        swipeGuardUntil = performance.now() + 350;
        requestAnimationFrame(() => {
            restoreSwipeScrollPosition();
            window.setTimeout(() => {
                restoreSwipeScrollPosition();
                clearSwipeGuardClass();
            }, 90);
        });
    };

    let touchStartY = 0;
    const onChatTouchStart = (e) => {
        touchStartY = e?.touches?.[0]?.clientY ?? 0;
    };
    const onChatTouchEnd = (e) => {
        const endY = e?.changedTouches?.[0]?.clientY ?? 0;
        if (touchStartY && endY - touchStartY > 36 && chatEl && chatEl.scrollTop <= 12) {
            maybeAutoLoadOlder();
        }
        touchStartY = 0;
    };
    const onChatWheelUp = (e) => {
        if (e && e.deltaY < 0 && chatEl && chatEl.scrollTop <= 12) {
            maybeAutoLoadOlder();
        }
    };

    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
    eventSource.on(event_types.SETTINGS_LOADED, applySmartTruncation);
    eventSource.on(event_types.MESSAGE_SWIPED, onMessageSwipedGuard);
    eventSource.on(event_types.MESSAGE_SENT, onSendScrollGuard);
    eventSource.on(event_types.GENERATION_STARTED, onSendScrollGuard);
    chatEl?.addEventListener('click', onShowMoreClickCapture, { capture: true });
    chatEl?.addEventListener('click', onSwipeClickCapture, { capture: true });
    chatEl?.addEventListener('scroll', onChatScrollMark, { passive: true });
    chatEl?.addEventListener('wheel', onChatWheelUp, { passive: true });
    chatEl?.addEventListener('touchstart', onChatTouchStart, { passive: true });
    chatEl?.addEventListener('touchend', onChatTouchEnd, { passive: true });
    chatEl?.addEventListener('wheel', onUserInteract, { passive: true });
    chatEl?.addEventListener('touchstart', onUserInteract, { passive: true });
    document.addEventListener('pointerdown', onPointerMark, { capture: true, passive: true });
    document.addEventListener('touchmove', onPointerMark, { capture: true, passive: true });

    // 如果插件加载时聊天已经存在，也触发一次回填检查
    if (document.getElementById('show_more_messages')) {
        onChatChanged();
    }

    return () => {
        backfillToken++;
        stopSticking();
        clearSwipeGuardClass();
        clearSendGuardClass();
        if (autoLoadCheckRaf) cancelAnimationFrame(autoLoadCheckRaf);
        eventSource.removeListener(event_types.CHAT_CHANGED, onChatChanged);
        eventSource.removeListener(event_types.SETTINGS_LOADED, applySmartTruncation);
        eventSource.removeListener(event_types.MESSAGE_SWIPED, onMessageSwipedGuard);
        eventSource.removeListener(event_types.MESSAGE_SENT, onSendScrollGuard);
        eventSource.removeListener(event_types.GENERATION_STARTED, onSendScrollGuard);
        chatEl?.removeEventListener('click', onShowMoreClickCapture, { capture: true });
        chatEl?.removeEventListener('click', onSwipeClickCapture, { capture: true });
        chatEl?.removeEventListener('scroll', onChatScrollMark);
        chatEl?.removeEventListener('wheel', onChatWheelUp);
        chatEl?.removeEventListener('touchstart', onChatTouchStart);
        chatEl?.removeEventListener('touchend', onChatTouchEnd);
        chatEl?.removeEventListener('wheel', onUserInteract);
        chatEl?.removeEventListener('touchstart', onUserInteract);
        document.removeEventListener('pointerdown', onPointerMark, { capture: true });
        document.removeEventListener('touchmove', onPointerMark, { capture: true });
    };
}

// ===================== v0.7 三层渐进渲染（Tier 0/1/2 + 帧预算调度器 + HUD + 统一锚点） =====================
const ST_NS_TIER0_TEXT_MAX = 200;
const ST_NS_TIER1_TEXT_MAX = 2000;
const ST_NS_TIER_SEL = ':scope > .st-ns-floor-skel[data-st-ns-owner="tiered"]';
// 预读/预载窗口：上滑浏览历史时提前预加载视野上方 20 楼——
// Tier 1（2000 字文字层）稳定保持视野上方 20 楼已预读；Tier 2（完整 .mes）在空闲帧按预算逐楼向上预载（普通聊天最多 20 楼，
// 64MB 级重聊天由 getPrewarmBudget 收紧到 4 楼，避免单楼 updateMessageElement 数百 ms 卡住主线程）。
const ST_NS_PRELOAD_AHEAD_FLOORS = 20;
const ST_NS_TIER1_LOOKAHEAD_ABOVE = ST_NS_PRELOAD_AHEAD_FLOORS;
const ST_NS_TIER1_LOOKAHEAD_BELOW = 2;
const ST_NS_PRELOAD_ABOVE_MAX = ST_NS_PRELOAD_AHEAD_FLOORS;
const ST_NS_PRELOAD_BELOW_MAX = 1;

function stNsTieredEnabled() {
    return Boolean(settings.enabled && settings.tieredRendering);
}

// CHAT_CHANGED 同步门控（R6 重活让路）：整个同步期间暂停 Tier 2 升级与占位铺设，把主线程完整让给数据库/记忆/前端助手同步链。
// 改造期间曾改成“仅暂停 2.5s”，结果 64MB 聊天同步期间空闲预热持续用 updateMessageElement 完整格式化近百 KB 的大楼层并派发
// MORE_MESSAGES_LOADED，与 shujuku 等 CHAT_CHANGED 重活抢主线程，把十几秒的同步拖到 2 分钟以上；这里恢复为整段让路，
// 同步结束由 __stNsOnChatSyncSettled 钩子恢复铺设与升级。
const ST_NS_SYNC_GATE_MS = 2500;
function stNsSyncGateActive() {
    return Boolean(globalThis.__stNsChatSyncing);
}

function stNsStripPlainText(raw, maxLen) {
    let s = typeof raw === 'string' ? raw : '';
    if (!s) return '';
    // 先截断再跑正则：1663 楼长聊天里每条消息可能上百 KB，全量 6 遍正则会让占位铺设慢到每秒几十楼
    if (maxLen > 0) {
        const cap = Math.max(1200, maxLen * 8 + 600);
        if (s.length > cap) {
            s = s.slice(0, cap);
            // 截断落在标签中间时丢弃未闭合的尾标签，避免把 `<div class="...` 当正文显示
            const lt = s.lastIndexOf('<');
            if (lt > s.lastIndexOf('>')) s = s.slice(0, lt);
        }
    }
    s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
    if (maxLen > 0 && s.length > maxLen) s = `${s.slice(0, maxLen)}…`;
    return s;
}

function installTieredRendering() {
    const chatEl = document.getElementById('chat');
    if (!chatEl) return () => {};

    let active = false;
    let totalFloors = 0;
    let paveToken = 0;
    let chunkRaf = 0;
    let frameRaf = 0;
    let idleTimer = 0;
    let moreLoadedTimer = 0;
    let moreLoadedFirstAt = 0;
    let moreLoadedPending = false;
    const pendingUpgradedFloors = new Set();
    let hudEl = null;
    let hudRaf = 0;
    let lastHudText = '';
    let currentHudFloor = 0;
    let lastUserScrollAt = 0;
    let observer = null;
    let upgradedSinceEmit = 0;

    const isPreviewActive = () => Boolean(globalThis.__stNsPreviewActive);

    // 关键加载/同步窗口（全量后台加载中 或 CHAT_CHANGED 监听链执行中）：此期间不铺占位、不做 Tier 升级、不跑帧调度，
    // 避免与 shujuku 等扩展的 CHAT_CHANGED 重活抢主线程；结束后由 __stNsOnChatSyncSettled 钩子统一恢复。
    let deferredPaveReason = '';
    let heavyChat = false;
    const isLoadingCritical = () => Boolean(globalThis.__stNsChatSyncing || pendingFullLoad);
    // 64MB 级聊天单楼文本近百 KB，空闲预热每升一楼都要 updateMessageElement 完整格式化，代价极高：按单楼规模收紧预热预算
    const getPrewarmBudget = () => {
        const configured = Math.max(2, Number(settings.smartTruncationCount) || 25);
        return heavyChat ? Math.min(configured, 4) : configured;
    };

    const getRealMes = () => Array.from(chatEl.querySelectorAll(':scope > .mes:not([data-st-ns-chat-preview="1"]):not(.st-ns-attach-mes)'));

    const getTieredPlaceholders = () => Array.from(chatEl.querySelectorAll(ST_NS_TIER_SEL));

    const setTieredRootFlag = (on) => {
        try {
            if (on) document.documentElement.dataset.stNsTiered = '1';
            else delete document.documentElement.dataset.stNsTiered;
        } catch { /* ignore */ }
    };

    const clearTieredPlaceholders = () => {
        chatEl.querySelectorAll(ST_NS_TIER_SEL).forEach((el) => el.remove());
    };

    // 轻量内容指纹（O(1)，不做正则）：用于删楼/位移后判断占位或真 .mes 是否仍对应 chat[idx]
    const floorHash = (m) => {
        if (!m) return '';
        const t = typeof m.mes === 'string' ? m.mes : '';
        return `${m.send_date || ''}|${m.is_user ? 1 : 0}|${t.length}|${t.slice(0, 24)}`;
    };

    const buildTier0Node = (floor) => {
        const m = Array.isArray(chat) ? chat[floor] : null;
        const el = document.createElement('div');
        el.className = 'st-ns-floor-skel';
        el.dataset.stNsOwner = 'tiered';
        el.dataset.stNsMesid = String(floor);
        el.dataset.stNsTier = '0';
        if (!m) {
            el.textContent = `#${floor}`;
            return el;
        }
        const name = String(m.name || (m.is_user ? 'You' : 'AI'));
        const preview = stNsStripPlainText(m.mes, ST_NS_TIER0_TEXT_MAX);
        el.textContent = preview ? `#${floor} ${name}: ${preview}` : `#${floor} ${name}`;
        el.dataset.stNsHash = floorHash(m);
        return el;
    };

    const floorIdOfNode = (node) => {
        if (!node || !node.classList) return NaN;
        if (node.classList.contains('st-ns-floor-skel')) return Number(node.dataset.stNsMesid);
        if (node.classList.contains('mes')) return Number(node.getAttribute('mesid'));
        return NaN;
    };

    const floorEls = () => {
        const arr = [];
        const children = chatEl.children;
        for (let i = 0; i < children.length; i++) {
            const c = children[i];
            if (!c.classList) continue;
            if (c.classList.contains('st-ns-floor-skel')) {
                if (c.dataset.stNsOwner === 'tiered') arr.push(c);
            } else if (c.classList.contains('mes') && !c.hasAttribute('data-st-ns-chat-preview') && !c.classList.contains('st-ns-attach-mes')) {
                arr.push(c);
            }
        }
        return arr;
    };

    const getVisibleFloorRange = (extraFloors = 1) => {
        const rect = chatEl.getBoundingClientRect();
        const arr = floorEls();
        if (!arr.length) return { start: 0, end: -1 };
        const topEdge = rect.top;
        const bottomEdge = rect.bottom;
        let lo = 0;
        let hi = arr.length - 1;
        let first = arr.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (arr[mid].getBoundingClientRect().bottom >= topEdge) {
                first = mid;
                hi = mid - 1;
            } else {
                lo = mid + 1;
            }
        }
        let lo2 = first;
        let hi2 = arr.length - 1;
        let last = first;
        while (lo2 <= hi2) {
            const mid = (lo2 + hi2) >> 1;
            if (arr[mid].getBoundingClientRect().top <= bottomEdge) {
                last = mid;
                lo2 = mid + 1;
            } else {
                hi2 = mid - 1;
            }
        }
        const startIdx = Math.max(0, first - extraFloors);
        const endIdx = Math.min(arr.length - 1, last + extraFloors);
        const s = floorIdOfNode(arr[startIdx]);
        const e = floorIdOfNode(arr[endIdx]);
        return {
            start: Number.isFinite(s) ? s : 0,
            end: Number.isFinite(e) ? e : totalFloors - 1,
        };
    };

    const queryPlaceholders = (startFloor, endFloor, tiers) => {
        const out = [];
        if (endFloor < startFloor) return out;
        const from = Math.max(0, Math.floor(startFloor));
        const to = Math.min(totalFloors - 1, Math.floor(endFloor));
        for (let f = from; f <= to; f++) {
            const el = chatEl.querySelector(`${ST_NS_TIER_SEL}[data-st-ns-mesid="${f}"]`);
            if (!el) continue;
            if (tiers && !tiers.includes(el.dataset.stNsTier)) continue;
            out.push(el);
        }
        return out;
    };

    const isTieredPlaceholder = (el) => Boolean(
        el && el.isConnected && el.classList && el.classList.contains('st-ns-floor-skel') && el.dataset.stNsOwner === 'tiered',
    );

    // 视口快照：一次计算可见楼层及其可见面积，后续排序/预读/预载/HUD 复用，避免每帧多次强制布局
    const getVisibleSnapshot = () => {
        const rect = chatEl.getBoundingClientRect();
        const topEdge = rect.top;
        const bottomEdge = rect.bottom;
        const arr = floorEls();
        if (!arr.length) return { arr, first: -1, last: -1, visible: [] };
        let lo = 0;
        let hi = arr.length - 1;
        let first = arr.length - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (arr[mid].getBoundingClientRect().bottom >= topEdge) {
                first = mid;
                hi = mid - 1;
            } else {
                lo = mid + 1;
            }
        }
        let lo2 = first;
        let hi2 = arr.length - 1;
        let last = first;
        while (lo2 <= hi2) {
            const mid = (lo2 + hi2) >> 1;
            if (arr[mid].getBoundingClientRect().top <= bottomEdge) {
                last = mid;
                lo2 = mid + 1;
            } else {
                hi2 = mid - 1;
            }
        }
        const visible = [];
        for (let i = first; i <= last; i++) {
            const el = arr[i];
            const r = el.getBoundingClientRect();
            const overlap = Math.min(r.bottom, bottomEdge) - Math.max(r.top, topEdge);
            if (overlap > 0) visible.push({ el, idx: i, id: floorIdOfNode(el), overlap });
        }
        // 视野内楼层按文档顺序（从上到下）升级：先加载视口最上方这一楼，再依次向下；
        // 视野上方/下方的离屏楼层只作为后续预载，不占用首轮升级名额
        visible.sort((a, b) => a.idx - b.idx);
        return { arr, first, last, visible };
    };

    // 升级为完整消息（Tier 2）的优先级：视口内主可见楼层 → 其余可见楼层 → 上方紧邻预载 → 下方紧邻预载。
    // 旧实现按 [first-1 .. last+1] 升序从视野上方的离屏楼层开始升级，用户停住后要等离屏楼加载完才轮到眼前这一楼。
    const buildTier2Queue = (snap) => {
        const out = [];
        const seen = new Set();
        const add = (el) => {
            if (!el || seen.has(el) || !isTieredPlaceholder(el)) return;
            const t = el.dataset.stNsTier;
            if (t !== '0' && t !== '1') return;
            seen.add(el);
            out.push(el);
        };
        for (const v of snap.visible) add(v.el);
        if (snap.first > 0) add(snap.arr[snap.first - 1]);
        if (snap.last < snap.arr.length - 1) add(snap.arr[snap.last + 1]);
        return out;
    };

    // Tier 0 → Tier 1（纯文字预览）队列：视口内优先，其次向上/向下预读；visibleOnly 用于滚动中（不改视野上方高度）
    const buildTier1Queue = (snap, opts) => {
        const out = [];
        const seen = new Set();
        const add = (el) => {
            if (!el || seen.has(el) || !isTieredPlaceholder(el)) return;
            if (el.dataset.stNsTier !== '0') return;
            seen.add(el);
            out.push(el);
        };
        for (const v of snap.visible) add(v.el);
        if (opts && opts.visibleOnly) {
            // 滚动中仅升级视口内（及下方紧邻，改高度不影响视野内容位置）；上方楼层改高度必须配合锚点补偿，留到停止滚动后做
            if (snap.last < snap.arr.length - 1) add(snap.arr[snap.last + 1]);
            return out;
        }
        // 视野上方固定窗口（最多 20 个楼层节点）：只预读这一窗口内的 Tier 0 → Tier 1，
        // 不能按“新增数量”一直往上扫，否则空闲帧会逐轮把整部聊天全部升成文字层
        const aboveFrom = Math.max(0, snap.first - ST_NS_TIER1_LOOKAHEAD_ABOVE);
        for (let i = snap.first - 1; i >= aboveFrom; i--) {
            add(snap.arr[i]);
        }
        const belowTo = Math.min(snap.arr.length - 1, snap.last + ST_NS_TIER1_LOOKAHEAD_BELOW);
        for (let i = snap.last + 1; i <= belowTo; i++) {
            add(snap.arr[i]);
        }
        return out;
    };

    // 空闲预载候选：视野上方连续真实楼层不足上限且窗口内真实楼层总数未超预算时，向上逐楼预载（其次向下）。
    // 旧实现只从“全局最小真实楼层 - 1”向上补且用全局真实数比预算：尾部预载占满预算后，滚到中部再也不会预载。
    const getPrewarmCandidate = (snap) => {
        const arr = snap.arr;
        if (!arr.length || snap.first < 0) return null;
        const budget = getPrewarmBudget();
        const winFrom = Math.max(0, snap.first - budget);
        const winTo = Math.min(arr.length - 1, snap.last + budget);
        let realInWindow = 0;
        for (let i = winFrom; i <= winTo; i++) {
            if (arr[i].classList.contains('mes')) realInWindow++;
        }
        if (realInWindow >= budget) return null;
        let aboveRun = 0;
        for (let i = snap.first - 1; i >= 0 && arr[i].classList.contains('mes'); i--) aboveRun++;
        if (aboveRun < ST_NS_PRELOAD_ABOVE_MAX) {
            const from = snap.first - 1 - aboveRun;
            for (let i = from; i >= Math.max(0, from - 4); i--) {
                if (isTieredPlaceholder(arr[i])) return arr[i];
            }
        }
        let belowRun = 0;
        for (let i = snap.last + 1; i < arr.length && arr[i].classList.contains('mes'); i++) belowRun++;
        if (belowRun < ST_NS_PRELOAD_BELOW_MAX) {
            const from = snap.last + 1 + belowRun;
            for (let i = from; i <= Math.min(arr.length - 1, from + 4); i++) {
                if (isTieredPlaceholder(arr[i])) return arr[i];
            }
        }
        return null;
    };

    const upgradeToTier1 = (el) => {
        if (!el || !el.isConnected || el.dataset.stNsTier !== '0') return false;
        const floor = Number(el.dataset.stNsMesid);
        const m = Array.isArray(chat) ? chat[floor] : null;
        if (!m) return false;
        const name = String(m.name || (m.is_user ? 'You' : 'AI'));
        const text = stNsStripPlainText(m.mes, ST_NS_TIER1_TEXT_MAX);
        el.dataset.stNsTier = '1';
        el.dataset.stNsHash = floorHash(m);
        el.textContent = text ? `#${floor} ${name}: ${text}` : `#${floor} ${name}`;
        // 文字预览会把占位撑高（84px → 最多 260px）：若该占位此前处于离屏锁定（content-visibility:hidden + 旧实测高度），
        // 先解锁让其按新内容真实布局，离开 1200px 余量后 IO 会按新高度重新锁定，避免之后滚回时高度突变
        if (el.dataset.stNsCv === '1') delete el.dataset.stNsCv;
        return true;
    };

    const upgradeToTier2 = (el) => {
        if (!el || !el.isConnected) return false;
        const floor = Number(el.dataset.stNsMesid);
        if (!Number.isFinite(floor) || floor < 0) return false;
        const m = Array.isArray(chat) ? chat[floor] : null;
        if (!m) return false;
        if (chatEl.querySelector(`:scope > .mes[mesid="${floor}"]:not([data-st-ns-chat-preview="1"])`)) {
            el.remove();
            return true;
        }
        const tpl = document.querySelector('#message_template .mes');
        const jq = window.jQuery;
        if (!tpl || typeof jq !== 'function' || typeof updateMessageElement !== 'function') return false;
        try {
            const clone = tpl.cloneNode(true);
            clone.removeAttribute('data-st-ns-cv');
            clone.style.removeProperty('contain-intrinsic-size');
            clone.classList.remove('last_mes');
            const mesJq = updateMessageElement(m, { messageId: floor, messageElement: jq(clone) });
            const domEl = mesJq?.[0] || mesJq || clone;
            if (!domEl || !domEl.classList) return false;
            domEl.classList.remove('last_mes');
            domEl.removeAttribute('data-st-ns-cv');
            domEl.style.removeProperty('contain-intrinsic-size');
            domEl.setAttribute('mesid', String(floor));
            domEl.dataset.stNsFp = floorHash(m);
            el.replaceWith(domEl);
            pendingUpgradedFloors.add(floor);
            return true;
        } catch (err) {
            console.warn('[st-native-smooth] Tier 2 升级失败', floor, err);
            return false;
        }
    };

    const scheduleMoreLoaded = () => {
        moreLoadedPending = true;
        upgradedSinceEmit++;
        const nowTs = performance.now();
        if (!moreLoadedFirstAt) moreLoadedFirstAt = nowTs;
        if (moreLoadedTimer) clearTimeout(moreLoadedTimer);
        // 升级逐楼阻塞（大聊天单楼 updateMessageElement 需数百 ms），180ms 防抖会在两次升级之间各发一次事件，
        // 改为 600ms 防抖 + 8s 最长等待；且只对新升级的楼层逐楼派发单楼渲染事件，不再广播 MORE_MESSAGES_LOADED 连带重刷最新楼
        const elapsed = nowTs - moreLoadedFirstAt;
        const delay = elapsed > 8000 ? 0 : 600;
        moreLoadedTimer = window.setTimeout(() => {
            moreLoadedTimer = 0;
            moreLoadedFirstAt = 0;
            if (!moreLoadedPending) return;
            moreLoadedPending = false;
            const floors = Array.from(pendingUpgradedFloors).sort((a, b) => a - b);
            pendingUpgradedFloors.clear();
            try { refreshSwipeButtons?.(false, false); } catch { /* ignore */ }
            try { globalThis.__stNsScanMesForHeight?.(); } catch { /* ignore */ }
            for (const f of floors) {
                try {
                    const m = Array.isArray(chat) ? chat[f] : null;
                    if (!m) continue;
                    const ev = m.is_user ? event_types.USER_MESSAGE_RENDERED : event_types.CHARACTER_MESSAGE_RENDERED;
                    if (ev) eventSource.emit(ev, f);
                } catch { /* ignore */ }
            }
            upgradedSinceEmit = 0;
        }, delay);
    };

    const shouldPauseTier2 = () => {
        const ds = document.documentElement?.dataset || {};
        if (stNsSyncGateActive()) return true;
        if (ds.stNsImeAnim === '1' || ds.stNsKbOpen === '1') return true;
        if (ds.stNsDrawerOpen === '1' || ds.stNsDrawerBusy === '1') return true;
        if (document.body.classList.contains('st-ns-sending')) return true;
        if (isStGenerationActive()) return true;
        if (chatEl.querySelector('.edit_textarea, .reasoning_edit_textarea')) return true;
        if (isUserTyping()) return true;
        if (document.body.dataset.swiping === 'true') return true;
        return false;
    };

    const isScrollingNow = () => {
        const anchor = globalThis.__stNsAnchor;
        if (anchor?.isSelfAdjusting?.()) return false;
        if (document.documentElement?.dataset?.stNsScrolling === '1') return true;
        if (anchor?.isTouching?.()) return true;
        return (performance.now() - lastUserScrollAt) < 120;
    };

    const ensureHud = () => {
        if (hudEl && hudEl.isConnected) return hudEl;
        hudEl = document.createElement('div');
        hudEl.id = 'st_ns_floor_hud';
        hudEl.className = 'st-ns-floor-hud';
        hudEl.title = '点击跳转到指定楼层';
        hudEl.addEventListener('click', () => {
            const input = window.prompt('跳转到楼层（输入楼层号，从 0 开始）', String(currentHudFloor ?? 0));
            if (input === null) return;
            const target = Number(String(input).trim().replace(/^#/, ''));
            if (!Number.isFinite(target)) return;
            jumpToFloor(Math.max(0, Math.min(totalFloors - 1, Math.floor(target))));
        });
        document.body.appendChild(hudEl);
        return hudEl;
    };

    const updateHud = (snap) => {
        if (!active || !stNsTieredEnabled() || totalFloors <= 0) {
            if (hudEl) hudEl.style.display = 'none';
            return;
        }
        const el = ensureHud();
        let first = 0;
        if (snap && snap.arr && snap.arr.length && snap.first >= 0) {
            const id = floorIdOfNode(snap.arr[snap.first]);
            if (Number.isFinite(id)) first = id;
        } else {
            const { start } = getVisibleFloorRange(0);
            first = Number.isFinite(start) ? start : 0;
        }
        first = Math.max(0, Math.min(totalFloors - 1, first));
        currentHudFloor = first;
        const text = `#${first} / ${totalFloors}`;
        if (text !== lastHudText) {
            lastHudText = text;
            el.textContent = text;
        }
        el.style.display = '';
    };

    const jumpToFloor = (floor) => {
        const findNode = () => chatEl.querySelector(`:scope > .mes[mesid="${floor}"]:not([data-st-ns-chat-preview="1"])`)
            || chatEl.querySelector(`${ST_NS_TIER_SEL}[data-st-ns-mesid="${floor}"]`);
        let node = findNode();
        if (!node) return;
        if (node.classList.contains('st-ns-floor-skel')) {
            const snap = globalThis.__stNsAnchor?.capture?.();
            globalThis.__stNsAnchor?.beginManual?.();
            if (upgradeToTier2(node)) {
                scheduleMoreLoaded();
                node = findNode() || node;
            }
            globalThis.__stNsAnchor?.restore?.(snap);
            globalThis.__stNsAnchor?.endManual?.();
        }
        const rect = node.getBoundingClientRect();
        const chatRect = chatEl.getBoundingClientRect();
        chatEl.scrollTop = Math.max(0, (chatEl.scrollTop || 0) + (rect.top - chatRect.top) - 8);
        lastUserScrollAt = 0;
        scheduleFrame();
        updateHud();
    };

    const scheduleFrame = () => {
        if (frameRaf) return;
        frameRaf = requestAnimationFrame(() => {
            frameRaf = 0;
            frameTick();
        });
    };

    const hasUpgradeWork = () => {
        if (!active || isLoadingCritical() || !getTieredPlaceholders().length) return false;
        const snap = getVisibleSnapshot();
        if (!snap.arr.length || snap.first < 0) return false;
        if (buildTier2Queue(snap).length > 0) return true;
        if (settings.autoLoadOnScroll !== false && buildTier1Queue(snap).length > 0) return true;
        return Boolean(getPrewarmCandidate(snap));
    };

    const runTier2Upgrade = (el) => {
        if (!el || !el.isConnected) return false;
        const snapA = globalThis.__stNsAnchor?.capture?.();
        globalThis.__stNsAnchor?.beginManual?.();
        const ok = upgradeToTier2(el);
        globalThis.__stNsAnchor?.restore?.(snapA);
        globalThis.__stNsAnchor?.endManual?.();
        return ok;
    };

    const frameTick = () => {
        if (!active || !stNsTieredEnabled()) return;
        if (isPreviewActive()) return;
        // 全量加载 / CHAT_CHANGED 同步期间整段让路：不升级、不更新 HUD、不续排帧（同步结束由 settle 钩子重新 scheduleFrame）
        if (isLoadingCritical()) return;
        // 占位仍在分批铺设时不做 Tier 2（避免一边铺占位一边插真楼层互相触发布局）；铺完会 scheduleFrame 恢复
        if (chunkRaf) { scheduleFrame(); return; }
        // 生成/编辑/输入/键盘展开/抽屉/滑动切换期间不做任何布局与升级；用轻量定时器轮询恢复，不计算视口快照以免强制布局
        if (shouldPauseTier2()) {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = window.setTimeout(() => {
                idleTimer = 0;
                scheduleFrame();
            }, 350);
            return;
        }
        const now = performance.now();
        const scrolling = isScrollingNow();
        const idleFor = now - lastUserScrollAt;
        let snap = getVisibleSnapshot();
        if (!snap.arr.length || snap.first < 0) {
            updateHud(snap);
            return;
        }
        let didWork = false;
        let budgetExhausted = false;
        const idleReady = idleFor >= 120 && !scrolling;

        if (idleReady) {
            // 0) 立即把视野内 Tier 0 占位换成文字预览（只改视野内节点高度，不会推动视野上方内容）
            if (settings.autoLoadOnScroll !== false) {
                let t1Changed = false;
                for (const v of snap.visible) {
                    const el = v.el;
                    if (isTieredPlaceholder(el) && el.dataset.stNsTier === '0' && upgradeToTier1(el)) {
                        t1Changed = true;
                        didWork = true;
                    }
                }
                // 文字预览会把 84px 占位撑成上千 px，重新取一次视口快照，避免继续按旧视野升级已滚出屏幕的楼层
                if (t1Changed) snap = getVisibleSnapshot();
            }

            // 1) 停止滚动后：先升级“视野内主可见楼层”为完整消息（从视口最上方这一楼开始），其次其余可见楼层与上下紧邻预载
            const queue2 = buildTier2Queue(snap);
            const deadline2 = performance.now() + 8;
            let upgradedAny = false;
            for (const el of queue2) {
                if (!el.isConnected) continue;
                if (performance.now() > deadline2) { budgetExhausted = true; break; }
                if (runTier2Upgrade(el)) { upgradedAny = true; didWork = true; }
            }
            if (upgradedAny) scheduleMoreLoaded();

            // 2) 视野内都升级完后：空闲预载相邻占位（优先向上预载 2 楼，受预算约束），继续上滑时下一楼已是完整消息
            if (!upgradedAny && !budgetExhausted) {
                const cand = getPrewarmCandidate(snap);
                if (cand && runTier2Upgrade(cand)) {
                    didWork = true;
                    scheduleMoreLoaded();
                }
            }

            // 3) 预读：把视野上方若干楼从 Tier 0 提升为可读文字（整批一次锚点补偿，避免改变上方楼层高度后视口跳动）；
            //    与耗时的 Tier 2 升级分帧执行，避免同一帧里叠加大块布局
            if (!upgradedAny && !budgetExhausted && settings.autoLoadOnScroll !== false) {
                const queue1 = buildTier1Queue(snap);
                if (queue1.length) {
                    const deadline1 = performance.now() + 6;
                    const snapA = globalThis.__stNsAnchor?.capture?.();
                    globalThis.__stNsAnchor?.beginManual?.();
                    for (const el of queue1) {
                        if (performance.now() > deadline1) { budgetExhausted = true; break; }
                        if (upgradeToTier1(el)) didWork = true;
                    }
                    globalThis.__stNsAnchor?.restore?.(snapA);
                    globalThis.__stNsAnchor?.endManual?.();
                }
            }
        } else if (settings.autoLoadOnScroll !== false) {
            // 滚动中：只升级视口内（及下方紧邻）Tier 0 → Tier 1，不改变视野上方楼层高度，避免与手势/惯性滚动抢滚动位置
            const queue1 = buildTier1Queue(snap, { visibleOnly: true });
            const deadline1 = performance.now() + 8;
            for (const el of queue1) {
                if (performance.now() > deadline1) { budgetExhausted = true; break; }
                if (upgradeToTier1(el)) didWork = true;
            }
        }

        updateHud(snap);
        if (didWork || budgetExhausted) {
            scheduleFrame();
        } else if (hasUpgradeWork()) {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = window.setTimeout(() => {
                idleTimer = 0;
                scheduleFrame();
            }, 180);
        }
    };

    const insertPlaceholderSorted = (el, floor) => {
        const children = chatEl.children;
        for (let i = 0; i < children.length; i++) {
            const c = children[i];
            const cid = floorIdOfNode(c);
            if (Number.isFinite(cid) && cid > floor) {
                chatEl.insertBefore(el, c);
                return;
            }
        }
        chatEl.appendChild(el);
    };

    // 找到第一个楼层 id > floor 的节点，作为整批 fragment 的插入参考点（没有则返回 null 追加到末尾）
    const getInsertRefAfterFloor = (floor) => {
        const children = chatEl.children;
        for (let i = 0; i < children.length; i++) {
            const cid = floorIdOfNode(children[i]);
            if (Number.isFinite(cid) && cid > floor) return children[i];
        }
        return null;
    };

    const cancelChunkLoop = () => {
        if (chunkRaf) {
            cancelAnimationFrame(chunkRaf);
            chunkRaf = 0;
        }
    };

    const pavePlaceholders = (reason = '') => {
        const token = ++paveToken;
        cancelChunkLoop();
        if (!stNsTieredEnabled()) {
            teardownActive();
            return;
        }
        if (isPreviewActive()) {
            // 预览模式自带占位体系：卸载 tiered 状态，避免两套占位叠加出现重复楼层
            teardownActive();
            return;
        }
        if (!Array.isArray(chat) || chat.length === 0) {
            teardownActive();
            return;
        }
        // 估算单楼文本规模（抽样 6 楼，O(1) 成本）：判断是否属于 64MB 级“单楼超长”聊天
        {
            const len = chat.length;
            let sum = 0;
            let n = 0;
            const step = Math.max(1, Math.floor(len / 6));
            for (let i = 0; i < len && n < 6; i += step, n++) {
                const t = chat[i] && chat[i].mes;
                if (typeof t === 'string') sum += t.length;
            }
            heavyChat = n > 0 && (sum / n) > 20000;
        }
        const total = chat.length;
        totalFloors = total;
        active = true;
        setTieredRootFlag(true);
        // 真实楼层既可能是尾部尾楼，也可能是被 Tier 2 升级后的顶部/中间楼层：
        // 占位必须覆盖所有“既非真实楼层、也非已有占位”的楼层，不能只看最小真实楼层之前的前缀
        const realIdSet = new Set();
        let minReal = total;
        for (const el of getRealMes()) {
            const n = Number(el.getAttribute('mesid'));
            if (Number.isFinite(n) && n >= 0 && n < total) {
                realIdSet.add(n);
                if (n < minReal) minReal = n;
            }
        }
        const existing = new Set();
        chatEl.querySelectorAll(ST_NS_TIER_SEL).forEach((el) => {
            const id = Number(el.dataset.stNsMesid);
            if (!Number.isFinite(id) || id < 0 || id >= total || realIdSet.has(id) || existing.has(id)) {
                el.remove();
                return;
            }
            existing.add(id);
        });
        const missing = [];
        for (let i = 0; i < total; i++) {
            if (!existing.has(i) && !realIdSet.has(i)) missing.push(i);
        }
        if (missing.length === 0) {
            updateHud();
            scheduleFrame();
            return;
        }
        let existingMax = -1;
        existing.forEach((id) => { if (id > existingMax) existingMax = id; });
        // 前缀快速路径：所有缺失楼都在最小真实楼层之下且位于已有占位之后（典型：仅尾楼是真 .mes）
        const prefixFast = missing[missing.length - 1] < minReal && existingMax < missing[0];
        const large = total > 5000;
        let order = missing;
        if (large) {
            const { start: visFloor } = getVisibleFloorRange(0);
            const center = Number.isFinite(visFloor) ? visFloor : minReal;
            order = missing.slice().sort((a, b) => Math.abs(a - center) - Math.abs(b - center));
        }
        let cursor = 0;
        const runChunk = () => {
            chunkRaf = 0;
            if (token !== paveToken) return;
            if (!stNsTieredEnabled()) { teardownActive(); return; }
            if (isPreviewActive()) { teardownActive(); return; }
            if (isLoadingCritical()) {
                // 铺设途中进入全量加载 / CHAT_CHANGED 同步：立即让路，剩余占位等同步结束由 settle 钩子续铺
                deferredPaveReason = reason || 'deferred';
                return;
            }
            const start = performance.now();
            const snap = globalThis.__stNsAnchor?.capture?.();
            globalThis.__stNsAnchor?.beginManual?.();
            let inserted = 0;
            // 每帧最多插入的占位数量：即使单次构建很快，也要限制单帧新增 DOM 数量，
            // 否则一次插入数百个占位会让紧随其后的强制布局（scrollHeight）在低端设备上卡住整帧
            const CHUNK_MAX_NODES = 160;
            if (prefixFast) {
                const frag = document.createDocumentFragment();
                let lastFloorInChunk = -1;
                // 每楼一次 querySelector 在 1600+ 楼聊天里是 O(n²)，改用预构建的真实楼层 id 集合
                while (cursor < order.length && inserted < CHUNK_MAX_NODES && performance.now() - start < 8) {
                    const floor = order[cursor++];
                    if (realIdSet.has(floor)) continue;
                    frag.appendChild(buildTier0Node(floor));
                    lastFloorInChunk = floor;
                    inserted++;
                }
                if (frag.childNodes.length) {
                    chatEl.insertBefore(frag, getInsertRefAfterFloor(lastFloorInChunk));
                }
            } else {
                while (cursor < order.length && inserted < CHUNK_MAX_NODES && performance.now() - start < 8) {
                    const floor = order[cursor++];
                    if (realIdSet.has(floor)) continue;
                    insertPlaceholderSorted(buildTier0Node(floor), floor);
                    inserted++;
                }
            }
            // 铺设途中就把新占位纳入离屏虚拟化：否则铺设期间 1600+ 占位全量参与布局，每帧要几百 ms~数秒
            try { globalThis.__stNsScanMesForHeight?.(); } catch { /* ignore */ }
            globalThis.__stNsAnchor?.restore?.(snap);
            if (cursor < order.length) {
                chunkRaf = requestAnimationFrame(runChunk);
            } else {
                globalThis.__stNsAnchor?.endManual?.();
                updateHud();
                scheduleFrame();
            }
            return inserted;
        };
        chunkRaf = requestAnimationFrame(runChunk);
    };

    const teardownActive = () => {
        active = false;
        totalFloors = 0;
        paveToken++;
        cancelChunkLoop();
        if (frameRaf) { cancelAnimationFrame(frameRaf); frameRaf = 0; }
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = 0; }
        if (hudRaf) { cancelAnimationFrame(hudRaf); hudRaf = 0; }
        clearTieredPlaceholders();
        setTieredRootFlag(false);
        if (hudEl) hudEl.style.display = 'none';
        lastHudText = '';
    };

    const onTieredScroll = () => {
        if (!active) return;
        if (globalThis.__stNsAnchor?.isSelfAdjusting?.()) return;
        lastUserScrollAt = performance.now();
        if (!hudRaf) {
            hudRaf = requestAnimationFrame(() => {
                hudRaf = 0;
                updateHud();
            });
        }
        scheduleFrame();
    };
    chatEl.addEventListener('scroll', onTieredScroll, { passive: true });

    // supersede：外部（酒馆 showMoreMessages / 扩展 / 数据库撤销楼层）插入真 .mes 时移除同 mesid 占位
    if (typeof MutationObserver === 'function') {
        observer = new MutationObserver((mutations) => {
            if (!active) return;
            let changed = false;
            let removedReal = false;
            for (const m of mutations) {
                for (const node of m.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    if (node.matches?.('.mes[mesid]')) {
                        const id = node.getAttribute('mesid');
                        const skel = chatEl.querySelector(`${ST_NS_TIER_SEL}[data-st-ns-mesid="${id}"]`);
                        if (skel) {
                            skel.remove();
                            changed = true;
                        }
                        if (node.hasAttribute('data-st-ns-cv')) node.removeAttribute('data-st-ns-cv');
                        if (!node.dataset.stNsFp) {
                            const idx = Number(id);
                            const m2 = Array.isArray(chat) && Number.isFinite(idx) ? chat[idx] : null;
                            if (m2) node.dataset.stNsFp = floorHash(m2);
                        }
                    }
                }
                for (const node of m.removedNodes) {
                    if (node.nodeType !== 1) continue;
                    if (node.matches?.('.mes[mesid]')) removedReal = true;
                }
            }
            if (removedReal && active && !isLoadingCritical() && Array.isArray(chat) && chat.length > 0) {
                // 真 .mes 被移除（删楼 / 其它扩展裁剪）：校正占位，避免留下没有节点对应的空白楼层
                resyncFromChatArray('mes_removed');
            }
            if (changed) {
                updateHud();
                scheduleFrame();
            }
        });
        observer.observe(chatEl, { childList: true, subtree: false });
    }

    // 删楼/撤销楼层后同步 chat[] 与 DOM：只裁剪越界占位、原地刷新位移楼层文字、补齐缺失占位，
    // 不再整批删除重建（旧实现删光 650+ 占位再分帧重铺，删楼后上滑会看到大片空白，并叠加长任务）。
    let resyncTimer = 0;
    let resyncReason = '';
    const refreshPlaceholderFromChat = (el, id) => {
        const m = Array.isArray(chat) ? chat[id] : null;
        if (!m) return false;
        const tier = el.dataset.stNsTier === '1' ? '1' : '0';
        const name = String(m.name || (m.is_user ? 'You' : 'AI'));
        const text = stNsStripPlainText(m.mes, tier === '1' ? ST_NS_TIER1_TEXT_MAX : ST_NS_TIER0_TEXT_MAX);
        el.textContent = text ? `#${id} ${name}: ${text}` : `#${id} ${name}`;
        el.dataset.stNsHash = floorHash(m);
        return true;
    };

    // ST 的 updateViewMessageIds 假设所有 .mes 从首楼连续排到末尾；tiered 模式下顶部/中部可能也有升级后的真 .mes，
    // 删楼后它会把不连续的 .mes 顺序重编号，导致 mesid 与 chat[] 错位。用创建时记录的内容指纹恢复正确 mesid。
    const repairRealMesIds = () => {
        const total = Array.isArray(chat) ? chat.length : 0;
        const list = getRealMes();
        if (!total || !list.length) return;
        let bad = false;
        for (const el of list) {
            const id = Number(el.getAttribute('mesid'));
            const fp = el.dataset.stNsFp || '';
            if (!Number.isFinite(id) || id < 0 || id >= total || (fp && fp !== floorHash(chat[id]))) { bad = true; break; }
        }
        if (!bad) {
            for (const el of list) {
                if (el.dataset.stNsFp) continue;
                const id = Number(el.getAttribute('mesid'));
                if (Number.isFinite(id) && id >= 0 && id < total) el.dataset.stNsFp = floorHash(chat[id]);
            }
            return;
        }
        const map = new Map();
        for (let i = 0; i < total; i++) {
            const h = floorHash(chat[i]);
            if (!h) continue;
            let arr = map.get(h);
            if (!arr) { arr = []; map.set(h, arr); }
            arr.push(i);
        }
        const used = new Set();
        for (const el of list) {
            const fp = el.dataset.stNsFp || '';
            const id = Number(el.getAttribute('mesid'));
            if (!fp) {
                if (Number.isFinite(id) && id >= 0 && id < total && !used.has(id)) {
                    el.dataset.stNsFp = floorHash(chat[id]);
                    used.add(id);
                }
                continue;
            }
            if (Number.isFinite(id) && id >= 0 && id < total && !used.has(id) && floorHash(chat[id]) === fp) {
                used.add(id);
                continue;
            }
            const cands = map.get(fp);
            const nid = cands ? cands.find((x) => !used.has(x)) : undefined;
            if (nid !== undefined) {
                used.add(nid);
                el.setAttribute('mesid', String(nid));
                const disp = el.querySelector('.mesIDDisplay');
                if (disp) disp.textContent = `#${nid}`;
            } else if (Number.isFinite(id) && id >= 0 && id < total && !used.has(id)) {
                // 内容被编辑导致指纹变化：保留当前位置并更新指纹
                el.dataset.stNsFp = floorHash(chat[id]);
                used.add(id);
            }
        }
    };

    const applyResync = (reason = 'resync') => {
        if (!stNsTieredEnabled()) { teardownActive(); return; }
        if (isPreviewActive()) { teardownActive(); return; }
        if (!Array.isArray(chat) || chat.length === 0) { teardownActive(); return; }
        if (isLoadingCritical()) {
            deferredPaveReason = reason || 'resync';
            return;
        }
        const total = chat.length;
        totalFloors = total;
        active = true;
        setTieredRootFlag(true);
        repairRealMesIds();
        const realIdSet = new Set();
        for (const el of getRealMes()) {
            const n = Number(el.getAttribute('mesid'));
            if (Number.isFinite(n) && n >= 0 && n < total) realIdSet.add(n);
        }
        const seen = new Set();
        const stale = [];
        chatEl.querySelectorAll(ST_NS_TIER_SEL).forEach((el) => {
            const id = Number(el.dataset.stNsMesid);
            if (!Number.isFinite(id) || id < 0 || id >= total || realIdSet.has(id) || seen.has(id)) {
                el.remove();
                return;
            }
            seen.add(id);
            if (el.dataset.stNsHash !== floorHash(chat[id])) stale.push({ el, id });
        });
        if (stale.length) {
            let idx = 0;
            const runRefresh = () => {
                if (!active || !stNsTieredEnabled()) return;
                const start = performance.now();
                while (idx < stale.length) {
                    const item = stale[idx++];
                    if (item.el.isConnected && Number(item.el.dataset.stNsMesid) === item.id) {
                        refreshPlaceholderFromChat(item.el, item.id);
                    }
                    if (performance.now() - start > 8) break;
                }
                if (idx < stale.length) requestAnimationFrame(runRefresh);
                else scheduleFrame();
            };
            requestAnimationFrame(runRefresh);
        }
        // 补齐缺失占位（pavePlaceholders 自身会跳过已有占位与真实楼层）
        pavePlaceholders(reason);
    };

    const resyncFromChatArray = (reason = 'resync') => {
        resyncReason = reason || resyncReason || 'resync';
        if (resyncTimer) return;
        resyncTimer = window.setTimeout(() => {
            resyncTimer = 0;
            const r = resyncReason;
            resyncReason = '';
            try { applyResync(r); } catch (err) { console.debug('[st-native-smooth] tiered resync apply error', err); }
        }, 0);
    };

    const upgradeFloorNow = (floor) => {
        const idx = Number(floor);
        if (!Number.isFinite(idx)) return false;
        const el = chatEl.querySelector(`${ST_NS_TIER_SEL}[data-st-ns-mesid="${idx}"]`);
        if (!el) return false;
        if (stNsSyncGateActive()) return false;
        const snap = globalThis.__stNsAnchor?.capture?.();
        globalThis.__stNsAnchor?.beginManual?.();
        const ok = upgradeToTier2(el);
        globalThis.__stNsAnchor?.restore?.(snap);
        globalThis.__stNsAnchor?.endManual?.();
        if (ok) {
            scheduleMoreLoaded();
            updateHud();
        }
        return ok;
    };

    const schedulePave = (reason = '') => {
        if (isPreviewActive()) { teardownActive(); return; }
        if (isLoadingCritical()) {
            // 全量加载 / CHAT_CHANGED 同步期间只登记，不碰 DOM 与主线程
            deferredPaveReason = reason || 'deferred';
            return;
        }
        deferredPaveReason = '';
        pavePlaceholders(reason);
    };

    const onChatChanged = () => {
        lastUserScrollAt = performance.now();
        if (!stNsTieredEnabled()) {
            teardownActive();
            return;
        }
        window.setTimeout(() => {
            if (!stNsTieredEnabled()) return;
            schedulePave('chat_changed');
        }, 0);
    };

    const onMessageDeleted = () => {
        if (!active) return;
        resyncFromChatArray('message_deleted');
    };
    const onMessageUpdated = () => {
        if (!active) return;
        updateHud();
        scheduleFrame();
    };

    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
    eventSource.on(event_types.MESSAGE_DELETED, onMessageDeleted);
    eventSource.on(event_types.MESSAGE_EDITED, onMessageUpdated);
    eventSource.on(event_types.MESSAGE_SWIPED, onMessageUpdated);
    eventSource.on(event_types.MESSAGE_SENT, onMessageUpdated);
    eventSource.on(event_types.MESSAGE_RECEIVED, onMessageUpdated);

    globalThis.__stNsTieredSchedulePave = (reason = '') => {
        try { schedulePave(reason); } catch (err) { console.debug('[st-native-smooth] tiered pave error', err); }
    };
    // 全量加载 / CHAT_CHANGED 同步结束后的统一恢复入口（由 stNsEmit finally、loadFullChatInBackground、安全重载调用）
    globalThis.__stNsOnChatSyncSettled = () => {
        try {
            if (isLoadingCritical()) return;
            if (deferredPaveReason) {
                const reason = deferredPaveReason;
                deferredPaveReason = '';
                if (stNsTieredEnabled() && Array.isArray(chat) && chat.length > 0) pavePlaceholders(reason);
            } else if (active) {
                updateHud();
                scheduleFrame();
            }
        } catch (err) {
            console.debug('[st-native-smooth] tiered settle resume error', err);
        }
    };
    globalThis.__stNsTieredResync = (reason = 'resync') => {
        try { resyncFromChatArray(reason); } catch (err) { console.debug('[st-native-smooth] tiered resync error', err); }
    };
    globalThis.__stNsTieredUpgradeFloor = (floor) => {
        try { return upgradeFloorNow(floor); } catch { return false; }
    };
    // 仅当楼层在视口附近时才升级为 Tier 2（供扩展事件回调使用，避免离屏占位被批量升级）
    globalThis.__stNsTieredUpgradeFloorIfNear = (floor) => {
        try {
            const idx = Number(floor);
            if (!Number.isFinite(idx) || !active || isLoadingCritical() || stNsSyncGateActive()) return false;
            if (idx < 0 || idx >= totalFloors) return false;
            const range = getVisibleFloorRange(2);
            if (idx < range.start || idx > range.end) return false;
            return upgradeFloorNow(idx);
        } catch { return false; }
    };
    globalThis.__stNsTieredRefreshFloor = (floor) => {
        try {
            const idx = Number(floor);
            if (!Number.isFinite(idx)) return false;
            const el = chatEl.querySelector(`${ST_NS_TIER_SEL}[data-st-ns-mesid="${idx}"]`);
            if (!el) return false;
            return refreshPlaceholderFromChat(el, idx);
        } catch { return false; }
    };
    globalThis.__stNsTieredTeardown = () => {
        try { teardownActive(); } catch { /* ignore */ }
    };
    globalThis.__stNsTieredIsActive = () => active;
    globalThis.__stNsTieredDebug = () => ({
        active,
        totalFloors,
        real: getRealMes().length,
        skel: getTieredPlaceholders().length,
        idleFor: Math.round(performance.now() - lastUserScrollAt),
        idleTimer: Boolean(idleTimer),
        frameRaf: Boolean(frameRaf),
        scrolling: isScrollingNow(),
        pause: shouldPauseTier2(),
        hasWork: hasUpgradeWork(),
        range: getVisibleFloorRange(1),
        budget: Number(settings.smartTruncationCount) || 25,
        previewActive: isPreviewActive(),
    });
    globalThis.__stNsTieredJumpToFloor = (floor) => {
        try { jumpToFloor(Number(floor)); } catch { /* ignore */ }
    };

    if (chatEl.querySelector(':scope > .mes:not([data-st-ns-chat-preview="1"])')) {
        if (stNsTieredEnabled()) {
            window.setTimeout(() => { if (stNsTieredEnabled()) schedulePave('init_existing'); }, 0);
        }
    }

    return () => {
        paveToken++;
        cancelChunkLoop();
        if (frameRaf) cancelAnimationFrame(frameRaf);
        if (idleTimer) clearTimeout(idleTimer);
        if (moreLoadedTimer) clearTimeout(moreLoadedTimer);
        if (hudRaf) cancelAnimationFrame(hudRaf);
        chatEl.removeEventListener('scroll', onTieredScroll);
        if (observer) observer.disconnect();
        try { eventSource.removeListener(event_types.CHAT_CHANGED, onChatChanged); } catch { /* ignore */ }
        try { eventSource.removeListener(event_types.MESSAGE_DELETED, onMessageDeleted); } catch { /* ignore */ }
        try { eventSource.removeListener(event_types.MESSAGE_EDITED, onMessageUpdated); } catch { /* ignore */ }
        try { eventSource.removeListener(event_types.MESSAGE_SWIPED, onMessageUpdated); } catch { /* ignore */ }
        try { eventSource.removeListener(event_types.MESSAGE_SENT, onMessageUpdated); } catch { /* ignore */ }
        try { eventSource.removeListener(event_types.MESSAGE_RECEIVED, onMessageUpdated); } catch { /* ignore */ }
        teardownActive();
        if (hudEl) { hudEl.remove(); hudEl = null; }
        delete globalThis.__stNsTieredSchedulePave;
        delete globalThis.__stNsTieredResync;
        delete globalThis.__stNsTieredUpgradeFloor;
        delete globalThis.__stNsTieredTeardown;
        delete globalThis.__stNsTieredIsActive;
        delete globalThis.__stNsTieredDebug;
        delete globalThis.__stNsTieredJumpToFloor;
    };
}

/**
 * 尾楼缓存秒开 + 后台加载完整 JSON + 发送/保存防呆保护 + 冷启动耗时诊断
 */
let pendingFullLoad = null;
let tailLoadToken = 0;
let tailSyncPillTimer = 0;

// 尾楼缓存后台补全/安全重载后，DOM 被 printMessages() 重建过；必须补发 CHAT_LOADED，
// 让前端助手（JS-Slash-Runner）等监听 chatLoaded 的扩展重新把 ```html 块挂载成 iframe，
// 否则新渲染出来的楼层会一直停留在原始前端代码块。
function emitChatLoadedAfterRerender() {
    try {
        const id = typeof this_chid !== 'undefined' ? this_chid : null;
        const character = (id !== null && typeof characters !== 'undefined' && characters?.[id]) ? characters[id] : null;
        return Promise.resolve(eventSource.emit(event_types.CHAT_LOADED, { detail: { id, character } }))
            .catch((err) => console.warn('[st-native-smooth] 补发 CHAT_LOADED 异常:', err));
    } catch (err) {
        console.warn('[st-native-smooth] 补发 CHAT_LOADED 异常:', err);
        return Promise.resolve();
    }
}

const bootMetrics = {
    extInitMs: Math.round(performance.now()),
    settingsLoadedMs: null,
    appReadyMs: null,
    firstChatMs: null,
    slowApis: [],
};

function recordStartupApi(urlStr, durationMs, note = '') {
    if (performance.now() > 45000) return;
    if (durationMs < 60 && !note) return;
    const cleanUrl = urlStr.replace(/^https?:\/\/[^/]+/, '');
    bootMetrics.slowApis.push({
        url: cleanUrl,
        ms: Math.round(durationMs),
        note,
    });
    bootMetrics.slowApis.sort((a, b) => b.ms - a.ms);
    if (bootMetrics.slowApis.length > 8) {
        bootMetrics.slowApis.length = 8;
    }
}

function applyCssSnapshotText(parsed) {
    if (!parsed || (!parsed.rootVarsCss && !parsed.stylesCss)) return;
    let el = document.getElementById('st_ns_css_snapshot');
    if (!el) {
        el = document.createElement('style');
        el.id = 'st_ns_css_snapshot';
        (document.head || document.documentElement).appendChild(el);
    }
    const cleanRootVars = stripTransientCssVars(parsed.rootVarsCss).trim();
    const cleanStylesCss = stripTransientCssVars(parsed.stylesCss);
    el.textContent = `${cleanRootVars ? `:root,body {\n${cleanRootVars}\n}\n` : ''}${cleanStylesCss}`;
    if (document.body && Array.isArray(parsed.bodyClasses)) {
        for (const cls of parsed.bodyClasses) {
            if (cls) document.body.classList.add(cls);
        }
    }
}

// 兼容修复历史快照：若已内联的 SSR 样式或旧快照里残留了运行时瞬时变量，启动时立即剔除
function sanitizeExistingSnapshotStyles() {
    for (const id of ['st_ns_ssr_css', 'st_ns_css_snapshot']) {
        const node = document.getElementById(id);
        if (!node) continue;
        const raw = node.textContent || '';
        const cleaned = stripTransientCssVars(raw);
        if (cleaned !== raw) node.textContent = cleaned;
    }
}

/**
 * CSS 样式快照预注入：优先同步从 localStorage 恢复，若超配额则从 IndexedDB 异步恢复
 */
function applyCssSnapshotEarly() {
    if (!settings.enabled || !settings.cssSnapshot) {
        document.getElementById('st_ns_css_snapshot')?.remove();
        document.getElementById('st_ns_ssr_css')?.remove();
        try { localStorage.removeItem(CSS_SNAPSHOT_KEY); } catch { /* ignore */ }
        return;
    }
    sanitizeExistingSnapshotStyles();
    // 若后端已通过 SSR 内联注入了 #st_ns_ssr_css，则无需重复注入 #st_ns_css_snapshot
    if (document.getElementById('st_ns_ssr_css')) {
        return;
    }
    try {
        const raw = localStorage.getItem(CSS_SNAPSHOT_KEY);
        if (raw) {
            applyCssSnapshotText(JSON.parse(raw));
            return;
        }
    } catch {
        // 忽略损坏的本地快照
    }
    // 兜底：若存在 IndexedDB 大容量样式快照，也尽量在首屏早期注入
    idbGetTailFast(CSS_SNAPSHOT_IDB_KEY, 80).then((parsed) => {
        if (parsed && !document.getElementById('st_ns_css_snapshot')) {
            applyCssSnapshotText(parsed);
        }
    }).catch(() => {});
}

function minifyCssSnippet(css) {
    return css
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function readStyleNodeCss(node) {
    if (!node) return '';
    const txt = node.textContent || '';
    if (txt.trim()) return txt;
    // 兼容通过 CSSStyleSheet.insertRule() 动态写入规则的样式表（如现代化界面）
    try {
        const rules = node.sheet?.cssRules;
        if (rules && rules.length > 0) {
            const parts = [];
            for (let i = 0; i < rules.length; i++) {
                parts.push(rules[i].cssText);
            }
            return parts.join('\n');
        }
    } catch { /* 忽略跨域样式表 */ }
    return '';
}

function countRealModernStyles() {
    let count = 0;
    const headStyles = document.head?.querySelectorAll('style') || [];
    for (const node of headStyles) {
        if (node.id === 'st_ns_css_snapshot' || node.id === 'st_ns_ssr_css') continue;
        if (readStyleNodeCss(node).includes('th-modern-')) {
            count++;
        }
    }
    return count;
}

function hasRealModernCoreStyleLoaded() {
    const headStyles = document.head?.querySelectorAll('style') || [];
    for (const node of headStyles) {
        if (node.id === 'st_ns_css_snapshot' || node.id === 'st_ns_ssr_css' || node.id === 'st_ns_ssr_lock') continue;
        const css = readStyleNodeCss(node);
        if (css.includes('th-modern-') && (css.includes('#nonQRFormItems') || css.includes('#send_form'))) {
            return true;
        }
    }
    return false;
}

function hasRealModernStyleLoaded() {
    return countRealModernStyles() >= 6 && hasRealModernCoreStyleLoaded();
}

function expectsModernStyleFromSnapshot() {
    if (document.getElementById('st_ns_ssr_css') || document.body?.classList?.contains('th-modern-enabled')) {
        return true;
    }
    try {
        const raw = localStorage.getItem(CSS_SNAPSHOT_KEY);
        if (!raw) return false;
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed?.bodyClasses) && parsed.bodyClasses.includes('th-modern-enabled');
    } catch {
        return false;
    }
}

let lastCapturedSnapSig = '';

function isNonCriticalDrawerCss(rawCss, nodeId = '') {
    if (nodeId && /acu_visualizer|bai_bai_toolkit|ta-console|mvu-module|acu-v2-theme/i.test(nodeId)) {
        return true;
    }
    // 跳过第三方可视化/数据库重型内部样式，保留现代化界面 (th-modern) 菜单与抽屉样式一并缓存
    if (rawCss.length > 20 * 1024 && (
        rawCss.includes('.acu-visualizer-surface')
        || rawCss.includes('.acu-wrapper.acu-dice-ui-root')
    )) {
        return true;
    }
    return false;
}

function captureCssSnapshot() {
    if (!settings.enabled || !settings.cssSnapshot) {
        document.getElementById('st_ns_css_snapshot')?.remove();
        try { localStorage.removeItem(CSS_SNAPSHOT_KEY); } catch { /* ignore */ }
        return;
    }
    try {
        // 关键保护：如果存在 SSR/旧快照或现代化界面标志，但本次真实样式尚未全部稳定加载完，
        // 绝不提前移除 #st_ns_ssr_css / #st_ns_css_snapshot！
        if ((document.getElementById('st_ns_css_snapshot') || document.getElementById('st_ns_ssr_css'))
            && expectsModernStyleFromSnapshot()
            && !hasRealModernStyleLoaded()) {
            return;
        }

        const varMap = new Map();
        for (const targetStyle of [document.documentElement?.style, document.body?.style, document.getElementById('chat')?.style]) {
            if (!targetStyle) continue;
            for (let i = 0; i < targetStyle.length; i++) {
                const prop = targetStyle[i];
                if (
                    prop
                    && prop.startsWith('--')
                    && !TRANSIENT_CSS_VAR_SET.has(prop)
                ) {
                    const val = targetStyle.getPropertyValue(prop);
                    if (val) varMap.set(prop, val.trim());
                }
            }
        }
        const varLines = Array.from(varMap.entries()).map(([k, v]) => `${k}:${v};`);

        // 采集 body 上的持久化主题/现代化界面激活类（排除打开抽屉、弹窗、拖拽等瞬态类）
        const bodyClasses = [];
        if (document.body) {
            for (const cls of document.body.classList) {
                if (cls.startsWith('th-modern-') && !/(?:open|active|drag|resiz|switch|clos|enter|modal|anim)/i.test(cls)) {
                    bodyClasses.push(cls);
                }
            }
        }

        const styleParts = [];
        let totalLen = 0;
        const styleNodes = [
            ...(document.head?.querySelectorAll('style') || []),
            ...(document.body?.querySelectorAll(':scope > style') || []),
        ];
        // 仅采集首屏可见框架（顶栏/聊天区/输入区/现代化主骨架/主题变量），将 SSR CSS 控制在 ~220KB 以内
        const modernCoreFirst = [];
        const modernFirst = [];
        const prioritized = [];
        const nytwLast = [];
        for (const node of styleNodes) {
            if (node.id === 'st_ns_css_snapshot' || node.id === 'st_ns_ssr_css' || node.id === 'st_ns_ssr_lock') continue;
            const rawCss = readStyleNodeCss(node);
            if (!rawCss.trim()) continue;
            if (rawCss.length > 64 * 1024 && rawCss.includes('data:font/')) continue;
            if (isNonCriticalDrawerCss(rawCss, node.id || '')) continue;
            const isNytw = String(node.id || '').startsWith('nytw');
            const isModern = rawCss.includes('th-modern-');
            if (!isModern && !isNytw && rawCss.length > 80 * 1024) continue;
            if (isNytw) {
                nytwLast.push(rawCss);
            } else if (isModern) {
                if (rawCss.includes('#nonQRFormItems') || rawCss.includes('#send_form') || rawCss.includes('#chat') || rawCss.includes('#top-settings-holder')) {
                    modernCoreFirst.push(rawCss);
                } else {
                    modernFirst.push(rawCss);
                }
            } else if (
                rawCss.includes('#top-settings-holder')
                || rawCss.includes('#send_form')
                || rawCss.includes('#sheld')
                || rawCss.includes('--SmartTheme')
                || rawCss.includes('#chat')
                || rawCss.includes('.mes_text')
                || rawCss.includes('.mes')
                || rawCss.includes('font-family')
                || rawCss.includes('mesid')
                || rawCss.includes('nytw')
            ) {
                prioritized.push(rawCss);
            }
        }
        const styleLimit = 900 * 1024;
        const nytwMinified = nytwLast.map(minifyCssSnippet).filter(Boolean);
        const nytwReserve = Math.max(24 * 1024, nytwMinified.reduce((acc, s) => acc + s.length, 0));
        const baseLimit = Math.max(0, styleLimit - Math.min(nytwReserve, 48 * 1024));
        for (const rawCss of [...modernCoreFirst, ...modernFirst, ...prioritized]) {
            const css = minifyCssSnippet(rawCss);
            if (!css || totalLen + css.length > baseLimit) continue;
            styleParts.push(css);
            totalLen += css.length;
        }
        for (const css of nytwMinified) {
            if (!css || totalLen + css.length > styleLimit) continue;
            styleParts.push(css);
            totalLen += css.length;
        }

        // 仅清理前端临时快照；保留 #st_ns_ssr_css 在 <head> 顶部作为持久兜底（优先级低于后加载的 #custom-style 与主题样式），
        // 避免启动期主题/扩展二次重插 <style> 时输入框短暂回退成原生样式；仅在主题/设置变更后移除旧 SSR 节点。
        document.getElementById('st_ns_css_snapshot')?.remove();

        const rootVarsCss = stripTransientCssVars(varLines.join(''));
        const stylesCss = stripTransientCssVars(styleParts.join('\n'));
        const snapSig = `${rootVarsCss.length}:${stylesCss.length}:${bodyClasses.join(',')}:${stylesCss.slice(0, 80)}:${stylesCss.slice(-80)}`;
        if (snapSig === lastCapturedSnapSig) {
            return;
        }
        lastCapturedSnapSig = snapSig;

        const snapshotObj = {
            rootVarsCss,
            stylesCss,
            bodyClasses,
            styleCount: styleParts.length,
            updatedAt: Date.now(),
        };
        const payload = JSON.stringify(snapshotObj);
        globalThis.__stNsSnapSizeKb = Math.max(1, Math.round(payload.length / 1024));

        // 同步首屏与菜单页完整样式快照给配套后端插件，用于首屏 HTML 零闪烁极速预压缩直出
        if (payload.length <= 1024 * 1024 && bodyClasses.length > 0) {
            fetch('/api/plugins/st-native-smooth-server/css-snapshot', {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                body: payload,
            }).catch(() => {});
        }

        try {
            if (payload.length <= CSS_SNAPSHOT_MAX_BYTES) {
                localStorage.setItem(CSS_SNAPSHOT_KEY, payload);
                globalThis.__stNsSnapError = '';
                return;
            }
            localStorage.removeItem(CSS_SNAPSHOT_KEY);
        } catch {
            // localStorage 配额不足时自动回退到 IndexedDB 存储
        }

        idbSetTail(CSS_SNAPSHOT_IDB_KEY, snapshotObj).then(() => {
            globalThis.__stNsSnapError = `IDB已缓存 ${globalThis.__stNsSnapSizeKb}KB`;
        }).catch(() => {
            globalThis.__stNsSnapError = '存储受限';
        });
    } catch {
        globalThis.__stNsSnapError = '采集失败';
    }
}

function installCssSnapshotLifecycle() {
    let snapTimer = 0;
    const scheduleCapture = (delayMs) => {
        clearTimeout(snapTimer);
        snapTimer = window.setTimeout(() => {
            const run = () => {
                captureCssSnapshot();
                const sumEl = document.getElementById('st_ns_boot_summary');
                if (sumEl) {
                    // 采集完成后若面板已渲染则刷新显示
                    document.getElementById('st_native_smooth_settings')?.dispatchEvent(new CustomEvent('st-ns-refresh-diag'));
                }
            };
            if (typeof requestIdleCallback === 'function') {
                requestIdleCallback(run, { timeout: 1500 });
            } else {
                run();
            }
        }, delayMs);
    };

    eventSource.once(event_types.SETTINGS_LOADED, () => {
        if (bootMetrics.settingsLoadedMs === null) {
            bootMetrics.settingsLoadedMs = Math.round(performance.now());
        }
    });

    eventSource.once(event_types.APP_READY, () => {
        if (bootMetrics.appReadyMs === null) {
            bootMetrics.appReadyMs = Math.round(performance.now());
        }
        // 等所有扩展启动完毕并注入最终样式后（APP_READY + 3.5s，且若开启了现代化界面需等真实样式全部就绪）再释放启动样式锁与滚动防跳锁
        const releaseBootLocksSafely = () => {
            try { globalThis.__stNsReleaseSsrLock?.(); } catch { /* ignore */ }
            try { globalThis.__stNsReleaseBootPin?.(); } catch { /* ignore */ }
        };
        window.setTimeout(() => {
            if (!expectsModernStyleFromSnapshot() || hasRealModernStyleLoaded()) {
                releaseBootLocksSafely();
                return;
            }
            const waitStart = Date.now();
            const waitTimer = window.setInterval(() => {
                const elapsed = Date.now() - waitStart;
                const realCount = countRealModernStyles();
                // 若 2.5s 后连 1 个真实 th-modern 样式块都未出现（例如用户已禁用/卸载现代化界面），提早释放锁避免干等 15s
                const likelyDisabled = elapsed >= 2500 && realCount === 0;
                if (hasRealModernStyleLoaded() || likelyDisabled || elapsed >= 15000) {
                    clearInterval(waitTimer);
                    window.setTimeout(releaseBootLocksSafely, 250);
                }
            }, 200);
        }, 3500);
        scheduleCapture(4500);
        window.setTimeout(() => scheduleCapture(200), 7500);
    });

    eventSource.on(event_types.CHAT_CHANGED, () => {
        if (bootMetrics.firstChatMs === null) {
            bootMetrics.firstChatMs = Math.round(performance.now());
        }
        scheduleCapture(5500);
    });

    // 监听主题、自定义 CSS 与设置更新，自动重新采集样式快照（无需手动清除）
    if (event_types.SETTINGS_UPDATED) {
        eventSource.on(event_types.SETTINGS_UPDATED, () => {
            scheduleCapture(1000);
        });
    }
    const attachCustomStyleObserver = () => {
        const customEl = document.getElementById('custom-style');
        if (!customEl || customEl.dataset.stNsObserved === '1') return;
        customEl.dataset.stNsObserved = '1';
        const styleObs = new MutationObserver(() => {
            if (globalThis.__stNsSsrLockReleased && (!expectsModernStyleFromSnapshot() || hasRealModernStyleLoaded())) {
                document.getElementById('st_ns_ssr_css')?.remove();
            }
            scheduleCapture(1000);
        });
        styleObs.observe(customEl, { childList: true, characterData: true, subtree: true });
    };
    attachCustomStyleObserver();
    eventSource.once(event_types.APP_READY, () => {
        attachCustomStyleObserver();
        const rootObs = new MutationObserver(() => scheduleCapture(1200));
        rootObs.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
        const chatElForVars = document.getElementById('chat');
        if (chatElForVars) {
            rootObs.observe(chatElForVars, { attributes: true, attributeFilter: ['style'] });
        }
        if (document.head) {
            const headObs = new MutationObserver((mutations) => {
                for (const m of mutations) {
                    const targetId = String(m.target?.id || '');
                    if (m.target?.tagName === 'STYLE' && !targetId.startsWith('st_ns_')) {
                        scheduleCapture(1200);
                        return;
                    }
                    for (const node of m.addedNodes) {
                        if (node?.tagName === 'STYLE' && !String(node.id || '').startsWith('st_ns_')) {
                            scheduleCapture(1200);
                            return;
                        }
                    }
                }
            });
            headObs.observe(document.head, { childList: true, subtree: true, characterData: true });
        }
        if (document.head) {
            const headStyleObs = new MutationObserver((muts) => {
                for (const m of muts) {
                    const t = m.target;
                    const el = t?.nodeType === 1 ? t : t?.parentElement;
                    if (el && (el.id === 'st_ns_ssr_css' || el.id === 'st_ns_css_snapshot' || el.id === 'st_ns_playlist_boot_css')) continue;
                    const touchedStyle = (el?.tagName === 'STYLE')
                        || Array.from(m.addedNodes || []).some((n) => n?.tagName === 'STYLE' && !String(n.id || '').startsWith('st_ns_'));
                    if (touchedStyle) {
                        scheduleCapture(2000);
                        break;
                    }
                }
            });
            headStyleObs.observe(document.head, { childList: true, characterData: true, subtree: true });
        }
    });

    // 监听前端助手“现代化界面”从远程 CDN 异步加载完成并向 <head> 注入真实 <style> 的时机，实现无缝交接与采集
    if (document.head && typeof MutationObserver === 'function') {
        let modernCaptured = hasRealModernStyleLoaded();
        let checkTimer = 0;
        const headMo = new MutationObserver(() => {
            if (modernCaptured || checkTimer) return;
            checkTimer = window.setTimeout(() => {
                checkTimer = 0;
                if (!modernCaptured && hasRealModernStyleLoaded()) {
                    modernCaptured = true;
                    headMo.disconnect();
                    scheduleCapture(800);
                }
            }, 350);
        });
        headMo.observe(document.head, { childList: true });
        setTimeout(() => {
            headMo.disconnect();
            clearTimeout(checkTimer);
            if (!modernCaptured) scheduleCapture(200);
        }, 12000);
    }
}

let tailDbPromise = null;
const tailMemCache = new Map();

function openTailCacheDb() {
    if (tailDbPromise) return tailDbPromise;
    tailDbPromise = new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
            tailDbPromise = null;
            reject(new Error('IndexedDB unavailable'));
            return;
        }
        let settled = false;
        const fail = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            tailDbPromise = null;
            reject(err);
        };
        const timer = setTimeout(() => {
            fail(new Error('IndexedDB open timeout'));
        }, 5000);

        const req = indexedDB.open(TAIL_CACHE_DB, 2);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(TAIL_CACHE_STORE)) {
                db.createObjectStore(TAIL_CACHE_STORE);
            }
            if (!db.objectStoreNames.contains(CDN_CACHE_STORE)) {
                db.createObjectStore(CDN_CACHE_STORE);
            }
        };
        req.onblocked = () => {
            fail(new Error('IndexedDB open blocked by another tab'));
        };
        req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => {
                try { db.close(); } catch { /* ignore */ }
                tailDbPromise = null;
            };
            db.onclose = () => { tailDbPromise = null; };
            if (settled) {
                // 若超时后才打开，立即关闭避免长期占锁
                try { db.close(); } catch { /* ignore */ }
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(db);
        };
        req.onerror = () => {
            fail(req.error || new Error('IndexedDB open failed'));
        };
    });
    return tailDbPromise;
}

async function idbCountTails() {
    try {
        const db = await openTailCacheDb();
        return await new Promise((resolve) => {
            const tx = db.transaction(TAIL_CACHE_STORE, 'readonly');
            const req = tx.objectStore(TAIL_CACHE_STORE).count();
            req.onsuccess = () => resolve(Number(req.result) || 0);
            req.onerror = () => resolve(0);
        });
    } catch {
        return 0;
    }
}

async function idbGetTail(key) {
    try {
        const db = await openTailCacheDb();
        return await new Promise((resolve) => {
            const tx = db.transaction(TAIL_CACHE_STORE, 'readonly');
            const store = tx.objectStore(TAIL_CACHE_STORE);
            const req = store.get(key);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
        });
    } catch {
        return null;
    }
}

async function idbGetTailFast(key, timeoutMs = 1800) {
    if (tailMemCache.has(key)) {
        return tailMemCache.get(key);
    }
    const res = await Promise.race([
        idbGetTail(key),
        new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    if (res) tailMemCache.set(key, res);
    return res;
}

async function idbSetTail(key, value) {
    const stored = slimTailEntry(value);
    if (key && stored) {
        tailMemCache.set(key, stored);
        saveLastTailLocal(key, stored);
    }
    try {
        const db = await openTailCacheDb();
        await new Promise((resolve) => {
            const tx = db.transaction(TAIL_CACHE_STORE, 'readwrite');
            const store = tx.objectStore(TAIL_CACHE_STORE);
            const req = store.put(stored, key);
            req.onsuccess = () => resolve();
            req.onerror = () => resolve();
        });
    } catch {
        // 隐私模式或存储受限时静默忽略
    }
}

async function idbDeleteTail(key) {
    if (!key) return;
    tailMemCache.delete(key);
    try {
        const raw = localStorage.getItem(LAST_TAIL_LS_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed?.key === key) localStorage.removeItem(LAST_TAIL_LS_KEY);
        }
    } catch { /* ignore */ }
    try {
        const db = await openTailCacheDb();
        await new Promise((resolve) => {
            const tx = db.transaction(TAIL_CACHE_STORE, 'readwrite');
            const store = tx.objectStore(TAIL_CACHE_STORE);
            const req = store.delete(key);
            req.onsuccess = () => resolve();
            req.onerror = () => resolve();
        });
    } catch { /* ignore */ }
}

function getTailCacheKey(avatarUrl, fileName) {
    const cleanFile = String(fileName || '').replace(/\.jsonl$/i, '');
    return `${USER_SCOPE_ID}::${avatarUrl || ''}::${cleanFile}::${ST_NS_CACHE_SCHEMA}-${ST_NS_PLUGIN_BUILD}`;
}

// === CDN 本地持久化缓存（拦截 fetch 与动态 script/link，命中后直接本地返回） ===
const cdnMemCache = new Map();
const cdnInflightFetches = new Map();
const cdnBlobUrlCache = new Map();
let cdnHitCount = 0;

function isCdnCacheableUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    if (rawUrl.startsWith('blob:') || rawUrl.startsWith('data:') || rawUrl.startsWith('/')) return false;
    try {
        const u = new URL(rawUrl, location.href);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
        if (u.origin === location.origin) return false;
        return CDN_CACHE_HOSTS.has(u.hostname);
    } catch {
        return false;
    }
}

function normalizeCdnUrl(rawUrl) {
    try {
        return new URL(rawUrl, location.href).href;
    } catch {
        return String(rawUrl || '');
    }
}

function isCdnRecordExpired(record) {
    if (!record || !record.cachedAt) return true;
    const ttlMs = (Number(settings.cdnCacheTtlHours) || 168) * 3600 * 1000;
    return (Date.now() - record.cachedAt) > ttlMs;
}

async function idbGetCdnEntry(url) {
    try {
        const db = await openTailCacheDb();
        return await new Promise((resolve) => {
            const tx = db.transaction(CDN_CACHE_STORE, 'readonly');
            const req = tx.objectStore(CDN_CACHE_STORE).get(url);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
        });
    } catch {
        return null;
    }
}

async function idbSetCdnEntry(url, entry) {
    try {
        const db = await openTailCacheDb();
        await new Promise((resolve) => {
            const tx = db.transaction(CDN_CACHE_STORE, 'readwrite');
            const req = tx.objectStore(CDN_CACHE_STORE).put(entry, url);
            req.onsuccess = () => resolve();
            req.onerror = () => resolve();
        });
    } catch {
        // 忽略存储配额限制
    }
}

async function idbGetCdnStats() {
    try {
        const db = await openTailCacheDb();
        return await new Promise((resolve) => {
            const tx = db.transaction(CDN_CACHE_STORE, 'readonly');
            const store = tx.objectStore(CDN_CACHE_STORE);
            const req = store.openCursor();
            let count = 0;
            let totalBytes = 0;
            req.onsuccess = () => {
                const cursor = req.result;
                if (cursor) {
                    count++;
                    totalBytes += Number(cursor.value?.size || cursor.value?.buffer?.byteLength || 0);
                    cursor.continue();
                } else {
                    resolve({ count, totalBytes });
                }
            };
            req.onerror = () => resolve({ count: 0, totalBytes: 0 });
        });
    } catch {
        return { count: 0, totalBytes: 0 };
    }
}

async function idbClearCdnCache() {
    cdnMemCache.clear();
    for (const blobUrl of cdnBlobUrlCache.values()) {
        try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
    }
    cdnBlobUrlCache.clear();
    cdnHitCount = 0;
    try {
        const db = await openTailCacheDb();
        await new Promise((resolve) => {
            const tx = db.transaction(CDN_CACHE_STORE, 'readwrite');
            const req = tx.objectStore(CDN_CACHE_STORE).clear();
            req.onsuccess = () => resolve();
            req.onerror = () => resolve();
        });
    } catch { /* ignore */ }
}

async function prewarmCdnMemCache() {
    if (!settings.enabled) return;
    try {
        const db = await openTailCacheDb();
        await new Promise((resolve) => {
            const tx = db.transaction(CDN_CACHE_STORE, 'readonly');
            const req = tx.objectStore(CDN_CACHE_STORE).openCursor();
            let loadedBytes = 0;
            req.onsuccess = () => {
                const cursor = req.result;
                if (!cursor) { resolve(); return; }
                const entry = cursor.value;
                if (entry && !isCdnRecordExpired(entry) && loadedBytes < 16 * 1024 * 1024) {
                    cdnMemCache.set(cursor.key, entry);
                    loadedBytes += Number(entry.size || 0);
                }
                cursor.continue();
            };
            req.onerror = () => resolve();
        });
    } catch { /* ignore */ }
}

function rewriteCssRelativeUrls(cssText, baseUrl) {
    return cssText.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, quote, rel) => {
        const trimmed = rel.trim();
        if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:') || trimmed.startsWith('#') || /^[a-z]+:/i.test(trimmed)) {
            return match;
        }
        try {
            const abs = new URL(trimmed, baseUrl).href;
            return `url(${quote}${abs}${quote})`;
        } catch {
            return match;
        }
    });
}

function getOrCreateCdnBlobUrl(url, entry, kind) {
    const cacheKey = `${kind}::${url}`;
    if (cdnBlobUrlCache.has(cacheKey)) return cdnBlobUrlCache.get(cacheKey);

    let blob;
    if (kind === 'css') {
        const text = new TextDecoder().decode(entry.buffer);
        const rewritten = rewriteCssRelativeUrls(text, url);
        blob = new Blob([rewritten], { type: 'text/css; charset=utf-8' });
    } else {
        blob = new Blob([entry.buffer], { type: entry.contentType || 'application/javascript; charset=utf-8' });
    }
    const blobUrl = URL.createObjectURL(blob);
    cdnBlobUrlCache.set(cacheKey, blobUrl);
    return blobUrl;
}

const thScriptQueue = [];
let thStaggerTimer = 0;
let thStaggerStarted = false;
const TH_PRIORITY_KEYWORDS = ['现代化界面', '菜单精简器', '通信内核', '控制台'];

function scheduleThScriptQueue() {
    if (thStaggerStarted || thScriptQueue.length === 0) return;
    thStaggerStarted = true;
    const pump = () => {
        const item = thScriptQueue.shift();
        if (!item) {
            thStaggerStarted = false;
            return;
        }
        const { node, savedSrc, savedSrcdoc } = item;
        if (node && node.isConnected) {
            if (savedSrc !== null) node.setAttribute('src', savedSrc);
            if (savedSrcdoc !== null) node.setAttribute('srcdoc', savedSrcdoc);
        }
        if (thScriptQueue.length > 0) {
            thStaggerTimer = window.setTimeout(() => {
                if (typeof requestIdleCallback === 'function') {
                    requestIdleCallback(pump, { timeout: 300 });
                } else {
                    pump();
                }
            }, 120);
        } else {
            thStaggerStarted = false;
        }
    };
    thStaggerTimer = window.setTimeout(() => {
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(pump, { timeout: 500 });
        } else {
            pump();
        }
    }, 350);
}

function maybeStaggerThScriptIframe(node) {
    // 禁用对 TH-script--* iframe 的 src/srcdoc 剥离与延迟：
    // 避免前端助手脚本（如骰子前端、数据库助手联动脚本）错过 APP_READY/CHAT_CHANGED 或 blob URL 被提前 revoke
    return;
}

function installCdnLocalCache() {
    if (globalThis.__stNsCdnCacheInstalled) return;
    globalThis.__stNsCdnCacheInstalled = true;

    const rawFetch = globalThis.fetch.bind(globalThis);

    // 启动时异步将 IndexedDB 中的 CDN 缓存预热到内存，保证同步 <script>/<link> 插入时 0ms 命中
    prewarmCdnMemCache();

    const saveResponseToCdnCache = async (url, res) => {
        try {
            if (!res || !res.ok || res.type === 'opaque') return;
            const lenHeader = Number(res.headers.get('content-length') || 0);
            if (lenHeader > CDN_CACHE_MAX_BYTES) return;
            const buffer = await res.clone().arrayBuffer();
            if (!buffer || buffer.byteLength === 0 || buffer.byteLength > CDN_CACHE_MAX_BYTES) return;
            const entry = {
                buffer,
                contentType: res.headers.get('content-type') || 'application/octet-stream',
                size: buffer.byteLength,
                cachedAt: Date.now(),
            };
            cdnMemCache.set(url, entry);
            await idbSetCdnEntry(url, entry);
        } catch {
            // 忽略跨域或流读取异常
        }
    };

    const fetchAndCacheCdn = (url, input, init) => {
        if (cdnInflightFetches.has(url)) return cdnInflightFetches.get(url);
        const p = rawFetch(input, init).then(async (res) => {
            if (res && res.ok && res.type !== 'opaque') {
                await saveResponseToCdnCache(url, res);
            }
            return res;
        }).finally(() => {
            cdnInflightFetches.delete(url);
        });
        cdnInflightFetches.set(url, p);
        return p;
    };

    const MANIFEST_CACHE_PREFIX = 'st_ns_manifest_cache_v1::';
    const isManifestUpdateCheckUrl = (rawUrl) => {
        if (!rawUrl || typeof rawUrl !== 'string') return false;
        return /^https?:\/\/(?:gitlab\.com\/api\/v4\/projects\/.+manifest\.json|cdn\.jsdmirror\.com\/.+manifest\.json)/i.test(rawUrl);
    };

    // 1. 拦截 window.fetch 对 CDN 及第三方扩展检查更新的请求
    globalThis.fetch = async function stNsCdnFetch(input, init) {
        if (!settings.enabled || !settings.cdnLocalCache) {
            return rawFetch(input, init);
        }
        const method = String(init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
        const rawUrl = typeof input === 'string' ? input : (input?.url || '');

        // 对外部扩展检查更新的 manifest.json 请求做 12 小时本地缓存，避免 429/421 限流报错拖慢冷启动
        if (method === 'GET' && isManifestUpdateCheckUrl(rawUrl)) {
            const cleanUrl = rawUrl.split('?')[0];
            const lsKey = MANIFEST_CACHE_PREFIX + cleanUrl;
            try {
                const cachedRaw = localStorage.getItem(lsKey);
                if (cachedRaw) {
                    const cached = JSON.parse(cachedRaw);
                    if (cached && (Date.now() - cached.ts) < 12 * 3600 * 1000) {
                        return new Response(cached.body || '{}', {
                            status: 200,
                            headers: { 'Content-Type': 'application/json', 'X-ST-Native-Smooth-Cache': 'MANIFEST-HIT' },
                        });
                    }
                }
            } catch { /* ignore */ }

            try {
                const res = await rawFetch(input, init);
                if (res.ok) {
                    const text = await res.clone().text();
                    try { localStorage.setItem(lsKey, JSON.stringify({ ts: Date.now(), body: text })); } catch { /* ignore */ }
                    return res;
                }
                // 429 / 421 限流时静默返回本地降级响应并缓存 1 小时，避免控制台报错
                const fallbackBody = JSON.stringify({ version: '0.0.0', cached_fallback: true });
                try { localStorage.setItem(lsKey, JSON.stringify({ ts: Date.now() - 11 * 3600 * 1000, body: fallbackBody })); } catch { /* ignore */ }
                return new Response(fallbackBody, { status: 200, headers: { 'Content-Type': 'application/json' } });
            } catch {
                return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
        }

        if (method !== 'GET' || !isCdnCacheableUrl(rawUrl)) {
            return rawFetch(input, init);
        }

        const url = normalizeCdnUrl(rawUrl);
        let entry = cdnMemCache.get(url);
        if (!entry || isCdnRecordExpired(entry)) {
            const idbEntry = await Promise.race([
                idbGetCdnEntry(url),
                new Promise((resolve) => setTimeout(() => resolve(null), 200)),
            ]);
            if (idbEntry && !isCdnRecordExpired(idbEntry)) {
                entry = idbEntry;
                cdnMemCache.set(url, entry);
            } else {
                entry = null;
            }
        }

        if (entry && entry.buffer) {
            cdnHitCount++;
            return new Response(entry.buffer.slice(0), {
                status: 200,
                statusText: 'OK',
                headers: {
                    'Content-Type': entry.contentType || 'application/octet-stream',
                    'X-ST-Native-Smooth-Cache': 'HIT',
                },
            });
        }

        return fetchAndCacheCdn(url, input, init);
    };

    // 2. 拦截动态插入的 <script src="CDN"> 与 <link rel="stylesheet" href="CDN">
    const prewarmUrlInBackground = (url) => {
        if (cdnMemCache.has(url) || cdnInflightFetches.has(url)) return;
        const run = () => {
            idbGetCdnEntry(url).then((existing) => {
                if (existing && !isCdnRecordExpired(existing)) {
                    cdnMemCache.set(url, existing);
                    return;
                }
                fetchAndCacheCdn(url, url, { mode: 'cors', credentials: 'omit' }).catch(() => {});
            });
        };
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(run, { timeout: 2500 });
        } else {
            setTimeout(run, 300);
        }
    };

    const interceptCdnDomNode = (node) => {
        if (!settings.enabled || !settings.cdnLocalCache) return;
        if (!node || node.nodeType !== 1) return;
        const tag = node.tagName;
        if (tag === 'SCRIPT') {
            const rawSrc = node.getAttribute('src') || node.src;
            if (!isCdnCacheableUrl(rawSrc)) return;
            const url = normalizeCdnUrl(rawSrc);
            const entry = cdnMemCache.get(url);
            if (entry && !isCdnRecordExpired(entry) && entry.buffer) {
                cdnHitCount++;
                node.removeAttribute('integrity');
                node.setAttribute('data-st-ns-cdn-orig', url);
                node.src = getOrCreateCdnBlobUrl(url, entry, 'js');
            } else {
                prewarmUrlInBackground(url);
            }
        } else if (tag === 'LINK') {
            const rel = String(node.getAttribute('rel') || '').toLowerCase();
            if (rel !== 'stylesheet') return;
            const rawHref = node.getAttribute('href') || node.href;
            if (!isCdnCacheableUrl(rawHref)) return;
            const url = normalizeCdnUrl(rawHref);
            const entry = cdnMemCache.get(url);
            if (entry && !isCdnRecordExpired(entry) && entry.buffer) {
                cdnHitCount++;
                node.removeAttribute('integrity');
                node.setAttribute('data-st-ns-cdn-orig', url);
                node.href = getOrCreateCdnBlobUrl(url, entry, 'css');
            } else {
                prewarmUrlInBackground(url);
            }
        } else if (tag === 'IFRAME') {
            maybeStaggerThScriptIframe(node);
        }
    };

    const origAppendChild = Node.prototype.appendChild;
    Node.prototype.appendChild = function stNsAppendChild(child) {
        interceptCdnDomNode(child);
        return origAppendChild.call(this, child);
    };

    const origInsertBefore = Node.prototype.insertBefore;
    Node.prototype.insertBefore = function stNsInsertBefore(newNode, refNode) {
        interceptCdnDomNode(newNode);
        return origInsertBefore.call(this, newNode, refNode);
    };
}

/**
 * 后台 Web Worker：将 43MB+ 超大 JSON 的网络读取与 JSON.parse 移出主线程，
 * 避免阻塞 UI 渲染与输入响应；全量模式分片回传，预缓存模式仅回传最后几楼。
 */
let jsonWorker = null;
let jsonWorkerReqId = 0;
const jsonWorkerCallbacks = new Map();

function getJsonWorker() {
    if (jsonWorker) return jsonWorker;
    if (typeof Worker !== 'function' || typeof Blob !== 'function') return null;

    const workerCode = `
        self.onmessage = async (e) => {
            const { reqId, url, fetchInit, mode, tailCount } = e.data;
            try {
                const res = await fetch(url, fetchInit);
                if (!res.ok) throw new Error('HTTP ' + res.status);
                const chatRev = res.headers.get('X-ST-NS-Chat-Rev') || '';
                const chatBase = res.headers.get('X-ST-NS-Chat-Base') || '';
                const data = await res.json();
                if (!Array.isArray(data) || data.length === 0) {
                    self.postMessage({ reqId, type: 'done', empty: true, chatRev, chatBase });
                    return;
                }
                const header = data[0];
                const total = data.length - 1;
                if (mode === 'tail') {
                    const tail = data.slice(1).slice(-(tailCount || 6));
                    self.postMessage({ reqId, type: 'tail', header, tail, totalCount: total, chatRev, chatBase });
                    return;
                }
                // 全量模式：分片回传，每片短暂让出主线程渲染帧，防止连续 structuredClone 掉帧
                const CHUNK = 120;
                const normalizeSlice = (arr) => {
                    for (let j = 0; j < arr.length; j++) {
                        const m = arr[j];
                        if (m && m.extra && !Array.isArray(m.extra.media)) {
                            m.extra.media = [];
                        }
                    }
                    return arr;
                };
                if (total <= CHUNK) {
                    self.postMessage({ reqId, type: 'chunk', header, messages: normalizeSlice(data.slice(1)), isLast: true, chatRev, chatBase });
                    return;
                }
                for (let i = 1; i < data.length; i += CHUNK) {
                    const slice = normalizeSlice(data.slice(i, i + CHUNK));
                    const isLast = (i + CHUNK) >= data.length;
                    self.postMessage({
                        reqId,
                        type: 'chunk',
                        header: i === 1 ? header : null,
                        messages: slice,
                        isLast,
                        chatRev: i === 1 ? chatRev : '',
                        chatBase: i === 1 ? chatBase : '',
                    });
                    if (!isLast) {
                        await new Promise((r) => setTimeout(r, 8));
                    }
                }
            } catch (err) {
                self.postMessage({ reqId, type: 'error', message: err?.message || 'Worker fetch failed' });
            }
        };
    `;

    try {
        const blob = new Blob([workerCode], { type: 'application/javascript' });
        const blobUrl = URL.createObjectURL(blob);
        jsonWorker = new Worker(blobUrl);
        URL.revokeObjectURL(blobUrl);

        jsonWorker.onmessage = (e) => {
            const msg = e.data;
            const cb = jsonWorkerCallbacks.get(msg?.reqId);
            if (!cb) return;

            if (msg.type === 'error') {
                jsonWorkerCallbacks.delete(msg.reqId);
                cb.reject(new Error(msg.message));
            } else if (msg.type === 'done' && msg.empty) {
                jsonWorkerCallbacks.delete(msg.reqId);
                const emptyArr = msg.mode === 'tail' ? null : [];
                if (emptyArr && msg.chatRev) {
                    Object.defineProperty(emptyArr, '__stNsChatRev', { value: msg.chatRev, enumerable: false });
                }
                if (emptyArr && msg.chatBase) {
                    Object.defineProperty(emptyArr, '__stNsChatBase', { value: msg.chatBase, enumerable: false });
                }
                cb.resolve(emptyArr);
            } else if (msg.type === 'tail') {
                jsonWorkerCallbacks.delete(msg.reqId);
                cb.resolve({ header: msg.header, tail: msg.tail, totalCount: msg.totalCount, chatRev: msg.chatRev || '', chatBase: msg.chatBase || '' });
            } else if (msg.type === 'chunk') {
                if (msg.chatRev && !cb.chatRev) cb.chatRev = msg.chatRev;
                if (msg.chatBase && !cb.chatBase) cb.chatBase = msg.chatBase;
                if (msg.header && !cb.header) cb.header = msg.header;
                if (Array.isArray(msg.messages)) {
                    for (let i = 0; i < msg.messages.length; i++) {
                        cb.messages.push(msg.messages[i]);
                    }
                }
                if (msg.isLast) {
                    jsonWorkerCallbacks.delete(msg.reqId);
                    const resultArr = cb.header ? [cb.header, ...cb.messages] : cb.messages;
                    if (cb.chatRev) {
                        Object.defineProperty(resultArr, '__stNsChatRev', { value: cb.chatRev, enumerable: false });
                    }
                    if (cb.chatBase) {
                        Object.defineProperty(resultArr, '__stNsChatBase', { value: cb.chatBase, enumerable: false });
                    }
                    cb.resolve(resultArr);
                }
            }
        };

        jsonWorker.onerror = () => {
            for (const [id, cb] of jsonWorkerCallbacks.entries()) {
                cb.reject(new Error('Worker runtime error'));
                jsonWorkerCallbacks.delete(id);
            }
            jsonWorker = null;
        };

        return jsonWorker;
    } catch {
        jsonWorker = null;
        return null;
    }
}

function serializeHeaders(headers) {
    if (!headers) return {};
    if (headers instanceof Headers) {
        const obj = {};
        headers.forEach((v, k) => { obj[k] = v; });
        return obj;
    }
    return { ...headers };
}

function fetchChatViaWorker(urlStr, init, mode = 'full', tailCount = TAIL_CACHE_COUNT) {
    const worker = getJsonWorker();
    if (!worker) return null;

    const absUrl = new URL(urlStr, globalThis.location.href).href;
    const reqId = ++jsonWorkerReqId;
    const fetchInit = {
        method: 'POST',
        headers: serializeHeaders(init?.headers),
        body: init?.body,
        credentials: 'same-origin',
        cache: 'no-cache',
    };

    return new Promise((resolve, reject) => {
        jsonWorkerCallbacks.set(reqId, {
            mode,
            header: null,
            messages: [],
            chatRev: '',
            chatBase: '',
            resolve,
            reject,
        });
        worker.postMessage({ reqId, url: absUrl, fetchInit, mode, tailCount });
    });
}

function setTailSyncStatus(state, text) {
    if (tailSyncPillTimer) {
        clearTimeout(tailSyncPillTimer);
        tailSyncPillTimer = 0;
    }

    setRootFlag('stNsSyncing', state === 'syncing');

    let pill = document.getElementById('st_ns_sync_pill');
    if (state === 'hidden') {
        if (pill) {
            pill.classList.remove('is-visible');
            tailSyncPillTimer = window.setTimeout(() => {
                if (pill && !pill.classList.contains('is-visible')) {
                    pill.style.display = 'none';
                }
            }, 220);
        }
        return;
    }

    if (!pill) {
        const host = document.getElementById('form_sheld') || document.getElementById('send_form')?.parentElement;
        if (!host) return;
        pill = document.createElement('div');
        pill.id = 'st_ns_sync_pill';
        pill.className = 'st-ns-sync-pill';
        pill.innerHTML = '<span class="st-ns-sync-dot" aria-hidden="true"></span><span class="st-ns-sync-text"></span>';
        host.insertBefore(pill, host.firstChild);
    }

    const cleanText = String(text || '').replace(/^[\s⚡🔄✅⏳📥⚠️]+/u, '').trim();
    const textEl = pill.querySelector('.st-ns-sync-text');
    if (textEl) {
        textEl.textContent = cleanText;
    } else {
        pill.textContent = cleanText;
    }

    pill.dataset.state = state;
    pill.style.display = 'inline-flex';
    // 下一帧触发过渡动画
    requestAnimationFrame(() => {
        if (pill && pill.style.display !== 'none') {
            pill.classList.add('is-visible');
        }
    });

    if (state === 'ready' || state === 'error') {
        tailSyncPillTimer = window.setTimeout(() => {
            if (!pill) return;
            pill.classList.remove('is-visible');
            tailSyncPillTimer = window.setTimeout(() => {
                if (pill && !pill.classList.contains('is-visible')) {
                    pill.style.display = 'none';
                }
            }, 220);
        }, state === 'ready' ? 1800 : 3500);
    }
}

function stNsStoreTailCache(key, header, tailMsgs, totalCount, baseHash) {
    if (!key || !header || !Array.isArray(tailMsgs) || tailMsgs.length === 0) return null;
    // 把内容哈希一并写进尾楼缓存：页面启动时酒馆可能在扩展激活前就已原生加载完聊天（/api/chats/get 未经过包装器），
    // 此时可从本地尾楼缓存直接恢复 base，避免后续保存缺少 X-ST-NS-Chat-Base 被服务端 409(stale_base/base_missing) 拒绝
    const resolvedBase = String(baseHash || stNsGetChatBase(key) || tailMemCache.get(key)?.baseHash || '');
    const entry = {
        header,
        tail: tailMsgs.slice(-TAIL_CACHE_COUNT),
        totalCount: Number(totalCount) || 0,
        updatedAt: Date.now(),
    };
    if (resolvedBase) entry.baseHash = resolvedBase;
    try { tailMemCache.set(key, entry); } catch { /* ignore */ }
    try { saveLastTailLocal(key, entry); } catch { /* ignore */ }
    try { idbSetTail(key, entry); } catch { /* ignore */ }
    return entry;
}

// ===================== 删楼未落盘日志 =====================
// 酒馆 deleteMessage 只调用 saveChatDebounced()（1000ms 防抖），刷新/关闭页面时不会 flush 未触发的定时器；
// 即便扩展在 MESSAGE_DELETED 时立即保存，超大聊天上传耗时数秒期间用户立刻刷新仍可能打断请求。
// 这里在删楼瞬间把“删后状态 + 被删楼层指纹”同步写入 localStorage，下次打开该聊天并拿到服务端完整记录后，
// 若发现磁盘仍是删前记录（长度 = 删后长度 + 1 且指纹完全吻合），自动重新应用这次删除并立即保存。
const STNS_DEL_JOURNAL_KEY = 'stns_del_journal_v1';
const STNS_DEL_JOURNAL_TTL = 10 * 60 * 1000;
// 删楼日志专用楼层指纹（不含 swipe_id：同一楼层在不同加载路径下 swipe_id 可能为 0/undefined，会导致误判不匹配）
function stNsJournalFp(msg) {
    if (!msg) return '';
    const txt = typeof msg.mes === 'string' ? msg.mes : '';
    return `${msg.send_date || ''}|${msg.is_user ? 1 : 0}|${txt.length}|${txt.slice(0, 64)}|${txt.slice(-64)}`;
}
function stNsWriteDeleteJournal(j) {
    try { localStorage.setItem(STNS_DEL_JOURNAL_KEY, JSON.stringify(j)); } catch { /* ignore */ }
}
function stNsReadDeleteJournal() {
    try {
        const raw = localStorage.getItem(STNS_DEL_JOURNAL_KEY);
        if (!raw) return null;
        const j = JSON.parse(raw);
        if (!j || typeof j !== 'object' || !j.key) return null;
        if (Date.now() - (Number(j.ts) || 0) > STNS_DEL_JOURNAL_TTL) {
            localStorage.removeItem(STNS_DEL_JOURNAL_KEY);
            return null;
        }
        return j;
    } catch { return null; }
}
function stNsClearDeleteJournal(tailKey) {
    try {
        const j = stNsReadDeleteJournal();
        if (!j || !tailKey || j.key === tailKey) localStorage.removeItem(STNS_DEL_JOURNAL_KEY);
    } catch { /* ignore */ }
}
// 已加载楼层数映射：base_missing 自愈重试前用来判断磁盘是否仍与本页加载时一致（未被其他端改动）
function stNsLoadedLenMap() {
    return globalThis.__stNsChatLoadedLenMap instanceof Map
        ? globalThis.__stNsChatLoadedLenMap
        : (globalThis.__stNsChatLoadedLenMap = new Map());
}
function stNsSetChatLoadedLen(key, len) {
    if (!key || !Number.isFinite(Number(len))) return;
    stNsLoadedLenMap().set(key, Number(len));
}
function stNsGetChatLoadedLen(key) {
    const v = key ? stNsLoadedLenMap().get(key) : undefined;
    return Number.isFinite(v) ? v : -1;
}

// 尝试对当前已加载完成的聊天补做“上次被刷新打断的删楼”
function stNsTryApplyDeleteJournal(tailKey, avatar, file) {
    const j = stNsReadDeleteJournal();
    if (!j || j.key !== tailKey) return false;
    try {
        if (pendingFullLoad || globalThis.__stNsPreviewActive) return false;
        if (typeof selected_group !== 'undefined' && selected_group) return false;
        if (typeof this_chid === 'undefined' || !characters?.[this_chid]) return false;
        const ch = characters[this_chid];
        if (ch.avatar !== avatar || ch.chat !== file) return false;
        if (!Array.isArray(chat) || chat.length < j.postLen) return false;
        if (chat.length === j.postLen) {
            // 磁盘已是删后状态：删楼已成功落盘，清掉日志
            stNsClearDeleteJournal(tailKey);
            return false;
        }
        if (chat.length !== j.postLen + 1) return false; // 仍在加载残片，或聊天内容已变化
        if (!(j.deletedIdx >= 0 && j.deletedIdx <= j.postLen) || stNsJournalFp(chat[j.deletedIdx]) !== j.deletedFp) return false;
        if (j.postLen > 0) {
            // 删后最后一楼：删的是尾楼时在 postLen-1，删的是中间楼层时原最后一楼仍在 postLen 处
            const expectedLastIdx = j.deletedIdx < j.postLen ? j.postLen : j.postLen - 1;
            if (stNsJournalFp(chat[expectedLastIdx]) !== j.lastPostFp) return false;
        }
        if (j.prevFp && j.deletedIdx > 0 && stNsJournalFp(chat[j.deletedIdx - 1]) !== j.prevFp) return false;
        // 命中：服务器仍是删前记录（删楼保存被刷新/关闭打断）→ 重新应用删除并立即保存
        chat.splice(j.deletedIdx, 1);
        try {
            const chatEl = document.getElementById('chat');
            if (chatEl) {
                const mesEl = chatEl.querySelector(`:scope > .mes[mesid="${j.deletedIdx}"]`);
                if (mesEl) mesEl.remove();
                chatEl.querySelectorAll(':scope > .mes').forEach((el) => {
                    const id = Number(el.getAttribute('mesid'));
                    if (Number.isFinite(id) && id > j.deletedIdx) {
                        const nid = id - 1;
                        el.setAttribute('mesid', String(nid));
                        if (el.dataset) el.dataset.mesid = String(nid);
                        const idDisplay = el.querySelector('.mesIDDisplay');
                        if (idDisplay) idDisplay.textContent = `#${nid}`;
                    }
                });
            }
        } catch { /* ignore */ }
        const cKey = `char:${String(avatar)}:${String(file)}`;
        const baseNow = stNsGetChatBase(cKey);
        stNsStoreTailCache(tailKey, {
            chat_metadata: { ...(chat_metadata || {}) },
            user_name: 'unused',
            character_name: 'unused',
        }, chat.slice(-TAIL_CACHE_COUNT), chat.length, baseNow);
        stNsSetChatLoadedLen(cKey, chat.length);
        globalThis.__stNsTailDeleteUntil = Math.max(globalThis.__stNsTailDeleteUntil || 0, Date.now() + 30000);
        setTimeout(() => {
            try {
                const saveFn = globalThis.SillyTavern?.getContext?.()?.saveChat;
                if (typeof saveFn === 'function') saveFn();
            } catch { /* ignore */ }
        }, 60);
        try { globalThis.toastr?.info?.('已恢复刚才的删楼操作', '酒馆伴侣', { timeOut: 2600, preventDuplicates: true }); } catch { /* ignore */ }
        return true;
    } catch { return false; }
}
function stNsScheduleApplyDeleteJournal(tailKey, avatar, file, tries = 24) {
    try {
        const j = stNsReadDeleteJournal();
        if (!j || j.key !== tailKey) return;
        if (stNsTryApplyDeleteJournal(tailKey, avatar, file)) return;
        if (tries <= 0) return;
        setTimeout(() => stNsScheduleApplyDeleteJournal(tailKey, avatar, file, tries - 1), 150);
    } catch { /* ignore */ }
}

function saveCurrentChatTailDebounced() {
    if (pendingFullLoad) return;
    if (!settings.enabled || !settings.tailCacheInstantLoad) return;
    if (typeof this_chid === 'undefined' || !characters[this_chid]) return;
    const avatar = characters[this_chid].avatar;
    const file = characters[this_chid].chat;
    if (!avatar || !file || !Array.isArray(chat) || chat.length === 0) return;

    const header = {
        chat_metadata: { ...(chat_metadata || {}) },
        user_name: 'unused',
        character_name: 'unused',
    };
    const key = getTailCacheKey(avatar, file);
    stNsStoreTailCache(key, header, chat.slice(-TAIL_CACHE_COUNT), chat.length, stNsGetChatBase(`char:${avatar}:${file}`));
}

function installTailCacheInstantLoad() {
    if (globalThis.__stNsTailFetchInstalled) return;
    globalThis.__stNsTailFetchInstalled = true;

    const origFetch = globalThis.fetch.bind(globalThis);
    globalThis.__stNsOrigFetch = origFetch;
    let activeChatGetInFlight = 0;
    let tailOnlyCorruptedKey = '';
    globalThis.__stNsIsChatLoading = () => Boolean(
        pendingFullLoad
        || activeChatGetInFlight > 0
        || (globalThis.__stNsPreviewApplied && document.querySelector('#chat > .mes[data-st-ns-chat-preview="1"]')),
    );

    // 专用绕过尾楼缓存安全重载：直连服务端拉取完整 .jsonl，兼容单聊/群聊，保留输入草稿与非底部阅读位置
    globalThis.__stNsReloadCurrentChatFromServer = async (checkStillValidFn = null) => {
        const isGroup = Boolean(selected_group);
        const curFile = getCurrentChatId?.() || '';
        const ch = (!isGroup && typeof this_chid !== 'undefined') ? characters?.[this_chid] : null;
        if (!curFile || (!isGroup && !ch?.avatar)) return false;

        // 快照保留用户输入草稿与阅读滚动位置
        const ta = document.getElementById('send_textarea');
        const draftVal = ta ? ta.value : '';
        const draftStart = ta ? ta.selectionStart : null;
        const draftEnd = ta ? ta.selectionEnd : null;
        const chatEl = document.getElementById('chat');
        const wasNearBottom = !chatEl || (chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight <= 220);
        let anchorMesId = null;
        if (!wasNearBottom && chatEl) {
            const topEdge = chatEl.getBoundingClientRect().top + 8;
            const nodes = chatEl.querySelectorAll(':scope > .mes:not(.st-ns-attach-mes)');
            for (const el of nodes) {
                const rect = el.getBoundingClientRect();
                if (rect.bottom >= topEdge) {
                    anchorMesId = el.getAttribute('mesid');
                    break;
                }
            }
        }

        const endpoint = isGroup ? '/api/chats/group/get' : '/api/chats/get';
        const reqPayload = isGroup
            ? { id: curFile }
            : { ch_name: ch.name, file_name: curFile, avatar_url: ch.avatar };

        activeChatGetInFlight++;
        let fullData = null;
        try {
            const res = await origFetch(endpoint, {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(reqPayload),
                cache: 'no-cache',
            });
            if (!res.ok) return false;
            // 安全重载走的是 origFetch，绕过了全局 fetch 拦截器，这里必须手动同步乐观锁版本号，
            // 否则重载后页面聊天数组已是最新磁盘内容，但版本号仍是旧的，下一次保存必被后端 409 拦截。
            const reloadedRev = res.headers.get('X-ST-NS-Chat-Rev') || '';
            const reloadedBase = res.headers.get('X-ST-NS-Chat-Base') || '';
            if (reloadedRev || reloadedBase) {
                const revMap = globalThis.__stNsChatRevMap instanceof Map
                    ? globalThis.__stNsChatRevMap
                    : (globalThis.__stNsChatRevMap = new Map());
                if (isGroup) {
                    const gKey = `groupFile:${String(curFile).replace(/\.jsonl$/i, '')}`;
                    if (reloadedRev) revMap.set(gKey, reloadedRev);
                    if (reloadedBase) stNsSetChatBase(gKey, reloadedBase);
                } else if (ch?.avatar) {
                    const cKey = `char:${String(ch.avatar)}:${String(curFile)}`;
                    if (reloadedRev) revMap.set(cKey, reloadedRev);
                    if (reloadedBase) stNsSetChatBase(cKey, reloadedBase);
                }
            }
            fullData = await res.json();
        } finally {
            activeChatGetInFlight = Math.max(0, activeChatGetInFlight - 1);
        }

        if (typeof checkStillValidFn === 'function' && !checkStillValidFn()) return false;
        if (!Array.isArray(fullData)) return false;

        // 群聊 /api/chats/group/get 返回消息数组（首项为 header 或直接消息）；单聊首项为 header
        const hasHeader = fullData.length > 0 && fullData[0] && (fullData[0].chat_metadata !== undefined || fullData[0].user_name !== undefined);
        const fullHeader = hasHeader ? fullData[0] : null;
        const fullMessages = hasHeader ? fullData.slice(1) : fullData.slice();

        if (fullHeader?.chat_metadata && typeof fullHeader.chat_metadata === 'object') {
            for (const k of Object.keys(chat_metadata)) delete chat_metadata[k];
            Object.assign(chat_metadata, fullHeader.chat_metadata);
        }

        chat.length = 0;
        for (let i = 0; i < fullMessages.length; i++) {
            chat.push(fullMessages[i]);
        }

        if (!isGroup && ch?.avatar) {
            const tKey = getTailCacheKey(ch.avatar, curFile);
            const cKey = `char:${String(ch.avatar)}:${String(curFile)}`;
            stNsSetChatLoadedLen(cKey, fullMessages.length);
            if (tailOnlyCorruptedKey === tKey) tailOnlyCorruptedKey = '';
            if (fullHeader && fullMessages.length > 0) {
                const baseNow = stNsGetChatBase(cKey);
                idbSetTail(tKey, {
                    header: fullHeader,
                    tail: fullMessages.slice(-TAIL_CACHE_COUNT),
                    totalCount: fullMessages.length,
                    ...(baseNow ? { baseHash: baseNow } : {}),
                    updatedAt: Date.now(),
                }).catch(() => {});
            }
        }

        if (chatEl) {
            try { globalThis.__stNsPreviewEnd?.(); } catch { /* ignore */ }
            chatEl.innerHTML = '';
            applySmartTruncation();
            await printMessages();
            // 重绘后补发 CHAT_LOADED，让前端助手重新挂载 ```html 楼层为 iframe
            emitChatLoadedAfterRerender();
            try { globalThis.__stNsTieredSchedulePave?.('reload'); } catch { /* ignore */ }
        }

        // 恢复用户输入草稿
        if (ta && draftVal && ta.value !== draftVal) {
            ta.value = draftVal;
            if (draftStart !== null && draftEnd !== null) {
                try { ta.setSelectionRange(draftStart, draftEnd); } catch { /* ignore */ }
            }
        }

        // 恢复阅读位置（非底部时尽量回到原可见楼层，底部则平滑贴底）
        if (chatEl) {
            if (wasNearBottom) {
                chatEl.scrollTop = chatEl.scrollHeight;
            } else if (anchorMesId !== null) {
                const targetEl = chatEl.querySelector(`:scope > .mes[mesid="${anchorMesId}"]`);
                if (targetEl) {
                    targetEl.scrollIntoView({ block: 'start', behavior: 'instant' });
                }
            }
        }

        // 仅通知视图层（数据库/前端助手/正则）同步最新楼层，绝不伪造 MESSAGE_RECEIVED；超时 1.5s 放行状态机防止慢扩展拖死重载
        try {
            globalThis.__stNsChatSyncing = true;
            globalThis.__stNsChatSyncStartedAt = performance.now();
            const emitPromise = Promise.resolve(eventSource.emit(event_types.CHAT_CHANGED, getCurrentChatId()))
                .catch((err) => console.warn('[st-native-smooth] 安全重载同步 CHAT_CHANGED 异常:', err))
                .finally(() => {
                    globalThis.__stNsChatSyncing = false;
                    try { globalThis.__stNsOnChatSyncSettled?.(); } catch { /* ignore */ }
                });
            await Promise.race([
                emitPromise,
                new Promise((r) => setTimeout(r, 1500)),
            ]);
        } catch { /* ignore */ }
        if (!isGroup && ch?.avatar) {
            try { stNsScheduleApplyDeleteJournal(getTailCacheKey(ch.avatar, curFile), ch.avatar, curFile); } catch { /* ignore */ }
        }
        return true;
    };

    const loadFullChatInBackground = async (loadInfo, input, init) => {
        try {
            const urlStr = typeof input === 'string' ? input : (input?.url || '/api/chats/get');
            let fullData = null;

            // 优先在 Web Worker 中执行网络拉取与 JSON.parse，零主线程卡顿
            const workerPromise = fetchChatViaWorker(urlStr, init, 'full', TAIL_CACHE_COUNT);
            if (workerPromise) {
                try {
                    fullData = await workerPromise;
                } catch {
                    fullData = null;
                }
            }

            let loadedRev = '';
            let loadedBase = '';
            if (!fullData) {
                const res = await origFetch(input, init);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                loadedRev = res.headers.get('X-ST-NS-Chat-Rev') || '';
                loadedBase = res.headers.get('X-ST-NS-Chat-Base') || '';
                fullData = await res.json();
            } else {
                loadedRev = String(fullData.__stNsChatRev || '');
                loadedBase = String(fullData.__stNsChatBase || '');
            }

            if ((loadedRev || loadedBase) && loadInfo?.avatar && loadInfo?.file) {
                const cKey = `char:${String(loadInfo.avatar)}:${String(loadInfo.file)}`;
                const mapRef = globalThis.__stNsChatRevMap;
                if (loadedRev && mapRef instanceof Map) {
                    mapRef.set(cKey, loadedRev);
                }
                if (loadedBase) stNsSetChatBase(cKey, loadedBase);
            }

            if (Array.isArray(fullData) && fullData.length > 0) {
                const fullHeader = fullData[0];
                const fullMessages = fullData.slice(1);

                const saveTailIdle = () => {
                    // 同时更新内存 / localStorage / IndexedDB：刷新后尾楼秒开优先读 localStorage，
                    // 若只写 IndexedDB，删楼后刷新会先看到旧尾楼（已删消息仍在）直到后台全量加载完成
                    stNsStoreTailCache(loadInfo.key, fullHeader, fullMessages.slice(-TAIL_CACHE_COUNT), fullMessages.length, loadedBase);
                };

                const isStillTargetChat = () => pendingFullLoad?.token === loadInfo.token
                    && typeof this_chid !== 'undefined'
                    && characters[this_chid]?.avatar === loadInfo.avatar
                    && characters[this_chid]?.chat === loadInfo.file;

                if (isStillTargetChat()) {
                    if (tailOnlyCorruptedKey === loadInfo.key) tailOnlyCorruptedKey = '';
                    setTailSyncStatus('syncing', '🔄 正在同步数据库与插件状态...');
                    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
                    if (!isStillTargetChat()) return;
                    // 全量到达：仅当用户仍在底部且未主动上滑时才刷新定位钉；若用户已拖上去看历史，绝不拉回末尾
                    const cElPre = document.getElementById('chat');
                    const wasNearBottom = !globalThis.__stNsUserBootScrolled
                        && (!cElPre || (cElPre.scrollHeight - cElPre.scrollTop - cElPre.clientHeight <= 220));
                    let readAnchorId = null;
                    let readAnchorOffset = 0;
                    if (!wasNearBottom && cElPre) {
                        const chatRectTop = cElPre.getBoundingClientRect().top;
                        const topEdge = chatRectTop + 8;
                        const viewNodes = cElPre.querySelectorAll(':scope > .mes:not(.st-ns-attach-mes), :scope > .st-ns-floor-skel');
                        for (const el of viewNodes) {
                            const rect = el.getBoundingClientRect();
                            if (rect.bottom >= topEdge) {
                                readAnchorId = el.getAttribute('mesid') || el.dataset?.stNsMesid || null;
                                readAnchorOffset = rect.top - chatRectTop;
                                break;
                            }
                        }
                    }
                    if (wasNearBottom) {
                        try { globalThis.__stNsTailPinStart?.('full_loaded', 180000, `${loadInfo.avatar}:${loadInfo.file}`); } catch { /* ignore */ }
                        if (cElPre) cElPre.scrollTop = cElPre.scrollHeight;
                        try { globalThis.__stNsTailPinSnapNow?.(); } catch { /* ignore */ }
                    }

                    for (const k of Object.keys(chat_metadata)) delete chat_metadata[k];
                    Object.assign(chat_metadata, fullHeader?.chat_metadata ?? {});

                    // Worker 已完成 extra.media 归一化，直接原位替换为完整消息数组（避免展开运算符在超长聊天时栈溢出）
                    chat.length = 0;
                    for (let i = 0; i < fullMessages.length; i++) {
                        chat.push(fullMessages[i]);
                    }
                    try { stNsSetChatLoadedLen(`char:${String(loadInfo.avatar)}:${String(loadInfo.file)}`, fullMessages.length); } catch { /* ignore */ }

                    // 仅当缓存尾楼与服务器最新一条不一致时才重绘尾楼；一致时原地校准 mesid，避免闪烁或重载 iframe
                    loadInfo.domReplaced = true;
                    const chatEl = document.getElementById('chat');
                    const serverLastFp = getLastMesFingerprint(fullMessages[fullMessages.length - 1]);
                    const totalMismatch = loadInfo.cachedTotal !== null && loadInfo.cachedTotal !== fullMessages.length;
                    const lastMismatch = !!(loadInfo.cachedLastFp && serverLastFp !== loadInfo.cachedLastFp);
                    const tailChanged = totalMismatch || lastMismatch;
                    globalThis.__stNsTailReprint = tailChanged;

                    if (chatEl) {
                        try { globalThis.__stNsPreviewEnd?.(); } catch { /* ignore */ }
                        chatEl.querySelectorAll(':scope > .mes[data-st-ns-chat-preview="1"]').forEach((el) => el.remove());
                        const renderedMes = Array.from(chatEl.querySelectorAll(':scope > .mes:not([data-st-ns-chat-preview="1"]):not(.st-ns-attach-mes)'));
                        const count = renderedMes.length;
                        const hasBrokenOrder = renderedMes.some((el, idx) => {
                            if (idx === 0) return false;
                            const prev = Number(renderedMes[idx - 1].getAttribute('mesid'));
                            const cur = Number(el.getAttribute('mesid'));
                            return !Number.isFinite(prev) || !Number.isFinite(cur) || cur !== prev + 1;
                        });
                        if (!tailChanged && !hasBrokenOrder && count > 0 && fullMessages.length >= count) {
                            const startIdx = fullMessages.length - count;
                            renderedMes.forEach((el, idx) => {
                                const newId = startIdx + idx;
                                el.setAttribute('mesid', String(newId));
                                if (el.dataset) el.dataset.mesid = String(newId);
                                const idDisplay = el.querySelector('.mesIDDisplay');
                                if (idDisplay) {
                                    idDisplay.textContent = `#${newId}`;
                                }
                            });
                            chatEl.querySelectorAll(':scope > .mes.st-ns-attach-mes').forEach((el) => {
                                el.setAttribute('mesid', String(fullMessages.length));
                                if (el.dataset) el.dataset.mesid = String(fullMessages.length);
                            });
                            const existingBtn = document.getElementById('show_more_messages');
                            const firstMesEl = chatEl.querySelector(':scope > .mes');
                            if (startIdx > 0) {
                                const btn = existingBtn || (() => {
                                    const el = document.createElement('div');
                                    el.id = 'show_more_messages';
                                    el.textContent = 'Show more messages';
                                    return el;
                                })();
                                if (firstMesEl && (!existingBtn || (btn.compareDocumentPosition(firstMesEl) & Node.DOCUMENT_POSITION_PRECEDING))) {
                                    chatEl.insertBefore(btn, firstMesEl);
                                } else if (!existingBtn) {
                                    chatEl.insertBefore(btn, chatEl.firstChild);
                                }
                            }
                            if (wasNearBottom) {
                                try { globalThis.__stNsTailPinSnapNow?.(); } catch { /* ignore */ }
                            } else if (readAnchorId !== null) {
                                const anchorEl = chatEl.querySelector(`:scope > .mes[mesid="${readAnchorId}"], :scope > .st-ns-floor-skel[data-st-ns-mesid="${readAnchorId}"]`);
                                if (anchorEl) {
                                    const chatTop = chatEl.getBoundingClientRect().top;
                                    const delta = (anchorEl.getBoundingClientRect().top - chatTop) - readAnchorOffset;
                                    if (Math.abs(delta) > 1) chatEl.scrollTop += delta;
                                }
                            }
                            try { globalThis.__stNsTieredSchedulePave?.('full_loaded_calibrated'); } catch { /* ignore */ }
                        } else {
                            chatEl.innerHTML = '';
                            applySmartTruncation();
                            await printMessages();
                            if (wasNearBottom) {
                                // 酒馆 auto_scroll_chat_to_bottom 关闭时 printMessages 不会滚动，重绘后 scrollTop=0：
                                // 立即贴回尾楼底部，后续占位铺设/预取都以 atBottom 锚点继续保持在尾楼
                                try { globalThis.__stNsTailPinSnapNow?.(); } catch { /* ignore */ }
                            }
                            // 重绘后补发 CHAT_LOADED，让前端助手重新挂载 ```html 楼层为 iframe
                            emitChatLoadedAfterRerender();
                            saveTailIdle();
                            try { globalThis.__stNsTieredSchedulePave?.('full_loaded_reprint'); } catch { /* ignore */ }
                            if (!wasNearBottom && readAnchorId !== null) {
                                const restoreAnchor = () => {
                                    const anchorEl = chatEl.querySelector(`:scope > .mes[mesid="${readAnchorId}"], :scope > .st-ns-floor-skel[data-st-ns-mesid="${readAnchorId}"]`);
                                    if (anchorEl) {
                                        const chatTop = chatEl.getBoundingClientRect().top;
                                        const delta = (anchorEl.getBoundingClientRect().top - chatTop) - readAnchorOffset;
                                        if (Math.abs(delta) > 1) chatEl.scrollTop += delta;
                                    }
                                };
                                requestAnimationFrame(() => {
                                    restoreAnchor();
                                    setTimeout(restoreAnchor, 120);
                                });
                            }
                        }
                    }

                    if (!isStillTargetChat()) return;

                    // 派发 CHAT_CHANGED 让数据库等插件同步全量数据：
                    // 1) 800ms 后解锁发送锁，避免被慢网络监听器长期锁死；
                    // 2) 若 CHAT_CHANGED 仍在执行，保持“插件视图同步中”提示直至真正完成（上限 15s），避免“假就绪”期间主线程仍在跑导致按钮无响应
                    let emitSettled = false;
                    globalThis.__stNsChatSyncing = true;
                    globalThis.__stNsChatSyncStartedAt = performance.now();
                    const emitPromise = Promise.resolve(eventSource.emit(event_types.CHAT_CHANGED, getCurrentChatId()))
                        .catch((err) => console.warn('[st-native-smooth] 同步 CHAT_CHANGED 异常:', err))
                        .finally(() => {
                            emitSettled = true;
                            globalThis.__stNsChatSyncing = false;
                            try { globalThis.__stNsOnChatSyncSettled?.(); } catch { /* ignore */ }
                        });
                    await Promise.race([
                        emitPromise,
                        new Promise((r) => setTimeout(r, 3500)),
                    ]);

                    if (pendingFullLoad?.token === loadInfo.token) {
                        pendingFullLoad = null;
                        globalThis.__stNsChatSettled = true;
                        try { globalThis.__stNsSyncStreamResume?.(); } catch { /* ignore */ }
                        try { globalThis.__stNsOnChatSyncSettled?.(); } catch { /* ignore */ }
                        try { stNsScheduleApplyDeleteJournal(loadInfo.key, loadInfo.avatar, loadInfo.file); } catch { /* ignore */ }
                        if (emitSettled) {
                            setTailSyncStatus('ready', `✅ 完整记录与数据库已就绪（共 ${fullMessages.length} 楼）`);
                        } else {
                            setTailSyncStatus('syncing', '🔄 正在完成插件视图同步...');
                            const slowHintTimer = window.setTimeout(() => {
                                const stillSame = !pendingFullLoad
                                    && typeof this_chid !== 'undefined'
                                    && characters[this_chid]?.avatar === loadInfo.avatar
                                    && characters[this_chid]?.chat === loadInfo.file;
                                if (stillSame && globalThis.__stNsChatSyncing) {
                                    setTailSyncStatus('syncing', '⏳ 后台插件仍在同步大数据，请稍候...');
                                }
                            }, 12000);
                            emitPromise.then(() => {
                                clearTimeout(slowHintTimer);
                                const stillSame = !pendingFullLoad
                                    && typeof this_chid !== 'undefined'
                                    && characters[this_chid]?.avatar === loadInfo.avatar
                                    && characters[this_chid]?.chat === loadInfo.file;
                                if (stillSame) {
                                    setTailSyncStatus('ready', `✅ 完整记录与数据库已就绪（共 ${fullMessages.length} 楼）`);
                                }
                            });
                        }
                    }
                    if (typeof requestIdleCallback === 'function') {
                        requestIdleCallback(saveTailIdle, { timeout: 2000 });
                    } else {
                        setTimeout(saveTailIdle, 100);
                    }
                } else {
                    saveTailIdle();
                }
            } else if (pendingFullLoad?.token === loadInfo.token) {
                // 后台拉取结果不是有效全量数组（如接口异常返回 {} / 空数组）：若已知原聊天多于尾楼，必须保持保存锁，
                // 绝不能让页面停留在"只有尾楼"的状态还能把残片写回磁盘
                try { globalThis.__stNsPreviewEnd?.(); } catch { /* ignore */ }
                if (typeof loadInfo.cachedTotal === 'number' && loadInfo.cachedTotal > TAIL_CACHE_COUNT) {
                    tailOnlyCorruptedKey = loadInfo.key;
                    pendingFullLoad = null;
                    setTailSyncStatus('error', '⚠️ 完整聊天后台加载异常（已锁定保存防覆盖），请刷新重试');
                } else {
                    pendingFullLoad = null;
                    setTailSyncStatus('hidden', '');
                }
            }
        } catch (err) {
            console.warn('[st-native-smooth] 后台加载完整聊天失败:', err);
            try { globalThis.__stNsPreviewEnd?.(); } catch { /* ignore */ }
            if (pendingFullLoad?.token === loadInfo.token) {
                if (typeof loadInfo.cachedTotal === 'number' && loadInfo.cachedTotal > TAIL_CACHE_COUNT) {
                    tailOnlyCorruptedKey = loadInfo.key;
                }
                pendingFullLoad = null;
                setTailSyncStatus('error', '⚠️ 完整聊天后台加载失败（已锁定保存防覆盖），请刷新重试');
            }
        } finally {
            // 兜底：若任务因切走等原因提前退出且仍持有当前 token，确保不残留同步锁与提示条
            if (pendingFullLoad?.token === loadInfo.token) {
                pendingFullLoad = null;
                setTailSyncStatus('hidden', '');
                try { globalThis.__stNsOnChatSyncSettled?.(); } catch { /* ignore */ }
                try { globalThis.__stNsOnChatLoadingDone?.(); } catch { /* ignore */ }
            }
        }
    };

    const chatRevMap = globalThis.__stNsChatRevMap instanceof Map
        ? globalThis.__stNsChatRevMap
        : (globalThis.__stNsChatRevMap = new Map());
    const setChatRev = (revKey, rev) => {
        if (revKey && rev) chatRevMap.set(revKey, String(rev));
    };
    const getChatRev = (revKey) => (revKey ? (chatRevMap.get(revKey) || '') : '');
    let lastConflictToastAt = 0;

    // === 聊天切换健壮性（v0.7.1）===
    // 酒馆原生 openCharacterChat 会先等待 isChatSaving 变 false（最长 5 秒），超时直接抛错放弃切换；
    // 45~64MB 大聊天在手机上保存经常超过 5 秒，且切换后 createOrEditCharacter 的 /api/characters/edit 也很慢，
    // 旧请求返回时会把 characters[chid].chat 覆盖回旧聊天，导致“切到 43M 聊天却一直留在 60M 聊天”。
    // 扩展层做三件事：
    // 1) 跟踪保存/角色编辑请求在途状态，点击聊天列表时先等保存完成再切换；
    // 2) 拦截 /api/characters/edit，把 FormData 中的 chat 字段改写为当前内存中的最新聊天文件；
    // 3) 拦截 /api/characters/get 响应，把返回的 chat 字段校准为当前最新聊天文件，防止旧请求回写翻车。
    let chatSaveInFlight = 0;
    let lastChatSaveDoneAt = 0;
    let charEditInFlight = 0;
    let switchClickBusy = false;
    let switchQueuedTarget = '';
    const getCurrentCharForChatGuard = () => {
        try {
            if (typeof selected_group !== 'undefined' && selected_group) return null;
            if (typeof this_chid === 'undefined' || !characters?.[this_chid]) return null;
            const ch = characters[this_chid];
            if (!ch.avatar || !ch.chat) return null;
            return ch;
        } catch { return null; }
    };
    const waitForChatSaveIdle = async (maxMs = 120000) => {
        const start = Date.now();
        while (chatSaveInFlight > 0 || Date.now() - lastChatSaveDoneAt < 160) {
            if (Date.now() - start > maxMs) break;
            await new Promise((r) => setTimeout(r, 80));
        }
    };
    globalThis.__stNsChatSaveInFlight = () => chatSaveInFlight;

    // 保存成功但响应没有回传 X-ST-NS-Chat-Base 时（典型：被其它插件的 /fast/chats-save 代理接管后返回合成响应），
    // 异步向轻量 chat-tail 接口取回磁盘最新内容哈希，避免本页 base 过期导致下一次保存被 409(stale_base) 拒绝
    const stNsRefreshChatBaseFromServer = (revKey, body) => {
        try {
            if (!revKey || !body?.avatar_url || !body?.file_name) return;
            origFetch('/api/plugins/st-native-smooth-server/chat-tail', {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ avatar_url: String(body.avatar_url), file_name: String(body.file_name), count: 1 }),
            }).then((r) => {
                const b = r.headers.get('X-ST-NS-Chat-Base') || '';
                if (r.ok && b) stNsSetChatBase(revKey, b);
            }).catch(() => {});
        } catch { /* ignore */ }
    };

    // 加载期高频后台请求去重/让路与设置保存合并
    const stNsPostInFlight = new Map();
    const stNsPostShortCache = new Map();
    let stNsSettingsSaveTimer = 0;
    let stNsSettingsSavePending = null;
    const stNsRunCachedPost = async (cacheKey, ttlMs, fn) => {
        const now = Date.now();
        if (ttlMs > 0) {
            const hit = stNsPostShortCache.get(cacheKey);
            if (hit && now < hit.exp) {
                return new Response(hit.text, {
                    status: hit.status,
                    statusText: hit.statusText,
                    headers: { 'Content-Type': hit.ct || 'application/json' },
                });
            }
            if (hit) stNsPostShortCache.delete(cacheKey);
        }
        let p = stNsPostInFlight.get(cacheKey);
        if (!p) {
            p = (async () => {
                const res = await fn();
                const text = await res.text();
                const entry = {
                    status: res.status,
                    statusText: res.statusText,
                    ct: res.headers.get('Content-Type') || 'application/json',
                    text,
                    exp: Date.now() + ttlMs,
                };
                if (ttlMs > 0 && res.ok) {
                    stNsPostShortCache.set(cacheKey, entry);
                    if (stNsPostShortCache.size > 40) {
                        const firstK = stNsPostShortCache.keys().next().value;
                        if (firstK !== undefined) stNsPostShortCache.delete(firstK);
                    }
                }
                return entry;
            })().finally(() => {
                stNsPostInFlight.delete(cacheKey);
            });
            stNsPostInFlight.set(cacheKey, p);
        }
        const entry = await p;
        return new Response(entry.text, {
            status: entry.status,
            statusText: entry.statusText,
            headers: { 'Content-Type': entry.ct || 'application/json' },
        });
    };

    globalThis.fetch = async function (input, init) {
        const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
        if (method !== 'POST') {
            return origFetch(input, init);
        }
        const urlStr = typeof input === 'string' ? input : (input?.url || '');
        const urlPath = urlStr.split('?')[0];

        // 加载期后台高频请求节流/去重（不改聊天文件前提下减轻服务端与主线程拥堵）
        if (urlPath.endsWith('/api/plugins/baibaoku/v1/tokenizers/bulk-count') && typeof init?.body === 'string') {
            const cKey = `bulk:${init.body.length}:${init.body.slice(0, 128)}:${init.body.slice(-128)}`;
            return stNsRunCachedPost(cKey, 15000, async () => {
                // 若正处于聊天加载/同步关键窗口，最多让路 2.5s 等首屏与同步走完再发分词请求
                const waitDeadline = performance.now() + 2500;
                while ((pendingFullLoad || globalThis.__stNsChatSyncing || activeChatGetInFlight > 0) && performance.now() < waitDeadline) {
                    await new Promise((r) => setTimeout(r, 150));
                }
                return origFetch(input, init);
            });
        }
        if ((urlPath.endsWith('/api/plugins/st-native-smooth-server/cache-status')
            || urlPath.endsWith('/api/plugins/st-native-smooth-server/last-active-chat'))
            && typeof init?.body === 'string') {
            const ttl = urlPath.endsWith('/cache-status') ? 3000 : 800;
            const cKey = `${urlPath}:${init.body}`;
            return stNsRunCachedPost(cKey, ttl, () => origFetch(input, init));
        }
        if (urlPath.endsWith('/api/settings/save')
            && (pendingFullLoad || globalThis.__stNsChatSyncing)
            && typeof init?.body === 'string') {
            stNsSettingsSavePending = { input, init };
            if (stNsSettingsSaveTimer) clearTimeout(stNsSettingsSaveTimer);
            stNsSettingsSaveTimer = window.setTimeout(() => {
                stNsSettingsSaveTimer = 0;
                const latest = stNsSettingsSavePending;
                stNsSettingsSavePending = null;
                if (latest) origFetch(latest.input, latest.init).catch(() => {});
            }, 1500);
            return new Response(JSON.stringify({ result: 'ok', deferred: true }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        }

        const isChatSaveEndpoint = urlPath.endsWith('/api/chats/save') || urlPath.endsWith('/api/chats/group/save') || urlPath.endsWith('/fast/chats-save');
        const isChatGetEndpoint = urlPath.endsWith('/api/chats/get');
        const isCharEditEndpoint = urlPath.endsWith('/api/characters/edit');
        const isCharGetEndpoint = urlPath.endsWith('/api/characters/get');
        if (!isChatSaveEndpoint && !isChatGetEndpoint && !isCharEditEndpoint && !isCharGetEndpoint) {
            return origFetch(input, init);
        }

        // 0. 角色编辑/读取校准：慢速 /api/characters/edit 或迟到的 /api/characters/get 不能把 character.chat 写回旧聊天
        if (isCharEditEndpoint || isCharGetEndpoint) {
            let charInit = init;
            try {
                const curCh = getCurrentCharForChatGuard();
                if (curCh && isCharEditEndpoint && init?.body instanceof FormData) {
                    const av = init.body.get('avatar_url');
                    if (av === curCh.avatar && init.body.has('chat') && init.body.get('chat') !== curCh.chat) {
                        const fd = new FormData();
                        for (const [k, v] of init.body.entries()) {
                            fd.append(k, k === 'chat' && typeof v === 'string' ? curCh.chat : v);
                        }
                        charInit = { ...init, body: fd };
                        try {
                            const sp = document.getElementById('selected_chat_pole');
                            if (sp && sp.value !== curCh.chat) sp.value = curCh.chat;
                        } catch { /* ignore */ }
                    }
                }
            } catch { /* ignore */ }
            if (isCharEditEndpoint) {
                charEditInFlight++;
                try {
                    return await origFetch(input, charInit);
                } finally {
                    charEditInFlight = Math.max(0, charEditInFlight - 1);
                }
            }
            const charRes = await origFetch(input, charInit);
            try {
                const curCh = getCurrentCharForChatGuard();
                let reqAvatar = '';
                try { reqAvatar = JSON.parse(init?.body || '{}')?.avatar_url || ''; } catch { /* ignore */ }
                if (curCh && charRes.ok && (!reqAvatar || reqAvatar === curCh.avatar)) {
                    const data = JSON.parse(await charRes.clone().text());
                    if (data && typeof data === 'object' && !Array.isArray(data)
                        && data.avatar === curCh.avatar && String(data.chat) !== String(curCh.chat)) {
                        data.chat = String(curCh.chat);
                        const hdr = new Headers(charRes.headers);
                        hdr.delete('content-length');
                        return new Response(JSON.stringify(data), {
                            status: charRes.status,
                            statusText: charRes.statusText,
                            headers: hdr,
                        });
                    }
                }
            } catch { /* ignore */ }
            return charRes;
        }

        // 1. 安全锁：后台尚未完成全量 JSON 同步（或拉取失败仅剩尾楼缓存、或仍处于拉取/尾楼预览状态、或续传状态机锁定保存）前，拦截 /api/chats/save 与群聊 /api/chats/group/save，防止用缓存残片覆盖服务器完整聊天文件
        if (isChatSaveEndpoint) {
            const curChatKey = (typeof this_chid !== 'undefined' && characters[this_chid]?.avatar && characters[this_chid]?.chat)
                ? getTailCacheKey(characters[this_chid].avatar, characters[this_chid].chat)
                : '';
            const curRawChatKey = selected_group
                ? (getCurrentChatId?.() ? `group:${selected_group}:${getCurrentChatId()}` : '')
                : ((typeof this_chid !== 'undefined' && characters[this_chid]?.avatar && characters[this_chid]?.chat)
                    ? `char:${characters[this_chid].avatar}:${characters[this_chid].chat}`
                    : '');
            const isTailOnlyLocked = Boolean(tailOnlyCorruptedKey && curChatKey && tailOnlyCorruptedKey === curChatKey);
            // pendingFullLoad 只锁它对应的那个聊天：若用户已切到别的聊天，旧聊天的后台拉取不得误锁新聊天的保存
            const isPendingFullLoadLocked = Boolean(pendingFullLoad && (!curChatKey || !pendingFullLoad.key || pendingFullLoad.key === curChatKey));
            const isTailPreviewOnly = Boolean(globalThis.__stNsPreviewApplied && document.querySelector('#chat > .mes[data-st-ns-chat-preview="1"]'));
            const isStreamFsmLocked = Boolean(globalThis.__stNsIsStreamSaveLocked?.(curRawChatKey));
            // 兜底：即使 pendingFullLoad 已被其它路径清掉，只要待保存内容仍是"尾楼残片"（与尾缓存片段首尾一致、且楼层数明显少于已知总楼数），也拦截保存并尝试从服务端重载全量
            let isTailSliceSave = false;
            try {
                if (!selected_group && curChatKey && typeof init?.body === 'string') {
                    const saveBodyProbe = JSON.parse(init.body);
                    const savingMsgs = Array.isArray(saveBodyProbe?.chat) ? saveBodyProbe.chat.slice(1) : null;
                    const cachedTail = tailMemCache.get(curChatKey) || getLastTailLocal(curChatKey);
                    if (savingMsgs && cachedTail && Array.isArray(cachedTail.tail) && cachedTail.tail.length > 0) {
                        const knownTotal = Number(cachedTail.totalCount) || 0;
                        const tailLen = cachedTail.tail.length;
                        if (knownTotal > tailLen + 1 && savingMsgs.length >= 1 && savingMsgs.length <= tailLen) {
                            const sameHead = getLastMesFingerprint(savingMsgs[0]) === getLastMesFingerprint(cachedTail.tail[0]);
                            const sameEnd = getLastMesFingerprint(savingMsgs[savingMsgs.length - 1]) === getLastMesFingerprint(cachedTail.tail[tailLen - 1]);
                            if (sameHead && sameEnd) isTailSliceSave = true;
                        }
                    }
                }
            } catch { /* ignore */ }
            if (isPendingFullLoadLocked || activeChatGetInFlight > 0 || isTailPreviewOnly || isTailOnlyLocked || isStreamFsmLocked || isTailSliceSave) {
                console.debug('[st-native-smooth] 已拦截受保护状态下的 saveChat，保护原聊天文件不被覆盖');
                if (isTailSliceSave && !isPendingFullLoadLocked) {
                    const nowTs = Date.now();
                    if (nowTs - (globalThis.__stNsLastTailSliceReloadAt || 0) > 8000) {
                        globalThis.__stNsLastTailSliceReloadAt = nowTs;
                        try { setTailSyncStatus('syncing', '⚡ 检测到尾楼残片，正在从服务端同步完整聊天...'); } catch { /* ignore */ }
                        setTimeout(() => {
                            try { globalThis.__stNsReloadCurrentChatFromServer?.(); } catch { /* ignore */ }
                        }, 0);
                    }
                }
                // 仅续传状态机锁定（RECOVERING/OBSERVER_STREAMING）时，扩展在 MESSAGE_RECEIVED 期间的顺带保存按既有约定忽略（落盘由状态机接管）
                const onlyStreamFsmLock = isStreamFsmLocked && !isPendingFullLoadLocked && !isTailPreviewOnly && !isTailOnlyLocked && !isTailSliceSave && activeChatGetInFlight <= 0;
                if (onlyStreamFsmLock) {
                    return new Response(JSON.stringify({ result: 'ok', deferred: 'stream_fsm_lock' }), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' },
                    });
                }
                // 加载窗口（尾楼预览 / 后台全量同步中 / 仅尾楼缓存 / 尾楼残片）不再伪造 200 {result:'ok'}：
                // 明确返回 409 失败，避免调用方误以为已落盘而静默丢失数据
                const lockCode = isTailSliceSave
                    ? 'save_locked_tail_slice'
                    : (isPendingFullLoadLocked
                        ? 'save_locked_loading'
                        : (isTailPreviewOnly
                            ? 'save_locked_tail_preview'
                            : (isTailOnlyLocked ? 'save_locked_tail_only' : 'save_locked_get_inflight')));
                const lockMsg = '聊天记录仍在同步中，本次保存未写入（已阻止覆盖服务器完整记录）';
                try {
                    globalThis.__stNsLastSaveLockAt = Date.now();
                    globalThis.__stNsLastSaveLockCode = lockCode;
                    globalThis.__stNsSaveLockNoticeUntil = Date.now() + 3000;
                    if (Date.now() - (globalThis.__stNsLastSaveLockToastAt || 0) > 4000) {
                        globalThis.__stNsLastSaveLockToastAt = Date.now();
                        if (globalThis.toastr?.warning) {
                            globalThis.toastr.warning(lockMsg, '酒馆伴侣 · 数据保护', { timeOut: 3500, preventDuplicates: true });
                        }
                    }
                } catch { /* ignore */ }
                console.warn(`[st-native-smooth] 已拦截受保护状态下的 saveChat（明确返回失败，不再伪造成功）: ${lockCode}`);
                return new Response(JSON.stringify({
                    error: lockCode,
                    code: lockCode,
                    message: lockMsg,
                    result: 'error',
                }), {
                    status: 409,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
        }

        // 2. 拦截当前激活聊天的 /api/chats/get：命中尾楼缓存时先秒开，再后台拉取完整 JSON
        // 注：#chat 为空表示处于初始化或切换聊天流程（clearChat 后），以此精确区分“聊天管理列表预读”
        const chatEl = isChatGetEndpoint ? document.getElementById('chat') : null;
        const isActiveChatLoad = isChatGetEndpoint && (!chatEl || chatEl.querySelectorAll(':scope > .mes:not([data-st-ns-chat-preview="1"])').length === 0);
        // 仅拦截酒馆自身 getChat 发出的请求（它固定带 cache: 'no-cache'）：
        // 其它扩展/脚本（如前端助手、数据库、分支工具）调用 /api/chats/get 时必须拿到完整聊天，绝不能被尾楼残片误导
        if (settings.enabled && settings.tailCacheInstantLoad
            && isChatGetEndpoint
            && typeof init?.body === 'string'
            && init?.cache === 'no-cache'
            && isActiveChatLoad) {
            let body = null;
            try { body = JSON.parse(init.body); } catch { /* ignore */ }

            if (body?.avatar_url && body?.file_name
                && typeof this_chid !== 'undefined'
                && characters[this_chid]?.avatar === body.avatar_url
                && characters[this_chid]?.chat === body.file_name) {
                const key = getTailCacheKey(body.avatar_url, body.file_name);
                const trace = { key, at: Math.round(performance.now()) };
                let cached = tailMemCache.get(key) || getLastTailLocal(key);
                let cacheSource = tailMemCache.has(key) ? 'MEM' : (cached ? 'LS' : 'IDB');
                if (cached) {
                    tailMemCache.set(key, cached);
                    trace.fastHit = cacheSource;
                    trace.idbMs = 0;
                    trace.idbHit = true;
                } else {
                    // 本地内存与同步快取未命中时，并行竞速 IndexedDB 与服务端极速 chat-tail 接口，谁先回来用谁，避免启动期干等 IDB 排队
                    const tRace = performance.now();
                    const isValidTail = (v) => !!(v && Array.isArray(v.tail) && v.tail.length > 0 && v.header);

                    const idbPromise = idbGetTailFast(key, 4000).then((res) => {
                        trace.idbMs = Math.round(performance.now() - tRace);
                        trace.idbHit = isValidTail(res);
                        if (isValidTail(res)) return { source: 'IDB', data: res };
                        throw new Error('IDB miss');
                    });

                    const srvPromise = (async () => {
                        try {
                            const tailRes = await origFetch('/api/plugins/st-native-smooth-server/chat-tail', {
                                method: 'POST',
                                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    avatar_url: body.avatar_url,
                                    file_name: body.file_name,
                                    count: TAIL_CACHE_COUNT,
                                }),
                                signal: AbortSignal.timeout(15000),
                            });
                            trace.srvStatus = tailRes.status;
                            trace.srvMs = Math.round(performance.now() - tRace);
                            if (tailRes.ok) {
                                const srvTail = await tailRes.json();
                                if (srvTail?.ok && srvTail.header && Array.isArray(srvTail.tail) && srvTail.tail.length > 0) {
                                    const data = {
                                        header: srvTail.header,
                                        tail: srvTail.tail,
                                        totalCount: srvTail.totalCount,
                                        baseHash: tailRes.headers.get('X-ST-NS-Chat-Base') || '',
                                        updatedAt: Date.now(),
                                    };
                                    trace.srvHit = true;
                                    idbSetTail(key, data).catch(() => {});
                                    return { source: 'SERVER-TAIL', data };
                                }
                            }
                        } catch (err) {
                            trace.srvMs = Math.round(performance.now() - tRace);
                            trace.srvErr = err?.message || String(err);
                        }
                        throw new Error('SERVER-TAIL miss');
                    })();

                    try {
                        const winner = await Promise.any([idbPromise, srvPromise]);
                        cached = winner.data;
                        cacheSource = winner.source;
                        tailMemCache.set(key, cached);
                        saveLastTailLocal(key, cached);
                    } catch {
                        cached = null;
                    }
                    trace.raceMs = Math.round(performance.now() - tRace);
                }
                globalThis.__stNsLastTailTrace = trace;

                if (cached && Array.isArray(cached.tail) && cached.tail.length > 0 && cached.header) {
                    const token = ++tailLoadToken;
                    try { globalThis.__stNsOnChatLoadingStart?.('tail_cache_instant_load'); } catch { /* ignore */ }
                    pendingFullLoad = {
                        key,
                        avatar: body.avatar_url,
                        file: body.file_name,
                        token,
                        cachedTotal: typeof cached.totalCount === 'number' ? cached.totalCount : null,
                        cachedLastFp: getLastMesFingerprint(cached.tail[cached.tail.length - 1]),
                    };
                    // 若是从“聊天管理”弹窗切换，立即关闭弹窗和“正在加载聊天”遮罩层放行到聊天界面
                    const selectPopup = document.getElementById('shadow_select_chat_popup');
                    if (selectPopup && selectPopup.style.display !== 'none') {
                        selectPopup.style.display = 'none';
                        selectPopup.style.opacity = '0';
                    }
                    try {
                        for (const h of getActiveLoaderHandles()) {
                            if (h?.slug === 'chat-load' && h.isActive) {
                                h.hide();
                            }
                        }
                    } catch { /* ignore */ }
                    setTailSyncStatus('syncing', '⚡ 尾楼已秒开 · 后台同步全量中（暂不可发送）');
                    document.querySelectorAll('#chat > .mes[data-st-ns-chat-preview="1"]').forEach((el) => el.remove());
                    // 秒开即钉在尾楼底部（新聊天重置上滑标记，不依赖酒馆 auto_scroll_chat_to_bottom 设置）
                    try { globalThis.__stNsTailPinStart?.('tail_cache', 180000, `${body.avatar_url}:${body.file_name}`); } catch { /* ignore */ }
                    // 预览占位只覆盖“实际会被酒馆渲染出来的尾楼”之上：chat_truncation=2 时酒馆只渲染缓存尾楼的最后 2 楼，
                    // 旧实现按 cached.tail.length(5) 计算导致 3 楼既无占位也无真 .mes（楼层断档）
                    const renderedTailCount = Math.max(1, Math.min(cached.tail.length, Number(power_user.chat_truncation) || cached.tail.length));
                    try { globalThis.__stNsPreviewStart?.({ total: cached.totalCount, tailLen: renderedTailCount, avatar: body.avatar_url, file: body.file_name, base: cached.baseHash || '' }); } catch { /* ignore */ }
                    if (typeof cached.totalCount === 'number' && cached.totalCount > cached.tail.length) {
                        const expectedTailVisible = Math.min(cached.tail.length, Number(power_user.chat_truncation) || 2);
                        const baseRealIdx = cached.totalCount - expectedTailVisible;
                        const activeToken = token;
                        const patchTailFloorNumbers = () => {
                            if (!pendingFullLoad || pendingFullLoad.token !== activeToken || pendingFullLoad.domReplaced) return;
                            const nodes = document.querySelectorAll('#chat > .mes:not([data-st-ns-chat-preview="1"])');
                            if (nodes.length > 0 && nodes.length <= expectedTailVisible) {
                                nodes.forEach((el, idx) => {
                                    const idEl = el.querySelector('.mesIDDisplay');
                                    if (idEl) idEl.textContent = `#${baseRealIdx + idx}`;
                                });
                            }
                            if (nodes.length < expectedTailVisible) {
                                requestAnimationFrame(patchTailFloorNumbers);
                            }
                        };
                        requestAnimationFrame(patchTailFloorNumbers);
                    }
                    loadFullChatInBackground(pendingFullLoad, input, init);
                    recordStartupApi(urlStr, 2, cacheSource === 'SERVER-TAIL' ? '服务端尾楼秒开' : '尾楼缓存秒开');

                    // 明确标记这是"仅尾楼残片"的临时响应，任何调用方都可据此识别并等待/重取全量
                    return new Response(JSON.stringify([cached.header, ...cached.tail]), {
                        status: 200,
                        headers: {
                            'Content-Type': 'application/json',
                            'X-ST-NS-Tail-Only': '1',
                            'X-ST-NS-Tail-Count': String(cached.tail.length),
                            'X-ST-NS-Tail-Total': String(Number(cached.totalCount) || 0),
                        },
                    });
                }

                // 首次打开尚未缓存的聊天时给予明确状态提示，加载完自动写入尾楼缓存并通知续传状态机对账
                setTailSyncStatus('syncing', '📥 首次加载该聊天，完成后自动建立秒开缓存...');
                document.querySelectorAll('#chat > .mes[data-st-ns-chat-preview="1"]').forEach((el) => el.remove());
                // 首次加载同样钉在尾楼：酒馆关闭“自动滚到底部”时 printMessages 不会滚动，渲染完尾楼会停在顶部
                try { globalThis.__stNsTailPinStart?.('native_load', 180000, `${body.avatar_url}:${body.file_name}`); } catch { /* ignore */ }
                const t0 = performance.now();
                try { globalThis.__stNsOnChatLoadingStart?.('native_chat_get'); } catch { /* ignore */ }
                activeChatGetInFlight++;
                let res;
                try {
                    res = await origFetch(input, init);
                } catch (err) {
                    // 读取被中断/失败（例如快速连续切换导致请求被 abort）：必须收起“首次加载”提示，避免胶囊永久残留
                    setTailSyncStatus('hidden', '');
                    try { globalThis.__stNsOnChatLoadingDone?.(); } catch { /* ignore */ }
                    throw err;
                } finally {
                    activeChatGetInFlight = Math.max(0, activeChatGetInFlight - 1);
                }
                recordStartupApi(urlStr, performance.now() - t0);
                if (res.ok) {
                    const hdrRev = res.headers.get('X-ST-NS-Chat-Rev');
                    const hdrBase = res.headers.get('X-ST-NS-Chat-Base');
                    const cKey = `char:${String(body.avatar_url)}:${String(body.file_name)}`;
                    if (hdrRev) setChatRev(cKey, hdrRev);
                    if (hdrBase) stNsSetChatBase(cKey, hdrBase);
                    res.clone().json().then((data) => {
                        if (Array.isArray(data) && data.length > 1) {
                            stNsSetChatLoadedLen(cKey, data.length - 1);
                            stNsStoreTailCache(key, data[0], data.slice(1).slice(-TAIL_CACHE_COUNT), data.length - 1, hdrBase || '');
                            setTailSyncStatus('ready', '✅ 已建立尾楼秒开缓存，下次切换可秒开');
                        } else {
                            setTailSyncStatus('hidden', '');
                        }
                        // 首次加载完成后检查是否有被刷新打断的删楼日志需要补做
                        try { stNsScheduleApplyDeleteJournal(key, body.avatar_url, body.file_name); } catch { /* ignore */ }
                    }).catch(() => setTailSyncStatus('hidden', ''));
                    window.setTimeout(() => {
                        try { globalThis.__stNsOnChatLoadingDone?.(); } catch { /* ignore */ }
                    }, 120);
                } else {
                    setTailSyncStatus('hidden', '');
                    try { globalThis.__stNsOnChatLoadingDone?.(); } catch { /* ignore */ }
                }
                return res;
            }
        }

        // 2.1 群聊原生加载 /api/chats/group/get：同样挂加载期保存锁并在完成后通知续传状态机
        if (method === 'POST' && urlPath.endsWith('/api/chats/group/get') && isActiveChatLoad) {
            try { globalThis.__stNsOnChatLoadingStart?.('native_group_chat_get'); } catch { /* ignore */ }
            activeChatGetInFlight++;
            try {
                const gRes = await origFetch(input, init);
                if (gRes.ok && typeof init?.body === 'string') {
                    const gRev = gRes.headers.get('X-ST-NS-Chat-Rev');
                    if (gRev) {
                        try {
                            const gBody = JSON.parse(init.body);
                            if (gBody?.id) setChatRev(`groupFile:${String(gBody.id).replace(/\.jsonl$/i, '')}`, gRev);
                        } catch { /* ignore */ }
                    }
                }
                window.setTimeout(() => {
                    try { globalThis.__stNsOnChatLoadingDone?.(); } catch { /* ignore */ }
                }, 120);
                return gRes;
            } finally {
                activeChatGetInFlight = Math.max(0, activeChatGetInFlight - 1);
            }
        }

        // 2.2 内容哈希 CAS（X-ST-NS-Chat-Base）+ 旧乐观锁 X-ST-NS-Chat-Rev：
        // 对所有同源保存请求（酒馆 saveChat、鱼忆/故事神谕/分幕联动直写、酒馆助手 setChatMessages）统一附加 base；
        // 成功响应回传的新 base / rev 立即更新本页映射表；409 stale_base 走冲突处理（追加自动合并 / 三按钮弹窗）。
        let saveChatRevKey = '';
        let saveBodyParsed = null;
        let nextInit = init;
        if (method === 'POST' && isChatSaveEndpoint && typeof init?.body === 'string') {
            try {
                const saveBody = JSON.parse(init.body);
                saveBodyParsed = saveBody;
                if (urlPath.endsWith('/api/chats/save') && saveBody?.avatar_url && saveBody?.file_name) {
                    saveChatRevKey = `char:${String(saveBody.avatar_url)}:${String(saveBody.file_name)}`;
                } else if (urlPath.endsWith('/api/chats/group/save') && saveBody?.id) {
                    saveChatRevKey = `groupFile:${String(saveBody.id).replace(/\.jsonl$/i, '')}`;
                } else if (urlPath.endsWith('/fast/chats-save') && saveBody?.avatar_url && saveBody?.file_name) {
                    saveChatRevKey = `char:${String(saveBody.avatar_url)}:${String(saveBody.file_name)}`;
                }
                if (saveChatRevKey) {
                    const mergedHeaders = serializeHeaders(init?.headers);
                    mergedHeaders['X-ST-NS-Client'] = ST_NS_CLIENT_VERSION;
                    if (saveBody?.force !== true) {
                        const expectedRev = getChatRev(saveChatRevKey);
                        if (expectedRev) mergedHeaders['X-ST-NS-Chat-Rev'] = expectedRev;
                    }
                    // 仅当调用方未显式设置 X-ST-NS-Chat-Base 时注入（创建副本会显式传空字符串以绕过注入）
                    const hasExplicitBase = Object.keys(mergedHeaders).some((k) => k.toLowerCase() === 'x-st-ns-chat-base');
                    const expectedBase = stNsGetChatBase(saveChatRevKey);
                    if (!hasExplicitBase && expectedBase) {
                        mergedHeaders['X-ST-NS-Chat-Base'] = expectedBase;
                    }
                    // 用户刚执行删楼（MESSAGE_DELETED）后的保存放行“刚定稿尾楼防覆盖”规则，避免合法删楼被误拦
                    if (Date.now() < (globalThis.__stNsTailDeleteUntil || 0)) {
                        mergedHeaders['X-ST-NS-Tail-Delete'] = '1';
                    }
                    nextInit = { ...init, headers: mergedHeaders };
                }
            } catch { /* ignore */ }
        }

        const tApi = performance.now();
        const doSaveFetch = async (reqInit) => {
            if (!isChatSaveEndpoint) return origFetch(input, reqInit);
            chatSaveInFlight++;
            try {
                return await origFetch(input, reqInit);
            } finally {
                chatSaveInFlight = Math.max(0, chatSaveInFlight - 1);
                lastChatSaveDoneAt = Date.now();
            }
        };
        let res = await doSaveFetch(nextInit);
        // stale_base 自愈（两类，均只在本页视图与磁盘一致时重试一次，避免覆盖其他端的新内容）：
        // 1) base_missing：酒馆可能在扩展激活前就已原生加载完当前聊天（/api/chats/get 未经过包装器），base 映射为空；
        // 2) base_mismatch：刚有一次成功保存但响应未回传新 base（被其它插件 /fast/chats-save 代理接管），本地 base 过期。
        if (isChatSaveEndpoint && saveChatRevKey && res.status === 409) {
            try {
                const errBody = await res.clone().json();
                const sbReason = String(errBody?.reason || '');
                if (String(errBody?.error || '') === 'stale_base' && errBody?.diskBase && (sbReason === 'base_missing' || sbReason === 'base_mismatch')) {
                    const diskMsgs = Number(errBody?.diskMsgCount);
                    const localMsgs = Array.isArray(saveBodyParsed?.chat) ? Math.max(0, saveBodyParsed.chat.length - 1) : -1;
                    const loadedLen = stNsGetChatLoadedLen(saveChatRevKey);
                    const lenMatches = (loadedLen >= 0 && diskMsgs === loadedLen) || (loadedLen < 0 && diskMsgs === localMsgs);
                    const recentUnknownBase = Date.now() - (globalThis.__stNsLastBaseUnknownAt || 0) < 20000;
                    const consistent = lenMatches && (sbReason === 'base_missing' || recentUnknownBase);
                    if (consistent) {
                        const diskBase = String(errBody.diskBase);
                        stNsSetChatBase(saveChatRevKey, diskBase);
                        const retryHeaders = serializeHeaders(nextInit?.headers || init?.headers);
                        retryHeaders['X-ST-NS-Client'] = ST_NS_CLIENT_VERSION;
                        retryHeaders['X-ST-NS-Chat-Base'] = diskBase;
                        if (Date.now() < (globalThis.__stNsTailDeleteUntil || 0)) {
                            retryHeaders['X-ST-NS-Tail-Delete'] = '1';
                        }
                        res = await doSaveFetch({ ...nextInit, headers: retryHeaders });
                    }
                }
            } catch { /* ignore */ }
        }
        if (saveChatRevKey) {
            if (res.ok) {
                const newRev = res.headers.get('X-ST-NS-Chat-Rev');
                if (newRev) setChatRev(saveChatRevKey, newRev);
                const newBase = res.headers.get('X-ST-NS-Chat-Base');
                if (newBase) {
                    stNsSetChatBase(saveChatRevKey, newBase);
                } else {
                    // 响应未带新 base：标记时间点（供 409 base_mismatch 自愈判断）并异步取回磁盘最新 base
                    globalThis.__stNsLastBaseUnknownAt = Date.now();
                    stNsRefreshChatBaseFromServer(saveChatRevKey, saveBodyParsed);
                }
                // 保存成功：同步已加载楼层数；若保存的正是日志对应的聊天，说明删楼已落盘，清除日志
                if (Array.isArray(saveBodyParsed?.chat)) {
                    try { stNsSetChatLoadedLen(saveChatRevKey, Math.max(0, saveBodyParsed.chat.length - 1)); } catch { /* ignore */ }
                }
                try {
                    const j = stNsReadDeleteJournal();
                    // 只有“落盘内容已是删后状态（楼层数 === 日志 postLen）”才清日志：
                    // 删楼前就在途的旧保存（删前楼层数）即使迟到成功，也不能清掉日志，否则删楼会在下次刷新后复活
                    if (j && saveBodyParsed?.avatar_url && saveBodyParsed?.file_name
                        && getTailCacheKey(String(saveBodyParsed.avatar_url), String(saveBodyParsed.file_name)) === j.key
                        && Array.isArray(saveBodyParsed.chat) && saveBodyParsed.chat.length - 1 === j.postLen) {
                        stNsClearDeleteJournal(j.key);
                    }
                } catch { /* ignore */ }
            } else if (res.status === 409) {
                res.clone().json().then((errBody) => {
                    const guardCode = String(errBody?.error || '');
                    if (guardCode === 'stale_base') {
                        stNsHandleStaleBaseConflict(errBody, saveChatRevKey, saveBodyParsed);
                        return;
                    }
                    if (guardCode === 'finalized_overwrite_guard') {
                        // 服务端检测到旧页面/旧视图将覆盖刚定稿的新楼层：立即从服务端同步最新聊天内容
                        const now = Date.now();
                        if (now - lastConflictToastAt > 3000) {
                            lastConflictToastAt = now;
                            try {
                                toastr?.info?.(
                                    String(errBody?.message || '检测到刚定稿的新楼层将被旧视图覆盖，已拦截并同步最新内容'),
                                    '酒馆伴侣 · 数据保护',
                                    { timeOut: 3500, preventDuplicates: true },
                                );
                            } catch { /* ignore */ }
                        }
                        Promise.resolve(globalThis.__stNsReloadCurrentChatFromServer?.()).catch(() => {});
                        return;
                    }
                    if (guardCode === 'chat_rev_conflict' || guardCode === 'cliff_truncation_guard' || guardCode === 'integrity_loss_guard') {
                        const now = Date.now();
                        if (now - lastConflictToastAt > 4000) {
                            lastConflictToastAt = now;
                            try {
                                toastr?.warning?.(
                                    String(errBody?.message || '检测到该聊天记录已在其他页面或后端更新，已拦截当前旧页面的覆盖保存以防丢失数据，请刷新或重进聊天同步最新内容。'),
                                    '酒馆伴侣 · 数据保护',
                                    { timeOut: 7000 },
                                );
                            } catch { /* ignore */ }
                        }
                    }
                }).catch(() => {});
            }
        }
        if (urlStr.includes('/api/')) {
            recordStartupApi(urlStr, performance.now() - tApi);
            // 未走尾楼秒开分支的原生 /api/chats/get 或 /api/chats/group/get 同样记录乐观锁版本号
            if (res.ok && method === 'POST' && (urlPath.endsWith('/api/chats/get') || urlPath.endsWith('/api/chats/group/get'))) {
                const plainRev = res.headers.get('X-ST-NS-Chat-Rev');
                const plainBase = res.headers.get('X-ST-NS-Chat-Base');
                if ((plainRev || plainBase) && typeof init?.body === 'string') {
                    try {
                        const reqObj = JSON.parse(init.body);
                        if (urlPath.endsWith('/api/chats/get') && reqObj?.avatar_url && reqObj?.file_name) {
                            const cKey = `char:${String(reqObj.avatar_url)}:${String(reqObj.file_name)}`;
                            if (plainRev) setChatRev(cKey, plainRev);
                            if (plainBase) stNsSetChatBase(cKey, plainBase);
                        } else if (urlPath.endsWith('/api/chats/group/get') && reqObj?.id) {
                            const gKey = `groupFile:${String(reqObj.id).replace(/\.jsonl$/i, '')}`;
                            if (plainRev) setChatRev(gKey, plainRev);
                            if (plainBase) stNsSetChatBase(gKey, plainBase);
                        }
                    } catch { /* ignore */ }
                }
            }
            // 导入/删除聊天成功后立即失效本地对应尾楼缓存与乐观锁版本号，避免同名导入闪现旧缓存（S11）
            if (res.ok && method === 'POST' && (urlPath.endsWith('/api/chats/delete') || urlPath.endsWith('/api/chats/import'))) {
                try {
                    const reqObj = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
                    const av = reqObj?.avatar_url || (typeof this_chid !== 'undefined' ? characters[this_chid]?.avatar : '');
                    const fn = reqObj?.chatfile || reqObj?.file_name || (typeof this_chid !== 'undefined' ? characters[this_chid]?.chat : '');
                    if (av && fn) {
                        idbDeleteTail(getTailCacheKey(av, fn)).catch(() => {});
                        const delKey = `char:${String(av)}:${String(fn)}`;
                        chatRevMap.delete(delKey);
                        stNsDeleteChatBase(delKey);
                    }
                } catch { /* ignore */ }
            }
            // 当用户打开“聊天管理” (/api/chats/search) 时，把该角色下的历史聊天文件也排入后台静默预缓存队列
            if (urlStr.endsWith('/api/chats/search') && res.ok && settings.enabled && settings.tailCacheInstantLoad && settings.backgroundPrewarmCache) {
                res.clone().json().then((list) => {
                    if (Array.isArray(list) && typeof this_chid !== 'undefined' && characters[this_chid]) {
                        globalThis.__stNsExtraPrewarmFiles = {
                            avatar: characters[this_chid].avatar,
                            name: characters[this_chid].name,
                            files: list.slice(0, 12).map((x) => x?.file_name).filter(Boolean),
                        };
                        globalThis.__stNsTriggerPrewarm?.(1500);
                    }
                }).catch(() => {});
            }
        }
        return res;
    };

    // 2.9 聊天列表点击接管：保存/角色编辑/加载仍在进行时，先等保存完成再切换，
    // 避免原生 openCharacterChat 的 5 秒等待超时直接放弃切换（表现就是“点了 43M 聊天却一直留在 60M 聊天”）。
    const onChatBlockClickCapture = (e) => {
        try {
            if (!settings.enabled || !settings.tailCacheInstantLoad) return;
            if (e.button !== undefined && e.button !== 0) return;
            if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
            const target = e.target;
            if (!target || typeof target.closest !== 'function') return;
            if (target.closest('.PastChat_cross, .renameChatButton, .exportChatButton, .exportRawChatButton')) return;
            const block = target.closest('.select_chat_block, .mes_bookmark');
            if (!block) return;
            const fileName = block.classList.contains('mes_bookmark')
                ? (block.closest('.mes')?.getAttribute('bookmark_link') || '')
                : (block.getAttribute('file_name') || '');
            if (!fileName) return;
            const curChForBusy = getCurrentCharForChatGuard();
            const pendingKeyForCur = (pendingFullLoad && curChForBusy)
                ? getTailCacheKey(curChForBusy.avatar, curChForBusy.chat)
                : '';
            const pendingBusyForCur = !!pendingFullLoad && (!pendingKeyForCur || pendingFullLoad.key === pendingKeyForCur);
            const busy = chatSaveInFlight > 0 || charEditInFlight > 0 || activeChatGetInFlight > 0 || pendingBusyForCur;
            if (!busy) return; // 正常状态交还酒馆原生处理（保留原生加载遮罩与弹窗关闭行为）
            e.preventDefault();
            e.stopPropagation();
            if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
            if (switchClickBusy) {
                // 上一次接管切换还在进行：记住最新点击的目标，等它完成后继续切过去（避免连点第二下被吞掉）
                switchQueuedTarget = fileName;
                return;
            }
            switchClickBusy = true;
            (async () => {
                try {
                    let targetFile = fileName;
                    while (targetFile) {
                        switchQueuedTarget = '';
                        if (chatSaveInFlight > 0) {
                            try { toastr.info('当前聊天正在保存，保存完成后会自动切换…', '酒馆伴侣 · 聊天切换', { timeOut: 2600 }); } catch { /* ignore */ }
                            await waitForChatSaveIdle(180000);
                        }
                        // 等待可能残留的聊天读取请求结束，避免两次 openCharacterChat 交错
                        const waitStart = Date.now();
                        while (activeChatGetInFlight > 0 && Date.now() - waitStart < 15000) {
                            await new Promise((r) => setTimeout(r, 80));
                        }
                        await new Promise((r) => setTimeout(r, 180));
                        const ctx = globalThis.SillyTavern?.getContext?.();
                        if (!ctx || typeof ctx.openCharacterChat !== 'function') break;
                        const pop = document.getElementById('shadow_select_chat_popup');
                        if (pop) {
                            pop.style.display = 'none';
                            pop.style.opacity = '0';
                        }
                        const doOpen = async () => {
                            if (typeof selected_group !== 'undefined' && selected_group) {
                                if (typeof ctx.openGroupChat === 'function') await ctx.openGroupChat(selected_group, targetFile);
                            } else {
                                await ctx.openCharacterChat(targetFile);
                            }
                        };
                        try {
                            await doOpen();
                        } catch (err) {
                            if (!String(err?.message || '').includes('Timed out waiting')) throw err;
                            // 原生 5 秒等待仍超时：再等保存空闲后重试一次
                            await waitForChatSaveIdle(120000);
                            await new Promise((r) => setTimeout(r, 300));
                            await doOpen();
                        }
                        // 切换期间用户又点了别的聊天：以最后一次点击为准继续切换
                        targetFile = switchQueuedTarget && switchQueuedTarget !== targetFile ? switchQueuedTarget : '';
                    }
                } catch (err) {
                    console.warn('[st-native-smooth] 聊天切换接管失败:', err);
                    try { toastr.warning('聊天切换未完成：' + (err?.message || '未知错误') + '，请稍后重试', '酒馆伴侣 · 聊天切换', { timeOut: 5000 }); } catch { /* ignore */ }
                } finally {
                    switchClickBusy = false;
                    switchQueuedTarget = '';
                }
            })();
        } catch (err) {
            console.warn('[st-native-smooth] 聊天列表点击处理异常:', err);
        }
    };
    document.addEventListener('click', onChatBlockClickCapture, true);
    globalThis.__stNsChatSwitchCleanup = () => {
        try { document.removeEventListener('click', onChatBlockClickCapture, true); } catch { /* ignore */ }
    };

    // 3. 发送前保护：在所有扩展加载就绪（APP_READY）前、或完整 JSON 加载完成前（或仍处于尾楼预览期）阻止发送、重生成、继续、伪装、Swipe 等触发生成/写盘的操作
    let extensionsBootReady = false;
    const syncSendBootLockUi = () => {
        const sendBtn = document.getElementById('send_but');
        if (!sendBtn) return;
        if (!extensionsBootReady) {
            sendBtn.setAttribute('data-st-ns-boot-lock', '1');
            if (!sendBtn.dataset.stNsOrigTitle && sendBtn.title) {
                sendBtn.dataset.stNsOrigTitle = sendBtn.title;
            }
            sendBtn.title = '扩展加载中，请稍候...';
        } else if (sendBtn.hasAttribute('data-st-ns-boot-lock')) {
            sendBtn.removeAttribute('data-st-ns-boot-lock');
            if (sendBtn.dataset.stNsOrigTitle !== undefined) {
                sendBtn.title = sendBtn.dataset.stNsOrigTitle;
                delete sendBtn.dataset.stNsOrigTitle;
            } else {
                sendBtn.removeAttribute('title');
            }
        }
    };
    const unlockExtensionsBoot = () => {
        if (extensionsBootReady) return;
        extensionsBootReady = true;
        try { delete document.documentElement.dataset.stNsEarlyBootLock; } catch { /* ignore */ }
        syncSendBootLockUi();
        // 数据库闸门：必须等到真正可发送（扩展就绪 且 完整聊天已加载、尾楼预览已撤）才放开
        const gateT0 = Date.now();
        const releaseAcuGate = () => {
            let blocked = false;
            try { blocked = isBlockedByChatLoading(); } catch { /* ignore */ }
            if (blocked && Date.now() - gateT0 < 20000) {
                window.setTimeout(releaseAcuGate, 120);
                return;
            }
            try { delete document.documentElement.dataset.stNsAcuGate; } catch { /* ignore */ }
        };
        releaseAcuGate();
    };
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', syncSendBootLockUi, { once: true });
    } else {
        syncSendBootLockUi();
    }
    const scheduleUnlockAfterExtensions = () => {
        const dp = globalThis.__stNsDeferredExtPromise;
        if (dp && typeof dp.then === 'function') {
            Promise.race([
                dp.catch(() => {}),
                new Promise((r) => window.setTimeout(r, 12000)),
            ]).then(() => window.setTimeout(unlockExtensionsBoot, 350));
        } else {
            // 留出 350ms 让记忆/数据库等扩展的 APP_READY 回调同步挂钩完毕再解锁发送
            window.setTimeout(unlockExtensionsBoot, 350);
        }
    };
    eventSource.once(event_types.APP_READY, scheduleUnlockAfterExtensions);
    // 极端兜底：防止个别扩展异常导致永久锁死
    window.setTimeout(unlockExtensionsBoot, 22000);

    const isBlockedByChatLoading = () => Boolean(
        pendingFullLoad || (globalThis.__stNsPreviewApplied && document.querySelector('#chat > .mes[data-st-ns-chat-preview="1"]')),
    );
    // 加载期保存锁明确返回 409 时，酒馆 saveChat / saveGroupChat 会弹出通用“Check the server connection...”错误提示
    // （中文界面为标题“聊天无法保存 / 无法保存群聊”）；在极短窗口内过滤这条提示，避免与本扩展的明确提示重复。
    // 由设置项 hideSaveLockedErrorToast 控制（默认开启）；本扩展自己的“酒馆伴侣 · 数据保护”黄色提示不受影响。
    try {
        const t = globalThis.toastr;
        if (t && typeof t.error === 'function' && !t.__stNsSaveLockErrorFilter) {
            const origToastError = t.error.bind(t);
            t.error = function (msg, ...rest) {
                try {
                    if (settings.hideSaveLockedErrorToast !== false
                        && Date.now() < (globalThis.__stNsSaveLockNoticeUntil || 0)) {
                        // 酒馆 toastr.error(message, title, options)：标题在第二参数，中英文都需匹配
                        const title = rest && rest.length > 0 ? String(rest[0] || '') : '';
                        const text = `${String(msg || '')} ${title}`;
                        if (/could not be saved|无法保存|Check the server connection and reload|检查服务器连接并刷新/i.test(text)) {
                            return;
                        }
                    }
                } catch { /* ignore */ }
                return origToastError(msg, ...rest);
            };
            t.__stNsSaveLockErrorFilter = true;
        }
    } catch { /* ignore */ }
    const isBlockedByPendingOrPreview = () => Boolean(!extensionsBootReady || isBlockedByChatLoading());
    const blockSendAction = (e) => {
        if (!isBlockedByPendingOrPreview()) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (isBlockedByChatLoading()) {
            setTailSyncStatus('syncing', '⏳ 后台加载完整记录中，暂不可发送');
            if (globalThis.toastr?.info) {
                globalThis.toastr.info('完整聊天记录仍在后台加载中，加载完成前暂不可发送', '酒馆伴侣', {
                    preventDuplicates: true,
                    timeOut: 2000,
                });
            }
        } else {
            syncSendBootLockUi();
            if (globalThis.toastr?.info) {
                globalThis.toastr.info('扩展插件仍在加载中，请稍候再发送（避免记忆/数据库等插件漏触发）', '酒馆伴侣', {
                    preventDuplicates: true,
                    timeOut: 2200,
                });
            }
        }
    };

    document.addEventListener('click', (e) => {
        if (!isBlockedByPendingOrPreview()) return;
        const target = e.target;
        if (!(target instanceof Element)) return;
        if (target.closest('#send_but, #option_regenerate, #option_continue, #mes_continue, #mes_impersonate, .swipe_right, .swipe_left')) {
            blockSendAction(e);
        }
    }, { capture: true });

    // 完整聊天仍在后台同步（尾楼预览/全量未就绪）时禁止删楼：此时 chat[] 只是尾楼残片，
    // 保存会被安全锁拦截（返回假成功），删除不会落盘且全量加载完成后被覆盖，用户会看到“删不掉”。
    const blockDeleteAction = (e) => {
        if (!isBlockedByChatLoading()) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        setTailSyncStatus('syncing', '⏳ 后台加载完整记录中，暂不可删除楼层');
        if (globalThis.toastr?.info) {
            globalThis.toastr.info('完整聊天记录仍在后台加载中，加载完成前暂不可删除楼层', '酒馆伴侣', {
                preventDuplicates: true,
                timeOut: 2200,
            });
        }
    };
    document.addEventListener('click', (e) => {
        if (!isBlockedByChatLoading()) return;
        const target = e.target;
        if (!(target instanceof Element)) return;
        if (target.closest('#option_delete_mes, #dialogue_del_mes_ok, .mes_edit_delete, .del_checkbox, .for_checkbox')) {
            blockDeleteAction(e);
        }
    }, { capture: true });

    document.addEventListener('keydown', (e) => {
        if (!isBlockedByPendingOrPreview()) return;
        const target = e.target;
        if (!(target instanceof Element) || target.id !== 'send_textarea') return;
        if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing) {
            blockSendAction(e);
        }
    }, { capture: true });

    // 4. 聊天更新后自动刷新尾楼缓存，保证下次打开即最新楼层（删楼用更短防抖，避免卡顿/崩溃后刷新看到旧尾楼）
    let cacheTimer = 0;
    // 删楼立即落盘队列：酒馆 deleteMessage 只调用 saveChatDebounced()（1000ms 防抖），且刷新/关闭页面时不会 flush 未触发的定时器；
    // 删楼后立刻刷新会直接取消定时器，服务器仍是删前的旧记录，刷新后已删楼层“复活”。这里在 MESSAGE_DELETED 时立即保存。
    let deleteSaveChain = Promise.resolve();
    let deleteSavePending = 0;
    const flushDeleteSaveNow = () => {
        if (pendingFullLoad) return;
        deleteSavePending++;
        globalThis.__stNsDeleteSavePending = true;
        deleteSaveChain = deleteSaveChain.then(async () => {
            // 加载中/预览中禁止保存（与服务端保存锁、保存包装器规则一致）
            if (pendingFullLoad || globalThis.__stNsPreviewActive) return;
            try { await waitForChatSaveIdle(60000); } catch { /* ignore */ }
            try {
                const saveFn = globalThis.SillyTavern?.getContext?.()?.saveChat;
                if (typeof saveFn !== 'function') return;
                // 排队等待期间可能已超过 30s 删楼放行窗口，保存前重新续期，确保携带 X-ST-NS-Tail-Delete: 1
                globalThis.__stNsTailDeleteUntil = Math.max(globalThis.__stNsTailDeleteUntil || 0, Date.now() + 30000);
                await saveFn();
            } catch { /* ignore */ }
        }).catch(() => {}).finally(() => {
            deleteSavePending = Math.max(0, deleteSavePending - 1);
            if (deleteSavePending === 0) {
                globalThis.__stNsDeleteSavePending = false;
                try { saveCurrentChatTailDebounced(); } catch { /* ignore */ }
            }
        });
    };
    const scheduleTailRefresh = (urgent = false) => {
        if (pendingFullLoad) return;
        clearTimeout(cacheTimer);
        cacheTimer = window.setTimeout(saveCurrentChatTailDebounced, urgent === true ? 60 : 400);
    };
    // 记录用户点击“删除楼层”按钮时的目标楼层（捕获阶段先于酒馆 jQuery 委托处理器执行），
    // 供 MESSAGE_DELETED 写入删楼未落盘日志时精确定位被删楼层（中间楼层也能补删）
    let deleteIntent = null;
    document.addEventListener('click', (e) => {
        try {
            const target = e.target;
            if (!(target instanceof Element)) return;
            const btn = target.closest('.mes_edit_delete');
            if (!btn) return;
            if (typeof selected_group !== 'undefined' && selected_group) return;
            const mesEl = btn.closest('.mes');
            const idx = Number(mesEl?.getAttribute('mesid'));
            if (!Number.isFinite(idx) || !Array.isArray(chat) || !chat[idx]) return;
            const ch = (typeof this_chid !== 'undefined' && characters?.[this_chid]) ? characters[this_chid] : null;
            if (!ch?.avatar || !ch?.chat) return;
            deleteIntent = { key: getTailCacheKey(ch.avatar, ch.chat), idx, fp: stNsJournalFp(chat[idx]), ts: Date.now() };
        } catch { /* ignore */ }
    }, { capture: true });
    const onOtherChatMutation = () => {
        // 其他聊天变更后，旧的删楼未落盘日志已不再对应当前聊天状态
        try { stNsClearDeleteJournal(); } catch { /* ignore */ }
        scheduleTailRefresh();
    };
    eventSource.on(event_types.MESSAGE_SENT, onOtherChatMutation);
    eventSource.on(event_types.MESSAGE_RECEIVED, onOtherChatMutation);
    eventSource.on(event_types.MESSAGE_EDITED, onOtherChatMutation);
    eventSource.on(event_types.MESSAGE_DELETED, () => {
        // 标记用户刚执行删楼：随后一段时间内的保存携带 X-ST-NS-Tail-Delete: 1，放行“刚定稿尾楼防覆盖”规则
        // 窗口取 30s：MESSAGE_DELETED 的扩展监听链可能耗时数秒，真正 saveChat 发生在 emit 之后
        globalThis.__stNsTailDeleteUntil = Date.now() + 30000;
        // 写入删楼未落盘日志（必须在刷新尾楼缓存之前读取删前的尾楼缓存）
        try {
            if (!selected_group && typeof this_chid !== 'undefined' && characters?.[this_chid]?.avatar && characters[this_chid]?.chat && Array.isArray(chat)) {
                const ch = characters[this_chid];
                const jKey = getTailCacheKey(ch.avatar, ch.chat);
                const postLen = chat.length;
                const lastPostFp = postLen > 0 ? stNsJournalFp(chat[postLen - 1]) : '';
                const prevTail = tailMemCache.get(jKey) || getLastTailLocal(jKey);
                const prevTotal = prevTail ? Number(prevTail.totalCount) : NaN;
                const oneLess = !Number.isFinite(prevTotal) || prevTotal === postLen + 1;
                let deletedIdx = -1;
                let deletedFp = '';
                if (oneLess && deleteIntent && deleteIntent.key === jKey && Date.now() - deleteIntent.ts < 15000) {
                    const idx = deleteIntent.idx;
                    if (idx >= 0 && idx <= postLen && (idx >= postLen || stNsJournalFp(chat[idx]) !== deleteIntent.fp)) {
                        deletedIdx = idx;
                        deletedFp = deleteIntent.fp;
                    }
                }
                if (deletedIdx < 0 && prevTail && Array.isArray(prevTail.tail) && prevTail.tail.length > 0 && prevTotal === postLen + 1) {
                    // 未捕获点击意图时的兜底：删前尾楼缓存最后一条即被删的尾楼，且剩余最后一楼须与删前倒数第二条一致
                    const prevTailLen = prevTail.tail.length;
                    const tailLastFp = stNsJournalFp(prevTail.tail[prevTailLen - 1]);
                    const prevPrevOk = postLen === 0 || prevTailLen < 2 || stNsJournalFp(chat[postLen - 1]) === stNsJournalFp(prevTail.tail[prevTailLen - 2]);
                    if (tailLastFp && prevPrevOk) {
                        deletedIdx = postLen;
                        deletedFp = tailLastFp;
                    }
                }
                deleteIntent = null;
                if (deletedIdx >= 0 && deletedFp) {
                    const prevFp = deletedIdx > 0 ? stNsJournalFp(chat[deletedIdx - 1]) : '';
                    stNsWriteDeleteJournal({ key: jKey, avatar: ch.avatar, file: ch.chat, ts: Date.now(), postLen, lastPostFp, deletedIdx, deletedFp, prevFp });
                }
            }
        } catch { /* ignore */ }
        // 同步刷新尾楼缓存（不等 60ms 防抖）：删楼后立刻刷新时秒开预览与服务器一致，不闪现已删楼层
        clearTimeout(cacheTimer);
        cacheTimer = 0;
        try { saveCurrentChatTailDebounced(); } catch { /* ignore */ }
        // 立即保存删楼结果，不等酒馆 1s 防抖
        flushDeleteSaveNow();
    });
    eventSource.on(event_types.MESSAGE_SWIPED, onOtherChatMutation);
    // 删楼保存尚未落盘时拦截刷新/关闭，避免未保存的删除被丢弃（酒馆自身 beforeunload 只检查 isChatSaving / 编辑中，删楼防抖期间不拦截）
    window.addEventListener('beforeunload', (e) => {
        if (!globalThis.__stNsDeleteSavePending) return;
        e.preventDefault();
        e.returnValue = '';
        return '';
    });
    window.addEventListener('pagehide', () => {
        if (globalThis.__stNsDeleteSavePending && !pendingFullLoad && !globalThis.__stNsPreviewActive) {
            try { globalThis.SillyTavern?.getContext?.()?.saveChat?.(); } catch { /* ignore */ }
        }
    }, { capture: true });

    // 4.1 启动竞态兜底：酒馆可能在扩展激活前就已原生加载完当前聊天（/api/chats/get 未经过包装器），
    // 此时 base 映射为空，后续保存会缺少 X-ST-NS-Chat-Base 被服务端以 stale_base(base_missing) 拒绝（删楼/编辑没落盘）；
    // 这里为当前已加载的聊天补齐 base 与已加载楼层数，并检查是否有被刷新打断的删楼日志需要补做。
    const seedCurrentChatGuardState = async () => {
        try {
            if (typeof selected_group !== 'undefined' && selected_group) return;
            if (typeof this_chid === 'undefined' || !characters?.[this_chid]) return;
            const ch = characters[this_chid];
            if (!ch.avatar || !ch.chat || !Array.isArray(chat) || chat.length === 0) return;
            const cKey = `char:${String(ch.avatar)}:${String(ch.chat)}`;
            const tKey = getTailCacheKey(ch.avatar, ch.chat);
            if (stNsGetChatLoadedLen(cKey) < 0) stNsSetChatLoadedLen(cKey, chat.length);
            if (!stNsGetChatBase(cKey)) {
                const cached = tailMemCache.get(tKey) || getLastTailLocal(tKey);
                if (cached?.baseHash) {
                    stNsSetChatBase(cKey, cached.baseHash);
                } else {
                    try {
                        const r = await origFetch('/api/plugins/st-native-smooth-server/chat-tail', {
                            method: 'POST',
                            headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                            body: JSON.stringify({ avatar_url: ch.avatar, file_name: ch.chat, count: TAIL_CACHE_COUNT }),
                        });
                        const b = r.headers.get('X-ST-NS-Chat-Base') || '';
                        if (r.ok && b) {
                            stNsSetChatBase(cKey, b);
                            try {
                                const j = await r.json();
                                if (j?.ok && j.header && Array.isArray(j.tail) && j.tail.length > 0) {
                                    stNsStoreTailCache(tKey, j.header, j.tail, Number(j.totalCount) || chat.length, b);
                                }
                            } catch { /* ignore */ }
                        }
                    } catch { /* ignore */ }
                }
            }
            try { stNsScheduleApplyDeleteJournal(tKey, ch.avatar, ch.chat); } catch { /* ignore */ }
        } catch { /* ignore */ }
    };
    window.setTimeout(seedCurrentChatGuardState, 0);
    window.setTimeout(seedCurrentChatGuardState, 800);

    // 5. 后台按最近打开/保存时间 (date_last_chat) 顺序静默预缓存，不影响前端性能
    installBackgroundPrewarmer(origFetch);
}

function installBackgroundPrewarmer(origFetch) {
    let isGenerating = false;
    let prewarmRunning = false;
    let prewarmTimer = 0;

    eventSource.on(event_types.GENERATION_STARTED, () => {
        isGenerating = true;
        globalThis.__stNsGenerating = true;
    });
    eventSource.on(event_types.GENERATION_ENDED, () => {
        isGenerating = false;
        globalThis.__stNsGenerating = false;
    });
    eventSource.on(event_types.GENERATION_STOPPED, () => {
        isGenerating = false;
        globalThis.__stNsGenerating = false;
    });

    const waitIdle = () => new Promise((resolve) => {
        const check = () => {
            const busy = pendingFullLoad
                || isStGenerationActive()
                || document.visibilityState !== 'visible'
                || isUserTyping()
                || isUserScrolling();
            if (busy) {
                setTimeout(check, 1500);
                return;
            }
            if (typeof requestIdleCallback === 'function') {
                requestIdleCallback(() => resolve(), { timeout: 2000 });
            } else {
                setTimeout(resolve, 120);
            }
        };
        check();
    });

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const runPrewarmQueue = async () => {
        if (prewarmRunning) return;
        if (!settings.enabled || !settings.tailCacheInstantLoad || !settings.backgroundPrewarmCache) return;
        if (!Array.isArray(characters) || characters.length === 0) return;

        prewarmRunning = true;
        try {
            // 构建待预缓存队列：(1) 当前角色聊天管理下的最近历史聊天文件（含几十 MB 旧档）；(2) 最近聊天的前 15 个角色
            const tasks = [];
            const seenKeys = new Set();
            const pushTask = (avatar, name, file, lastTs = 0) => {
                if (!avatar || !file) return;
                const key = getTailCacheKey(avatar, file);
                if (seenKeys.has(key)) return;
                seenKeys.add(key);
                tasks.push({ avatar, name, file: String(file).replace(/\.jsonl$/i, ''), key, lastTs });
            };

            // 优先将当前角色的所有最近聊天文件（包括聊天管理里的其他大文件）纳入预缓存
            const extra = globalThis.__stNsExtraPrewarmFiles;
            if (extra?.avatar && Array.isArray(extra.files)) {
                for (const f of extra.files) {
                    pushTask(extra.avatar, extra.name, f, 0);
                }
            } else if (typeof this_chid !== 'undefined' && characters[this_chid]?.avatar) {
                const curChar = characters[this_chid];
                try {
                    const searchRes = await origFetch('/api/chats/search', {
                        method: 'POST',
                        headers: getRequestHeaders(),
                        body: JSON.stringify({ query: '', avatar_url: curChar.avatar, group_id: null }),
                    });
                    if (searchRes.ok) {
                        const list = await searchRes.json();
                        if (Array.isArray(list)) {
                            for (const item of list.slice(0, 10)) {
                                if (item?.file_name) pushTask(curChar.avatar, curChar.name, item.file_name, 0);
                            }
                        }
                    }
                } catch { /* ignore */ }
            }

            const candidates = characters
                .filter((c) => c && c.avatar && c.chat)
                .slice()
                .sort((a, b) => (Number(b.date_last_chat) || 0) - (Number(a.date_last_chat) || 0))
                .slice(0, 15);
            for (const c of candidates) {
                pushTask(c.avatar, c.name, c.chat, Number(c.date_last_chat) || 0);
            }

            for (const task of tasks) {
                if (!settings.enabled || !settings.tailCacheInstantLoad || !settings.backgroundPrewarmCache) break;

                const existing = await idbGetTail(task.key);
                if (existing && (task.lastTs === 0 || existing.updatedAt >= task.lastTs)) {
                    continue;
                }

                await waitIdle();

                const body = JSON.stringify({
                    ch_name: task.name,
                    file_name: task.file,
                    avatar_url: task.avatar,
                });
                const init = {
                    method: 'POST',
                    headers: getRequestHeaders(),
                    body,
                    priority: 'low',
                };

                try {
                    // 优先调用后端零扫描 chat-tail 接口（<10ms，仅传几十 KB），避免后台预热触发几十 MB 全量读盘
                    let cachedOk = false;
                    try {
                        const srvRes = await origFetch('/api/plugins/st-native-smooth-server/chat-tail', {
                            method: 'POST',
                            headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                avatar_url: task.avatar,
                                file_name: task.file,
                                count: TAIL_CACHE_COUNT,
                            }),
                            priority: 'low',
                        });
                        if (srvRes.ok) {
                            const srvData = await srvRes.json();
                            if (srvData?.ok && srvData.header && Array.isArray(srvData.tail) && srvData.tail.length > 0) {
                                await idbSetTail(task.key, {
                                    header: srvData.header,
                                    tail: srvData.tail,
                                    totalCount: srvData.totalCount,
                                    updatedAt: Math.max(Date.now(), task.lastTs),
                                });
                                cachedOk = true;
                            }
                        }
                    } catch { /* 回退到 Worker 全量拉取 */ }

                    if (!cachedOk) {
                        const workerRes = await fetchChatViaWorker('/api/chats/get', init, 'tail', TAIL_CACHE_COUNT);
                        if (workerRes && Array.isArray(workerRes.tail) && workerRes.tail.length > 0 && workerRes.header) {
                            await idbSetTail(task.key, {
                                header: workerRes.header,
                                tail: workerRes.tail,
                                totalCount: workerRes.totalCount,
                                updatedAt: Math.max(Date.now(), task.lastTs),
                            });
                        } else if (!workerRes) {
                            const res = await origFetch('/api/chats/get', init);
                            if (res.ok) {
                                const data = await res.json();
                                if (Array.isArray(data) && data.length > 1) {
                                    await idbSetTail(task.key, {
                                        header: data[0],
                                        tail: data.slice(1).slice(-TAIL_CACHE_COUNT),
                                        totalCount: data.length - 1,
                                        updatedAt: Math.max(Date.now(), task.lastTs),
                                    });
                                }
                            }
                        }
                    }
                } catch {
                    // 单个预缓存失败不影响队列
                }

                await sleep(600);
            }
        } finally {
            prewarmRunning = false;
        }
    };

    const schedulePrewarm = (delayMs = 4000) => {
        clearTimeout(prewarmTimer);
        prewarmTimer = window.setTimeout(runPrewarmQueue, delayMs);
    };
    globalThis.__stNsTriggerPrewarm = schedulePrewarm;

    eventSource.on(event_types.CHAT_CHANGED, () => schedulePrewarm(5000));
    schedulePrewarm(4000);
}

/**
 * 零延迟菜单：跳过 jQuery slideToggle 对 .drawer-content / .inline-drawer-content 的逐帧高度动画
 */
function installInstantMenus() {
    const jq = globalThis.jQuery;
    if (!jq?.fn?.slideToggle || jq.fn.__stNsWrappedSlideToggle) return () => {};

    const origSlideToggle = jq.fn.slideToggle;
    jq.fn.slideToggle = function (...args) {
        if (settings.enabled && settings.instantMenus
            && (this.hasClass('inline-drawer-content') || this.hasClass('drawer-content'))) {
            if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) {
                return origSlideToggle.call(this, { ...args[0], duration: 0 });
            }
            if (args.length === 1 && typeof args[0] === 'function') {
                return origSlideToggle.call(this, 0, args[0]);
            }
            return origSlideToggle.call(this, 0);
        }
        return origSlideToggle.apply(this, args);
    };
    jq.fn.__stNsWrappedSlideToggle = true;

    return () => {
        if (jq?.fn?.__stNsWrappedSlideToggle) {
            jq.fn.slideToggle = origSlideToggle;
            delete jq.fn.__stNsWrappedSlideToggle;
        }
    };
}

/**
 * 无 Layout Thrashing 的隐藏内联面板隔离：
 * 1. 初始化时严格读写分离（先批量读取隐藏状态，再统一写入 data-st-ns-iso），避免交替调用 getComputedStyle + classList 导致 50 次连环强制布局；
 * 2. 点击抽屉时仅同步被点击的单个目标面板，绝不扫描全页 50+ 个面板，也不修改 classList 惊动 MutationObserver。
 */
function installPanelIsolationSync() {
    const syncAllInitial = () => {
        if (!settings.enabled || !settings.panelIsolation) return;
        const panels = document.querySelectorAll('.inline-drawer-content');
        // Phase 1: 纯读取（仅对没有明确 inline style.display 的节点判断）
        const states = [];
        for (let i = 0; i < panels.length; i++) {
            const el = panels[i];
            const disp = el.style.display;
            let hidden = false;
            if (disp === 'none') {
                hidden = true;
            } else if (!disp && !el.classList.contains('th-modern-wi-active-editor-content')) {
                // 使用 getComputedStyle(el).display 判断自身是否隐藏，避免父抽屉未打开时 offsetParent === null 误伤默认展开的子面板
                hidden = getComputedStyle(el).display === 'none';
            }
            states.push(hidden);
        }
        // Phase 2: 纯写入（写 data-* 属性而非 class，避免触发 class MutationObserver）
        for (let i = 0; i < panels.length; i++) {
            const el = panels[i];
            el.classList.remove('st-ns-isolated-panel');
            if (states[i]) {
                if (el.dataset.stNsIso !== '1') el.dataset.stNsIso = '1';
            } else if (el.dataset.stNsIso !== undefined) {
                delete el.dataset.stNsIso;
            }
        }
    };

    const singleTimers = new WeakMap();
    const onClick = (e) => {
        if (!settings.enabled || !settings.panelIsolation) return;
        const wiRow = e.target?.closest?.('#WorldInfo .world_entry');
        if (wiRow) {
            requestAnimationFrame(() => {
                document.querySelectorAll('#WorldInfo .th-modern-wi-active-editor-content[data-st-ns-iso]').forEach((el) => {
                    delete el.dataset.stNsIso;
                });
            });
        }
        const toggle = e.target?.closest?.('.inline-drawer-toggle');
        if (!toggle) return;
        const drawer = toggle.closest('.inline-drawer');
        const content = drawer?.querySelector(':scope > .inline-drawer-content') || drawer?.querySelector('.inline-drawer-content');
        if (!content) return;
        // 点击瞬间立刻解除该单个面板的隔离，保证零延迟展开
        if (content.dataset.stNsIso !== undefined) {
            delete content.dataset.stNsIso;
        }
        const prevTimer = singleTimers.get(content);
        if (prevTimer) clearTimeout(prevTimer);
        singleTimers.set(content, window.setTimeout(() => {
            singleTimers.delete(content);
            if (!settings.enabled || !settings.panelIsolation) return;
            const hidden = content.style.display === 'none';
            if (hidden) {
                content.dataset.stNsIso = '1';
            } else if (content.dataset.stNsIso !== undefined) {
                delete content.dataset.stNsIso;
            }
        }, 200));
    };

    document.addEventListener('click', onClick, true);
    const initTimer = window.setTimeout(() => {
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(syncAllInitial, { timeout: 1000 });
        } else {
            syncAllInitial();
        }
    }, 600);

    return () => {
        document.removeEventListener('click', onClick, true);
        clearTimeout(initTimer);
        document.querySelectorAll('[data-st-ns-iso]').forEach((el) => {
            delete el.dataset.stNsIso;
        });
    };
}

function installOffscreenIframeObserver() {
    if (!settings.enabled || !settings.iframeOpt) return () => {};
    const chatEl = document.getElementById('chat');
    if (!chatEl || typeof IntersectionObserver !== 'function') return () => {};

    const FREEZE_STYLE_ID = 'st_ns_iframe_freeze';
    const observed = new WeakSet();
    const cleanups = [];

    const isRecentHotMes = (el) => {
        const mes = el.closest('#chat > .mes');
        return Boolean(mes && (!mes.nextElementSibling || !mes.nextElementSibling.nextElementSibling));
    };

    // 仅暂停离屏 iframe 内的装饰动画；绝不劫持 iframe 的 requestAnimationFrame，
    // 也绝不对 iframe 设置 content-visibility / contain-intrinsic-size：
    // JS-Slash-Runner 的 iframe 靠内部 rAF + ResizeObserver 测量 body.scrollHeight 回写高度，
    // 拦截 rAF 或跳过渲染会让高度测量滞后/失真，滚回视野时 iframe 突然撑开把尾楼推走或只显示半截。
    const syncIframeFreezeState = (el, offscreen) => {
        try {
            const doc = el.contentDocument || el.contentWindow?.document;
            if (!doc || !doc.head) return;
            const existing = doc.getElementById(FREEZE_STYLE_ID);
            if (offscreen) {
                if (!existing) {
                    const st = doc.createElement('style');
                    st.id = FREEZE_STYLE_ID;
                    st.textContent = '*, *::before, *::after { animation-play-state: paused !important; transition: none !important; }';
                    doc.head.appendChild(st);
                }
            } else if (existing) {
                existing.remove();
            }
        } catch {
            // 跨域或尚未就绪的 iframe 静默跳过
        }
    };

    const applyOffscreenState = (el, offscreen) => {
        if (offscreen) {
            if (el.dataset.stNsOffscreen !== '1') {
                el.dataset.stNsOffscreen = '1';
                syncIframeFreezeState(el, true);
            }
        } else {
            if (el.dataset.stNsOffscreen !== undefined) {
                delete el.dataset.stNsOffscreen;
            }
            syncIframeFreezeState(el, false);
        }
    };

    // 提前 700px 预热解冻，确保上滑到达视野前已完成恢复，不闪白
    const io = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            const el = entry.target;
            const isRecent = isRecentHotMes(el);
            const shouldFreeze = !entry.isIntersecting && !isRecent;
            applyOffscreenState(el, shouldFreeze);
        }
    }, { root: chatEl, rootMargin: '700px 0px' });

    const onIframeLoad = (ev) => {
        const el = ev.currentTarget;
        if (!el || !el.isConnected) return;
        const offscreen = el.dataset.stNsOffscreen === '1' && !isRecentHotMes(el);
        syncIframeFreezeState(el, offscreen);
    };

    const scan = () => {
        const iframes = chatEl.querySelectorAll('.mes_text iframe');
        for (const f of iframes) {
            if (!observed.has(f)) {
                observed.add(f);
                f.addEventListener('load', onIframeLoad, { passive: true });
                cleanups.push(() => f.removeEventListener('load', onIframeLoad));
                io.observe(f);
                syncIframeFreezeState(f, f.dataset.stNsOffscreen === '1' && !isRecentHotMes(f));
            }
        }
    };

    let scanTimer = 0;
    const mo = new MutationObserver(() => {
        clearTimeout(scanTimer);
        scanTimer = window.setTimeout(scan, 160);
    });
    mo.observe(chatEl, { childList: true, subtree: true });
    scan();

    return () => {
        clearTimeout(scanTimer);
        mo.disconnect();
        io.disconnect();
        while (cleanups.length) {
            const fn = cleanups.pop();
            try { fn?.(); } catch { /* ignore */ }
        }
        chatEl.querySelectorAll('[data-st-ns-offscreen]').forEach((el) => {
            delete el.dataset.stNsOffscreen;
            syncIframeFreezeState(el, false);
        });
    };
}

/**
 * 防止点击/三击编辑长楼层时，因 messageText.empty() 瞬间高度塌陷导致 #chat.scrollTop 跌落到上方离屏楼层
 */
function installEditScrollGuard() {
    const chatEl = document.getElementById('chat');
    if (!chatEl) return () => {};

    let lastHandledTa = null;
    let pendingEdit = null;
    let settleRaf = 0;
    let settleTimers = [];
    let userInteracted = false;

    const clearSettle = () => {
        if (settleRaf) {
            cancelAnimationFrame(settleRaf);
            settleRaf = 0;
        }
        for (const t of settleTimers) clearTimeout(t);
        settleTimers = [];
    };

    // 点击编辑时记录被编辑楼层头部在视口中的位置：替换内容后如果布局导致楼层位移（长楼塌缩/上方楼层重排），
    // 只做最小幅度的 scrollTop 修正把楼层拉回原位，绝不主动把编辑框顶到视口顶部或跳到别的楼层
    const recordEditStart = (mes) => {
        if (!mes || !chatEl.contains(mes)) return;
        const chatRect = chatEl.getBoundingClientRect();
        const headerEl = mes.querySelector(':scope > .mes_block > .ch_name') || mes;
        pendingEdit = {
            mes,
            headerEl,
            headerRel: headerEl.getBoundingClientRect().top - chatRect.top,
        };
    };

    const restoreEditAnchor = (pe, ta) => {
        if (!pe || !pe.mes || !pe.mes.isConnected || !pe.mes.contains(ta)) return;
        const chatRect = chatEl.getBoundingClientRect();
        const curRel = pe.headerEl && pe.headerEl.isConnected
            ? pe.headerEl.getBoundingClientRect().top - chatRect.top
            : pe.mes.getBoundingClientRect().top - chatRect.top;
        const delta = curRel - pe.headerRel;
        if (Math.abs(delta) > 2) {
            chatEl.scrollTop += delta;
        }
    };

    // 仅做“最小幅度”滚动让编辑框进入聊天区可见范围；已在视口内则完全不滚
    const revealEditTextarea = (ta) => {
        if (!ta || !ta.isConnected || userInteracted) return;
        const chatRect = chatEl.getBoundingClientRect();
        if (!(chatRect.height > 40)) return;
        const taRect = ta.getBoundingClientRect();
        const topLimit = chatRect.top + 10;
        const bottomLimit = chatRect.bottom - 12;
        const visibleH = bottomLimit - topLimit;
        if (taRect.height > visibleH) {
            // 整框比可视区还高：优先露出编辑框顶部（框内滚动由 textarea 自己处理）
            if (taRect.top < topLimit || taRect.top > topLimit + 48) {
                chatEl.scrollTop += taRect.top - topLimit;
            }
            return;
        }
        if (taRect.bottom > bottomLimit) {
            chatEl.scrollTop += taRect.bottom - bottomLimit;
        } else if (taRect.top < topLimit) {
            chatEl.scrollTop += taRect.top - topLimit;
        }
    };

    const scheduleReveal = (ta, pe) => {
        clearSettle();
        userInteracted = false;
        const run = (withAnchor) => {
            if (userInteracted || !ta.isConnected) return;
            if (withAnchor) restoreEditAnchor(pe, ta);
            revealEditTextarea(ta);
        };
        settleRaf = requestAnimationFrame(() => run(true));
        for (const delay of [60, 180, 400]) {
            settleTimers.push(setTimeout(() => run(false), delay));
        }
    };

    const onUserInteract = () => {
        userInteracted = true;
        clearSettle();
    };

    const onClickCapture = (e) => {
        if (!settings.enabled) return;
        const editBtn = e.target?.closest?.('.mes_edit, .mes_reasoning_edit');
        if (editBtn) {
            recordEditStart(editBtn.closest('#chat > .mes'));
            return;
        }
        if (e.detail >= 2) {
            const mes = e.target?.closest?.('#chat > .mes');
            if (mes && !mes.querySelector('.edit_textarea')) {
                recordEditStart(mes);
            }
        }
    };

    const mo = typeof MutationObserver === 'function' ? new MutationObserver(() => {
        if (!settings.enabled) return;
        const ta = chatEl.querySelector('#curEditTextarea, .edit_textarea, .reasoning_edit_textarea');
        setRootFlag('stNsEditing', Boolean(ta));
        setRootFlag('stNsReasoningEditing', Boolean(chatEl.querySelector('.reasoning_edit_textarea')));
        if (ta && ta !== lastHandledTa) {
            lastHandledTa = ta;
            const pe = pendingEdit;
            pendingEdit = null;
            scheduleReveal(ta, pe);
        } else if (!ta) {
            lastHandledTa = null;
            pendingEdit = null;
            clearSettle();
        }
    }) : null;

    chatEl.addEventListener('click', onClickCapture, { capture: true, passive: true });
    chatEl.addEventListener('touchmove', onUserInteract, { passive: true, capture: true });
    chatEl.addEventListener('wheel', onUserInteract, { passive: true, capture: true });
    if (mo) mo.observe(chatEl, { childList: true, subtree: true });

    return () => {
        setRootFlag('stNsEditing', false);
        setRootFlag('stNsReasoningEditing', false);
        pendingEdit = null;
        clearSettle();
        chatEl.removeEventListener('click', onClickCapture, { capture: true });
        chatEl.removeEventListener('touchmove', onUserInteract, { capture: true });
        chatEl.removeEventListener('wheel', onUserInteract, { capture: true });
        if (mo) mo.disconnect();
    };
}

/**
 * 安装全部运行时优化器
 */
function activateOptimizers() {
    deactivateOptimizers();
    applyBodyFlags();
    try {
        localStorage.setItem(DISABLE_EARLY_PREVIEW_LS_KEY, (settings.enabled && settings.autoRestoreLastChat) ? '0' : '1');
    } catch { /* ignore */ }
    if (!settings.enabled) {
        delete document.documentElement.dataset.stNsBootPreview;
        document.querySelectorAll('#chat > .mes[data-st-ns-chat-preview="1"]').forEach((n) => n.remove());
        globalThis.__stNsRestoreNativeBg?.();
        return;
    }

    applySmartTruncation();
    cleanupFns.push(installImeGuard());
    cleanupFns.push(installEditScrollGuard());
    cleanupFns.push(installScrollOptimizer());
    cleanupFns.push(installInstantLastFloor());
    cleanupFns.push(installTieredRendering());
    cleanupFns.push(installInstantMenus());
    cleanupFns.push(installPanelIsolationSync());
    cleanupFns.push(installOffscreenIframeObserver());
}

function deactivateOptimizers() {
    for (const fn of cleanupFns) {
        try {
            fn();
        } catch (err) {
            console.debug('[st-native-smooth] cleanup error', err);
        }
    }
    cleanupFns = [];
}

/**
 * 渲染扩展设置界面与实时性能监控
 */
// 清理数据库插件（TavernDB ACU）累积的旧模板归档：每个隔离标签只保留最新 keepCount 份。
// 只改 templateArchives；当前模板 template、混合算法状态 hybridAlgoModeByIsolationKey、
// 填表模式 fillModeByIsolationKey、指导表 InternalSheetGuide 与聊天正文一律不碰。
// 同步处理 chat_metadata 与消息上的同名字段镜像（shujuku 双写，两处都要改，否则下次保存会被写回）。
function stNsCleanupAcuTemplateArchives(chatArr, meta, keepCount = 1) {
    const result = { ok: false, reason: '', removed: 0, freedBytes: 0, keptSlots: 0 };
    try {
        const cfg = meta && typeof meta === 'object' ? meta.TavernDB_ACU_ScopedConfig : null;
        if (!cfg || typeof cfg !== 'object') { result.reason = 'no-config'; return result; }
        const slots = cfg.templateArchives;
        if (!slots || typeof slots !== 'object' || Array.isArray(slots)) { result.reason = 'no-archives'; return result; }
        const keep = Math.max(0, Math.floor(Number(keepCount) || 0));
        const beforeBytes = new Blob([JSON.stringify(cfg)]).size;
        const seen = new Set();
        let totalArchives = 0;
        let keepable = 0;
        for (const key of Object.keys(slots)) {
            const arr = Array.isArray(slots[key]) ? slots[key] : [];
            totalArchives += arr.length;
            keepable += Math.min(keep, arr.length);
        }
        if (totalArchives <= keepable) {
            result.ok = true; result.reason = 'nothing-to-do'; result.keptSlots = keepable; return result;
        }
        const cleanContainer = (container, countStats) => {
            if (!container || typeof container !== 'object' || seen.has(container)) return;
            seen.add(container);
            const slotObj = container.templateArchives;
            if (!slotObj || typeof slotObj !== 'object' || Array.isArray(slotObj)) return;
            for (const key of Object.keys(slotObj)) {
                const arr = slotObj[key];
                if (!Array.isArray(arr)) continue;
                if (arr.length <= keep) { if (countStats) result.keptSlots += arr.length; continue; }
                const sorted = arr.slice().sort((a, b) => (Number(b && b.archivedAt) || 0) - (Number(a && a.archivedAt) || 0));
                const kept = keep > 0 ? sorted.slice(0, keep) : [];
                if (countStats) {
                    result.removed += arr.length - kept.length;
                    result.keptSlots += kept.length;
                }
                if (kept.length > 0) slotObj[key] = kept;
                else delete slotObj[key];
            }
            if (Object.keys(slotObj).length === 0) delete container.templateArchives;
        };
        cleanContainer(cfg, true);
        if (Array.isArray(chatArr)) {
            for (const msg of chatArr) {
                if (msg && typeof msg === 'object' && Object.prototype.hasOwnProperty.call(msg, 'TavernDB_ACU_ScopedConfig')) {
                    cleanContainer(msg.TavernDB_ACU_ScopedConfig, false);
                }
            }
        }
        const afterBytes = new Blob([JSON.stringify(cfg)]).size;
        result.freedBytes = Math.max(0, beforeBytes - afterBytes);
        result.ok = true;
        return result;
    } catch (err) {
        result.reason = String(err && err.message || err);
        return result;
    }
}

// ================= 聊天瘦身：清理数据库插件写入聊天的重复存档 =================
// 只处理两类“纯冗余”数据，绝不触碰聊天正文 mes/swipes、变量 variables、extra、
// 当前模板 template、指导表 InternalSheetGuide（头部）、表格数据快照 TavernDB_ACU_IsolatedData：
// 1) 首楼消息里与 chat_metadata 同名且逐字相同的镜像副本（shujuku 旧版双写；读取时优先用头部，删掉不影响功能）
// 2) templateArchives 里多余的旧模板归档（每个隔离标签只保留最新 1 份）
const ST_NS_SLIM_MIRROR_FIELDS = ['TavernDB_ACU_ScopedConfig', 'TavernDB_ACU_InternalSheetGuide', 'TavernDB_ACU_TableHeaderGuide'];

function stNsJsonSize(v) {
    try { return new Blob([JSON.stringify(v)]).size; } catch { return 0; }
}

function stNsCanonicalJson(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(stNsCanonicalJson).join(',') + ']';
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stNsCanonicalJson(v[k])).join(',') + '}';
}

function stNsJsonEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    try {
        if (JSON.stringify(a) === JSON.stringify(b)) return true;
        // 键顺序不同但内容相同也算重复
        return stNsCanonicalJson(a) === stNsCanonicalJson(b);
    } catch { return false; }
}

function stNsSlimPreview(chatArr, meta) {
    const out = { mirrorBytes: 0, archiveBytes: 0, archiveCount: 0, mirrorFields: [], totalBytes: 0 };
    try {
        if (!Array.isArray(chatArr) || chatArr.length === 0 || !meta || typeof meta !== 'object') return out;
        const first = chatArr[0];
        if (first && typeof first === 'object') {
            for (const f of ST_NS_SLIM_MIRROR_FIELDS) {
                if (!Object.prototype.hasOwnProperty.call(first, f)) continue;
                const hv = meta[f];
                if (hv && typeof hv === 'object' && stNsJsonEqual(first[f], hv)) {
                    out.mirrorFields.push(f);
                    out.mirrorBytes += stNsJsonSize(first[f]);
                }
            }
        }
        const cfg = meta.TavernDB_ACU_ScopedConfig;
        const slots = cfg && typeof cfg === 'object' ? cfg.templateArchives : null;
        if (slots && typeof slots === 'object' && !Array.isArray(slots)) {
            for (const key of Object.keys(slots)) {
                const arr = Array.isArray(slots[key]) ? slots[key] : [];
                if (arr.length <= 1) continue;
                const sorted = arr.slice().sort((a, b) => (Number(b && b.archivedAt) || 0) - (Number(a && a.archivedAt) || 0));
                for (const old of sorted.slice(1)) {
                    out.archiveBytes += stNsJsonSize(old);
                    out.archiveCount += 1;
                }
            }
        }
        out.totalBytes = out.mirrorBytes + out.archiveBytes;
    } catch { /* ignore */ }
    return out;
}

function stNsSlimChatStorage(chatArr, meta, { keepArchives = 1 } = {}) {
    const result = { ok: false, changed: false, reason: '', removedMirrors: 0, removedArchives: 0, freedBytes: 0, mirrorFields: [] };
    try {
        if (!Array.isArray(chatArr) || chatArr.length === 0 || !meta || typeof meta !== 'object') {
            result.reason = 'no-chat';
            return result;
        }
        // 1) 首楼镜像：仅当头部存在同名对象且内容完全一致时删除
        const first = chatArr[0];
        if (first && typeof first === 'object') {
            for (const f of ST_NS_SLIM_MIRROR_FIELDS) {
                if (!Object.prototype.hasOwnProperty.call(first, f)) continue;
                const hv = meta[f];
                if (hv && typeof hv === 'object' && stNsJsonEqual(first[f], hv)) {
                    result.freedBytes += stNsJsonSize(first[f]);
                    delete first[f];
                    result.removedMirrors += 1;
                    result.mirrorFields.push(f);
                }
            }
        }
        // 2) 旧模板归档：每个隔离标签只保留最新 keep 份（头部 + 仍存在的首楼镜像同步处理）
        const keep = Math.max(0, Math.floor(Number(keepArchives) || 0));
        const cleanContainer = (container) => {
            if (!container || typeof container !== 'object') return;
            const slots = container.templateArchives;
            if (!slots || typeof slots !== 'object' || Array.isArray(slots)) return;
            for (const key of Object.keys(slots)) {
                const arr = slots[key];
                if (!Array.isArray(arr) || arr.length <= keep) continue;
                const sorted = arr.slice().sort((a, b) => (Number(b && b.archivedAt) || 0) - (Number(a && a.archivedAt) || 0));
                const removed = sorted.slice(keep);
                for (const old of removed) result.freedBytes += stNsJsonSize(old);
                result.removedArchives += removed.length;
                if (keep > 0) slots[key] = sorted.slice(0, keep);
                else delete slots[key];
            }
            if (Object.keys(slots).length === 0) delete container.templateArchives;
        };
        cleanContainer(meta.TavernDB_ACU_ScopedConfig);
        for (const msg of chatArr) {
            if (msg && typeof msg === 'object' && msg.TavernDB_ACU_ScopedConfig) cleanContainer(msg.TavernDB_ACU_ScopedConfig);
        }
        result.changed = result.removedMirrors > 0 || result.removedArchives > 0;
        result.ok = true;
        return result;
    } catch (err) {
        result.reason = String(err && err.message || err);
        return result;
    }
}

// ============ 极限瘦身（只保留“能继续聊”的当前状态；不管旧分支/回退） ============
// 在安全清理之外额外做三件事，仍然不碰正文 mes、当前模板、数据库当前数据、MVU 当前变量：
// A) 数据库快照：只保留最新 full checkpoint 与最新一次“覆盖全部表”的 rebase 及之后的数据；
//    夹在中间、已被后面整表 rebase 完全覆盖的旧帧整帧删除；最新 rebase 帧里被更晚 rebase 覆盖的单表事件删除。
// B) 单分支楼层（swipes 只有 1 个且等于当前正文）：删除 swipes / swipe_info 副本，只保留 mes。
//    多 swipe 的楼层保持原样（避免破坏 swipe 分支与 MVU 的逐 swipe 变量下标）。
// C) 变量快照：超过 20KB 的逐层 variables 只保留最近 20 层，更早的恢复为 [{}]（当前 MVU 状态在最新楼层，不受影响）。
function stNsExtremeSlimAnalyze(chatArr, meta) {
    const out = { ok: false, reason: '', dropFrameIdx: [], dropEventMap: new Map(), swipeIdx: [], varIdx: [], freedBytes: 0 };
    try {
        if (!Array.isArray(chatArr) || chatArr.length === 0) { out.reason = 'no-chat'; return out; }
        let freed = 0;
        // ---- A. 数据库旧快照 ----
        const frames = new Map();
        for (let i = 0; i < chatArr.length; i++) {
            const m = chatArr[i];
            const iso = m && m.TavernDB_ACU_IsolatedData;
            if (iso && typeof iso === 'object' && iso[''] && typeof iso[''] === 'object') frames.set(i, iso['']);
        }
        if (frames.size > 0) {
            const fullIdx = [];
            for (const [i, fr] of frames) {
                const cp = fr.storageFrame && fr.storageFrame.checkpoint;
                if (cp && cp.kind === 'full') fullIdx.push(i);
            }
            if (fullIdx.length > 0) {
                const C = Math.max(...fullIdx);
                const cpData = (frames.get(C).storageFrame.checkpoint.data) || {};
                const sheetKeys = Object.keys(cpData).filter((k) => k.startsWith('sheet_'));
                // 最新的“覆盖全部表”的 rebase 楼层
                let R = -1;
                const sortedIdx = [...frames.keys()].sort((a, b) => a - b);
                for (const i of sortedIdx) {
                    if (i <= C) continue;
                    const ev = frames.get(i).storageFrame.sheetTimelineEvents || [];
                    const keys = new Set(ev.map((e) => e && e.checkpoint && e.checkpoint.sheetKey).filter(Boolean));
                    if (sheetKeys.length > 0 && sheetKeys.every((k) => keys.has(k))) R = i;
                }
                if (R > C) {
                    const allowedSf = ['version', 'logEntries', 'headRevision', 'sheetTimelineEvents', 'summaryVectorIndexFrame', 'checkpoint', 'perSheetCheckpoints'];
                    const drop = [];
                    let safe = true;
                    for (const i of sortedIdx) {
                        if (i <= C || i >= R) continue;
                        const fr = frames.get(i);
                        if (fr.spv79TransitionCheckpoint || fr.compatTransitionCheckpoint) { safe = false; break; }
                        const sf = fr.storageFrame || {};
                        if (Object.keys(sf).some((k) => !allowedSf.includes(k))) { safe = false; break; }
                        let okFrame = true;
                        for (const le of sf.logEntries || []) {
                            for (const k of [...(le.filledSheetKeys || []), ...(le.changedSheetKeys || [])]) {
                                if (!sheetKeys.includes(k)) okFrame = false;
                            }
                            for (const op of le.operations || []) {
                                if (op && op.sheetKey && !sheetKeys.includes(op.sheetKey)) okFrame = false;
                            }
                        }
                        if (!okFrame) { safe = false; break; }
                        drop.push(i);
                    }
                    if (safe) {
                        out.dropFrameIdx = drop;
                        for (const i of drop) freed += stNsJsonSize(chatArr[i].TavernDB_ACU_IsolatedData);
                    }
                    // 最新 rebase 之后：被更晚 rebase 覆盖的单表事件
                    const latest = new Map();
                    for (const i of sortedIdx) {
                        for (const e of frames.get(i).storageFrame.sheetTimelineEvents || []) {
                            const sk = e && e.checkpoint && e.checkpoint.sheetKey;
                            if (sk) latest.set(sk, i);
                        }
                    }
                    for (const i of sortedIdx) {
                        if (i < R) continue;
                        const ev = frames.get(i).storageFrame.sheetTimelineEvents || [];
                        const dropOrd = new Set();
                        for (const e of ev) {
                            const sk = e && e.checkpoint && e.checkpoint.sheetKey;
                            if (sk && (latest.get(sk) ?? i) > i) {
                                dropOrd.add(e.ordinal);
                                freed += stNsJsonSize(e);
                            }
                        }
                        if (dropOrd.size > 0) out.dropEventMap.set(i, dropOrd);
                    }
                }
            }
        }
        // ---- B. 单分支楼层的 swipes 副本 ----
        for (let i = 0; i < chatArr.length; i++) {
            const m = chatArr[i];
            if (!m || typeof m !== 'object') continue;
            const sw = m.swipes;
            if (Array.isArray(sw) && sw.length === 1 && sw[0] === m.mes) {
                out.swipeIdx.push(i);
                freed += stNsJsonSize(sw) + stNsJsonSize(m.swipe_info || []);
            }
        }
        // ---- C. 旧变量快照 ----
        const varSizes = [];
        for (let i = 0; i < chatArr.length; i++) {
            const m = chatArr[i];
            if (!m || typeof m !== 'object' || !m.variables) continue;
            const sz = stNsJsonSize(m.variables);
            if (sz > 20000) varSizes.push([i, sz]);
        }
        if (varSizes.length > 20) {
            const dropVars = varSizes.slice(0, varSizes.length - 20);
            out.varIdx = dropVars.map((x) => x[0]);
            for (const [, sz] of dropVars) freed += Math.max(0, sz - 4);
        }
        out.freedBytes = freed;
        out.ok = true;
        return out;
    } catch (err) {
        out.reason = String(err && err.message || err);
        return out;
    }
}

function stNsExtremeSlimApply(chatArr, meta) {
    const result = { ok: false, changed: false, reason: '', removedFrames: 0, removedEvents: 0, removedSwipes: 0, trimmedVars: 0, freedBytes: 0 };
    const plan = stNsExtremeSlimAnalyze(chatArr, meta);
    if (!plan.ok) { result.reason = plan.reason; return result; }
    try {
        for (const i of plan.dropFrameIdx) {
            const m = chatArr[i];
            if (m && m.TavernDB_ACU_IsolatedData) {
                delete m.TavernDB_ACU_IsolatedData;
                result.removedFrames += 1;
            }
        }
        for (const [i, ordSet] of plan.dropEventMap) {
            const m = chatArr[i];
            const fr = m && m.TavernDB_ACU_IsolatedData && m.TavernDB_ACU_IsolatedData[''];
            const sf = fr && fr.storageFrame;
            if (!sf || !Array.isArray(sf.sheetTimelineEvents)) continue;
            const before = sf.sheetTimelineEvents.length;
            sf.sheetTimelineEvents = sf.sheetTimelineEvents.filter((e) => !ordSet.has(e && e.ordinal));
            result.removedEvents += before - sf.sheetTimelineEvents.length;
            // 清空后若该帧只剩空壳则删除整个字段
            const hasCheckpoint = sf.checkpoint && sf.checkpoint.kind === 'full';
            const hasEvents = Array.isArray(sf.sheetTimelineEvents) && sf.sheetTimelineEvents.length > 0;
            const hasLogs = Array.isArray(sf.logEntries) && sf.logEntries.length > 0;
            const hasPerSheet = sf.perSheetCheckpoints && Object.keys(sf.perSheetCheckpoints).length > 0;
            const hasVector = sf.summaryVectorIndexFrame && Object.keys(sf.summaryVectorIndexFrame).length > 0;
            if (!hasCheckpoint && !hasEvents && !hasLogs && !hasPerSheet && !hasVector) {
                delete m.TavernDB_ACU_IsolatedData;
                result.removedFrames += 1;
            }
        }
        for (const i of plan.swipeIdx) {
            const m = chatArr[i];
            if (!m) continue;
            delete m.swipes;
            delete m.swipe_info;
            if (m.swipe_id !== 0 && m.swipe_id !== undefined) m.swipe_id = 0;
            result.removedSwipes += 1;
        }
        for (const i of plan.varIdx) {
            const m = chatArr[i];
            if (!m) continue;
            m.variables = [{}];
            result.trimmedVars += 1;
        }
        result.changed = result.removedFrames > 0 || result.removedEvents > 0 || result.removedSwipes > 0 || result.trimmedVars > 0;
        result.freedBytes = plan.freedBytes;
        result.ok = true;
        return result;
    } catch (err) {
        result.reason = String(err && err.message || err);
        return result;
    }
}

function stNsSlimCanRun() {
    try {
        if (!settings.enabled || !settings.autoSlimChat) return false;
        if (globalThis.__stNsPreviewActive || globalThis.__stNsChatSyncing || pendingFullLoad) return false;
        if (typeof globalThis.__stNsChatSaveInFlight === 'function' && globalThis.__stNsChatSaveInFlight() > 0) return false;
        // 只认酒馆真实 UI 状态（停止按钮可见 / 有流式消息）；__stNsGenerating 可能因插件漏发 ENDED 永久卡在 true
        if (typeof isStGenerationActive === 'function' ? isStGenerationActive() : !!globalThis.__stNsGenerating) return false;
        return Array.isArray(chat) && chat.length > 0 && !!chat_metadata && typeof chat_metadata === 'object';
    } catch { return false; }
}

let stNsAutoSlimTimer = 0;
let stNsAutoSlimRetry = 0;
let stNsAutoSlimRunning = false;

function stNsRefreshSlimStats() {
    const el = document.getElementById('st_ns_slim_stats');
    if (!el) return;
    try {
        if (!Array.isArray(chat) || chat.length === 0 || !chat_metadata) { el.textContent = '当前没有打开的聊天'; return; }
        const p = stNsSlimPreview(chat, chat_metadata);
        const parts = [];
        if (p.mirrorFields.length) parts.push(`首楼重复镜像 ${p.mirrorFields.length} 项 ${(p.mirrorBytes / (1024 * 1024)).toFixed(1)} MB`);
        if (p.archiveCount) parts.push(`旧模板归档 ${p.archiveCount} 份 ${(p.archiveBytes / (1024 * 1024)).toFixed(1)} MB`);
        let text = p.totalBytes > 0
            ? `可清理约 ${(p.totalBytes / (1024 * 1024)).toFixed(1)} MB（${parts.join(' + ')}）`
            : '当前聊天没有可清理的重复副本/旧模板归档';
        if (settings.extremeSlimChat) {
            const ep = stNsExtremeSlimAnalyze(chat, chat_metadata);
            if (ep.ok && ep.freedBytes > 0) text += `；极限模式可再清 ${(ep.freedBytes / (1024 * 1024)).toFixed(1)} MB`;
        }
        el.textContent = text;
    } catch { el.textContent = ''; }
}

async function stNsAutoSlimNow({ manual = false, forceExtreme = false } = {}) {
    if (stNsAutoSlimRunning) return null;
    if (!manual && !stNsSlimCanRun()) return null;
    const useExtreme = forceExtreme || settings.extremeSlimChat;
    const preview = stNsSlimPreview(chat, chat_metadata);
    const extPlan = useExtreme ? stNsExtremeSlimAnalyze(chat, chat_metadata) : null;
    const totalBytes = preview.totalBytes + (extPlan && extPlan.ok ? extPlan.freedBytes : 0);
    if (totalBytes <= 0) { stNsRefreshSlimStats(); return null; }
    const minBytes = Math.max(1, Number(settings.autoSlimMinMB) || 1) * 1024 * 1024;
    if (!manual && totalBytes < minBytes) return null;
    stNsAutoSlimRunning = true;
    try {
        const res = stNsSlimChatStorage(chat, chat_metadata, { keepArchives: 1 });
        const extRes = useExtreme ? stNsExtremeSlimApply(chat, chat_metadata) : null;
        const changed = (res.ok && res.changed) || (extRes && extRes.changed);
        if (!changed) return res;
        const saveFn = globalThis.SillyTavern?.getContext?.()?.saveChat;
        if (typeof saveFn === 'function') await saveFn();
        const freed = (res.freedBytes || 0) + (extRes && extRes.freedBytes ? extRes.freedBytes : 0);
        const freedMb = (freed / (1024 * 1024)).toFixed(1);
        const bits = [];
        if (res.removedMirrors) bits.push(`首楼镜像 ${res.removedMirrors} 项`);
        if (res.removedArchives) bits.push(`旧模板归档 ${res.removedArchives} 份`);
        if (extRes && extRes.changed) {
            if (extRes.removedFrames) bits.push(`旧表格快照帧 ${extRes.removedFrames} 个`);
            if (extRes.removedEvents) bits.push(`旧表快照事件 ${extRes.removedEvents} 条`);
            if (extRes.removedSwipes) bits.push(`单分支 swipes 副本 ${extRes.removedSwipes} 楼`);
            if (extRes.trimmedVars) bits.push(`旧变量快照 ${extRes.trimmedVars} 层`);
        }
        try {
            globalThis.toastr?.success?.(
                `已清理重复副本：${bits.join('、')}（约 ${freedMb} MB）`,
                '酒馆伴侣 · 聊天瘦身',
                { timeOut: 3800, preventDuplicates: true },
            );
        } catch { /* ignore */ }
        stNsRefreshSlimStats();
        return { ok: true, changed: true, freedBytes: freed, safe: res, extreme: extRes };
    } catch (err) {
        console.debug('[st-native-smooth] chat slim failed', err);
        return null;
    } finally {
        stNsAutoSlimRunning = false;
    }
}

function stNsAutoSlimAttempt() {
    if (!settings.enabled || !settings.autoSlimChat) return;
    if (!stNsSlimCanRun()) {
        // 聊天仍在加载/保存/生成中：稍后重试（最多约 30 秒，之后交给定时巡检）
        if (stNsAutoSlimRetry < 6) {
            stNsAutoSlimRetry += 1;
            stNsAutoSlimTimer = window.setTimeout(stNsAutoSlimAttempt, 5000);
        }
        return;
    }
    stNsAutoSlimRetry = 0;
    stNsAutoSlimNow().catch(() => {});
}

function scheduleStNsAutoSlim(delay = 5000) {
    if (!settings.enabled || !settings.autoSlimChat) return;
    clearTimeout(stNsAutoSlimTimer);
    stNsAutoSlimRetry = 0;
    stNsAutoSlimTimer = window.setTimeout(stNsAutoSlimAttempt, delay);
}

function installAutoSlimChat() {
    if (globalThis.__stNsAutoSlimInstalled) return;
    globalThis.__stNsAutoSlimInstalled = true;
    try {
        eventSource.on(event_types.CHAT_CHANGED, () => scheduleStNsAutoSlim(6000));
        eventSource.on(event_types.GENERATION_ENDED, () => scheduleStNsAutoSlim(5000));
        eventSource.on(event_types.MESSAGE_RECEIVED, () => scheduleStNsAutoSlim(5000));
        eventSource.on(event_types.MESSAGE_DELETED, () => scheduleStNsAutoSlim(4000));
    } catch { /* ignore */ }
    // 定时巡检：兜底处理插件稍后重新写回首楼镜像的情况
    window.setInterval(() => {
        try {
            // 自愈：某些插件在启动/静默生成时只发 GENERATION_STARTED 不发 ENDED，会让 __stNsGenerating 永久卡在 true；
            // 以酒馆真实 UI 状态（停止按钮/流式消息）为准纠正，避免后台预热/回填/清理被永久拦截
            if (globalThis.__stNsGenerating && typeof isStGenerationActive === 'function' && !isStGenerationActive()
                && !(typeof globalThis.__stNsChatSaveInFlight === 'function' && globalThis.__stNsChatSaveInFlight() > 0)) {
                globalThis.__stNsGenerating = false;
            }
            if (!settings.enabled || !settings.autoSlimChat) return;
            if (!stNsSlimCanRun()) return;
            const minBytes = Math.max(1, Number(settings.autoSlimMinMB) || 1) * 1024 * 1024;
            let total = stNsSlimPreview(chat, chat_metadata).totalBytes;
            if (settings.extremeSlimChat) {
                const ep = stNsExtremeSlimAnalyze(chat, chat_metadata);
                if (ep.ok) total += ep.freedBytes;
            }
            if (total >= minBytes) stNsAutoSlimNow().catch(() => {});
        } catch { /* ignore */ }
    }, 60000);
    window.setTimeout(() => scheduleStNsAutoSlim(3000), 8000);
}

function renderSettingsUi() {
    const container = document.getElementById('extensions_settings');
    if (!container || document.getElementById('st_native_smooth_settings')) return;

    const html = `
    <div id="st_native_smooth_settings" class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>酒馆伴侣</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content st-ns-panel">
            <div class="st-ns-metrics">
                <div>
                    <div>实时帧率</div>
                    <div id="st_ns_fps" class="st-ns-metric-val">-- FPS</div>
                </div>
                <div>
                    <div>卡顿长任务</div>
                    <div id="st_ns_longtasks" class="st-ns-metric-val">0</div>
                </div>
                <div>
                    <div>聊天消息数</div>
                    <div id="st_ns_mes_count" class="st-ns-metric-val">0</div>
                </div>
            </div>

            <label class="checkbox_label">
                <input id="st_ns_enabled" type="checkbox" ${settings.enabled ? 'checked' : ''} />
                <span>启用性能优化总开关</span>
            </label>

            <div class="st-ns-tabs" role="tablist">
                <button type="button" class="st-ns-tab-btn is-active" data-st-ns-tab="boot">启动秒开</button>
                <button type="button" class="st-ns-tab-btn" data-st-ns-tab="chat">聊天渲染</button>
                <button type="button" class="st-ns-tab-btn" data-st-ns-tab="ui">界面优化</button>
                <button type="button" class="st-ns-tab-btn" data-st-ns-tab="video">视频背景</button>
                <button type="button" class="st-ns-tab-btn" data-st-ns-tab="server">后端助手</button>
                <button type="button" class="st-ns-tab-btn" data-st-ns-tab="diag">日志诊断</button>
            </div>

            <div class="st-ns-tab-pane is-active" data-st-ns-pane="boot">
                <label class="checkbox_label">
                    <input id="st_ns_tail_cache" type="checkbox" ${settings.tailCacheInstantLoad ? 'checked' : ''} />
                    <span>尾楼缓存秒开 + Worker 多线程解析</span>
                </label>
                <label class="checkbox_label">
                    <input id="st_ns_auto_restore_chat" type="checkbox" ${settings.autoRestoreLastChat ? 'checked' : ''} />
                    <span>自动恢复上次聊天页面</span>
                </label>
                <div class="st-ns-desc">刷新页面启动后自动打开上次退出前所在的聊天（配合尾楼秒开可实现免点击直达）。</div>

                <label class="checkbox_label">
                    <input id="st_ns_bg_prewarm" type="checkbox" ${settings.backgroundPrewarmCache ? 'checked' : ''} />
                    <span>后台按最近打开/保存顺序静默预缓存</span>
                </label>
                <div class="st-ns-desc">空闲时按最近聊天时间倒序在 Worker 线程静默缓存最后 5 楼，不卡主线程；加载完整 JSON 前锁定发送与覆盖保存。</div>

                <label class="checkbox_label">
                    <input id="st_ns_css_snapshot_opt" type="checkbox" ${settings.cssSnapshot ? 'checked' : ''} />
                    <span>CSS 样式快照预注入（消除启动原版界面闪烁）</span>
                </label>
                <div class="st-ns-desc">记住前端助手/主题注入的样式与变量，下次打开第 1 毫秒先贴上外观，待脚本就绪后自动替换。</div>

                <label class="checkbox_label">
                    <input id="st_ns_cdn_cache" type="checkbox" ${settings.cdnLocalCache ? 'checked' : ''} />
                    <span>CDN 资源本地缓存（拦截并本地直出外网 JS/CSS/字体）</span>
                </label>
                <div class="st-ns-desc">当其他插件请求 jsDelivr/unpkg/GitHub Raw/zeoseven 等外网 CDN 时自动缓存到本地 IndexedDB，后续直接由本插件返回，无需再走外网。</div>
                <div class="st-ns-row st-ns-cdn-row" style="margin-bottom:2px;">
                    <span id="st_ns_cdn_stats" style="font-size:12px;opacity:0.85;">CDN 缓存统计中...</span>
                    <button id="st_ns_clear_cdn_cache" type="button" class="menu_button st-ns-btn-mini" style="margin-left:auto;">清空 CDN 缓存</button>
                </div>
            </div>

            <div class="st-ns-tab-pane" data-st-ns-pane="chat">
                <label class="checkbox_label">
                    <input id="st_ns_smart_truncation" type="checkbox" ${settings.smartTruncation ? 'checked' : ''} />
                    <span>大聊天首屏条数保护（推荐）</span>
                </label>
                <label class="checkbox_label">
                    <input id="st_ns_instant_last_floor" type="checkbox" ${settings.instantLastFloor ? 'checked' : ''} />
                    <span>秒开最后一楼 + 后台向上渐进渲染</span>
                </label>
                <label class="checkbox_label">
                    <input id="st_ns_auto_load_scroll" type="checkbox" ${settings.autoLoadOnScroll ? 'checked' : ''} />
                    <span>滚动时按需升级占位楼层</span>
                </label>
                <label class="checkbox_label">
                    <input id="st_ns_tiered_rendering" type="checkbox" ${settings.tieredRendering !== false ? 'checked' : ''} />
                    <span>三层渐进渲染（占位楼层 + 文字层 + 按需升级完整楼层）</span>
                </label>
                <div class="st-ns-desc">开启聊天时立即铺满全部历史楼层占位（真实楼层号 + 摘要），滚动经过先显示纯文本，停止滚动后再升级为完整楼层（含图片/iframe），不再批量插入完整 DOM。关闭后回退为旧的“显示更多消息”回填方式。</div>
                <div class="st-ns-desc">“滚动时按需升级占位楼层”开启：滚动经过的占位楼层会自动升级为文字层/完整楼层；关闭后只升级当前视口附近的楼层。</div>
                <label class="checkbox_label">
                    <input id="st_ns_conflict_dialog" type="checkbox" ${settings.conflictDialog !== false ? 'checked' : ''} />
                    <span>保存冲突时弹出确认框（新建副本聊天 / 刷新楼层 / 取消）</span>
                </label>
                <div class="st-ns-desc">数据安全层（内容哈希 CAS、写前快照、断崖/残片守卫）始终开启，不受上方总开关影响。</div>
                <label class="checkbox_label">
                    <input id="st_ns_hide_save_locked_toast" type="checkbox" ${settings.hideSaveLockedErrorToast !== false ? 'checked' : ''} />
                    <span>插件拦截保存期间，不显示酒馆“聊天无法保存”报错提示</span>
                </label>
                <div class="st-ns-desc">尾楼缓存加载/后台同步/尾楼残片等保护窗口内，本扩展会主动拦截保存以防覆盖完整记录，酒馆因此弹出的“聊天无法保存（检查服务器连接并刷新页面以防止数据丢失）”红色报错将被屏蔽；本扩展自己的“酒馆伴侣 · 数据保护”黄色提示仍保留。</div>
                <div class="st-ns-desc" id="st_ns_ext_compat_warn" style="display:none;color:var(--warning,#e0a030);"></div>
                <div class="st-ns-row">
                    <button id="st_ns_cleanup_conflict_copies" type="button" class="menu_button">清理 7 天前的冲突副本</button>
                </div>
                <div class="st-ns-desc">只删除按“原名 - 冲突副本 #N - YYYYMMDD-HHmmss.jsonl”命名的副本文件，不会触碰正常聊天记录；点击后会先确认。</div>
                <div class="st-ns-row">
                    <button id="st_ns_cleanup_acu_archives" type="button" class="menu_button">清理数据库模板归档（保留最新 1 份）</button>
                </div>
                <div class="st-ns-desc">只删除数据库插件（TavernDB ACU）在 chat_metadata 与首楼消息里双写累积的历史模板归档 templateArchives，每个隔离标签只保留最新 1 份；当前生效模板、混合算法安全快照、填表模式与指导表均不改动，聊天正文与表格数据不受影响；点击后会先确认。</div>
                <label class="checkbox_label">
                    <input id="st_ns_auto_slim_chat" type="checkbox" ${settings.autoSlimChat ? 'checked' : ''} />
                    <span>自动清理重复副本与旧模板归档（推荐）</span>
                </label>
                <div class="st-ns-desc"><b>名词说明：</b>① <b>首楼重复镜像</b>＝数据库插件把当前配置同时写进聊天头部和首楼消息，两份逐字相同；② <b>模板归档</b>＝切换模板/混合模式时插件存下的旧模板历史版本（templateArchives），不是当前模板；③ <b>表格快照</b>＝每层楼里数据库插件存的整表数据（IsolatedData），用于重建/回退表格。<br>本项只自动清理 ① 和 ②（②每个隔离标签保留最新 1 份）；不碰聊天正文、变量快照、当前模板、表格快照与数据库/MVU 状态。</div>
                <div class="st-ns-row st-ns-slim-row">
                    <span id="st_ns_slim_stats" style="font-size:12px;opacity:0.85;">正在统计可清理体积...</span>
                    <button id="st_ns_slim_now" type="button" class="menu_button st-ns-btn-mini" style="margin-left:auto;">清理重复副本与旧模板归档</button>
                </div>
                <label class="checkbox_label">
                    <input id="st_ns_extreme_slim_chat" type="checkbox" ${settings.extremeSlimChat ? 'checked' : ''} />
                    <span>极限模式（只保留当前状态，丢弃旧分支/旧快照）</span>
                </label>
                <div class="st-ns-desc"><b>极限瘦身</b>＝在安全清理之外，再删三类“只用于回退”的历史数据：① <b>旧表格快照</b>（被后面整表快照完全覆盖的旧快照帧/单表事件，只留当前数据库状态需要的最新快照）；② <b>旧 swipe 分支</b>（只有单个分支的楼层，删掉 swipes/swipe_info 里重复存的一份正文）；③ <b>旧变量快照</b>（20 楼以前的 MVU variables 恢复成空，最近 20 楼保留）。<br>不会动每层正文、当前模板、数据库当前数据、MVU 当前变量，可继续正常聊天；代价：不能回退/重刷到旧楼层，也不能再切回旧 swipe 分支。开启后每次自动清理都会顺便保持精简。</div>
                <div class="st-ns-row">
                    <button id="st_ns_extreme_slim_now" type="button" class="menu_button st-ns-btn-mini">极限瘦身（清旧表格快照/旧分支/旧变量快照）</button>
                </div>
                <div class="st-ns-row">
                    <label for="st_ns_truncation_count">空闲预热完整楼层预算</label>
                    <select id="st_ns_truncation_count" class="text_pole" style="width: auto; min-width: 110px;">
                        <option value="5" ${settings.smartTruncationCount === 5 ? 'selected' : ''}>5 楼（极速·重型状态栏）</option>
                        <option value="10" ${settings.smartTruncationCount === 10 ? 'selected' : ''}>10 楼（轻快）</option>
                        <option value="15" ${settings.smartTruncationCount === 15 ? 'selected' : ''}>15 楼（省内存）</option>
                        <option value="25" ${settings.smartTruncationCount === 25 ? 'selected' : ''}>25 楼（推荐）</option>
                        <option value="40" ${settings.smartTruncationCount === 40 ? 'selected' : ''}>40 楼</option>
                        <option value="60" ${settings.smartTruncationCount === 60 ? 'selected' : ''}>60 楼（最顺滑）</option>
                    </select>
                </div>
                <div class="st-ns-desc">开启三层渐进渲染时：控制首屏及滚动停止后空闲时自动升级为完整楼层（含图片/iframe）的楼层预算，数值越大越顺滑但占用更高；关闭三层渐进渲染时，仍作为旧回填路径的截断条数上限。</div>

                <label class="checkbox_label">
                    <input id="st_ns_chat_cv" type="checkbox" ${settings.chatVirtualization ? 'checked' : ''} />
                    <span>离屏消息虚拟化 (content-visibility)</span>
                </label>
                <div class="st-ns-desc">跳过屏幕外历史消息与数据库插件旧卡片的布局重绘，保留最新热渲染。</div>

                <label class="checkbox_label">
                    <input id="st_ns_table_opt" type="checkbox" ${settings.tableOpt ? 'checked' : ''} />
                    <span>数据库表格布局隔离</span>
                </label>
                <div class="st-ns-desc">隔离消息内大型 table / pre 块的重排传播，防止表格变化拖慢整页。</div>

                <label class="checkbox_label">
                    <input id="st_ns_iframe_opt" type="checkbox" ${settings.iframeOpt ? 'checked' : ''} />
                    <span>前端助手 iframe 与消息容器隔离</span>
                </label>
                <div class="st-ns-desc">为每条消息及前端助手 iframe 添加 CSS contain 边界，防止局部渲染波及整页。</div>

                <label class="checkbox_label">
                    <input id="st_ns_ime_guard" type="checkbox" ${settings.imeGuard ? 'checked' : ''} />
                    <span>输入法防卡顿与防缩小循环</span>
                </label>
                <div class="st-ns-desc">组词期间锁定输入框最小高度，合并视口重排，优化手机端键盘展开/收起流畅度与编辑防遮挡。</div>
            </div>

            <div class="st-ns-tab-pane" data-st-ns-pane="ui">
                <label class="checkbox_label">
                    <input id="st_ns_scroll_opt" type="checkbox" ${settings.scrollOpt ? 'checked' : ''} />
                    <span>滑动期间屏蔽重元素命中测试</span>
                </label>
                <label class="checkbox_label">
                    <input id="st_ns_typing_opt" type="checkbox" ${settings.typingOpt ? 'checked' : ''} />
                    <span>打字期间暂停背景装饰动画</span>
                </label>
                <label class="checkbox_label">
                    <input id="st_ns_snappy" type="checkbox" ${settings.snappyUi ? 'checked' : ''} />
                    <span>紧凑轻量过渡动画 (120ms)</span>
                </label>
                <label class="checkbox_label">
                    <input id="st_ns_instant_menus" type="checkbox" ${settings.instantMenus ? 'checked' : ''} />
                    <span>零延迟菜单展开（跳过 jQuery 逐帧高度动画）</span>
                </label>
                <label class="checkbox_label">
                    <input id="st_ns_panel_isolation" type="checkbox" ${settings.panelIsolation ? 'checked' : ''} />
                    <span>隐藏面板渲染隔离（跳过未展开抽屉与浮层的样式重算）</span>
                </label>

                <div class="st-ns-row">
                    <label for="st_ns_blur_mode">毛玻璃 (backdrop-filter) 策略</label>
                    <select id="st_ns_blur_mode" class="text_pole" style="width: auto; min-width: 140px;">
                        <option value="smart" ${settings.blurMode === 'smart' ? 'selected' : ''}>智能（滑动/打字关闭）</option>
                        <option value="off" ${settings.blurMode === 'off' ? 'selected' : ''}>完全关闭（最流畅）</option>
                        <option value="native" ${settings.blurMode === 'native' ? 'selected' : ''}>保持原版</option>
                    </select>
                </div>
            </div>

            <div class="st-ns-tab-pane" data-st-ns-pane="video">
                <div class="st-ns-card" style="margin-bottom:8px;">
                    <div class="st-ns-card-title">
                        <span>视频背景快捷控制</span>
                    </div>
                    <label class="checkbox_label" style="margin:0;">
                        <input id="st_ns_mp4_bg_enabled" type="checkbox" ${settings.mp4BgEnabled ? 'checked' : ''} />
                        <span>支持背景播放视频（H.264 MP4/WebM）</span>
                    </label>
                    <label class="checkbox_label" style="margin:0;font-weight:600;" title="开启后使用下方播放列表视频覆盖酒馆背景；关闭后立即恢复显示你在酒馆背景页选择的壁纸/视频">
                        <input id="st_ns_playlist_override_toggle" type="checkbox" ${settings.videoSourceMode !== 'none' ? 'checked' : ''} />
                        <span>启用播放列表视频（关闭则显示酒馆背景）</span>
                    </label>
                    <label id="st_ns_player_bar_visible_label" class="checkbox_label${settings.videoSourceMode === 'none' ? ' st-ns-disabled-label' : ''}" style="margin:0;" title="${settings.videoSourceMode === 'none' ? '当前为酒馆背景模式，切回播放列表后可调整' : '显示或隐藏消息页顶部视频播放控制器'}">
                        <input id="st_ns_player_bar_visible" type="checkbox" ${settings.playerBarVisible !== false ? 'checked' : ''} ${settings.videoSourceMode === 'none' ? 'disabled' : ''} />
                        <span>显示顶部播放器</span>
                    </label>
                    <div class="st-ns-row" style="margin: 2px 0 0 0; gap: 8px; flex-wrap: wrap;">
                        <label class="checkbox_label" style="margin:0;">
                            <input id="st_ns_mp4_bg_sound" type="checkbox" ${settings.mp4BgSound ? 'checked' : ''} />
                            <span>开启声音</span>
                        </label>
                        <input id="st_ns_mp4_bg_volume" type="range" min="0" max="100" value="${Math.round((Number(settings.mp4BgVolume) ?? 0.5) * 100)}" style="width: 90px;" title="背景视频音量" />
                        <button id="st_ns_mp4_upload_btn" type="button" class="menu_button st-ns-btn-mini" style="margin-left:auto;">导入 MP4 到酒馆背景</button>
                        <input id="st_ns_mp4_upload_input" type="file" accept="video/mp4,.mp4,video/webm,.webm" style="display:none;" />
                    </div>
                </div>

                <label class="checkbox_label">
                    <input id="st_ns_bg_animated_defer" type="checkbox" ${settings.bgAnimatedDefer ? 'checked' : ''} />
                    <span>大体积动图/视频背景首帧秒开与防闪烁</span>
                </label>
                <div class="st-ns-desc">对 .webp / .mp4 背景自动缓存首帧静图：启动先贴首帧零阻塞，待扩展与聊天同步空闲后再切换动图/视频。</div>

                <!-- 区域 1：播放方式与画面适配 -->
                <div class="st-ns-card">
                    <div class="st-ns-card-title">
                        <span>1. 播放方式与画面适配</span>
                        <span id="st_ns_smb_status" class="st-ns-desc" style="margin:0; font-weight:400;">未连接</span>
                    </div>
                    <div class="st-ns-grid-2">
                        <select id="st_ns_video_source_mode" class="text_pole" title="启动与播放方式">
                            <option value="none" ${settings.videoSourceMode === 'none' ? 'selected' : ''}>关闭轮播</option>
                            <option value="playlist" ${settings.videoSourceMode === 'playlist' ? 'selected' : ''}>播放当前选中列表</option>
                            <option value="smb" ${settings.videoSourceMode === 'smb' ? 'selected' : ''}>仅播放 SMB 文件夹</option>
                            <option value="local" ${settings.videoSourceMode === 'local' ? 'selected' : ''}>仅播放本地文件夹</option>
                            <option value="web" ${settings.videoSourceMode === 'web' ? 'selected' : ''}>仅播放网络视频 (WebDAV/HTTP/直链)</option>
                        </select>
                        <select id="st_ns_smb_order" class="text_pole" title="播放顺序">
                            <option value="sequence" ${settings.smbOrder === 'sequence' ? 'selected' : ''}>列表循环</option>
                            <option value="random" ${settings.smbOrder === 'random' ? 'selected' : ''}>随机播放</option>
                            <option value="single" ${settings.smbOrder === 'single' ? 'selected' : ''}>单曲循环</option>
                        </select>
                    </div>
                    <div class="st-ns-grid-2">
                        <select id="st_ns_video_fit_mode" class="text_pole" title="画面适配模式（横竖通用）">
                            <option value="blur_fill" ${settings.videoFitMode === 'blur_fill' ? 'selected' : ''}>完整不裁切 + 模糊填充</option>
                            <option value="contain" ${settings.videoFitMode === 'contain' ? 'selected' : ''}>完整不裁切 + 黑边</option>
                            <option value="cover" ${settings.videoFitMode === 'cover' ? 'selected' : ''}>铺满全屏（裁切）</option>
                        </select>
                        <select id="st_ns_smb_cache_mode" class="text_pole" title="局域网视频缓存与预缓存策略">
                            <option value="preload" ${(settings.smbCacheMode || 'preload') === 'preload' ? 'selected' : ''}>缓存 + 预缓存下个</option>
                            <option value="current" ${settings.smbCacheMode === 'current' ? 'selected' : ''}>仅缓存当前视频</option>
                            <option value="off" ${settings.smbCacheMode === 'off' ? 'selected' : ''}>不缓存（纯直读）</option>
                        </select>
                    </div>
                    <div class="st-ns-cache-row">
                        <span class="st-ns-desc" style="margin:0;white-space:nowrap;">缓存上限 (MB)</span>
                        <input id="st_ns_smb_cache_max_mb" type="number" class="text_pole" min="100" max="51200" step="100" value="${Math.max(100, Number(settings.smbCacheMaxMB) || 1024)}" title="缓存文件夹最大容量（MB），超出后自动删除最早缓存的视频" />
                        <button id="st_ns_smb_cache_clear_btn" type="button" class="menu_button st-ns-btn-compact">清理缓存</button>
                    </div>
                    <div id="st_ns_smb_cache_usage" class="st-ns-desc" style="margin:0;"></div>
                    <label class="checkbox_label" style="margin:0;" title="防止看网络视频占满宽带导致 AI 请求/Cloudflare 502">
                        <input id="st_ns_video_pause_on_gen" type="checkbox" ${settings.pausePrefetchDuringGen !== false ? 'checked' : ''} />
                        <span>AI 生成期暂停预缓存并降速让路</span>
                    </label>
                    <div class="st-ns-kv-row">
                        <span class="st-ns-kv-label">平时视频限速 (KB/s，0 为不限)</span>
                        <input id="st_ns_video_max_kbps" type="number" class="text_pole st-ns-kv-input" min="0" max="102400" step="128" value="${Math.max(0, Number(settings.videoMaxKBps ?? 1536))}" title="网络视频最大流速（KB/s，0 为不限，建议 1024~2048）" />
                    </div>
                    <div class="st-ns-kv-row">
                        <span class="st-ns-kv-label">AI 生成期视频限速 (KB/s，0 为不限)</span>
                        <input id="st_ns_video_gen_max_kbps" type="number" class="text_pole st-ns-kv-input" min="0" max="102400" step="128" value="${Math.max(0, Number(settings.videoGenMaxKBps ?? 512))}" title="AI 生成期间视频最大流速（KB/s，0 为不限，建议 384~768）" />
                    </div>
                    <div class="st-ns-kv-row">
                        <span class="st-ns-kv-label">缓存过慢自动切换阈值 (KB/s，0 关闭)</span>
                        <input id="st_ns_video_slow_kbps" type="number" class="text_pole st-ns-kv-input" min="0" max="51200" step="50" value="${Math.max(0, Number(settings.videoSlowThresholdKBps ?? 100))}" title="当前视频缓存速度低于该值时开始计时切换（0 表示永不因缓存慢自动切走）" />
                    </div>
                    <div class="st-ns-kv-row">
                        <span class="st-ns-kv-label">持续低速几秒后切换下一个 (秒)</span>
                        <input id="st_ns_video_slow_sec" type="number" class="text_pole st-ns-kv-input" min="2" max="60" step="1" value="${Math.max(2, Math.min(60, Number(settings.videoSlowDurationSec ?? 5)))}" title="连续低于上述缓存速度多少秒后放弃当前视频并切换下一个" />
                    </div>
                    <div class="st-ns-row" style="gap: 10px; flex-wrap: wrap;">
                        <label class="checkbox_label" style="margin:0;">
                            <input id="st_ns_video_rotate_landscape" type="checkbox" ${settings.videoRotateLandscape ? 'checked' : ''} />
                            <span>竖屏模式（长边作竖边）</span>
                        </label>
                        <label class="checkbox_label" style="margin:0;">
                            <input id="st_ns_video_skip_landscape" type="checkbox" ${settings.videoSkipLandscape ? 'checked' : ''} />
                            <span>跳过横向视频</span>
                        </label>
                    </div>
                    <div class="st-ns-grid-3">
                        <button id="st_ns_smb_scan_btn" type="button" class="menu_button st-ns-btn-primary">开始播放</button>
                        <button id="st_ns_smb_stop_btn" type="button" class="menu_button">停止播放</button>
                        <button id="st_ns_smb_next_btn" type="button" class="menu_button">下一个</button>
                    </div>
                </div>

                <!-- 区域 2：PotPlayer 多播放列表管理 -->
                <div class="st-ns-card">
                    <div class="st-ns-card-title">
                        <span>2. 播放列表管理</span>
                        <span id="st_ns_pl_count_badge" class="st-ns-desc" style="margin:0; font-weight:400;">0 个视频</span>
                    </div>
                    <select id="st_ns_pl_select" class="text_pole"></select>
                    <div class="st-ns-grid-3">
                        <button id="st_ns_pl_play_btn" type="button" class="menu_button st-ns-btn-primary">播放此列表</button>
                        <button id="st_ns_pl_manage_btn" type="button" class="menu_button">管理内容</button>
                        <button id="st_ns_pl_new_btn" type="button" class="menu_button">新建列表</button>
                    </div>
                    <div class="st-ns-grid-3">
                        <button id="st_ns_pl_rename_btn" type="button" class="menu_button">重命名</button>
                        <button id="st_ns_pl_delete_btn" type="button" class="menu_button">删除列表</button>
                        <button id="st_ns_pl_clear_items_btn" type="button" class="menu_button st-ns-btn-danger">清空列表</button>
                    </div>
                    <div class="st-ns-grid-3">
                        <button id="st_ns_pl_export_cur_btn" type="button" class="menu_button">导出当前</button>
                        <button id="st_ns_pl_export_all_btn" type="button" class="menu_button">导出全部</button>
                        <button id="st_ns_pl_import_btn" type="button" class="menu_button">导入列表</button>
                    </div>
                    <button id="st_ns_pl_gallery_pick_btn" type="button" class="menu_button" title="从手机相册/本地文件多选加入列表（0 字节上传，不占用服务器空间）">相册/文件多选加入（零上传）</button>
                    <input id="st_ns_pl_gallery_pick_input" type="file" multiple accept="video/*,.mp4,.webm,.mkv,.mov" style="display:none;" />
                    <div id="st_ns_pl_import_conflict_box" class="st-ns-folder-browser" style="gap:6px;">
                        <div class="st-ns-desc" style="margin:0;font-weight:600;">检测到以下同名列表（勾选=合并，不勾选=重命名副本）：</div>
                        <div id="st_ns_pl_import_conflict_list" class="st-ns-folder-list" style="max-height:130px;"></div>
                        <div class="st-ns-grid-2">
                            <button id="st_ns_pl_import_confirm_btn" type="button" class="menu_button st-ns-btn-primary">确认导入</button>
                            <button id="st_ns_pl_import_cancel_btn" type="button" class="menu_button">取消</button>
                        </div>
                    </div>
                    <input id="st_ns_pl_import_file" type="file" accept=".json,application/json" style="display:none;" />
                    <div id="st_ns_pl_panel" class="st-ns-folder-browser">
                        <div class="st-ns-desc" style="margin:0;">点击条目可立即从该视频播放</div>
                        <div id="st_ns_pl_panel_list" class="st-ns-folder-list"></div>
                    </div>
                </div>

                <!-- 区域 3：文件夹筛选与导入（SMB / 网络 / 本地） -->
                <div class="st-ns-card">
                    <div class="st-ns-card-title">
                        <span>3. 文件夹筛选与导入</span>
                    </div>
                    <select id="st_ns_folder_source_type" class="text_pole" title="选择文件夹或网络视频来源">
                        <option value="smb" ${settings.folderBrowseType !== 'local' && settings.folderBrowseType !== 'web' ? 'selected' : ''}>SMB 局域网共享</option>
                        <option value="web" ${settings.folderBrowseType === 'web' ? 'selected' : ''}>网络视频 (WebDAV / HTTP / 直链)</option>
                        <option value="local" ${settings.folderBrowseType === 'local' ? 'selected' : ''}>本地文件夹 (Termux)</option>
                    </select>
                    <div id="st_ns_smb_fields" style="display: ${settings.folderBrowseType !== 'local' && settings.folderBrowseType !== 'web' ? 'flex' : 'none'}; flex-direction: column; gap: 6px;">
                        <div style="display:grid; grid-template-columns: minmax(0, 1fr) 76px; gap: 6px; align-items: center;">
                            <input id="st_ns_smb_url" type="text" class="text_pole" placeholder="主机/路径（如 192.168.1.100/share）" value="${String(settings.smbUrl || '').replace(/"/g, '&quot;')}" />
                            <input id="st_ns_smb_port" type="number" min="1" max="65535" class="text_pole" placeholder="端口" value="${Number(settings.smbPort) || 445}" title="SMB 端口" />
                        </div>
                        <div class="st-ns-grid-3">
                            <input id="st_ns_smb_domain" type="text" class="text_pole" placeholder="域（可空）" value="${String(settings.smbDomain || '').replace(/"/g, '&quot;')}" />
                            <input id="st_ns_smb_user" type="text" class="text_pole" placeholder="用户名" value="${String(settings.smbUser || '').replace(/"/g, '&quot;')}" />
                            <input id="st_ns_smb_pass" type="password" class="text_pole" placeholder="密码" value="${String(settings.smbPass || '').replace(/"/g, '&quot;')}" />
                        </div>
                    </div>
                    <div id="st_ns_web_fields" style="display: ${settings.folderBrowseType === 'web' ? 'flex' : 'none'}; flex-direction: column; gap: 6px;">
                        <div style="display:grid; grid-template-columns: minmax(0, 1fr) 104px; gap: 6px; align-items: center;">
                            <input id="st_ns_web_url" type="text" class="text_pole" placeholder="WebDAV / HTTP 目录或视频直链（如 http://192.168.1.100:5244/dav/）" value="${String(settings.webUrl || '').replace(/"/g, '&quot;')}" />
                            <select id="st_ns_web_protocol" class="text_pole" title="网络协议">
                                <option value="auto" ${(settings.webProtocol || 'auto') === 'auto' ? 'selected' : ''}>自动识别</option>
                                <option value="webdav" ${settings.webProtocol === 'webdav' ? 'selected' : ''}>WebDAV</option>
                                <option value="http" ${settings.webProtocol === 'http' ? 'selected' : ''}>HTTP/直链</option>
                            </select>
                        </div>
                        <div class="st-ns-grid-2">
                            <input id="st_ns_web_user" type="text" class="text_pole" placeholder="用户名（无需认证可空）" value="${String(settings.webUser || '').replace(/"/g, '&quot;')}" />
                            <input id="st_ns_web_pass" type="password" class="text_pole" placeholder="密码（可空）" value="${String(settings.webPass || '').replace(/"/g, '&quot;')}" />
                        </div>
                    </div>
                    <div id="st_ns_local_fields" style="display: ${settings.folderBrowseType === 'local' ? 'flex' : 'none'}; flex-direction: column; gap: 6px;">
                        <div style="display:grid; grid-template-columns: minmax(0, 1fr) 92px; gap: 6px; align-items: center;">
                            <input id="st_ns_local_dir" type="text" class="text_pole" placeholder="/storage/emulated/0/Download" value="${String(settings.localVideoDir || '').replace(/"/g, '&quot;')}" />
                            <button id="st_ns_local_download_btn" type="button" class="menu_button">Download</button>
                        </div>
                    </div>
                    <select id="st_ns_video_recursive" class="text_pole" title="目录筛选模式">
                        <option value="1" ${settings.videoFolderRecursive !== false ? 'selected' : ''}>遍历当前及所有子文件夹</option>
                        <option value="0" ${settings.videoFolderRecursive === false ? 'selected' : ''}>仅当前文件夹（单目录）</option>
                    </select>
                    <div class="st-ns-grid-3">
                        <button id="st_ns_folder_browse_btn" type="button" class="menu_button">浏览文件夹</button>
                        <button id="st_ns_pl_batch_add_btn" type="button" class="menu_button st-ns-btn-primary" title="按上方遍历/单目录设置，将视频批量导入当前选中的列表">导入列表</button>
                        <button id="st_ns_folder_play_btn" type="button" class="menu_button">仅播此目录</button>
                    </div>
                    <div id="st_ns_import_progress" class="st-ns-import-progress" style="display: none;">
                        <div id="st_ns_import_progress_text" class="st-ns-import-progress-text">正在扫描目录...</div>
                        <div class="st-ns-import-track">
                            <div id="st_ns_import_progress_fill" class="st-ns-import-fill is-indeterminate"></div>
                        </div>
                    </div>
                    <div id="st_ns_folder_browser" class="st-ns-folder-browser">
                        <div class="st-ns-grid-3">
                            <button id="st_ns_fb_up" type="button" class="menu_button">上级目录</button>
                            <button id="st_ns_fb_pick" type="button" class="menu_button st-ns-btn-primary">选定此目录</button>
                            <button id="st_ns_fb_close" type="button" class="menu_button">收起</button>
                        </div>
                        <div id="st_ns_fb_path" class="st-ns-desc" style="margin:0; word-break:break-all;"></div>
                        <div id="st_ns_fb_roots" class="st-ns-row" style="gap:4px; flex-wrap:wrap;"></div>
                        <div id="st_ns_fb_list" class="st-ns-folder-list"></div>
                    </div>
                </div>
            </div>

            <div class="st-ns-tab-pane" data-st-ns-pane="server">
                <div class="st-ns-card">
                    <div class="st-ns-card-title">
                        <span>后端运行状态</span>
                        <span id="st_ns_srv_badge" class="st-ns-desc" style="margin:0; font-weight:400;">检测中...</span>
                    </div>
                    <div id="st_ns_srv_offline_guide" class="st-ns-srv-guide" style="display:none;">
                        <div id="st_ns_srv_guide_title" class="st-ns-srv-guide-title">⚠️ 未检测到后端助手</div>
                        <div id="st_ns_srv_guide_desc" class="st-ns-desc" style="margin:0;"></div>
                        <div class="st-ns-desc" style="margin:0;">
                            未连接后端时：首屏 SSR 防闪、断线/切后台保活续传、聊天尾楼同步、WebDAV/SMB 与 ffmpeg 静止帧均不可用；纯前端流畅度优化仍正常运行。
                        </div>
                        <div class="st-ns-desc" style="margin:0; line-height:1.55;">
                            <b>安装步骤：</b><br>
                            ① 打开你的 <code>SillyTavern</code> 根目录文件夹（能看到 <code>server.js</code> 和 <code>Start.bat</code> 的文件夹）；<br>
                            ② Windows 在文件夹空白处<b>按住 Shift + 鼠标右键</b>，选择「在此处打开 PowerShell 窗口」（Win11 可直接右键选「在终端中打开」）；<br>
                            ③ 复制下方命令粘贴进终端回车运行（自动兼容「为所有人安装」与「仅为当前用户安装」两种路径，无需联网下载）；<br>
                            ④ 完成后<b>重启酒馆</b>并点击下方「重新检测后端」。
                        </div>
                        ${/Windows/i.test(navigator.userAgent || '') ? `
                        <button id="st_ns_srv_copy_ps" type="button" class="menu_button st-ns-btn-primary">一键复制 Windows PowerShell 安装命令</button>
                        <pre id="st_ns_srv_cmd_ps" class="st-ns-srv-cmd-box"></pre>
                        <details style="font-size:12px;">
                            <summary style="cursor:pointer;opacity:0.85;">其他系统（Termux / Linux / macOS）与手动步骤</summary>
                            <button id="st_ns_srv_copy_sh" type="button" class="menu_button" style="margin-top:6px;">复制 Termux / Linux / macOS 命令</button>
                            <pre id="st_ns_srv_cmd_sh" class="st-ns-cmd-box st-ns-srv-cmd-box" style="margin-top:6px;"></pre>
                            <div class="st-ns-desc" style="margin-top:6px;">
                                手动步骤：① 将后端放到 <code>SillyTavern/plugins/st-native-smooth-server/</code>；② 在该目录运行 <code>npm install --omit=dev</code>；③ 在 <code>config.yaml</code> 中设置 <code>enableServerPlugins: true</code>；④ 重启酒馆并点下方「重新检测」。
                            </div>
                        </details>
                        ` : `
                        <button id="st_ns_srv_copy_sh" type="button" class="menu_button st-ns-btn-primary">一键复制 Termux / Linux / macOS 安装命令</button>
                        <pre id="st_ns_srv_cmd_sh" class="st-ns-cmd-box st-ns-srv-cmd-box"></pre>
                        <details style="font-size:12px;">
                            <summary style="cursor:pointer;opacity:0.85;">Windows PowerShell 命令与手动步骤</summary>
                            <button id="st_ns_srv_copy_ps" type="button" class="menu_button" style="margin-top:6px;">复制 Windows PowerShell 命令</button>
                            <pre id="st_ns_srv_cmd_ps" class="st-ns-srv-cmd-box" style="margin-top:6px;"></pre>
                            <div class="st-ns-desc" style="margin-top:6px;">
                                手动步骤：① 将后端放到 <code>SillyTavern/plugins/st-native-smooth-server/</code>；② 在该目录运行 <code>npm install --omit=dev</code>；③ 在 <code>config.yaml</code> 中设置 <code>enableServerPlugins: true</code>；④ 重启酒馆并点下方「重新检测」。
                            </div>
                        </details>
                        `}
                        <button id="st_ns_srv_recheck_btn" type="button" class="menu_button">重新检测后端</button>
                    </div>
                    <div id="st_ns_srv_grid" class="st-ns-server-grid">
                        <div class="st-ns-server-stat"><span class="st-ns-server-stat-label">运行时长 / Node</span><span id="st_ns_srv_uptime" class="st-ns-server-stat-val">--</span></div>
                        <div class="st-ns-server-stat"><span class="st-ns-server-stat-label">进程内存 (RSS/Heap)</span><span id="st_ns_srv_mem" class="st-ns-server-stat-val">--</span></div>
                        <div class="st-ns-server-stat"><span class="st-ns-server-stat-label">视频缓存占用 / 上限</span><span id="st_ns_srv_cache" class="st-ns-server-stat-val">--</span></div>
                        <div class="st-ns-server-stat"><span class="st-ns-server-stat-label">下载任务 / 排队</span><span id="st_ns_srv_dl" class="st-ns-server-stat-val">--</span></div>
                        <div class="st-ns-server-stat"><span class="st-ns-server-stat-label">活跃会话 (SMB/Web/本地/AI)</span><span id="st_ns_srv_sess" class="st-ns-server-stat-val">--</span></div>
                        <div class="st-ns-server-stat"><span class="st-ns-server-stat-label">内存索引缓存 (背景/角色/群/SSR)</span><span id="st_ns_srv_memcache" class="st-ns-server-stat-val">--</span></div>
                    </div>
                    <div class="st-ns-grid-2">
                        <button id="st_ns_srv_refresh_btn" type="button" class="menu_button st-ns-btn-primary">刷新状态</button>
                        <button id="st_ns_srv_clear_mem_btn" type="button" class="menu_button">清理内存索引缓存</button>
                    </div>
                </div>

                <div class="st-ns-card">
                    <div class="st-ns-card-title">
                        <span>后端托管与断点续传设置</span>
                    </div>
                    <label class="checkbox_label" style="margin:0;">
                        <input id="st_ns_v2_stream_resume" type="checkbox" ${settings.v2StreamResume ? 'checked' : ''} />
                        <span>中转站托管（断点续传）</span>
                    </label>
                    <label class="checkbox_label" style="margin:0;">
                        <input id="st_ns_keep_alive_gen" type="checkbox" ${settings.keepAliveGen ? 'checked' : ''} />
                        <span>后台连接保活</span>
                    </label>
                    <label class="checkbox_label" style="margin:0;">
                        <input id="st_ns_v2_explicit_only" type="checkbox" ${settings.v2ExplicitOnly ? 'checked' : ''} />
                        <span>中转站托管白名单</span>
                    </label>
                    <div class="st-ns-row" style="margin-top:2px;flex-wrap:wrap;gap:6px;">
                        <label for="st_ns_v2_relay_domains" style="white-space:nowrap;">托管中转站域名</label>
                        <input id="st_ns_v2_relay_domains" type="text" class="text_pole" placeholder="如 api.example.com（直接贴完整网址也行，多个逗号分隔）" value="${String(settings.v2RelayDomains || '').replace(/"/g, '&quot;')}" style="flex:1;min-width:160px;" />
                    </div>
                    <div class="st-ns-desc" style="margin:0;">
                        开启「中转站托管」后，刷新或重启也能从支持托管的中转站续传并写入聊天记录；不支持托管或旁路插件请求将由「后台连接保活」守住连接。勾选白名单后，仅对下方填写的域名启用托管（填域名或完整网址均可，自动忽略 http/https 与路径）。
                    </div>
                </div>
            </div>

            <div class="st-ns-tab-pane" data-st-ns-pane="diag">
                <div class="st-ns-card">
                    <div class="st-ns-card-title" style="gap:8px;">
                        <select id="st_ns_log_source" class="text_pole" style="max-width:220px;font-weight:600;" title="切换日志来源">
                            <option value="console">控制台日志（实时）</option>
                            <option value="server">后端托管日志（连接 / v2·v1）</option>
                        </select>
                        <span id="st_ns_log_count" class="st-ns-desc" style="margin:0; font-weight:400;">0 条</span>
                    </div>
                    <div class="st-ns-grid-2">
                        <select id="st_ns_log_level" class="text_pole" title="筛选日志级别">
                            <option value="all">全部级别</option>
                            <option value="error">仅错误 (ERROR)</option>
                            <option value="warn">警告+错误</option>
                            <option value="info">信息+ (INFO+)</option>
                            <option value="plugin">仅本插件</option>
                        </select>
                        <button id="st_ns_log_toggle" type="button" class="menu_button st-ns-btn-primary">开始监听</button>
                    </div>
                    <div class="st-ns-grid-2">
                        <button id="st_ns_log_copy" type="button" class="menu_button">复制日志</button>
                        <button id="st_ns_log_clear" type="button" class="menu_button st-ns-btn-danger">清空日志</button>
                    </div>
                    <label class="checkbox_label" style="margin:0;">
                        <input id="st_ns_log_autoscroll" type="checkbox" checked />
                        <span>新日志自动滚动到底部</span>
                    </label>
                    <div id="st_ns_log_box" class="st-ns-log-box"></div>
                </div>

                <div class="st-ns-boot-box">
                    <div class="st-ns-row">
                        <b>冷启动耗时诊断</b>
                        <button id="st_ns_clear_css_snap" type="button" class="menu_button st-ns-btn-mini">清除样式快照</button>
                    </div>
                    <div id="st_ns_boot_summary" class="st-ns-boot-summary">统计中...</div>
                    <div id="st_ns_boot_apis" class="st-ns-boot-apis"></div>
                </div>
            </div>
        </div>
    </div>`;

    container.insertAdjacentHTML('beforeend', html);

    const buildServerInstallCommands = () => {
        // 自动定位本地已安装的 install-server 脚本（同时兼容“为所有人安装”与“仅当前用户安装”，无需联网下载）
        const shCmd = `s=$(find . "$HOME" -maxdepth 10 -not -path "*/node_modules/*" -path "*/st-native-smooth/scripts/install-server.sh" 2>/dev/null | head -n1); if [ -n "$s" ]; then bash "$s"; else echo "未找到 install-server.sh，请先在 SillyTavern 安装前端扩展"; fi`;
        const psCmd = `powershell -NoProfile -ExecutionPolicy Bypass -Command "$s = Get-ChildItem -Path 'public\\scripts\\extensions\\third-party','data' -Filter 'install-server.ps1' -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.FullName -like '*st-native-smooth*' } | Select-Object -First 1; if (-not $s) { throw '未找到 install-server.ps1，请确认已在 SillyTavern 根目录运行且已安装前端扩展' }; & $s.FullName"`;
        return { shCmd, psCmd };
    };

    const updateServerGuideCommands = () => {
        const { shCmd, psCmd } = buildServerInstallCommands();
        const shEl = document.getElementById('st_ns_srv_cmd_sh');
        const psEl = document.getElementById('st_ns_srv_cmd_ps');
        if (shEl) shEl.textContent = shCmd;
        if (psEl) psEl.textContent = psCmd;
    };

    const copyTextWithFeedback = async (txt, label) => {
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(txt);
            } else {
                const ta = document.createElement('textarea');
                ta.value = txt;
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                document.execCommand('copy');
                ta.remove();
            }
            if (typeof toastr !== 'undefined') toastr.success(`已复制 ${label}`);
        } catch {
            if (typeof toastr !== 'undefined') toastr.info('请长按下方命令框全选复制');
        }
    };

    const refreshServerStatus = async (opts = {}) => {
        const showFeedback = Boolean(opts && opts.showFeedback);
        const triggerBtn = opts?.triggerBtn || null;
        const prevBtnText = triggerBtn ? triggerBtn.textContent : '';
        if (triggerBtn) {
            triggerBtn.disabled = true;
            triggerBtn.textContent = '检测中...';
        }
        const badgeEl = document.getElementById('st_ns_srv_badge');
        const guideEl = document.getElementById('st_ns_srv_offline_guide');
        const gridEl = document.getElementById('st_ns_srv_grid');
        const guideTitleEl = document.getElementById('st_ns_srv_guide_title');
        const guideDescEl = document.getElementById('st_ns_srv_guide_desc');
        try {
            const res = await fetch('/api/plugins/st-native-smooth-server/plugin-status', { headers: getRequestHeaders() });
            const d = await res.json().catch(() => ({}));
            if (!res.ok || !d?.ok) {
                const err = new Error(`HTTP ${res.status}`);
                err.httpStatus = res.status;
                throw err;
            }
            if (guideEl) guideEl.style.display = 'none';
            if (gridEl) gridEl.style.display = '';
            if (badgeEl) badgeEl.textContent = `运行中 v${d.pluginVersion || '1.0'}`;
            // 后端版本检查：落后则提示并提供一键更新（旧后端无 selfUpdate 字段，需手动重装一次）
            try {
                let bar = document.getElementById('st_ns_srv_update_bar');
                if (!bar && gridEl?.parentElement) {
                    bar = document.createElement('div');
                    bar.id = 'st_ns_srv_update_bar';
                    bar.className = 'st-ns-desc';
                    bar.style.cssText = 'margin:6px 0;padding:6px 8px;border:1px solid var(--SmartThemeBorderColor);border-radius:6px;display:none;';
                    gridEl.parentElement.insertBefore(bar, gridEl);
                }
                if (bar) {
                    if (d.selfUpdate?.updateAvailable) {
                        bar.style.display = '';
                        bar.innerHTML = '⚠ 后端助手有新版本（运行 <code>' + d.selfUpdate.runningHash + '</code> → 最新 <code>' + d.selfUpdate.bundledHash + '</code>）。<button id="st_ns_srv_selfupdate_btn" type="button" class="menu_button" style="margin-left:6px;">一键更新后端</button>';
                        document.getElementById('st_ns_srv_selfupdate_btn')?.addEventListener('click', async (ev) => {
                            const btn = ev.currentTarget;
                            btn.disabled = true;
                            try {
                                const r = await fetch('/api/plugins/st-native-smooth-server/self-update', { method: 'POST', headers: getRequestHeaders() });
                                const j = await r.json().catch(() => ({}));
                                if (!r.ok || !j?.ok) throw new Error(j?.error || `HTTP ${r.status}`);
                                bar.innerHTML = '✅ 后端文件已更新，<b>请重启酒馆</b>后生效。' + (j.depsChanged ? '（依赖有变化，请再运行一次本地安装命令以安装依赖）' : '');
                                if (typeof toastr !== 'undefined') toastr.success('后端已更新，请重启酒馆');
                            } catch (e) {
                                btn.disabled = false;
                                if (typeof toastr !== 'undefined') toastr.error(`后端更新失败：${e?.message || e}`);
                            }
                        });
                    } else if (!d.selfUpdate) {
                        bar.style.display = '';
                        bar.textContent = '⚠ 当前后端版本较旧，不支持一键更新。请按上方步骤重新运行一次本地安装命令并重启酒馆，之后即可一键更新。';
                    } else {
                        bar.style.display = 'none';
                    }
                }
            } catch { /* ignore */ }
            const setVal = (id, txt) => {
                const el = document.getElementById(id);
                if (el) el.textContent = txt;
            };
            const upMin = Math.floor((d.uptimeSec || 0) / 60);
            const upSec = (d.uptimeSec || 0) % 60;
            setVal('st_ns_srv_uptime', `${upMin}m ${upSec}s / ${d.nodeVersion || ''}`);
            setVal('st_ns_srv_mem', `${d.memoryMB?.rss || 0} MB / ${d.memoryMB?.heapUsed || 0} MB`);
            const usedMb = ((d.cache?.usedBytes || 0) / 1048576).toFixed(1);
            setVal('st_ns_srv_cache', `${usedMb} MB (${d.cache?.fileCount || 0}个) / ${d.cache?.maxMB || 0} MB`);
            const actDl = (d.cache?.activeSmbDownloads || 0) + (d.cache?.activeWebDownloads || 0);
            const qLen = (d.cache?.smbQueueLen || 0) + (d.cache?.webQueueLen || 0);
            setVal('st_ns_srv_dl', `下载中 ${actDl} / 队列 ${qLen}`);
            setVal('st_ns_srv_sess', `${d.sessions?.smbSessions || 0} / ${d.sessions?.webSessions || 0} / ${d.sessions?.localSessions || 0}`);
            const sc = d.serverCaches || {};
            setVal('st_ns_srv_memcache', `${sc.bgCacheSize || 0}/${sc.charCacheSize || 0}/${sc.groupsCacheSize || 0}/${sc.hasRenderedHtmlCache ? '有' : '无'}`);
            if (showFeedback && typeof toastr !== 'undefined') {
                toastr.success('后端助手已连接运行！');
            }
        } catch (err) {
            const st = Number(err?.httpStatus) || 0;
            if (badgeEl) badgeEl.textContent = `未连接 (${err?.message || 'error'})`;
            if (gridEl) gridEl.style.display = 'none';
            if (guideEl) guideEl.style.display = '';
            if (guideTitleEl) {
                guideTitleEl.textContent = st === 404
                    ? '⚠️ 未安装后端助手（或未开启 enableServerPlugins / 未重启酒馆）'
                    : '⚠️ 后端助手暂时无法连接';
            }
            if (guideDescEl) {
                guideDescEl.textContent = st === 404
                    ? '探测接口返回 HTTP 404：请复制下方命令在终端运行安装，并在完成后重启酒馆。'
                    : `连接诊断：${err?.message || '网络异常'}。请确认酒馆终端仍在运行，或运行下方脚本修复依赖与配置。`;
            }
            updateServerGuideCommands();
            if (showFeedback && typeof toastr !== 'undefined') {
                toastr.warning(
                    st === 404
                        ? '仍未检测到后端（HTTP 404）：如刚装完脚本，请先重启 SillyTavern 服务再点检测'
                        : `检测失败（${err?.message || '网络异常'}）`
                );
            }
        } finally {
            if (triggerBtn) {
                triggerBtn.disabled = false;
                triggerBtn.textContent = prevBtnText;
            }
        }
    };

    const renderConsoleLogs = () => {
        const box = document.getElementById('st_ns_log_box');
        const lvlEl = document.getElementById('st_ns_log_level');
        const cntEl = document.getElementById('st_ns_log_count');
        const autoEl = document.getElementById('st_ns_log_autoscroll');
        if (!box) return;
        const filter = lvlEl?.value || 'all';
        const filtered = consoleLogBuffer.filter((entry) => {
            if (filter === 'error') return entry.level === 'error';
            if (filter === 'warn') return entry.level === 'error' || entry.level === 'warn';
            if (filter === 'info') return entry.level === 'error' || entry.level === 'warn' || entry.level === 'info';
            if (filter === 'plugin') return entry.text.includes('st-native-smooth') || entry.text.includes('st_ns');
            return true;
        });
        if (cntEl) cntEl.textContent = `${filtered.length} / ${consoleLogBuffer.length} 条`;
        const slice = filtered.slice(-150);
        const frag = document.createDocumentFragment();
        for (const e of slice) {
            const line = document.createElement('div');
            line.className = `st-ns-log-line is-${e.level === 'error' ? 'error' : (e.level === 'warn' ? 'warn' : 'info')}`;
            const tsSpan = document.createElement('span');
            tsSpan.className = 'st-ns-log-time';
            tsSpan.textContent = `[${e.ts}]`;
            const lvlSpan = document.createElement('span');
            lvlSpan.className = 'st-ns-log-lvl';
            lvlSpan.textContent = e.level.toUpperCase();
            const msgSpan = document.createElement('span');
            msgSpan.textContent = e.text;
            line.appendChild(tsSpan);
            line.appendChild(lvlSpan);
            line.appendChild(msgSpan);
            frag.appendChild(line);
        }
        box.innerHTML = '';
        box.appendChild(frag);
        if (autoEl?.checked) {
            box.scrollTop = box.scrollHeight;
        }
    };

    let lastServerLogsText = '';
    const CONSOLE_FILTER_OPTIONS = [
        ['all', '全部级别'],
        ['error', '仅错误 (ERROR)'],
        ['warn', '警告+错误'],
        ['info', '信息+ (INFO+)'],
        ['plugin', '仅本插件'],
    ];
    const SERVER_FILTER_OPTIONS = [
        ['all', '全部托管'],
        ['v2', '仅 v2 主聊'],
        ['v1', '仅 v1 主聊'],
        ['passthrough', '仅 v1 旁路(数据库等)'],
        ['warn', '警告+错误'],
        ['error', '仅错误 (ERROR)'],
    ];

    const syncLogToolbarForSource = () => {
        const src = document.getElementById('st_ns_log_source')?.value || 'console';
        const lvlEl = document.getElementById('st_ns_log_level');
        const toggleBtn = document.getElementById('st_ns_log_toggle');
        if (lvlEl) {
            const opts = src === 'server' ? SERVER_FILTER_OPTIONS : CONSOLE_FILTER_OPTIONS;
            const prevVal = lvlEl.value;
            lvlEl.innerHTML = opts.map(([v, label]) => `<option value="${v}">${label}</option>`).join('');
            if (opts.some(([v]) => v === prevVal)) lvlEl.value = prevVal;
        }
        if (toggleBtn) {
            if (src === 'server') {
                toggleBtn.textContent = '查询刷新';
                toggleBtn.classList.add('st-ns-btn-primary');
            } else {
                toggleBtn.textContent = consoleListenEnabled ? '暂停监听' : '开始监听';
                toggleBtn.classList.toggle('st-ns-btn-primary', !consoleListenEnabled);
            }
        }
    };

    const renderServerLogs = async () => {
        const box = document.getElementById('st_ns_log_box');
        const lvlEl = document.getElementById('st_ns_log_level');
        const cntEl = document.getElementById('st_ns_log_count');
        const autoEl = document.getElementById('st_ns_log_autoscroll');
        if (!box) return;
        const filter = lvlEl?.value || 'all';
        try {
            const resp = await fetch(`/api/plugins/st-native-smooth-server/gen-logs?filter=${encodeURIComponent(filter)}`, {
                headers: getRequestHeaders(),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data?.ok) throw new Error(`HTTP ${resp.status}`);

            const sum = data.summary || {};
            const runningList = Array.isArray(data.running) ? data.running : [];
            const logs = Array.isArray(data.logs) ? data.logs : [];
            if (cntEl) cntEl.textContent = `活跃 ${sum.runningTotal || 0} / 日志 ${logs.length} 条`;

            const frag = document.createDocumentFragment();
            const sumLine = document.createElement('div');
            sumLine.className = 'st-ns-log-line is-info';
            sumLine.style.fontWeight = '600';
            sumLine.textContent = `当前活跃连接：共 ${sum.runningTotal || 0} 个（V2主聊 ${sum.runningV2 || 0} · V1主聊 ${sum.runningV1Main || 0} · V1旁路 ${sum.runningPassthrough || 0}）`;
            frag.appendChild(sumLine);

            for (const r of runningList) {
                const line = document.createElement('div');
                line.className = 'st-ns-log-line is-warn';
                const kindTag = r.passthroughOnly ? 'V1旁路' : (r.mode === 'v2' ? 'V2主聊' : 'V1主聊');
                line.textContent = `[运行中][${kindTag}] ${r.model || 'unknown'} | seq=${r.lastSeq}${r.detached ? ' | 已接管写盘' : ''}`;
                frag.appendChild(line);
            }

            const textLines = [sumLine.textContent];
            for (const e of logs) {
                const line = document.createElement('div');
                line.className = `st-ns-log-line is-${e.level === 'error' ? 'error' : (e.level === 'warn' ? 'warn' : 'info')}`;
                const tsSpan = document.createElement('span');
                tsSpan.className = 'st-ns-log-time';
                tsSpan.textContent = `[${e.ts}]`;
                const lvlSpan = document.createElement('span');
                lvlSpan.className = 'st-ns-log-lvl';
                const tag = e.kind === 'passthrough' ? 'V1旁路' : (e.mode === 'v2' ? 'V2' : (e.mode === 'v1' ? 'V1' : e.level.toUpperCase()));
                lvlSpan.textContent = tag;
                const msgSpan = document.createElement('span');
                msgSpan.textContent = e.text;
                line.appendChild(tsSpan);
                line.appendChild(lvlSpan);
                line.appendChild(msgSpan);
                frag.appendChild(line);
                textLines.push(`[${e.ts}] [${tag}] ${e.text}`);
            }

            lastServerLogsText = textLines.join('\n');
            box.innerHTML = '';
            box.appendChild(frag);
            if (autoEl?.checked) box.scrollTop = box.scrollHeight;
        } catch (err) {
            lastServerLogsText = '';
            if (cntEl) cntEl.textContent = '查询失败';
            box.innerHTML = `<div class="st-ns-log-line is-error">查询后端日志失败: ${String(err?.message || err)}</div>`;
        }
    };

    const renderActiveLogView = () => {
        const src = document.getElementById('st_ns_log_source')?.value || 'console';
        if (src === 'server') {
            renderServerLogs();
        } else {
            renderConsoleLogs();
        }
    };

    let logRenderTimer = 0;
    onConsoleLogAdded = () => {
        const diagPane = settingsRoot?.querySelector('[data-st-ns-pane="diag"]');
        const src = document.getElementById('st_ns_log_source')?.value || 'console';
        if (!diagPane?.classList.contains('is-active') || src !== 'console') return;
        if (logRenderTimer) return;
        logRenderTimer = window.setTimeout(() => {
            logRenderTimer = 0;
            renderConsoleLogs();
        }, 200);
    };

    document.getElementById('st_ns_srv_refresh_btn')?.addEventListener('click', (e) => {
        refreshServerStatus({ showFeedback: true, triggerBtn: e.currentTarget });
    });
    document.getElementById('st_ns_srv_recheck_btn')?.addEventListener('click', (e) => {
        refreshServerStatus({ showFeedback: true, triggerBtn: e.currentTarget });
    });
    document.getElementById('st_ns_srv_copy_sh')?.addEventListener('click', () => {
        const { shCmd } = buildServerInstallCommands();
        copyTextWithFeedback(shCmd, 'Termux / Linux 安装命令');
    });
    document.getElementById('st_ns_srv_copy_ps')?.addEventListener('click', () => {
        const { psCmd } = buildServerInstallCommands();
        copyTextWithFeedback(psCmd, 'Windows PowerShell 安装命令');
    });
    document.getElementById('st_ns_srv_clear_mem_btn')?.addEventListener('click', async () => {
        await fetch('/api/plugins/st-native-smooth-server/clear-cache', { method: 'POST', headers: getRequestHeaders() }).catch(() => {});
        await refreshServerStatus();
        if (typeof toastr !== 'undefined') toastr.success('已清理服务端内存索引缓存');
    });
    document.getElementById('st_ns_log_source')?.addEventListener('change', () => {
        syncLogToolbarForSource();
        renderActiveLogView();
    });
    document.getElementById('st_ns_log_level')?.addEventListener('change', renderActiveLogView);
    const logToggleBtn = document.getElementById('st_ns_log_toggle');
    logToggleBtn?.addEventListener('click', () => {
        const src = document.getElementById('st_ns_log_source')?.value || 'console';
        if (src === 'server') {
            renderServerLogs();
            return;
        }
        setConsoleListenEnabled(!consoleListenEnabled);
        syncLogToolbarForSource();
        renderConsoleLogs();
    });
    document.getElementById('st_ns_log_clear')?.addEventListener('click', async () => {
        const src = document.getElementById('st_ns_log_source')?.value || 'console';
        if (src === 'server') {
            await fetch('/api/plugins/st-native-smooth-server/gen-logs/clear', { method: 'POST', headers: getRequestHeaders() }).catch(() => {});
            renderServerLogs();
            return;
        }
        consoleLogBuffer.length = 0;
        renderConsoleLogs();
    });
    document.getElementById('st_ns_log_copy')?.addEventListener('click', async () => {
        const src = document.getElementById('st_ns_log_source')?.value || 'console';
        let lines = '';
        if (src === 'server') {
            lines = lastServerLogsText;
        } else {
            const filter = document.getElementById('st_ns_log_level')?.value || 'all';
            lines = consoleLogBuffer.filter((entry) => {
                if (filter === 'error') return entry.level === 'error';
                if (filter === 'warn') return entry.level === 'error' || entry.level === 'warn';
                if (filter === 'info') return entry.level === 'error' || entry.level === 'warn' || entry.level === 'info';
                if (filter === 'plugin') return entry.text.includes('st-native-smooth') || entry.text.includes('st_ns');
                return true;
            }).map((e) => `[${e.ts}] ${e.level.toUpperCase()} ${e.text}`).join('\n');
        }
        try {
            await navigator.clipboard.writeText(lines);
            if (typeof toastr !== 'undefined') toastr.success('已复制日志到剪贴板');
        } catch {
            if (typeof toastr !== 'undefined') toastr.info('剪贴板权限受限，请手动长按日志框选择复制');
        }
    });

    const settingsRoot = document.getElementById('st_native_smooth_settings');
    settingsRoot?.querySelectorAll('.st-ns-tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            const targetTab = btn.getAttribute('data-st-ns-tab');
            settingsRoot.querySelectorAll('.st-ns-tab-btn').forEach((b) => b.classList.toggle('is-active', b === btn));
            settingsRoot.querySelectorAll('.st-ns-tab-pane').forEach((pane) => {
                pane.classList.toggle('is-active', pane.getAttribute('data-st-ns-pane') === targetTab);
            });
            if (targetTab === 'server') refreshServerStatus();
            if (targetTab === 'diag') renderActiveLogView();
            if (targetTab === 'chat') stNsRefreshSlimStats();
        });
    });

    const bindCheckbox = (id, key) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('change', () => {
            settings[key] = el.checked;
            saveSettingsDebounced();
            activateOptimizers();
        });
    };

    bindCheckbox('st_ns_enabled', 'enabled');
    bindCheckbox('st_ns_ime_guard', 'imeGuard');
    bindCheckbox('st_ns_chat_cv', 'chatVirtualization');
    bindCheckbox('st_ns_table_opt', 'tableOpt');
    bindCheckbox('st_ns_iframe_opt', 'iframeOpt');
    bindCheckbox('st_ns_smart_truncation', 'smartTruncation');
    bindCheckbox('st_ns_tail_cache', 'tailCacheInstantLoad');
    bindCheckbox('st_ns_auto_restore_chat', 'autoRestoreLastChat');
    bindCheckbox('st_ns_bg_animated_defer', 'bgAnimatedDefer');
    document.getElementById('st_ns_mp4_bg_enabled')?.addEventListener('change', (e) => {
        settings.mp4BgEnabled = !!e.target?.checked;
        saveSettingsDebounced();
        activateOptimizers();
        globalThis.__stNsApplyCompanionOrNativeBg?.();
    });
    bindCheckbox('st_ns_mp4_bg_sound', 'mp4BgSound');
    bindCheckbox('st_ns_bg_prewarm', 'backgroundPrewarmCache');
    bindCheckbox('st_ns_v2_stream_resume', 'v2StreamResume');
    bindCheckbox('st_ns_keep_alive_gen', 'keepAliveGen');
    bindCheckbox('st_ns_v2_explicit_only', 'v2ExplicitOnly');

    const bindInputField = (id, key) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('input', () => {
            settings[key] = el.value.trim();
        });
        el.addEventListener('change', () => {
            settings[key] = el.value.trim();
            saveSettingsDebounced();
        });
    };
    bindInputField('st_ns_smb_url', 'smbUrl');
    bindInputField('st_ns_smb_domain', 'smbDomain');
    bindInputField('st_ns_smb_user', 'smbUser');
    bindInputField('st_ns_smb_pass', 'smbPass');
    bindInputField('st_ns_web_url', 'webUrl');
    bindInputField('st_ns_web_user', 'webUser');
    bindInputField('st_ns_web_pass', 'webPass');
    bindInputField('st_ns_local_dir', 'localVideoDir');
    bindInputField('st_ns_v2_relay_domains', 'v2RelayDomains');

    const webProtoEl = document.getElementById('st_ns_web_protocol');
    webProtoEl?.addEventListener('change', () => {
        settings.webProtocol = ['webdav', 'http'].includes(webProtoEl.value) ? webProtoEl.value : 'auto';
        saveSettingsDebounced();
    });

    const smbPortEl = document.getElementById('st_ns_smb_port');
    smbPortEl?.addEventListener('change', () => {
        settings.smbPort = Math.max(1, Math.min(65535, Number(smbPortEl.value) || 445));
        saveSettingsDebounced();
    });

    const smbOrderEl = document.getElementById('st_ns_smb_order');
    smbOrderEl?.addEventListener('change', () => {
        settings.smbOrder = ['random', 'single'].includes(smbOrderEl.value) ? smbOrderEl.value : 'sequence';
        saveSettingsDebounced();
        globalThis.__stNsPlayerBar?.refresh?.();
    });

    const sourceModeEl = document.getElementById('st_ns_video_source_mode');
    const overrideToggleEl = document.getElementById('st_ns_playlist_override_toggle');
    if (settings.videoSourceMode && settings.videoSourceMode !== 'none') {
        settings.lastVideoSourceMode = settings.videoSourceMode;
    }
    overrideToggleEl?.addEventListener('change', () => {
        if (overrideToggleEl.checked) {
            const nextMode = settings.lastVideoSourceMode && settings.lastVideoSourceMode !== 'none'
                ? settings.lastVideoSourceMode
                : 'playlist';
            settings.videoSourceMode = nextMode;
            settings.smbBgEnabled = nextMode === 'smb';
            if (sourceModeEl) sourceModeEl.value = nextMode;
            try { localStorage.setItem(PLAYLIST_ACTIVE_LS_KEY, '1'); } catch { /* ignore */ }
            saveSettingsDebounced();
            globalThis.__stNsPlayerBar?.syncVisibility?.();
            globalThis.__stNsSmbController?.start?.(true);
        } else {
            if (settings.videoSourceMode !== 'none') settings.lastVideoSourceMode = settings.videoSourceMode;
            settings.videoSourceMode = 'none';
            settings.smbBgEnabled = false;
            settings.videoResumePoster = '';
            if (sourceModeEl) sourceModeEl.value = 'none';
            try {
                localStorage.setItem(PLAYLIST_ACTIVE_LS_KEY, '0');
                localStorage.removeItem(PLAYLIST_POSTER_LS_KEY);
                localStorage.removeItem(PLAYLIST_POSTER_PATH_LS_KEY);
                delete document.documentElement.dataset.stNsPlaylistBoot;
                document.documentElement.style.removeProperty('--st-ns-playlist-poster');
            } catch { /* ignore */ }
            saveSettingsDebounced();
            globalThis.__stNsPlayerBar?.syncVisibility?.();
            globalThis.__stNsSmbController?.stop?.();
        }
    });
    sourceModeEl?.addEventListener('change', () => {
        if (sourceModeEl.value !== 'none') settings.lastVideoSourceMode = sourceModeEl.value;
        if (overrideToggleEl) overrideToggleEl.checked = sourceModeEl.value !== 'none';
        settings.videoSourceMode = sourceModeEl.value;
        settings.smbBgEnabled = settings.videoSourceMode === 'smb';
        if (settings.videoSourceMode === 'none') {
            settings.videoResumePoster = '';
            try {
                localStorage.setItem(PLAYLIST_ACTIVE_LS_KEY, '0');
                localStorage.removeItem(PLAYLIST_POSTER_LS_KEY);
                localStorage.removeItem(PLAYLIST_POSTER_PATH_LS_KEY);
                delete document.documentElement.dataset.stNsPlaylistBoot;
                document.documentElement.style.removeProperty('--st-ns-playlist-poster');
            } catch { /* ignore */ }
        } else {
            try {
                localStorage.setItem(PLAYLIST_ACTIVE_LS_KEY, '1');
            } catch { /* ignore */ }
        }
        saveSettingsDebounced();
        globalThis.__stNsPlayerBar?.syncVisibility?.();
        if (settings.videoSourceMode === 'none') {
            globalThis.__stNsSmbController?.stop?.();
        } else {
            globalThis.__stNsSmbController?.start?.(true);
        }
    });

    const folderSourceTypeEl = document.getElementById('st_ns_folder_source_type');
    const smbFieldsEl = document.getElementById('st_ns_smb_fields');
    const webFieldsEl = document.getElementById('st_ns_web_fields');
    const localFieldsEl = document.getElementById('st_ns_local_fields');
    const syncFolderPanels = () => {
        const ft = ['local', 'web'].includes(settings.folderBrowseType) ? settings.folderBrowseType : 'smb';
        if (smbFieldsEl) smbFieldsEl.style.display = ft === 'smb' ? 'flex' : 'none';
        if (webFieldsEl) webFieldsEl.style.display = ft === 'web' ? 'flex' : 'none';
        if (localFieldsEl) localFieldsEl.style.display = ft === 'local' ? 'flex' : 'none';
    };
    folderSourceTypeEl?.addEventListener('change', () => {
        settings.folderBrowseType = ['local', 'web'].includes(folderSourceTypeEl.value) ? folderSourceTypeEl.value : 'smb';
        syncFolderPanels();
        saveSettingsDebounced();
    });

    // 播放列表管理绑定（新建 / 重命名 / 删除 / 切换 / 管理列表内视频）
    const plSelectEl = document.getElementById('st_ns_pl_select');
    const plCountBadgeEl = document.getElementById('st_ns_pl_count_badge');
    const plPanelEl = document.getElementById('st_ns_pl_panel');
    const plPanelListEl = document.getElementById('st_ns_pl_panel_list');

    const renderPanelPlaylistManager = () => {
        const activePl = getActivePlaylistObj();
        if (plSelectEl) {
            plSelectEl.innerHTML = '';
            for (const pl of settings.videoPlaylists) {
                const opt = document.createElement('option');
                opt.value = pl.id;
                opt.textContent = `${pl.name} (${pl.items?.length || 0})`;
                if (pl.id === activePl.id) opt.selected = true;
                plSelectEl.appendChild(opt);
            }
        }
        if (plCountBadgeEl) {
            plCountBadgeEl.textContent = `${activePl.items.length} 个视频`;
        }
        const delListBtn = document.getElementById('st_ns_pl_delete_btn');
        if (delListBtn) {
            const isSysPl = activePl.id === FAVORITE_PLAYLIST_ID || activePl.id === TEMP_PLAYLIST_ID;
            delListBtn.disabled = isSysPl;
            delListBtn.style.opacity = isSysPl ? '0.45' : '';
            delListBtn.title = isSysPl ? '「喜欢 / 临时列表」为系统列表，不可删除' : '删除当前播放列表';
        }
        if (plPanelListEl && plPanelEl?.classList.contains('is-open')) {
            plPanelListEl.innerHTML = '';
            if (activePl.items.length === 0) {
                plPanelListEl.innerHTML = '<div class="st-ns-desc" style="margin:4px;">当前列表为空，请在下方文件夹区域浏览或点击「导入当前列表」添加视频。</div>';
            } else {
                const limit = plPanelListEl.dataset.showAll === '1' ? activePl.items.length : 120;
                const slice = activePl.items.slice(0, limit);
                const frag = document.createDocumentFragment();
                for (const item of slice) {
                    const row = document.createElement('div');
                    row.className = 'st-ns-folder-item is-video';
                    row.style.gap = '6px';
                    const playBtn = document.createElement('button');
                    playBtn.type = 'button';
                    playBtn.style.cssText = 'flex:1;min-width:0;display:flex;align-items:center;gap:5px;background:none;border:none;color:inherit;padding:0;cursor:pointer;text-align:left;';
                    const badgeLabel = getSourceTypeBadge(item.sourceType);
                    const displayPath = formatPlaylistDisplayPath(item);
                    const isInv = Boolean(item.invalid || globalThis.__stNsSmbController?.isUnavailable?.(item.id));
                    playBtn.title = displayPath;
                    playBtn.innerHTML = `<span class="st-ns-pl-badge">${badgeLabel}</span>${isInv ? '<span class="st-ns-pl-badge is-invalid">失效</span>' : ''}<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${displayPath.replace(/</g, '&lt;')}</span>`;
                    playBtn.addEventListener('click', () => {
                        globalThis.__stNsSmbController?.playFromPlaylistId?.(item.id);
                    });
                    const delBtn = document.createElement('button');
                    delBtn.type = 'button';
                    delBtn.className = 'menu_button st-ns-btn-mini st-ns-btn-danger';
                    delBtn.textContent = '删除';
                    delBtn.addEventListener('click', (ev) => {
                        ev.stopPropagation();
                        activePl.items = activePl.items.filter((x) => x.id !== item.id);
                        saveSettingsDebounced();
                        renderPanelPlaylistManager();
                        globalThis.__stNsPlayerBar?.refresh?.();
                    });
                    row.appendChild(playBtn);
                    row.appendChild(delBtn);
                    frag.appendChild(row);
                }
                if (activePl.items.length > limit) {
                    const moreBtn = document.createElement('button');
                    moreBtn.type = 'button';
                    moreBtn.className = 'menu_button st-ns-btn-mini';
                    moreBtn.style.cssText = 'margin:4px auto !important;';
                    moreBtn.textContent = `显示全部 (${activePl.items.length} 个)`;
                    moreBtn.addEventListener('click', () => {
                        plPanelListEl.dataset.showAll = '1';
                        renderPanelPlaylistManager();
                    });
                    frag.appendChild(moreBtn);
                }
                plPanelListEl.appendChild(frag);
            }
        }
    };
    globalThis.__stNsRefreshPlaylistManager = renderPanelPlaylistManager;
    renderPanelPlaylistManager();

    plSelectEl?.addEventListener('change', () => {
        settings.activePlaylistId = plSelectEl.value;
        saveSettingsDebounced();
        renderPanelPlaylistManager();
        globalThis.__stNsPlayerBar?.refresh?.();
    });

    const galleryPickBtn = document.getElementById('st_ns_pl_gallery_pick_btn');
    const galleryPickInput = document.getElementById('st_ns_pl_gallery_pick_input');
    const addPickedFilesToPlaylist = async (filesWithHandles) => {
        if (!Array.isArray(filesWithHandles) || filesWithHandles.length === 0) return;
        const activePl = getActivePlaylistObj();
        let added = 0;
        let persistedHandles = 0;
        for (const entry of filesWithHandles) {
            const file = entry.file;
            if (!file) continue;
            const handle = entry.handle || null;
            const entryId = `gal_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
            const objUrl = URL.createObjectURL(file);
            galleryBlobUrlMap.set(entryId, objUrl);
            if (handle) {
                await saveFsHandle(entryId, handle);
                persistedHandles++;
            }
            activePl.items.push({
                id: entryId,
                name: file.name,
                path: entryId,
                sourceType: handle ? 'fs_handle' : 'gallery_blob',
                addedAt: Date.now(),
            });
            added++;
        }
        if (added > 0) {
            saveSettingsDebounced();
            renderPanelPlaylistManager();
            globalThis.__stNsPlayerBar?.refresh?.();
            if (typeof toastr !== 'undefined') {
                const msg = persistedHandles > 0
                    ? `已零上传加入 ${added} 个视频（已记住文件位置，刷新可用）`
                    : `已零上传加入 ${added} 个相册视频（当前会话有效，不占空间；刷新后需重选）`;
                toastr.success(msg, '酒馆伴侣');
            }
        }
    };
    galleryPickBtn?.addEventListener('click', async () => {
        if (typeof window.showOpenFilePicker === 'function') {
            try {
                const handles = await window.showOpenFilePicker({
                    multiple: true,
                    types: [{ description: '视频文件', accept: { 'video/*': ['.mp4', '.webm', '.mkv', '.mov', '.m4v'] } }],
                });
                const pairs = [];
                for (const h of handles) {
                    const f = await h.getFile();
                    pairs.push({ file: f, handle: h });
                }
                await addPickedFilesToPlaylist(pairs);
                return;
            } catch (err) {
                if (err?.name === 'AbortError') return;
            }
        }
        galleryPickInput?.click();
    });
    galleryPickInput?.addEventListener('change', async () => {
        const files = Array.from(galleryPickInput.files || []);
        galleryPickInput.value = '';
        await addPickedFilesToPlaylist(files.map((f) => ({ file: f, handle: null })));
    });

    document.getElementById('st_ns_pl_new_btn')?.addEventListener('click', () => {
        const name = window.prompt('输入新播放列表名称：', `列表 ${settings.videoPlaylists.length + 1}`);
        if (!name || !name.trim()) return;
        const newId = `pl_${Date.now().toString(36)}`;
        settings.videoPlaylists.push({ id: newId, name: name.trim(), items: [] });
        settings.activePlaylistId = newId;
        saveSettingsDebounced();
        renderPanelPlaylistManager();
        globalThis.__stNsPlayerBar?.refresh?.();
    });

    document.getElementById('st_ns_pl_rename_btn')?.addEventListener('click', () => {
        const activePl = getActivePlaylistObj();
        const name = window.prompt('修改播放列表名称：', activePl.name);
        if (!name || !name.trim()) return;
        activePl.name = name.trim();
        saveSettingsDebounced();
        renderPanelPlaylistManager();
        globalThis.__stNsPlayerBar?.refresh?.();
    });

    document.getElementById('st_ns_pl_delete_btn')?.addEventListener('click', () => {
        const activePl = getActivePlaylistObj();
        if (activePl.id === FAVORITE_PLAYLIST_ID || activePl.id === TEMP_PLAYLIST_ID) {
            if (typeof toastr !== 'undefined') toastr.info('「喜欢 / 临时列表」为系统列表，不可删除');
            return;
        }
        if (settings.videoPlaylists.length <= 1) {
            if (typeof toastr !== 'undefined') toastr.info('至少保留一个播放列表（可点「管理内容 → 清空此列表」）');
            return;
        }
        if (!window.confirm(`确定删除播放列表「${activePl.name}」吗？`)) return;
        settings.videoPlaylists = settings.videoPlaylists.filter((p) => p.id !== activePl.id);
        const firstNonEmpty = settings.videoPlaylists.find((p) => Array.isArray(p.items) && p.items.length > 0);
        settings.activePlaylistId = (firstNonEmpty || settings.videoPlaylists[0]).id;
        saveSettingsDebounced();
        renderPanelPlaylistManager();
        globalThis.__stNsPlayerBar?.refresh?.();
    });

    document.getElementById('st_ns_pl_play_btn')?.addEventListener('click', () => {
        settings.videoSourceMode = 'playlist';
        if (sourceModeEl) sourceModeEl.value = 'playlist';
        saveSettingsDebounced();
        try { localStorage.setItem(PLAYLIST_ACTIVE_LS_KEY, '1'); } catch { /* ignore */ }
        globalThis.__stNsSmbController?.start?.(true);
    });

    document.getElementById('st_ns_pl_manage_btn')?.addEventListener('click', () => {
        plPanelEl?.classList.toggle('is-open');
        renderPanelPlaylistManager();
    });

    document.getElementById('st_ns_pl_clear_items_btn')?.addEventListener('click', () => {
        const activePl = getActivePlaylistObj();
        if (activePl.items.length === 0) {
            if (typeof toastr !== 'undefined') toastr.info(`列表「${activePl.name}」已经是空的`);
            return;
        }
        if (!window.confirm(`确定要清空播放列表「${activePl.name}」中的全部 ${activePl.items.length} 个视频吗？此操作不可撤销。`)) {
            return;
        }
        activePl.items = [];
        saveSettingsDebounced();
        renderPanelPlaylistManager();
        globalThis.__stNsPlayerBar?.refresh?.();
        if (settings.videoSourceMode === 'playlist') {
            globalThis.__stNsSmbController?.fallbackToNativeBg?.();
        }
    });

    const cleanPlaylistItemsForExport = (items) => (Array.isArray(items) ? items : []).map((it) => {
        const copy = { ...it };
        delete copy._dispPath;
        delete copy._dispSrc;
        delete copy._searchKey;
        return copy;
    });

    const downloadJsonFile = (filename, obj) => {
        const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    document.getElementById('st_ns_pl_export_cur_btn')?.addEventListener('click', () => {
        const activePl = getActivePlaylistObj();
        const progMap = getVideoProgressMap();
        const filteredProg = {};
        for (const it of activePl.items) {
            if (it?.path && progMap[it.path] > 0) filteredProg[it.path] = progMap[it.path];
        }
        const payload = {
            app: 'st-native-smooth',
            version: 2,
            exportedAt: new Date().toISOString(),
            scope: 'single',
            playbackState: {
                activePlaylistId: activePl.id,
                videoResumePath: settings.videoResumePath || '',
                videoResumeTime: Number(settings.videoResumeTime) || 0,
                progressMap: filteredProg,
            },
            playlists: [{
                id: activePl.id,
                name: activePl.name,
                items: cleanPlaylistItemsForExport(activePl.items),
            }],
        };
        const safeName = activePl.name.replace(/[\\/:*?"<>|]/g, '_') || 'playlist';
        downloadJsonFile(`st-ns-playlist-${safeName}.json`, payload);
        if (typeof toastr !== 'undefined') toastr.success(`已导出列表「${activePl.name}」(${activePl.items.length} 个视频)`);
    });

    document.getElementById('st_ns_pl_export_all_btn')?.addEventListener('click', () => {
        ensureFavoritePlaylist();
        const payload = {
            app: 'st-native-smooth',
            version: 2,
            exportedAt: new Date().toISOString(),
            scope: 'all',
            playbackState: {
                activePlaylistId: settings.activePlaylistId,
                videoResumePath: settings.videoResumePath || '',
                videoResumeTime: Number(settings.videoResumeTime) || 0,
                progressMap: { ...getVideoProgressMap() },
            },
            playlists: settings.videoPlaylists.map((pl) => ({
                id: pl.id,
                name: pl.name,
                items: cleanPlaylistItemsForExport(pl.items),
            })),
        };
        const total = payload.playlists.reduce((acc, p) => acc + p.items.length, 0);
        downloadJsonFile('st-ns-playlists-all.json', payload);
        if (typeof toastr !== 'undefined') toastr.success(`已导出全部 ${payload.playlists.length} 个列表（共 ${total} 个视频）`);
    });

    const parseIncomingPlaylists = (rawObj) => {
        let incoming = [];
        if (Array.isArray(rawObj?.playlists)) {
            incoming = rawObj.playlists;
        } else if (Array.isArray(rawObj)) {
            incoming = [{ name: '导入列表', items: rawObj }];
        } else if (rawObj && Array.isArray(rawObj.items)) {
            incoming = [rawObj];
        }
        return incoming.filter((pl) => pl && Array.isArray(pl.items));
    };

    const importPlaylistsData = (rawObj, mergeOption = true) => {
        const incoming = parseIncomingPlaylists(rawObj);
        if (incoming.length === 0) {
            throw new Error('文件中未找到有效的播放列表数据');
        }

        ensureFavoritePlaylist();
        const makeUniqueName = (baseName) => {
            const existingNames = new Set(settings.videoPlaylists.map((p) => p.name));
            if (!existingNames.has(baseName)) return baseName;
            let n = 1;
            while (existingNames.has(`${baseName} (导入${n > 1 ? ' ' + n : ''})`)) n++;
            return `${baseName} (导入${n > 1 ? ' ' + n : ''})`;
        };

        const shouldMergeIdx = (idx) => {
            if (mergeOption instanceof Set) return mergeOption.has(idx);
            return Boolean(mergeOption);
        };

        let createdCount = 0;
        let mergedCount = 0;
        let importedItemsCount = 0;

        for (let idx = 0; idx < incoming.length; idx++) {
            const rawPl = incoming[idx];
            const rawName = String(rawPl.name || '导入列表').trim() || '导入列表';
            const cleanItems = cleanPlaylistItemsForExport(rawPl.items).filter((it) => it && it.path && it.name);
            const isFavIncoming = rawPl.id === FAVORITE_PLAYLIST_ID || rawName === '喜欢';
            const isTempIncoming = rawPl.id === TEMP_PLAYLIST_ID || rawName === '临时列表' || rawName === '默认列表';
            const wantMerge = shouldMergeIdx(idx);

            if (isFavIncoming || isTempIncoming) {
                const targetId = isFavIncoming ? FAVORITE_PLAYLIST_ID : TEMP_PLAYLIST_ID;
                const targetBaseName = isFavIncoming ? '喜欢' : '临时列表';
                if (wantMerge) {
                    const targetPl = settings.videoPlaylists.find((p) => p.id === targetId);
                    if (targetPl) {
                        const existKeys = new Set(targetPl.items.map((x) => x.id || x.path));
                        for (const it of cleanItems) {
                            const k = it.id || it.path;
                            if (existKeys.has(k)) continue;
                            existKeys.add(k);
                            targetPl.items.push(it);
                            importedItemsCount++;
                        }
                        mergedCount++;
                    }
                } else {
                    const renamed = makeUniqueName(targetBaseName);
                    const newId = `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
                    settings.videoPlaylists.push({ id: newId, name: renamed, items: cleanItems });
                    createdCount++;
                    importedItemsCount += cleanItems.length;
                }
                continue;
            }

            const existingSame = wantMerge
                ? settings.videoPlaylists.find((p) => p.name === rawName && p.id !== FAVORITE_PLAYLIST_ID && p.id !== TEMP_PLAYLIST_ID)
                : null;

            if (existingSame) {
                const existKeys = new Set(existingSame.items.map((x) => x.id || x.path));
                for (const it of cleanItems) {
                    const k = it.id || it.path;
                    if (existKeys.has(k)) continue;
                    existKeys.add(k);
                    existingSame.items.push(it);
                    importedItemsCount++;
                }
                mergedCount++;
            } else {
                const finalName = makeUniqueName(rawName);
                const newId = `pl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
                settings.videoPlaylists.push({ id: newId, name: finalName, items: cleanItems });
                createdCount++;
                importedItemsCount += cleanItems.length;
            }
        }

        if (rawObj?.playbackState && typeof rawObj.playbackState === 'object') {
            const ps = rawObj.playbackState;
            if (ps.progressMap && typeof ps.progressMap === 'object') {
                const map = getVideoProgressMap();
                for (const [k, v] of Object.entries(ps.progressMap)) {
                    const sec = Number(v);
                    if (k && Number.isFinite(sec) && sec > 0) map[k] = Math.floor(sec);
                }
                try { localStorage.setItem(VIDEO_PROGRESS_MAP_LS_KEY, JSON.stringify(map)); } catch { /* ignore */ }
            }
            if (ps.videoResumePath) {
                settings.videoResumePath = String(ps.videoResumePath);
                settings.videoResumeTime = Math.max(0, Math.floor(Number(ps.videoResumeTime) || 0));
                try {
                    localStorage.setItem(VIDEO_RESUME_PATH_LS_KEY, settings.videoResumePath);
                    localStorage.setItem(VIDEO_RESUME_TIME_LS_KEY, String(settings.videoResumeTime));
                } catch { /* ignore */ }
            }
        }

        ensureFavoritePlaylist();
        saveSettingsDebounced();
        renderPanelPlaylistManager();
        globalThis.__stNsPlayerBar?.refresh?.();
        return { createdCount, mergedCount, importedItemsCount };
    };
    globalThis.__stNsImportPlaylistsData = importPlaylistsData;

    let pendingImportData = null;
    const conflictBoxEl = document.getElementById('st_ns_pl_import_conflict_box');
    const conflictListEl = document.getElementById('st_ns_pl_import_conflict_list');
    const importFileInput = document.getElementById('st_ns_pl_import_file');
    document.getElementById('st_ns_pl_import_btn')?.addEventListener('click', () => {
        if (importFileInput) {
            importFileInput.value = '';
            importFileInput.click();
        }
    });
    const finishImport = (rawObj, mergeSet) => {
        const res = importPlaylistsData(rawObj, mergeSet);
        pendingImportData = null;
        conflictBoxEl?.classList.remove('is-open');
        if (typeof toastr !== 'undefined') {
            toastr.success(`导入完成：新建 ${res.createdCount} 个，合并 ${res.mergedCount} 个，共导入 ${res.importedItemsCount} 个视频`);
        }
    };
    document.getElementById('st_ns_pl_import_confirm_btn')?.addEventListener('click', () => {
        if (!pendingImportData) return;
        const mergeSet = new Set();
        conflictListEl?.querySelectorAll('input[type="checkbox"][data-imp-idx]').forEach((cb) => {
            if (cb.checked) mergeSet.add(Number(cb.dataset.impIdx));
        });
        finishImport(pendingImportData, mergeSet);
    });
    document.getElementById('st_ns_pl_import_cancel_btn')?.addEventListener('click', () => {
        pendingImportData = null;
        conflictBoxEl?.classList.remove('is-open');
    });
    importFileInput?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
            const text = await file.text();
            const parsed = JSON.parse(text);
            const incoming = parseIncomingPlaylists(parsed);
            if (incoming.length === 0) throw new Error('文件中未找到有效的播放列表数据');

            ensureFavoritePlaylist();
            const existingNames = new Set(settings.videoPlaylists.map((p) => p.name));
            const conflicts = [];
            incoming.forEach((rawPl, idx) => {
                const rawName = String(rawPl.name || '导入列表').trim() || '导入列表';
                const normName = (rawPl.id === FAVORITE_PLAYLIST_ID || rawName === '喜欢')
                    ? '喜欢'
                    : ((rawPl.id === TEMP_PLAYLIST_ID || rawName === '临时列表' || rawName === '默认列表') ? '临时列表' : rawName);
                if (existingNames.has(normName)) {
                    conflicts.push({ idx, name: normName, count: rawPl.items?.length || 0 });
                }
            });

            if (conflicts.length === 0 || !conflictBoxEl || !conflictListEl) {
                finishImport(parsed, new Set());
                return;
            }

            pendingImportData = parsed;
            conflictListEl.innerHTML = '';
            for (const c of conflicts) {
                const row = document.createElement('label');
                row.className = 'checkbox_label';
                row.style.cssText = 'margin:0;padding:3px 4px;border-radius:5px;';
                row.innerHTML = `<input type="checkbox" data-imp-idx="${c.idx}" checked /><span>${c.name.replace(/</g, '&lt;')} (${c.count} 个视频)</span>`;
                conflictListEl.appendChild(row);
            }
            conflictBoxEl.classList.add('is-open');
        } catch (err) {
            if (typeof toastr !== 'undefined') toastr.error(`导入失败: ${err?.message || 'JSON 格式错误'}`);
        }
    });

    const cacheModeEl = document.getElementById('st_ns_smb_cache_mode');
    cacheModeEl?.addEventListener('change', () => {
        settings.smbCacheMode = ['off', 'current', 'preload'].includes(cacheModeEl.value) ? cacheModeEl.value : 'preload';
        saveSettingsDebounced();
    });

    const cacheMaxMbEl = document.getElementById('st_ns_smb_cache_max_mb');
    const cacheUsageEl = document.getElementById('st_ns_smb_cache_usage');
    const syncCacheConfig = async (payload = null) => {
        try {
            const res = await fetch('/api/plugins/st-native-smooth-server/cache-config', payload ? {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            } : { method: 'GET', headers: getRequestHeaders() });
            const data = await res.json().catch(() => ({}));
            if (data?.ok && cacheUsageEl) {
                const usedMb = (Number(data.usedBytes || 0) / (1024 * 1024)).toFixed(0);
                cacheUsageEl.textContent = `已用 ${usedMb} MB / ${data.fileCount || 0} 个`;
            }
        } catch { /* ignore */ }
    };
    syncCacheConfig({
        maxMB: Math.max(100, Number(settings.smbCacheMaxMB) || 1024),
        videoMaxKBps: Math.max(0, Number(settings.videoMaxKBps ?? 1536)),
        videoGenMaxKBps: Math.max(0, Number(settings.videoGenMaxKBps ?? 512)),
        pausePrefetchDuringGen: settings.pausePrefetchDuringGen !== false,
    });
    cacheMaxMbEl?.addEventListener('change', () => {
        const val = Math.max(100, Math.min(51200, Math.round(Number(cacheMaxMbEl.value) || 1024)));
        cacheMaxMbEl.value = String(val);
        settings.smbCacheMaxMB = val;
        saveSettingsDebounced();
        syncCacheConfig({ maxMB: val });
    });
    const pauseOnGenEl = document.getElementById('st_ns_video_pause_on_gen');
    const videoMaxKbpsEl = document.getElementById('st_ns_video_max_kbps');
    const videoGenMaxKbpsEl = document.getElementById('st_ns_video_gen_max_kbps');
    const videoSlowKbpsEl = document.getElementById('st_ns_video_slow_kbps');
    const videoSlowSecEl = document.getElementById('st_ns_video_slow_sec');
    const syncSlowSecDisabled = () => {
        if (!videoSlowSecEl) return;
        const off = Number(settings.videoSlowThresholdKBps ?? 100) <= 0;
        videoSlowSecEl.disabled = off;
        videoSlowSecEl.style.opacity = off ? '0.45' : '';
    };
    syncSlowSecDisabled();
    videoSlowKbpsEl?.addEventListener('change', () => {
        const val = Math.max(0, Math.min(51200, Math.round(Number(videoSlowKbpsEl.value) || 0)));
        videoSlowKbpsEl.value = String(val);
        settings.videoSlowThresholdKBps = val;
        syncSlowSecDisabled();
        saveSettingsDebounced();
    });
    videoSlowSecEl?.addEventListener('change', () => {
        const val = Math.max(2, Math.min(60, Math.round(Number(videoSlowSecEl.value) || 5)));
        videoSlowSecEl.value = String(val);
        settings.videoSlowDurationSec = val;
        saveSettingsDebounced();
    });
    pauseOnGenEl?.addEventListener('change', () => {
        settings.pausePrefetchDuringGen = Boolean(pauseOnGenEl.checked);
        saveSettingsDebounced();
        syncCacheConfig({ pausePrefetchDuringGen: settings.pausePrefetchDuringGen });
    });
    videoMaxKbpsEl?.addEventListener('change', () => {
        const val = Math.max(0, Math.min(102400, Math.round(Number(videoMaxKbpsEl.value) || 0)));
        videoMaxKbpsEl.value = String(val);
        settings.videoMaxKBps = val;
        saveSettingsDebounced();
        syncCacheConfig({ videoMaxKBps: val });
    });
    videoGenMaxKbpsEl?.addEventListener('change', () => {
        const val = Math.max(0, Math.min(102400, Math.round(Number(videoGenMaxKbpsEl.value) || 0)));
        videoGenMaxKbpsEl.value = String(val);
        settings.videoGenMaxKBps = val;
        saveSettingsDebounced();
        syncCacheConfig({ videoGenMaxKBps: val });
    });
    document.getElementById('st_ns_smb_cache_clear_btn')?.addEventListener('click', async () => {
        await syncCacheConfig({ clear: true });
        if (typeof toastr !== 'undefined') toastr.success('已清理本地视频缓存文件夹');
    });

    const recursiveEl = document.getElementById('st_ns_video_recursive');
    recursiveEl?.addEventListener('change', () => {
        settings.videoFolderRecursive = recursiveEl.value !== '0';
        saveSettingsDebounced();
    });

    const fitModeEl = document.getElementById('st_ns_video_fit_mode');
    fitModeEl?.addEventListener('change', () => {
        settings.videoFitMode = fitModeEl.value || 'blur_fill';
        saveSettingsDebounced();
        globalThis.__stNsSmbController?.applyLandscapeMode?.();
    });

    const rotateEl = document.getElementById('st_ns_video_rotate_landscape');
    rotateEl?.addEventListener('change', () => {
        settings.videoRotateLandscape = !!rotateEl.checked;
        saveSettingsDebounced();
        globalThis.__stNsSmbController?.applyLandscapeMode?.();
    });

    const skipLandEl = document.getElementById('st_ns_video_skip_landscape');
    skipLandEl?.addEventListener('change', () => {
        settings.videoSkipLandscape = !!skipLandEl.checked;
        saveSettingsDebounced();
        globalThis.__stNsSmbController?.applyLandscapeMode?.();
    });

    document.getElementById('st_ns_local_download_btn')?.addEventListener('click', () => {
        const localInput = document.getElementById('st_ns_local_dir');
        const dlPath = '/storage/emulated/0/Download';
        settings.localVideoDir = dlPath;
        if (localInput) localInput.value = dlPath;
        saveSettingsDebounced();
        if (typeof toastr !== 'undefined') toastr.info('已填入 Download 目录（点击「开始轮播」生效）');
    });

    document.getElementById('st_ns_smb_scan_btn')?.addEventListener('click', () => {
        if (settings.videoSourceMode === 'none') {
            settings.videoSourceMode = 'playlist';
            if (sourceModeEl) sourceModeEl.value = 'playlist';
            saveSettingsDebounced();
        }
        try { localStorage.setItem(PLAYLIST_ACTIVE_LS_KEY, '1'); } catch { /* ignore */ }
        globalThis.__stNsSmbController?.start?.(true);
    });
    document.getElementById('st_ns_folder_play_btn')?.addEventListener('click', () => {
        const ft = ['local', 'web'].includes(settings.folderBrowseType) ? settings.folderBrowseType : 'smb';
        settings.videoSourceMode = ft;
        settings.smbBgEnabled = ft === 'smb';
        if (sourceModeEl) sourceModeEl.value = ft;
        saveSettingsDebounced();
        try { localStorage.setItem(PLAYLIST_ACTIVE_LS_KEY, '1'); } catch { /* ignore */ }
        globalThis.__stNsSmbController?.start?.(true);
    });
    document.getElementById('st_ns_smb_stop_btn')?.addEventListener('click', () => {
        globalThis.__stNsSmbController?.stop?.();
    });
    document.getElementById('st_ns_player_bar_visible')?.addEventListener('change', (e) => {
        settings.playerBarVisible = !!e.target.checked;
        saveSettingsDebounced();
        globalThis.__stNsPlayerBar?.syncVisibility?.();
    });

    document.getElementById('st_ns_pl_batch_add_btn')?.addEventListener('click', () => {
        globalThis.__stNsSmbController?.batchAddCurrentFolder?.();
    });

    document.getElementById('st_ns_smb_next_btn')?.addEventListener('click', () => {
        globalThis.__stNsSmbController?.next?.();
    });

    // 内嵌文件夹浏览器（兼容本地目录与 SMB 共享目录，支持浏览并直接点播视频文件）
    const fbBox = document.getElementById('st_ns_folder_browser');
    const fbPathEl = document.getElementById('st_ns_fb_path');
    const fbRootsEl = document.getElementById('st_ns_fb_roots');
    const fbListEl = document.getElementById('st_ns_fb_list');
    let fbState = { mode: 'local', current: '', parent: null, smbSub: '/' };

    const applyPickedDirectory = () => {
        if (fbState.mode === 'local' && fbState.current) {
            settings.localVideoDir = fbState.current;
            const localInput = document.getElementById('st_ns_local_dir');
            if (localInput) localInput.value = fbState.current;
        } else if (fbState.mode === 'web' && fbState.current) {
            settings.webUrl = fbState.current;
            const webInput = document.getElementById('st_ns_web_url');
            if (webInput) webInput.value = fbState.current;
        } else if (fbState.mode === 'smb' && fbState.current) {
            settings.smbUrl = fbState.current;
            const smbInput = document.getElementById('st_ns_smb_url');
            if (smbInput) smbInput.value = fbState.current;
        }
        saveSettingsDebounced();
    };

    const renderBrowserEntries = (dirs, videos, onDirClick, onVideoClick, sourceType) => {
        if (!fbListEl) return;
        fbListEl.innerHTML = '';
        for (const d of (dirs || [])) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'st-ns-folder-item';
            btn.textContent = `📁 ${d.name}`;
            btn.addEventListener('click', () => onDirClick(d));
            fbListEl.appendChild(btn);
        }
        for (const v of (videos || [])) {
            const row = document.createElement('div');
            row.className = 'st-ns-folder-item is-video';
            row.style.gap = '6px';
            const sizeMb = v.size > 0 ? `${(v.size / (1024 * 1024)).toFixed(1)} MB` : v.ext;

            const playBtn = document.createElement('button');
            playBtn.type = 'button';
            playBtn.style.cssText = 'flex:1;min-width:0;display:flex;align-items:center;justify-content:space-between;background:none;border:none;color:inherit;padding:0;cursor:pointer;text-align:left;';
            playBtn.innerHTML = `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">🎬 ${v.name.replace(/</g, '&lt;')}</span><span class="st-ns-file-size">${sizeMb}</span>`;
            playBtn.title = `点击直接播放: ${v.name}`;
            playBtn.addEventListener('click', () => onVideoClick(v));

            const addBtn = document.createElement('button');
            addBtn.type = 'button';
            addBtn.className = 'st-ns-add-pl-btn';
            addBtn.textContent = '+列表';
            addBtn.title = '加入 PotPlayer 播放列表';
            addBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const added = globalThis.__stNsSmbController?.addToPlaylist?.([v], sourceType);
                if (typeof toastr !== 'undefined') {
                    toastr.success(added ? `已加入播放列表: ${v.name}` : `已在播放列表中: ${v.name}`);
                }
            });

            row.appendChild(playBtn);
            row.appendChild(addBtn);
            fbListEl.appendChild(row);
        }
        if ((!dirs || dirs.length === 0) && (!videos || videos.length === 0)) {
            fbListEl.innerHTML = '<div class="st-ns-desc" style="margin:4px;">当前目录无子文件夹与可播放视频</div>';
        }
    };

    const loadFolderBrowser = async (targetPathOrSub) => {
        if (!fbBox || !fbListEl || !fbPathEl) return;
        const mode = ['local', 'web'].includes(settings.folderBrowseType) ? settings.folderBrowseType : 'smb';
        fbState.mode = mode;
        fbBox.classList.add('is-open');
        fbListEl.innerHTML = '<div class="st-ns-desc" style="margin:4px;">正在读取目录...</div>';

        try {
            if (mode === 'web') {
                if (fbRootsEl) fbRootsEl.innerHTML = '';
                const res = await fetch('/api/plugins/st-native-smooth-server/web-browse', {
                    method: 'POST',
                    headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        webUrl: settings.webUrl,
                        targetUrl: targetPathOrSub || settings.webUrl,
                        username: settings.webUser || '',
                        password: settings.webPass || '',
                        protocol: settings.webProtocol || 'auto',
                    }),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok || !data?.ok) {
                    const msg = res.status === 404 ? 'HTTP 404（服务端未加载新路由，请重启 SillyTavern 服务端）' : (data?.error || `HTTP ${res.status}`);
                    throw new Error(msg);
                }
                fbState.current = data.currentUrl;
                fbState.parent = data.parentUrl;
                const protoTag = String(data.protocolUsed || 'http').toUpperCase();
                fbPathEl.textContent = `当前网络目录 (${protoTag})：${data.currentUrl}（当前层 ${data.videoCount} 个视频）`;
                renderBrowserEntries(
                    data.dirs,
                    data.videos,
                    (d) => loadFolderBrowser(d.path),
                    (v) => {
                        applyPickedDirectory();
                        globalThis.__stNsSmbController?.playInTempPlaylist?.(v, 'web');
                    },
                    'web',
                );
            } else if (mode === 'local') {
                if (fbRootsEl && !fbRootsEl.dataset.loaded) {
                    const rr = await fetch('/api/plugins/st-native-smooth-server/local-roots');
                    const rj = await rr.json().catch(() => ({}));
                    if (rj?.ok && Array.isArray(rj.roots)) {
                        fbRootsEl.dataset.loaded = '1';
                        fbRootsEl.innerHTML = '';
                        for (const root of rj.roots) {
                            const b = document.createElement('button');
                            b.type = 'button';
                            b.className = 'menu_button st-ns-btn-mini';
                            b.textContent = root.label.split(' ')[0];
                            b.title = root.path;
                            b.addEventListener('click', () => loadFolderBrowser(root.path));
                            fbRootsEl.appendChild(b);
                        }
                    }
                }
                const res = await fetch('/api/plugins/st-native-smooth-server/local-browse', {
                    method: 'POST',
                    headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ dirPath: targetPathOrSub ?? settings.localVideoDir ?? '' }),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok || !data?.ok) {
                    const msg = res.status === 404 ? 'HTTP 404（服务端未加载新路由，请重启 SillyTavern 服务端）' : (data?.error || `HTTP ${res.status}`);
                    throw new Error(msg);
                }
                fbState.current = data.currentPath;
                fbState.parent = data.parentPath;
                fbPathEl.textContent = `当前本地目录：${data.currentPath}（当前层 ${data.videoCount} 个视频）`;
                renderBrowserEntries(
                    data.dirs,
                    data.videos,
                    (d) => loadFolderBrowser(d.path),
                    (v) => {
                        applyPickedDirectory();
                        globalThis.__stNsSmbController?.playInTempPlaylist?.(v, 'local');
                    },
                    'local',
                );
            } else {
                if (fbRootsEl) fbRootsEl.innerHTML = '';
                const res = await fetch('/api/plugins/st-native-smooth-server/smb-browse', {
                    method: 'POST',
                    headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        smbUrl: settings.smbUrl,
                        port: Number(settings.smbPort) || 445,
                        domain: settings.smbDomain || '',
                        username: settings.smbUser || '',
                        password: settings.smbPass || '',
                        subPath: targetPathOrSub,
                    }),
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok || !data?.ok) {
                    const msg = res.status === 404 ? 'HTTP 404（服务端未加载新路由，请重启 SillyTavern 服务端）' : (data?.error || `HTTP ${res.status}`);
                    throw new Error(msg);
                }
                fbState.current = data.shareUrl;
                fbState.smbSub = data.subPath;
                fbState.parent = data.parentSub;
                fbPathEl.textContent = `当前 SMB 目录：${data.shareUrl}（当前层 ${data.videoCount} 个视频）`;
                renderBrowserEntries(
                    data.dirs,
                    data.videos,
                    (d) => loadFolderBrowser(d.subPath),
                    (v) => {
                        applyPickedDirectory();
                        globalThis.__stNsSmbController?.playInTempPlaylist?.(v, 'smb');
                    },
                    'smb',
                );
            }
        } catch (err) {
            fbListEl.innerHTML = `<div class="st-ns-desc" style="margin:4px;color:#f88;">读取失败: ${err?.message || err}</div>`;
        }
    };

    document.getElementById('st_ns_folder_browse_btn')?.addEventListener('click', () => {
        if (fbBox?.classList.contains('is-open')) {
            fbBox.classList.remove('is-open');
        } else {
            const initArg = settings.folderBrowseType === 'local'
                ? settings.localVideoDir
                : (settings.folderBrowseType === 'web' ? settings.webUrl : undefined);
            loadFolderBrowser(initArg);
        }
    });
    document.getElementById('st_ns_fb_close')?.addEventListener('click', () => fbBox?.classList.remove('is-open'));
    document.getElementById('st_ns_fb_up')?.addEventListener('click', () => {
        if (fbState.parent) loadFolderBrowser(fbState.parent);
    });
    document.getElementById('st_ns_fb_pick')?.addEventListener('click', () => {
        applyPickedDirectory();
        fbBox?.classList.remove('is-open');
        if (typeof toastr !== 'undefined') toastr.info('已选定目录（未打断当前播放，点击「开始轮播」生效）');
    });

    const syncLiveVideoAudio = () => {
        const v = document.getElementById('st_ns_bg_video');
        if (!v) return;
        v.muted = !settings.mp4BgSound;
        v.volume = Math.max(0, Math.min(1, Number(settings.mp4BgVolume) ?? 0.5));
        if (!v.muted && v.paused) v.play().catch(() => {});
    };

    document.getElementById('st_ns_mp4_bg_sound')?.addEventListener('change', syncLiveVideoAudio);
    const volEl = document.getElementById('st_ns_mp4_bg_volume');
    volEl?.addEventListener('input', () => {
        settings.mp4BgVolume = Math.max(0, Math.min(1, Number(volEl.value) / 100));
        syncLiveVideoAudio();
        saveSettingsDebounced();
    });

    const mp4UploadBtn = document.getElementById('st_ns_mp4_upload_btn');
    const mp4UploadInput = document.getElementById('st_ns_mp4_upload_input');
    mp4UploadBtn?.addEventListener('click', () => mp4UploadInput?.click());
    mp4UploadInput?.addEventListener('change', async () => {
        const file = mp4UploadInput.files?.[0];
        mp4UploadInput.value = '';
        if (!file) return;
        const prevText = mp4UploadBtn.textContent;
        mp4UploadBtn.textContent = '上传中...';
        mp4UploadBtn.disabled = true;
        try {
            const fd = new FormData();
            fd.append('avatar', file, file.name);
            const res = await fetch('/api/backgrounds/upload', {
                method: 'POST',
                headers: getRequestHeaders({ omitContentType: true }),
                body: fd,
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const bgName = (await res.text()).trim() || file.name;
            const bgUrl = `backgrounds/${encodeURIComponent(bgName)}`;
            const bg1El = document.getElementById('bg1');
            if (bg1El) {
                bg1El.style.backgroundImage = `url("${bgUrl}")`;
            }
            if (background_settings) {
                background_settings.name = bgName;
                background_settings.url = `url("${bgUrl}")`;
                saveSettingsDebounced();
            }
            if (typeof toastr !== 'undefined') {
                toastr.success(`已导入并启用 MP4 背景：${bgName}`);
            }
        } catch (err) {
            console.warn('[st-native-smooth] 导入 MP4 背景失败:', err);
            if (typeof toastr !== 'undefined') {
                toastr.error(`导入 MP4 背景失败: ${err?.message || err}`);
            }
        } finally {
            mp4UploadBtn.textContent = prevText;
            mp4UploadBtn.disabled = false;
        }
    });
    bindCheckbox('st_ns_instant_last_floor', 'instantLastFloor');
    bindCheckbox('st_ns_auto_load_scroll', 'autoLoadOnScroll');
    bindCheckbox('st_ns_tiered_rendering', 'tieredRendering');
    bindCheckbox('st_ns_conflict_dialog', 'conflictDialog');
    bindCheckbox('st_ns_hide_save_locked_toast', 'hideSaveLockedErrorToast');

    // 问题 23：检测已安装且已启用的“鸡尾酒+”——其快路径保存会重建请求并丢弃 X-ST-NS-Chat-Base 自定义头，
    // 安全层 CAS 在该路径上不生效（断崖/完整性守卫仍生效），在设置页提示用户关闭其聊天保存优化。
    // 注意：卸载扩展后 SillyTavern 不会删除 extension_settings 里的旧配置，不能仅凭配置对象存在就判定“已启用”，
    // 必须通过 /api/extensions/discover 确认扩展目录仍安装、且未被禁用，避免卸载后残留配置造成误报。
    (async () => {
        try {
            const warnEl = document.getElementById('st_ns_ext_compat_warn');
            if (!warnEl) return;
            const extSettingsRoot = globalThis.extension_settings || globalThis.SillyTavern?.getContext?.()?.extensionSettings;
            const cpCfg = extSettingsRoot?.['cocktail-plus'] || extSettingsRoot?.['third-party']?.['cocktail-plus'];
            if (!cpCfg || cpCfg.enabled === false) return;
            const disabledList = Array.isArray(extSettingsRoot?.disabledExtensions) ? extSettingsRoot.disabledExtensions : [];
            if (disabledList.includes('third-party/cocktail-plus') || disabledList.includes('cocktail-plus')) return;
            let installed = false;
            try {
                const res = await fetch('/api/extensions/discover', { headers: getRequestHeaders() });
                if (res.ok) {
                    const list = await res.json();
                    installed = Array.isArray(list) && list.some((e) => {
                        const n = String(e?.name || '');
                        return n === 'third-party/cocktail-plus' || n === 'cocktail-plus' || n.endsWith('/cocktail-plus');
                    });
                }
            } catch { /* ignore */ }
            if (!installed) {
                // 接口不可用时退回检查页面是否真的加载了鸡尾酒+脚本，避免残留配置误报
                installed = [...document.querySelectorAll('script[src]')].some((s) => /cocktail-plus/i.test(s.getAttribute('src') || ''));
            }
            if (!installed) return;
            warnEl.style.display = '';
            warnEl.textContent = '检测到“鸡尾酒+”已启用：它的聊天保存快路径会丢弃本插件的 X-ST-NS-Chat-Base 请求头，导致内容哈希 CAS 对该路径不生效（断崖/完整性守卫仍生效）。建议在“鸡尾酒+”面板中关闭聊天保存优化，或保存后核对无冲突弹窗。';
        } catch { /* ignore */ }
    })();

    document.getElementById('st_ns_cleanup_conflict_copies')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        const ok = typeof globalThis.confirm === 'function'
            ? globalThis.confirm('将删除 7 天前创建的“冲突副本”聊天文件（不会影响正常聊天），确定继续？')
            : true;
        if (!ok) return;
        const prev = btn.textContent;
        btn.disabled = true;
        btn.textContent = '正在清理...';
        try {
            const res = await fetch('/api/plugins/st-native-smooth-server/conflict-copies/cleanup', {
                method: 'POST',
                headers: getRequestHeaders(),
                body: JSON.stringify({ olderThanDays: 7 }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            const deleted = Number(data?.deletedCount) || 0;
            const kept = Number(data?.keptCount) || 0;
            if (globalThis.toastr?.success) {
                globalThis.toastr.success(`已清理 ${deleted} 个旧冲突副本（保留 ${kept} 个近期副本）`, '酒馆伴侣', { timeOut: 3500 });
            }
        } catch (err) {
            if (globalThis.toastr?.error) {
                globalThis.toastr.error(`清理冲突副本失败：${err?.message || err}`, '酒馆伴侣');
            }
        } finally {
            btn.disabled = false;
            btn.textContent = prev;
        }
    });
    document.getElementById('st_ns_cleanup_acu_archives')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        if (globalThis.__stNsPreviewActive || globalThis.__stNsChatSyncing || pendingFullLoad) {
            globalThis.toastr?.info?.('聊天仍在快速加载中，请等加载完成后再试', '酒馆伴侣', { timeOut: 3000 });
            return;
        }
        if (!Array.isArray(chat) || chat.length === 0 || !chat_metadata || typeof chat_metadata !== 'object') {
            globalThis.toastr?.warning?.('当前没有打开的聊天', '酒馆伴侣');
            return;
        }
        const cfgProbe = chat_metadata.TavernDB_ACU_ScopedConfig;
        const slotsProbe = cfgProbe && typeof cfgProbe === 'object' ? cfgProbe.templateArchives : null;
        if (!slotsProbe || typeof slotsProbe !== 'object' || Array.isArray(slotsProbe)) {
            globalThis.toastr?.info?.('当前聊天没有数据库模板归档', '酒馆伴侣');
            return;
        }
        let totalArchives = 0;
        let keepable = 0;
        for (const k of Object.keys(slotsProbe)) {
            const arr = Array.isArray(slotsProbe[k]) ? slotsProbe[k] : [];
            totalArchives += arr.length;
            keepable += Math.min(1, arr.length);
        }
        if (totalArchives <= keepable) {
            globalThis.toastr?.info?.(`当前只有 ${totalArchives} 份模板归档，无需清理`, '酒馆伴侣', { timeOut: 3000 });
            return;
        }
        const ok = typeof globalThis.confirm === 'function'
            ? globalThis.confirm(`将删除 ${totalArchives - keepable} 份数据库旧模板归档（保留每个隔离标签最新 1 份），不会改动当前模板、混合算法状态、聊天正文和表格数据。确定继续？`)
            : true;
        if (!ok) return;
        const prev = btn.textContent;
        btn.disabled = true;
        btn.textContent = '正在清理...';
        try {
            const res = stNsCleanupAcuTemplateArchives(chat, chat_metadata, 1);
            if (!res.ok) throw new Error(res.reason || '清理失败');
            if (res.removed <= 0) {
                globalThis.toastr?.info?.('当前只有 1 份或没有模板归档，无需清理', '酒馆伴侣', { timeOut: 3000 });
                return;
            }
            const saveFn = globalThis.SillyTavern?.getContext?.()?.saveChat;
            if (typeof saveFn === 'function') await saveFn();
            const freedMb = ((res.freedBytes * 2) / (1024 * 1024)).toFixed(1);
            globalThis.toastr?.success?.(`已清理 ${res.removed} 份旧模板归档（保留最新 ${res.keptSlots} 份，聊天文件约减少 ${freedMb} MB）`, '酒馆伴侣', { timeOut: 4500 });
        } catch (err) {
            globalThis.toastr?.error?.(`清理数据库模板归档失败：${err?.message || err}`, '酒馆伴侣');
        } finally {
            btn.disabled = false;
            btn.textContent = prev;
        }
    });
    document.getElementById('st_ns_slim_now')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        if (globalThis.__stNsPreviewActive || globalThis.__stNsChatSyncing || pendingFullLoad) {
            globalThis.toastr?.info?.('聊天仍在快速加载中，请等加载完成后再试', '酒馆伴侣', { timeOut: 3000 });
            return;
        }
        if (!Array.isArray(chat) || chat.length === 0 || !chat_metadata || typeof chat_metadata !== 'object') {
            globalThis.toastr?.warning?.('当前没有打开的聊天', '酒馆伴侣');
            return;
        }
        const probe = stNsSlimPreview(chat, chat_metadata);
        if (probe.totalBytes <= 0) {
            globalThis.toastr?.info?.('当前聊天没有可清理的重复存档', '酒馆伴侣', { timeOut: 3000 });
            return;
        }
        const mb = (probe.totalBytes / (1024 * 1024)).toFixed(1);
        const parts = [];
        if (probe.mirrorFields.length) parts.push(`首楼重复镜像 ${probe.mirrorFields.length} 项（与头部逐字相同）`);
        if (probe.archiveCount) parts.push(`旧模板归档 ${probe.archiveCount} 份（保留最新 1 份）`);
        const ok = typeof globalThis.confirm === 'function'
            ? globalThis.confirm(`将清理约 ${mb} MB 重复配置副本（不碰聊天正文、变量和表格快照）：\n${parts.map((x) => '· ' + x).join('\n')}\n\n说明：\n· 首楼重复镜像＝首楼消息里与聊天头部逐字相同的配置副本，删掉不影响数据库\n· 旧模板归档＝切换模板时存下的历史模板版本（templateArchives），每个隔离标签保留最新 1 份\n确定继续？`)
            : true;
        if (!ok) return;
        const prev = btn.textContent;
        btn.disabled = true;
        btn.textContent = '正在清理...';
        try {
            if (typeof isStGenerationActive === 'function' ? isStGenerationActive() : !!globalThis.__stNsGenerating) {
                globalThis.toastr?.info?.('正在生成回复，请等本轮结束后再清理', '酒馆伴侣', { timeOut: 3000 });
                return;
            }
            const res = await stNsAutoSlimNow({ manual: true });
            if (!res || !res.changed) {
                globalThis.toastr?.info?.('当前聊天没有可清理的重复存档', '酒馆伴侣', { timeOut: 3000 });
            }
        } catch (err) {
            globalThis.toastr?.error?.(`清理重复存档失败：${err?.message || err}`, '酒馆伴侣');
        } finally {
            btn.disabled = false;
            btn.textContent = prev;
        }
    });
    document.getElementById('st_ns_extreme_slim_now')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        if (globalThis.__stNsPreviewActive || globalThis.__stNsChatSyncing || pendingFullLoad) {
            globalThis.toastr?.info?.('聊天仍在快速加载中，请等加载完成后再试', '酒馆伴侣', { timeOut: 3000 });
            return;
        }
        if (!Array.isArray(chat) || chat.length === 0 || !chat_metadata || typeof chat_metadata !== 'object') {
            globalThis.toastr?.warning?.('当前没有打开的聊天', '酒馆伴侣');
            return;
        }
        if (typeof isStGenerationActive === 'function' ? isStGenerationActive() : !!globalThis.__stNsGenerating) {
            globalThis.toastr?.info?.('正在生成回复，请等本轮结束后再瘦身', '酒馆伴侣', { timeOut: 3000 });
            return;
        }
        const plan = stNsExtremeSlimAnalyze(chat, chat_metadata);
        const safe = stNsSlimPreview(chat, chat_metadata);
        const extremeBytes = plan.ok ? plan.freedBytes : 0;
        const totalBytes = extremeBytes + safe.totalBytes;
        if (totalBytes <= 0) {
            globalThis.toastr?.info?.('当前聊天已经很精简，没有可清理项', '酒馆伴侣', { timeOut: 3000 });
            return;
        }
        const mb = (totalBytes / (1024 * 1024)).toFixed(1);
        const evCount = [...plan.dropEventMap.values()].reduce((a, s) => a + s.size, 0);
        const ok = typeof globalThis.confirm === 'function'
            ? globalThis.confirm(`极限瘦身只保留继续聊天所需的当前状态，约可减少 ${mb} MB：\n\n【会删除】\n· 旧表格快照：${plan.dropFrameIdx.length} 个旧快照帧 + ${evCount} 条被覆盖的单表快照事件（数据库插件存在楼层里的旧版表格数据，已被后面的新快照完全覆盖，只保留当前数据库状态需要的最新快照）\n· 旧 swipe 分支：${plan.swipeIdx.length} 楼的 swipes 重复副本（只保留当前正文，删掉重复存的一份和旧分支）\n· 旧变量快照：${plan.varIdx.length} 层 20 楼以前的 MVU 变量快照（最近 20 楼保留）\n\n【不会动】\n每层正文 mes、当前模板、数据库当前数据、MVU 当前变量，可以继续正常聊天。\n\n【代价】\n不能回退/重刷到旧楼层，也不能再切回旧 swipe 分支。\n确定继续？`)
            : true;
        if (!ok) return;
        // 开启极限模式：之后每次自动清理都会顺便保持精简
        settings.extremeSlimChat = true;
        const cb = document.getElementById('st_ns_extreme_slim_chat');
        if (cb) cb.checked = true;
        saveSettingsDebounced();
        const prev = btn.textContent;
        btn.disabled = true;
        btn.textContent = '正在极限瘦身...';
        try {
            const res = await stNsAutoSlimNow({ manual: true, forceExtreme: true });
            if (!res || !res.changed) {
                globalThis.toastr?.info?.('当前聊天已经很精简，无需清理', '酒馆伴侣', { timeOut: 3000 });
            }
        } catch (err) {
            globalThis.toastr?.error?.(`极限瘦身失败：${err?.message || err}`, '酒馆伴侣');
        } finally {
            btn.disabled = false;
            btn.textContent = prev;
        }
    });
    document.getElementById('st_ns_extreme_slim_chat')?.addEventListener('change', (e) => {
        settings.extremeSlimChat = !!e.currentTarget.checked;
        saveSettingsDebounced();
        if (settings.extremeSlimChat) scheduleStNsAutoSlim(1500);
        stNsRefreshSlimStats();
    });
    bindCheckbox('st_ns_auto_slim_chat', 'autoSlimChat');
    document.getElementById('st_ns_auto_slim_chat')?.addEventListener('change', () => {
        if (settings.autoSlimChat) scheduleStNsAutoSlim(1500);
        stNsRefreshSlimStats();
    });
    bindCheckbox('st_ns_scroll_opt', 'scrollOpt');
    bindCheckbox('st_ns_typing_opt', 'typingOpt');
    bindCheckbox('st_ns_snappy', 'snappyUi');
    bindCheckbox('st_ns_instant_menus', 'instantMenus');
    bindCheckbox('st_ns_panel_isolation', 'panelIsolation');
    bindCheckbox('st_ns_css_snapshot_opt', 'cssSnapshot');
    bindCheckbox('st_ns_cdn_cache', 'cdnLocalCache');

    const refreshCdnStatsUi = async () => {
        const statsEl = document.getElementById('st_ns_cdn_stats');
        if (!statsEl) return;
        const { count, totalBytes } = await idbGetCdnStats();
        const mb = (totalBytes / (1024 * 1024)).toFixed(2);
        statsEl.textContent = `已缓存 ${count} 个文件 (${mb} MB) · 本次命中 ${cdnHitCount} 次`;
    };
    document.querySelector('#st_native_smooth_settings .inline-drawer-toggle')?.addEventListener('click', () => {
        setTimeout(refreshCdnStatsUi, 60);
        setTimeout(stNsRefreshSlimStats, 80);
    });

    document.getElementById('st_ns_clear_cdn_cache')?.addEventListener('click', async () => {
        await idbClearCdnCache();
        await refreshCdnStatsUi();
        if (globalThis.toastr?.success) {
            globalThis.toastr.success('已清空本地 CDN 资源缓存', '酒馆伴侣');
        }
    });
    document.getElementById('st_ns_css_snapshot_opt')?.addEventListener('change', () => {
        if (!settings.cssSnapshot) {
            try { localStorage.removeItem(CSS_SNAPSHOT_KEY); } catch { /* ignore */ }
            document.querySelector('style#st_ns_css_snapshot')?.remove();
        }
    });

    document.getElementById('st_ns_clear_css_snap')?.addEventListener('click', () => {
        try {
            localStorage.removeItem(CSS_SNAPSHOT_KEY);
            document.getElementById('st_ns_css_snapshot')?.remove();
            if (globalThis.toastr?.success) {
                globalThis.toastr.success('已清除本地 CSS 样式快照', '酒馆伴侣');
            }
        } catch { /* ignore */ }
    });

    const truncSelect = document.getElementById('st_ns_truncation_count');
    truncSelect?.addEventListener('change', () => {
        settings.smartTruncationCount = Number(truncSelect.value) || 25;
        saveSettingsDebounced();
        applySmartTruncation();
    });

    const blurSelect = document.getElementById('st_ns_blur_mode');
    blurSelect?.addEventListener('change', () => {
        settings.blurMode = blurSelect.value;
        saveSettingsDebounced();
        applyBodyFlags();
    });

    startDiagnosticsMonitor();
}

/**
 * 轻量诊断监控：仅在设置面板展开时运行 rAF 采样，平时零耗电、零占用
 */
function startDiagnosticsMonitor() {
    let longTaskCount = 0;
    if (typeof PerformanceObserver === 'function') {
        try {
            const po = new PerformanceObserver((list) => {
                longTaskCount += list.getEntries().length;
            });
            po.observe({ entryTypes: ['longtask'] });
        } catch {
            // 浏览器不支持 longtask 时静默降级
        }
    }

    const root = document.getElementById('st_native_smooth_settings');
    const toggle = root?.querySelector('.inline-drawer-toggle');
    const drawer = root?.querySelector('.inline-drawer-content');
    if (!toggle || !drawer) return;

    let rafId = 0;
    let frames = 0;
    let lastTime = 0;

    const tick = (now) => {
        if (drawer.style.display === 'none') {
            rafId = 0;
            return;
        }
        frames++;
        if (now - lastTime >= 1000) {
            const fpsEl = document.getElementById('st_ns_fps');
            const ltEl = document.getElementById('st_ns_longtasks');
            const mesEl = document.getElementById('st_ns_mes_count');
            const fps = Math.round((frames * 1000) / (now - lastTime));
            if (fpsEl) fpsEl.textContent = `${fps} FPS`;
            if (ltEl) ltEl.textContent = String(longTaskCount);
            if (mesEl) mesEl.textContent = String(document.querySelectorAll('#chat > .mes').length);
            updateBootDiagnosticsUi();
            frames = 0;
            lastTime = now;
        }
        rafId = requestAnimationFrame(tick);
    };

    const updateBootDiagnosticsUi = () => {
        const sumEl = document.getElementById('st_ns_boot_summary');
        const apisEl = document.getElementById('st_ns_boot_apis');
        if (sumEl) {
            const fmt = (v) => (v === null ? '--' : `${v}ms`);
            let snapText = globalThis.__stNsSnapError || '未缓存';
            try {
                const raw = localStorage.getItem(CSS_SNAPSHOT_KEY);
                if (raw) {
                    const kb = Math.max(1, Math.round(raw.length / 1024));
                    snapText = `已缓存 ${kb}KB`;
                }
            } catch { /* ignore */ }
            idbCountTails().then((cnt) => {
                globalThis.__stNsTailCount = cnt;
            }).catch(() => {});
            const tailCnt = globalThis.__stNsTailCount ?? '--';
            sumEl.textContent = `扩展加载: ${fmt(bootMetrics.extInitMs)} · 配置: ${fmt(bootMetrics.settingsLoadedMs)} · 界面就绪: ${fmt(bootMetrics.appReadyMs)} · 首聊: ${fmt(bootMetrics.firstChatMs)} · 样式快照: ${snapText} · 尾楼缓存: ${tailCnt}个`;
        }
        if (apisEl) {
            // 结合 ResourceTiming 从 t=0 统计所有最慢资源（含扩展脚本与启动期接口）
            const combined = [...bootMetrics.slowApis];
            try {
                const resources = performance.getEntriesByType('resource') || [];
                for (const r of resources) {
                    if (!r || r.duration < 120) continue;
                    const path = String(r.name || '').replace(/^https?:\/\/[^/]+/, '').split('?')[0];
                    if (!path || path === '/') continue;
                    // 缩短第三方扩展路径方便手机阅读
                    const shortPath = path.replace('/scripts/extensions/third-party/', '[扩展]/');
                    if (!combined.some((x) => x.url === shortPath || x.url === path)) {
                        combined.push({
                            url: shortPath,
                            ms: Math.round(r.duration),
                            note: r.initiatorType === 'script' ? 'JS' : '',
                        });
                    }
                }
            } catch { /* ignore */ }

            combined.sort((a, b) => b.ms - a.ms);
            if (combined.length === 0) {
                apisEl.textContent = '暂无 >60ms 的启动期慢资源';
            } else {
                apisEl.innerHTML = combined
                    .slice(0, 6)
                    .map((item) => `<div><span>${item.url}${item.note ? ` (${item.note})` : ''}</span><b>${item.ms}ms</b></div>`)
                    .join('');
            }
        }
    };

    // 渲染设置面板后立即刷新一次诊断信息，避免一直停在“统计中...”
    updateBootDiagnosticsUi();
    root.addEventListener('st-ns-refresh-diag', updateBootDiagnosticsUi);

    toggle.addEventListener('click', () => {
        setTimeout(() => {
            if (getComputedStyle(drawer).display !== 'none') {
                updateBootDiagnosticsUi();
                if (!rafId) {
                    frames = 0;
                    lastTime = performance.now();
                    rafId = requestAnimationFrame(tick);
                }
            }
        }, 120);
    });
}

/**
 * 消除/改写高开销 :has() 选择器（手机性能关键）
 * 实测：64MB 658 楼聊天页共 2.2 万 DOM 节点、300+ 条 :has() 规则时，任何一次样式改动
 * （例如键盘弹起写 --st-ns-ime-lift、输入框聚焦、聊天 padding 变化）都会触发整页样式重算，
 * 单次约 700ms~1s，导致键盘展开/收起卡顿数秒。
 * 这里只改写少数锚定在 body/#chat 等高层的 :has() 规则为 JS 维护的根标记等价选择器，
 * 不改动任何扩展/主题自身代码。
 */
function installHasSelectorOptimizer() {
    if (globalThis.__stNsHasOptInstalled) {
        try { globalThis.__stNsRefreshHasFlags?.(); } catch { /* ignore */ }
        return;
    }
    globalThis.__stNsHasOptInstalled = true;
    const patched = new WeakSet();
    const rewritePart = (part) => {
        const p = part.trim();
        if (!p.includes(':has(')) return p;
        if (p.includes('body:has(.drawer-content.maximized)') && p.includes('#top-settings-holder')) {
            return 'html[data-st-ns-css-drawer-maximized="1"] #top-settings-holder';
        }
        if (p.includes('body:has(.drawer-content.open)') && p.includes('#top-settings-holder')) {
            return 'html[data-st-ns-css-drawer-open="1"] #top-settings-holder';
        }
        if (p.includes('body:has(#character_popup.open)') && p.includes('#top-settings-holder')) {
            return 'html[data-st-ns-css-char-popup="1"] #top-settings-holder';
        }
        if (p.includes('#chat:not([data-show-hidden-reasoning="true"])') && p.includes(':has(.reasoning_edit_textarea)')) {
            return p
                .replace(/#chat:not\(\[data-show-hidden-reasoning="true"\]\):not\(:has\(\.reasoning_edit_textarea\)\)/, 'html:not([data-st-ns-reasoning-editing="1"]) #chat:not([data-show-hidden-reasoning="true"])');
        }
        return p;
    };
    const patchRule = (rule) => {
        try {
            if (!rule || typeof rule.selectorText !== 'string' || patched.has(rule)) return;
            const sel = rule.selectorText;
            if (!sel.includes(':has(')) return;
            const parts = sel.split(',');
            let changed = false;
            const nextParts = parts.map((part) => {
                const next = rewritePart(part);
                if (next !== part.trim()) changed = true;
                return next;
            });
            if (!changed) return;
            rule.selectorText = nextParts.join(', ');
            patched.add(rule);
        } catch { /* ignore */ }
    };
    const walk = (rules) => {
        if (!rules) return;
        for (const rule of Array.from(rules)) {
            try {
                if (rule.selectorText) patchRule(rule);
                if (rule.cssRules && rule.cssRules.length) walk(rule.cssRules);
            } catch { /* ignore */ }
        }
    };
    const runPatch = () => {
        for (const ss of Array.from(document.styleSheets)) {
            try { walk(ss.cssRules); } catch { /* cross-origin */ }
        }
    };
    const setRootAttr = (key, active) => {
        const root = document.documentElement;
        if (active) {
            if (!root.hasAttribute(key)) root.setAttribute(key, '1');
        } else if (root.hasAttribute(key)) {
            root.removeAttribute(key);
        }
    };
    const computeFlags = () => {
        try {
            let anyMax = false;
            let anyOpen = false;
            let topOpenPanel = false;
            document.querySelectorAll('.drawer-content').forEach((el) => {
                const cl = el.classList;
                if (cl.contains('maximized')) anyMax = true;
                if (cl.contains('open')) anyOpen = true;
                if (cl.contains('openDrawer') && !cl.contains('fillLeft') && !cl.contains('fillRight') && el.closest('#top-settings-holder')) topOpenPanel = true;
            });
            const cp = document.getElementById('character_popup');
            const cpOpen = Boolean(cp && cp.classList.contains('open'));
            setRootAttr('data-st-ns-css-drawer-maximized', anyMax && topOpenPanel);
            setRootAttr('data-st-ns-css-drawer-open', anyOpen && topOpenPanel);
            setRootAttr('data-st-ns-css-char-popup', cpOpen && topOpenPanel);
        } catch { /* ignore */ }
    };
    globalThis.__stNsRefreshHasFlags = computeFlags;
    const bindDaoyuan = () => {
        try {
            const orb = document.getElementById('daoyuan-feature-orb');
            setRootAttr('data-st-ns-daoyuan-hud-hidden', Boolean(orb && orb.getAttribute('aria-expanded') === 'false'));
        } catch { /* ignore */ }
    };
    // 只观察抽屉/角色弹窗/悬浮球自身的 class 变化（不观察整棵 body 子树，避免聊天渲染时高频触发）
    const classObs = new MutationObserver(() => { computeFlags(); bindDaoyuan(); });
    const bindTargets = () => {
        try {
            classObs.disconnect();
            document.querySelectorAll('.drawer-content').forEach((el) => classObs.observe(el, { attributes: true, attributeFilter: ['class'] }));
            const cp = document.getElementById('character_popup');
            if (cp) classObs.observe(cp, { attributes: true, attributeFilter: ['class'] });
            const orb = document.getElementById('daoyuan-feature-orb');
            if (orb) classObs.observe(orb, { attributes: true, attributeFilter: ['aria-expanded'] });
        } catch { /* ignore */ }
    };
    const bodyChildObs = new MutationObserver(() => { bindTargets(); computeFlags(); bindDaoyuan(); });
    const refreshAll = () => { runPatch(); computeFlags(); bindTargets(); bindDaoyuan(); };
    runPatch();
    computeFlags();
    bindTargets();
    bindDaoyuan();
    try { bodyChildObs.observe(document.body, { childList: true }); } catch { /* ignore */ }
    // 扩展样式表可能在稍后注入（动态 style/link）：延迟与 APP_READY 再扫一遍
    window.setTimeout(runPatch, 800);
    window.setTimeout(refreshAll, 3000);
    try {
        if (typeof eventSource !== 'undefined' && eventSource?.on && typeof event_types !== 'undefined') {
            eventSource.on(event_types.APP_READY, refreshAll);
        }
    } catch { /* ignore */ }
}

function installEventStagger() {
    if (globalThis.__stNsEventStaggerInstalled || !eventSource || typeof eventSource.emit !== 'function') return;
    globalThis.__stNsEventStaggerInstalled = true;

    const origEmit = eventSource.emit.bind(eventSource);
    const activeEventTokens = new Map();
    const yieldFrame = (extraMs = 0) => new Promise((resolve) => {
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            resolve();
        };
        const waitRaf = () => {
            // 页面切到后台（如手机切到 Termux / 锁屏）时 Android 浏览器会完全暂停 requestAnimationFrame，
            // 只等 rAF 会让 CHAT_CHANGED 监听链永久卡在 await 上（同步提示一直不消失、发送锁不解）；
            // 这里改为 rAF 与超时兜底赛跑：前台约一帧继续，后台最迟 300ms 继续。
            if (typeof requestAnimationFrame === 'function' && !document.hidden) {
                requestAnimationFrame(() => setTimeout(done, 0));
                setTimeout(done, 300);
            } else {
                setTimeout(done, 16);
            }
        };
        if (extraMs > 0) setTimeout(waitRaf, extraMs);
        else waitRaf();
    });

    // 前端助手 (JS-Slash-Runner) 的 better_message_to_load 会监听以下事件，并根据 power_user.chat_truncation
    // 删除 #chat 中多余的旧楼层。我们为了秒开把 chat_truncation 设为 2，若不加保护，每次发送/生成结束都会：
    // 1) 把 DOM 裁剪到只剩最后 2 条 → 页面高度骤减，视角跳到很上面、尾楼被推走；
    // 2) 被删楼层的 iframe runtime 仍留在前端助手 store 中，之后滚回去重加载时被判定“已渲染”而不再挂载 iframe，
    //    导致召回等 ```html 楼层变成原始代码块（半截前端代码）。
    // 因此在派发这些事件期间临时抬高 chat_truncation（让前端助手的裁剪成为 no-op），事件链结束后恢复。
    // 注意：绝不能把 MESSAGE_DELETED 加进来——前端助手在 MESSAGE_DELETED 时的 NN() 会用当前 chat_truncation
    // 计算“缺失楼层”并逐楼渲染：抬高到 1000000 会让它把 0..首楼 的几百个占位全部重新渲染成完整 .mes，
    // 64MB 聊天直接卡死并崩溃（删楼后视频停、页面空白、刷新消息仍在的根因）。
    const TRUNCATION_GUARD_EVENTS = new Set([
        event_types.USER_MESSAGE_RENDERED,
        event_types.CHARACTER_MESSAGE_RENDERED,
    ].filter(Boolean));

    eventSource.emit = async function stNsEmit(event, ...args) {
        const isInitEvent = settings.enabled && event === event_types.APP_INITIALIZED;
        const isHeavyChatEvent = settings.enabled
            && (event === event_types.CHAT_CHANGED || event === event_types.CHAT_LOADED);
        if (!isHeavyChatEvent && !isInitEvent) {
            if (settings.enabled && TRUNCATION_GUARD_EVENTS.has(event) && typeof this.events?.[event] === 'object') {
                const prevTrunc = power_user?.chat_truncation;
                let guarded = false;
                if (typeof prevTrunc === 'number' && prevTrunc > 0) {
                    try {
                        power_user.chat_truncation = 1000000;
                        guarded = true;
                    } catch { /* ignore */ }
                }
                try {
                    return await origEmit(event, ...args);
                } finally {
                    if (guarded) {
                        try { power_user.chat_truncation = prevTrunc; } catch { /* ignore */ }
                    }
                }
            }
            return origEmit(event, ...args);
        }
        if (typeof this.events?.[event] !== 'object') {
            return origEmit(event, ...args);
        }

        const eventToken = (activeEventTokens.get(event) || 0) + 1;
        activeEventTokens.set(event, eventToken);
        if (event === event_types.CHAT_CHANGED) {
            globalThis.__stNsChatSyncing = true;
            globalThis.__stNsChatSyncStartedAt = performance.now();
        }

        const listeners = this.events[event].slice();
        const emitStart = performance.now();
        let budgetStart = emitStart;
        const thresholdMs = isInitEvent ? 65 : 8;
        try {
            for (let i = 0; i < listeners.length; i++) {
                // 关键：即使期间有更新的同类事件触发，也必须把当前监听器链全部执行完，
                // 绝不可中途 return 丢弃后续监听器（否则前端助手 iframe 渲染/正则/数据库同步会被跳过，
                // 导致消息只显示原始 ```html 代码块，需切预设重载聊天才恢复）
                try {
                    await listeners[i].apply(this, args);
                } catch (err) {
                    console.error(err);
                    console.trace('Error in event listener');
                }
                const elapsed = performance.now() - budgetStart;
                const recentPointer = (performance.now() - (globalThis.__stNsLastPointerAt || 0)) < 650;
                const userBusy = !isInitEvent && (isUserScrolling() || isUserTyping() || recentPointer);
                if (i + 1 < listeners.length && (elapsed >= thresholdMs || userBusy)) {
                    if (isInitEvent) {
                        await new Promise((r) => setTimeout(r, 0));
                    } else if (userBusy && activeEventTokens.get(event) === eventToken) {
                        // 用户正在滑动/输入时仅做一次短暂让帧（上限 80ms），避免长时间拖住监听器链
                        // 造成前端助手/正则渲染延迟或消息长时间显示为原始代码
                        await yieldFrame(80);
                    } else {
                        await yieldFrame(16);
                    }
                    budgetStart = performance.now();
                }
            }

            if (isInitEvent) {
                globalThis.__stNsInitProfile = {
                    listenerCount: listeners.length,
                    totalMs: Math.round(performance.now() - emitStart),
                };
            }

            if (this.autoFireAfterEmit?.has(event)) {
                this.autoFireLastArgs.set(event, args);
            }
        } finally {
            if (event === event_types.CHAT_CHANGED && activeEventTokens.get(event) === eventToken) {
                globalThis.__stNsChatSyncing = false;
                try { globalThis.__stNsOnChatSyncSettled?.(); } catch { /* ignore */ }
            }
        }
    };
}

function applyLastChatPreviewEarly() {
    try {
        localStorage.setItem(DISABLE_EARLY_PREVIEW_LS_KEY, (settings.enabled && settings.autoRestoreLastChat) ? '0' : '1');
    } catch { /* ignore */ }
    if (!settings.enabled || !settings.autoRestoreLastChat) {
        delete document.documentElement.dataset.stNsBootPreview;
        document.querySelectorAll('#chat > .mes[data-st-ns-chat-preview="1"]').forEach((n) => n.remove());
        return;
    }
    if (globalThis.__stNsPreviewApplied || document.querySelector('#chat > .mes[data-st-ns-chat-preview="1"]')) {
        setTailSyncStatus('syncing', '⚡ 正在恢复上次聊天画面（后台加载扩展中）...');
        return;
    }
    if (typeof this_chid !== 'undefined' && characters?.[this_chid]?.chat) return;
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;

    let active = null;
    let domSnap = null;
    try {
        const rawActive = localStorage.getItem(LAST_ACTIVE_CHAT_KEY);
        const rawDom = localStorage.getItem(LAST_CHAT_DOM_KEY);
        if (rawActive && rawDom) {
            active = JSON.parse(rawActive);
            domSnap = JSON.parse(rawDom);
        }
    } catch { /* ignore */ }

    if (!active?.avatar || !active?.file || !domSnap?.html) return;
    if (domSnap.avatar !== active.avatar || domSnap.file !== active.file) return;

    try {
        const tpl = document.createElement('template');
        tpl.innerHTML = domSnap.html;
        tpl.content.querySelectorAll('script').forEach((s) => s.remove());
        const mesNodes = Array.from(tpl.content.children).filter((el) => el.classList?.contains('mes'));
        if (mesNodes.length === 0) return;

        // 隐藏欢迎页并注入上次聊天尾楼画面，直接跳过主页视觉等待
        chatEl.innerHTML = '';
        for (const node of mesNodes) {
            node.setAttribute('data-st-ns-chat-preview', '1');
            chatEl.appendChild(node);
        }
        chatEl.scrollTop = chatEl.scrollHeight;
        setTailSyncStatus('syncing', '⚡ 正在恢复上次聊天画面（后台加载扩展中）...');
        globalThis.__stNsPreviewApplied = true;
    } catch { /* ignore */ }
}

function installAutoRestoreLastChat() {
    if (globalThis.__stNsAutoRestoreInstalled) return;
    globalThis.__stNsAutoRestoreInstalled = true;

    let domSaveTimer = 0;
    const saveCurrentChatDomSnapshot = () => {
        if (!settings.enabled || !settings.autoRestoreLastChat) return;
        if (typeof this_chid === 'undefined' || !characters?.[this_chid]) return;
        const avatar = characters[this_chid].avatar;
        const file = characters[this_chid].chat;
        if (!avatar || !file) return;
        const chatEl = document.getElementById('chat');
        if (!chatEl) return;
        const realMes = Array.from(chatEl.querySelectorAll(':scope > .mes:not([data-st-ns-chat-preview="1"])'));
        if (realMes.length === 0) return;

        try {
            const pickHtml = (list, slimHeavy = false, trimText = false) => list.map((el) => {
                const clone = el.cloneNode(true);
                clone.querySelectorAll('script').forEach((s) => s.remove());
                if (slimHeavy) {
                    clone.querySelectorAll('style, iframe, canvas, video').forEach((n) => n.remove());
                    clone.querySelectorAll('img[src^="data:"]').forEach((img) => img.removeAttribute('src'));
                }
                if (trimText) {
                    const mt = clone.querySelector('.mes_text');
                    if (mt && mt.innerHTML.length > 32 * 1024) {
                        mt.textContent = (mt.textContent || '').slice(-4000);
                    }
                }
                return clone.outerHTML;
            }).join('');
            let html = pickHtml(realMes.slice(-2), false, false);
            if (html.length > 180 * 1024 && realMes.length >= 1) {
                html = pickHtml(realMes.slice(-1), false, false);
            }
            if (html.length > 180 * 1024 && realMes.length >= 1) {
                html = pickHtml(realMes.slice(-2), true, false);
            }
            if (html.length > 180 * 1024 && realMes.length >= 1) {
                html = pickHtml(realMes.slice(-1), true, false);
            }
            if (html.length > 180 * 1024 && realMes.length >= 1) {
                html = pickHtml(realMes.slice(-1), true, true);
            }
            if (html && html.length <= 260 * 1024) {
                localStorage.setItem(LAST_CHAT_DOM_KEY, JSON.stringify({
                    avatar,
                    file,
                    html,
                    updatedAt: Date.now(),
                }));
            }
        } catch { /* ignore */ }
    };

    const scheduleDomSnapshot = () => {
        clearTimeout(domSaveTimer);
        domSaveTimer = window.setTimeout(saveCurrentChatDomSnapshot, 1200);
    };

    const recordCurrentChat = (useKeepalive = false) => {
        if (!settings.enabled) return;
        if (selected_group) {
            const gFile = getCurrentChatId?.() || '';
            if (!gFile) return;
            const entry = { isGroup: true, groupId: String(selected_group), file: String(gFile), updatedAt: Date.now() };
            try {
                localStorage.setItem(LAST_ACTIVE_CHAT_KEY, JSON.stringify(entry));
            } catch { /* ignore */ }
            fetch('/api/plugins/st-native-smooth-server/last-active-chat', {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ groupId: String(selected_group), file: String(gFile) }),
                ...(useKeepalive ? { keepalive: true } : {}),
            }).catch(() => {});
            return;
        }
        if (typeof this_chid === 'undefined' || !characters?.[this_chid]) return;
        const avatar = characters[this_chid].avatar;
        const file = characters[this_chid].chat;
        if (!avatar || !file) return;
        const entry = { isGroup: false, avatar, file, updatedAt: Date.now() };
        try {
            localStorage.setItem(LAST_ACTIVE_CHAT_KEY, JSON.stringify(entry));
        } catch { /* ignore */ }
        fetch('/api/plugins/st-native-smooth-server/last-active-chat', {
            method: 'POST',
            headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar, file }),
            ...(useKeepalive ? { keepalive: true } : {}),
        }).catch(() => {});
        if (!useKeepalive) scheduleDomSnapshot();
    };

    eventSource.on(event_types.CHAT_CHANGED, () => recordCurrentChat(false));
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, scheduleDomSnapshot);
    eventSource.on(event_types.USER_MESSAGE_RENDERED, scheduleDomSnapshot);
    window.addEventListener('pagehide', () => {
        saveCurrentChatDomSnapshot();
        recordCurrentChat(true);
    }, { passive: true });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            saveCurrentChatDomSnapshot();
            recordCurrentChat(true);
        }
    }, { passive: true });

    eventSource.once(event_types.APP_READY, () => {
        if (!settings.enabled || !settings.autoRestoreLastChat) return;

        window.setTimeout(async () => {
            if (!settings.enabled || !settings.autoRestoreLastChat) return;

            let localSaved = null;
            try {
                const raw = localStorage.getItem(LAST_ACTIVE_CHAT_KEY);
                if (raw) localSaved = JSON.parse(raw);
            } catch { /* ignore */ }

            let serverSaved = null;
            try {
                const res = await fetch('/api/plugins/st-native-smooth-server/last-active-chat');
                if (res.ok) {
                    const data = await res.json();
                    if (data?.ok && data.entry?.file && (data.entry?.avatar || data.entry?.groupId)) {
                        serverSaved = data.entry;
                    }
                }
            } catch { /* ignore */ }

            const isValidEntry = (e) => Boolean(e?.file && (e?.avatar || e?.groupId));
            // 若服务端记录比本地更新（另一浏览器最后打开或关闭了别的聊天），以服务端最新记录为准
            const useServer = Boolean(
                isValidEntry(serverSaved) &&
                (!isValidEntry(localSaved) || (Number(serverSaved.updatedAt) || 0) > (Number(localSaved.updatedAt) || 0))
            );
            const target = useServer ? serverSaved : (isValidEntry(localSaved) ? localSaved : serverSaved);

            const curGroupId = selected_group ? String(selected_group) : '';
            const curAvatar = (!curGroupId && typeof this_chid !== 'undefined' && characters?.[this_chid]?.avatar) || '';
            const curFile = curGroupId
                ? (getCurrentChatId?.() || '')
                : ((!curGroupId && typeof this_chid !== 'undefined' && characters?.[this_chid]?.chat) || '');

            const isSameAsCurrent = target?.groupId
                ? (curGroupId === String(target.groupId) && curFile === target.file)
                : (!curGroupId && curAvatar === target?.avatar && curFile === target?.file);

            if (isValidEntry(target) && (!curFile || (useServer && !isSameAsCurrent))) {
                try {
                    localStorage.setItem(LAST_ACTIVE_CHAT_KEY, JSON.stringify(target));
                } catch { /* ignore */ }
                if (target.groupId) {
                    try {
                        await openGroupById(String(target.groupId));
                        return;
                    } catch (err) {
                        console.warn('[st-native-smooth] 自动恢复群聊失败:', err);
                    }
                } else if (target.avatar && Array.isArray(characters)) {
                    const chidIdx = characters.findIndex((c) => c?.avatar === target.avatar);
                    if (chidIdx !== -1) {
                        try {
                            await selectCharacterById(String(chidIdx), { switchMenu: false });
                            if (characters?.[chidIdx]?.chat !== target.file) {
                                await openCharacterChat(target.file);
                            }
                            return;
                        } catch (err) {
                            console.warn('[st-native-smooth] 自动恢复/同步聊天失败:', err);
                        }
                    }
                }
            }

            if ((curAvatar || curGroupId) && curFile) {
                recordCurrentChat(false);
            }
        }, 0);
    });
}

function installAnimatedBgOptimizer() {
    if (globalThis.__stNsBgOptInstalled) return;
    globalThis.__stNsBgOptInstalled = true;

    const bg1 = document.getElementById('bg1');
    if (!bg1) return;

    let appReadyAt = 0;
    let deferredToken = 0;
    let activeWebpUrl = '';
    let isSelfMutating = false;
    const posterMemCache = new Map();
    const decodeExtCache = new Map();
    const blurPreblurCache = new Map();
    let lastBlurSource = '';

    // v0.7 effectiveBg 启动快照（6.6.3）：syncBootLock / saveCurrentPosterFrame / captureCompanionPoster / restoreToNativeBg 共用
    const writeEffectiveBg = (patch = {}) => {
        try {
            const prevRaw = localStorage.getItem(EFFECTIVE_BG_LS_KEY);
            const prev = prevRaw ? JSON.parse(prevRaw) : {};
            const next = {
                mode: 'native',
                posterKey: '',
                posterPath: '',
                time: 0,
                posterRef: '',
                ...(prev && typeof prev === 'object' ? prev : {}),
                ...patch,
                enabled: settings.enabled !== false,
                updatedAt: Date.now(),
            };
            localStorage.setItem(EFFECTIVE_BG_LS_KEY, JSON.stringify(next));
        } catch { /* ignore */ }
    };
    const readEffectiveBg = () => {
        try {
            const raw = localStorage.getItem(EFFECTIVE_BG_LS_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch { return null; }
    };
    const resolveEffectiveBgMode = () => {
        if (!settings.enabled) return 'native';
        if (getActivePlaylistMode() !== 'none' && !playlistFallbackActive) return 'playlist';
        if (resolveCompanionVideoUrl()) return 'companion';
        return 'native';
    };

    eventSource.once(event_types.APP_READY, () => {
        appReadyAt = performance.now();
    });

    const normalizeBgKey = (url) => {
        if (!url) return '';
        let s = url.trim();
        try {
            if (/^https?:\/\//i.test(s)) s = new URL(s).pathname;
        } catch { /* ignore */ }
        s = s.split('?')[0].split('#')[0].replace(/^\/+/, '');
        try { s = decodeURIComponent(s); } catch { /* ignore */ }
        return s.toLowerCase();
    };

    const extractBgUrl = (bgImageVal) => {
        if (!bgImageVal || bgImageVal === 'none') return '';
        const m = String(bgImageVal).match(/url\(\s*(['"]?)([^'")]+)\1\s*\)/i);
        return m ? m[2] : '';
    };

    const isVideoBgUrl = (url) => {
        if (!url || url.startsWith('data:') || url.startsWith('blob:')) return false;
        const clean = url.split('?')[0].split('#')[0].toLowerCase();
        return clean.endsWith('.mp4') || clean.endsWith('.webm');
    };

    const isAnimatedWebpUrl = (url) => {
        if (!url || url.startsWith('data:') || url.startsWith('blob:')) return false;
        const clean = url.split('?')[0].split('#')[0].toLowerCase();
        return clean.endsWith('.webp') || (settings.mp4BgEnabled && isVideoBgUrl(url));
    };

    const getPosterSync = (url) => {
        const nk = normalizeBgKey(url);
        if (posterMemCache.has(nk)) return posterMemCache.get(nk);
        try {
            const raw = localStorage.getItem(BG_POSTER_LS_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (normalizeBgKey(parsed?.url) === nk && typeof parsed?.poster === 'string' && parsed.poster.startsWith('data:image/')) {
                posterMemCache.set(nk, parsed.poster);
                return parsed.poster;
            }
        } catch { /* ignore */ }
        return null;
    };

    const savePoster = async (url, posterDataUrl) => {
        if (!url || !posterDataUrl) return null;
        const nk = normalizeBgKey(url);
        posterMemCache.set(nk, posterDataUrl);
        idbSetTail(`__bg_poster_v1__::${nk}`, { url: nk, poster: posterDataUrl, updatedAt: Date.now() }).catch(() => {});
        try {
            const payload = JSON.stringify({ url: nk, poster: posterDataUrl });
            if (payload.length <= 240 * 1024) {
                localStorage.setItem(BG_POSTER_LS_KEY, payload);
            }
        } catch { /* ignore */ }

        // 优先持久化到服务端静态文件，生成极短 URL 写回酒馆配置
        try {
            const res = await fetch('/api/plugins/st-native-smooth-server/bg-poster', {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ key: nk, dataUrl: posterDataUrl }),
            });
            if (res.ok) {
                const json = await res.json();
                if (json?.ok && json.posterUrl) return json.posterUrl;
            }
        } catch { /* 服务端未更新时降级使用 dataUrl */ }
        return posterDataUrl;
    };

    const isPosterUrl = (url) => {
        if (!url) return false;
        return url.startsWith('data:image/') || url.includes('/api/plugins/st-native-smooth-server/bg-poster/');
    };

    // 将酒馆保存的默认背景设为首帧静态图，同时把真实 .webp 保存在插件配置中
    const persistStaticDefaultForWebp = (webpUrl, staticPosterUrl) => {
        if (!webpUrl || !staticPosterUrl || !settings.bgAnimatedDefer) return;
        let changed = false;
        if (settings.deferredAnimatedBgUrl !== webpUrl) {
            settings.deferredAnimatedBgUrl = webpUrl;
            changed = true;
        }
        const cssPoster = `url("${staticPosterUrl}")`;
        if (background_settings && background_settings.url !== cssPoster) {
            background_settings.url = cssPoster;
            changed = true;
        }
        if (changed) {
            saveSettingsDebounced();
        }
    };

    const captureVideoFrameAndCache = (url, alsoPersistStatic = false) => {
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        let done = false;
        const cleanup = () => {
            video.onloadeddata = null;
            video.onseeked = null;
            video.onerror = null;
            video.removeAttribute('src');
            video.load();
        };
        const grab = async () => {
            if (done) return;
            done = true;
            try {
                const w = video.videoWidth;
                const h = video.videoHeight;
                if (w && h) {
                    const maxSide = 1280;
                    const scale = Math.min(1, maxSide / Math.max(w, h));
                    const cw = Math.max(1, Math.round(w * scale));
                    const ch = Math.max(1, Math.round(h * scale));
                    const canvas = document.createElement('canvas');
                    canvas.width = cw;
                    canvas.height = ch;
                    const ctx = canvas.getContext('2d');
                    if (ctx) {
                        ctx.drawImage(video, 0, 0, cw, ch);
                        const poster = canvas.toDataURL('image/jpeg', 0.85);
                        if (poster && poster.startsWith('data:image/')) {
                            const staticUrl = await savePoster(url, poster);
                            if (alsoPersistStatic && staticUrl) {
                                persistStaticDefaultForWebp(url, staticUrl);
                            }
                        }
                    }
                }
            } catch { /* ignore */ }
            cleanup();
        };
        video.onloadeddata = () => {
            if (video.readyState >= 2) grab();
        };
        video.onerror = cleanup;
        video.src = url;
    };

    const captureFirstFrameAndCache = (url, alsoPersistStatic = false) => {
        if (isVideoBgUrl(url)) {
            captureVideoFrameAndCache(url, alsoPersistStatic);
            return;
        }
        const img = new Image();
        img.decoding = 'async';
        img.onload = async () => {
            try {
                const w = img.naturalWidth;
                const h = img.naturalHeight;
                if (!w || !h) return;
                const maxSide = 1280;
                const scale = Math.min(1, maxSide / Math.max(w, h));
                const cw = Math.max(1, Math.round(w * scale));
                const ch = Math.max(1, Math.round(h * scale));
                const canvas = document.createElement('canvas');
                canvas.width = cw;
                canvas.height = ch;
                const ctx = canvas.getContext('2d');
                if (!ctx) return;
                ctx.drawImage(img, 0, 0, cw, ch);
                const poster = canvas.toDataURL('image/jpeg', 0.85);
                if (poster && poster.startsWith('data:image/')) {
                    const staticUrl = await savePoster(url, poster);
                    if (alsoPersistStatic && staticUrl) {
                        persistStaticDefaultForWebp(url, staticUrl);
                    }
                }
            } catch { /* ignore */ }
        };
        img.src = url;
    };

    // P7：由“APP_READY 后固定 8 秒”改为“首屏聊天 settle 或空闲”触发（保留最短 1.5s 防抖）
    const isStartupBusy = () => {
        if (!appReadyAt) return true;
        const elapsed = performance.now() - appReadyAt;
        if (elapsed < 1500) return true;
        if (globalThis.__stNsChatSyncing) return true;
        if (typeof globalThis.__stNsPendingFullLoad === 'function' && globalThis.__stNsPendingFullLoad()) return true;
        if (globalThis.__stNsPreviewActive) return true;
        if (globalThis.__stNsChatSettled === false && elapsed < 6000) return true;
        return false;
    };

    let unlockAudioAttached = false;
    let bgVideoAudioUnlocked = false;
    const clearBlurFill = () => {
        const oldBlur = document.getElementById('st_ns_bg_blur_fill');
        if (oldBlur) oldBlur.remove();
    };

    // P2：将当前帧预模糊为 64px 小图再拉伸铺满，替代整屏 CSS blur(24px) 的高昂 GPU 合成成本
    const preblurSmallFrame = (src) => new Promise((resolve) => {
        if (!src) { resolve(''); return; }
        if (blurPreblurCache.has(src)) { resolve(blurPreblurCache.get(src)); return; }
        try {
            const img = new Image();
            img.decoding = 'async';
            img.onload = () => {
                try {
                    const w = 64;
                    const h = Math.max(1, Math.round(w * (img.naturalHeight || 1) / Math.max(1, img.naturalWidth || 1)));
                    const c = document.createElement('canvas');
                    c.width = w;
                    c.height = h;
                    const ctx = c.getContext('2d');
                    if (!ctx) { resolve(''); return; }
                    ctx.filter = 'blur(6px)';
                    ctx.drawImage(img, 0, 0, w, h);
                    const out = c.toDataURL('image/jpeg', 0.72);
                    if (blurPreblurCache.size > 6) blurPreblurCache.clear();
                    blurPreblurCache.set(src, out || '');
                    resolve(out || '');
                } catch { resolve(''); }
            };
            img.onerror = () => resolve('');
            img.src = src;
        } catch { resolve(''); }
    });

    const setBlurFill = (posterDataUrl) => {
        if (!posterDataUrl) {
            lastBlurSource = '';
            clearBlurFill();
            return;
        }
        let img = document.getElementById('st_ns_bg_blur_fill');
        if (!img) {
            img = document.createElement('img');
            img.id = 'st_ns_bg_blur_fill';
            img.className = 'st-ns-bg-blur-fill';
            img.alt = '';
            bg1.insertBefore(img, bg1.firstChild);
        }
        lastBlurSource = posterDataUrl;
        // P1：当前帧已就绪时直接复用，resize/重排不再抓帧或重设 src
        if (img.dataset.stNsBlurSource === posterDataUrl && img.getAttribute('src')) return;
        img.dataset.stNsBlurSource = posterDataUrl;
        preblurSmallFrame(posterDataUrl).then((small) => {
            if (!img.isConnected || lastBlurSource !== posterDataUrl) return;
            const targetSrc = small || posterDataUrl;
            if (img.getAttribute('src') !== targetSrc) img.setAttribute('src', targetSrc);
            img.classList.toggle('is-preblurred', !!small);
        });
    };

    const syncZeroBlurFlag = (mounted) => {
        try {
            if (!mounted) {
                delete document.documentElement.dataset.stNsZeroBlur;
                return;
            }
            const blurVal = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--blurStrength') || '0');
            if (!Number.isFinite(blurVal) || blurVal <= 0) {
                document.documentElement.dataset.stNsZeroBlur = '1';
            } else {
                delete document.documentElement.dataset.stNsZeroBlur;
            }
        } catch { /* ignore */ }
    };

    let nextPrewarmWatchTimer = 0;
    const clearNextPrewarmWatch = () => {
        if (nextPrewarmWatchTimer) {
            clearInterval(nextPrewarmWatchTimer);
            nextPrewarmWatchTimer = 0;
        }
    };

    const removeVideoNodeSafely = (el) => {
        if (!el) return;
        try {
            el.onended = null;
            el.onerror = null;
            el.onplaying = null;
            el.onpause = null;
            el.ontimeupdate = null;
            el.onprogress = null;
            el.ondurationchange = null;
            el.onloadedmetadata = null;
            el.onloadeddata = null;
            el.pause();
            el.removeAttribute('src');
            el.load();
        } catch { /* ignore */ }
        el.remove();
    };

    const unmountVideoPlayer = () => {
        clearBlurFill();
        syncZeroBlurFlag(false);
        clearNextPrewarmWatch();
        removeVideoNodeSafely(document.getElementById('st_ns_bg_video_next'));
        removeVideoNodeSafely(document.getElementById('st_ns_bg_video_old'));
        removeVideoNodeSafely(document.getElementById('st_ns_bg_video'));
    };

    const prewarmNextVideoElement = (nextVideoUrl, nextItem = null) => {
        if (!nextVideoUrl) return;
        // P3：生成中暂停预热，避免与当前视频抢占第二个硬解/带宽
        if (isStGenerationActive() && settings.pausePrefetchDuringGen !== false) return;
        let nextEl = document.getElementById('st_ns_bg_video_next');
        if (nextEl && nextEl.getAttribute('src') === nextVideoUrl) return;
        if (nextEl) removeVideoNodeSafely(nextEl);

        nextEl = document.createElement('video');
        nextEl.id = 'st_ns_bg_video_next';
        nextEl.className = 'st-ns-bg-video';
        nextEl.preload = 'auto';
        nextEl.muted = true;
        nextEl.playsInline = true;
        nextEl.setAttribute('playsinline', '');
        nextEl.setAttribute('webkit-playsinline', '');
        nextEl.style.opacity = '0';
        nextEl.style.pointerEvents = 'none';
        nextEl.style.zIndex = '0';

        const savedTime = nextItem?.path ? getSavedProgressForPath(nextItem.path) : 0;
        nextEl.addEventListener('loadedmetadata', () => {
            if (savedTime > 1 && Number.isFinite(nextEl.duration) && savedTime < nextEl.duration - 1.5) {
                try { nextEl.currentTime = savedTime; } catch { /* ignore */ }
            }
            // P3：loadedmetadata 不再 fit/抓帧，只在 loadeddata 做一次布局且不抓帧（模糊帧等切主后再设）
        }, { once: true });
        nextEl.addEventListener('loadeddata', () => {
            nextEl.dataset.stNsPrewarmReady = '1';
            if (nextEl.videoWidth > 0) applyVideoFitAndRotation(nextEl, '', { skipGrab: true });
            // 静音预解码第一帧画面后立刻暂停，切换时 0ms 直接接管出画
            try {
                const p = nextEl.play();
                if (p && typeof p.then === 'function') {
                    p.then(() => {
                        if (nextEl.id === 'st_ns_bg_video_next') nextEl.pause();
                    }).catch(() => {});
                }
            } catch { /* ignore */ }
        }, { once: true });

        nextEl.src = nextVideoUrl;
        bg1.appendChild(nextEl);
        try { nextEl.load(); } catch { /* ignore */ }
    };

    const mountVideoPlayer = (videoUrl, options = {}) => {
        const playlistMode = !!options.playlistMode;
        syncZeroBlurFlag(true);
        clearNextPrewarmWatch();
        removeVideoNodeSafely(document.getElementById('st_ns_bg_video_old'));
        const pre = document.getElementById('st_ns_bg_video_next');
        let video = document.getElementById('st_ns_bg_video');
        let swappedOld = null;

        const demoteOldVideo = (oldEl) => {
            if (!oldEl) return null;
            oldEl.id = 'st_ns_bg_video_old';
            oldEl.onended = null;
            oldEl.onerror = null;
            oldEl.onplaying = null;
            oldEl.onpause = null;
            oldEl.ontimeupdate = null;
            oldEl.onprogress = null;
            oldEl.ondurationchange = null;
            oldEl.onloadedmetadata = null;
            oldEl.onloadeddata = null;
            oldEl.onseeked = null;
            oldEl.muted = true;
            try { oldEl.pause(); } catch { /* ignore */ }
            oldEl.style.zIndex = '1';
            return oldEl;
        };

        if (pre && pre.getAttribute('src') === videoUrl) {
            if (video) {
                // 双缓冲交接：先让旧视频垫底保持最后一帧，待新视频首帧出画后再销毁旧视频，避免黑屏闪烁
                swappedOld = demoteOldVideo(video);
            }
            pre.id = 'st_ns_bg_video';
            pre.style.zIndex = '2';
            pre.style.pointerEvents = '';
            video = pre;
        } else {
            if (pre) removeVideoNodeSafely(pre);
            if (video && video.getAttribute('src') !== videoUrl) {
                // 手动切换或未命中预热时，同样保留旧视频最后一帧垫底，避免直接换 src 导致黑屏闪烁
                swappedOld = demoteOldVideo(video);
                video = null;
            }
            if (!video) {
                video = document.createElement('video');
                video.id = 'st_ns_bg_video';
                video.className = 'st-ns-bg-video';
                video.playsInline = true;
                video.setAttribute('playsinline', '');
                video.setAttribute('webkit-playsinline', '');
                if (swappedOld) {
                    video.style.opacity = '0';
                    video.style.zIndex = '2';
                }
                bg1.appendChild(video);
            }
        }

        video.loop = !playlistMode;
        video.onended = playlistMode && typeof options.onEnded === 'function' ? options.onEnded : null;
        video.onerror = playlistMode && typeof options.onError === 'function' ? options.onError : null;
        const wantSound = !!settings.mp4BgSound;
        video.volume = Math.max(0, Math.min(1, Number(settings.mp4BgVolume) ?? 0.5));
        video.muted = !wantSound;
        if (video.getAttribute('src') !== videoUrl) {
            video.src = videoUrl;
        }

        // 伴侣单视频模式（非播放列表）：同样严格绑定静止帧路径、文件名与时间节点，刷新时以静止帧记录为准
        if (!playlistMode && videoUrl) {
            const compKey = normalizeBgKey(videoUrl);
            const compName = (() => {
                try { return decodeURIComponent(String(videoUrl).split('?')[0].split('/').pop() || ''); } catch { return ''; }
            })();
            const readPosterCache = (lsKey) => {
                try {
                    const raw = localStorage.getItem(lsKey);
                    return raw ? JSON.parse(raw) : null;
                } catch {
                    return null;
                }
            };
            const writePosterCache = (lsKey, data) => {
                try {
                    localStorage.setItem(lsKey, JSON.stringify(data));
                } catch { /* ignore */ }
            };

            // V2：恢复时间取 max(compCache.time, 进度表, poster meta)，避免崩溃/后台被杀后进度回退到很早位置
            const progressSavedTime = getSavedProgressForPath(compKey);
            let compSavedTime = progressSavedTime;
            const compCache = readPosterCache(COMP_POSTER_CACHE_LS_KEY);
            let compMetaTime = 0;
            let compMetaUpdatedAt = 0;
            if (compCache?.path === compKey && Number.isFinite(compCache.time) && compCache.time >= 0) {
                compSavedTime = Math.max(compSavedTime, compCache.time);
            }
            try {
                const rawMeta = localStorage.getItem(VIDEO_RESUME_POSTER_META_LS_KEY);
                if (rawMeta) {
                    const meta = JSON.parse(rawMeta);
                    if (meta?.path === compKey && Number.isFinite(meta.time) && meta.time >= 0) {
                        compMetaTime = meta.time;
                        compMetaUpdatedAt = Number(meta.updatedAt) || 0;
                        compSavedTime = Math.max(compSavedTime, meta.time);
                    }
                }
            } catch { /* ignore */ }
            const compProgressNewerThanPoster = progressSavedTime > 3 && (
                !(compCache?.path === compKey && Number.isFinite(compCache.time)) || (progressSavedTime - compCache.time) > 3
            );

            let compRestored = !(compSavedTime > 1);
            let compLastPersistAt = 0;
            let compLastCaptureAt = 0;
            let compCaptureTimer = 0;
            const captureCompanionPoster = (opts = {}) => {
                if (!video.isConnected || video.readyState < 2 || getActivePlaylistMode() !== 'none') return;
                const nowTs = Date.now();
                if (!opts.force && nowTs - compLastCaptureAt < 1000) return;
                compLastCaptureAt = nowTs;
                const t = Math.max(0, Math.floor(video.currentTime || 0));
                const frame = grabFrameFromVideoElement(video, 480, false);
                if (!frame) return;
                const safePoster = frame.length <= 240 * 1024 ? frame : '';
                writePosterCache(COMP_POSTER_CACHE_LS_KEY, {
                    mode: 'companion',
                    path: compKey,
                    name: compName,
                    time: t,
                    poster: safePoster,
                    updatedAt: nowTs,
                });
                try {
                    localStorage.setItem(VIDEO_RESUME_POSTER_META_LS_KEY, JSON.stringify({
                        mode: 'companion',
                        path: compKey,
                        name: compName,
                        time: t,
                        updatedAt: nowTs,
                    }));
                    localStorage.setItem(VIDEO_RESUME_PATH_LS_KEY, compKey);
                    if (compName) localStorage.setItem(VIDEO_RESUME_NAME_LS_KEY, compName);
                    localStorage.setItem(VIDEO_RESUME_TIME_LS_KEY, String(t));
                    if (safePoster) {
                        syncBootLock(true, safePoster, compKey);
                    }
                } catch { /* ignore */ }
                setSavedProgressForPath(compKey, t, true);
                savePoster(compKey, frame).then((shortUrl) => {
                    if (typeof shortUrl === 'string' && shortUrl.startsWith('/api/')) {
                        writeEffectiveBg({ mode: 'companion', posterKey: compKey, posterPath: compKey, time: t, posterRef: shortUrl });
                        if (settings.videoResumePoster !== shortUrl) {
                            settings.videoResumePoster = shortUrl;
                            saveSettingsDebounced();
                        }
                    }
                }).catch(() => {});
                writeEffectiveBg({ mode: 'companion', posterKey: compKey, posterPath: compKey, time: t, posterRef: safePoster || frame });
            };
            const scheduleCompanionCapture = (delayMs = 900, force = false) => {
                clearTimeout(compCaptureTimer);
                compCaptureTimer = window.setTimeout(() => {
                    compCaptureTimer = 0;
                    captureCompanionPoster({ force });
                }, delayMs);
            };

            video.onloadedmetadata = () => {
                if (!compRestored && compSavedTime > 1 && Number.isFinite(video.duration) && compSavedTime < video.duration - 1) {
                    try { video.currentTime = compSavedTime; } catch { /* ignore */ }
                }
                compRestored = true;
            };
            video.ontimeupdate = () => {
                if (!compRestored || !Number.isFinite(video.duration) || video.duration <= 0) return;
                const now = Date.now();
                if (now - compLastPersistAt < 2500) return;
                compLastPersistAt = now;
                const t = Math.max(0, Math.floor(video.currentTime || 0));
                setSavedProgressForPath(compKey, t, false);
                try {
                    localStorage.setItem(VIDEO_RESUME_PATH_LS_KEY, compKey);
                    localStorage.setItem(VIDEO_RESUME_TIME_LS_KEY, String(t));
                } catch { /* ignore */ }
                // V2：播放中每 30s 兜底刷新一次静止帧，与播放列表对齐
                if (now - compLastCaptureAt >= 30000 && video.readyState >= 2 && !video.paused) {
                    scheduleCompanionCapture(60, true);
                }
            };
            video.onloadeddata = () => {
                scheduleCompanionCapture(compProgressNewerThanPoster ? 300 : 900, compProgressNewerThanPoster);
            };
            video.onplaying = () => {
                scheduleCompanionCapture(800, false);
            };
            video.onseeked = () => {
                scheduleCompanionCapture(400, false);
            };
            video.onpause = () => {
                scheduleCompanionCapture(80, true);
            };
            globalThis.__stNsActiveBeaconVideo = {
                mode: 'companion',
                path: compKey,
                sid: '',
                posterKey: compKey,
                getTime: () => (video && Number.isFinite(video.currentTime) ? video.currentTime : 0),
                captureOnHide: () => captureCompanionPoster({ force: true }),
            };
        } else if (!playlistMode) {
            video.onloadedmetadata = null;
            video.ontimeupdate = null;
            video.onloadeddata = null;
        }

        const finalizeSwap = () => {
            video.style.opacity = '';
            video.style.zIndex = '';
            if (swappedOld) {
                removeVideoNodeSafely(swappedOld);
                swappedOld = null;
            }
        };
        if (swappedOld) {
            let swappedDone = false;
            const safeFinalizeSwap = () => {
                if (swappedDone) return;
                swappedDone = true;
                finalizeSwap();
            };
            // 等待新视频真正进入 playing（首帧已上屏）再撤掉旧视频垫底，避免切换瞬间黑屏/卡顿断层
            video.addEventListener('playing', () => requestAnimationFrame(safeFinalizeSwap), { once: true });
            if (!video.paused && video.readyState >= 3) {
                requestAnimationFrame(safeFinalizeSwap);
            } else {
                // 若网络较慢，最多垫底 2.5s
                window.setTimeout(safeFinalizeSwap, 2500);
            }
        } else {
            video.style.opacity = '';
            video.style.zIndex = '';
        }

        const installBgVideoAudioUnlock = () => {
            if (unlockAudioAttached) return;
            unlockAudioAttached = true;
            const handler = (ev) => {
                try {
                    if (!settings.enabled || !settings.mp4BgSound) return;
                    const tgt = ev?.target;
                    if (tgt && typeof tgt.closest === 'function'
                        && tgt.closest('#st_ns_player_bar, .st-ns-player-bar, #st_ns_pl_pop, button, input, textarea, select, a, .menu_button, .st-ns-pb-btn')) return;
                    const v = document.getElementById('st_ns_bg_video');
                    if (!v) return;
                    const targetVol = Math.max(0, Math.min(1, Number(settings.mp4BgVolume) ?? 0.5));
                    if (Math.abs(v.volume - targetVol) > 0.001) v.volume = targetVol;
                    if (v.muted) v.muted = false;
                    if (v.paused && !v.ended) v.play().catch(() => {});
                    bgVideoAudioUnlocked = true;
                } catch { /* ignore */ }
            };
            // 手机端 pointerdown 早于“用户激活”生效，改为在抬手/点击/按键等已获得激活的时机恢复声音
            for (const evt of ['pointerup', 'touchend', 'click', 'keydown']) {
                document.addEventListener(evt, handler, { capture: true, passive: true });
            }
            globalThis.__stNsBgAudioUnlockHandler = handler;
        };
        video.play().catch(() => {
            // 浏览器阻止未交互前的有声自动播放时，先静音保证画面流畅播放，首次有效触摸/点击后自动恢复声音
            if (!bgVideoAudioUnlocked) {
                video.muted = true;
                video.play().catch(() => {});
            }
            if (wantSound) installBgVideoAudioUnlock();
        });
    };

    document.addEventListener('visibilitychange', () => {
        const v = document.getElementById('st_ns_bg_video');
        if (!v) return;
        if (document.hidden) {
            v.pause();
        } else {
            if (settings.enabled && settings.mp4BgSound) {
                const targetVol = Math.max(0, Math.min(1, Number(settings.mp4BgVolume) ?? 0.5));
                if (Math.abs(v.volume - targetVol) > 0.001) v.volume = targetVol;
                if (bgVideoAudioUnlocked) v.muted = false;
            }
            v.play().catch(() => {});
        }
    }, { passive: true });

    let playlistFallbackActive = false;
    const getActivePlaylistMode = () => {
        if (!settings.enabled) return 'none';
        if (settings.videoSourceMode === 'playlist') return 'playlist';
        if (settings.videoSourceMode === 'local') return 'local';
        if (settings.videoSourceMode === 'web') return 'web';
        if (settings.videoSourceMode === 'smb' || settings.smbBgEnabled) return 'smb';
        return 'none';
    };
    const getPlaylistPosterSync = () => {
        try {
            const activePath = localStorage.getItem(VIDEO_RESUME_PATH_LS_KEY) || settings.videoResumePath || '';
            const lsPoster = localStorage.getItem(PLAYLIST_POSTER_LS_KEY) || '';
            const lsPosterPath = localStorage.getItem(PLAYLIST_POSTER_PATH_LS_KEY) || '';
            if (lsPoster && (!activePath || lsPosterPath === activePath)) {
                return lsPoster;
            }
            if (settings.videoResumePoster && (!activePath || settings.videoResumePath === activePath)) {
                return settings.videoResumePoster;
            }
            return '';
        } catch {
            return settings.videoResumePoster || '';
        }
    };
    const syncBootLock = (active, poster = '', posterPath = '') => {
        try {
            localStorage.setItem(PLAYLIST_ACTIVE_LS_KEY, active ? '1' : '0');
            if (active) {
                document.documentElement.dataset.stNsPlaylistBoot = '1';
                document.documentElement.style.setProperty('--st-ns-playlist-poster', poster ? `url("${poster}")` : 'none');
                if (poster) {
                    const resolvedPath = posterPath || settings.videoResumePath || localStorage.getItem(VIDEO_RESUME_PATH_LS_KEY) || '';
                    localStorage.setItem(PLAYLIST_POSTER_LS_KEY, poster);
                    if (resolvedPath) {
                        localStorage.setItem(PLAYLIST_POSTER_PATH_LS_KEY, resolvedPath);
                    } else {
                        localStorage.removeItem(PLAYLIST_POSTER_PATH_LS_KEY);
                    }
                } else {
                    localStorage.removeItem(PLAYLIST_POSTER_LS_KEY);
                    localStorage.removeItem(PLAYLIST_POSTER_PATH_LS_KEY);
                }
                const effMode = resolveEffectiveBgMode();
                const resolvedPath = posterPath || settings.videoResumePath || localStorage.getItem(VIDEO_RESUME_PATH_LS_KEY) || '';
                writeEffectiveBg({
                    mode: effMode === 'native' && poster ? 'playlist' : effMode,
                    posterKey: resolvedPath,
                    posterPath: resolvedPath,
                    posterRef: poster || '',
                });
            } else {
                delete document.documentElement.dataset.stNsPlaylistBoot;
                document.documentElement.style.removeProperty('--st-ns-playlist-poster');
                localStorage.removeItem(PLAYLIST_POSTER_LS_KEY);
                localStorage.removeItem(PLAYLIST_POSTER_PATH_LS_KEY);
                writeEffectiveBg({ mode: 'native', posterKey: '', posterPath: '', posterRef: '', time: 0 });
            }
        } catch { /* ignore */ }
    };
    const applyPlaylistPosterToBg1 = () => {
        const poster = getPlaylistPosterSync();
        if (!poster) return;
        syncBootLock(true, poster);
        const desired = `url("${poster}")`;
        if (bg1.style.backgroundImage !== desired) {
            isSelfMutating = true;
            bg1.style.backgroundImage = desired;
            bg1.style.backgroundColor = '#000';
            globalThis.__stNsBgState = {
                mode: 'playlist-poster',
                url: settings.videoResumePath || '',
                appliedAt: Math.round(performance.now()),
            };
            window.setTimeout(() => { isSelfMutating = false; }, 0);
        }
    };

    const scheduleSwitchToRealWebp = (targetUrl, token) => {
        const trySwitch = () => {
            if (token !== deferredToken) return;
            if (getActivePlaylistMode() !== 'none' && !playlistFallbackActive) return;
            if (!settings.enabled || !settings.bgAnimatedDefer) return;
            if (isStartupBusy()) {
                window.setTimeout(trySwitch, 800);
                return;
            }
            const runSwitch = () => {
                if (token !== deferredToken) return;
                activeWebpUrl = targetUrl;
                if (isVideoBgUrl(targetUrl)) {
                    mountVideoPlayer(targetUrl);
                    globalThis.__stNsBgState = { mode: 'video', url: targetUrl, switchedAt: Math.round(performance.now()) };
                    return;
                }
                unmountVideoPlayer();
                isSelfMutating = true;
                bg1.style.backgroundImage = `url("${targetUrl}")`;
                globalThis.__stNsBgState = { mode: 'webp', url: targetUrl, switchedAt: Math.round(performance.now()) };
                window.setTimeout(() => { isSelfMutating = false; }, 0);
            };
            if (typeof requestIdleCallback === 'function') {
                requestIdleCallback(runSwitch, { timeout: 2500 });
            } else {
                window.setTimeout(runSwitch, 200);
            }
        };
        window.setTimeout(trySwitch, 600);
    };

    const getFallbackNativeBgCss = () => {
        if (settings.nativeBgUrl && !isVideoBgUrl(extractBgUrl(settings.nativeBgUrl))) {
            return settings.nativeBgUrl;
        }
        const cur = background_settings?.url || '';
        const curUrl = extractBgUrl(cur);
        if (cur && curUrl && !isVideoBgUrl(curUrl) && !isPosterUrl(curUrl)) {
            return cur;
        }
        const firstNativeCard = document.querySelector('#Backgrounds .bg_example:not([bgfile$=".mp4" i]):not([bgfile$=".webm" i])');
        const bgfile = firstNativeCard?.getAttribute('bgfile');
        if (bgfile) {
            const isCustom = firstNativeCard.getAttribute('custom') === 'true';
            return isCustom ? `url("${bgfile}")` : `url("backgrounds/${encodeURIComponent(bgfile)}")`;
        }
        return '';
    };

    const resolveCompanionVideoUrl = () => {
        if (!settings.enabled || !settings.mp4BgEnabled) return '';
        const raw = extractBgUrl(settings.companionBgUrl || '');
        if (raw && isVideoBgUrl(raw)) return raw;
        const curRaw = extractBgUrl(background_settings?.url || '');
        if (curRaw && isVideoBgUrl(curRaw) && !settings.nativeBgUrl) return curRaw;
        return '';
    };

    // 将页面背景彻底还原为酒馆选择的非伴侣原生背景（关闭总开关或无伴侣背景时调用）
    const restoreToNativeBg = () => {
        smbRunId++;
        clearPlaybackTimers();
        pendingNextPlaylistItem = null;
        activeCacheTarget = null;
        activeCacheProgress = 0;
        smbVideos = [];
        smbFailedPaths.clear();
        currentPlayingItem = null;
        syncBootLock(false);
        deferredToken++;
        activeWebpUrl = '';
        unmountVideoPlayer();
        bg1.style.backgroundColor = '';
        const nativeCss = getFallbackNativeBgCss();
        if (nativeCss) {
            if (background_settings && background_settings.url !== nativeCss) {
                background_settings.url = nativeCss;
            }
            isSelfMutating = true;
            bg1.style.backgroundImage = nativeCss;
            window.setTimeout(() => { isSelfMutating = false; }, 0);
        } else {
            isSelfMutating = true;
            bg1.style.backgroundImage = '';
            window.setTimeout(() => { isSelfMutating = false; }, 0);
        }
        globalThis.__stNsPlayerBar?.refresh?.();
    };
    globalThis.__stNsRestoreNativeBg = restoreToNativeBg;
    globalThis.__stNsApplyCompanionOrNativeBg = () => {
        if (!settings.enabled) {
            restoreToNativeBg();
            return;
        }
        if (getActivePlaylistMode() !== 'none' && !playlistFallbackActive) {
            try {
                const plCache = JSON.parse(localStorage.getItem(PL_POSTER_CACHE_LS_KEY) || 'null');
                const activePath = (() => { try { return localStorage.getItem(VIDEO_RESUME_PATH_LS_KEY) || settings.videoResumePath || ''; } catch { return settings.videoResumePath || ''; } })();
                if (plCache?.poster && (!activePath || !plCache.path || plCache.path === activePath)) {
                    syncBootLock(true, plCache.poster, plCache.path || activePath);
                }
            } catch { /* ignore */ }
            return;
        }
        const compUrl = resolveCompanionVideoUrl();
        if (compUrl) {
            const compKey = normalizeBgKey(compUrl);
            try {
                const compCache = JSON.parse(localStorage.getItem(COMP_POSTER_CACHE_LS_KEY) || 'null');
                if (compCache?.path === compKey && compCache.poster) {
                    syncBootLock(true, compCache.poster, compKey);
                    isSelfMutating = true;
                    bg1.style.backgroundImage = `url("${compCache.poster}")`;
                    bg1.style.backgroundColor = '#000';
                    window.setTimeout(() => { isSelfMutating = false; }, 0);
                }
            } catch { /* ignore */ }
            mountVideoPlayer(compUrl, { companionMode: true });
            return;
        }
        restoreToNativeBg();
    };

    // 若之前尚未记录原生背景，启动时从非视频的 background_settings.url 捕获一次
    if (!settings.nativeBgUrl && background_settings?.url) {
        const initRaw = extractBgUrl(background_settings.url);
        if (initRaw && !isVideoBgUrl(initRaw) && !isPosterUrl(initRaw)) {
            settings.nativeBgUrl = background_settings.url;
        }
    }

    const handleBg1Mutation = async () => {
        if (isSelfMutating) return;
        if (!settings.enabled) {
            unmountVideoPlayer();
            return;
        }
        if (getActivePlaylistMode() !== 'none' && !playlistFallbackActive) {
            deferredToken++;
            activeWebpUrl = '';
            // 仅当还没有播起文件夹视频时贴文件夹视频的静止帧，绝不显示酒馆原生视频静止帧
            if (!document.getElementById('st_ns_bg_video')) {
                applyPlaylistPosterToBg1();
            }
            return;
        }
        // 播放列表关闭后：优先降级到伴侣页签选中的视频
        const compUrl = resolveCompanionVideoUrl();
        if (compUrl) {
            if (activeWebpUrl !== compUrl || !document.getElementById('st_ns_bg_video')) {
                activeWebpUrl = compUrl;
                mountVideoPlayer(compUrl, { companionMode: true });
            }
            return;
        }
        const url = extractBgUrl(bg1.style.backgroundImage);
        if (!settings.bgAnimatedDefer && !(url && isMp4Url(url) && settings.mp4BgEnabled)) return;
        if (!url) {
            deferredToken++;
            activeWebpUrl = '';
            unmountVideoPlayer();
            return;
        }
        if (isPosterUrl(url)) {
            unmountVideoPlayer();
            // 酒馆默认加载了首帧静图：若记录有目标动图/视频，等主线程流畅后自动切回（保持默认配置仍为静图）
            const targetWebp = settings.deferredAnimatedBgUrl;
            if (targetWebp && isAnimatedWebpUrl(targetWebp) && activeWebpUrl !== targetWebp) {
                const token = ++deferredToken;
                globalThis.__stNsBgState = { mode: 'poster-default', url: targetWebp, appliedAt: Math.round(performance.now()) };
                scheduleSwitchToRealWebp(targetWebp, token);
            }
            return;
        }
        if (!isAnimatedWebpUrl(url)) {
            deferredToken++;
            activeWebpUrl = '';
            unmountVideoPlayer();
            if (settings.deferredAnimatedBgUrl) {
                settings.deferredAnimatedBgUrl = '';
                saveSettingsDebounced();
            }
            return;
        }

        // 若已经激活同一个动图/视频 URL，且视频标签仍在，才拦截重复赋值导致的帧重置闪烁
        if (activeWebpUrl === url && (!isMp4Url(url) || document.getElementById('st_ns_bg_video'))) return;

        const token = ++deferredToken;
        if (isStartupBusy()) {
            let poster = getPosterSync(url);
            if (!poster) {
                const idbCached = await idbGetTailFast(`__bg_poster_v1__::${normalizeBgKey(url)}`, 800);
                if (token !== deferredToken) return;
                poster = idbCached?.poster || null;
                if (poster) posterMemCache.set(normalizeBgKey(url), poster);
            }
            if (poster) {
                unmountVideoPlayer();
                isSelfMutating = true;
                bg1.style.backgroundImage = `url("${poster}")`;
                globalThis.__stNsBgState = { mode: 'poster', url, appliedAt: Math.round(performance.now()) };
                window.setTimeout(() => { isSelfMutating = false; }, 0);
                persistStaticDefaultForWebp(url, poster);
                scheduleSwitchToRealWebp(url, token);
                return;
            }
        }

        // 首次遇到且无缓存时，记录当前已激活的 URL 并在后台采集首帧并接管酒馆默认背景为首帧静图
        activeWebpUrl = url;
        if (isVideoBgUrl(url)) {
            mountVideoPlayer(url);
            globalThis.__stNsBgState = { mode: 'video-direct', url, appliedAt: Math.round(performance.now()) };
        } else {
            unmountVideoPlayer();
            globalThis.__stNsBgState = { mode: 'webp-direct', url, appliedAt: Math.round(performance.now()) };
        }
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(() => captureFirstFrameAndCache(url, true), { timeout: 4000 });
        } else {
            window.setTimeout(() => captureFirstFrameAndCache(url, true), 1500);
        }
    };

    // 同步拦截 jQuery.fn.css 对 #bg1 background-image 的赋值，确保在浏览器发出 300MB .webp 请求之前就替换为首帧静图
    if (typeof jQuery === 'function' && jQuery.fn && typeof jQuery.fn.css === 'function' && !jQuery.fn.css.__stNsBgPatched) {
        const origJqCss = jQuery.fn.css;
        const patchedCss = function (prop, val) {
            if (!isSelfMutating && settings.enabled && this?.[0]?.id === 'bg1') {
                const isBgProp = prop === 'background-image' || prop === 'backgroundImage';
                if (isBgProp && typeof val === 'string') {
                    if ((getActivePlaylistMode() !== 'none' && !playlistFallbackActive) || resolveCompanionVideoUrl()) {
                        const p = getPlaylistPosterSync();
                        if (p) {
                            globalThis.__stNsBgState = { mode: 'playlist-poster-sync', url: settings.videoResumePath || '', appliedAt: Math.round(performance.now()) };
                            return origJqCss.call(this, prop, `url("${p}")`);
                        }
                        if (document.getElementById('st_ns_bg_video')) return this;
                    }
                    if (settings.bgAnimatedDefer) {
                        const url = extractBgUrl(val);
                        if (url && isAnimatedWebpUrl(url)) {
                            if (activeWebpUrl === url) return this;
                            if (isStartupBusy()) {
                                const poster = getPosterSync(url);
                                if (poster) {
                                    const token = ++deferredToken;
                                    globalThis.__stNsBgState = { mode: 'poster-sync', url, appliedAt: Math.round(performance.now()) };
                                    scheduleSwitchToRealWebp(url, token);
                                    return origJqCss.call(this, prop, `url("${poster}")`);
                                }
                            }
                        }
                    }
                }
            }
            return origJqCss.apply(this, arguments);
        };
        patchedCss.__stNsBgPatched = true;
        jQuery.fn.css = patchedCss;
    }

    const mo = new MutationObserver(() => {
        handleBg1Mutation();
    });
    mo.observe(bg1, { attributes: true, attributeFilter: ['style'] });
    handleBg1Mutation();

    // 局域网 SMB 共享文件夹视频轮询播放器
    let smbRunId = 0;
    let smbVideos = [];
    let smbSessionId = '';
    let smbIndex = -1;
    let smbFailedPaths = new Set();
    let smbConsecutiveErrors = 0;
    let activeCacheTarget = null; // { type: 'smb'|'web'|'local', sid, path }
    let activeCacheProgress = 0;
    let activeCacheTimer = 0;
    let prebufferGateTimer = 0;
    let prebufferGateBypassed = false;
    let waitingNextCacheTimer = 0;
    let pendingNextPlaylistItem = null;
    const resolvedSessionCache = new Map();
    const slowItemIds = new Set();
    const serverSlowCountMap = new Map();
    const slowServerKeys = new Set();
    const SLOW_SERVER_THRESHOLD = 3;
    let randomQueueOrderKey = '';
    let randomPlayQueue = [];

    const getItemServerKey = (item, fallbackMode = '') => {
        const stType = item?.sourceType || fallbackMode || 'local';
        if (stType === 'web') {
            const raw = String(item?.webUrl || item?.path || settings.webUrl || '').trim();
            try { return new URL(raw).origin; } catch { return raw.slice(0, 64) || 'web'; }
        }
        if (stType === 'smb') {
            return `smb://${item?.smbUrl || settings.smbUrl || ''}:${Number(item?.smbPort) || Number(settings.smbPort) || 445}`;
        }
        return 'local';
    };

    const hasOtherAvailableServers = (items, excludeServerKey, fallbackMode = '') => {
        for (const it of (items || [])) {
            if (!it || unavailableItemIds.has(it.id) || it.invalid) continue;
            const sk = getItemServerKey(it, fallbackMode);
            if (sk !== excludeServerKey && !slowServerKeys.has(sk)) return true;
        }
        return false;
    };

    const syncRandomPlayQueue = (items, keyFn, signature) => {
        const keys = (items || []).map(keyFn).filter(Boolean);
        const keySet = new Set(keys);
        const needRebuild = randomQueueOrderKey !== signature
            || randomPlayQueue.length !== keys.length
            || randomPlayQueue.some((k) => !keySet.has(k));
        if (!needRebuild) return randomPlayQueue;
        const arr = [...keys];
        for (let i = arr.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }
        randomQueueOrderKey = signature;
        randomPlayQueue = arr;
        return randomPlayQueue;
    };

    const pickUpcomingItems = (items, keyFn, currentKey, signature, count = 2, fallbackMode = '') => {
        if (!Array.isArray(items) || items.length <= 1) return [];
        const byKey = new Map();
        for (const it of items) {
            const k = keyFn(it);
            if (k) byKey.set(k, it);
        }
        const ordered = [];
        if (settings.smbOrder === 'random') {
            const q = syncRandomPlayQueue(items, keyFn, signature);
            const curPos = q.indexOf(currentKey);
            const base = curPos >= 0 ? curPos : 0;
            for (let off = 1; off < q.length && ordered.length < count; off++) {
                const it = byKey.get(q[(base + off) % q.length]);
                if (!it) continue;
                const sk = getItemServerKey(it, fallbackMode);
                if (it.invalid || unavailableItemIds.has(it.id) || slowItemIds.has(keyFn(it))) continue;
                if (slowServerKeys.has(sk) && hasOtherAvailableServers(items, sk, fallbackMode)) continue;
                ordered.push(it);
            }
        } else {
            const curIdx = items.findIndex((it) => keyFn(it) === currentKey);
            const base = curIdx >= 0 ? curIdx : 0;
            for (let off = 1; off < items.length && ordered.length < count; off++) {
                const it = items[(base + off) % items.length];
                if (!it) continue;
                const sk = getItemServerKey(it, fallbackMode);
                if (it.invalid || unavailableItemIds.has(it.id) || slowItemIds.has(keyFn(it))) continue;
                if (slowServerKeys.has(sk) && hasOtherAvailableServers(items, sk, fallbackMode)) continue;
                ordered.push(it);
            }
        }
        return ordered;
    };

    const abortServerCache = (type, sid, targetPath) => {
        if (!type || type === 'local' || !sid || !targetPath) return;
        const body = type === 'web' ? { type, sid, u: targetPath } : { type, sid, p: targetPath };
        fetch('/api/plugins/st-native-smooth-server/abort-cache', {
            method: 'POST',
            headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        }).catch(() => {});
    };

    let prefetchScheduleTimer = 0;
    let onCurrentCacheFinished = null;
    const clearPlaybackTimers = () => {
        if (activeCacheTimer) { clearInterval(activeCacheTimer); activeCacheTimer = 0; }
        if (prebufferGateTimer) { clearInterval(prebufferGateTimer); prebufferGateTimer = 0; }
        if (waitingNextCacheTimer) { clearInterval(waitingNextCacheTimer); waitingNextCacheTimer = 0; }
        if (prefetchScheduleTimer) { clearTimeout(prefetchScheduleTimer); prefetchScheduleTimer = 0; }
        onCurrentCacheFinished = null;
        prebufferGateBypassed = false;
    };

    const queryCacheStatus = async (type, sid, targetPath) => {
        if (!type || type === 'local' || !sid || !targetPath) {
            return { ok: true, status: 'cached', progress: 1, downloadedBytes: 0, totalSize: 0, speedBps: 0 };
        }
        try {
            const body = type === 'web' ? { type, sid, u: targetPath } : { type, sid, p: targetPath };
            const res = await fetch('/api/plugins/st-native-smooth-server/cache-status', {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            return await res.json().catch(() => ({ ok: false, status: 'none', progress: 0 }));
        } catch {
            return { ok: false, status: 'none', progress: 0 };
        }
    };

    const queryBatchCachedPaths = async (items) => {
        if (!Array.isArray(items) || items.length === 0) return new Set();
        try {
            const res = await fetch('/api/plugins/st-native-smooth-server/cache-status', {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify({ items }),
            });
            const data = await res.json().catch(() => ({}));
            return new Set(Array.isArray(data?.cachedPaths) ? data.cachedPaths : []);
        } catch {
            return new Set();
        }
    };

    const setSmbStatus = (text) => {
        const el = document.getElementById('st_ns_smb_status');
        if (el) el.textContent = text;
    };

    // P8：按扩展名缓存硬件解码探测结果，避免 addToPlaylist 逐项创建 <video> 探测
    const canHardwareDecodeExt = (ext) => {
        const key = String(ext || '').toLowerCase();
        if (decodeExtCache.has(key)) return decodeExtCache.get(key);
        const probe = document.createElement('video');
        const mimeMap = {
            '.mp4': 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
            '.m4v': 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
            '.webm': 'video/webm; codecs="vp9, opus"',
            '.mov': 'video/quicktime',
        };
        const mime = mimeMap[key];
        let result = false;
        if (mime) {
            const basic = mime.split(';')[0];
            result = Boolean(probe.canPlayType(mime) || probe.canPlayType(basic));
        }
        decodeExtCache.set(key, result);
        return result;
    };

    // P5：复用单个离屏 canvas；skipDark 先缩到 8×8 小画布再采样，避免整帧同步 GPU 回读
    let grabCanvas = null;
    let grabCtx = null;
    let darkProbeCanvas = null;
    let darkProbeCtx = null;
    const grabFrameFromVideoElement = (video, maxSide = 720, skipDark = false, quality = 0.82) => {
        try {
            const w = video.videoWidth;
            const h = video.videoHeight;
            if (!w || !h) return null;
            const scale = Math.min(1, maxSide / Math.max(w, h));
            const cw = Math.max(1, Math.round(w * scale));
            const ch = Math.max(1, Math.round(h * scale));
            if (!grabCanvas) {
                grabCanvas = document.createElement('canvas');
                grabCtx = grabCanvas.getContext('2d');
            }
            if (!grabCtx) return null;
            if (grabCanvas.width !== cw) grabCanvas.width = cw;
            if (grabCanvas.height !== ch) grabCanvas.height = ch;
            grabCtx.drawImage(video, 0, 0, cw, ch);
            if (skipDark) {
                if (!darkProbeCanvas) {
                    darkProbeCanvas = document.createElement('canvas');
                    darkProbeCanvas.width = 8;
                    darkProbeCanvas.height = 8;
                    darkProbeCtx = darkProbeCanvas.getContext('2d', { willReadFrequently: true });
                }
                if (darkProbeCtx) {
                    darkProbeCtx.drawImage(grabCanvas, 0, 0, 8, 8);
                    const probe = darkProbeCtx.getImageData(0, 0, 8, 8).data;
                    let sum = 0;
                    const px = Math.max(1, probe.length / 4);
                    for (let i = 0; i < probe.length; i += 4) {
                        sum += (probe[i] + probe[i + 1] + probe[i + 2]) / 3;
                    }
                    if (sum / px < 10) return null;
                }
            }
            const dataUrl = grabCanvas.toDataURL('image/jpeg', quality);
            return dataUrl && dataUrl.startsWith('data:image/') ? dataUrl : null;
        } catch {
            return null;
        }
    };

    const applyVideoFitAndRotation = (video, cachedPoster = '', options = {}) => {
        if (!video) return 'ok';
        const vw = video.videoWidth || 0;
        const vh = video.videoHeight || 0;
        const bgW = bg1.clientWidth || window.innerWidth;
        const bgH = bg1.clientHeight || window.innerHeight;
        const videoIsLandscape = vw > 0 && vh > 0 && vw > vh;
        const screenIsLandscape = bgW > bgH;

        if (settings.videoSkipLandscape && videoIsLandscape) {
            return 'skip';
        }

        // 竖屏模式：哪条边长哪条作竖边，哪条短作横边（视频与屏幕长边方向不一致时旋转 90°）
        const shouldRotate = Boolean(settings.videoRotateLandscape && vw > 0 && vh > 0 && (videoIsLandscape !== screenIsLandscape));

        if (shouldRotate) {
            video.classList.add('is-rotated');
            video.style.width = `${bgH}px`;
            video.style.height = `${bgW}px`;
        } else {
            video.classList.remove('is-rotated');
            video.style.width = '';
            video.style.height = '';
        }

        const fitMode = settings.videoFitMode || 'blur_fill';
        if (fitMode === 'cover') {
            video.classList.remove('is-contain');
            clearBlurFill();
            return 'ok';
        }

        // 不区分横竖向：contain 保证完整不裁切，哪边铺不满就模糊填充或黑边
        video.classList.add('is-contain');
        if (fitMode === 'blur_fill') {
            const existingBlur = document.getElementById('st_ns_bg_blur_fill');
            if (cachedPoster) {
                setBlurFill(cachedPoster);
            } else if (existingBlur && existingBlur.getAttribute('src')) {
                // P1：已有当前帧模糊填充图时直接复用，不再抓帧
            } else if (!options.skipGrab) {
                const frame = grabFrameFromVideoElement(video, 640);
                if (frame) setBlurFill(frame);
            }
            const blurImg = document.getElementById('st_ns_bg_blur_fill');
            if (blurImg) {
                if (shouldRotate) {
                    blurImg.classList.add('is-rotated');
                    blurImg.style.width = `${bgH}px`;
                    blurImg.style.height = `${bgW}px`;
                } else {
                    blurImg.classList.remove('is-rotated');
                    blurImg.style.width = '';
                    blurImg.style.height = '';
                }
            }
        } else {
            clearBlurFill();
        }
        return 'ok';
    };

    // P1：resize 防抖 150ms，并复用当前模糊帧（lastBlurSource），不重新抓帧
    let resizeFitTimer = 0;
    window.addEventListener('resize', () => {
        clearTimeout(resizeFitTimer);
        resizeFitTimer = window.setTimeout(() => {
            resizeFitTimer = 0;
            const vEl = document.getElementById('st_ns_bg_video');
            if (vEl && vEl.videoWidth > 0) {
                applyVideoFitAndRotation(vEl, lastBlurSource || '');
            }
        }, 150);
    }, { passive: true });

    let currentPlayingItem = null;
    const failedCredKeys = new Set();
    const failedFolderKeys = new Set();
    const failedFallbackFolders = new Set();
    const unavailableItemIds = new Set();

    const getCredKey = (cfg) => `${cfg?.smbUrl || ''}|${Number(cfg?.smbPort) || 445}|${cfg?.smbUser || ''}|${cfg?.smbPass || ''}`;
    const extractFolderInfo = (fullPath) => {
        const clean = String(fullPath || '').replace(/\\/g, '/');
        const idx = clean.lastIndexOf('/');
        const folderPath = idx > 0 ? clean.slice(0, idx) : '/';
        const folderName = folderPath === '/' ? '' : folderPath.slice(folderPath.lastIndexOf('/') + 1);
        return { folderPath, folderName };
    };
    const buildPlaylistEntry = (rawVideo, sourceType) => {
        const { folderPath, folderName } = extractFolderInfo(rawVideo.path);
        const entry = {
            id: `${sourceType}::${sourceType === 'smb' ? `${settings.smbUrl}|` : ''}${rawVideo.path}`,
            sourceType,
            name: rawVideo.name,
            path: rawVideo.path,
            size: Number(rawVideo.size) || 0,
            ext: rawVideo.ext || '.mp4',
            folderPath,
            folderName,
        };
        if (sourceType === 'smb') {
            entry.smbUrl = settings.smbUrl || '';
            entry.smbPort = Number(settings.smbPort) || 445;
            entry.smbDomain = settings.smbDomain || '';
            entry.smbUser = settings.smbUser || '';
            entry.smbPass = settings.smbPass || '';
        } else if (sourceType === 'web') {
            entry.webUrl = rawVideo.path || settings.webUrl || '';
            entry.webUser = settings.webUser || '';
            entry.webPass = settings.webPass || '';
            entry.webProtocol = settings.webProtocol || 'auto';
        }
        return entry;
    };

    const addToPlaylist = (rawVideos, sourceType) => {
        const activePl = getActivePlaylistObj();
        const existing = new Set(activePl.items.map((x) => x.id));
        let added = 0;
        for (const v of (rawVideos || [])) {
            if (!v?.path || !v?.name) continue;
            if (!canHardwareDecodeExt(v.ext || '.mp4')) continue;
            const entry = buildPlaylistEntry(v, sourceType);
            if (existing.has(entry.id)) continue;
            existing.add(entry.id);
            activePl.items.push(entry);
            added++;
        }
        if (added > 0) {
            saveSettingsDebounced();
            globalThis.__stNsRefreshPlaylistManager?.();
            globalThis.__stNsPlayerBar?.refresh?.();
        }
        return added;
    };

    const bindActiveVideoEvents = (runId, item, mode, cacheTarget = null) => {
        const vEl = document.getElementById('st_ns_bg_video');
        if (!vEl) return;
        clearPlaybackTimers();
        activeCacheTarget = cacheTarget;
        activeCacheProgress = mode === 'local' || (settings.smbCacheMode || 'preload') === 'off' ? 1 : 0;

        const switchedVideo = settings.videoResumePath !== item.path;
        let hasCapturedCurrentPoster = false;
        // V4：海报 key 追加文件身份（size/mtime，可取得时），同名文件被替换后旧海报不再命中
        const itemIdentity = item.size > 0 ? `${item.size}${item.mtime ? `:${item.mtime}` : ''}` : '';
        const currentPosterResumeKey = itemIdentity ? `playlist::${mode}::${item.path}::${itemIdentity}` : `playlist::${mode}::${item.path}`;
        let savedTime = getSavedProgressForPath(item.path);
        // 刷新恢复时严格以静止帧记录的绑定路径和时间节点为准，确保静止帧画面与播放文件/进度 100% 一致
        try {
            const rawMeta = localStorage.getItem(VIDEO_RESUME_POSTER_META_LS_KEY);
            if (rawMeta) {
                const meta = JSON.parse(rawMeta);
                if (meta?.path === item.path && Number.isFinite(meta.time) && meta.time >= 0) {
                    savedTime = meta.time;
                }
            }
        } catch { /* ignore */ }
        const hasSavedTime = savedTime > 1;
        let restoredResumeTime = !hasSavedTime;
        settings.videoResumePath = item.path;
        settings.videoResumeName = item.name || '';
        settings.videoResumeTime = hasSavedTime ? Math.floor(savedTime) : 0;
        try {
            localStorage.setItem(VIDEO_RESUME_PATH_LS_KEY, item.path);
            if (settings.videoResumeName) localStorage.setItem(VIDEO_RESUME_NAME_LS_KEY, settings.videoResumeName);
            localStorage.setItem(VIDEO_RESUME_TIME_LS_KEY, String(settings.videoResumeTime));
        } catch { /* ignore */ }
        if (switchedVideo) {
            const cachedOwnPoster = getPosterSync(currentPosterResumeKey);
            if (cachedOwnPoster) {
                if (cachedOwnPoster.startsWith('/api/')) settings.videoResumePoster = cachedOwnPoster;
                syncBootLock(true, cachedOwnPoster, item.path);
            }
        }

        globalThis.__stNsActiveBeaconVideo = {
            mode,
            path: item.path,
            sid: cacheTarget?.sid || '',
            posterKey: currentPosterResumeKey,
            getTime: () => (vEl && Number.isFinite(vEl.currentTime) ? vEl.currentTime : 0),
            captureOnHide: () => {
                try { persistCurrentTime(true); } catch { /* ignore */ }
                if (vEl && vEl.readyState >= 2) {
                    const frame = grabFrameFromVideoElement(vEl, 480, false);
                    if (frame) {
                        saveCurrentPosterFrame(frame, null, { persistSettings: true });
                    }
                }
            },
        };
        let lastTimePersistAt = 0;
        const persistCurrentTime = (force = false) => {
            if (!restoredResumeTime || !vEl || !Number.isFinite(vEl.duration) || vEl.duration <= 0) return;
            const now = Date.now();
            if (!force && now - lastTimePersistAt < 2000) return;
            lastTimePersistAt = now;
            const t = Math.max(0, Math.floor(vEl.currentTime || 0));
            settings.videoResumeTime = t;
            setSavedProgressForPath(item.path, t, force);
            try {
                localStorage.setItem(VIDEO_RESUME_PATH_LS_KEY, item.path);
                localStorage.setItem(VIDEO_RESUME_TIME_LS_KEY, String(t));
            } catch { /* ignore */ }
            if (force) saveSettingsDebounced();
        };

        let posterCaptureTimer = 0;
        const scheduleBackgroundPosterCapture = (skipDark = false, delayMs = 1100, persistSettings = false) => {
            clearTimeout(posterCaptureTimer);
            posterCaptureTimer = window.setTimeout(() => {
                if (runId !== smbRunId || getActivePlaylistMode() === 'none') return;
                const runCapture = () => {
                    if (runId !== smbRunId || getActivePlaylistMode() === 'none') return;
                    const frame = grabFrameFromVideoElement(vEl, 480, skipDark)
                        || (skipDark ? grabFrameFromVideoElement(vEl, 480, false) : null);
                    if (frame) {
                        saveCurrentPosterFrame(frame, null, { persistSettings });
                    } else if (settings.videoResumePath !== item.path) {
                        settings.videoResumePath = item.path;
                        saveSettingsDebounced();
                    }
                };
                if (typeof requestIdleCallback === 'function') {
                    requestIdleCallback(runCapture, { timeout: 1500 });
                } else {
                    runCapture();
                }
            }, delayMs);
        };

        let lastPosterCaptureAt = 0;
        vEl.onplaying = () => {
            smbConsecutiveErrors = 0;
            if (item.invalid) {
                delete item.invalid;
                saveSettingsDebounced();
                globalThis.__stNsRefreshPlaylistManager?.();
            }
            unavailableItemIds.delete(item.id);
            globalThis.__stNsPlayerBar?.refresh?.();
            const now = Date.now();
            if (!hasCapturedCurrentPoster || now - lastPosterCaptureAt > 1500) {
                lastPosterCaptureAt = now;
                scheduleBackgroundPosterCapture(!hasCapturedCurrentPoster, 350);
            }
        };
        vEl.onseeked = () => {
            if (runId !== smbRunId) return;
            const now = Date.now();
            if (now - lastPosterCaptureAt < 1000) return;
            lastPosterCaptureAt = now;
            scheduleBackgroundPosterCapture(false, 250);
        };
        vEl.onpause = () => {
            persistCurrentTime(true);
            globalThis.__stNsPlayerBar?.refresh?.();
            // P4：暂停/隐藏/跳转稳定后补抓一帧并落盘设置（V7 减少 saveSettingsDebounced 次数）
            if (vEl.readyState >= 2 && Date.now() - lastPosterCaptureAt > 1000) {
                lastPosterCaptureAt = Date.now();
                scheduleBackgroundPosterCapture(false, 80, true);
            }
        };
        vEl.ontimeupdate = () => {
            persistCurrentTime(false);
            globalThis.__stNsPlayerBar?.updateProgress?.();
            // 超低频（每 60s）兜底更新静止帧，兼顾省电；离开瞬间会再同步补抓当前帧
            const now = Date.now();
            if (now - lastPosterCaptureAt > 60000 && vEl.readyState >= 2 && !vEl.paused) {
                lastPosterCaptureAt = now;
                scheduleBackgroundPosterCapture(false, 50);
            }
        };
        vEl.onprogress = () => globalThis.__stNsPlayerBar?.updateProgress?.();
        vEl.ondurationchange = () => globalThis.__stNsPlayerBar?.updateProgress?.();

        if (cacheTarget && cacheTarget.type !== 'local' && (settings.smbCacheMode || 'preload') !== 'off') {
            let slowStreakSec = 0;
            let slowAborted = false;
            const itemKey = item.id || item.path;
            const serverKey = getItemServerKey(item, mode);
            const pollCache = async () => {
                if (runId !== smbRunId || slowAborted) { clearPlaybackTimers(); return; }
                const st = await queryCacheStatus(cacheTarget.type, cacheTarget.sid, cacheTarget.path);
                if (runId !== smbRunId || slowAborted) return;
                if (st?.ok) {
                    activeCacheProgress = st.status === 'cached' ? 1 : Math.max(activeCacheProgress, Number(st.progress) || 0);
                    globalThis.__stNsPlayerBar?.updateProgress?.();
                    if (st.status === 'cached' || st.status === 'partial' || st.status === 'error') {
                        if (activeCacheTimer) { clearInterval(activeCacheTimer); activeCacheTimer = 0; }
                        if ((st.status === 'cached' || st.status === 'partial') && typeof onCurrentCacheFinished === 'function') {
                            const cb = onCurrentCacheFinished;
                            onCurrentCacheFinished = null;
                            cb();
                        }
                        return;
                    }
                    if (st.status === 'downloading') {
                        const slowThresholdKBps = Math.max(0, Number(settings.videoSlowThresholdKBps ?? 100));
                        const slowLimitSec = Math.max(2, Math.min(60, Number(settings.videoSlowDurationSec ?? 5)));
                        if (slowThresholdKBps <= 0) {
                            slowStreakSec = 0;
                            return;
                        }
                        const elapsed = Number(st.elapsedSec) || 0;
                        const speedBps = Number(st.speedBps) || 0;
                        const totalSize = Number(st.totalSize) || 0;
                        const dur = Number(vEl?.duration) || 0;
                        const bitrateBps = dur > 0 && totalSize > 0 ? totalSize / dur : 0;
                        const thresholdBps = slowThresholdKBps * 1024;
                        const isTooSlow = elapsed >= 4 && (
                            (speedBps > 0 && speedBps < thresholdBps)
                            || (elapsed >= Math.max(5, slowLimitSec) && Number(st.downloadedBytes || 0) < 64 * 1024)
                            || (bitrateBps > 0 && speedBps > 0 && speedBps < Math.max(thresholdBps, 250 * 1024) && speedBps < bitrateBps * 0.25)
                        );
                        slowStreakSec = isTooSlow ? (slowStreakSec + 1) : 0;
                        if (slowStreakSec >= slowLimitSec) {
                            slowAborted = true;
                            clearPlaybackTimers();
                            abortServerCache(cacheTarget.type, cacheTarget.sid, cacheTarget.path);
                            slowItemIds.add(itemKey);
                            const nextCount = (serverSlowCountMap.get(serverKey) || 0) + 1;
                            serverSlowCountMap.set(serverKey, nextCount);

                            const activeMode = getActivePlaylistMode();
                            const pool = activeMode === 'playlist'
                                ? getActivePlaylistObj().items
                                : smbVideos.map((v) => ({ ...v, sourceType: activeMode, id: v.path }));
                            const canAvoidServer = hasOtherAvailableServers(pool, serverKey, activeMode);
                            if (nextCount >= SLOW_SERVER_THRESHOLD) {
                                slowServerKeys.add(serverKey);
                                if (canAvoidServer) {
                                    globalThis.__stNsPlayerBar?.toast?.(`服务器速度过慢 (${nextCount}次)，已自动跳过该服务器`, 'warn');
                                }
                            } else if (pool.length > 1) {
                                globalThis.__stNsPlayerBar?.toast?.('当前视频缓存过慢，已放弃并切换下一个', 'warn');
                            }
                            if (pool.length > 1) {
                                setSmbStatus(`缓存过慢已放弃: ${item.name}`);
                                playNextOrPrev(1, runId, false);
                            }
                        }
                    }
                }
            };
            pollCache();
            activeCacheTimer = window.setInterval(pollCache, 1000);
        }

        // 方案二：自适应预缓冲门限（码率 > 实时网速时先蓄水再起播，防止播放中途卡顿）
        let gateChecked = false;
        const runPrebufferGate = async () => {
            if (!restoredResumeTime && Number.isFinite(vEl.duration) && vEl.duration > 0) {
                restoredResumeTime = true;
                if (savedTime > 1 && savedTime < vEl.duration - 1.5 && Math.abs((vEl.currentTime || 0) - savedTime) > 1.0) {
                    try {
                        vEl.currentTime = savedTime;
                        globalThis.__stNsPlayerBar?.updateProgress?.();
                    } catch { /* ignore */ }
                }
            }
            if (gateChecked || prebufferGateBypassed || runId !== smbRunId) return;
            gateChecked = true;
            if (!cacheTarget || cacheTarget.type === 'local' || (settings.smbCacheMode || 'preload') === 'off') return;
            const dur = Number(vEl.duration);
            if (!Number.isFinite(dur) || dur <= 0) return;

            const st = await queryCacheStatus(cacheTarget.type, cacheTarget.sid, cacheTarget.path);
            if (runId !== smbRunId || prebufferGateBypassed || !st?.ok) return;
            if (st.status === 'cached' || st.status === 'partial') {
                activeCacheProgress = st.status === 'cached' ? 1 : (Number(st.progress) || 0);
                globalThis.__stNsPlayerBar?.updateProgress?.();
                return;
            }
            const totalSize = Number(st.totalSize) || 0;
            const speedBps = Number(st.speedBps) || 0;
            const downloadedBytes = Number(st.downloadedBytes) || 0;
            if (totalSize <= 0 || speedBps < 10 * 1024 || downloadedBytes < 128 * 1024) return;

            const bitrateBps = totalSize / dur;
            if (speedBps >= bitrateBps * 1.15) return;

            const reqRatio = Math.min(0.92, Math.max(0.15, 1 - (speedBps / bitrateBps) * 0.85));
            if ((Number(st.progress) || 0) >= reqRatio) return;

            vEl.pause();
            const updateGateStatus = (prog) => {
                const pct = Math.round((prog || 0) * 100);
                const reqPct = Math.round(reqRatio * 100);
                setSmbStatus(`预缓冲 ${pct}% / ${reqPct}% (${(bitrateBps / 1048576).toFixed(1)}M>${(speedBps / 1048576).toFixed(1)}M): ${item.name}`);
            };
            updateGateStatus(st.progress);

            if (prebufferGateTimer) clearInterval(prebufferGateTimer);
            prebufferGateTimer = window.setInterval(async () => {
                if (runId !== smbRunId || prebufferGateBypassed) {
                    clearInterval(prebufferGateTimer);
                    prebufferGateTimer = 0;
                    if (runId === smbRunId && prebufferGateBypassed) vEl.play().catch(() => {});
                    return;
                }
                const curSt = await queryCacheStatus(cacheTarget.type, cacheTarget.sid, cacheTarget.path);
                if (runId !== smbRunId) return;
                const prog = curSt?.status === 'cached' ? 1 : (Number(curSt?.progress) || 0);
                activeCacheProgress = Math.max(activeCacheProgress, prog);
                globalThis.__stNsPlayerBar?.updateProgress?.();
                updateGateStatus(prog);
                if (prog >= reqRatio || curSt?.status === 'cached' || curSt?.status === 'error') {
                    clearInterval(prebufferGateTimer);
                    prebufferGateTimer = 0;
                    setSmbStatus(`播放: ${item.name}`);
                    vEl.play().catch(() => {});
                }
            }, 600);
        };
        vEl.onloadedmetadata = runPrebufferGate;
        if (vEl.readyState >= 1) {
            runPrebufferGate();
        }

        // V3：对同一帧 dataURL 降采样/降质量重编码（不重新 drawImage 视频）
        const shrinkFrameForLs = (dataUrl) => new Promise((resolve) => {
            try {
                const img = new Image();
                img.decoding = 'async';
                img.onload = () => {
                    try {
                        const maxSide = 320;
                        const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
                        const cw = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
                        const ch = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
                        const c = document.createElement('canvas');
                        c.width = cw;
                        c.height = ch;
                        const ctx = c.getContext('2d');
                        if (!ctx) { resolve(''); return; }
                        ctx.drawImage(img, 0, 0, cw, ch);
                        resolve(c.toDataURL('image/jpeg', 0.6));
                    } catch { resolve(''); }
                };
                img.onerror = () => resolve('');
                img.src = dataUrl;
            } catch { resolve(''); }
        });

        const saveCurrentPosterFrame = (frameUrl, capturedTime = null, options = {}) => {
            if (!frameUrl || runId !== smbRunId || getActivePlaylistMode() === 'none') return;
            hasCapturedCurrentPoster = true;
            const frameTime = Number.isFinite(capturedTime)
                ? Math.max(0, Math.floor(capturedTime))
                : (vEl && Number.isFinite(vEl.currentTime) ? Math.max(0, Math.floor(vEl.currentTime)) : 0);
            try {
                localStorage.setItem(VIDEO_RESUME_POSTER_META_LS_KEY, JSON.stringify({
                    mode: 'playlist',
                    path: item.path,
                    name: item.name || '',
                    time: frameTime,
                    updatedAt: Date.now(),
                }));
            } catch { /* ignore */ }

            // V7：LS 只存轻量 poster（超限降采样），base64 不写入 settings
            const applyLsPoster = (lsPoster) => {
                if (!lsPoster || lsPoster.length > 240 * 1024) return;
                syncBootLock(true, lsPoster, item.path);
                try {
                    localStorage.setItem(PL_POSTER_CACHE_LS_KEY, JSON.stringify({
                        mode: 'playlist',
                        path: item.path,
                        name: item.name || '',
                        time: frameTime,
                        poster: lsPoster,
                        updatedAt: Date.now(),
                    }));
                } catch { /* ignore */ }
                writeEffectiveBg({
                    mode: 'playlist',
                    posterKey: currentPosterResumeKey,
                    posterPath: item.path,
                    time: frameTime,
                    posterRef: lsPoster,
                });
            };
            if (frameUrl.length <= 240 * 1024) {
                applyLsPoster(frameUrl);
            } else {
                // V3：只抓一次帧；超限时对同一帧降采样/降质量重编码，不重新 drawImage 视频
                shrinkFrameForLs(frameUrl).then((small) => {
                    if (runId !== smbRunId || getActivePlaylistMode() === 'none') return;
                    if (small) applyLsPoster(small);
                }).catch(() => {});
            }

            savePoster(currentPosterResumeKey, frameUrl).then((shortUrl) => {
                if (runId !== smbRunId || getActivePlaylistMode() === 'none') return;
                const isShortUrl = typeof shortUrl === 'string' && shortUrl.startsWith('/api/');
                const finalPoster = isShortUrl ? shortUrl : '';
                const prevPoster = settings.videoResumePoster || '';
                const switched = settings.videoResumePath !== item.path;
                settings.videoResumePath = item.path;
                if (finalPoster && prevPoster !== finalPoster) {
                    settings.videoResumePoster = finalPoster;
                } else if (!isShortUrl && prevPoster.startsWith('data:')) {
                    // V7：清理历史遗留的 base64 配置，避免 settings.json 膨胀
                    settings.videoResumePoster = '';
                }
                const posterChanged = (settings.videoResumePoster || '') !== prevPoster;
                if (posterChanged || switched) {
                    if (options.persistSettings || switched) saveSettingsDebounced();
                }
                if (finalPoster) {
                    writeEffectiveBg({
                        mode: 'playlist',
                        posterKey: currentPosterResumeKey,
                        posterPath: item.path,
                        time: frameTime,
                        posterRef: finalPoster,
                    });
                    // P6：只在服务端 URL 返回后设置一次 #bg1 背景；视频节点挂载中时跳过（视频本身在出画）
                    if (!document.getElementById('st_ns_bg_video')) {
                        isSelfMutating = true;
                        bg1.style.backgroundImage = `url("${finalPoster}")`;
                        window.setTimeout(() => { isSelfMutating = false; }, 0);
                    }
                }
            }).catch(() => {});
        };

        let handledLoaded = false;
        const handleLoaded = () => {
            if (handledLoaded || runId !== smbRunId) return;
            handledLoaded = true;
            const layoutResult = applyVideoFitAndRotation(vEl, getPosterSync(currentPosterResumeKey) || '');
            if (layoutResult === 'skip') {
                smbFailedPaths.add(item.path);
                setSmbStatus(`跳过横向视频: ${item.name}`);
                window.setTimeout(() => playNextOrPrev(1, runId), 100);
                return;
            }
            // 后台空闲时再抓静止帧，不阻塞当前视频切换与播放进程
            scheduleBackgroundPosterCapture(true, 450);
        };

        vEl.onloadeddata = handleLoaded;
        if (vEl.readyState >= 2) {
            handleLoaded();
        }
    };

    const markItemInvalid = (item, permanent = false) => {
        if (!item) return;
        if (item.id) unavailableItemIds.add(item.id);
        // 仅明确永久失效（如本地授权句柄丢失且无路径）才持久化 invalid；网络/SMB/临时离线绝不永久标红列表
        if (permanent && !item.invalid) {
            item.invalid = true;
            saveSettingsDebounced();
        }
        globalThis.__stNsRefreshPlaylistManager?.();
        globalThis.__stNsPlayerBar?.refresh?.();
    };

    const resolveAndPlayPlaylistEntry = async (runId, item) => {
        if (runId !== smbRunId || !item) return false;
        if (item.sourceType === 'gallery_blob' || item.sourceType === 'fs_handle') {
            let blobUrl = galleryBlobUrlMap.get(item.id) || '';
            if (!blobUrl && item.sourceType === 'fs_handle') {
                const handle = await loadFsHandle(item.id);
                if (handle) {
                    try {
                        let perm = await handle.queryPermission?.({ mode: 'read' });
                        if (perm !== 'granted') perm = await handle.requestPermission?.({ mode: 'read' });
                        if (perm === 'granted') {
                            const file = await handle.getFile();
                            blobUrl = URL.createObjectURL(file);
                            galleryBlobUrlMap.set(item.id, blobUrl);
                        }
                    } catch { /* ignore */ }
                }
            }
            if (runId !== smbRunId) return false;
            if (!blobUrl) {
                markItemInvalid(item, true);
                return false;
            }
            unavailableItemIds.delete(item.id);
            currentPlayingItem = item;
            setSmbStatus(`播放列表: ${item.name}`);
            globalThis.__stNsBgState = { mode: 'playlist-gallery', url: item.name, switchedAt: Math.round(performance.now()) };
            mountVideoPlayer(blobUrl, {
                playlistMode: true,
                item,
                resumeTime: getSavedProgressForPath(item.path),
            });
            bindActiveVideoEvents(runId, item, item.sourceType, null);
            globalThis.__stNsPlayerBar?.refresh?.();
            return true;
        }
        if (item.sourceType === 'web') {
            try {
                let data = null;
                const cachedSess = resolvedSessionCache.get(item.id);
                if (cachedSess && cachedSess.type === 'web' && cachedSess.sid && cachedSess.path) {
                    data = { ok: true, sessionId: cachedSess.sid, url: cachedSess.path };
                } else {
                    const res = await fetch('/api/plugins/st-native-smooth-server/web-resolve', {
                        method: 'POST',
                        headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            url: item.webUrl || item.path,
                            username: item.webUser || settings.webUser || '',
                            password: item.webPass || settings.webPass || '',
                            protocol: item.webProtocol || settings.webProtocol || 'auto',
                        }),
                    });
                    data = await res.json().catch(() => ({}));
                }
                if (runId !== smbRunId) return false;
                if (data?.ok && data.sessionId && data.url) {
                    const streamUrl = `/api/plugins/st-native-smooth-server/web-stream?sid=${encodeURIComponent(data.sessionId)}&u=${encodeURIComponent(data.url)}`;
                    unavailableItemIds.delete(item.id);
                    currentPlayingItem = item;
                    setSmbStatus(`网络列表: ${item.name}`);
                    globalThis.__stNsBgState = { mode: 'playlist-web', url: data.url, switchedAt: Math.round(performance.now()) };
                    if ((settings.smbCacheMode || 'preload') !== 'off') {
                        fetch('/api/plugins/st-native-smooth-server/web-prefetch', {
                            method: 'POST',
                            headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                            body: JSON.stringify({ sid: data.sessionId, u: data.url, priority: 'current' }),
                        }).catch(() => {});
                    }
                    mountVideoPlayer(streamUrl, {
                        playlistMode: true,
                        onEnded: () => { smbConsecutiveErrors = 0; playNextOrPrev(1, runId, true); },
                        onError: () => {
                            if (runId !== smbRunId) return;
                            resolvedSessionCache.delete(item.id);
                            markItemInvalid(item);
                            window.setTimeout(() => playNextOrPrev(1, runId), 180);
                        },
                    });
                    const cacheTarget = { type: 'web', sid: data.sessionId, path: data.url };
                    resolvedSessionCache.set(item.id, cacheTarget);
                    bindActiveVideoEvents(runId, item, 'web', cacheTarget);
                    if ((settings.smbCacheMode || 'preload') === 'preload') {
                        onCurrentCacheFinished = () => schedulePlaylistNextPrefetch(runId);
                    } else {
                        schedulePlaylistNextPrefetch(runId);
                    }
                    globalThis.__stNsPlayerBar?.refresh?.();
                    return true;
                }
                markItemInvalid(item);
                return false;
            } catch {
                markItemInvalid(item);
                return false;
            }
        }

        if (item.sourceType === 'local') {
            const folderKey = `local::${item.folderPath}`;
            if (failedFolderKeys.has(folderKey)) {
                markItemInvalid(item);
                return false;
            }
            try {
                let data = null;
                const cachedSess = resolvedSessionCache.get(item.id);
                if (cachedSess && cachedSess.type === 'local' && cachedSess.sid && cachedSess.path) {
                    data = { ok: true, sessionId: cachedSess.sid, path: cachedSess.path };
                } else {
                    const res = await fetch('/api/plugins/st-native-smooth-server/local-check', {
                        method: 'POST',
                        headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                        body: JSON.stringify({ filePath: item.path }),
                    });
                    data = await res.json().catch(() => ({}));
                }
                if (runId !== smbRunId) return false;
                if (data?.ok && data.sessionId) {
                    const streamUrl = `/api/plugins/st-native-smooth-server/local-stream?sid=${encodeURIComponent(data.sessionId)}&p=${encodeURIComponent(data.path)}`;
                    unavailableItemIds.delete(item.id);
                    currentPlayingItem = item;
                    setSmbStatus(`播放列表: ${item.name}`);
                    globalThis.__stNsBgState = { mode: 'playlist-local', url: data.path, switchedAt: Math.round(performance.now()) };
                    mountVideoPlayer(streamUrl, {
                        playlistMode: true,
                        onEnded: () => { smbConsecutiveErrors = 0; playNextOrPrev(1, runId, true); },
                        onError: () => {
                            if (runId !== smbRunId) return;
                            resolvedSessionCache.delete(item.id);
                            markItemInvalid(item);
                            window.setTimeout(() => playNextOrPrev(1, runId), 180);
                        },
                    });
                    const cacheTarget = { type: 'local', sid: data.sessionId, path: data.path };
                    resolvedSessionCache.set(item.id, cacheTarget);
                    bindActiveVideoEvents(runId, item, 'local', cacheTarget);
                    schedulePlaylistNextPrefetch(runId);
                    globalThis.__stNsPlayerBar?.refresh?.();
                    return true;
                }
                failedFolderKeys.add(folderKey);
                markItemInvalid(item);
                return false;
            } catch {
                markItemInvalid(item);
                return false;
            }
        }

        // SMB 两级匹配 + 熔断跳过（绝不删除列表项）
        const credKey = getCredKey(item);
        const folderKey = `${credKey}::${item.folderPath}`;
        const skipPrimary = failedCredKeys.has(credKey) || failedFolderKeys.has(folderKey);
        const hasFallback = Boolean(String(settings.smbUrl || '').trim());
        const fbCredKey = getCredKey({ smbUrl: settings.smbUrl, smbPort: settings.smbPort, smbUser: settings.smbUser, smbPass: settings.smbPass });
        const fbFolderKey = `${fbCredKey}::${item.folderName || ''}`;

        if (skipPrimary && (!hasFallback || failedFallbackFolders.has(fbFolderKey) || failedCredKeys.has(fbCredKey))) {
            markItemInvalid(item);
            return false;
        }

        try {
            let data = null;
            const cachedSess = resolvedSessionCache.get(item.id);
            if (cachedSess && cachedSess.type === 'smb' && cachedSess.sid && cachedSess.path) {
                data = { ok: true, sessionId: cachedSess.sid, path: cachedSess.path, matchedBy: 'cached' };
            } else {
                const res = await fetch('/api/plugins/st-native-smooth-server/smb-resolve', {
                    method: 'POST',
                    headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        skipPrimaryCred: skipPrimary,
                        primary: {
                            smbUrl: item.smbUrl,
                            port: item.smbPort || 445,
                            domain: item.smbDomain || '',
                            username: item.smbUser || '',
                            password: item.smbPass || '',
                            path: item.path,
                            folderName: item.folderName || '',
                            name: item.name,
                        },
                        fallback: hasFallback ? {
                            smbUrl: settings.smbUrl,
                            port: Number(settings.smbPort) || 445,
                            domain: settings.smbDomain || '',
                            username: settings.smbUser || '',
                            password: settings.smbPass || '',
                        } : null,
                    }),
                });
                data = await res.json().catch(() => ({}));
            }
            if (runId !== smbRunId) return false;
            if (data?.primaryCredFailed) failedCredKeys.add(credKey);
            if (data?.primaryFolderMissing) failedFolderKeys.add(folderKey);
            if (data?.fallbackFolderMissing) failedFallbackFolders.add(fbFolderKey);
            if (data?.fallbackCredFailed && hasFallback) failedCredKeys.add(fbCredKey);

            if (data?.ok && data.sessionId && data.path) {
                const streamUrl = `/api/plugins/st-native-smooth-server/smb-stream?sid=${encodeURIComponent(data.sessionId)}&p=${encodeURIComponent(data.path)}`;
                unavailableItemIds.delete(item.id);
                currentPlayingItem = item;
                const tag = data.matchedBy === 'fallback_folder' ? '同名目录匹配' : '直连';
                setSmbStatus(`列表(${tag}): ${item.name}`);
                globalThis.__stNsBgState = { mode: 'playlist-smb', url: data.path, switchedAt: Math.round(performance.now()) };
                if ((settings.smbCacheMode || 'preload') !== 'off') {
                    triggerSmbPrefetch(data.sessionId, data.path, 'current');
                }
                mountVideoPlayer(streamUrl, {
                    playlistMode: true,
                    onEnded: () => { smbConsecutiveErrors = 0; playNextOrPrev(1, runId, true); },
                    onError: () => {
                        if (runId !== smbRunId) return;
                        resolvedSessionCache.delete(item.id);
                        markItemInvalid(item);
                        smbConsecutiveErrors++;
                        if (smbConsecutiveErrors >= 5) {
                            setSmbStatus('播放列表连续解码失败，已暂停');
                            return;
                        }
                        window.setTimeout(() => playNextOrPrev(1, runId), 180);
                    },
                });
                const cacheTarget = { type: 'smb', sid: data.sessionId, path: data.path };
                resolvedSessionCache.set(item.id, cacheTarget);
                bindActiveVideoEvents(runId, item, 'smb', cacheTarget);
                if ((settings.smbCacheMode || 'preload') === 'preload') {
                    onCurrentCacheFinished = () => schedulePlaylistNextPrefetch(runId);
                } else {
                    schedulePlaylistNextPrefetch(runId);
                }
                globalThis.__stNsPlayerBar?.refresh?.();
                return true;
            }
            markItemInvalid(item);
            return false;
        } catch {
            markItemInvalid(item);
            return false;
        }
    };

    const triggerSmbPrefetch = (sid, relPath, priority = 'normal') => {
        const cacheMode = settings.smbCacheMode || 'preload';
        if (cacheMode === 'off' || !sid || !relPath) return;
        fetch('/api/plugins/st-native-smooth-server/smb-prefetch', {
            method: 'POST',
            headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ sid, p: relPath, priority }),
        }).catch(() => {});
    };

    const resolvePlaylistItemForPrefetch = async (item) => {
        if (!item) return null;
        if (resolvedSessionCache.has(item.id)) return resolvedSessionCache.get(item.id);
        try {
            if (item.sourceType === 'local') {
                const res = await fetch('/api/plugins/st-native-smooth-server/local-check', {
                    method: 'POST',
                    headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ filePath: item.path }),
                });
                const data = await res.json().catch(() => ({}));
                if (data?.ok && data.sessionId) {
                    const info = { type: 'local', sid: data.sessionId, path: data.path };
                    resolvedSessionCache.set(item.id, info);
                    return info;
                }
            } else if (item.sourceType === 'web') {
                const res = await fetch('/api/plugins/st-native-smooth-server/web-resolve', {
                    method: 'POST',
                    headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        url: item.webUrl || item.path,
                        username: item.webUser || settings.webUser || '',
                        password: item.webPass || settings.webPass || '',
                        protocol: item.webProtocol || settings.webProtocol || 'auto',
                    }),
                });
                const data = await res.json().catch(() => ({}));
                if (data?.ok && data.sessionId && data.url) {
                    const info = { type: 'web', sid: data.sessionId, path: data.url };
                    resolvedSessionCache.set(item.id, info);
                    return info;
                }
            } else if (item.sourceType === 'smb') {
                const hasFallback = Boolean(String(settings.smbUrl || '').trim());
                const res = await fetch('/api/plugins/st-native-smooth-server/smb-resolve', {
                    method: 'POST',
                    headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        primary: {
                            smbUrl: item.smbUrl,
                            port: item.smbPort || 445,
                            domain: item.smbDomain || '',
                            username: item.smbUser || '',
                            password: item.smbPass || '',
                            path: item.path,
                            folderName: item.folderName || '',
                            name: item.name,
                        },
                        fallback: hasFallback ? {
                            smbUrl: settings.smbUrl,
                            port: Number(settings.smbPort) || 445,
                            domain: settings.smbDomain || '',
                            username: settings.smbUser || '',
                            password: settings.smbPass || '',
                        } : null,
                    }),
                });
                const data = await res.json().catch(() => ({}));
                if (data?.ok && data.sessionId && data.path) {
                    const info = { type: 'smb', sid: data.sessionId, path: data.path };
                    resolvedSessionCache.set(item.id, info);
                    return info;
                }
            }
        } catch { /* ignore */ }
        return null;
    };

    const pickNextPlaylistCandidate = (list) => {
        if (!Array.isArray(list) || list.length <= 1) return null;
        if (settings.smbOrder === 'random') {
            const avail = list.filter((x, i) => i !== smbIndex && !unavailableItemIds.has(x.id));
            if (avail.length > 0) return avail[Math.floor(Math.random() * avail.length)];
        }
        for (let off = 1; off < list.length; off++) {
            const cand = list[(smbIndex + off) % list.length];
            if (!unavailableItemIds.has(cand.id)) return cand;
        }
        return list[(smbIndex + 1) % list.length];
    };

    const watchAndPrewarmNext = (runId, type, sid, targetPath, streamUrl, item) => {
        clearNextPrewarmWatch();
        if (runId !== smbRunId || !streamUrl) return;
        if (type === 'local') {
            prewarmNextVideoElement(streamUrl, item);
            return;
        }
        let checks = 0;
        const tryPrewarm = async () => {
            if (runId !== smbRunId) { clearNextPrewarmWatch(); return; }
            checks++;
            const st = await queryCacheStatus(type, sid, targetPath);
            if (runId !== smbRunId) { clearNextPrewarmWatch(); return; }
            if (st?.status === 'cached') {
                clearNextPrewarmWatch();
                prewarmNextVideoElement(streamUrl, item);
                return;
            }
            if (!st?.ok || st.status === 'error' || st.status === 'none' || checks >= 40) {
                clearNextPrewarmWatch();
            }
        };
        tryPrewarm();
        nextPrewarmWatchTimer = window.setInterval(tryPrewarm, 1500);
    };

    const schedulePlaylistNextPrefetch = (runId) => {
        const activePl = getActivePlaylistObj();
        const list = activePl.items;
        const curItem = currentPlayingItem || list[smbIndex];
        const curKey = curItem?.id || '';
        const upcoming = pickUpcomingItems(list, (x) => x.id, curKey, `pl:${activePl.id}:${list.length}`, 2);
        const nextItem = upcoming[0] || null;
        pendingNextPlaylistItem = nextItem;
        if (upcoming.length === 0) return;

        clearTimeout(prefetchScheduleTimer);
        prefetchScheduleTimer = window.setTimeout(async () => {
            prefetchScheduleTimer = 0;
            if (runId !== smbRunId) return;
            const preloadEnabled = (settings.smbCacheMode || 'preload') === 'preload';
            for (let idx = 0; idx < upcoming.length; idx++) {
                const target = upcoming[idx];
                if (!target || runId !== smbRunId) continue;
                if (!preloadEnabled && idx > 0) break;
                const info = await resolvePlaylistItemForPrefetch(target);
                if (runId !== smbRunId || !info) continue;
                if (info.type === 'local') {
                    if (idx === 0) {
                        const sUrl = `/api/plugins/st-native-smooth-server/local-stream?sid=${encodeURIComponent(info.sid)}&p=${encodeURIComponent(info.path)}`;
                        prewarmNextVideoElement(sUrl, target);
                    }
                } else if (info.type === 'web') {
                    const sUrl = `/api/plugins/st-native-smooth-server/web-stream?sid=${encodeURIComponent(info.sid)}&u=${encodeURIComponent(info.path)}`;
                    if (preloadEnabled) {
                        const preRes = await fetch('/api/plugins/st-native-smooth-server/web-prefetch', {
                            method: 'POST',
                            headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                            body: JSON.stringify({ sid: info.sid, u: info.path, priority: 'next' }),
                        }).then((r) => r.json()).catch(() => ({}));
                        if (idx === 0 && runId === smbRunId) {
                            if (preRes?.status === 'cached') prewarmNextVideoElement(sUrl, target);
                            else watchAndPrewarmNext(runId, 'web', info.sid, info.path, sUrl, target);
                        }
                    } else if (idx === 0) {
                        watchAndPrewarmNext(runId, 'web', info.sid, info.path, sUrl, target);
                    }
                } else if (info.type === 'smb') {
                    const sUrl = `/api/plugins/st-native-smooth-server/smb-stream?sid=${encodeURIComponent(info.sid)}&p=${encodeURIComponent(info.path)}`;
                    if (preloadEnabled) triggerSmbPrefetch(info.sid, info.path, 'next');
                    if (idx === 0) watchAndPrewarmNext(runId, 'smb', info.sid, info.path, sUrl, target);
                }
            }
        }, 600);
    };

    const scheduleFolderNextPrefetch = (runId, candidates, curIndex) => {
        if (!Array.isArray(candidates) || candidates.length <= 1) {
            pendingNextPlaylistItem = null;
            return;
        }
        const mode = getActivePlaylistMode();
        const curKey = candidates[curIndex]?.path || '';
        const upcoming = pickUpcomingItems(candidates, (x) => x.path, curKey, `dir:${mode}:${candidates.length}`, 2, mode);
        const nextItem = upcoming[0] || candidates[(curIndex + 1) % candidates.length];
        pendingNextPlaylistItem = nextItem;
        if (!smbSessionId) return;
        clearTimeout(prefetchScheduleTimer);
        prefetchScheduleTimer = window.setTimeout(async () => {
            prefetchScheduleTimer = 0;
            if (runId !== smbRunId) return;
            const preloadEnabled = (settings.smbCacheMode || 'preload') === 'preload';
            for (let idx = 0; idx < upcoming.length; idx++) {
                const target = upcoming[idx];
                if (!target || runId !== smbRunId) continue;
                if (!preloadEnabled && idx > 0) break;
                if (mode === 'local') {
                    if (idx === 0) {
                        const sUrl = `/api/plugins/st-native-smooth-server/local-stream?sid=${encodeURIComponent(smbSessionId)}&p=${encodeURIComponent(target.path)}`;
                        prewarmNextVideoElement(sUrl, target);
                    }
                } else if (mode === 'web') {
                    const sUrl = `/api/plugins/st-native-smooth-server/web-stream?sid=${encodeURIComponent(smbSessionId)}&u=${encodeURIComponent(target.path)}`;
                    if (preloadEnabled) {
                        const preRes = await fetch('/api/plugins/st-native-smooth-server/web-prefetch', {
                            method: 'POST',
                            headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                            body: JSON.stringify({ sid: smbSessionId, u: target.path, priority: 'next' }),
                        }).then((r) => r.json()).catch(() => ({}));
                        if (idx === 0 && runId === smbRunId) {
                            if (preRes?.status === 'cached') prewarmNextVideoElement(sUrl, target);
                            else watchAndPrewarmNext(runId, 'web', smbSessionId, target.path, sUrl, target);
                        }
                    } else if (idx === 0) {
                        watchAndPrewarmNext(runId, 'web', smbSessionId, target.path, sUrl, target);
                    }
                } else if (mode === 'smb') {
                    const sUrl = `/api/plugins/st-native-smooth-server/smb-stream?sid=${encodeURIComponent(smbSessionId)}&p=${encodeURIComponent(target.path)}`;
                    if (preloadEnabled) triggerSmbPrefetch(smbSessionId, target.path, 'next');
                    if (idx === 0) watchAndPrewarmNext(runId, 'smb', smbSessionId, target.path, sUrl, target);
                }
            }
        }, 600);
    };

    const fallbackToNativeBg = () => {
        playlistFallbackActive = true;
        syncBootLock(false);
        unmountVideoPlayer();
        bg1.style.backgroundColor = '';
        const nativeVideoUrl = settings.deferredAnimatedBgUrl && isVideoBgUrl(settings.deferredAnimatedBgUrl)
            ? settings.deferredAnimatedBgUrl
            : '';
        const bgUrl = extractBgUrl(background_settings?.url || '');
        const realVideoUrl = nativeVideoUrl || (bgUrl && isVideoBgUrl(bgUrl) ? bgUrl : '');
        if (realVideoUrl && settings.mp4BgEnabled) {
            mountVideoPlayer(realVideoUrl, { playlistMode: false });
            globalThis.__stNsBgState = { mode: 'video-fallback', url: realVideoUrl, switchedAt: Math.round(performance.now()) };
            return;
        }
        const targetBg = settings.deferredAnimatedBgUrl
            ? `url("${settings.deferredAnimatedBgUrl}")`
            : (background_settings?.url || '');
        if (targetBg) {
            isSelfMutating = true;
            bg1.style.backgroundImage = targetBg;
            globalThis.__stNsBgState = { mode: 'native-fallback', url: targetBg, switchedAt: Math.round(performance.now()) };
            window.setTimeout(() => { isSelfMutating = false; }, 0);
        }
    };

    const playPlaylistLoop = async (runId, step = 1, explicitTargetId = '') => {
        const activePl = getActivePlaylistObj();
        const list = activePl.items;
        if (runId !== smbRunId || !settings.enabled) return;
        if (list.length === 0) {
            setSmbStatus(`列表「${activePl.name}」为空，已退回酒馆背景`);
            fallbackToNativeBg();
            globalThis.__stNsPlayerBar?.refresh?.();
            return;
        }
        playlistFallbackActive = false;

        let startIdx = smbIndex;
        let orderedIndices = [];
        if (settings.smbOrder === 'random' && list.length > 1) {
            const q = syncRandomPlayQueue(list, (x) => x.id, `pl:${activePl.id}:${list.length}`);
            const idToIdx = new Map(list.map((x, i) => [x.id, i]));
            if (explicitTargetId) {
                const found = list.findIndex((x) => x.id === explicitTargetId || x.path === explicitTargetId);
                startIdx = found >= 0 ? found : (idToIdx.get(q[0]) ?? 0);
            } else {
                const curId = currentPlayingItem?.id || list[smbIndex]?.id || '';
                const curPos = q.indexOf(curId);
                const nextPos = curPos >= 0 ? (curPos + (step >= 0 ? 1 : -1) + q.length) % q.length : 0;
                startIdx = idToIdx.get(q[nextPos]) ?? 0;
            }
            const startPosInQ = Math.max(0, q.indexOf(list[startIdx]?.id));
            for (let t = 0; t < q.length; t++) {
                const i = idToIdx.get(q[(startPosInQ + t * (step >= 0 ? 1 : -1) + q.length * 2) % q.length]);
                if (i !== undefined) orderedIndices.push(i);
            }
        } else {
            if (explicitTargetId) {
                const found = list.findIndex((x) => x.id === explicitTargetId || x.path === explicitTargetId);
                if (found >= 0) startIdx = found;
            } else if (settings.smbOrder === 'single' && smbIndex >= 0 && smbIndex < list.length) {
                startIdx = smbIndex;
            } else {
                startIdx = (smbIndex + step + list.length) % list.length;
            }
            for (let t = 0; t < list.length; t++) {
                orderedIndices.push((startIdx + t * (step >= 0 ? 1 : -1) + list.length * 2) % list.length);
            }
        }

        for (let tried = 0; tried < orderedIndices.length; tried++) {
            if (runId !== smbRunId) return;
            const idx = orderedIndices[tried];
            const candidate = list[idx];
            const isExplicitFirst = Boolean(explicitTargetId && tried === 0);
            const serverKey = getItemServerKey(candidate);
            const skipSlow = !isExplicitFirst && (
                slowItemIds.has(candidate.id)
                || (slowServerKeys.has(serverKey) && hasOtherAvailableServers(list, serverKey))
            );
            if (!isExplicitFirst && (candidate.invalid || unavailableItemIds.has(candidate.id) || skipSlow) && tried < orderedIndices.length - 1) {
                continue;
            }
            smbIndex = idx;
            setSmbStatus(`匹配 (${idx + 1}/${list.length}): ${candidate.name}`);
            const ok = await resolveAndPlayPlaylistEntry(runId, candidate);
            if (ok) return;
        }
        setSmbStatus('播放列表中暂无可连接/匹配的局域网或本地视频');
        globalThis.__stNsPlayerBar?.refresh?.();
    };

    const playNextOrPrev = async (step = 1, activeRunId = smbRunId, fromEnded = false) => {
        if (activeRunId !== smbRunId) return;
        if (fromEnded && settings.smbOrder === 'single') {
            const vEl = document.getElementById('st_ns_bg_video');
            if (vEl && vEl.src) {
                vEl.currentTime = 0;
                vEl.play().catch(() => {});
                return;
            }
        }
        if (fromEnded && currentPlayingItem?.path) {
            setSavedProgressForPath(currentPlayingItem.path, 0);
            if (settings.videoResumePath === currentPlayingItem.path) {
                settings.videoResumeTime = 0;
            }
        }
        const mode = getActivePlaylistMode();

        // 直接按预定播放队列顺序切换下一个（已缓存则预热秒切，未缓存则边下边播+方案二门限接管，不死等也不饿死长视频）
        if (mode === 'playlist') {
            const targetId = fromEnded && pendingNextPlaylistItem ? pendingNextPlaylistItem.id : '';
            playPlaylistLoop(activeRunId, step, targetId);
            return;
        }
        if (smbVideos.length > 0 && (mode === 'smb' || mode === 'local' || mode === 'web')) {
            const targetPath = fromEnded && pendingNextPlaylistItem ? pendingNextPlaylistItem.path : '';
            playSmbAt(activeRunId, targetPath, step);
        }
    };

    const playSmbAt = (runId, resumeTargetPath = '', step = 1) => {
        const mode = getActivePlaylistMode();
        if (runId !== smbRunId || !settings.enabled || mode === 'none') return;
        if (mode === 'playlist') {
            playPlaylistLoop(runId, step, resumeTargetPath);
            return;
        }
        playlistFallbackActive = false;
        const candidates = smbVideos.filter((v) => !smbFailedPaths.has(v.path) && !slowItemIds.has(v.path));
        const activeCandidates = candidates.length > 0 ? candidates : smbVideos.filter((v) => !smbFailedPaths.has(v.path));
        if (activeCandidates.length === 0) {
            setSmbStatus('没有可硬解的视频文件');
            return;
        }

        let item;
        const resumeIdx = resumeTargetPath ? activeCandidates.findIndex((v) => v.path === resumeTargetPath) : -1;
        if (resumeIdx >= 0) {
            smbIndex = resumeIdx;
            item = activeCandidates[resumeIdx];
        } else if (settings.smbOrder === 'single' && smbIndex >= 0 && smbIndex < activeCandidates.length) {
            item = activeCandidates[smbIndex];
        } else if (settings.smbOrder === 'random' && activeCandidates.length > 1) {
            const q = syncRandomPlayQueue(activeCandidates, (v) => v.path, `dir:${mode}:${activeCandidates.length}`);
            const curPath = currentPlayingItem?.path || '';
            const curPos = q.indexOf(curPath);
            const nextPos = curPos >= 0 ? (curPos + (step >= 0 ? 1 : -1) + q.length) % q.length : 0;
            const targetPath = q[nextPos];
            const foundIdx = activeCandidates.findIndex((v) => v.path === targetPath);
            smbIndex = foundIdx >= 0 ? foundIdx : 0;
            item = activeCandidates[smbIndex];
        } else {
            smbIndex = (smbIndex + step + activeCandidates.length) % activeCandidates.length;
            item = activeCandidates[smbIndex];
        }

        const streamEndpoint = mode === 'local' ? 'local-stream' : (mode === 'web' ? 'web-stream' : 'smb-stream');
        const queryKey = mode === 'web' ? 'u' : 'p';
        const streamUrl = `/api/plugins/st-native-smooth-server/${streamEndpoint}?sid=${encodeURIComponent(smbSessionId)}&${queryKey}=${encodeURIComponent(item.path)}`;
        currentPlayingItem = buildPlaylistEntry(item, mode);
        setSmbStatus(`播放 (${activeCandidates.indexOf(item) + 1}/${activeCandidates.length}): ${item.name}`);
        globalThis.__stNsBgState = { mode: `${mode}-video`, url: item.path, switchedAt: Math.round(performance.now()) };
        globalThis.__stNsPlayerBar?.refresh?.();

        if (mode === 'smb') {
            if ((settings.smbCacheMode || 'preload') !== 'off') {
                triggerSmbPrefetch(smbSessionId, item.path, 'current');
            }
            scheduleFolderNextPrefetch(runId, activeCandidates, activeCandidates.indexOf(item));
        } else if (mode === 'web') {
            if ((settings.smbCacheMode || 'preload') !== 'off') {
                fetch('/api/plugins/st-native-smooth-server/web-prefetch', {
                    method: 'POST',
                    headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                    body: JSON.stringify({ sid: smbSessionId, u: item.path, priority: 'current' }),
                }).catch(() => {});
            }
            scheduleFolderNextPrefetch(runId, activeCandidates, activeCandidates.indexOf(item));
        } else {
            scheduleFolderNextPrefetch(runId, activeCandidates, activeCandidates.indexOf(item));
        }

        mountVideoPlayer(streamUrl, {
            playlistMode: true,
            onEnded: () => {
                smbConsecutiveErrors = 0;
                playNextOrPrev(1, runId, true);
            },
            onError: () => {
                if (runId !== smbRunId) return;
                const v = document.getElementById('st_ns_bg_video');
                const errCode = v?.error?.code || 0;
                smbConsecutiveErrors++;
                if (smbConsecutiveErrors >= 5) {
                    setSmbStatus(`连续加载失败 (code ${errCode || '?'})，已暂停跳过`);
                    return;
                }
                smbFailedPaths.add(item.path);
                setSmbStatus(`跳过异常文件 (${errCode}): ${item.name}`);
                window.setTimeout(() => playSmbAt(runId, '', 1), 200);
            },
        });
        bindActiveVideoEvents(runId, item, mode, { type: mode, sid: smbSessionId, path: item.path });
    };

    const stopSmbPlaylist = () => {
        smbRunId++;
        clearPlaybackTimers();
        pendingNextPlaylistItem = null;
        activeCacheTarget = null;
        activeCacheProgress = 0;
        smbVideos = [];
        smbFailedPaths.clear();
        currentPlayingItem = null;
        syncBootLock(false);
        setSmbStatus('已停止');
        deferredToken++;
        activeWebpUrl = '';
        // 播放列表关闭后：按优先级降级到酒馆伴侣视频，若无伴侣视频则降级到酒馆原生背景
        globalThis.__stNsApplyCompanionOrNativeBg?.();
        globalThis.__stNsPlayerBar?.refresh?.();
    };

    const startSmbPlaylist = async (manual = false, startTargetPath = '') => {
        const mode = getActivePlaylistMode();
        if (!settings.enabled || mode === 'none') return;
        playlistFallbackActive = false;

        if (!manual && isStartupBusy()) {
            window.setTimeout(() => startSmbPlaylist(false, startTargetPath), 1000);
            return;
        }

        if (mode === 'playlist') {
            const runId = ++smbRunId;
            failedCredKeys.clear();
            failedFolderKeys.clear();
            failedFallbackFolders.clear();
            unavailableItemIds.clear();
            if (manual) {
                slowItemIds.clear();
                serverSlowCountMap.clear();
                slowServerKeys.clear();
                randomQueueOrderKey = '';
            }
            smbConsecutiveErrors = 0;
            smbIndex = -1;
            let posterResumePath = '';
            if (!startTargetPath && !manual) {
                try {
                    const rawMeta = localStorage.getItem(VIDEO_RESUME_POSTER_META_LS_KEY);
                    if (rawMeta) {
                        const meta = JSON.parse(rawMeta);
                        if (meta?.mode === 'playlist' && meta.path) posterResumePath = meta.path;
                    }
                } catch { /* ignore */ }
            }
            const resumeTarget = startTargetPath || (manual ? '' : (posterResumePath || settings.videoResumePath || ''));
            await playPlaylistLoop(runId, 1, resumeTarget);
            return;
        }

        if (mode === 'smb') {
            const smbUrl = String(settings.smbUrl || '').trim();
            if (!smbUrl) {
                if (manual && typeof toastr !== 'undefined') toastr.warning('请先填写局域网 SMB 共享链接');
                setSmbStatus('请填写 SMB 链接');
                return;
            }
        } else if (mode === 'web') {
            const webUrl = String(settings.webUrl || '').trim();
            if (!webUrl) {
                if (manual && typeof toastr !== 'undefined') toastr.warning('请先填写 WebDAV / HTTP 目录或视频直链');
                setSmbStatus('请填写网络视频地址');
                return;
            }
        } else {
            const localDir = String(settings.localVideoDir || '').trim();
            if (!localDir) {
                if (manual && typeof toastr !== 'undefined') toastr.warning('请先填写或浏览选择本地文件夹');
                setSmbStatus('请选择本地文件夹');
                return;
            }
        }

        const runId = ++smbRunId;
        smbFailedPaths.clear();
        smbConsecutiveErrors = 0;
        smbIndex = -1;
        setSmbStatus(mode === 'local' ? '正在扫描本地文件夹...' : (mode === 'web' ? '正在扫描网络视频源...' : '正在扫描共享文件夹...'));

        try {
            const endpoint = mode === 'local'
                ? '/api/plugins/st-native-smooth-server/local-scan'
                : (mode === 'web' ? '/api/plugins/st-native-smooth-server/web-scan' : '/api/plugins/st-native-smooth-server/smb-scan');
            const payload = mode === 'local'
                ? { dirPath: settings.localVideoDir, recursive: settings.videoFolderRecursive !== false }
                : (mode === 'web'
                    ? {
                        webUrl: settings.webUrl,
                        username: settings.webUser || '',
                        password: settings.webPass || '',
                        protocol: settings.webProtocol || 'auto',
                        recursive: settings.videoFolderRecursive !== false,
                    }
                    : {
                        smbUrl: settings.smbUrl,
                        port: Number(settings.smbPort) || 445,
                        domain: settings.smbDomain || '',
                        username: settings.smbUser || '',
                        password: settings.smbPass || '',
                        recursive: settings.videoFolderRecursive !== false,
                    });
            const res = await fetch(endpoint, {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            const data = await res.json().catch(() => ({}));
            if (runId !== smbRunId) return;
            if (!res.ok || !data?.ok) {
                throw new Error(data?.error || `HTTP ${res.status}`);
            }
            const playable = (Array.isArray(data.videos) ? data.videos : []).filter((v) => canHardwareDecodeExt(v.ext));
            smbSessionId = data.sessionId || '';
            smbVideos = playable;

            if (playable.length === 0) {
                setSmbStatus(`扫描 ${data.total || 0} 个文件，无可用硬解视频`);
                if (manual && typeof toastr !== 'undefined') {
                    toastr.info('未在目标目录找到可硬解的 MP4/WebM/MOV 视频');
                }
                return;
            }
            if (manual && typeof toastr !== 'undefined') {
                toastr.success(`已扫描到 ${playable.length} 个可硬解视频，开始轮播`);
            }
            let resumeTarget = startTargetPath || (manual ? '' : (settings.videoResumePath || ''));
            if (!manual && !startTargetPath && (mode === 'smb' || mode === 'web') && (settings.smbCacheMode || 'preload') !== 'off') {
                const cachedSet = await queryBatchCachedPaths(playable.map((v) => ({
                    path: v.path,
                    sourceType: mode,
                    smbUrl: settings.smbUrl,
                    smbPort: settings.smbPort,
                    webUrl: v.path,
                })));
                if (runId !== smbRunId) return;
                if (cachedSet.size > 0 && (!resumeTarget || !cachedSet.has(resumeTarget))) {
                    const cachedItems = playable.filter((v) => cachedSet.has(v.path));
                    const pick = settings.smbOrder === 'random'
                        ? cachedItems[Math.floor(Math.random() * cachedItems.length)]
                        : cachedItems[0];
                    if (pick) resumeTarget = pick.path;
                }
            }
            playSmbAt(runId, resumeTarget);
        } catch (err) {
            if (runId !== smbRunId) return;
            const msg = err?.message || '扫描失败';
            setSmbStatus(`连接失败: ${msg}`);
            if (manual && typeof toastr !== 'undefined') {
                toastr.error(`扫描失败: ${msg}`);
            }
        }
    };

    let batchImporting = false;
    const batchAddCurrentFolder = async () => {
        if (batchImporting) return;
        batchImporting = true;
        const scanSource = ['local', 'web'].includes(settings.folderBrowseType) ? settings.folderBrowseType : 'smb';
        const activePl = getActivePlaylistObj();
        const recursive = settings.videoFolderRecursive !== false;
        const scanId = `scan_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

        const btn = document.getElementById('st_ns_pl_batch_add_btn');
        const progBox = document.getElementById('st_ns_import_progress');
        const progText = document.getElementById('st_ns_import_progress_text');
        const progFill = document.getElementById('st_ns_import_progress_fill');
        const origBtnText = btn ? btn.textContent : '导入列表';
        if (btn) {
            btn.disabled = true;
            btn.textContent = '导入中...';
        }
        if (progBox) progBox.style.display = 'flex';
        if (progText) progText.textContent = `正在扫描目录并导入到「${activePl.name}」...`;
        if (progFill) {
            progFill.classList.add('is-indeterminate');
            progFill.style.width = '42%';
        }
        setSmbStatus(`正在导入到「${activePl.name}」...`);

        let pollTimer = null;
        const stopPolling = () => {
            if (pollTimer) {
                clearInterval(pollTimer);
                pollTimer = null;
            }
        };
        pollTimer = window.setInterval(async () => {
            try {
                const pr = await fetch(`/api/plugins/st-native-smooth-server/scan-progress?id=${encodeURIComponent(scanId)}`);
                const pd = await pr.json().catch(() => null);
                const p = pd?.progress;
                if (p && progText && !p.done) {
                    const tail = p.currentDir ? ` (${String(p.currentDir).split('/').filter(Boolean).pop() || ''})` : '';
                    progText.textContent = `正在扫描：已扫 ${p.dirsScanned || 0} 个目录，发现 ${p.videosFound || 0} 个视频${tail}`;
                }
            } catch { /* ignore */ }
        }, 400);

        try {
            const endpoint = scanSource === 'local'
                ? '/api/plugins/st-native-smooth-server/local-scan'
                : (scanSource === 'web' ? '/api/plugins/st-native-smooth-server/web-scan' : '/api/plugins/st-native-smooth-server/smb-scan');
            const payload = scanSource === 'local'
                ? { dirPath: settings.localVideoDir, recursive, scanId }
                : (scanSource === 'web'
                    ? {
                        webUrl: settings.webUrl,
                        username: settings.webUser || '',
                        password: settings.webPass || '',
                        protocol: settings.webProtocol || 'auto',
                        recursive,
                        scanId,
                    }
                    : {
                        smbUrl: settings.smbUrl,
                        port: Number(settings.smbPort) || 445,
                        domain: settings.smbDomain || '',
                        username: settings.smbUser || '',
                        password: settings.smbPass || '',
                        recursive,
                        scanId,
                    });
            const res = await fetch(endpoint, {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
            const totalFound = (data.videos || []).length;
            const added = addToPlaylist(data.videos || [], scanSource);
            stopPolling();
            if (progFill) {
                progFill.classList.remove('is-indeterminate');
                progFill.style.width = '100%';
            }
            if (progText) {
                progText.textContent = `导入完成：扫描到 ${totalFound} 个视频，新增 ${added} 个到「${activePl.name}」（共 ${activePl.items.length} 个）`;
            }
            setSmbStatus(`已导入 ${added} 个到「${activePl.name}」（共 ${activePl.items.length} 个）`);
            if (typeof toastr !== 'undefined') {
                toastr.success(`已添加 ${added} 个视频到「${activePl.name}」`);
            }
            window.setTimeout(() => {
                if (!batchImporting && progBox) progBox.style.display = 'none';
            }, 4000);
        } catch (err) {
            stopPolling();
            if (progFill) {
                progFill.classList.remove('is-indeterminate');
                progFill.style.width = '0%';
            }
            if (progText) progText.textContent = `导入失败: ${err?.message || err}`;
            setSmbStatus(`导入失败: ${err?.message || err}`);
            if (typeof toastr !== 'undefined') toastr.error(`导入失败: ${err?.message || err}`);
        } finally {
            stopPolling();
            batchImporting = false;
            if (btn) {
                btn.disabled = false;
                btn.textContent = origBtnText || '导入列表';
            }
        }
    };

    globalThis.__stNsSmbController = {
        start: startSmbPlaylist,
        stop: stopSmbPlaylist,
        fallbackToNativeBg,
        next: () => { clearPlaybackTimers(); playNextOrPrev(1); },
        prev: () => { clearPlaybackTimers(); playNextOrPrev(-1); },
        bypassPrebufferGate: () => { prebufferGateBypassed = true; },
        getCacheProgress: () => activeCacheProgress,
        addToPlaylist,
        batchAddCurrentFolder,
        playFromPlaylistId: (id) => {
            settings.videoSourceMode = 'playlist';
            const sel = document.getElementById('st_ns_video_source_mode');
            if (sel) sel.value = 'playlist';
            saveSettingsDebounced();
            try { localStorage.setItem(PLAYLIST_ACTIVE_LS_KEY, '1'); } catch { /* ignore */ }
            startSmbPlaylist(true, id);
        },
        playInTempPlaylist: (rawVideo, sourceType) => {
            if (!rawVideo?.path || !rawVideo?.name) return;
            ensureFavoritePlaylist();
            const tempPl = settings.videoPlaylists.find((p) => p.id === TEMP_PLAYLIST_ID);
            if (!tempPl) return;
            const entry = buildPlaylistEntry(rawVideo, sourceType);
            if (!tempPl.items.some((x) => x.id === entry.id || x.path === entry.path)) {
                tempPl.items.push(entry);
            }
            settings.activePlaylistId = TEMP_PLAYLIST_ID;
            settings.videoSourceMode = 'playlist';
            const sel = document.getElementById('st_ns_video_source_mode');
            if (sel) sel.value = 'playlist';
            saveSettingsDebounced();
            try { localStorage.setItem(PLAYLIST_ACTIVE_LS_KEY, '1'); } catch { /* ignore */ }
            globalThis.__stNsRefreshPlaylistManager?.();
            globalThis.__stNsPlayerBar?.refresh?.();
            startSmbPlaylist(true, entry.id);
        },
        getCurrentItem: () => currentPlayingItem,
        isUnavailable: (id) => unavailableItemIds.has(id),
        markInvalid: (item) => {
            if (!item) return;
            if (item.id) unavailableItemIds.add(item.id);
            item.invalid = true;
            saveSettingsDebounced();
        },
        resetInvalidFlags: () => {
            unavailableItemIds.clear();
            smbFailedPaths.clear();
            failedCredKeys.clear();
            failedFolderKeys.clear();
            failedFallbackFolders.clear();
            slowItemIds.clear();
            serverSlowCountMap.clear();
            slowServerKeys.clear();
            smbConsecutiveErrors = 0;
            const activePl = getActivePlaylistObj();
            for (const it of activePl.items) {
                if (it?.invalid) delete it.invalid;
            }
            saveSettingsDebounced();
            globalThis.__stNsRefreshPlaylistManager?.();
        },
        applyLandscapeMode: () => {
            const vEl = document.getElementById('st_ns_bg_video');
            if (vEl) {
                const res = applyVideoFitAndRotation(vEl, lastBlurSource || '');
                if (res === 'skip') playNextOrPrev(1);
            }
        },
    };

    const syncLatestBackendPosterOnHide = () => {
        if (getActivePlaylistMode() === 'none') return;
        const info = globalThis.__stNsActiveBeaconVideo;
        if (!info?.path) return;
        try { info.captureOnHide?.(); } catch { /* ignore */ }
        try {
            const time = info.getTime();
            const payload = JSON.stringify({
                mode: info.mode,
                path: info.path,
                sid: info.sid,
                time,
                posterKey: info.posterKey,
                userScope: USER_SCOPE_ID,
            });
            fetch('/api/plugins/st-native-smooth-server/video-poster-sync', {
                method: 'POST',
                headers: { ...getRequestHeaders(), 'Content-Type': 'application/json' },
                body: payload,
                keepalive: true,
            }).catch(() => {});
        } catch { /* ignore */ }
    };
    window.addEventListener('pagehide', syncLatestBackendPosterOnHide);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            syncLatestBackendPosterOnHide();
        }
    });

    const activeModeOnBoot = getActivePlaylistMode();
    if (activeModeOnBoot !== 'none') {
        const bootResumePathEarly = (() => {
            try { return localStorage.getItem(VIDEO_RESUME_PATH_LS_KEY) || settings.videoResumePath || ''; } catch { return settings.videoResumePath || ''; }
        })();
        // V5：播放列表为空/全部失效时启动不显示旧 playlist 海报，直接按原生背景处理（随后 playPlaylistLoop 会走 fallbackToNativeBg）
        const bootActivePl = (() => { try { return getActivePlaylistObj(); } catch { return null; } })();
        const bootPlEmpty = !bootActivePl || !Array.isArray(bootActivePl.items) || bootActivePl.items.length === 0;
        if (bootPlEmpty) {
            playlistFallbackActive = true;
            syncBootLock(false);
        } else {
            // 启动时优先从播放列表独立静止帧缓存恢复，确保第 0ms 不闪原生壁纸；V5：校验 path 与当前续播路径一致
            try {
                const plCache = JSON.parse(localStorage.getItem(PL_POSTER_CACHE_LS_KEY) || 'null');
                if (plCache?.poster && (!bootResumePathEarly || !plCache.path || plCache.path === bootResumePathEarly)) {
                    syncBootLock(true, plCache.poster, plCache.path || bootResumePathEarly);
                }
            } catch { /* ignore */ }
            // 冷启动先接管主题背景并贴上次记住的局域网/本地视频首帧静图，完全不阻塞主线程；视频流与海报探测严禁在「正在初始化」遮罩未解开前抢占连接
            applyPlaylistPosterToBg1();
        }
        const startVideoAfterReady = () => {
            const bootResumePath = bootResumePathEarly;
            if (bootResumePath && !bootPlEmpty) {
                const localMeta = (() => {
                    try {
                        const raw = localStorage.getItem(VIDEO_RESUME_POSTER_META_LS_KEY);
                        return raw ? JSON.parse(raw) : null;
                    } catch { return null; }
                })();
                const localTime = (localMeta && localMeta.path === bootResumePath && Number.isFinite(localMeta.time) && localMeta.time > 0)
                    ? localMeta.time
                    : (Number(settings.videoResumeTime) || 0);
                const localUpdatedAt = Number(localMeta?.updatedAt) || 0;
                const qs = new URLSearchParams({ userScope: USER_SCOPE_ID, path: bootResumePath });
                if (Number.isFinite(localTime) && localTime > 0) qs.set('time', String(localTime));
                fetch(`/api/plugins/st-native-smooth-server/latest-video-poster?${qs.toString()}`)
                    .then((r) => (r.ok ? r.json() : null))
                    .then((d) => {
                        const entry = d?.entry;
                        if (!d?.ok || !entry?.posterUrl || getActivePlaylistMode() === 'none') return;
                        // V1：服务端海报必须与本地续播路径、时间点一致才采纳，防止旧时间戳海报覆盖新续播点
                        if (entry.path !== bootResumePath) return;
                        const entryTime = Number(entry.time);
                        if (Number.isFinite(localTime) && localTime > 0 && Number.isFinite(entryTime)) {
                            const timeOk = Math.abs(entryTime - localTime) <= 1.5;
                            const newer = localUpdatedAt > 0 && Number(entry.updatedAt) >= localUpdatedAt;
                            if (!timeOk && !newer) return;
                        }
                        if (entry.mode && !['playlist', 'local', 'web', 'smb'].includes(String(entry.mode))) return;
                        settings.videoResumePoster = entry.posterUrl;
                        syncBootLock(true, entry.posterUrl, bootResumePath);
                        isSelfMutating = true;
                        bg1.style.backgroundImage = `url("${entry.posterUrl}")`;
                        window.setTimeout(() => { isSelfMutating = false; }, 0);
                        saveSettingsDebounced();
                    }).catch(() => {});
            }
            window.setTimeout(() => startSmbPlaylist(false), 600);
        };
        if (globalThis.__stNsAppReadyFired) {
            window.setTimeout(startVideoAfterReady, 200);
        } else {
            eventSource.once(event_types.APP_READY, () => window.setTimeout(startVideoAfterReady, 200));
        }
    } else if (settings.enabled && settings.mp4BgEnabled && resolveCompanionVideoUrl()) {
        // 播放列表关闭但开启了背景视频功能且伴侣标签选了视频：立即用伴侣视频独立静止帧铺底并延后起播，不闪原生壁纸
        const compUrl = resolveCompanionVideoUrl();
        const compKey = normalizeBgKey(compUrl);
        try {
            const compCache = JSON.parse(localStorage.getItem(COMP_POSTER_CACHE_LS_KEY) || 'null');
            if (compCache?.path === compKey && compCache.poster) {
                syncBootLock(true, compCache.poster, compKey);
                isSelfMutating = true;
                bg1.style.backgroundImage = `url("${compCache.poster}")`;
                bg1.style.backgroundColor = '#000';
                window.setTimeout(() => { isSelfMutating = false; }, 0);
            }
        } catch { /* ignore */ }
        const startCompanionAfterReady = () => {
            window.setTimeout(() => {
                if (getActivePlaylistMode() === 'none') {
                    globalThis.__stNsApplyCompanionOrNativeBg?.();
                }
            }, 300);
        };
        if (globalThis.__stNsAppReadyFired) {
            window.setTimeout(startCompanionAfterReady, 150);
        } else {
            eventSource.once(event_types.APP_READY, () => window.setTimeout(startCompanionAfterReady, 150));
        }
    } else {
        syncBootLock(false);
    }
}

/**
 * 空闲时机启动，避免阻塞首屏加载
 */
function installTopVideoPlayerBar() {
    if (document.getElementById('st_ns_player_bar')) return;

    const bar = document.createElement('div');
    bar.id = 'st_ns_player_bar';
    bar.className = 'st-ns-player-bar';
    bar.innerHTML = `
        <div class="st-ns-pb-progress-row">
            <div id="st_ns_pb_progress_wrap" class="st-ns-pb-progress-wrap" title="点击或拖动跳转进度并从该位置缓存播放">
                <div class="st-ns-pb-progress-track">
                    <div class="st-ns-pb-progress-clip">
                        <div id="st_ns_pb_progress_cache" class="st-ns-pb-progress-cache"></div>
                    </div>
                    <div id="st_ns_pb_progress_fill" class="st-ns-pb-progress-fill">
                        <div id="st_ns_pb_progress_thumb" class="st-ns-pb-progress-thumb"></div>
                    </div>
                </div>
            </div>
            <span id="st_ns_pb_time" class="st-ns-pb-time">00:00 / 00:00</span>
        </div>
        <div class="st-ns-pb-main-row">
            <button id="st_ns_pb_hide" type="button" class="st-ns-pb-btn" title="隐藏控制器（需连续点两次确认，可在扩展中重新打开）"><i class="fa-solid fa-eye-slash"></i></button>
            <div class="st-ns-pb-title" title="点击查看/收起播放列表">
                <span id="st_ns_pb_dot" class="st-ns-pb-dot"></span>
                <span id="st_ns_pb_name" class="st-ns-pb-name">背景视频就绪</span>
            </div>
            <div class="st-ns-pb-controls">
                <button id="st_ns_pb_prev" type="button" class="st-ns-pb-btn" title="上一个"><i class="fa-solid fa-backward-step"></i></button>
                <button id="st_ns_pb_play" type="button" class="st-ns-pb-btn" title="播放 / 暂停"><i class="fa-solid fa-play"></i></button>
                <button id="st_ns_pb_next" type="button" class="st-ns-pb-btn" title="下一个"><i class="fa-solid fa-forward-step"></i></button>
                <button id="st_ns_pb_mode" type="button" class="st-ns-pb-btn" title="切换播放模式（列表循环 / 随机 / 单曲循环）"><i class="fa-solid fa-repeat"></i></button>
                <button id="st_ns_pb_mute" type="button" class="st-ns-pb-btn" title="静音 / 恢复声音"><i class="fa-solid fa-volume-high"></i></button>
                <input id="st_ns_pb_vol" class="st-ns-pb-vol" type="range" min="0" max="100" value="${Math.round((Number(settings.mp4BgVolume) ?? 0.5) * 100)}" title="音量" />
                <button id="st_ns_pb_fav" type="button" class="st-ns-pb-btn st-ns-pb-fav" title="点击加入「喜欢」列表"><i class="fa-solid fa-heart"></i></button>
                <button id="st_ns_pb_list_btn" type="button" class="st-ns-pb-btn" title="切换与查看播放列表"><i class="fa-solid fa-list"></i></button>
                <button id="st_ns_pb_collapse" type="button" class="st-ns-pb-btn" title="收起为小按钮"><i class="fa-solid fa-chevron-up"></i></button>
            </div>
        </div>
    `;

    const mini = document.createElement('button');
    mini.id = 'st_ns_player_mini';
    mini.type = 'button';
    mini.className = 'st-ns-player-mini';
    mini.title = '展开背景视频控制器';
    mini.innerHTML = '<span id="st_ns_mini_dot" class="st-ns-pb-dot"></span><i class="fa-solid fa-film"></i>';

    const pop = document.createElement('div');
    pop.id = 'st_ns_playlist_popover';
    pop.className = 'st-ns-playlist-popover';
    pop.innerHTML = `
        <div class="st-ns-pl-head">
            <div id="st_ns_pop_pl_wrap" class="st-ns-pop-pl-wrap">
                <button id="st_ns_pop_pl_trigger" type="button" class="st-ns-pop-pl-trigger" title="切换播放列表并立即从第 1 首开播">
                    <span id="st_ns_pop_pl_label">喜欢 (0)</span>
                    <i class="fa-solid fa-chevron-down" style="font-size:10px;opacity:0.75;flex-shrink:0;"></i>
                </button>
                <div id="st_ns_pop_pl_menu" class="st-ns-pop-pl-menu"></div>
            </div>
            <div class="st-ns-row" style="gap:4px;">
                <button id="st_ns_pop_pl_play" type="button" class="menu_button" style="width:auto;padding:2px 7px;font-size:10.5px;">播此列表</button>
                <button id="st_ns_pl_refresh" type="button" class="menu_button" style="width:auto;padding:2px 7px;font-size:10.5px;" title="清除失效标记以便重新检测播放">刷新</button>
                <button id="st_ns_pl_close" type="button" class="menu_button" style="width:auto;padding:2px 7px;font-size:10.5px;">收起</button>
            </div>
        </div>
        <div class="st-ns-pl-search-row">
            <i class="fa-solid fa-magnifying-glass st-ns-pl-search-icon"></i>
            <input id="st_ns_pl_search" type="text" class="st-ns-pl-search-input" placeholder="搜索文件名或路径..." autocomplete="off" />
            <span id="st_ns_pl_search_count" class="st-ns-pl-search-count"></span>
            <button id="st_ns_pl_search_clear" type="button" class="st-ns-pb-btn" style="display:none;width:20px;height:20px;font-size:10px;" title="清空搜索"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div id="st_ns_pl_list" class="st-ns-pl-list"></div>
    `;

    const pbToast = document.createElement('div');
    pbToast.id = 'st_ns_pb_toast';
    pbToast.className = 'st-ns-pb-toast';
    pbToast.innerHTML = '<span class="st-ns-pb-toast-dot"></span><span id="st_ns_pb_toast_text"></span>';

    document.body.appendChild(bar);
    document.body.appendChild(mini);
    document.body.appendChild(pop);
    document.body.appendChild(pbToast);

    let pbToastTimer = 0;
    const showPlayerMiniToast = (text, tone = 'info') => {
        const textEl = document.getElementById('st_ns_pb_toast_text');
        if (!textEl) return;
        pbToast.classList.remove('is-fav', 'is-warn');
        if (tone === 'fav') pbToast.classList.add('is-fav');
        else if (tone === 'warn') pbToast.classList.add('is-warn');
        textEl.textContent = text;
        updateTopbarAnchor();
        pbToast.classList.add('is-open');
        if (pbToastTimer) clearTimeout(pbToastTimer);
        pbToastTimer = window.setTimeout(() => {
            pbToast.classList.remove('is-open');
        }, 2100);
    };

    const updateTopbarAnchor = () => {
        const holder = document.getElementById('top-settings-holder');
        const bottom = holder ? Math.round(holder.getBoundingClientRect().bottom) : 30;
        const safeBottom = Math.max(24, bottom);
        document.documentElement.style.setProperty('--st-ns-topbar-bottom', `${safeBottom}px`);
        if (bar.classList.contains('is-open')) {
            const barRect = bar.getBoundingClientRect();
            if (barRect.bottom > 0) {
                document.documentElement.style.setProperty('--st-ns-playerbar-bottom', `${Math.round(barRect.bottom) + 2}px`);
            }
        }
    };
    updateTopbarAnchor();
    window.addEventListener('resize', updateTopbarAnchor, { passive: true });

    let plShowAll = false;
    const RENDER_CAP = 150;
    const renderPlaylistPopover = () => {
        const listEl = document.getElementById('st_ns_pl_list');
        const popLabel = document.getElementById('st_ns_pop_pl_label');
        const popMenu = document.getElementById('st_ns_pop_pl_menu');
        const searchEl = document.getElementById('st_ns_pl_search');
        const countEl = document.getElementById('st_ns_pl_search_count');
        const clearBtn = document.getElementById('st_ns_pl_search_clear');
        const activePl = getActivePlaylistObj();
        const list = activePl.items;

        if (popLabel) {
            popLabel.textContent = `${activePl.name} (${activePl.items?.length || 0})`;
        }
        if (popMenu) {
            popMenu.innerHTML = '';
            for (const pl of settings.videoPlaylists) {
                const opt = document.createElement('button');
                opt.type = 'button';
                opt.className = 'st-ns-pop-pl-opt' + (pl.id === activePl.id ? ' is-active' : '');
                opt.textContent = `${pl.name} (${pl.items?.length || 0})`;
                opt.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    popMenu.classList.remove('is-open');
                    settings.activePlaylistId = pl.id;
                    settings.videoSourceMode = 'playlist';
                    const panelMode = document.getElementById('st_ns_video_source_mode');
                    if (panelMode) panelMode.value = 'playlist';
                    saveSettingsDebounced();
                    try { localStorage.setItem(PLAYLIST_ACTIVE_LS_KEY, '1'); } catch { /* ignore */ }
                    globalThis.__stNsRefreshPlaylistManager?.();
                    const firstId = pl.items?.[0]?.id || '';
                    globalThis.__stNsSmbController?.start?.(true, firstId);
                    renderPlaylistPopover();
                });
                popMenu.appendChild(opt);
            }
        }
        if (!listEl) return;

        const rawQuery = (searchEl?.value || '').trim();
        const query = rawQuery.toLowerCase();
        if (clearBtn) clearBtn.style.display = rawQuery ? 'inline-flex' : 'none';

        listEl.innerHTML = '';
        if (list.length === 0) {
            if (countEl) countEl.textContent = '';
            listEl.innerHTML = `<div class="st-ns-desc" style="margin:6px;">列表「${activePl.name}」为空，请在扩展面板 → 界面与背景 → 文件夹区域导入视频。</div>`;
            return;
        }

        // 预计算并缓存展示路径与小写搜索键，避免每次输入重复解析 URL
        const ensureSearchCache = (item) => {
            if (!item._dispPath || item._dispSrc !== item.path) {
                item._dispPath = formatPlaylistDisplayPath(item);
                item._dispSrc = item.path;
                item._searchKey = `${item._dispPath}\n${item.name || ''}`.toLowerCase();
            }
            return item._dispPath;
        };

        const filtered = query
            ? list.filter((item) => {
                ensureSearchCache(item);
                return item._searchKey.includes(query);
            })
            : list;

        if (countEl) {
            countEl.textContent = query ? `${filtered.length}/${list.length}` : `${list.length}项`;
        }

        if (filtered.length === 0) {
            listEl.innerHTML = `<div class="st-ns-desc" style="margin:6px;">未找到匹配「${rawQuery.replace(/</g, '&lt;')}」的视频</div>`;
            return;
        }

        const curItem = globalThis.__stNsSmbController?.getCurrentItem?.();
        let startIdx = 0;
        let endIdx = filtered.length;
        if (!plShowAll && filtered.length > RENDER_CAP) {
            if (!query && curItem) {
                const curIdx = filtered.findIndex((x) => x.id === curItem.id || x.path === curItem.path);
                const center = curIdx >= 0 ? curIdx : 0;
                startIdx = Math.max(0, Math.min(filtered.length - RENDER_CAP, center - Math.floor(RENDER_CAP / 2)));
                endIdx = startIdx + RENDER_CAP;
            } else {
                endIdx = RENDER_CAP;
            }
        }

        const frag = document.createDocumentFragment();
        if (startIdx > 0) {
            const topBtn = document.createElement('button');
            topBtn.type = 'button';
            topBtn.className = 'st-ns-pl-more-btn';
            topBtn.textContent = `前面还有 ${startIdx} 条 · 点击加载全部`;
            topBtn.addEventListener('click', () => { plShowAll = true; renderPlaylistPopover(); });
            frag.appendChild(topBtn);
        }

        let playingRow = null;
        for (let i = startIdx; i < endIdx; i++) {
            const item = filtered[i];
            const row = document.createElement('div');
            row.className = 'st-ns-pl-item';
            if (curItem && (curItem.id === item.id || curItem.path === item.path)) {
                row.classList.add('is-playing');
                playingRow = row;
            }
            const isInv = Boolean(item.invalid || globalThis.__stNsSmbController?.isUnavailable?.(item.id));
            if (isInv) {
                row.classList.add('is-unavailable');
            }

            const badge = document.createElement('span');
            badge.className = 'st-ns-pl-badge';
            badge.textContent = getSourceTypeBadge(item.sourceType);

            let invBadge = null;
            if (isInv) {
                invBadge = document.createElement('span');
                invBadge.className = 'st-ns-pl-badge is-invalid';
                invBadge.textContent = '失效';
            }

            const nameSpan = document.createElement('span');
            nameSpan.className = 'st-ns-pl-item-name';
            const displayPath = ensureSearchCache(item);
            nameSpan.textContent = displayPath;
            nameSpan.title = displayPath;

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'st-ns-pb-btn';
            delBtn.style.cssText = 'width:20px;height:20px;font-size:10px;';
            delBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
            delBtn.title = '从播放列表删除';
            delBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                activePl.items = activePl.items.filter((x) => x.id !== item.id);
                saveSettingsDebounced();
                renderPlaylistPopover();
                globalThis.__stNsRefreshPlaylistManager?.();
            });

            row.addEventListener('click', () => {
                globalThis.__stNsSmbController?.playFromPlaylistId?.(item.id);
                renderPlaylistPopover();
            });

            row.appendChild(badge);
            if (invBadge) row.appendChild(invBadge);
            row.appendChild(nameSpan);
            row.appendChild(delBtn);
            frag.appendChild(row);
        }

        if (endIdx < filtered.length) {
            const moreBtn = document.createElement('button');
            moreBtn.type = 'button';
            moreBtn.className = 'st-ns-pl-more-btn';
            moreBtn.textContent = `还有 ${filtered.length - endIdx} 条 · 点击加载全部`;
            moreBtn.addEventListener('click', () => { plShowAll = true; renderPlaylistPopover(); });
            frag.appendChild(moreBtn);
        }

        listEl.appendChild(frag);
        if (playingRow && pop.classList.contains('is-open') && !query) {
            requestAnimationFrame(() => {
                try { playingRow.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch { /* ignore */ }
            });
        }
    };

    let plSearchTimer = 0;
    document.getElementById('st_ns_pl_search')?.addEventListener('input', () => {
        plShowAll = false;
        if (plSearchTimer) clearTimeout(plSearchTimer);
        plSearchTimer = window.setTimeout(() => {
            renderPlaylistPopover();
        }, 120);
    });
    document.getElementById('st_ns_pl_search_clear')?.addEventListener('click', () => {
        const s = document.getElementById('st_ns_pl_search');
        if (s) s.value = '';
        plShowAll = false;
        renderPlaylistPopover();
        s?.focus();
    });

    const formatPlayerTime = (sec) => {
        const s = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const r = s % 60;
        const mm = String(m).padStart(2, '0');
        const rr = String(r).padStart(2, '0');
        return h > 0 ? `${h}:${mm}:${rr}` : `${mm}:${rr}`;
    };

    let isDraggingProgress = false;
    const updateProgress = (overrideRatio = null) => {
        if (!bar.classList.contains('is-open')) return;
        if (isDraggingProgress && overrideRatio === null) return;
        const v = document.getElementById('st_ns_bg_video');
        const fillEl = document.getElementById('st_ns_pb_progress_fill');
        const thumbEl = document.getElementById('st_ns_pb_progress_thumb');
        const cacheEl = document.getElementById('st_ns_pb_progress_cache');
        const timeEl = document.getElementById('st_ns_pb_time');

        const dur = (v && Number.isFinite(v.duration) && v.duration > 0) ? v.duration : 0;
        const cur = overrideRatio !== null
            ? Math.max(0, Math.min(1, overrideRatio)) * dur
            : (v ? Math.min(dur || 0, Math.max(0, v.currentTime || 0)) : 0);
        const playPct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;

        let browserBufPct = 0;
        if (v && dur > 0 && v.buffered && v.buffered.length > 0) {
            try {
                // 仅取覆盖当前播放位置的连续缓冲区间终点，避免把远端碎片缓冲误画成从头到尾已缓存
                let continuousEnd = 0;
                for (let i = 0; i < v.buffered.length; i++) {
                    const start = v.buffered.start(i);
                    const end = v.buffered.end(i);
                    if (cur >= start - 0.5 && cur <= end + 0.5) {
                        continuousEnd = Math.max(continuousEnd, end);
                    }
                }
                browserBufPct = Math.min(100, Math.max(0, (continuousEnd / dur) * 100));
            } catch { /* ignore */ }
        }
        const serverCachePct = Math.min(100, Math.max(0, (Number(globalThis.__stNsSmbController?.getCacheProgress?.()) || 0) * 100));
        const cachePct = Math.max(browserBufPct, serverCachePct);

        if (fillEl) fillEl.style.width = `${playPct.toFixed(2)}%`;
        if (cacheEl) cacheEl.style.width = `${cachePct.toFixed(2)}%`;
        if (timeEl) timeEl.textContent = `${formatPlayerTime(cur)} / ${formatPlayerTime(dur)}`;
    };

    const syncVisibility = () => {
        const playlistActive = (settings.videoSourceMode || 'none') !== 'none';
        const visible = settings.enabled && playlistActive && settings.playerBarVisible !== false;
        const collapsed = !!settings.playerBarCollapsed;
        bar.classList.toggle('is-open', visible && !collapsed);
        mini.classList.toggle('is-open', visible && collapsed);
        if (!visible || collapsed) pop.classList.remove('is-open');
        updateTopbarAnchor();
        const cb = document.getElementById('st_ns_player_bar_visible');
        if (cb) {
            cb.checked = settings.playerBarVisible !== false;
            cb.disabled = !playlistActive;
            const lbl = cb.closest('label');
            if (lbl) {
                lbl.classList.toggle('st-ns-disabled-label', !playlistActive);
                lbl.title = playlistActive
                    ? '显示或隐藏消息页顶部视频播放控制器'
                    : '当前为酒馆背景模式，切回播放列表后可调整';
            }
        }
    };

    const refresh = () => {
        const v = document.getElementById('st_ns_bg_video');
        const cur = globalThis.__stNsSmbController?.getCurrentItem?.();
        const isPlaying = Boolean(v && !v.paused && v.readyState >= 2);
        const nameEl = document.getElementById('st_ns_pb_name');
        const dotEl = document.getElementById('st_ns_pb_dot');
        const miniDot = document.getElementById('st_ns_mini_dot');
        const playBtn = document.getElementById('st_ns_pb_play');
        const modeBtn = document.getElementById('st_ns_pb_mode');
        const muteBtn = document.getElementById('st_ns_pb_mute');
        const volEl = document.getElementById('st_ns_pb_vol');

        if (nameEl) {
            let fallbackName = settings.videoResumeName || '';
            if (!fallbackName) {
                try { fallbackName = localStorage.getItem(VIDEO_RESUME_NAME_LS_KEY) || ''; } catch { /* ignore */ }
            }
            if (!fallbackName && settings.videoResumePath) {
                let tail = settings.videoResumePath.split('/').pop() || '';
                for (let i = 0; i < 2 && /%[0-9A-Fa-f]{2}/.test(tail); i++) {
                    try { tail = decodeURIComponent(tail); } catch { break; }
                }
                fallbackName = tail;
            }
            nameEl.textContent = cur?.name || fallbackName || '背景视频就绪';
        }
        dotEl?.classList.toggle('is-playing', isPlaying);
        miniDot?.classList.toggle('is-playing', isPlaying);
        if (playBtn) {
            playBtn.innerHTML = isPlaying ? '<i class="fa-solid fa-pause"></i>' : '<i class="fa-solid fa-play"></i>';
        }
        if (modeBtn) {
            const ord = settings.smbOrder || 'sequence';
            if (ord === 'random') {
                modeBtn.innerHTML = '<i class="fa-solid fa-shuffle"></i>';
                modeBtn.title = '当前：随机播放（点击切换）';
            } else if (ord === 'single') {
                modeBtn.innerHTML = '<i class="fa-solid fa-1"></i>';
                modeBtn.title = '当前：单曲循环（点击切换）';
            } else {
                modeBtn.innerHTML = '<i class="fa-solid fa-repeat"></i>';
                modeBtn.title = '当前：列表循环（点击切换）';
            }
        }
        const muted = !settings.mp4BgSound;
        if (muteBtn) {
            muteBtn.innerHTML = muted ? '<i class="fa-solid fa-volume-xmark"></i>' : '<i class="fa-solid fa-volume-high"></i>';
        }
        if (volEl) {
            volEl.value = String(Math.round((Number(settings.mp4BgVolume) ?? 0.5) * 100));
        }
        const favBtn = document.getElementById('st_ns_pb_fav');
        if (favBtn) {
            const favPl = ensureFavoritePlaylist();
            const isFav = Boolean(cur && favPl.items.some((x) => x.id === cur.id || x.path === cur.path));
            favBtn.classList.toggle('is-fav', isFav);
            favBtn.title = isFav ? '已在「喜欢」列表（点击移出）' : '点击加入「喜欢」列表';
        }
        updateProgress();
        if (pop.classList.contains('is-open')) renderPlaylistPopover();
    };

    const progressWrap = document.getElementById('st_ns_pb_progress_wrap');
    if (progressWrap) {
        const calcRatio = (clientX) => {
            const rect = progressWrap.getBoundingClientRect();
            if (!rect.width) return 0;
            return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
        };
        const seekToRatio = (ratio) => {
            const v = document.getElementById('st_ns_bg_video');
            globalThis.__stNsSmbController?.bypassPrebufferGate?.();
            if (v && Number.isFinite(v.duration) && v.duration > 0) {
                const target = ratio * v.duration;
                v.currentTime = target;
                settings.videoResumeTime = Math.floor(target);
                const cur = globalThis.__stNsSmbController?.getCurrentItem?.();
                if (cur?.path) setSavedProgressForPath(cur.path, settings.videoResumeTime);
                try { localStorage.setItem(VIDEO_RESUME_TIME_LS_KEY, String(settings.videoResumeTime)); } catch { /* ignore */ }
                saveSettingsDebounced();
                v.play().catch(() => {});
            }
            updateProgress(ratio);
        };
        progressWrap.addEventListener('pointerdown', (e) => {
            isDraggingProgress = true;
            progressWrap.classList.add('is-dragging');
            try { progressWrap.setPointerCapture(e.pointerId); } catch { /* ignore */ }
            updateProgress(calcRatio(e.clientX));
        });
        progressWrap.addEventListener('pointermove', (e) => {
            if (!isDraggingProgress) return;
            updateProgress(calcRatio(e.clientX));
        });
        const endDrag = (e) => {
            if (!isDraggingProgress) return;
            isDraggingProgress = false;
            progressWrap.classList.remove('is-dragging');
            seekToRatio(calcRatio(e.clientX));
        };
        progressWrap.addEventListener('pointerup', endDrag);
        progressWrap.addEventListener('pointercancel', () => {
            isDraggingProgress = false;
            progressWrap.classList.remove('is-dragging');
            updateProgress();
        });
    }

    bar.querySelector('.st-ns-pb-title')?.addEventListener('click', () => {
        pop.classList.toggle('is-open');
        if (pop.classList.contains('is-open')) renderPlaylistPopover();
    });
    document.getElementById('st_ns_pb_fav')?.addEventListener('click', () => {
        const cur = globalThis.__stNsSmbController?.getCurrentItem?.();
        if (!cur) {
            showPlayerMiniToast('当前未播放视频', 'warn');
            return;
        }
        const favPl = ensureFavoritePlaylist();
        const existIdx = favPl.items.findIndex((x) => x.id === cur.id || x.path === cur.path);
        if (existIdx >= 0) {
            favPl.items.splice(existIdx, 1);
            showPlayerMiniToast(`已从「喜欢」移出: ${cur.name}`, 'info');
        } else {
            const cleanCopy = { ...cur };
            delete cleanCopy._dispPath;
            delete cleanCopy._dispSrc;
            delete cleanCopy._searchKey;
            favPl.items.push(cleanCopy);
            showPlayerMiniToast(`已加入「喜欢」: ${cur.name}`, 'fav');
        }
        saveSettingsDebounced();
        refresh();
        globalThis.__stNsRefreshPlaylistManager?.();
        if (pop.classList.contains('is-open')) renderPlaylistPopover();
    });
    document.getElementById('st_ns_pb_list_btn')?.addEventListener('click', () => {
        const open = pop.classList.toggle('is-open');
        document.getElementById('st_ns_pb_list_btn')?.classList.toggle('is-active', open);
        if (open) renderPlaylistPopover();
    });
    document.getElementById('st_ns_pb_prev')?.addEventListener('click', () => {
        globalThis.__stNsSmbController?.prev?.();
    });
    document.getElementById('st_ns_pb_next')?.addEventListener('click', () => {
        globalThis.__stNsSmbController?.next?.();
    });
    document.getElementById('st_ns_pb_play')?.addEventListener('click', () => {
        const v = document.getElementById('st_ns_bg_video');
        if (v) {
            globalThis.__stNsSmbController?.bypassPrebufferGate?.();
            if (v.paused) v.play().catch(() => {});
            else v.pause();
            refresh();
        } else {
            globalThis.__stNsSmbController?.start?.(true);
        }
    });
    document.getElementById('st_ns_pb_mute')?.addEventListener('click', () => {
        settings.mp4BgSound = !settings.mp4BgSound;
        const cb = document.getElementById('st_ns_mp4_bg_sound');
        if (cb) cb.checked = settings.mp4BgSound;
        const v = document.getElementById('st_ns_bg_video');
        if (v) v.muted = !settings.mp4BgSound;
        saveSettingsDebounced();
        refresh();
    });
    document.getElementById('st_ns_pb_vol')?.addEventListener('input', (e) => {
        const val = Math.max(0, Math.min(1, Number(e.target.value) / 100));
        settings.mp4BgVolume = val;
        const v = document.getElementById('st_ns_bg_video');
        if (v) {
            v.volume = val;
            if (val > 0 && v.muted && settings.mp4BgSound) v.muted = false;
        }
        const panelVol = document.getElementById('st_ns_mp4_bg_volume');
        if (panelVol) panelVol.value = e.target.value;
        saveSettingsDebounced();
    });
    document.getElementById('st_ns_pb_collapse')?.addEventListener('click', () => {
        settings.playerBarCollapsed = true;
        saveSettingsDebounced();
        syncVisibility();
    });
    mini.addEventListener('click', () => {
        settings.playerBarCollapsed = false;
        saveSettingsDebounced();
        syncVisibility();
    });
    let hideConfirmTimer = 0;
    document.getElementById('st_ns_pb_hide')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const hideBtn = e.currentTarget;
        if (!(hideBtn instanceof HTMLElement)) return;
        if (!hideBtn.classList.contains('is-confirming')) {
            hideBtn.classList.add('is-confirming');
            clearTimeout(hideConfirmTimer);
            hideConfirmTimer = window.setTimeout(() => {
                hideBtn.classList.remove('is-confirming');
            }, 2500);
            showPlayerMiniToast('再点一次隐藏播放控制器', 'info');
            return;
        }
        clearTimeout(hideConfirmTimer);
        hideBtn.classList.remove('is-confirming');
        settings.playerBarVisible = false;
        saveSettingsDebounced();
        syncVisibility();
        if (typeof toastr !== 'undefined') toastr.info('已隐藏顶部视频控制器，可在「酒馆伴侣 → 视频背景」重新开启');
    });

    document.getElementById('st_ns_pb_mode')?.addEventListener('click', () => {
        const orderCycle = ['sequence', 'random', 'single'];
        const curIdx = orderCycle.indexOf(settings.smbOrder || 'sequence');
        settings.smbOrder = orderCycle[(curIdx + 1) % orderCycle.length];
        const panelSel = document.getElementById('st_ns_smb_order');
        if (panelSel) panelSel.value = settings.smbOrder;
        saveSettingsDebounced();
        refresh();
    });

    document.getElementById('st_ns_pop_pl_trigger')?.addEventListener('click', (e) => {
        e.stopPropagation();
        document.getElementById('st_ns_pop_pl_menu')?.classList.toggle('is-open');
    });
    document.addEventListener('click', (e) => {
        const menu = document.getElementById('st_ns_pop_pl_menu');
        const wrap = document.getElementById('st_ns_pop_pl_wrap');
        if (menu?.classList.contains('is-open') && wrap && !wrap.contains(e.target)) {
            menu.classList.remove('is-open');
        }
    });

    document.getElementById('st_ns_pop_pl_play')?.addEventListener('click', () => {
        settings.videoSourceMode = 'playlist';
        const panelMode = document.getElementById('st_ns_video_source_mode');
        if (panelMode) panelMode.value = 'playlist';
        saveSettingsDebounced();
        try { localStorage.setItem(PLAYLIST_ACTIVE_LS_KEY, '1'); } catch { /* ignore */ }
        const activePl = getActivePlaylistObj();
        globalThis.__stNsSmbController?.start?.(true, activePl.items[0]?.id || '');
    });

    document.getElementById('st_ns_pl_close')?.addEventListener('click', () => {
        pop.classList.remove('is-open');
        document.getElementById('st_ns_pb_list_btn')?.classList.remove('is-active');
    });
    document.getElementById('st_ns_pl_refresh')?.addEventListener('click', () => {
        globalThis.__stNsSmbController?.resetInvalidFlags?.();
        renderPlaylistPopover();
        showPlayerMiniToast('已清除失效标签，可重新尝试播放', 'info');
    });

    globalThis.__stNsPlayerBar = { syncVisibility, refresh, updateProgress, toast: showPlayerMiniToast };
    syncVisibility();
    refresh();
}

function installNativeBgCompanionTabs() {
    if (!settings.enabled) return;
    if (globalThis.__stNsBgTabsInstalled) return;
    globalThis.__stNsBgTabsInstalled = true;

    const THUMB_PREFIX = 'st_ns_bg_thumb_v1:';
    const thumbQueue = [];
    let thumbBusy = false;

    const captureVideoThumb = (videoSrc) => new Promise((resolve) => {
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        let done = false;
        const finish = (dataUrl) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
                video.pause();
                video.removeAttribute('src');
                video.load();
            } catch { /* ignore */ }
            resolve(dataUrl || null);
        };
        const timer = setTimeout(() => finish(null), 10000);
        const grabFrame = () => {
            if (done || video.readyState < 2) return;
            try {
                if (!video.videoWidth || !video.videoHeight) return finish(null);
                const canvas = document.createElement('canvas');
                const w = 240;
                const h = Math.max(80, Math.min(360, Math.round((video.videoHeight / video.videoWidth) * w)));
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                if (!ctx) return finish(null);
                ctx.drawImage(video, 0, 0, w, h);
                finish(canvas.toDataURL('image/jpeg', 0.72));
            } catch {
                finish(null);
            }
        };
        video.addEventListener('loadedmetadata', () => {
            try {
                const dur = Number(video.duration);
                if (Number.isFinite(dur) && dur > 0.3) {
                    video.currentTime = Math.min(0.3, dur * 0.15);
                }
                video.play().catch(() => {});
            } catch { /* ignore */ }
        }, { once: true });
        video.addEventListener('seeked', grabFrame);
        video.addEventListener('loadeddata', grabFrame);
        video.addEventListener('canplay', grabFrame);
        video.addEventListener('timeupdate', grabFrame);
        video.addEventListener('error', () => finish(null), { once: true });
        video.src = videoSrc;
    });

    const drainThumbQueue = async () => {
        if (thumbBusy) return;
        thumbBusy = true;
        try {
            while (thumbQueue.length > 0) {
                const task = thumbQueue.shift();
                if (!task || !task.clipper?.isConnected) continue;
                const key = THUMB_PREFIX + task.bgfile;
                let cached = null;
                try { cached = localStorage.getItem(key); } catch { /* ignore */ }
                if (!cached) {
                    cached = await captureVideoThumb(task.src);
                    if (cached) {
                        try { localStorage.setItem(key, cached); } catch { /* ignore */ }
                    }
                }
                if (cached && task.clipper?.isConnected) {
                    task.clipper.classList.remove('lazy-load-background');
                    task.clipper.style.setProperty('--st-ns-thumb', `url("${cached}")`);
                    task.clipper.style.backgroundImage = `url("${cached}")`;
                    task.clipper.dataset.stNsThumbApplied = '1';
                }
            }
        } finally {
            thumbBusy = false;
        }
    };

    const hydrateVideoThumbnails = () => {
        const bgRoot = document.getElementById('Backgrounds');
        if (!bgRoot) return;
        const cards = bgRoot.querySelectorAll('.bg_example[bgfile$=".mp4" i], .bg_example[bgfile$=".webm" i]');
        for (const card of cards) {
            const bgfile = card.getAttribute('bgfile');
            const clipper = card.querySelector('.thumbnail-clipper');
            if (!bgfile || !clipper || clipper.dataset.stNsThumbApplied === '1') continue;
            let cached = null;
            try { cached = localStorage.getItem(THUMB_PREFIX + bgfile); } catch { /* ignore */ }
            if (cached) {
                clipper.classList.remove('lazy-load-background');
                clipper.style.setProperty('--st-ns-thumb', `url("${cached}")`);
                clipper.style.backgroundImage = `url("${cached}")`;
                clipper.dataset.stNsThumbApplied = '1';
                continue;
            }
            const isCustom = card.getAttribute('custom') === 'true';
            const src = isCustom ? bgfile : `backgrounds/${encodeURIComponent(bgfile)}`;
            if (!thumbQueue.some((t) => t.bgfile === bgfile && t.clipper === clipper)) {
                thumbQueue.push({ bgfile, src, clipper });
            }
        }
        if (thumbQueue.length > 0) drainThumbQueue();
    };

    const syncDualBgSelection = () => {
        const bgRoot = document.getElementById('Backgrounds');
        if (!bgRoot) return;
        const cards = bgRoot.querySelectorAll('.bg_example');
        for (const card of cards) {
            const bgfile = card.getAttribute('bgfile') || '';
            const isComp = /\.(mp4|webm)$/i.test(bgfile);
            const selected = isComp
                ? Boolean(settings.companionBgFile && bgfile === settings.companionBgFile)
                : Boolean(settings.nativeBgFile && bgfile === settings.nativeBgFile);
            if (selected) {
                card.dataset.stNsBgSelected = '1';
                card.classList.add('selected-background');
            } else {
                delete card.dataset.stNsBgSelected;
                card.classList.remove('selected-background');
            }
        }
    };

    const ensureSubtabs = () => {
        const bgRoot = document.getElementById('Backgrounds');
        const bgGlobalTab = document.getElementById('bg_global_tab');
        if (!bgRoot || !bgGlobalTab) return;
        if (!bgRoot.dataset.stNsBgTab) {
            bgRoot.dataset.stNsBgTab = 'native';
        }
        if (document.getElementById('st_ns_bg_subtabs')) {
            syncDualBgSelection();
            return;
        }

        const bar = document.createElement('div');
        bar.id = 'st_ns_bg_subtabs';
        bar.className = 'st-ns-bg-subtabs';
        bar.innerHTML = `
            <button type="button" class="st-ns-bg-subtab-btn is-active" data-st-ns-bg-subtab="native">原生</button>
            <button type="button" class="st-ns-bg-subtab-btn" data-st-ns-bg-subtab="companion">伴侣</button>
            <button type="button" class="st-ns-bg-subtab-clear" id="st_ns_bg_clear_companion" title="取消伴侣视频选择，降级回酒馆原生背景">清除伴侣背景</button>
        `;
        bgGlobalTab.insertAdjacentElement('afterbegin', bar);

        bar.addEventListener('click', (e) => {
            if (e.target?.closest?.('#st_ns_bg_clear_companion')) {
                settings.companionBgFile = '';
                settings.companionBgUrl = '';
                saveSettingsDebounced();
                syncDualBgSelection();
                globalThis.__stNsApplyCompanionOrNativeBg?.();
                if (typeof toastr !== 'undefined') toastr.info('已清除伴侣背景，使用酒馆原生背景');
                return;
            }
            const btn = e.target?.closest?.('.st-ns-bg-subtab-btn');
            if (!btn) return;
            const mode = btn.getAttribute('data-st-ns-bg-subtab') || 'native';
            bgRoot.dataset.stNsBgTab = mode;
            bar.querySelectorAll('.st-ns-bg-subtab-btn').forEach((b) => {
                b.classList.toggle('is-active', b === btn);
            });
            if (mode === 'companion') {
                hydrateVideoThumbnails();
            }
            syncDualBgSelection();
        });
        syncDualBgSelection();
    };

    ensureSubtabs();
    const bgMenu = document.getElementById('bg_menu_content');
    const bgCustom = document.getElementById('bg_custom_content');
    const obs = new MutationObserver(() => {
        ensureSubtabs();
        if (document.getElementById('Backgrounds')?.dataset?.stNsBgTab === 'companion') {
            hydrateVideoThumbnails();
        }
    });
    if (bgMenu) obs.observe(bgMenu, { childList: true });
    if (bgCustom) obs.observe(bgCustom, { childList: true });
    document.getElementById('Backgrounds')?.addEventListener('click', (e) => {
        ensureSubtabs();
        const card = e.target?.closest?.('.bg_example');
        if (card) {
            const bgfile = card.getAttribute('bgfile') || '';
            const isCustom = card.getAttribute('custom') === 'true';
            const cssUrl = isCustom ? `url("${bgfile}")` : `url("backgrounds/${encodeURIComponent(bgfile)}")`;
            const isComp = /\.(mp4|webm)$/i.test(bgfile);
            if (isComp) {
                // 卡片右上角 ⋮ 菜单与菜单项（锁定/重命名/删除/加入文件夹）必须交还酒馆原生逻辑：
                // 本监听位于 #Backgrounds 捕获阶段，一旦 stopImmediatePropagation，document 上的委托处理器就收不到事件，
                // 导致视频卡片的 ⋮ 菜单无法展开、菜单项全部失效。
                const inCardMenu = e.target?.closest?.('.mobile-only-menu-toggle, .jg-menu, .jg-button, .BGSampleDelete, .fa-trash, .bg_delete');
                if (!inCardMenu) {
                    // 伴侣标签独立单选：阻止酒馆原生接管本次点击，绝不覆盖原生背景设置也不取消原生卡片选中
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    settings.companionBgFile = bgfile;
                    settings.companionBgUrl = cssUrl;
                    saveSettingsDebounced();
                    syncDualBgSelection();
                    globalThis.__stNsApplyCompanionOrNativeBg?.();
                    return;
                }
            } else {
                settings.nativeBgFile = bgfile;
                settings.nativeBgUrl = cssUrl;
                saveSettingsDebounced();
                // 选择原生背景时不取消伴侣页签选中；若播放列表或伴侣背景正在接管，保持视频优先不闪原生壁纸
                if (settings.enabled && (settings.videoSourceMode !== 'none' || (settings.mp4BgEnabled && settings.companionBgUrl))) {
                    window.setTimeout(() => {
                        syncDualBgSelection();
                        globalThis.__stNsApplyCompanionOrNativeBg?.();
                    }, 30);
                }
            }
            window.setTimeout(syncDualBgSelection, 0);
        }
        if (document.getElementById('Backgrounds')?.dataset?.stNsBgTab === 'companion') {
            hydrateVideoThumbnails();
        }
    }, { capture: true });
}

function init() {
    globalThis.__stNsLoaded = true;
    globalThis.__stNsPendingFullLoad = () => !!pendingFullLoad;
    globalThis.__stNsBootMetrics = bootMetrics;
    eventSource.once(event_types.APP_READY, () => {
        globalThis.__stNsAppReadyFired = true;
        if (bootMetrics && bootMetrics.loaderGoneMs == null) {
            const loaderEl = document.getElementById('loader');
            if (!loaderEl || getComputedStyle(loaderEl).display === 'none') {
                bootMetrics.loaderGoneMs = Math.round(performance.now());
            } else {
                window.setTimeout(() => {
                    if (bootMetrics.loaderGoneMs == null) {
                        bootMetrics.loaderGoneMs = Math.round(performance.now());
                    }
                }, 120);
            }
        }
    });
    // 提前预热 IndexedDB 连接，确保首次拦截 /api/chats/get 时 2ms 内返回尾楼缓存不超时
    openTailCacheDb().catch(() => {});
    loadSettings();
    applyBodyFlags();
    // 同步提前注入 CSS 样式快照、设置首屏截断并安装 CDN 本地缓存与尾楼缓存拦截器
    applyCssSnapshotEarly();
    installChatCompatBridge();
    applyLastChatPreviewEarly();
    applySmartTruncation();
    installCdnLocalCache();
    installTailCacheInstantLoad();
    installAutoRestoreLastChat();
    installAnimatedBgOptimizer();
    installEventStagger();
    installHasSelectorOptimizer();
    installCssSnapshotLifecycle();

    let deferredBootDone = false;
    const runDeferredBoot = () => {
        if (deferredBootDone) return;
        deferredBootDone = true;
        renderSettingsUi();
        installTopVideoPlayerBar();
        installNativeBgCompanionTabs();
        globalThis.__stNsStartStreamResumeNetwork?.();
        fetch('/api/plugins/st-native-smooth-server/status', { credentials: 'same-origin' }).catch(() => {});
    };

    const boot = () => {
        try {
            activateOptimizers();
        } catch (err) {
            console.error('[st-native-smooth] activateOptimizers error', err);
        }
        try {
            installStreamResumeClient(() => settings, { deferNetworkUntilAppReady: true });
        } catch (err) {
            console.error('[st-native-smooth] installStreamResumeClient error', err);
        }
        try {
            installAutoSlimChat();
        } catch (err) {
            console.error('[st-native-smooth] installAutoSlimChat error', err);
        }
        if (globalThis.__stNsAppReadyFired) {
            window.setTimeout(runDeferredBoot, 0);
        } else {
            eventSource.once(event_types.APP_READY, () => window.setTimeout(runDeferredBoot, 0));
            const ensureDeferredBootTimer = window.setInterval(() => {
                if (deferredBootDone) {
                    clearInterval(ensureDeferredBootTimer);
                    return;
                }
                if (globalThis.__stNsAppReadyFired || !document.getElementById('loader') || getComputedStyle(document.getElementById('loader')).display === 'none') {
                    clearInterval(ensureDeferredBootTimer);
                    runDeferredBoot();
                }
            }, 500);
        }
        // 数据库桌宠/提示开屏闸门已绑定至 unlockExtensionsBoot()：在发送按钮解禁时同步移除 data-st-ns-acu-gate 放开 .acu-desk-pet-layer 渲染
        if (!settings.enabled) {
            try { delete document.documentElement.dataset.stNsAcuGate; } catch { /* ignore */ }
        }
        // 桌宠本体防闪：闸门放开(发送按钮解禁)后，若数据库已关闭桌宠，则持续隐藏 .acu-desk-pet 本体（不影响同层 NoticeBubble 提示）
        // 开关状态以数据库 API 为准，记录到本地，下次开屏第 0ms 由 CSS 预隐藏
        {
            const applyAcuPetFlag = (disabled) => {
                try {
                    localStorage.setItem(HIDE_ACU_PET_LS_KEY, disabled ? '1' : '0');
                    if (disabled) document.documentElement.dataset.stNsHideAcuPet = '1';
                    else delete document.documentElement.dataset.stNsHideAcuPet;
                } catch { /* ignore */ }
            };
            if (!document.getElementById('st_ns_hide_acu_pet_css')) {
                const petCss = document.createElement('style');
                petCss.id = 'st_ns_hide_acu_pet_css';
                petCss.textContent = 'html[data-st-ns-hide-acu-pet="1"] .acu-desk-pet{display:none!important;}';
                document.head.appendChild(petCss);
            }
            const pollAcuPet = () => {
                if (!settings.enabled) return;
                try {
                    const feat = globalThis.AutoCardUpdaterAPI?.features;
                    const f = feat?.getAll?.() ?? feat?.get?.();
                    if (typeof f?.desktopPetEnabled === 'boolean') applyAcuPetFlag(!f.desktopPetEnabled);
                } catch { /* ignore */ }
            };
            setInterval(pollAcuPet, 2000);
            pollAcuPet();
        }
        const syncQraBootState = () => {
            try {
                localStorage.setItem(QRA_ENABLED_LS_KEY, document.body.classList.contains('qra-enabled') ? '1' : '0');
            } catch { /* ignore */ }
        };
        eventSource.once(event_types.APP_READY, () => setTimeout(syncQraBootState, 6000));
        setTimeout(syncQraBootState, 18000);

        // 修复 JS-Slash-Runner 角色脚本 store 在启动/刷新竞态时缓存空脚本的问题：
        // 若当前角色卡本身带有 tavern_helper.scripts，但 TavernHelper.getScriptTrees({ type: 'character' }) 为空，
        // 说明其 avatar 未变化导致监听器跳过更新；仅唤醒其内部监听器刷新角色脚本树，不触发其余扩展。
        let healingCharScripts = false;
        let healPollTimer = 0;
        const healThCharacterScripts = async () => {
            if (!settings.enabled || healingCharScripts) return false;
            try {
                const ctx = globalThis.SillyTavern?.getContext?.();
                const chid = ctx?.characterId ?? (typeof this_chid !== 'undefined' ? this_chid : undefined);
                const grp = ctx?.groupId ?? selected_group;
                const chars = ctx?.characters || characters;
                if (grp || chid === undefined || chid === null) return false;
                const ch = chars?.[chid];
                const rawScripts = ch?.data?.extensions?.tavern_helper?.scripts;
                if (!Array.isArray(rawScripts) || rawScripts.length === 0) return false;
                const th = globalThis.TavernHelper;
                if (!th || typeof th.getScriptTrees !== 'function') return false;
                const curTrees = th.getScriptTrees({ type: 'character' });
                if (Array.isArray(curTrees) && curTrees.length > 0) return true;
                const es = ctx?.eventSource || eventSource;
                const evKey = ctx?.event_types?.CHAT_CHANGED || event_types.CHAT_CHANGED;
                const ls = es?.events?.[evKey] || [];
                const fn = ls.find((f) => {
                    const s = String(f);
                    return s.includes('.avatar') && s.includes('.value!==');
                });
                if (!fn || !ch.avatar) return false;
                healingCharScripts = true;
                const origAvatar = ch.avatar;
                ch.avatar = `${origAvatar}__st_ns_refresh`;
                try { fn(); } catch { /* ignore */ }
                await new Promise((r) => setTimeout(r, 30));
                ch.avatar = origAvatar;
                try { fn(); } catch { /* ignore */ }
                await new Promise((r) => setTimeout(r, 200));
                const afterTrees = th.getScriptTrees({ type: 'character' });
                return Array.isArray(afterTrees) && afterTrees.length > 0;
            } catch {
                return false;
            } finally {
                healingCharScripts = false;
            }
        };
        const scheduleHealThCharacterScripts = () => {
            if (healPollTimer) clearTimeout(healPollTimer);
            let tries = 0;
            const step = async () => {
                healPollTimer = 0;
                const done = await healThCharacterScripts();
                if (!done && tries < 30) {
                    tries += 1;
                    healPollTimer = window.setTimeout(step, 2000);
                }
            };
            healPollTimer = window.setTimeout(step, 1200);
        };
        eventSource.on(event_types.CHAT_CHANGED, scheduleHealThCharacterScripts);
        eventSource.once(event_types.APP_READY, scheduleHealThCharacterScripts);
    };

    if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(boot, { timeout: 600 });
    } else {
        setTimeout(boot, 50);
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
    init();
}
