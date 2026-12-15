import { extension_settings } from '../../../extensions.js';
import { eventSource, event_types } from '../../../events.js';
import { power_user } from '../../../power-user.js';
import { saveSettingsDebounced, showMoreMessages, chat, chat_metadata, characters, this_chid, printMessages, getCurrentChatId, getRequestHeaders, selectCharacterById, openCharacterChat } from '../../../../script.js';
import { selected_group, openGroupById } from '../../../group-chats.js';
import { background_settings } from '../../../backgrounds.js';
import { getActiveLoaderHandles } from '../../../action-loader.js';
import { installStreamResumeClient } from './stream-resume-client.js';

const EXTENSION_NAME = 'st-native-smooth';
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
try {
    if (localStorage.getItem(PLAYLIST_ACTIVE_LS_KEY) === '1') {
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
const CSS_SNAPSHOT_KEY = withUserScope('st_native_smooth_css_snapshot_v1');
const CSS_SNAPSHOT_IDB_KEY = '__css_snapshot_v1__';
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
};

let settings = { ...DEFAULT_SETTINGS };
let cleanupFns = [];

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
    const LAST_KB_HEIGHT_KEY = 'st_ns_last_kb_h_v1';
    const readSavedKbHeight = () => {
        try {
            const val = parseInt(localStorage.getItem(LAST_KB_HEIGHT_KEY) || '0', 10);
            return Number.isFinite(val) && val >= 180 && val <= 520 ? val : 0;
        } catch {
            return 0;
        }
    };
    const saveKbHeight = (px) => {
        if (!Number.isFinite(px) || px < 180 || px > 520) return;
        if (Math.abs(px - cachedKbHeight) < 8 && cachedKbHeight > 0) return;
        cachedKbHeight = px;
        try { localStorage.setItem(LAST_KB_HEIGHT_KEY, String(px)); } catch { /* ignore */ }
    };
    let cachedKbHeight = readSavedKbHeight();
    let lastImeLiftPx = -1;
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
        if (curW <= 0 || curW > 1000 || cachedKbHeight <= 0) return;
        if (wasKbOpen || isKeyboardCurrentlyOpen()) return;
        const now = Date.now();
        // 仅允许真实用户点击主输入框（650ms 内）触发预抬升，拦截启动/切聊天/发消息等 JS 自动 .focus()
        if (!lastMainTextareaPointerTouch || (now - lastMainTextareaPointerAt) > 650) return;
        kbClosingUntil = 0;
        preLiftActiveUntil = now + 400;
        setImeLift(cachedKbHeight);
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

    const setImeLift = (px) => {
        const next = Math.max(0, Math.round(px || 0));
        if (next === lastImeLiftPx) return;
        lastImeLiftPx = next;
        setRootFlag('stNsImeLifting', next > 0);
        const doc = document.documentElement;
        // 始终写入行内变量：即使旧样式快照/SSR 中残留了 :root 的 --st-ns-ime-lift，
        // 行内 0px 也能覆盖它，避免收起键盘后输入框仍停在缓存抬升位置
        doc.style.setProperty('--st-ns-ime-lift', `${next}px`);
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
        if (!settings.enabled || !settings.imeGuard) return;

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
        // 若 visualViewport 已贴合视口底边（gap <= 24px），说明软键盘必定已收起，顺便校准被地址栏伸缩污染的 baselineHeight
        if (visualBottomGap <= 24 && currentH > 0 && winH > 0 && Math.abs(currentH - winH) <= 24) {
            baselineHeight = Math.max(currentH, winH);
        }
        const refH = Math.max(baselineHeight, winH);
        const isKbOpenNow = currentH > 0 && visualBottomGap > 24 && (
            visualBottomGap > 90
            || (refH > 0 && currentH < refH - KB_OPEN_THRESHOLD)
        );
        const kbJustOpened = isKbOpenNow && !wasKbOpen;
        const kbJustClosed = !isKbOpenNow && wasKbOpen;
        wasKbOpen = isKbOpenNow;

        if (kbJustOpened) {
            otherKbDismissed = false;
            const ae = document.activeElement;
            if (isNonMainTextInput(ae) || isVisibleNonMainIframe(ae)) {
                clearOtherInputPending();
                if (isVisibleNonMainIframe(ae)) iframeKeyboardOpen = true;
            }
        } else if (kbJustClosed) {
            // 软键盘收起瞬间：立即释放隐藏锁，并在主输入框仍保留假焦点时主动 blur，避免下次点击不触发 focusin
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
        clearVisualSheldOverrides(getSheldEl());

        if (doc.style.getPropertyValue('--st-ns-vv-h')) {
            doc.style.removeProperty('--st-ns-vv-h');
        }

        if (isMobileWidth && isKbOpenNow && currentH > 0) {
            clearPreLiftState();
            if (!minKbVvHeight || currentH < minKbVvHeight) {
                minKbVvHeight = currentH;
            }
            const nowTs = Date.now();
            const kbStartingToClose = (minKbVvHeight > 0 && currentH > minKbVvHeight + 16) || nowTs < kbClosingUntil;
            if (minKbVvHeight > 0 && currentH > minKbVvHeight + 16) {
                kbClosingUntil = nowTs + 320;
            }
            // 计算底部相对当前 visualViewport 底边的实际上升距离（自动抵消浏览器可能带来的 vvTop 偏移）
            const liftPx = kbStartingToClose ? 0 : Math.max(0, Math.round(winH - (currentH + vvTop)));
            if (!kbStartingToClose && liftPx >= 150 && liftPx <= (winH || refH) * 0.72) {
                saveKbHeight(liftPx);
            }
            if (liftPx > 0 && (isMainFocused || document.activeElement === textarea)) {
                setImeLift(liftPx);
            } else {
                setImeLift(0);
                if (kbStartingToClose) setKbChatPad(0);
            }
            lastVvHeight = currentH;
            if (isMobileWidth && (window.scrollY || window.scrollX || doc.scrollTop)) {
                try { window.scrollTo(0, 0); } catch { /* ignore */ }
            }
        } else {
            minKbVvHeight = 0;
            kbClosingUntil = 0;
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

        // 仅当焦点在酒馆主输入框时锁定最大高度避免 dvh 抖动
        if (isMainFocused && currentH > 0) {
            const maxH = Math.max(84, Math.min(220, Math.round(currentH * 0.34)));
            const nextMaxH = `${maxH}px`;
            if (doc.style.getPropertyValue('--st-ns-textarea-max-h') !== nextMaxH) {
                doc.style.setProperty('--st-ns-textarea-max-h', nextMaxH);
            }
        }

        // 键盘稳态后再异步给 #chat 底部垫片留白（供用户自主上滑查看被遮住的尾楼），不重排全页 --doc-height
        clearTimeout(docHeightSettleTimer);
        docHeightSettleTimer = window.setTimeout(() => {
            if (!wasKbOpen) {
                commitDocHeight(winH || currentH);
                setKbChatPad(0);
            } else if (isMobileWidth) {
                const padLift = Math.max(0, lastImeLiftPx);
                setKbChatPad(padLift > 0 ? padLift : 0);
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

    const onVisualViewportChange = () => {
        if (!settings.enabled || !settings.imeGuard) return;
        markImeAnimating(180);
        syncViewportMetrics();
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
    window.addEventListener('focus', scheduleFocusReconcile, { passive: true });
    window.addEventListener('blur', onWindowBlur, { passive: true });

    if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', onVisualViewportChange, { passive: true });
        window.visualViewport.addEventListener('scroll', onVisualViewportChange, { passive: true });
    }
    window.addEventListener('resize', onVisualViewportChange, { passive: true });

    // 初始化一次稳定高度变量与 resizes-visual 分离模式
    syncViewportMetaMode((window.innerWidth || 0) <= 1000);
    scheduleViewportSync();

    return () => {
        clearPreLiftState();
        clearTimeout(vvSettleSyncTimer);
        vvSettleSyncTimer = 0;
        syncViewportMetaMode(false);
        setImeLift(0);
        setKbChatPad(0);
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
        setRootFlag('stNsImeAnim', false);
        setRootFlag('stNsKbOpen', false);
        setRootFlag('stNsOtherFocus', false);
        document.documentElement.style.removeProperty('--st-ns-vv-h');
        document.documentElement.style.removeProperty('--st-ns-textarea-max-h');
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
    // 仅对“已被真实测量过”的楼层打上 data-st-ns-cv="1" 后才启用 content-visibility:auto，
    // 这样离屏跳过时使用的就是真实高度，滚回视野不会突然撑开导致尾楼被推走。
    const mesHeightIo = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
        for (const entry of entries) {
            const el = entry.target;
            if (!el || el.classList?.contains('last_mes')) continue;
            const h = Math.round(entry.boundingClientRect?.height || 0);
            if (h <= 40) continue;
            // contain-intrinsic-size 作用于内容盒，而 boundingClientRect 含 padding；减去上下 padding 避免每次测量累积 20px 漂移
            let padV = 0;
            try {
                const cs = getComputedStyle(el);
                padV = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
            } catch { /* ignore */ }
            const contentH = Math.max(1, Math.round(h - padV));
            // 注意不能用 contain-intrinsic-size: auto <h>px：auto 会优先使用浏览器记住的旧尺寸（可能是 20px 的塌陷值），
            // 必须写成固定 <h>px，离屏跳过时才严格等于真实测量高度
            el.style.setProperty('contain-intrinsic-size', `${contentH}px`);
            if (!entry.isIntersecting && el.dataset.stNsCv !== '1') {
                el.dataset.stNsCv = '1';
            }
        }
    }, { root: chatEl, rootMargin: '600px 0px' }) : null;
    const observedMesSet = new WeakSet();
    const scanMesForHeight = () => {
        if (!mesHeightIo) return;
        const list = chatEl.querySelectorAll(':scope > .mes:not(.last_mes)');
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
        let el = (anchorMesEl && anchorMesEl.isConnected) ? anchorMesEl : findAnchorAtViewport();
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
    const cap = Math.max(10, Number(settings.smartTruncationCount) || 25);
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
        if (settings.enabled && settings.smartTruncation && settings.instantLastFloor) {
            const cap = Math.max(10, Number(settings.smartTruncationCount) || 25);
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
    return `${USER_SCOPE_ID}::${avatarUrl || ''}::${cleanFile}`;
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
                const data = await res.json();
                if (!Array.isArray(data) || data.length === 0) {
                    self.postMessage({ reqId, type: 'done', empty: true, chatRev });
                    return;
                }
                const header = data[0];
                const total = data.length - 1;
                if (mode === 'tail') {
                    const tail = data.slice(1).slice(-(tailCount || 6));
                    self.postMessage({ reqId, type: 'tail', header, tail, totalCount: total, chatRev });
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
                    self.postMessage({ reqId, type: 'chunk', header, messages: normalizeSlice(data.slice(1)), isLast: true, chatRev });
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
                cb.resolve(emptyArr);
            } else if (msg.type === 'tail') {
                jsonWorkerCallbacks.delete(msg.reqId);
                cb.resolve({ header: msg.header, tail: msg.tail, totalCount: msg.totalCount, chatRev: msg.chatRev || '' });
            } else if (msg.type === 'chunk') {
                if (msg.chatRev && !cb.chatRev) cb.chatRev = msg.chatRev;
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
    idbSetTail(key, {
        header,
        tail: chat.slice(-TAIL_CACHE_COUNT),
        totalCount: chat.length,
        updatedAt: Date.now(),
    });
}

function installTailCacheInstantLoad() {
    if (globalThis.__stNsTailFetchInstalled) return;
    globalThis.__stNsTailFetchInstalled = true;

    const origFetch = globalThis.fetch.bind(globalThis);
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
            if (reloadedRev) {
                const revMap = globalThis.__stNsChatRevMap instanceof Map
                    ? globalThis.__stNsChatRevMap
                    : (globalThis.__stNsChatRevMap = new Map());
                if (isGroup) {
                    revMap.set(`groupFile:${String(curFile).replace(/\.jsonl$/i, '')}`, reloadedRev);
                } else if (ch?.avatar) {
                    revMap.set(`char:${String(ch.avatar)}:${String(curFile)}`, reloadedRev);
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
            if (tailOnlyCorruptedKey === tKey) tailOnlyCorruptedKey = '';
            if (fullHeader && fullMessages.length > 0) {
                idbSetTail(tKey, {
                    header: fullHeader,
                    tail: fullMessages.slice(-TAIL_CACHE_COUNT),
                    totalCount: fullMessages.length,
                    updatedAt: Date.now(),
                }).catch(() => {});
            }
        }

        if (chatEl) {
            chatEl.innerHTML = '';
            applySmartTruncation();
            await printMessages();
            // 重绘后补发 CHAT_LOADED，让前端助手重新挂载 ```html 楼层为 iframe
            emitChatLoadedAfterRerender();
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
            const emitPromise = Promise.resolve(eventSource.emit(event_types.CHAT_CHANGED, getCurrentChatId()))
                .catch((err) => console.warn('[st-native-smooth] 安全重载同步 CHAT_CHANGED 异常:', err));
            await Promise.race([
                emitPromise,
                new Promise((r) => setTimeout(r, 1500)),
            ]);
        } catch { /* ignore */ }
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
            if (!fullData) {
                const res = await origFetch(input, init);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                loadedRev = res.headers.get('X-ST-NS-Chat-Rev') || '';
                fullData = await res.json();
            } else {
                loadedRev = String(fullData.__stNsChatRev || '');
            }

            if (loadedRev && loadInfo?.avatar && loadInfo?.file) {
                const mapRef = globalThis.__stNsChatRevMap;
                if (mapRef instanceof Map) {
                    mapRef.set(`char:${String(loadInfo.avatar)}:${String(loadInfo.file)}`, loadedRev);
                }
            }

            if (Array.isArray(fullData) && fullData.length > 0) {
                const fullHeader = fullData[0];
                const fullMessages = fullData.slice(1);

                const saveTailIdle = () => {
                    idbSetTail(loadInfo.key, {
                        header: fullHeader,
                        tail: fullMessages.slice(-TAIL_CACHE_COUNT),
                        totalCount: fullMessages.length,
                        updatedAt: Date.now(),
                    });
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
                    if (!globalThis.__stNsUserBootScrolled) {
                        const cEl = document.getElementById('chat');
                        if (cEl) cEl.scrollTop = cEl.scrollHeight;
                    }

                    for (const k of Object.keys(chat_metadata)) delete chat_metadata[k];
                    Object.assign(chat_metadata, fullHeader?.chat_metadata ?? {});

                    // Worker 已完成 extra.media 归一化，直接原位替换为完整消息数组（避免展开运算符在超长聊天时栈溢出）
                    chat.length = 0;
                    for (let i = 0; i < fullMessages.length; i++) {
                        chat.push(fullMessages[i]);
                    }

                    // 仅当缓存尾楼与服务器最新一条不一致时才重绘尾楼；一致时原地校准 mesid，避免闪烁或重载 iframe
                    loadInfo.domReplaced = true;
                    const chatEl = document.getElementById('chat');
                    const serverLastFp = getLastMesFingerprint(fullMessages[fullMessages.length - 1]);
                    const totalMismatch = loadInfo.cachedTotal !== null && loadInfo.cachedTotal !== fullMessages.length;
                    const lastMismatch = !!(loadInfo.cachedLastFp && serverLastFp !== loadInfo.cachedLastFp);
                    const tailChanged = totalMismatch || lastMismatch;
                    globalThis.__stNsTailReprint = tailChanged;

                    if (chatEl) {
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
                        } else {
                            chatEl.innerHTML = '';
                            applySmartTruncation();
                            await printMessages();
                            // 重绘后补发 CHAT_LOADED，让前端助手重新挂载 ```html 楼层为 iframe
                            emitChatLoadedAfterRerender();
                            saveTailIdle();
                        }
                    }

                    if (!isStillTargetChat()) return;

                    // 派发 CHAT_CHANGED 让数据库等插件同步全量数据：
                    // 1) 800ms 后解锁发送锁，避免被慢网络监听器长期锁死；
                    // 2) 若 CHAT_CHANGED 仍在执行，保持“插件视图同步中”提示直至真正完成（上限 15s），避免“假就绪”期间主线程仍在跑导致按钮无响应
                    let emitSettled = false;
                    const emitPromise = Promise.resolve(eventSource.emit(event_types.CHAT_CHANGED, getCurrentChatId()))
                        .catch((err) => console.warn('[st-native-smooth] 同步 CHAT_CHANGED 异常:', err))
                        .finally(() => { emitSettled = true; });
                    await Promise.race([
                        emitPromise,
                        new Promise((r) => setTimeout(r, 3500)),
                    ]);

                    if (pendingFullLoad?.token === loadInfo.token) {
                        pendingFullLoad = null;
                        try { globalThis.__stNsSyncStreamResume?.(); } catch { /* ignore */ }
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

    globalThis.fetch = async function (input, init) {
        const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
        if (method !== 'POST') {
            return origFetch(input, init);
        }
        const urlStr = typeof input === 'string' ? input : (input?.url || '');
        const urlPath = urlStr.split('?')[0];
        const isChatSaveEndpoint = urlPath.endsWith('/api/chats/save') || urlPath.endsWith('/api/chats/group/save');
        const isChatGetEndpoint = urlPath.endsWith('/api/chats/get');
        if (!isChatSaveEndpoint && !isChatGetEndpoint) {
            return origFetch(input, init);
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
            if (pendingFullLoad || activeChatGetInFlight > 0 || isTailPreviewOnly || isTailOnlyLocked || isStreamFsmLocked || isTailSliceSave) {
                console.debug('[st-native-smooth] 已拦截受保护状态下的 saveChat，保护原聊天文件不被覆盖');
                if (isTailSliceSave && !pendingFullLoad) {
                    const nowTs = Date.now();
                    if (nowTs - (globalThis.__stNsLastTailSliceReloadAt || 0) > 8000) {
                        globalThis.__stNsLastTailSliceReloadAt = nowTs;
                        try { setTailSyncStatus('syncing', '⚡ 检测到尾楼残片，正在从服务端同步完整聊天...'); } catch { /* ignore */ }
                        setTimeout(() => {
                            try { globalThis.__stNsReloadCurrentChatFromServer?.(); } catch { /* ignore */ }
                        }, 0);
                    }
                }
                return new Response(JSON.stringify({ result: 'ok' }), {
                    status: 200,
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
                const t0 = performance.now();
                try { globalThis.__stNsOnChatLoadingStart?.('native_chat_get'); } catch { /* ignore */ }
                activeChatGetInFlight++;
                let res;
                try {
                    res = await origFetch(input, init);
                } finally {
                    activeChatGetInFlight = Math.max(0, activeChatGetInFlight - 1);
                }
                recordStartupApi(urlStr, performance.now() - t0);
                if (res.ok) {
                    const hdrRev = res.headers.get('X-ST-NS-Chat-Rev');
                    if (hdrRev) setChatRev(`char:${String(body.avatar_url)}:${String(body.file_name)}`, hdrRev);
                    res.clone().json().then((data) => {
                        if (Array.isArray(data) && data.length > 1) {
                            idbSetTail(key, {
                                header: data[0],
                                tail: data.slice(1).slice(-TAIL_CACHE_COUNT),
                                totalCount: data.length - 1,
                                updatedAt: Date.now(),
                            });
                            setTailSyncStatus('ready', '✅ 已建立尾楼秒开缓存，下次切换可秒开');
                        } else {
                            setTailSyncStatus('hidden', '');
                        }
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

        // 2.2 乐观锁 X-ST-NS-Chat-Rev：对正常放行的 saveChat 附加版本号，并处理 409 版本冲突
        let saveChatRevKey = '';
        let nextInit = init;
        if (method === 'POST' && isChatSaveEndpoint && typeof init?.body === 'string') {
            try {
                const saveBody = JSON.parse(init.body);
                if (saveBody?.force !== true) {
                    if (urlPath.endsWith('/api/chats/save') && saveBody?.avatar_url && saveBody?.file_name) {
                        saveChatRevKey = `char:${String(saveBody.avatar_url)}:${String(saveBody.file_name)}`;
                    } else if (urlPath.endsWith('/api/chats/group/save') && saveBody?.id) {
                        saveChatRevKey = `groupFile:${String(saveBody.id).replace(/\.jsonl$/i, '')}`;
                    }
                    const expectedRev = getChatRev(saveChatRevKey);
                    if (expectedRev) {
                        const mergedHeaders = serializeHeaders(init?.headers);
                        mergedHeaders['X-ST-NS-Chat-Rev'] = expectedRev;
                        nextInit = { ...init, headers: mergedHeaders };
                    }
                }
            } catch { /* ignore */ }
        }

        const tApi = performance.now();
        const res = await origFetch(input, nextInit);
        if (saveChatRevKey) {
            if (res.ok) {
                const newRev = res.headers.get('X-ST-NS-Chat-Rev');
                if (newRev) setChatRev(saveChatRevKey, newRev);
            } else if (res.status === 409) {
                res.clone().json().then((errBody) => {
                    const guardCode = String(errBody?.error || '');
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
                if (plainRev && typeof init?.body === 'string') {
                    try {
                        const reqObj = JSON.parse(init.body);
                        if (urlPath.endsWith('/api/chats/get') && reqObj?.avatar_url && reqObj?.file_name) {
                            setChatRev(`char:${String(reqObj.avatar_url)}:${String(reqObj.file_name)}`, plainRev);
                        } else if (urlPath.endsWith('/api/chats/group/get') && reqObj?.id) {
                            setChatRev(`groupFile:${String(reqObj.id).replace(/\.jsonl$/i, '')}`, plainRev);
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
                        chatRevMap.delete(`char:${String(av)}:${String(fn)}`);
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

    document.addEventListener('keydown', (e) => {
        if (!isBlockedByPendingOrPreview()) return;
        const target = e.target;
        if (!(target instanceof Element) || target.id !== 'send_textarea') return;
        if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing) {
            blockSendAction(e);
        }
    }, { capture: true });

    // 4. 聊天更新后自动刷新尾楼缓存，保证下次打开即最新楼层
    let cacheTimer = 0;
    const scheduleTailRefresh = () => {
        if (pendingFullLoad) return;
        clearTimeout(cacheTimer);
        cacheTimer = window.setTimeout(saveCurrentChatTailDebounced, 400);
    };
    eventSource.on(event_types.MESSAGE_SENT, scheduleTailRefresh);
    eventSource.on(event_types.MESSAGE_RECEIVED, scheduleTailRefresh);
    eventSource.on(event_types.MESSAGE_EDITED, scheduleTailRefresh);
    eventSource.on(event_types.MESSAGE_DELETED, scheduleTailRefresh);
    eventSource.on(event_types.MESSAGE_SWIPED, scheduleTailRefresh);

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

    let guardedMes = null;
    let releaseTimer = 0;

    const releaseGuard = () => {
        clearTimeout(releaseTimer);
        releaseTimer = 0;
        if (guardedMes) {
            guardedMes.style.minHeight = '';
            guardedMes = null;
        }
    };

    const scrollToEditTarget = (mes, force = false) => {
        if (!mes || !chatEl.contains(mes)) return;
        const ta = mes.querySelector('#curEditTextarea, .edit_textarea');
        const target = ta || mes;
        const chatRect = chatEl.getBoundingClientRect();
        const rect = target.getBoundingClientRect();
        const outOfView = rect.bottom < chatRect.top + 24 || rect.top > chatRect.bottom - 24;
        if (force || outOfView) {
            chatEl.scrollTop += (rect.top - chatRect.top - 16);
        }
    };

    let anchorRaf = 0;
    const keepEditAnchored = (mes, durationMs = 1200) => {
        if (anchorRaf) cancelAnimationFrame(anchorRaf);
        const start = performance.now();
        const step = () => {
            anchorRaf = 0;
            if (!mes || !chatEl.contains(mes) || !mes.querySelector('.edit_textarea')) return;
            const ta = mes.querySelector('#curEditTextarea, .edit_textarea');
            const target = ta || mes;
            const chatRect = chatEl.getBoundingClientRect();
            const rect = target.getBoundingClientRect();
            const outOfView = rect.bottom < chatRect.top + 24 || rect.top > chatRect.bottom - 24;
            if (outOfView) {
                chatEl.scrollTop += (rect.top - chatRect.top - 16);
            }
            if (performance.now() - start < durationMs) {
                anchorRaf = requestAnimationFrame(step);
            }
        };
        anchorRaf = requestAnimationFrame(step);
    };

    const lockBeforeEdit = (mes) => {
        if (!mes || !chatEl.contains(mes)) return;
        releaseGuard();
        const h = mes.offsetHeight;
        if (h > 120) {
            guardedMes = mes;
            mes.style.minHeight = `${h}px`;
            releaseTimer = window.setTimeout(() => {
                if (guardedMes === mes && mes.querySelector('.edit_textarea')) {
                    guardedMes.style.minHeight = `${Math.max(chatEl.clientHeight, 320)}px`;
                } else {
                    releaseGuard();
                }
                scrollToEditTarget(mes, true);
                keepEditAnchored(mes, 1500);
            }, 180);
        }
    };

    const onClickCapture = (e) => {
        if (!settings.enabled) return;
        const editBtn = e.target?.closest?.('.mes_edit');
        if (editBtn) {
            lockBeforeEdit(editBtn.closest('#chat > .mes'));
            return;
        }
        if (e.detail >= 2) {
            const mes = e.target?.closest?.('#chat > .mes');
            if (mes && !mes.querySelector('.edit_textarea')) {
                lockBeforeEdit(mes);
            }
        }
    };

    let lastHandledTa = null;
    const mo = typeof MutationObserver === 'function' ? new MutationObserver(() => {
        if (!settings.enabled) return;
        const ta = chatEl.querySelector('#curEditTextarea, .edit_textarea');
        if (ta && ta !== lastHandledTa) {
            lastHandledTa = ta;
            const mes = ta.closest('#chat > .mes');
            requestAnimationFrame(() => {
                // 先在仍保留原 minHeight 时对齐到 ta，避免缩水跌回顶部唤醒大量离屏消息
                scrollToEditTarget(mes, true);
                if (guardedMes === mes) {
                    clearTimeout(releaseTimer);
                    releaseTimer = 0;
                    guardedMes.style.minHeight = `${Math.max(chatEl.clientHeight, 320)}px`;
                    scrollToEditTarget(mes, true);
                }
                keepEditAnchored(mes, 1500);
            });
        } else if (!ta) {
            lastHandledTa = null;
            releaseGuard();
            if (anchorRaf) {
                cancelAnimationFrame(anchorRaf);
                anchorRaf = 0;
            }
        }
    }) : null;

    chatEl.addEventListener('click', onClickCapture, { capture: true, passive: true });
    if (mo) mo.observe(chatEl, { childList: true, subtree: true });

    return () => {
        releaseGuard();
        if (anchorRaf) cancelAnimationFrame(anchorRaf);
        chatEl.removeEventListener('click', onClickCapture, { capture: true });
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
                <div class="st-ns-row" style="margin-bottom:2px;">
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
                    <span>上滑接近顶部自动无感加载历史消息</span>
                </label>
                <div class="st-ns-desc">打开聊天时瞬开最后 2 楼并静默补齐；往上翻历史记录时自动预加载，无需手动点击按钮。</div>
                <div class="st-ns-row">
                    <label for="st_ns_truncation_count">首屏最多渲染消息数</label>
                    <select id="st_ns_truncation_count" class="text_pole" style="width: auto; min-width: 110px;">
                        <option value="15" ${settings.smartTruncationCount === 15 ? 'selected' : ''}>15 条（极速）</option>
                        <option value="25" ${settings.smartTruncationCount === 25 ? 'selected' : ''}>25 条（推荐）</option>
                        <option value="40" ${settings.smartTruncationCount === 40 ? 'selected' : ''}>40 条</option>
                        <option value="60" ${settings.smartTruncationCount === 60 ? 'selected' : ''}>60 条</option>
                    </select>
                </div>
                <div class="st-ns-desc">限制几十 MB 超大聊天打开时的首屏渲染数，历史消息可点上方“显示更多消息”按需加载。</div>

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

function installEventStagger() {
    if (globalThis.__stNsEventStaggerInstalled || !eventSource || typeof eventSource.emit !== 'function') return;
    globalThis.__stNsEventStaggerInstalled = true;

    const origEmit = eventSource.emit.bind(eventSource);
    const activeEventTokens = new Map();
    const yieldFrame = (extraMs = 0) => new Promise((resolve) => {
        if (extraMs > 0) {
            setTimeout(() => {
                if (typeof requestAnimationFrame === 'function') {
                    requestAnimationFrame(() => setTimeout(resolve, 0));
                } else {
                    resolve();
                }
            }, extraMs);
            return;
        }
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => setTimeout(resolve, 0));
        } else {
            setTimeout(resolve, 16);
        }
    });

    // 前端助手 (JS-Slash-Runner) 的 better_message_to_load 会监听以下事件，并根据 power_user.chat_truncation
    // 删除 #chat 中多余的旧楼层。我们为了秒开把 chat_truncation 设为 2，若不加保护，每次发送/生成结束/删除楼层都会：
    // 1) 把 DOM 裁剪到只剩最后 2 条 → 页面高度骤减，视角跳到很上面、尾楼被推走；
    // 2) 被删楼层的 iframe runtime 仍留在前端助手 store 中，之后滚回去重加载时被判定“已渲染”而不再挂载 iframe，
    //    导致召回等 ```html 楼层变成原始代码块（半截前端代码）。
    // 因此在派发这些事件期间临时抬高 chat_truncation（让前端助手的裁剪成为 no-op），事件链结束后恢复。
    const TRUNCATION_GUARD_EVENTS = new Set([
        event_types.USER_MESSAGE_RENDERED,
        event_types.CHARACTER_MESSAGE_RENDERED,
        event_types.MESSAGE_DELETED,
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

    const isStartupBusy = () => {
        if (!appReadyAt) return true;
        if (performance.now() - appReadyAt < 8000) return true;
        if (globalThis.__stNsChatSyncing) return true;
        if (typeof globalThis.__stNsPendingFullLoad === 'function' && globalThis.__stNsPendingFullLoad()) return true;
        return false;
    };

    let unlockAudioAttached = false;
    const clearBlurFill = () => {
        const oldBlur = document.getElementById('st_ns_bg_blur_fill');
        if (oldBlur) oldBlur.remove();
    };

    const setBlurFill = (posterDataUrl) => {
        if (!posterDataUrl) {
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
        if (img.src !== posterDataUrl) {
            img.src = posterDataUrl;
        }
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
            if (nextEl.videoWidth > 0) applyVideoFitAndRotation(nextEl);
        }, { once: true });
        nextEl.addEventListener('loadeddata', () => {
            nextEl.dataset.stNsPrewarmReady = '1';
            if (nextEl.videoWidth > 0) applyVideoFitAndRotation(nextEl);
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

            let compSavedTime = getSavedProgressForPath(compKey);
            const compCache = readPosterCache(COMP_POSTER_CACHE_LS_KEY);
            if (compCache?.path === compKey && Number.isFinite(compCache.time) && compCache.time >= 0) {
                compSavedTime = compCache.time;
            } else {
                try {
                    const rawMeta = localStorage.getItem(VIDEO_RESUME_POSTER_META_LS_KEY);
                    if (rawMeta) {
                        const meta = JSON.parse(rawMeta);
                        if (meta?.path === compKey && Number.isFinite(meta.time) && meta.time >= 0) {
                            compSavedTime = meta.time;
                        }
                    }
                } catch { /* ignore */ }
            }

            let compRestored = !(compSavedTime > 1);
            let compLastPersistAt = 0;
            const captureCompanionPoster = () => {
                if (!video.isConnected || video.readyState < 2 || getActivePlaylistMode() !== 'none') return;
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
                    updatedAt: Date.now(),
                });
                try {
                    localStorage.setItem(VIDEO_RESUME_POSTER_META_LS_KEY, JSON.stringify({
                        mode: 'companion',
                        path: compKey,
                        name: compName,
                        time: t,
                        updatedAt: Date.now(),
                    }));
                    localStorage.setItem(VIDEO_RESUME_PATH_LS_KEY, compKey);
                    if (compName) localStorage.setItem(VIDEO_RESUME_NAME_LS_KEY, compName);
                    localStorage.setItem(VIDEO_RESUME_TIME_LS_KEY, String(t));
                    if (safePoster) {
                        syncBootLock(true, safePoster, compKey);
                    }
                } catch { /* ignore */ }
                setSavedProgressForPath(compKey, t, true);
                savePoster(compKey, frame).catch(() => {});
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
            };
            video.onloadeddata = () => {
                window.setTimeout(captureCompanionPoster, 900);
            };
            globalThis.__stNsActiveBeaconVideo = {
                mode: 'companion',
                path: compKey,
                sid: '',
                posterKey: compKey,
                getTime: () => (video && Number.isFinite(video.currentTime) ? video.currentTime : 0),
                captureOnHide: captureCompanionPoster,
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

        video.play().catch(() => {
            // 浏览器阻止未交互前的有声自动播放时，先静音保证画面流畅播放，首次点击/按键后自动恢复声音
            video.muted = true;
            video.play().catch(() => {});
            if (wantSound && !unlockAudioAttached) {
                unlockAudioAttached = true;
                const unlock = () => {
                    unlockAudioAttached = false;
                    const v = document.getElementById('st_ns_bg_video');
                    if (v && settings.mp4BgSound) {
                        v.muted = false;
                        v.volume = Math.max(0, Math.min(1, Number(settings.mp4BgVolume) ?? 0.5));
                        if (v.paused) v.play().catch(() => {});
                    }
                    document.removeEventListener('pointerdown', unlock, true);
                    document.removeEventListener('keydown', unlock, true);
                };
                document.addEventListener('pointerdown', unlock, { capture: true, once: true, passive: true });
                document.addEventListener('keydown', unlock, { capture: true, once: true, passive: true });
            }
        });
    };

    document.addEventListener('visibilitychange', () => {
        const v = document.getElementById('st_ns_bg_video');
        if (!v) return;
        if (document.hidden) {
            v.pause();
        } else {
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
            } else {
                delete document.documentElement.dataset.stNsPlaylistBoot;
                document.documentElement.style.removeProperty('--st-ns-playlist-poster');
                localStorage.removeItem(PLAYLIST_POSTER_LS_KEY);
                localStorage.removeItem(PLAYLIST_POSTER_PATH_LS_KEY);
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
                if (plCache?.poster) syncBootLock(true, plCache.poster, plCache.path || '');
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

    const canHardwareDecodeExt = (ext) => {
        const probe = document.createElement('video');
        const mimeMap = {
            '.mp4': 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
            '.m4v': 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
            '.webm': 'video/webm; codecs="vp9, opus"',
            '.mov': 'video/quicktime',
        };
        const mime = mimeMap[ext];
        if (!mime) return false;
        const basic = mime.split(';')[0];
        return Boolean(probe.canPlayType(mime) || probe.canPlayType(basic));
    };

    const grabFrameFromVideoElement = (video, maxSide = 720, skipDark = false) => {
        try {
            const w = video.videoWidth;
            const h = video.videoHeight;
            if (!w || !h) return null;
            const scale = Math.min(1, maxSide / Math.max(w, h));
            const cw = Math.max(1, Math.round(w * scale));
            const ch = Math.max(1, Math.round(h * scale));
            const canvas = document.createElement('canvas');
            canvas.width = cw;
            canvas.height = ch;
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            ctx.drawImage(video, 0, 0, cw, ch);
            if (skipDark) {
                const probe = ctx.getImageData(0, 0, Math.min(cw, 24), Math.min(ch, 24)).data;
                let sum = 0;
                const px = Math.max(1, probe.length / 4);
                for (let i = 0; i < probe.length; i += 4) {
                    sum += (probe[i] + probe[i + 1] + probe[i + 2]) / 3;
                }
                if (sum / px < 10) return null;
            }
            const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
            return dataUrl && dataUrl.startsWith('data:image/') ? dataUrl : null;
        } catch {
            return null;
        }
    };

    const applyVideoFitAndRotation = (video, cachedPoster = '') => {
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
            const frame = cachedPoster || grabFrameFromVideoElement(video, 640);
            if (frame) setBlurFill(frame);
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

    window.addEventListener('resize', () => {
        const vEl = document.getElementById('st_ns_bg_video');
        if (vEl && vEl.videoWidth > 0) {
            applyVideoFitAndRotation(vEl);
        }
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
        const currentPosterResumeKey = `playlist::${mode}::${item.path}`;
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
                settings.videoResumePoster = cachedOwnPoster;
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
                        saveCurrentPosterFrame(frame);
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
        const scheduleBackgroundPosterCapture = (skipDark = false, delayMs = 1100) => {
            clearTimeout(posterCaptureTimer);
            posterCaptureTimer = window.setTimeout(() => {
                if (runId !== smbRunId || getActivePlaylistMode() === 'none') return;
                const runCapture = () => {
                    if (runId !== smbRunId || getActivePlaylistMode() === 'none') return;
                    const frame = grabFrameFromVideoElement(vEl, 480, skipDark)
                        || (skipDark ? grabFrameFromVideoElement(vEl, 480, false) : null);
                    if (frame) {
                        saveCurrentPosterFrame(frame);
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

        const saveCurrentPosterFrame = (frameUrl, capturedTime = null) => {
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
            // 超大 base64 同步压缩一个 480px 轻量版写入 localStorage，防止超限跳过导致残留下一个旧视频的静止帧
            let lsPoster = frameUrl;
            if (lsPoster.length > 240 * 1024) {
                lsPoster = grabFrameFromVideoElement(vEl, 480, false) || '';
            }
            // 先即时把新帧贴到 #bg1 底层，避免等网络请求期间仍显示旧视频静止帧
            if (lsPoster && lsPoster.length <= 240 * 1024) {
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
            }
            isSelfMutating = true;
            bg1.style.backgroundImage = `url("${frameUrl}")`;
            window.setTimeout(() => { isSelfMutating = false; }, 0);

            savePoster(currentPosterResumeKey, frameUrl).then((shortUrl) => {
                if (runId !== smbRunId || getActivePlaylistMode() === 'none') return;
                const finalPoster = shortUrl || frameUrl;
                settings.videoResumePath = item.path;
                settings.videoResumePoster = finalPoster;
                const persistLsPoster = finalPoster.length <= 240 * 1024 ? finalPoster : lsPoster;
                if (persistLsPoster && persistLsPoster.length <= 240 * 1024) {
                    syncBootLock(true, persistLsPoster, item.path);
                }
                isSelfMutating = true;
                bg1.style.backgroundImage = `url("${finalPoster}")`;
                window.setTimeout(() => { isSelfMutating = false; }, 0);
                saveSettingsDebounced();
            }).catch(() => {});
        };

        let handledLoaded = false;
        const handleLoaded = () => {
            if (handledLoaded || runId !== smbRunId) return;
            handledLoaded = true;
            const layoutResult = applyVideoFitAndRotation(vEl, '');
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
                const res = applyVideoFitAndRotation(vEl);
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
        // 启动时优先从播放列表独立静止帧缓存恢复，确保第 0ms 不闪原生壁纸
        try {
            const plCache = JSON.parse(localStorage.getItem(PL_POSTER_CACHE_LS_KEY) || 'null');
            if (plCache?.poster) {
                syncBootLock(true, plCache.poster, plCache.path || '');
            }
        } catch { /* ignore */ }
        // 冷启动先接管主题背景并贴上次记住的局域网/本地视频首帧静图，完全不阻塞主线程；视频流与海报探测严禁在「正在初始化」遮罩未解开前抢占连接
        applyPlaylistPosterToBg1();
        const startVideoAfterReady = () => {
            const bootResumePath = (() => {
                try { return localStorage.getItem(VIDEO_RESUME_PATH_LS_KEY) || settings.videoResumePath || ''; } catch { return settings.videoResumePath || ''; }
            })();
            if (bootResumePath) {
                fetch(`/api/plugins/st-native-smooth-server/latest-video-poster?userScope=${encodeURIComponent(USER_SCOPE_ID)}&path=${encodeURIComponent(bootResumePath)}`)
                    .then((r) => (r.ok ? r.json() : null))
                    .then((d) => {
                        if (d?.ok && d.entry?.posterUrl && d.entry.path === bootResumePath && getActivePlaylistMode() !== 'none') {
                            settings.videoResumePoster = d.entry.posterUrl;
                            syncBootLock(true, d.entry.posterUrl, bootResumePath);
                            isSelfMutating = true;
                            bg1.style.backgroundImage = `url("${d.entry.posterUrl}")`;
                            window.setTimeout(() => { isSelfMutating = false; }, 0);
                            saveSettingsDebounced();
                        }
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
                // 伴侣标签独立单选：阻止酒馆原生接管本次点击，绝不覆盖原生背景设置也不取消原生卡片选中
                if (!e.target?.closest?.('.BGSampleDelete, .fa-trash, .bg_delete')) {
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
    applyLastChatPreviewEarly();
    applySmartTruncation();
    installCdnLocalCache();
    installTailCacheInstantLoad();
    installAutoRestoreLastChat();
    installAnimatedBgOptimizer();
    installEventStagger();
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
                try {
                    const f = globalThis.AutoCardUpdaterAPI?.features?.get?.();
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
