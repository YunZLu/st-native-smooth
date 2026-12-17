const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { StringDecoder } = require('node:string_decoder');
const { pathToFileURL } = require('node:url');
const express = require('express');
const sanitize = require('sanitize-filename');
const {
    detectOutputChannelTools,
    OutputChannelStreamRewriter,
    rewriteNonStreamJsonForOutputChannel,
} = require('./output-channel.js');

const STATE_DIR = process.env.ST_NS_STATE_DIR || __dirname;
const PENDING_JOBS_FILE = path.join(STATE_DIR, 'pending-gen-jobs.json');
const PENDING_RAW_DIR = path.join(STATE_DIR, 'pending-raw');
const MAX_RAW_FRAMES_BYTES = 16 * 1024 * 1024;
const CAPABILITY_CACHE_TTL_MS = 10 * 60 * 1000;
const COMPLETED_RETENTION_MS = 30 * 60 * 1000;
const SAVE_DEBOUNCE_MS = 400;
const MAX_SERVER_LOGS = 150;
// 待前端定稿（pending_client_finalize）与暂存原始响应（pending-raw）最长保留时间，超期自动清理防磁盘无限增长
const PENDING_FINALIZE_TTL_MS = 7 * 24 * 3600 * 1000;
const PENDING_RAW_ORPHAN_TTL_MS = 7 * 24 * 3600 * 1000;
const PENDING_PRUNE_INTERVAL_MS = 6 * 3600 * 1000;
// OWNER 在线点停后等待前端原生 saveChat 落盘的兜底时间：超时未落盘则转 pending_client_finalize 暂存原始响应
const OWNER_STOP_FALLBACK_MS = 12000;
// /v2 流式请求（中转站每 10s 发一次 : keep-alive 心跳）允许的最长静默时间：超过即判定连接失活并主动断开重连续传
const V2_UPSTREAM_IDLE_TIMEOUT_MS = 35 * 1000;
// /v2 传输层中断（断网/连接被掐/无心跳）后的重试退避上限：任务保持 running 并持久化，网络恢复后幂等重发或续传
const V2_TRANSPORT_RETRY_MAX_MS = 5000;
// 刚定稿楼层的防覆盖保护窗口（供 /api/chats/save 中间件识别旧视图整份覆盖）
const RECENT_FINALIZED_TTL_MS = 180 * 1000;

let stSecretsModule = null;
let stUsersModule = null;

async function ensureStModules() {
    if (!stSecretsModule) {
        stSecretsModule = await import(pathToFileURL(path.join(process.cwd(), 'src/endpoints/secrets.js')).href);
    }
    if (!stUsersModule) {
        stUsersModule = await import(pathToFileURL(path.join(process.cwd(), 'src/users.js')).href);
    }
    return { secrets: stSecretsModule, users: stUsersModule };
}

function genId(prefix = 'id') {
    return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

function normalizeOrigin(urlStr) {
    try {
        const u = new URL(String(urlStr || '').trim());
        return `${u.protocol}//${u.host}`;
    } catch {
        return '';
    }
}

function buildTargetRelayUrls(rawBaseUrl, subPath = '') {
    const base = new URL(String(rawBaseUrl).trim());
    const origin = `${base.protocol}//${base.host}`;
    const basePath = base.pathname.replace(/\/+$/, '');
    const sub = String(subPath || '').trim();
    const qIdx = sub.indexOf('?');
    const subOnlyPath = qIdx >= 0 ? sub.slice(0, qIdx) : sub;
    const rawSearch = qIdx >= 0 ? sub.slice(qIdx) : base.search;
    const fullPath = `${basePath}${subOnlyPath.startsWith('/') ? subOnlyPath : `/${subOnlyPath}`}`;

    // 剥离 query 中的 ?key=（中转站 /v2 与 /v2beta 禁止 ?key=，改用 Header 鉴权）
    const sp = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);
    const extractedQueryKey = sp.get('key') || '';
    if (extractedQueryKey) sp.delete('key');
    const cleanSearch = sp.toString() ? `?${sp.toString()}` : '';

    if (fullPath.endsWith('/chat/completions')) {
        const v2Path = fullPath.includes('/v1/')
            ? fullPath.replace(/\/v1\/chat\/completions$/, '/v2/chat/completions')
            : (fullPath.endsWith('/v1/chat/completions')
                ? fullPath.replace(/\/v1\/chat\/completions$/, '/v2/chat/completions')
                : `${fullPath.replace(/\/chat\/completions$/, '')}/v2/chat/completions`);
        return {
            protocol: 'openai',
            origin,
            extractedQueryKey,
            v2Url: `${origin}${v2Path}${cleanSearch}`,
            v1Url: `${origin}${fullPath}${rawSearch}`,
            resumePath: '/v2/stream/resume',
            ackPath: '/v2/stream/ack',
            abortPath: '/v2/stream/abort',
        };
    }
    if (fullPath.includes(':streamGenerateContent')) {
        const v2Path = fullPath.includes('/v1beta/')
            ? fullPath.replace('/v1beta/', '/v2beta/')
            : `/v2beta${fullPath.startsWith('/') ? '' : '/'}${fullPath}`;
        return {
            protocol: 'gemini',
            origin,
            extractedQueryKey,
            v2Url: `${origin}${v2Path}${cleanSearch}`,
            v1Url: `${origin}${fullPath}${rawSearch}`,
            resumePath: '/v2/stream/resume',
            ackPath: '/v2/stream/ack',
            abortPath: '/v2/stream/abort',
        };
    }
    return null;
}

function extractAuthHeaders(headersObj = {}) {
    const out = {};
    for (const [k, v] of Object.entries(headersObj)) {
        if (!v) continue;
        const lk = k.toLowerCase();
        if (lk === 'authorization' || lk === 'x-api-key' || lk === 'x-goog-api-key') {
            out[lk] = Array.isArray(v) ? v[0] : String(v);
        }
    }
    return out;
}

function extractMockHeaders(headersObj = {}) {
    const out = {};
    for (const [k, v] of Object.entries(headersObj)) {
        if (!v) continue;
        const lk = k.toLowerCase();
        if (lk.startsWith('x-mock-')) {
            out[lk] = Array.isArray(v) ? v[0] : String(v);
        }
    }
    return out;
}

function hasCapabilityHeader(headers) {
    if (!headers) return false;
    const val = headers['x-stream-resume-supported'] ?? headers.get?.('x-stream-resume-supported');
    return String(val || '').trim() === '1';
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function installStreamResume(router, helpers = {}) {
    const { resolveSafeChatFilePath, isPathUnderParent, chatStore, getChatSnapshotDir } = helpers;
    const getSnapshotDir = (userHandle) => {
        try {
            if (typeof getChatSnapshotDir === 'function') return getChatSnapshotDir(userHandle);
        } catch { /* ignore */ }
        return '';
    };
    const hashText = (text) => {
        try {
            if (chatStore && typeof chatStore.sha256Hex === 'function') return chatStore.sha256Hex(Buffer.from(String(text ?? ''), 'utf8'));
        } catch { /* ignore */ }
        return '';
    };

    // 能力探测缓存：origin -> { supported: boolean, data: object, ts: number }
    const capabilityCache = new Map();
    // 活跃与近期任务：jobId -> job
    const jobs = new Map();
    // 按文件路径隔离的写盘互斥锁
    const chatFileLocks = new Map();
    // 全局 SSE 事件订阅者：{ res, userHandle }
    const eventSubscribers = new Set();
    // 近期已结束/中止且待外部写盘确认的聊天：qualifiedChatKey -> { ts, jobId, userHandle, persisted }
    const recentEndedChatKeys = new Map();
    // 刚由 /gen-finalize-message 定稿的聊天文件：resolvedPath -> { jobId, ts, userHandle }
    // 供 /api/chats/save 中间件拦截“旧页面/旧视图整份保存把刚定稿楼层覆盖掉”的事故
    const recentFinalizedByPath = new Map();
    // 环回桥接器
    const bridgeToken = crypto.randomBytes(24).toString('hex');
    let bridgeServer = null;
    let bridgePort = 0;
    let saveJobsTimer = null;
    const sseSessionTokens = new Map(); // token -> { userHandle, expiresAt }

    function getReqUserHandle(req) {
        return String(req?.user?.profile?.handle || 'default-user').trim() || 'default-user';
    }

    function stripChatKeyUserPrefix(rawKey) {
        const s = String(rawKey || '').trim();
        if (!s) return '';
        const idx = s.indexOf('::');
        if (idx > 0 && (s.slice(idx + 2).startsWith('char:') || s.slice(idx + 2).startsWith('group:'))) {
            return s.slice(idx + 2);
        }
        return s;
    }

    function qualifyChatKey(userHandle, rawKey) {
        const cleanRaw = stripChatKeyUserPrefix(rawKey);
        if (!cleanRaw) return '';
        const h = String(userHandle || 'default-user').trim() || 'default-user';
        return `${h}::${cleanRaw}`;
    }

    function issueSseToken(userHandle) {
        const token = crypto.randomBytes(18).toString('hex');
        const now = Date.now();
        for (const [k, v] of sseSessionTokens.entries()) {
            if (v.expiresAt < now) sseSessionTokens.delete(k);
        }
        const h = String(userHandle || 'default-user').trim() || 'default-user';
        sseSessionTokens.set(token, { userHandle: h, expiresAt: now + 12 * 3600 * 1000 });
        return token;
    }

    function verifySseToken(req) {
        const token = String(req.query?.t || '').trim();
        if (!token) return null;
        const entry = sseSessionTokens.get(token);
        if (!entry || entry.expiresAt < Date.now()) {
            if (entry) sseSessionTokens.delete(token);
            return null;
        }
        const reqHandle = req.user?.profile?.handle ? String(req.user.profile.handle).trim() : '';
        if (entry.userHandle && reqHandle && entry.userHandle !== reqHandle) return null;
        return entry;
    }

    function withChatFileLock(filePath, fn) {
        const key = path.resolve(filePath);
        const prev = chatFileLocks.get(key) || Promise.resolve();
        const next = prev.then(() => fn(), () => fn());
        const tail = next.catch(() => {});
        chatFileLocks.set(key, tail);
        tail.finally(() => {
            if (chatFileLocks.get(key) === tail) {
                chatFileLocks.delete(key);
            }
        });
        return next;
    }

    function computeChatFileRev(filePath) {
        if (!filePath) return '';
        try {
            const st = fs.statSync(filePath);
            if (!st.isFile()) return '';
            return `${Math.round((Number(st.mtimeMs) || 0) * 1000)}:${Number(st.size) || 0}`;
        } catch {
            return '';
        }
    }

    const serverLogs = [];

    function appendServerLog(level, jobOrNull, message) {
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const ts = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
        const job = jobOrNull && typeof jobOrNull === 'object' ? jobOrNull : null;
        serverLogs.push({
            ts,
            at: now.getTime(),
            userHandle: job?.userHandle || '',
            level: String(level || 'info'),
            mode: job?.mode || '',
            kind: job ? (job.passthroughOnly ? 'passthrough' : 'main') : 'system',
            jobId: job?.jobId || '',
            model: job?.model || '',
            status: job?.status || '',
            lastSeq: typeof job?.lastSeq === 'number' ? job.lastSeq : -1,
            text: String(message || ''),
        });
        if (serverLogs.length > MAX_SERVER_LOGS) {
            serverLogs.shift();
        }
    }

    function serializeJobForDisk(job) {
        return {
            jobId: job.jobId,
            sessionId: job.sessionId,
            epoch: job.epoch,
            protocol: job.protocol,
            relayOrigin: job.relayOrigin,
            relayResumePath: job.relayResumePath || '/v2/stream/resume',
            relayAckPath: job.relayAckPath || '/v2/stream/ack',
            relayAbortPath: job.relayAbortPath || '/v2/stream/abort',
            secretKey: job.secretKey || '',
            secretId: job.secretId ?? null,
            userHandle: job.userHandle || '',
            lastSeq: job.lastSeq,
            isStream: job.isStream !== false,
            rawStorePath: job.rawStorePath || '',
            needsClientFinalize: Boolean(job.needsClientFinalize),
            finalStatus: job.finalStatus || '',
            lastMesSignature: job.lastMesSignature || '',
            content: job.content || '',
            reasoning: job.reasoning || '',
            toolCalls: Array.isArray(job.toolCalls) ? job.toolCalls : [],
            // 输出通道伪工具名单必须随任务持久化：重启恢复后若丢失，续传帧将不再解包，正文为空只剩伪工具调用
            outputChannelToolNames: job.outputChannelToolNames instanceof Set
                ? Array.from(job.outputChannelToolNames)
                : (Array.isArray(job.outputChannelToolNames) ? job.outputChannelToolNames : []),
            chatKey: job.chatKey,
            chatFilePath: job.chatFilePath,
            genType: job.genType || 'normal',
            baseChatLength: Number(job.baseChatLength) || 0,
            model: job.model || '',
            charName: job.charName || '',
            status: job.status,
            detached: Boolean(job.detached),
            mode: job.mode || 'v2',
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
            finalizedAt: Number(job.finalizedAt) || 0,
        };
    }

    async function flushPendingJobsToDisk() {
        try {
            const list = [];
            for (const job of jobs.values()) {
                if (job.passthroughOnly || !job.chatFilePath || job.persistedRemoved) continue;
                const isRunningV2 = job.status === 'running' && job.mode === 'v2';
                const isPendingFinalize = job.status === 'pending_client_finalize';
                if (isRunningV2 && job.isStream !== false && Array.isArray(job.rawFrames) && job.rawFrames.length > 0) {
                    await persistRawResponseToDisk(job);
                }
                if (isRunningV2 || isPendingFinalize) {
                    list.push(serializeJobForDisk(job));
                }
            }
            const tmpPath = `${PENDING_JOBS_FILE}.${process.pid}.tmp`;
            await fs.promises.writeFile(tmpPath, JSON.stringify(list, null, 2), 'utf8');
            await fs.promises.rename(tmpPath, PENDING_JOBS_FILE);
        } catch (err) {
            console.warn('[st-native-smooth-server] 写入 pending-gen-jobs.json 失败:', err?.message || err);
        }
    }

    function computeMesSignature(msg) {
        if (!msg || typeof msg !== 'object') return '';
        const role = msg.is_user ? 'U' : 'A';
        const sendDate = String(msg.send_date || '');
        const head = String(msg.mes || '').slice(0, 64);
        return `${role}:${sendDate}:${head}`;
    }

    async function persistRawResponseToDisk(job) {
        if (!job?.jobId) return false;
        try {
            await fs.promises.mkdir(PENDING_RAW_DIR, { recursive: true });
            const isStream = job.isStream !== false;
            if (isStream) {
                const frames = Array.isArray(job.rawFrames) ? job.rawFrames : [];
                if (frames.length === 0) return false;
                const targetPath = path.join(PENDING_RAW_DIR, `${sanitize(job.jobId)}.ndjson`);
                const tmpPath = `${targetPath}.${process.pid}.tmp`;
                const lines = frames.map((f) => JSON.stringify(f)).join('\n') + '\n';
                await fs.promises.writeFile(tmpPath, lines, 'utf8');
                await fs.promises.rename(tmpPath, targetPath);
                job.rawStorePath = targetPath;
                return true;
            }
            if (typeof job.rawNonStreamBody !== 'string' || !job.rawNonStreamBody.trim()) {
                return false;
            }
            const targetPath = path.join(PENDING_RAW_DIR, `${sanitize(job.jobId)}.json`);
            const tmpPath = `${targetPath}.${process.pid}.tmp`;
            const payload = {
                isStream: false,
                contentType: job.rawNonStreamContentType || 'application/json; charset=utf-8',
                rawBody: job.rawNonStreamBody,
            };
            await fs.promises.writeFile(tmpPath, JSON.stringify(payload), 'utf8');
            await fs.promises.rename(tmpPath, targetPath);
            job.rawStorePath = targetPath;
            return true;
        } catch (err) {
            appendServerLog('error', job, `暂存原始响应失败: ${err?.message || err}`);
            return false;
        }
    }

    async function loadRawResponseFromDisk(job) {
        if (!job) return null;
        if (job.isStream !== false) {
            if (Array.isArray(job.rawFrames) && job.rawFrames.length > 0) {
                return {
                    isStream: true,
                    contentType: 'text/event-stream; charset=utf-8',
                    rawFrames: job.rawFrames,
                    rawBody: null,
                };
            }
            if (job.rawStorePath) {
                try {
                    const text = await fs.promises.readFile(job.rawStorePath, 'utf8');
                    const frames = text
                        .split(/\r?\n/)
                        .filter((l) => l.trim().length > 0)
                        .map((l) => JSON.parse(l));
                    job.rawFrames = frames;
                    job.rawFramesBytes = frames.reduce((sum, f) => sum + Buffer.byteLength(String(f?.raw || ''), 'utf8'), 0);
                    return {
                        isStream: true,
                        contentType: 'text/event-stream; charset=utf-8',
                        rawFrames: frames,
                        rawBody: null,
                    };
                } catch {
                    return null;
                }
            }
            return null;
        }
        if (typeof job.rawNonStreamBody === 'string' && job.rawNonStreamBody.length > 0) {
            return {
                isStream: false,
                contentType: job.rawNonStreamContentType || 'application/json; charset=utf-8',
                rawFrames: [],
                rawBody: job.rawNonStreamBody,
            };
        }
        if (job.rawStorePath) {
            try {
                const parsed = JSON.parse(await fs.promises.readFile(job.rawStorePath, 'utf8'));
                job.rawNonStreamBody = String(parsed?.rawBody || '');
                job.rawNonStreamContentType = String(parsed?.contentType || 'application/json; charset=utf-8');
                return {
                    isStream: false,
                    contentType: job.rawNonStreamContentType,
                    rawFrames: [],
                    rawBody: job.rawNonStreamBody,
                };
            } catch {
                return null;
            }
        }
        return null;
    }

    async function cleanupRawStoreFile(job) {
        if (!job?.rawStorePath) return;
        const target = job.rawStorePath;
        job.rawStorePath = '';
        try {
            await fs.promises.unlink(target);
        } catch { /* ignore */ }
    }

    // 登记“刚定稿”的聊天文件，供保存中间件拦截旧视图覆盖
    function recordRecentFinalized(chatFilePath, jobId, userHandle = '') {
        if (!chatFilePath || !jobId) return;
        const key = path.resolve(String(chatFilePath));
        const now = Date.now();
        for (const [k, v] of recentFinalizedByPath.entries()) {
            if (now - v.ts > RECENT_FINALIZED_TTL_MS) recentFinalizedByPath.delete(k);
        }
        recentFinalizedByPath.set(key, { jobId: String(jobId), ts: now, userHandle: String(userHandle || '') });
    }

    function getRecentFinalizedInfo(chatFilePath) {
        if (!chatFilePath) return null;
        const key = path.resolve(String(chatFilePath));
        const rec = recentFinalizedByPath.get(key);
        if (!rec) return null;
        if (Date.now() - rec.ts > RECENT_FINALIZED_TTL_MS) {
            recentFinalizedByPath.delete(key);
            return null;
        }
        return rec;
    }

    // 待定稿任务 / 暂存原始响应超期清理（启动后执行一次 + 周期性执行）
    async function pruneStalePendingFinalizeAndRaw() {
        const now = Date.now();
        const ttlDays = Math.round(PENDING_FINALIZE_TTL_MS / 86400000);
        let removedJobs = 0;
        for (const job of Array.from(jobs.values())) {
            if (job.status !== 'pending_client_finalize') continue;
            const baseTs = Number(job.finalizedAt) || Number(job.updatedAt) || Number(job.createdAt) || 0;
            if (!baseTs || now - baseTs <= PENDING_FINALIZE_TTL_MS) continue;
            const ageDays = ((now - baseTs) / 86400000).toFixed(1);
            appendServerLog('warn', job, `待定稿任务超过 ${ttlDays} 天（${ageDays} 天）未定稿，已自动清理暂存原始响应`);
            await cleanupRawStoreFile(job);
            job.needsClientFinalize = false;
            job.persistedRemoved = true;
            job.status = 'expired';
            jobs.delete(job.jobId);
            removedJobs += 1;
        }
        if (removedJobs > 0) scheduleSavePendingJobs();

        // 清理 pending-raw 目录中无主/过期的暂存文件（例如任务早已被清理或进程异常退出遗留的残片）
        let removedFiles = 0;
        try {
            const entries = await fs.promises.readdir(PENDING_RAW_DIR, { withFileTypes: true });
            const liveFileBases = new Set();
            for (const job of jobs.values()) {
                if (job.status === 'pending_client_finalize' || job.status === 'running') {
                    liveFileBases.add(sanitize(job.jobId));
                }
            }
            for (const ent of entries) {
                if (!ent.isFile()) continue;
                const name = ent.name;
                if (name.endsWith('.tmp')) continue;
                const base = name.replace(/\.(ndjson|json)$/i, '');
                if (liveFileBases.has(base)) continue;
                const full = path.join(PENDING_RAW_DIR, name);
                try {
                    const st = await fs.promises.stat(full);
                    if (now - st.mtimeMs <= PENDING_RAW_ORPHAN_TTL_MS) continue;
                    await fs.promises.unlink(full);
                    removedFiles += 1;
                } catch { /* ignore single file error */ }
            }
        } catch { /* pending-raw 目录可能不存在 */ }
        if (removedFiles > 0) {
            appendServerLog('info', null, `已清理 ${removedFiles} 个过期/无主暂存原始响应文件`);
        }
        return { removedJobs, removedFiles };
    }

    // OWNER 在线点停兜底：ST 原生 saveChat 可能因页面崩溃/断网/保存锁未完成而丢失半截回复；
    // 若限定时间内未收到外部保存确认（notifyExternalChatSaved）或 /gen-client-saved 的已落盘确认，
    // 则把原始响应转为 pending_client_finalize，由前端下次打开/对账时走 /gen-finalize-message 精确落盘。
    function scheduleOwnerStopFallback(job) {
        if (!job || job.passthroughOnly) return;
        if (job.clientSaveTimer) clearTimeout(job.clientSaveTimer);
        job.clientSaveTimer = setTimeout(async () => {
            job.clientSaveTimer = null;
            try {
                if (job.clientSaved || job.savedByServer || job.needsClientFinalize || job.status === 'pending_client_finalize') return;
                const rec = job.chatKey ? recentEndedChatKeys.get(job.chatKey) : null;
                if (rec && rec.persisted) {
                    job.clientSaved = true;
                    return;
                }
                const stored = await transitionJobToPendingClientFinalize(job, 'aborted');
                if (stored) {
                    appendServerLog('warn', job, `OWNER 点停后 ${Math.round(OWNER_STOP_FALLBACK_MS / 1000)}s 未收到前端原生保存确认，已暂存原始响应待前端定稿`);
                    scheduleSavePendingJobs();
                }
            } catch (err) {
                appendServerLog('error', job, `OWNER 点停兜底暂存失败: ${err?.message || err}`);
            }
        }, OWNER_STOP_FALLBACK_MS);
    }

    function scheduleSavePendingJobs() {
        if (saveJobsTimer) return;
        saveJobsTimer = setTimeout(() => {
            saveJobsTimer = null;
            flushPendingJobsToDisk();
        }, SAVE_DEBOUNCE_MS);
    }

    function removeJobFromPendingAndPersist(job) {
        job.persistedRemoved = true;
        scheduleSavePendingJobs();
    }

    function broadcastEvent(eventName, payload, targetUserHandle = '') {
        const line = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
        const target = String(targetUserHandle || '').trim();
        for (const sub of eventSubscribers) {
            if (target && sub.userHandle && sub.userHandle !== target) continue;
            try {
                if (!sub.res.writableEnded) {
                    sub.res.write(line);
                }
            } catch {
                eventSubscribers.delete(sub);
            }
        }
    }

    function await0LineCount(filePath) {
        try {
            const st = fs.statSync(filePath);
            if (!st.isFile()) return null;
            if (st.size > 4 * 1024 * 1024) {
                // 超大文件不在此同步扫描，msgCount 留给前端按需获取
                return null;
            }
            const raw = fs.readFileSync(filePath, 'utf8');
            const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
            return Math.max(0, lines.length - 1);
        } catch {
            return null;
        }
    }

    function markAndBroadcastChatPersisted(userHandle, qualifiedChatKey, jobId = '', source = 'server', chatFilePath = '') {
        if (!qualifiedChatKey) return;
        const h = String(userHandle || 'default-user').trim() || 'default-user';
        const rawChatKey = stripChatKeyUserPrefix(qualifiedChatKey);
        const rec = recentEndedChatKeys.get(qualifiedChatKey);
        const rev = computeChatFileRev(chatFilePath || rec?.chatFilePath || '');
        if (rec) {
            rec.persisted = true;
            rec.ts = Date.now();
            if (chatFilePath) rec.chatFilePath = chatFilePath;
        }
        let baseHash = '';
        let msgCount = null;
        try {
            const targetPath = chatFilePath || rec?.chatFilePath || '';
            if (targetPath && chatStore) {
                const baseInfo = chatStore.getChatBaseHashSync(targetPath);
                if (baseInfo?.baseHash) baseHash = baseInfo.baseHash;
                const idx = await0LineCount(targetPath);
                if (idx !== null) msgCount = idx;
            }
        } catch { /* ignore */ }
        broadcastEvent('chat_persisted', {
            chatKey: qualifiedChatKey,
            rawChatKey,
            jobId: String(jobId || rec?.jobId || ''),
            source,
            rev,
            baseHash,
            msgCount,
            at: Date.now(),
        }, h);
    }

    function notifyExternalChatSaved(userHandle, rawChatKey, chatFilePath = '') {
        const h = String(userHandle || 'default-user').trim() || 'default-user';
        const now = Date.now();
        // 清理过期记录
        for (const [k, v] of recentEndedChatKeys.entries()) {
            if (now - v.ts > 30000) recentEndedChatKeys.delete(k);
        }
        let targetQKey = '';
        if (String(rawChatKey || '').startsWith('groupFile:')) {
            const gFile = String(rawChatKey).slice('groupFile:'.length);
            const prefix = `${h}::group:`;
            const suffix = `:${gFile}`;
            for (const [k, v] of recentEndedChatKeys.entries()) {
                if (k.startsWith(prefix) && k.endsWith(suffix) && now - v.ts <= 15000) {
                    targetQKey = k;
                    break;
                }
            }
        } else {
            targetQKey = qualifyChatKey(h, rawChatKey);
        }
        if (!targetQKey) return;
        const rec = recentEndedChatKeys.get(targetQKey);
        if (rec && now - rec.ts <= 15000) {
            // 若对应 job 仍在等 clientSaveTimer，立即视为前端已保存并清理兜底定时器；
            // 已进入 pending_client_finalize 的任务不在此处清理（交由前端定稿 + 内容级幂等去重处理）
            const job = rec.jobId ? jobs.get(rec.jobId) : null;
            if (job && !job.clientSaved && job.status !== 'pending_client_finalize') {
                job.clientSaved = true;
                if (job.clientSaveTimer) {
                    clearTimeout(job.clientSaveTimer);
                    job.clientSaveTimer = null;
                }
                removeJobFromPendingAndPersist(job);
                sendRelayAck(job).catch(() => {});
            }
            if (!rec.persisted) {
                markAndBroadcastChatPersisted(h, targetQKey, rec.jobId, 'client_save', chatFilePath);
            }
        }
    }

    function pushAttachUpdate(job, eventName, payload) {
        if (!job?.attachSubscribers?.size) return;
        const line = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
        for (const res of job.attachSubscribers) {
            try {
                if (!res.writableEnded) {
                    res.write(line);
                }
            } catch {
                job.attachSubscribers.delete(res);
            }
        }
    }

    function getRunningJobByChatKey(chatKey) {
        if (!chatKey) return null;
        for (const job of jobs.values()) {
            if (job.chatKey === chatKey && job.status === 'running') {
                return job;
            }
        }
        return null;
    }

    function buildPublicJobSnapshot(job) {
        return {
            jobId: job.jobId,
            sessionId: job.sessionId,
            epoch: job.epoch,
            mode: job.mode,
            protocol: job.protocol,
            userHandle: job.userHandle || 'default-user',
            chatKey: job.chatKey,
            rawChatKey: stripChatKeyUserPrefix(job.chatKey),
            genType: job.genType,
            baseChatLength: job.baseChatLength,
            model: job.model,
            charName: job.charName,
            status: job.status,
            detached: Boolean(job.detached),
            abortedByUser: Boolean(job.abortedByUser),
            savedByServer: Boolean(job.savedByServer),
            persisted: Boolean(job.savedByServer || job.clientSaved),
            needsClientFinalize: Boolean(job.needsClientFinalize || job.status === 'pending_client_finalize'),
            finalStatus: job.finalStatus || '',
            isStream: job.isStream !== false,
            lastMesSignature: job.lastMesSignature || '',
            rawFrameCount: Array.isArray(job.rawFrames) ? job.rawFrames.length : 0,
            lastSeq: job.lastSeq,
            content: job.content || '',
            reasoning: job.reasoning || '',
            error: job.error || null,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
        };
    }

    function resolveChatPathFromPayload(req, meta = {}) {
        const avatar = String(meta.avatar || '').trim();
        const fileName = String(meta.fileName || '').trim();
        const groupId = String(meta.groupId || '').trim();
        if (groupId && fileName) {
            const groupChatsDir = req.user?.directories?.groupChats;
            if (!groupChatsDir) return null;
            const cleanName = sanitize(`${String(fileName).replace(/\.jsonl$/i, '')}.jsonl`);
            if (!cleanName) return null;
            const chatFilePath = path.join(groupChatsDir, cleanName);
            if (!isPathUnderParent(groupChatsDir, chatFilePath)) return null;
            return chatFilePath;
        }
        if (avatar && fileName && typeof resolveSafeChatFilePath === 'function') {
            const resolved = resolveSafeChatFilePath(req, avatar, fileName);
            return resolved?.chatFilePath || null;
        }
        return null;
    }

    async function httpRequestRaw(urlStr, options = {}) {
        const u = new URL(urlStr);
        const mod = u.protocol === 'https:' ? https : http;
        return new Promise((resolve, reject) => {
            const req = mod.request(
                u,
                {
                    method: options.method || 'GET',
                    headers: options.headers || {},
                    timeout: options.timeoutMs || 30000,
                },
                (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => {
                        resolve({
                            status: res.statusCode || 0,
                            headers: res.headers || {},
                            body: Buffer.concat(chunks).toString('utf8'),
                        });
                    });
                },
            );
            req.on('timeout', () => {
                req.destroy(new Error('Request timeout'));
            });
            req.on('error', reject);
            if (options.signal) {
                if (options.signal.aborted) {
                    req.destroy(new Error('Aborted'));
                    return;
                }
                const onAbort = () => req.destroy(new Error('Aborted'));
                options.signal.addEventListener('abort', onAbort, { once: true });
                req.on('close', () => options.signal.removeEventListener('abort', onAbort));
            }
            if (options.body !== undefined && options.body !== null) {
                req.write(options.body);
            }
            req.end();
        });
    }

    async function probeRelayCapabilities(origin, authHeaders = {}, forceRefresh = false) {
        if (!origin) return { supported: false, reason: 'invalid_origin' };
        const cached = capabilityCache.get(origin);
        if (!forceRefresh && cached && Date.now() - cached.ts < CAPABILITY_CACHE_TTL_MS) {
            return cached;
        }
        try {
            const resp = await httpRequestRaw(`${origin}/v2/stream/capabilities`, {
                method: 'GET',
                headers: { ...authHeaders },
                timeoutMs: 8000,
            });
            let data = null;
            try { data = JSON.parse(resp.body); } catch { /* ignore */ }
            const supported = resp.status === 200 && hasCapabilityHeader(resp.headers) && Boolean(data?.resume === true);
            const entry = {
                supported,
                status: resp.status,
                data,
                ts: Date.now(),
            };
            // 仅在明确的 200 支持或 404/405/501 不支持时缓存；502/503/429 等临时错误不长期缓存不支持
            if (supported || resp.status === 404 || resp.status === 405 || resp.status === 501) {
                capabilityCache.set(origin, entry);
            }
            return entry;
        } catch (err) {
            return { supported: false, status: 0, error: err?.message || 'probe failed', ts: Date.now() };
        }
    }

    async function resolveAuthHeadersForJob(job) {
        if (job.authHeaders && Object.keys(job.authHeaders).length > 0) {
            return job.authHeaders;
        }
        if (!job.secretKey) return {};
        try {
            const { secrets, users } = await ensureStModules();
            const handle = job.userHandle || users.DEFAULT_USER?.handle || 'default-user';
            const dirs = users.getUserDirectories(handle);
            const secret = secrets.readSecret(dirs, job.secretKey, job.secretId ?? null);
            if (!secret) return {};
            if (job.protocol === 'gemini' && job.secretKey === secrets.SECRET_KEYS?.MAKERSUITE) {
                return { authorization: `Bearer ${secret}` };
            }
            return { authorization: `Bearer ${secret}` };
        } catch {
            return {};
        }
    }

    async function sendRelayAck(job) {
        if (!job || job.mode !== 'v2' || job.acked) return;
        const auth = await resolveAuthHeadersForJob(job);
        const url = `${job.relayOrigin}${job.relayAckPath || '/v2/stream/ack'}`;
        const body = JSON.stringify({ session_id: job.sessionId });
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const resp = await httpRequestRaw(url, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', ...auth },
                    body,
                    timeoutMs: 8000,
                });
                if (resp.status >= 200 && resp.status < 300) {
                    job.acked = true;
                    return;
                }
            } catch { /* retry */ }
            await sleep(500 * (attempt + 1));
        }
    }

    async function sendRelayAbort(job) {
        if (!job) return;
        if (job.mode !== 'v2' || !job.relayOrigin) {
            appendServerLog('warn', job, `停止：该任务非中转站托管(mode=${job.mode})，仅断开上游连接，无法通知中转站停止`);
            return;
        }
        if (job._relayAbortSent) return;
        job._relayAbortSent = true;
        const auth = await resolveAuthHeadersForJob(job);
        const url = `${job.relayOrigin}${job.relayAbortPath || '/v2/stream/abort'}`;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const resp = await httpRequestRaw(url, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', ...auth },
                    body: JSON.stringify({ session_id: job.sessionId }),
                    timeoutMs: 8000,
                });
                if (resp.status >= 200 && resp.status < 300) {
                    appendServerLog('info', job, `停止：已通知中转站 abort 成功 (HTTP ${resp.status}, session=${job.sessionId})`);
                    return;
                }
                appendServerLog('warn', job, `停止：中转站 abort 返回 HTTP ${resp.status} ${String(resp.body || '').slice(0, 120)}（第 ${attempt + 1} 次）`);
                if (resp.status === 404 || resp.status === 401 || resp.status === 403) return;
            } catch (err) {
                appendServerLog('warn', job, `停止：通知中转站 abort 失败 ${err?.message || err}（第 ${attempt + 1} 次）`);
            }
            await sleep(400 * (attempt + 1));
        }
    }

    function getJobOutputChannelRewriter(job) {
        if (!job || !job.outputChannelToolNames || job.outputChannelToolNames.size === 0) return null;
        if (!job.outputChannelRewriter) {
            job.outputChannelRewriter = new OutputChannelStreamRewriter({ toolNames: job.outputChannelToolNames });
        }
        return job.outputChannelRewriter;
    }

    function noteOutputChannelRewrote(job, text) {
        const rw = job?.outputChannelRewriter;
        if (!rw || !rw.stats.rewrote || job.outputChannelLogged) return;
        job.outputChannelLogged = true;
        appendServerLog('info', job, `输出通道解包：${rw.stats.toolName || '伪工具'} → 正文 ${rw.stats.decodedChars} 字（服务端已还原，前端无需依赖浏览器脚本）`);
    }

    function hasJobOutput(job) {
        return Boolean(job?.content || job?.reasoning || (Array.isArray(job?.toolCalls) && job.toolCalls.length > 0));
    }

    function formatToolCallsText(toolCalls) {
        if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '';
        return toolCalls.map((tc) => {
            const name = tc?.function?.name || 'tool';
            const args = tc?.function?.arguments || '';
            return `[tool_call: ${name}]\n${args}`;
        }).join('\n\n');
    }

    function mergeToolCallDelta(job, tc, fallbackIndex = 0) {
        if (!tc || typeof tc !== 'object') return false;
        if (!Array.isArray(job.toolCalls)) job.toolCalls = [];
        const idx = Number.isInteger(tc.index) && tc.index >= 0 ? tc.index : fallbackIndex;
        let entry = job.toolCalls[idx];
        if (!entry) {
            entry = { id: '', type: 'function', function: { name: '', arguments: '' } };
            job.toolCalls[idx] = entry;
        }
        if (typeof tc.id === 'string' && tc.id) entry.id = tc.id;
        if (typeof tc.type === 'string' && tc.type) entry.type = tc.type;
        if (tc.function && typeof tc.function === 'object') {
            if (typeof tc.function.name === 'string' && tc.function.name) {
                entry.function.name += tc.function.name;
            }
            if (typeof tc.function.arguments === 'string' && tc.function.arguments) {
                entry.function.arguments += tc.function.arguments;
            }
        }
        return true;
    }

    async function writeJobResultToJsonl(job) {
        if (!job?.chatFilePath) return false;
        const rawContent = String(job.content || '');
        const hasTools = Array.isArray(job.toolCalls) && job.toolCalls.length > 0;
        const text = rawContent || (hasTools ? formatToolCallsText(job.toolCalls) : '');
        if (!text && !job.reasoning) return false;

        return withChatFileLock(job.chatFilePath, async () => {
            let raw;
            try {
                raw = await fs.promises.readFile(job.chatFilePath, 'utf8');
            } catch {
                return false;
            }
            const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
            if (lines.length === 0) return false;

            const parsed = [];
            for (const line of lines) {
                try {
                    parsed.push(JSON.parse(line));
                } catch {
                    return false;
                }
            }
            // 校验第 0 行元数据头
            const header = parsed[0];
            if (!header || (header.chat_metadata === undefined && header.user_name === undefined && header.name === undefined)) {
                return false;
            }

            // 幂等去重：检查是否已经存在相同 st_ns_job_id
            for (let i = 1; i < parsed.length; i++) {
                if (parsed[i]?.extra?.st_ns_job_id === job.jobId) {
                    job.savedByServer = true;
                    return true;
                }
            }

            const nowStr = new Date().toISOString();
            const genType = job.genType || 'normal';
            const lastIdx = parsed.length - 1;
            const lastMsg = lastIdx >= 1 ? parsed[lastIdx] : null;

            if (genType === 'continue' && lastMsg && !lastMsg.is_user) {
                lastMsg.mes = `${String(lastMsg.mes || '')}${text}`;
                if (job.reasoning) {
                    lastMsg.extra = lastMsg.extra || {};
                    lastMsg.extra.reasoning = `${String(lastMsg.extra.reasoning || '')}${job.reasoning}`;
                }
                lastMsg.extra = lastMsg.extra || {};
                lastMsg.extra.st_ns_job_id = job.jobId;
            } else if (genType === 'swipe' && lastMsg && !lastMsg.is_user) {
                const swipes = Array.isArray(lastMsg.swipes) ? lastMsg.swipes : [String(lastMsg.mes || '')];
                swipes.push(text);
                lastMsg.swipes = swipes;
                lastMsg.swipe_id = swipes.length - 1;
                lastMsg.mes = text;
                lastMsg.extra = lastMsg.extra || {};
                lastMsg.extra.st_ns_job_id = job.jobId;
                if (job.reasoning) {
                    lastMsg.extra.reasoning = job.reasoning;
                    const swipeInfo = Array.isArray(lastMsg.swipe_info) ? lastMsg.swipe_info : [];
                    swipeInfo[lastMsg.swipe_id] = { ...(swipeInfo[lastMsg.swipe_id] || {}), extra: { reasoning: job.reasoning } };
                    lastMsg.swipe_info = swipeInfo;
                }
            } else {
                // normal 或 regenerate：若 regenerate 且末尾是旧 AI 楼且长度大于 baseChatLength，则替换之
                const newMsg = {
                    name: job.charName || header.character_name || 'Assistant',
                    is_user: false,
                    is_system: false,
                    send_date: nowStr,
                    mes: text,
                    extra: {
                        api: 'custom',
                        model: job.model || undefined,
                        st_ns_job_id: job.jobId,
                        ...(job.reasoning ? { reasoning: job.reasoning } : {}),
                        ...(hasTools ? { tool_calls: job.toolCalls } : {}),
                    },
                    swipes: [text],
                    swipe_id: 0,
                };
                if (genType === 'regenerate' && lastMsg && !lastMsg.is_user) {
                    parsed[lastIdx] = newMsg;
                } else {
                    parsed.push(newMsg);
                }
            }

            const outText = parsed.map((o) => JSON.stringify(o)).join('\n');
            if (chatStore && typeof chatStore.commitChatFile === 'function') {
                const committed = await chatStore.commitChatFile(job.chatFilePath, {
                    baseHash: hashText(raw),
                    buildContent: () => outText,
                    snapshotDir: getSnapshotDir(job.userHandle || 'default-user'),
                });
                job.baseHash = committed.baseHash;
                job.msgCount = committed.msgCount;
            } else {
                const tmpPath = `${job.chatFilePath}.${process.pid}.tmp`;
                await fs.promises.writeFile(tmpPath, outText, 'utf8');
                await fs.promises.rename(tmpPath, job.chatFilePath);
            }
            job.savedByServer = true;
            return true;
        });
    }

    function applySseFrameToJob(job, eventText) {
        const lines = eventText.split(/\r?\n/);
        let frameId = null;
        const dataLines = [];
        let isCommentOnly = true;

        for (const line of lines) {
            if (!line) continue;
            if (line.startsWith(':')) {
                const m = line.match(/^:\s*stream-end\s+status=([a-zA-Z0-9_-]+)(?:\s+last_seq=(\d+))?/);
                if (m) {
                    job.streamEndStatus = m[1].toLowerCase();
                    if (m[2] !== undefined) {
                        const endSeq = Number(m[2]);
                        if (Number.isInteger(endSeq) && endSeq > job.lastSeq) {
                            job.lastSeq = endSeq;
                        }
                    }
                }
                continue;
            }
            isCommentOnly = false;
            if (line.startsWith('id:')) {
                const parsedId = Number(line.slice(3).trim());
                if (Number.isInteger(parsedId) && parsedId >= 0) {
                    frameId = parsedId;
                }
            } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
            }
        }

        if (isCommentOnly || dataLines.length === 0) {
            return { duplicate: false, isDone: false, hasFinishReason: false };
        }

        if (frameId !== null) {
            if (frameId <= job.lastSeq) {
                return { duplicate: true, isDone: false, hasFinishReason: false };
            }
            job.lastSeq = frameId;
        }

        // 记录原始 SSE 帧（受 16MB 安全上限保护），供前端重连或离线后完整恢复原始响应
        if (!Array.isArray(job.rawFrames)) job.rawFrames = [];
        if (typeof job.rawFramesBytes !== 'number') job.rawFramesBytes = 0;
        const normalizedRawEvent = eventText.endsWith('\n\n')
            ? eventText
            : `${eventText.replace(/\r?\n$/, '')}\n\n`;
        const frameByteLen = Buffer.byteLength(normalizedRawEvent, 'utf8');
        if (job.rawFramesBytes + frameByteLen <= MAX_RAW_FRAMES_BYTES) {
            job.rawFrames.push({
                seq: frameId !== null ? frameId : job.rawFrames.length,
                raw: normalizedRawEvent,
            });
            job.rawFramesBytes += frameByteLen;
        }

        const dataStr = dataLines.join('\n');
        if (dataStr === '[DONE]') {
            job.sawDone = true;
            return { duplicate: false, isDone: true, hasFinishReason: true };
        }

        let deltaContent = '';
        let deltaReasoning = '';
        let hasToolDelta = false;
        let hasFinishReason = false;
        let errorMsg = '';

        try {
            const obj = JSON.parse(dataStr);
            if (obj?.error) {
                errorMsg = obj.error.message || JSON.stringify(obj.error);
            }
            if (Array.isArray(obj?.candidates)) {
                const cand = obj.candidates[0];
                if (cand?.finishReason) hasFinishReason = true;
                const parts = cand?.content?.parts;
                if (Array.isArray(parts)) {
                    for (const part of parts) {
                        if (typeof part?.text === 'string') {
                            if (part.thought) deltaReasoning += part.text;
                            else deltaContent += part.text;
                        } else if (part?.functionCall && typeof part.functionCall === 'object') {
                            if (!Array.isArray(job.toolCalls)) job.toolCalls = [];
                            const fc = part.functionCall;
                            job.toolCalls.push({
                                id: typeof fc.id === 'string' ? fc.id : '',
                                type: 'function',
                                function: {
                                    name: String(fc.name || ''),
                                    arguments: typeof fc.args === 'string' ? fc.args : JSON.stringify(fc.args ?? {}),
                                },
                            });
                            hasToolDelta = true;
                        }
                    }
                }
            } else if (Array.isArray(obj?.choices)) {
                const choice = obj.choices[0];
                if (choice?.finish_reason) hasFinishReason = true;
                const delta = choice?.delta;
                if (delta) {
                    if (typeof delta.content === 'string') {
                        deltaContent += delta.content;
                    } else if (Array.isArray(delta.content)) {
                        for (const p of delta.content) {
                            if (typeof p?.text === 'string') deltaContent += p.text;
                        }
                    }
                    if (typeof delta.reasoning_content === 'string') deltaReasoning += delta.reasoning_content;
                    else if (typeof delta.reasoning === 'string') deltaReasoning += delta.reasoning;
                    else if (typeof delta.thinking === 'string') deltaReasoning += delta.thinking;
                    if (Array.isArray(delta.tool_calls)) {
                        for (let i = 0; i < delta.tool_calls.length; i++) {
                            if (mergeToolCallDelta(job, delta.tool_calls[i], i)) hasToolDelta = true;
                        }
                    }
                } else if (choice?.message && typeof choice.message === 'object') {
                    if (typeof choice.message.content === 'string') deltaContent += choice.message.content;
                    if (Array.isArray(choice.message.tool_calls)) {
                        for (let i = 0; i < choice.message.tool_calls.length; i++) {
                            if (mergeToolCallDelta(job, choice.message.tool_calls[i], i)) hasToolDelta = true;
                        }
                    }
                }
            }
        } catch { /* ignore non-JSON frame */ }

        if (!deltaContent && !deltaReasoning && !hasToolDelta && dataStr) {
            job.lastEmptyFramePreview = dataStr.replace(/\s+/g, ' ').slice(0, 180);
        }

        if (deltaContent) job.content += deltaContent;
        if (deltaReasoning) job.reasoning += deltaReasoning;
        if (errorMsg) job.error = errorMsg;
        job.updatedAt = Date.now();

        if (deltaContent || deltaReasoning) {
            pushAttachUpdate(job, 'delta', {
                jobId: job.jobId,
                content: job.content,
                reasoning: job.reasoning,
                deltaContent,
                deltaReasoning,
                lastSeq: job.lastSeq,
            });
        }
        scheduleSavePendingJobs();
        return { duplicate: false, isDone: false, hasFinishReason };
    }

    function applyNonStreamJsonToJob(job, rawBodyStr, contentType = 'application/json; charset=utf-8') {
        const text = String(rawBodyStr || '');
        if (!text.trim()) return;
        job.rawNonStreamBody = text;
        job.rawNonStreamContentType = String(contentType || 'application/json; charset=utf-8');
        try {
            const obj = JSON.parse(text);
            if (obj?.error) {
                job.error = obj.error.message || JSON.stringify(obj.error);
            }
            if (Array.isArray(obj?.candidates)) {
                const parts = obj.candidates[0]?.content?.parts;
                if (Array.isArray(parts)) {
                    for (const part of parts) {
                        if (typeof part?.text === 'string') {
                            if (part.thought) job.reasoning += part.text;
                            else job.content += part.text;
                        } else if (part?.functionCall && typeof part.functionCall === 'object') {
                            if (!Array.isArray(job.toolCalls)) job.toolCalls = [];
                            const fc = part.functionCall;
                            job.toolCalls.push({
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
            } else if (Array.isArray(obj?.choices)) {
                const msg = obj.choices[0]?.message;
                if (msg && typeof msg === 'object') {
                    if (typeof msg.content === 'string') job.content += msg.content;
                    if (typeof msg.reasoning_content === 'string') job.reasoning += msg.reasoning_content;
                    else if (typeof msg.reasoning === 'string') job.reasoning += msg.reasoning;
                    if (Array.isArray(msg.tool_calls)) {
                        for (let i = 0; i < msg.tool_calls.length; i++) {
                            mergeToolCallDelta(job, msg.tool_calls[i], i);
                        }
                    }
                }
            }
        } catch { /* ignore non-JSON body */ }
        job.updatedAt = Date.now();
    }

    async function transitionJobToPendingClientFinalize(job, finalStatus) {
        const stored = await persistRawResponseToDisk(job);
        if (!stored) {
            appendServerLog('warn', job, '原始响应为空或暂存失败，跳过 pending_client_finalize');
            return false;
        }
        job.status = 'pending_client_finalize';
        job.needsClientFinalize = true;
        job.finalStatus = finalStatus || 'completed';
        job.persistedRemoved = false;
        job.updatedAt = Date.now();
        if (!Number(job.finalizedAt)) job.finalizedAt = job.updatedAt;
        // 立即落盘待定稿任务（不走 400ms 防抖），避免刚转待定稿就被杀进程/重启 Termux 导致任务丢失
        await flushPendingJobsToDisk();
        if (job.mode === 'v2') {
            await sendRelayAck(job);
        }
        broadcastEvent('gen_raw_ready', buildPublicJobSnapshot(job), job.userHandle);
        appendServerLog('info', job, `原始响应已暂存待前端定稿 (${job.isStream !== false ? `frames=${job.rawFrames?.length || 0}` : 'non-stream'})`);
        return true;
    }

    async function finalizeJob(job, finalStatus) {
        if (job.finalized) return;
        job.finalized = true;
        job.status = finalStatus;
        job.finalStatus = finalStatus;
        job.updatedAt = Date.now();
        if (job.outputChannelRewriter?.stats?.rewrote) noteOutputChannelRewrote(job);

        const hasRawStream = Array.isArray(job.rawFrames) && job.rawFrames.length > 0;
        const hasRawNonStream = typeof job.rawNonStreamBody === 'string' && job.rawNonStreamBody.trim().length > 0;
        const hasOutput = hasJobOutput(job) || hasRawStream || hasRawNonStream;
        const hasMainContent = String(job.content || '').trim().length > 0
            || (Array.isArray(job.toolCalls) && job.toolCalls.length > 0)
            || hasRawStream
            || hasRawNonStream;
        const allowPartialOnAbort = Boolean(job.allowSavePartial && hasMainContent && (job.detached || job.epoch > 0 || job.forceObserverAbort));
        const shouldDeferClientFinalize = !job.passthroughOnly
            && !job.clientSaved
            && !job.savedByServer
            && (
                allowPartialOnAbort
                || (!job.abortedByUser && finalStatus !== 'aborted' && (job.detached || job.epoch > 0) && hasOutput)
            );

        let movedToPendingFinalize = false;
        if (shouldDeferClientFinalize) {
            movedToPendingFinalize = await transitionJobToPendingClientFinalize(job, finalStatus);
        } else if (!job.passthroughOnly && (job.detached || job.epoch > 0 || job.abortedByUser || finalStatus === 'aborted') && !hasOutput && job.mode === 'v2') {
            // P0-2: 首帧前断连/主动停止且最终无内容，通知中转站 abort + ack 清理，防永久泄漏
            appendServerLog('warn', job, `无有效正文/推理内容 (seq=${job.lastSeq}, sample=${job.lastEmptyFramePreview || 'none'})，通知中转站清理会话`);
            await sendRelayAbort(job);
            await sendRelayAck(job);
        } else if (finalStatus === 'aborted' && job.mode === 'v2' && !job.passthroughOnly) {
            // 用户主动停止且未进入待定稿时通知中转站 abort
            await sendRelayAbort(job);
        }

        // P1-1: 在线结束但前端未调 /gen-client-saved 时的 30s 兜底暂存定时器（主动停止不触发）
        if (!movedToPendingFinalize && !job.passthroughOnly && !job.abortedByUser && finalStatus !== 'aborted' && !job.detached && job.epoch === 0 && !job.clientSaved && !job.savedByServer && hasOutput) {
            if (job.clientSaveTimer) clearTimeout(job.clientSaveTimer);
            job.clientSaveTimer = setTimeout(async () => {
                if (job.clientSaved || job.savedByServer || job.needsClientFinalize) return;
                job.detached = true;
                job.epoch += 1;
                appendServerLog('warn', job, '30s 未收到前端保存确认，转为暂存原始响应待前端定稿');
                await transitionJobToPendingClientFinalize(job, finalStatus);
            }, 30000);
        }

        if (!job.passthroughOnly && !movedToPendingFinalize) {
            removeJobFromPendingAndPersist(job);
            // 在线完成且未转待定稿的任务不再需要暂存原始响应文件，及时清理防遗留
            cleanupRawStoreFile(job).catch(() => {});
            if (job.chatKey) {
                recentEndedChatKeys.set(job.chatKey, {
                    ts: Date.now(),
                    jobId: job.jobId,
                    userHandle: job.userHandle || 'default-user',
                    persisted: Boolean(job.savedByServer || job.clientSaved),
                });
            }
        }
        pushAttachUpdate(job, 'done', buildPublicJobSnapshot(job));
        for (const sub of job.attachSubscribers) {
            try { sub.end(); } catch { /* ignore */ }
        }
        job.attachSubscribers.clear();

        if (!job.passthroughOnly) {
            const evName = finalStatus === 'aborted'
                ? 'gen_aborted'
                : (finalStatus === 'error' ? 'gen_error' : 'gen_completed');
            broadcastEvent(evName, buildPublicJobSnapshot(job), job.userHandle);
        }
        appendServerLog(
            finalStatus === 'error' ? 'error' : (finalStatus === 'aborted' ? 'warn' : 'info'),
            job,
            `任务结束 status=${job.status} mode=${job.mode} seq=${job.lastSeq}${movedToPendingFinalize ? ' (已暂存原始响应待前端定稿)' : ''}${job.error ? ` err=${job.error}` : ''}`,
        );

        setTimeout(() => {
            if (jobs.get(job.jobId) === job && job.status !== 'running' && job.status !== 'pending_client_finalize') {
                jobs.delete(job.jobId);
            }
        }, COMPLETED_RETENTION_MS);
    }

    async function streamFromUrlToJob(job, targetUrl, method, headers, bodyBuf, pipeToBridgeRes, opts = {}) {
        const u = new URL(targetUrl);
        const mod = u.protocol === 'https:' ? https : http;
        const reqHeaders = { ...headers };
        if (bodyBuf && Buffer.isBuffer(bodyBuf) && bodyBuf.length > 0) {
            reqHeaders['content-length'] = String(bodyBuf.length);
        }
        const idleTimeoutMs = Number(opts?.idleTimeoutMs) || 0;

        return new Promise((resolve) => {
            let settled = false;
            let idleTimer = null;
            let lastActivityAt = Date.now();
            const clearIdle = () => {
                if (idleTimer) {
                    clearInterval(idleTimer);
                    idleTimer = null;
                }
            };
            const settle = (result) => {
                if (settled) return;
                settled = true;
                clearIdle();
                resolve(result);
            };
            const touchActivity = () => { lastActivityAt = Date.now(); };
            let responseStarted = false;

            const req = mod.request(
                u,
                {
                    method,
                    headers: reqHeaders,
                },
                (upRes) => {
                    responseStarted = true;
                    touchActivity();
                    const status = upRes.statusCode || 0;
                    const upHeaders = upRes.headers || {};
                    const xProtocol = String(upHeaders['x-stream-protocol'] || '').trim().toLowerCase();
                    if (xProtocol === 'openai' || xProtocol === 'gemini') {
                        job.protocol = xProtocol;
                    }
                    const xStatus = String(upHeaders['x-stream-status'] || '').trim().toLowerCase();
                    if (String(upHeaders['x-stream-truncated'] || '').trim() === '1' && !job.truncated) {
                        job.truncated = true;
                        broadcastEvent('gen_notice', {
                            jobId: job.jobId,
                            chatKey: job.chatKey,
                            message: '部分早先内容因超出中转站 4MB 缓冲已被截断，当前回复可能不完整',
                        }, job.userHandle);
                    }

                    if (status < 200 || status >= 300) {
                        const errChunks = [];
                        upRes.on('data', (c) => { touchActivity(); errChunks.push(c); });
                        upRes.on('end', () => {
                            touchActivity();
                            settle({
                                ok: false,
                                headersSent: true,
                                status,
                                headers: upHeaders,
                                bodyText: Buffer.concat(errChunks).toString('utf8'),
                                xStatus,
                            });
                        });
                        upRes.on('error', (err) => {
                            try { job._onUpstreamDrain?.(); } catch { /* ignore */ }
                            settle({
                                ok: false,
                                headersSent: true,
                                status,
                                headers: upHeaders,
                                bodyText: Buffer.concat(errChunks).toString('utf8'),
                                error: err?.message || 'stream read error',
                            });
                        });
                        return;
                    }

                    // 2xx 响应：如桥接前端尚未写头，立即透传 200 头
                    if (pipeToBridgeRes && !pipeToBridgeRes.headersSent && !pipeToBridgeRes.writableEnded) {
                        const passHeaders = {
                            'content-type': upHeaders['content-type'] || 'text/event-stream; charset=utf-8',
                            'cache-control': 'no-cache',
                        };
                        pipeToBridgeRes.writeHead(status, passHeaders);
                    }

                    let sseBuffer = '';
                    let sawFinishReason = false;
                    const upDecoder = new StringDecoder('utf8');
                    const rewriter = getJobOutputChannelRewriter(job);
                    const writeOutEvent = (outEv) => {
                        if (pipeToBridgeRes && !pipeToBridgeRes.writableEnded) {
                            try { pipeToBridgeRes.write(outEv + '\n\n'); } catch { /* ignore */ }
                        }
                        const parsed = applySseFrameToJob(job, outEv);
                        if (parsed.hasFinishReason) sawFinishReason = true;
                    };

                    upRes.on('data', (chunk) => {
                        touchActivity();
                        const str = upDecoder.write(chunk);
                        if (!rewriter) {
                            // 未启用输出通道解包：保持原样整块透传给桥接下游（包含 : keep-alive 注释帧，防止 SillyTavern 超时）
                            if (pipeToBridgeRes && !pipeToBridgeRes.writableEnded) {
                                try { pipeToBridgeRes.write(chunk); } catch { /* ignore */ }
                            }
                            sseBuffer += str;
                            let sepIdx;
                            while ((sepIdx = sseBuffer.search(/\r?\n\r?\n/)) !== -1) {
                                const matchLen = sseBuffer[sepIdx] === '\r' && sseBuffer[sepIdx + 1] === '\n' && sseBuffer[sepIdx + 2] === '\r' ? 4 : 2;
                                const rawEvent = sseBuffer.slice(0, sepIdx);
                                sseBuffer = sseBuffer.slice(sepIdx + matchLen);
                                if (rawEvent.trim()) {
                                    const parsed = applySseFrameToJob(job, rawEvent);
                                    if (parsed.hasFinishReason) sawFinishReason = true;
                                }
                            }
                            return;
                        }
                        // 启用输出通道解包：按 SSE 事件粒度改写后再下发（tool_call 帧 → delta.content 帧）
                        sseBuffer += str;
                        let sepIdx;
                        while ((sepIdx = sseBuffer.search(/\r?\n\r?\n/)) !== -1) {
                            const matchLen = sseBuffer[sepIdx] === '\r' && sseBuffer[sepIdx + 1] === '\n' && sseBuffer[sepIdx + 2] === '\r' ? 4 : 2;
                            const rawEvent = sseBuffer.slice(0, sepIdx);
                            sseBuffer = sseBuffer.slice(sepIdx + matchLen);
                            if (!rawEvent.trim()) continue;
                            for (const outEv of rewriter.rewriteEvent(rawEvent)) writeOutEvent(outEv);
                        }
                    });

                    upRes.on('end', () => {
                        touchActivity();
                        sseBuffer += upDecoder.end();
                        if (sseBuffer.trim()) {
                            if (rewriter) {
                                for (const outEv of rewriter.rewriteEvent(sseBuffer)) writeOutEvent(outEv);
                            } else {
                                const parsed = applySseFrameToJob(job, sseBuffer);
                                if (parsed.hasFinishReason) sawFinishReason = true;
                            }
                            sseBuffer = '';
                        }
                        const completedByStatus = xStatus === 'completed' || xStatus === 'aborted' || xStatus === 'error';
                        const hasStreamEnd = Boolean(job.streamEndStatus);
                        const isComplete = Boolean(job.sawDone || hasStreamEnd || sawFinishReason || completedByStatus);

                        if (rewriter && isComplete) {
                            // 仅在流正常收尾时冲刷尾部，断流时保留解码状态等待 resume 续传
                            for (const outEv of rewriter.flush()) writeOutEvent(outEv);
                            if (rewriter.stats.rewrote && !rewriter.sawDone) writeOutEvent('data: [DONE]');
                            noteOutputChannelRewrote(job);
                        }

                        try { job._onUpstreamDrain?.(); } catch { /* ignore */ }
                        settle({
                            ok: true,
                            headersSent: true,
                            status,
                            headers: upHeaders,
                            xStatus: job.streamEndStatus || xStatus,
                            isComplete,
                        });
                    });

                    upRes.on('error', (err) => {
                        try { job._onUpstreamDrain?.(); } catch { /* ignore */ }
                        settle({
                            ok: false,
                            headersSent: true,
                            status,
                            headers: upHeaders,
                            error: err?.message || 'stream read error',
                        });
                    });

                    // 连接被对端/中间层直接关闭但未触发 error 时兜底判定为断流
                    upRes.on('close', () => {
                        if (!settled && !upRes.complete) {
                            try { job._onUpstreamDrain?.(); } catch { /* ignore */ }
                            settle({
                                ok: false,
                                headersSent: true,
                                status,
                                headers: upHeaders,
                                error: 'response closed prematurely',
                            });
                        }
                    });
                },
            );

            job.activeUpstreamDestroy = () => {
                try { req.destroy(new Error('Aborted by user')); } catch { /* ignore */ }
            };

            req.on('error', (err) => {
                try { job._onUpstreamDrain?.(); } catch { /* ignore */ }
                settle({
                    ok: false,
                    headersSent: responseStarted,
                    status: responseStarted ? 200 : 0,
                    error: err?.message || 'request error',
                });
            });

            // 空闲看门狗：/v2 流式响应（含心跳）超过 idleTimeoutMs 没有任何数据，说明连接可能已被中间层静默黑洞，
            // 主动断开让上层进入幂等重发/续传，避免任务永远挂在等待中
            if (idleTimeoutMs > 0) {
                const checkEvery = Math.min(5000, Math.max(1000, Math.floor(idleTimeoutMs / 3)));
                idleTimer = setInterval(() => {
                    if (settled) return;
                    if (Date.now() - lastActivityAt >= idleTimeoutMs) {
                        appendServerLog('warn', job, `上游 ${Math.round(idleTimeoutMs / 1000)}s 无任何数据（含心跳），判定连接失活并主动断开以重连续传`);
                        try { req.destroy(new Error('upstream_idle_timeout')); } catch { /* ignore */ }
                    }
                }, checkEvery);
                if (typeof idleTimer.unref === 'function') idleTimer.unref();
            }

            if (bodyBuf && bodyBuf.length > 0) {
                req.write(bodyBuf);
            }
            req.end();
        });
    }

    function v2TransportBackoffMs(attempt) {
        const n = Math.max(1, Number(attempt) || 1);
        return Math.min(V2_TRANSPORT_RETRY_MAX_MS, 400 * Math.pow(2, Math.min(n - 1, 5)));
    }

    async function runV2RelayPump(job, bridgeRes) {
        const target = job.relayTarget;
        let currentBridgeRes = bridgeRes;
        let postAttempts = 0;
        let transportAttempts = 0;
        let needPost = !job.postSucceeded;

        const closeBridge = () => {
            if (currentBridgeRes && !currentBridgeRes.writableEnded) {
                try { currentBridgeRes.end(); } catch { /* ignore */ }
            }
        };

        // 兜底降级 /v1 单端保活。返回 'done'（已收尾）/ 'retry'（网络不可达且未向前端写出任何字节，任务保持保活继续重试）
        const runV1Fallback = async (authHeaders, reasonText) => {
            broadcastEvent('gen_notice', {
                jobId: job.jobId,
                chatKey: job.chatKey,
                message: reasonText,
            }, job.userHandle);
            job.mode = 'v1';
            appendServerLog('warn', job, reasonText);
            const v1Res = await streamFromUrlToJob(
                job,
                target.v1Url,
                'POST',
                { 'content-type': 'application/json', ...authHeaders },
                job.rawBodyBytes,
                currentBridgeRes,
            );
            if (job.abortedByUser) {
                closeBridge();
                await finalizeJob(job, 'aborted');
                return 'done';
            }
            if (!v1Res.ok && !v1Res.headersSent && !job.content && !job.reasoning) {
                appendServerLog('warn', job, `/v1 兜底请求同样网络失败 (${v1Res.error || 'network error'})，任务继续保活等待网络恢复`);
                job.mode = 'v2';
                return 'retry';
            }
            if (!v1Res.ok && v1Res.headersSent && v1Res.status >= 400) {
                if (currentBridgeRes && !currentBridgeRes.writableEnded) {
                    if (!currentBridgeRes.headersSent) {
                        currentBridgeRes.writeHead(v1Res.status, { 'content-type': 'application/json' });
                    }
                    currentBridgeRes.end(v1Res.bodyText || JSON.stringify({ error: { message: v1Res.error || `HTTP ${v1Res.status}` } }));
                }
                job.error = v1Res.bodyText || v1Res.error || `HTTP ${v1Res.status}`;
                await finalizeJob(job, 'error');
                return 'done';
            }
            closeBridge();
            await finalizeJob(job, 'completed');
            return 'done';
        };

        while (job.status === 'running' && !job.abortedByUser) {
            const authHeaders = await resolveAuthHeadersForJob(job);

            if (needPost) {
                const postHeaders = {
                    'content-type': 'application/json',
                    ...authHeaders,
                    ...(job.mockHeaders || {}),
                    'x-stream-session-id': job.sessionId,
                    'x-stream-offset': '-1',
                };

                const res = await streamFromUrlToJob(
                    job,
                    target.v2Url,
                    'POST',
                    postHeaders,
                    job.rawBodyBytes,
                    currentBridgeRes,
                    { idleTimeoutMs: V2_UPSTREAM_IDLE_TIMEOUT_MS },
                );

                if (job.abortedByUser) break;

                // 1) 降级判断：501 无条件降级，404/405 且缺能力头降级，400 stream_required 降级
                const isExplicitUnsupported = res.status === 501
                    || ((res.status === 404 || res.status === 405) && !hasCapabilityHeader(res.headers));
                const isStreamRequired = res.status === 400 && String(res.bodyText || '').includes('stream_required');

                if (isExplicitUnsupported || isStreamRequired) {
                    if (isExplicitUnsupported) {
                        capabilityCache.set(target.origin, { supported: false, status: res.status, ts: Date.now() });
                    }
                    // 降级回 /v1 单端保活
                    const fb = await runV1Fallback(authHeaders, `中转站返回 ${res.status}，自动降级为 /v1 单端保活`);
                    if (fb === 'done') return;
                    transportAttempts += 1;
                    await sleep(v2TransportBackoffMs(transportAttempts));
                    continue;
                }

                // 2) 响应头之前就失败（断网/连接被掐/请求未发出）：属于传输层瞬时故障，绝不降级、不丢弃任务。
                //    任务保持 running 并已持久化在 pending-gen-jobs.json，指数退避后以同一 sessionId 幂等重发 POST；
                //    中转站若已建好会话会直接重放/接回，不会重复生成；网络恢复后即可取回完整结果。
                if (!res.headersSent && res.status !== 500 && res.status !== 502) {
                    transportAttempts += 1;
                    const delay = v2TransportBackoffMs(transportAttempts);
                    if (transportAttempts <= 3 || transportAttempts % 5 === 0) {
                        appendServerLog('warn', job, `POST 未收到响应头即失败 (${res.error || `status=${res.status}`})，${delay}ms 后第 ${transportAttempts} 次幂等重发（任务保持保活）`);
                    }
                    await sleep(delay);
                    continue;
                }

                // 2a) 已收到 2xx 响应头但读取中途断流/空闲超时：中转站会话已建立，切换 /v2/stream/resume 从 lastSeq 续传。
                //     含假流式/长思考阶段尚未收到任何内容帧 (lastSeq=-1) 的情况：offset=-1 即从头重放，不再当作失败中止。
                if (res.headersSent && res.status >= 200 && res.status < 300 && !res.ok) {
                    job.postSucceeded = true;
                    needPost = false;
                    transportAttempts = 0;
                    postAttempts = 0;
                    appendServerLog('warn', job, `POST 流中途断开 (${res.error || 'stream error'})，切换 /v2/stream/resume 从 seq=${job.lastSeq} 续传`);
                    await sleep(300);
                    continue;
                }

                // 2b) 发头前断连 / 500 / 瞬时 502：指数退避原样重发 POST（最多 3 次）
                if (res.status === 500 || res.status === 502) {
                    postAttempts += 1;
                    const maxPostAttempts = res.status === 502 ? 2 : 3;
                    if (postAttempts <= maxPostAttempts) {
                        const delayMs = res.status === 502 ? 1000 * postAttempts : 400 * postAttempts;
                        if (res.status === 502) {
                            appendServerLog('warn', job, `上游返回瞬时 502，等待 ${delayMs}ms 后第 ${postAttempts} 次幂等重试`);
                        }
                        await sleep(delayMs);
                        continue;
                    }
                    // 重试耗尽后兜底降级 /v1 单端保活重试一次并通知前端；若 /v1 同样网络不可达则恢复保活重试，不丢弃任务
                    const fb = await runV1Fallback(authHeaders, `中转站 /v2 连续 ${res.status || '断连'}，已自动降级回 /v1 保底完成本次请求`);
                    if (fb === 'done') return;
                    postAttempts = 0;
                    transportAttempts += 1;
                    await sleep(v2TransportBackoffMs(transportAttempts));
                    continue;
                }

                // 3) 400 invalid_offset：重置 lastSeq = -1 按 restart 重发
                if (res.status === 400 && String(res.bodyText || '').includes('invalid_offset')) {
                    job.lastSeq = -1;
                    postAttempts += 1;
                    if (postAttempts <= 3) continue;
                }

                // 4) 409 session_payload_mismatch：abort + ack 旧会话，换新 sessionId 重发
                if (res.status === 409 && String(res.bodyText || '').includes('session_payload_mismatch')) {
                    await sendRelayAbort(job);
                    await sendRelayAck(job);
                    job.sessionId = genId('st');
                    job.lastSeq = -1;
                    job.acked = false;
                    postAttempts += 1;
                    if (postAttempts <= 2) continue;
                }

                // 5) 503 too_many_sessions / client_not_ready：优先读 Retry-After 响应头，最多重试 3 次后兜底降级 /v1
                if (res.status === 503) {
                    let waitSec = Number(res.headers?.['retry-after']) || 5;
                    try {
                        const parsed = JSON.parse(res.bodyText || '{}');
                        if (!res.headers?.['retry-after'] && Number(parsed?.error?.retry_after) > 0) {
                            waitSec = Number(parsed.error.retry_after);
                        }
                    } catch { /* ignore */ }
                    postAttempts += 1;
                    if (postAttempts <= 3) {
                        appendServerLog('warn', job, `中转站返回 503，等待 ${Math.min(15, waitSec)}s 后第 ${postAttempts} 次重试`);
                        await sleep(Math.min(15, waitSec) * 1000);
                        continue;
                    }
                    // 3 次后兜底降级 /v1 单端保活
                    const fb = await runV1Fallback(authHeaders, '中转站 /v2 繁忙 (503)，已自动降级回 /v1 保底完成本次请求');
                    if (fb === 'done') return;
                    postAttempts = 0;
                    transportAttempts += 1;
                    await sleep(v2TransportBackoffMs(transportAttempts));
                    continue;
                }

                // 6) 401 未授权（如密钥被删/失效）：立即 abort + 终止，不重试
                if (res.status === 401) {
                    if (currentBridgeRes && !currentBridgeRes.writableEnded) {
                        if (!currentBridgeRes.headersSent) {
                            currentBridgeRes.writeHead(401, { 'content-type': 'application/json' });
                        }
                        currentBridgeRes.end(res.bodyText || JSON.stringify({ error: { message: 'Unauthorized' } }));
                    }
                    job.error = res.bodyText || 'HTTP 401 Unauthorized';
                    await sendRelayAbort(job);
                    await finalizeJob(job, 'error');
                    return;
                }

                // 7) 其他非 2xx 错误（403 / 429 等）直接透传结束
                if (!res.ok) {
                    if (currentBridgeRes && !currentBridgeRes.writableEnded) {
                        if (!currentBridgeRes.headersSent) {
                            currentBridgeRes.writeHead(res.status || 502, { 'content-type': 'application/json' });
                        }
                        currentBridgeRes.end(res.bodyText || JSON.stringify({ error: { message: res.error || 'Upstream error' } }));
                    }
                    job.error = res.bodyText || res.error || `HTTP ${res.status}`;
                    await finalizeJob(job, 'error');
                    return;
                }

                // POST 成功进入 SSE
                job.postSucceeded = true;
                needPost = false;
                transportAttempts = 0;
                postAttempts = 0;

                if (res.isComplete) {
                    closeBridge();
                    const st = res.xStatus === 'aborted' ? 'aborted' : (res.xStatus === 'error' ? 'error' : 'completed');
                    await finalizeJob(job, st);
                    return;
                }

                // 未收到完整结束标记（如流提前正常 EOF）→ 交给下面的 /v2/stream/resume 续传循环
                await sleep(300);
                continue;
            }

            // GET /v2/stream/resume 续传循环
            const resumeUrl = `${target.origin}${target.resumePath}?session_id=${encodeURIComponent(job.sessionId)}&offset=${encodeURIComponent(String(job.lastSeq))}`;
            const res = await streamFromUrlToJob(
                job,
                resumeUrl,
                'GET',
                { ...authHeaders },
                null,
                currentBridgeRes,
                { idleTimeoutMs: V2_UPSTREAM_IDLE_TIMEOUT_MS },
            );

            if (job.abortedByUser) break;

            if (res.status === 409 && String(res.bodyText || '').includes('offset_out_of_range')) {
                let nextOffset = -1;
                try {
                    const parsed = JSON.parse(res.bodyText || '{}');
                    const fsVal = Number(parsed?.error?.first_seq);
                    if (Number.isInteger(fsVal) && fsVal > 0) nextOffset = fsVal - 1;
                } catch { /* ignore */ }
                job.lastSeq = nextOffset;
                job.truncated = true;
                appendServerLog('warn', job, `遇到 409 offset_out_of_range，自动跳至 offset=${nextOffset} 续取剩余内容`);
                await sleep(200);
                continue;
            }

            if (res.status === 410 || res.status === 409 || res.status === 401) {
                job.error = res.bodyText || `HTTP ${res.status}`;
                if (res.status === 401) await sendRelayAbort(job);
                closeBridge();
                await finalizeJob(job, 'error');
                return;
            }

            if (res.ok && res.isComplete) {
                closeBridge();
                const st = job.abortedByUser
                    ? 'aborted'
                    : (res.xStatus === 'aborted' ? 'aborted' : (res.xStatus === 'error' ? 'error' : 'completed'));
                await finalizeJob(job, st);
                return;
            }

            if (res.ok) {
                // 流正常 EOF 但缺结束标记：短暂等待后继续从 lastSeq 续传
                await sleep(300);
                continue;
            }

            // 续传连接中断/空闲超时：指数退避重试（任务保持 running 并已持久化，网络恢复后继续取回）
            transportAttempts += 1;
            const delay = v2TransportBackoffMs(transportAttempts);
            if (transportAttempts <= 3 || transportAttempts % 5 === 0) {
                appendServerLog('warn', job, `续传连接中断 (${res.error || `status=${res.status}`})，${delay}ms 后第 ${transportAttempts} 次重试续传`);
            }
            await sleep(delay);
        }

        closeBridge();
        await finalizeJob(job, job.abortedByUser ? 'aborted' : 'error');
    }

    function startLoopbackBridge() {
        if (bridgeServer) return;
        bridgeServer = http.createServer((req, res) => {
            // 4 重安全加固：拒绝任何带 Origin 或 Referer 的跨源请求（防 DNS Rebinding）
            if (req.headers.origin || req.headers.referer) {
                console.warn(`[st-native-smooth-server] 桥接器拒绝跨源访问 (403): origin=${req.headers.origin || ''} referer=${req.headers.referer || ''}`);
                res.writeHead(403, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: 'Forbidden cross-origin bridge access' }));
                return;
            }

            const reqUrl = String(req.url || '');
            const prefix = `/bridge/${bridgeToken}/`;
            if (!reqUrl.startsWith(prefix)) {
                console.warn(`[st-native-smooth-server] 桥接器拒绝无效 token 访问 (403): url=${reqUrl.slice(0, 64)}`);
                res.writeHead(403, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: 'Invalid bridge token' }));
                return;
            }

            const rest = reqUrl.slice(prefix.length);
            const slashIdx = rest.indexOf('/');
            const jobId = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
            const subPath = slashIdx >= 0 ? rest.slice(slashIdx) : '';
            const job = jobs.get(jobId);
            if (!job || job.status !== 'running') {
                res.writeHead(404, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ error: 'Job not found or inactive' }));
                return;
            }

            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                job.rawBodyBytes = Buffer.concat(chunks);
                job.authHeaders = extractAuthHeaders(req.headers);
                const resolvedTarget = buildTargetRelayUrls(job.rawTargetUrl, subPath);
                if (!resolvedTarget) {
                    // 非 /v2 支持端点（如 /v1/completions）：直接透传到原始 URL
                    const base = new URL(job.rawTargetUrl);
                    const fullUrl = `${base.protocol}//${base.host}${base.pathname.replace(/\/+$/, '')}${subPath}`;
                    job.mode = 'v1';
                    streamFromUrlToJob(
                        job,
                        fullUrl,
                        req.method || 'POST',
                        { 'content-type': 'application/json', ...job.authHeaders },
                        job.rawBodyBytes,
                        res,
                    ).then(() => {
                        if (!res.writableEnded) {
                            try { res.end(); } catch { /* ignore */ }
                        }
                        return finalizeJob(job, job.abortedByUser ? 'aborted' : 'completed');
                    }).catch((err) => {
                        job.error = err?.message || 'v1 bridge error';
                        finalizeJob(job, 'error');
                    });
                    return;
                }
                job.relayTarget = resolvedTarget;
                job.protocol = resolvedTarget.protocol;
                if (resolvedTarget.extractedQueryKey && !job.authHeaders.authorization && !job.authHeaders['x-goog-api-key']) {
                    job.authHeaders['x-goog-api-key'] = resolvedTarget.extractedQueryKey;
                }
                runV2RelayPump(job, res).catch((err) => {
                    job.error = err?.message || 'Bridge pump error';
                    finalizeJob(job, 'error');
                });
            });
        });

        bridgeServer.listen(0, '127.0.0.1', () => {
            const addr = bridgeServer.address();
            bridgePort = addr && typeof addr === 'object' ? addr.port : 0;
            console.log(`[st-native-smooth-server] 环回桥接器已监听 127.0.0.1:${bridgePort}`);
        });
    }

    async function recoverPendingJobsOnBoot() {
        let raw = '';
        try {
            raw = await fs.promises.readFile(PENDING_JOBS_FILE, 'utf8');
        } catch {
            return;
        }
        let list;
        try {
            list = JSON.parse(raw);
        } catch {
            return;
        }
        if (!Array.isArray(list) || list.length === 0) return;

        const restoredJobs = [];
        for (const item of list) {
            if (!item?.jobId) continue;
            const uHandle = String(item.userHandle || 'default-user').trim() || 'default-user';
            if (item.status === 'pending_client_finalize') {
                const job = {
                    ...item,
                    userHandle: uHandle,
                    chatKey: qualifyChatKey(uHandle, item.chatKey),
                    status: 'pending_client_finalize',
                    needsClientFinalize: true,
                    detached: true,
                    finalized: true,
                    finalizedAt: Number(item.finalizedAt) || Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
                    attachSubscribers: new Set(),
                };
                jobs.set(job.jobId, job);
                console.log(`[st-native-smooth-server] 启动恢复待前端定稿任务: ${job.jobId} (user=${uHandle})`);
                continue;
            }
            if (!item?.sessionId || !item?.relayOrigin) continue;
            const restoredOcNames = new Set(
                (Array.isArray(item.outputChannelToolNames) ? item.outputChannelToolNames : [])
                    .map((n) => String(n || '').trim())
                    .filter(Boolean),
            );
            const job = {
                ...item,
                userHandle: uHandle,
                chatKey: qualifyChatKey(uHandle, item.chatKey),
                epoch: (Number(item.epoch) || 0) + 1,
                detached: true,
                postSucceeded: true,
                status: 'running',
                rawFrames: Array.isArray(item.rawFrames) ? item.rawFrames : [],
                rawFramesBytes: Number(item.rawFramesBytes) || 0,
                outputChannelToolNames: restoredOcNames,
                outputChannelRewriter: null,
                outputChannelLogged: false,
                attachSubscribers: new Set(),
                relayTarget: {
                    protocol: item.protocol || 'openai',
                    origin: item.relayOrigin,
                    resumePath: item.relayResumePath || '/v2/stream/resume',
                    ackPath: item.relayAckPath || '/v2/stream/ack',
                    abortPath: item.relayAbortPath || '/v2/stream/abort',
                },
            };
            await loadRawResponseFromDisk(job);
            // 校准 rawFrames 与 lastSeq 一致性：
            // - 重启前未及落盘任何前段帧，或首帧不是 0（缺头）→ 必须从头补发；
            // - 含输出通道伪工具的任务：落盘帧是已解包改写后的帧（伪工具头帧被吞、序号可能从 1 开始），
            //   且解包器有跨帧状态，无法中途续接，必须重置解包器并从 seq=0 完整重放。
            const needFullReplay = restoredOcNames.size > 0
                || !Array.isArray(job.rawFrames)
                || job.rawFrames.length === 0
                || Number(job.rawFrames[0]?.seq) !== 0;
            if (needFullReplay) {
                job.rawFrames = [];
                job.rawFramesBytes = 0;
                job.lastSeq = -1;
                job.content = '';
                job.reasoning = '';
                job.toolCalls = [];
                job.outputChannelRewriter = null;
                // 清掉磁盘上的旧残帧文件，避免 /gen-pending-raw 在重放完成前把旧帧当成当前进度
                await cleanupRawStoreFile(job);
            } else {
                const lastStoredSeq = Number(job.rawFrames[job.rawFrames.length - 1]?.seq);
                if (Number.isInteger(lastStoredSeq) && lastStoredSeq >= 0) {
                    job.lastSeq = lastStoredSeq;
                }
            }
            jobs.set(job.jobId, job);
            restoredJobs.push(job);
            console.log(`[st-native-smooth-server] 启动恢复未完成任务: ${job.jobId} (user=${uHandle}, session=${job.sessionId}, lastSeq=${job.lastSeq})`);
        }

        if (restoredJobs.length > 0) {
            setTimeout(() => {
                for (const job of restoredJobs) {
                    if (job.status !== 'running' || job.finalized) continue;
                    runV2RelayPump(job, null).catch((err) => {
                        job.error = err?.message || 'Recovery failed';
                        finalizeJob(job, 'error');
                    });
                }
            }, 350);
        }
    }

    startLoopbackBridge();
    // 立即将磁盘未完成任务加载进内存 Map，/gen-status 与 /gen-events 等待该 Promise 就绪，消除重启前 50ms 查空竞态
    const recoveryReadyPromise = recoverPendingJobsOnBoot().catch(() => {});
    // 启动后先做一次超期待定稿/暂存原始响应清理，之后周期执行
    recoveryReadyPromise.then(() => pruneStalePendingFinalizeAndRaw().catch(() => {}));
    const pendingPruneTimer = setInterval(() => {
        pruneStalePendingFinalizeAndRaw().catch(() => {});
    }, PENDING_PRUNE_INTERVAL_MS);
    if (typeof pendingPruneTimer.unref === 'function') pendingPruneTimer.unref();

    // 1) 零配额能力探测
    router.get('/gen-capabilities', async (req, res) => {
        const origin = normalizeOrigin(req.query?.origin);
        if (!origin) return res.status(400).json({ ok: false, error: 'Missing or invalid origin' });
        let authHeaders = extractAuthHeaders(req.headers);
        if (Object.keys(authHeaders).length === 0) {
            try {
                const { secrets, users } = await ensureStModules();
                const handle = req.user?.profile?.handle || users.DEFAULT_USER?.handle || 'default-user';
                const dirs = users.getUserDirectories(handle);
                const secret = secrets.readSecret(dirs, secrets.SECRET_KEYS?.CUSTOM || 'api_key_custom', null);
                if (secret) authHeaders = { authorization: `Bearer ${secret}` };
            } catch { /* ignore */ }
        }
        const force = String(req.query?.force || '') === '1';
        const result = await probeRelayCapabilities(origin, authHeaders, force);
        return res.json({ ok: true, origin, ...result });
    });

    // 2) 主聊天生成入口
    router.post('/gen-proxy', express.json({ limit: '16mb' }), async (req, res) => {
        const envelope = req.body || {};
        const payload = envelope.payload && typeof envelope.payload === 'object' ? envelope.payload : null;
        const meta = envelope.meta && typeof envelope.meta === 'object' ? envelope.meta : {};
        if (!payload) {
            return res.status(400).json({ ok: false, error: 'Missing payload' });
        }

        const reqUserHandle = getReqUserHandle(req);
        const passthroughOnly = Boolean(meta.passthroughOnly);
        const chatKey = passthroughOnly ? '' : qualifyChatKey(reqUserHandle, meta.chatKey);
        const existing = chatKey ? getRunningJobByChatKey(chatKey) : null;
        if (existing) {
            return res.status(409).json({
                ok: false,
                code: 'chat_generation_in_progress',
                message: '当前聊天正在另一端生成中，请先停止或等待完成',
                job: buildPublicJobSnapshot(existing),
            });
        }

        const chatFilePath = passthroughOnly ? null : resolveChatPathFromPayload(req, meta);
        const rawTargetUrl = String(payload.custom_url || payload.reverse_proxy || '').trim();
        const targetOrigin = normalizeOrigin(rawTargetUrl);
        const canTryV2 = Boolean(!passthroughOnly && meta.enableV2 !== false && payload.stream !== false && targetOrigin && bridgePort > 0);

        let useV2 = false;
        if (canTryV2) {
            const cached = capabilityCache.get(targetOrigin);
            if (cached && Date.now() - cached.ts < CAPABILITY_CACHE_TTL_MS) {
                useV2 = cached.supported;
            } else {
                useV2 = true;
            }
        }

        const { secrets } = await ensureStModules().catch(() => ({ secrets: null }));
        const isGeminiSource = payload.chat_completion_source === 'makersuite';
        const secretKey = isGeminiSource
            ? (payload.reverse_proxy ? '' : (secrets?.SECRET_KEYS?.MAKERSUITE || 'api_key_makersuite'))
            : (payload.chat_completion_source === 'custom' ? (secrets?.SECRET_KEYS?.CUSTOM || 'api_key_custom') : '');

        const job = {
            jobId: genId('job'),
            sessionId: genId('st'),
            epoch: 0,
            mode: useV2 ? 'v2' : 'v1',
            protocol: isGeminiSource ? 'gemini' : 'openai',
            rawTargetUrl,
            relayOrigin: targetOrigin,
            relayResumePath: '/v2/stream/resume',
            relayAckPath: '/v2/stream/ack',
            relayAbortPath: '/v2/stream/abort',
            relayTarget: null,
            secretKey,
            secretId: payload.secret_id ?? null,
            userHandle: reqUserHandle,
            lastSeq: -1,
            isStream: payload.stream !== false,
            rawFrames: [],
            rawFramesBytes: 0,
            rawNonStreamBody: null,
            rawNonStreamContentType: '',
            rawStorePath: '',
            needsClientFinalize: false,
            finalStatus: '',
            content: '',
            reasoning: '',
            toolCalls: [],
            chatKey,
            chatFilePath,
            passthroughOnly,
            viaBridge: Boolean(useV2 && targetOrigin),
            outputChannelToolNames: detectOutputChannelTools(payload),
            outputChannelRewriter: null,
            outputChannelLogged: false,
            genType: String(meta.genType || 'normal'),
            baseChatLength: Number(meta.baseChatLength) || 0,
            lastMesSignature: String(meta.lastMesSignature || ''),
            model: String(payload.model || meta.model || ''),
            charName: String(meta.charName || ''),
            status: 'running',
            detached: false,
            abortedByUser: false,
            savedByServer: false,
            finalized: false,
            acked: false,
            mockHeaders: extractMockHeaders(req.headers),
            attachSubscribers: new Set(),
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };
        jobs.set(job.jobId, job);
        appendServerLog('info', job, `发起托管 [${passthroughOnly ? 'V1旁路' : (useV2 ? 'V2主聊' : 'V1主聊')}] model=${job.model || 'unknown'} stream=${payload.stream !== false}`);
        if (!passthroughOnly) {
            broadcastEvent('gen_started', buildPublicJobSnapshot(job), job.userHandle);
            // 任务创建即落盘：避免启动后 400ms 防抖窗口内进程被杀导致任务丢失、前端无法恢复
            await flushPendingJobsToDisk();
        }

        // 构造发给 SillyTavern 原生 /api/backends/chat-completions/generate 的请求体
        const forwardPayload = { ...payload };
        if (useV2 && targetOrigin) {
            const bridgeUrl = `http://127.0.0.1:${bridgePort}/bridge/${bridgeToken}/${job.jobId}`;
            if (forwardPayload.custom_url) {
                forwardPayload.custom_url = bridgeUrl;
            } else if (forwardPayload.reverse_proxy) {
                forwardPayload.reverse_proxy = bridgeUrl;
            }
        }

        // 监听浏览器连接意外断开（非主动 stop，且未收到完整 [DONE]）
        // 留出 180ms 宽限期，避免用户点 #mes_stop 时 fetch abort 与 /gen-abort 请求竞态导致误判为断连保活
        let clientDisconnected = false;
        let streamDoneWritten = false;
        let detachGraceTimer = null;
        job.cancelDetachGrace = () => {
            if (detachGraceTimer) {
                clearTimeout(detachGraceTimer);
                detachGraceTimer = null;
            }
        };
        res.on('close', () => {
            if (job.sawDone || streamDoneWritten) return;
            if (!res.writableEnded && !res.writableFinished && job.status === 'running' && !job.abortedByUser) {
                clientDisconnected = true;
                if (detachGraceTimer) clearTimeout(detachGraceTimer);
                detachGraceTimer = setTimeout(() => {
                    detachGraceTimer = null;
                    if (job.abortedByUser || job.finalized || job.status !== 'running' || job.sawDone || streamDoneWritten) return;
                    job.detached = true;
                    if (!passthroughOnly) {
                        job.epoch += 1;
                        scheduleSavePendingJobs();
                        broadcastEvent('gen_detached', buildPublicJobSnapshot(job), job.userHandle);
                        appendServerLog('warn', job, `前端断连，服务端接管保活 epoch=${job.epoch} seq=${job.lastSeq}`);
                    } else {
                        appendServerLog('info', job, '旁路请求前端断开，后端继续保活收尾（不写 .jsonl）');
                    }
                }, 180);
            }
        });

        // 内部转发给 SillyTavern 原生生成接口（带当前请求的 Cookie 与 CSRF 头）
        const stPort = req.socket?.localPort || Number(process.env.PORT) || 8000;
        const forwardHeaders = {
            'content-type': 'application/json',
        };
        if (req.headers.cookie) forwardHeaders.cookie = req.headers.cookie;
        if (req.headers['x-csrf-token']) forwardHeaders['x-csrf-token'] = req.headers['x-csrf-token'];
        if (req.headers.authorization) forwardHeaders.authorization = req.headers.authorization;

        const stReq = http.request(
            `http://127.0.0.1:${stPort}/api/backends/chat-completions/generate`,
            {
                method: 'POST',
                headers: forwardHeaders,
            },
            (stRes) => {
                if (!clientDisconnected && !res.headersSent) {
                    res.writeHead(stRes.statusCode || 200, {
                        'content-type': stRes.headers['content-type'] || 'text/event-stream; charset=utf-8',
                        'cache-control': 'no-cache, no-transform',
                        'x-accel-buffering': 'no',
                        'x-st-ns-job-id': job.jobId,
                        'x-st-ns-epoch': String(job.epoch),
                    });
                }

                let v1Buffer = '';
                const stDecoder = new StringDecoder('utf8');
                // 仅当请求未经过环回桥（ST 直接连中转站）时，输出通道解包与 v1 帧解析才在这里做；
                // 经过桥接器的请求已由 streamFromUrlToJob 完成改写与解析，避免重复处理。
                const directFromSt = !job.viaBridge;
                const outRewriter = directFromSt ? getJobOutputChannelRewriter(job) : null;
                const writeToClient = (text) => {
                    if (!clientDisconnected && !res.writableEnded) {
                        try {
                            res.write(text);
                            res.flush?.();
                        } catch { /* ignore */ }
                    }
                };
                const handleOutEvent = (outEv) => {
                    if (outEv.includes('data: [DONE]')) streamDoneWritten = true;
                    writeToClient(outEv + '\n\n');
                    if (job.mode === 'v1') applySseFrameToJob(job, outEv);
                };
                stRes.on('data', (chunk) => {
                    const chunkStr = stDecoder.write(chunk);
                    if (job.isStream === false) {
                        // 非流式：整包收集，待 end 时统一解包/落状态后再回给前端
                        v1Buffer += chunkStr;
                        return;
                    }
                    if (outRewriter) {
                        v1Buffer += chunkStr;
                        let idx;
                        while ((idx = v1Buffer.search(/\r?\n\r?\n/)) !== -1) {
                            const mLen = v1Buffer[idx] === '\r' && v1Buffer[idx + 1] === '\n' && v1Buffer[idx + 2] === '\r' ? 4 : 2;
                            const ev = v1Buffer.slice(0, idx);
                            v1Buffer = v1Buffer.slice(idx + mLen);
                            if (!ev.trim()) continue;
                            for (const outEv of outRewriter.rewriteEvent(ev)) handleOutEvent(outEv);
                        }
                        return;
                    }
                    if (chunkStr.includes('data: [DONE]')) {
                        streamDoneWritten = true;
                    }
                    writeToClient(chunk);
                    // 若走 v1 单端保活模式（且未经过桥接器），由这里直接解析 SSE 累积内容
                    if (job.mode === 'v1' && directFromSt) {
                        v1Buffer += chunkStr;
                        let idx;
                        while ((idx = v1Buffer.search(/\r?\n\r?\n/)) !== -1) {
                            const mLen = v1Buffer[idx] === '\r' && v1Buffer[idx + 1] === '\n' && v1Buffer[idx + 2] === '\r' ? 4 : 2;
                            const ev = v1Buffer.slice(0, idx);
                            v1Buffer = v1Buffer.slice(idx + mLen);
                            if (ev.trim()) applySseFrameToJob(job, ev);
                        }
                    }
                });

                stRes.on('end', () => {
                    const rest = stDecoder.end();
                    if (job.isStream === false) {
                        // 非流式 JSON 响应：先尝试输出通道解包，再整包回给前端并落 job 状态
                        v1Buffer += rest;
                        const rawBody = v1Buffer;
                        v1Buffer = '';
                        let bodyToSend = rawBody;
                        if (job.mode === 'v1' && directFromSt) {
                            const rewritten = rewriteNonStreamJsonForOutputChannel(rawBody, { toolNames: job.outputChannelToolNames });
                            if (rewritten) {
                                bodyToSend = rewritten.text;
                                const rw = getJobOutputChannelRewriter(job);
                                if (rw) {
                                    rw.stats.rewrote = true;
                                    rw.stats.toolName = rw.stats.toolName || rewritten.toolName;
                                    rw.stats.decodedChars += rewritten.content.length;
                                }
                                noteOutputChannelRewrote(job);
                            }
                        }
                        writeToClient(bodyToSend);
                        if (job.mode === 'v1') {
                            applyNonStreamJsonToJob(job, bodyToSend, stRes.headers['content-type']);
                            finalizeJob(job, job.abortedByUser ? 'aborted' : 'completed');
                        }
                    } else if (outRewriter) {
                        v1Buffer += rest;
                        if (v1Buffer.trim()) {
                            for (const outEv of outRewriter.rewriteEvent(v1Buffer)) handleOutEvent(outEv);
                        }
                        v1Buffer = '';
                        for (const outEv of outRewriter.flush()) handleOutEvent(outEv);
                        if (outRewriter.stats.rewrote && !outRewriter.sawDone && !streamDoneWritten && job.mode === 'v1') {
                            // 上游已正常结束但没发 [DONE]：补一个，保证前端定稿
                            handleOutEvent('data: [DONE]');
                        }
                        if (job.mode === 'v1') {
                            noteOutputChannelRewrote(job);
                            finalizeJob(job, job.abortedByUser ? 'aborted' : 'completed');
                        }
                    } else {
                        v1Buffer += rest;
                        if (job.mode === 'v1' && directFromSt) {
                            if (v1Buffer.trim()) applySseFrameToJob(job, v1Buffer);
                            finalizeJob(job, job.abortedByUser ? 'aborted' : 'completed');
                        }
                    }
                    if (!clientDisconnected && !res.writableEnded) {
                        try { res.end(); } catch { /* ignore */ }
                    }
                });

                stRes.on('error', (err) => {
                    if (job.mode === 'v1') {
                        job.error = err?.message || 'ST stream error';
                        finalizeJob(job, 'error');
                    }
                    if (!clientDisconnected && !res.writableEnded) {
                        try { res.end(); } catch { /* ignore */ }
                    }
                });
            },
        );

        stReq.on('error', (err) => {
            if (job.abortedByUser) {
                finalizeJob(job, 'aborted');
                return;
            }
            job.error = err?.message || 'ST internal forward failed';
            if (!clientDisconnected && !res.headersSent) {
                res.status(502).json({ error: { message: job.error } });
            }
            finalizeJob(job, 'error');
        });

        job.abortStReq = () => {
            try { stReq.destroy(); } catch { /* ignore */ }
        };

        stReq.write(JSON.stringify(forwardPayload));
        stReq.end();
    });

    // 3) 刷新重连 / 多设备挂载实时流（仅消费桥接器本地缓冲，不另开中转站订阅）
    router.get('/gen-sse-token', (req, res) => {
        const userHandle = getReqUserHandle(req);
        const token = issueSseToken(userHandle);
        return res.json({ ok: true, token, userHandle });
    });

    router.get('/gen-attach', async (req, res) => {
        const tokenEntry = verifySseToken(req);
        if (!tokenEntry) {
            return res.status(403).json({ ok: false, error: 'Missing or invalid SSE token' });
        }
        await recoveryReadyPromise;
        const reqHandle = tokenEntry.userHandle || getReqUserHandle(req);
        const jobId = String(req.query?.jobId || '').trim();
        const job = jobs.get(jobId);
        if (!job || (job.userHandle && job.userHandle !== reqHandle)) {
            return res.status(404).json({ ok: false, error: 'Job not found' });
        }

        res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            'x-accel-buffering': 'no',
            connection: 'keep-alive',
        });

        const initSnap = buildPublicJobSnapshot(job);
        res.write(`event: init\ndata: ${JSON.stringify(initSnap)}\n\n`);

        if (job.status !== 'running') {
            res.write(`event: done\ndata: ${JSON.stringify(initSnap)}\n\n`);
            res.end();
            return;
        }

        job.attachSubscribers.add(res);
        const hb = setInterval(() => {
            if (!res.writableEnded) {
                try { res.write(': keep-alive\n\n'); } catch { /* ignore */ }
            }
        }, 15000);

        req.on('close', () => {
            clearInterval(hb);
            job.attachSubscribers.delete(res);
        });
    });

    // 4) 查询当前聊天任务状态（等待启动恢复就绪，并严格按账号隔离）
    router.get('/gen-status', async (req, res) => {
        await recoveryReadyPromise;
        const reqHandle = getReqUserHandle(req);
        const rawKey = String(req.query?.chatKey || '').trim();
        const targetKey = rawKey ? qualifyChatKey(reqHandle, rawKey) : '';
        const running = [];
        const pendingFinalize = [];
        const completed = [];
        for (const job of jobs.values()) {
            if (job.userHandle && job.userHandle !== reqHandle) continue;
            if (targetKey && job.chatKey !== targetKey) continue;
            if (job.status === 'running') running.push(buildPublicJobSnapshot(job));
            else if (job.status === 'pending_client_finalize') pendingFinalize.push(buildPublicJobSnapshot(job));
            else completed.push(buildPublicJobSnapshot(job));
        }
        return res.json({ ok: true, userHandle: reqHandle, running, pendingFinalize, completed });
    });

    // 4.0) 拉取暂存的原始响应（供前端接管后走原生解析/工具提取管线）
    router.get('/gen-pending-raw', async (req, res) => {
        await recoveryReadyPromise;
        const reqHandle = getReqUserHandle(req);
        const jobId = String(req.query?.jobId || '').trim();
        const job = jobs.get(jobId);
        if (!job || (job.userHandle && job.userHandle !== reqHandle)) {
            return res.status(404).json({ ok: false, error: 'Job not found' });
        }
        const rawData = await loadRawResponseFromDisk(job);
        if (!rawData) {
            return res.status(404).json({ ok: false, error: 'Raw response not found' });
        }
        return res.json({
            ok: true,
            job: buildPublicJobSnapshot(job),
            isStream: rawData.isStream,
            contentType: rawData.contentType,
            rawFrames: rawData.rawFrames,
            rawBody: rawData.rawBody,
        });
    });

    // 4.1) 查询后端托管日志与连接状态（区分 v2 主聊 / v1 主聊 / v1 旁路，按账号隔离）
    router.get('/gen-logs', (req, res) => {
        const reqHandle = getReqUserHandle(req);
        const filter = String(req.query?.filter || 'all').trim();
        const running = [];
        let runningV2 = 0;
        let runningV1Main = 0;
        let runningPassthrough = 0;
        for (const job of jobs.values()) {
            if (job.status !== 'running') continue;
            if (job.userHandle && job.userHandle !== reqHandle) continue;
            const snap = {
                ...buildPublicJobSnapshot(job),
                passthroughOnly: Boolean(job.passthroughOnly),
            };
            running.push(snap);
            if (job.passthroughOnly) runningPassthrough += 1;
            else if (job.mode === 'v2') runningV2 += 1;
            else runningV1Main += 1;
        }
        const logs = serverLogs.filter((entry) => {
            if (entry.userHandle && entry.userHandle !== reqHandle) return false;
            if (filter === 'v2') return entry.mode === 'v2' && entry.kind === 'main';
            if (filter === 'v1') return entry.mode === 'v1' && entry.kind === 'main';
            if (filter === 'passthrough') return entry.kind === 'passthrough';
            if (filter === 'error') return entry.level === 'error';
            if (filter === 'warn') return entry.level === 'error' || entry.level === 'warn';
            return true;
        });
        return res.json({
            ok: true,
            summary: {
                runningTotal: running.length,
                runningV2,
                runningV1Main,
                runningPassthrough,
            },
            running,
            logs: logs.slice(-150),
        });
    });

    router.post('/gen-logs/clear', (req, res) => {
        const reqHandle = getReqUserHandle(req);
        for (let i = serverLogs.length - 1; i >= 0; i--) {
            if (!serverLogs[i].userHandle || serverLogs[i].userHandle === reqHandle) {
                serverLogs.splice(i, 1);
            }
        }
        return res.json({ ok: true });
    });

    // 5) 全局生成事件订阅（等待启动恢复就绪，并严格按账号隔离）
    router.get('/gen-events', async (req, res) => {
        const tokenEntry = verifySseToken(req);
        if (!tokenEntry) {
            return res.status(403).json({ ok: false, error: 'Missing or invalid SSE token' });
        }
        await recoveryReadyPromise;
        const reqHandle = tokenEntry.userHandle || getReqUserHandle(req);
        res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            'x-accel-buffering': 'no',
            connection: 'keep-alive',
        });
        const runningList = [];
        for (const job of jobs.values()) {
            if (job.status === 'running' && (!job.userHandle || job.userHandle === reqHandle)) {
                runningList.push(buildPublicJobSnapshot(job));
            }
        }
        res.write(`event: snapshot\ndata: ${JSON.stringify({ userHandle: reqHandle, running: runningList })}\n\n`);
        const sub = { res, userHandle: reqHandle };
        eventSubscribers.add(sub);
        const hb = setInterval(() => {
            if (!res.writableEnded) {
                try { res.write(': keep-alive\n\n'); } catch { /* ignore */ }
            }
        }, 20000);

        req.on('close', () => {
            clearInterval(hb);
            eventSubscribers.delete(sub);
        });
    });

    // 6) 主动停止生成（支持区分在线点停 vs 脱离原生流式的恢复/旁观强停保留非空正文）
    router.post('/gen-abort', express.json({ limit: '32kb' }), async (req, res) => {
        await recoveryReadyPromise;
        const reqHandle = getReqUserHandle(req);
        const jobId = String(req.body?.jobId || '').trim();
        const rawChatKey = String(req.body?.chatKey || '').trim();
        const qKey = rawChatKey ? qualifyChatKey(reqHandle, rawChatKey) : '';
        const allowSavePartial = Boolean(req.body?.allowSavePartial);
        const forceObserver = Boolean(req.body?.forceObserver);
        const triggerSource = String(req.body?.triggerSource || 'unknown').slice(0, 40);
        const trustedVal = typeof req.body?.isTrusted === 'boolean' ? String(req.body.isTrusted) : 'unknown';
        const uaShort = String(req.headers['user-agent'] || '').replace(/\s+/g, ' ').slice(0, 90);

        let targetJob = jobId ? jobs.get(jobId) : getRunningJobByChatKey(qKey);
        if (!targetJob || (targetJob.userHandle && targetJob.userHandle !== reqHandle)) {
            return res.json({ ok: true, found: false });
        }
        appendServerLog('warn', targetJob, `收到停止请求 source=${triggerSource} trusted=${trustedVal} ua="${uaShort}"`);
        targetJob.abortedByUser = true;
        targetJob.allowSavePartial = allowSavePartial;
        targetJob.forceObserverAbort = forceObserver;
        targetJob.status = 'aborted';
        try { targetJob.cancelDetachGrace?.(); } catch { /* ignore */ }
        if (targetJob.mode === 'v2' && targetJob.activeUpstreamDestroy && !targetJob.finalized) {
            // 先通知中转站停止推流并留出短暂收尾窗口收完在途帧，再断流落盘（防中转站日志与前端差 1 帧）
            const waitDrain = new Promise((resolve) => {
                const timer = setTimeout(() => {
                    targetJob._onUpstreamDrain = null;
                    resolve();
                }, 350);
                targetJob._onUpstreamDrain = () => {
                    clearTimeout(timer);
                    targetJob._onUpstreamDrain = null;
                    resolve();
                };
            });
            await Promise.allSettled([sendRelayAbort(targetJob), waitDrain]);
            targetJob._onUpstreamDrain = null;
            try { targetJob.abortStReq?.(); } catch { /* ignore */ }
            try { targetJob.activeUpstreamDestroy?.(); } catch { /* ignore */ }
        } else {
            try { targetJob.abortStReq?.(); } catch { /* ignore */ }
            try { targetJob.activeUpstreamDestroy?.(); } catch { /* ignore */ }
            await sendRelayAbort(targetJob);
        }
        await finalizeJob(targetJob, 'aborted');
        // OWNER 在线点停兜底：前端原生保存可能因页面崩溃/断网/保存锁未完成而丢失半截回复，
        // 启动定时器等待原生保存确认，超时未确认则转 pending_client_finalize 暂存原始响应待前端定稿
        if (!allowSavePartial
            && !targetJob.passthroughOnly
            && !targetJob.clientSaved
            && !targetJob.savedByServer
            && !targetJob.needsClientFinalize
            && targetJob.status !== 'pending_client_finalize') {
            const hasRaw = (Array.isArray(targetJob.rawFrames) && targetJob.rawFrames.length > 0)
                || (typeof targetJob.rawNonStreamBody === 'string' && targetJob.rawNonStreamBody.trim().length > 0);
            if (hasRaw || hasJobOutput(targetJob)) {
                scheduleOwnerStopFallback(targetJob);
                appendServerLog('info', targetJob, `OWNER 点停已启动 ${Math.round(OWNER_STOP_FALLBACK_MS / 1000)}s 原生保存兜底定时器`);
            }
        }
        return res.json({
            ok: true,
            found: true,
            jobId: targetJob.jobId,
            savedByServer: Boolean(targetJob.savedByServer),
        });
    });

    // 7) 在线前端原生保存确认 + epoch 校验 + 广播 chat_persisted + 触发 ACK
    router.post('/gen-client-saved', express.json({ limit: '32kb' }), async (req, res) => {
        const reqHandle = getReqUserHandle(req);
        const jobId = String(req.body?.jobId || '').trim();
        const clientEpoch = Number(req.body?.epoch);
        const job = jobs.get(jobId);
        if (!job || (job.userHandle && job.userHandle !== reqHandle)) {
            return res.json({ ok: true, found: false });
        }
        if (Number.isFinite(clientEpoch) && clientEpoch !== job.epoch) {
            return res.status(409).json({
                ok: false,
                code: 'epoch_staled',
                message: '后端已接管该次回复写入，前端请放弃重复保存',
                serverEpoch: job.epoch,
            });
        }
        job.clientEnded = true;
        const recForJob = job.chatKey ? recentEndedChatKeys.get(job.chatKey) : null;
        const ownerAbortPendingNative = Boolean(
            job.abortedByUser
            && job.allowSavePartial === false
            && !job.savedByServer
            && !job.clientSaved
            && !(recForJob && recForJob.persisted)
        );
        if (ownerAbortPendingNative) {
            // OWNER 点停时酒馆 GENERATION_ENDED 早于原生 saveChat 完成，不能据此判定已落盘；
            // 保留兜底定时器，等待原生保存完成（notifyExternalChatSaved）或超时转暂存定稿
            await sendRelayAck(job);
            return res.json({ ok: true, acked: Boolean(job.acked), deferredNativeSave: true });
        }
        job.clientSaved = true;
        if (job.clientSaveTimer) {
            clearTimeout(job.clientSaveTimer);
            job.clientSaveTimer = null;
        }
        // 前端已确认原生保存完成：任务必须彻底收尾，否则停留在 pending_client_finalize 会被
        // /gen-status 继续当作「待定稿」下发，后续任何页面重开/对账都会再次把它插进聊天造成重复楼层
        if (job.status === 'pending_client_finalize' || job.needsClientFinalize) {
            job.needsClientFinalize = false;
            job.status = job.finalStatus || 'completed';
            await cleanupRawStoreFile(job);
        }
        removeJobFromPendingAndPersist(job);
        if (job.chatKey) {
            const rec = recentEndedChatKeys.get(job.chatKey);
            if (!rec || !rec.persisted) {
                markAndBroadcastChatPersisted(job.userHandle, job.chatKey, job.jobId, 'client_saved', job.chatFilePath);
            }
        }
        await sendRelayAck(job);
        if (job.status !== 'running') {
            setTimeout(() => {
                if (jobs.get(job.jobId) === job && job.status !== 'running' && job.status !== 'pending_client_finalize') {
                    jobs.delete(job.jobId);
                }
            }, COMPLETED_RETENTION_MS);
        }
        return res.json({ ok: true, acked: Boolean(job.acked) });
    });

    // 8) 前端处理完原始响应后，单条精确落盘定稿（绝不前端全量覆盖 .jsonl）
    router.post('/gen-finalize-message', express.json({ limit: '16mb' }), async (req, res) => {
        await recoveryReadyPromise;
        const reqHandle = getReqUserHandle(req);
        const body = req.body || {};
        const jobId = String(body.jobId || '').trim();
        const finalizedMes = body.finalizedMes && typeof body.finalizedMes === 'object' ? body.finalizedMes : null;
        if (!jobId || !finalizedMes) {
            return res.status(400).json({ ok: false, error: 'Missing jobId or finalizedMes' });
        }

        const job = jobs.get(jobId) || null;
        if (job && job.userHandle && job.userHandle !== reqHandle) {
            return res.status(403).json({ ok: false, error: 'Forbidden' });
        }

        const meta = body.meta && typeof body.meta === 'object' ? body.meta : {};
        const chatFilePath = job?.chatFilePath || resolveChatPathFromPayload(req, meta);
        if (!chatFilePath) {
            return res.status(400).json({ ok: false, error: 'Cannot resolve chatFilePath' });
        }

        const genType = String(body.genType || job?.genType || 'normal');
        const baseChatLength = Number.isFinite(Number(body.baseChatLength))
            ? Number(body.baseChatLength)
            : (Number(job?.baseChatLength) || 0);
        const lastMesSignature = typeof body.lastMesSignature === 'string'
            ? body.lastMesSignature
            : String(job?.lastMesSignature || '');
        const forceAfterReload = Boolean(body.forceAfterReload);
        const clientBase = String(body.baseHash || req.get('x-st-ns-chat-base') || '').trim();

        const writeResult = await withChatFileLock(chatFilePath, async () => {
            let raw;
            try {
                raw = await fs.promises.readFile(chatFilePath, 'utf8');
            } catch {
                return { ok: false, status: 404, code: 'chat_file_not_found' };
            }
            const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
            if (lines.length === 0) {
                return { ok: false, status: 400, code: 'invalid_jsonl_empty' };
            }

            const parsed = [];
            for (const line of lines) {
                try {
                    parsed.push(JSON.parse(line));
                } catch {
                    return { ok: false, status: 400, code: 'invalid_jsonl_parse' };
                }
            }
            const header = parsed[0];
            if (!header || (header.chat_metadata === undefined && header.user_name === undefined && header.name === undefined)) {
                return { ok: false, status: 400, code: 'invalid_jsonl_header' };
            }

            // 幂等去重：检查是否已存在同 jobId
            for (let i = 1; i < parsed.length; i++) {
                if (parsed[i]?.extra?.st_ns_job_id === jobId) {
                    return { ok: true, alreadyPersisted: true, diskChatLength: parsed.length - 1, baseHash: hashText(raw) };
                }
            }

            const diskChatLength = parsed.length - 1;
            const diskBase = hashText(raw);
            // 幂等去重（内容级）：OWNER 点停兜底定稿时，若磁盘尾部已是本次相同回复（原生保存抢先落盘），
            // 直接视为已定稿，避免重复追加一条相同楼层
            if (genType === 'normal' && job && job.abortedByUser && diskChatLength === baseChatLength + 1) {
                const diskTail = parsed[parsed.length - 1];
                const diskTailMes = String(diskTail?.mes || '').trim();
                const finalMes = String(finalizedMes.mes || '').trim();
                const rawContent = String(job.content || '').trim();
                const sameContent = diskTailMes.length > 0 && (
                    diskTailMes === finalMes
                    || (rawContent.length >= 10 && (diskTailMes.startsWith(rawContent) || rawContent.startsWith(diskTailMes)))
                );
                if (diskTail && !diskTail.is_user && sameContent) {
                    return { ok: true, alreadyPersisted: true, diskChatLength, baseHash: diskBase };
                }
            }
            // v0.7 CAS：携带 baseHash 时必须与磁盘当前内容哈希一致（409 stale_base 由前端按 jobId 去重重试）
            if (clientBase && clientBase !== diskBase) {
                return {
                    ok: false,
                    status: 409,
                    code: 'stale_base',
                    error: 'stale_base',
                    diskBase,
                    diskMsgCount: diskChatLength,
                    message: '聊天文件已被其他写入者改动，定稿写入被拦截',
                };
            }
            const lastIdx = parsed.length - 1;
            const lastMsg = lastIdx >= 1 ? parsed[lastIdx] : null;
            const diskLastSig = computeMesSignature(lastMsg);

            if (!forceAfterReload) {
                const lenOk = genType === 'regenerate'
                    ? (diskChatLength === baseChatLength || diskChatLength === baseChatLength + 1)
                    : (diskChatLength === baseChatLength);
                const sigOk = !lastMesSignature || diskChatLength !== baseChatLength || diskLastSig === lastMesSignature;
                if (!lenOk || !sigOk) {
                    return {
                        ok: false,
                        status: 409,
                        code: 'conflict_chat_modified',
                        diskChatLength,
                        expectedBaseChatLength: baseChatLength,
                    };
                }
            }

            const msgToWrite = {
                ...finalizedMes,
                extra: {
                    ...(finalizedMes.extra && typeof finalizedMes.extra === 'object' ? finalizedMes.extra : {}),
                    st_ns_job_id: jobId,
                },
            };

            if ((genType === 'continue' || genType === 'swipe' || genType === 'regenerate') && lastMsg && !lastMsg.is_user) {
                parsed[lastIdx] = msgToWrite;
            } else {
                parsed.push(msgToWrite);
            }

            const outText = parsed.map((o) => JSON.stringify(o)).join('\n');
            let committedBase = '';
            if (chatStore && typeof chatStore.commitChatFile === 'function') {
                const committed = await chatStore.commitChatFile(chatFilePath, {
                    baseHash: diskBase,
                    buildContent: () => outText,
                    snapshotDir: getSnapshotDir(job?.userHandle || reqHandle),
                });
                committedBase = committed.baseHash || '';
            } else {
                const tmpPath = `${chatFilePath}.${process.pid}.tmp`;
                await fs.promises.writeFile(tmpPath, outText, 'utf8');
                await fs.promises.rename(tmpPath, chatFilePath);
                committedBase = hashText(outText);
            }
            return { ok: true, alreadyPersisted: false, diskChatLength: parsed.length - 1, baseHash: committedBase };
        });

        if (!writeResult.ok) {
            return res.status(writeResult.status || 500).json(writeResult);
        }
        // 登记刚定稿的聊天文件，供 /api/chats/save 中间件拦截旧页面/旧视图把刚定稿楼层覆盖掉
        recordRecentFinalized(chatFilePath, jobId, job?.userHandle || reqHandle);

        // 直接写盘绕过了 /api/chats/save 中间件，这里在响应头回传最新版本号，前端据此同步乐观锁版本表
        const finalizedRev = computeChatFileRev(chatFilePath);
        if (finalizedRev) {
            try { res.setHeader('X-ST-NS-Chat-Rev', finalizedRev); } catch { /* ignore */ }
        }
        const finalizedBase = writeResult.baseHash || '';
        if (finalizedBase) {
            try { res.setHeader('X-ST-NS-Chat-Base', finalizedBase); } catch { /* ignore */ }
        }

        if (job) {
            job.clientSaved = true;
            job.needsClientFinalize = false;
            job.status = job.finalStatus || 'completed';
            if (job.clientSaveTimer) {
                clearTimeout(job.clientSaveTimer);
                job.clientSaveTimer = null;
            }
            await cleanupRawStoreFile(job);
            removeJobFromPendingAndPersist(job);
            if (job.chatKey) {
                recentEndedChatKeys.set(job.chatKey, {
                    ts: Date.now(),
                    jobId: job.jobId,
                    userHandle: job.userHandle || reqHandle,
                    persisted: true,
                });
                markAndBroadcastChatPersisted(job.userHandle || reqHandle, job.chatKey, job.jobId, 'client_finalized', chatFilePath);
            }
            if (!job.acked && job.mode === 'v2') {
                await sendRelayAck(job);
            }
            setTimeout(() => {
                if (jobs.get(job.jobId) === job && job.status !== 'running' && job.status !== 'pending_client_finalize') {
                    jobs.delete(job.jobId);
                }
            }, COMPLETED_RETENTION_MS);
        }

        return res.json({
            ok: true,
            alreadyPersisted: Boolean(writeResult.alreadyPersisted),
            diskChatLength: writeResult.diskChatLength,
            baseHash: writeResult.baseHash || '',
        });
    });

    return {
        notifyExternalChatSaved,
        getRecentFinalizedInfo,
        pruneStalePendingFinalizeAndRaw,
        getStats: () => ({
            activeGenJobs: Array.from(jobs.values()).filter((j) => j.status === 'running').length,
            pendingFinalizeJobs: Array.from(jobs.values()).filter((j) => j.status === 'pending_client_finalize').length,
            bridgePort,
        }),
        shutdown: async () => {
            if (pendingPruneTimer) clearInterval(pendingPruneTimer);
            if (saveJobsTimer) {
                clearTimeout(saveJobsTimer);
                saveJobsTimer = null;
            }
            await flushPendingJobsToDisk();
            for (const sub of eventSubscribers) {
                try { sub.res?.end(); } catch { /* ignore */ }
            }
            eventSubscribers.clear();
            if (bridgeServer) {
                try { bridgeServer.close(); } catch { /* ignore */ }
                bridgeServer = null;
            }
        },
    };
}

module.exports = {
    installStreamResume,
};
