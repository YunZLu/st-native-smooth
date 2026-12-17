'use strict';

/**
 * chat-store.js — 聊天文件安全存储核心（v0.7）
 *
 * 职责：
 *  1) 内容哈希（baseHash = sha256(文件原始字节)），按 path + mtimeMs + size 缓存；
 *  2) 行偏移索引（按 path + mtimeMs + size 失效），供 /chat-range 按段读取；
 *  3) 单一提交入口 commitChatFile：CAS 校验 + 幂等短路 + 写前快照 + 原子写 + 独占创建；
 *  4) 写前快照按“每聊天最多 N 份 + 总大小上限”裁剪。
 *
 * 约定：聊天文件每行一个 JSON 对象，第 0 行为 header，第 i 条消息位于第 i+1 行。
 * 与酒馆原生写入格式保持一致：chat.map(m => JSON.stringify(m)).join('\n')（无末尾换行）。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const BASE_CACHE_MAX = 32;
const LINE_INDEX_CACHE_MAX = 8;
const DEFAULT_MAX_SNAPSHOTS = 20;
const DEFAULT_MAX_SNAPSHOT_BYTES = 512 * 1024 * 1024;
// 写前快照节流：同一聊天文件 10s 内只保留一份写前快照（沿用酒馆备份节流习惯），
// 避免 64MB 长聊天连续保存时每次都整份复制 64MB；首次写入/超过 10s 必定快照。
const DEFAULT_SNAPSHOT_MIN_INTERVAL_MS = 10 * 1000;
const lastSnapshotAtByFile = new Map(); // `${snapshotDir}|${absPath}` -> ts
const RANGE_MAX_FLOORS = 50;
const RANGE_MAX_BYTES = 8 * 1024 * 1024;
// slim 模式响应体极小（仅展示字段 + 截断文本），允许更大的原始行跨度，避免 64MB 长聊天顶部楼层因单楼超大而永远 413
const RANGE_SLIM_MAX_BYTES = 48 * 1024 * 1024;
const SLIM_MES_MAX_CHARS = 4000;

const baseCache = new Map(); // absPath -> { mtimeMs, size, baseHash }
const lineIndexCache = new Map(); // absPath -> { mtimeMs, size, lineStarts, lineEnds, totalCount }
const fileLocks = new Map(); // absPath -> Promise

function sha256Hex(input) {
    return crypto.createHash('sha256').update(input).digest('hex');
}

function makeError(code, status, extra = {}) {
    const err = new Error(code);
    err.code = code;
    err.status = status;
    Object.assign(err, extra);
    return err;
}

function withFileLock(filePath, fn) {
    const key = path.resolve(filePath);
    const prev = fileLocks.get(key) || Promise.resolve();
    const next = prev.then(() => fn(), () => fn());
    const tail = next.catch(() => {});
    fileLocks.set(key, tail);
    tail.finally(() => {
        if (fileLocks.get(key) === tail) fileLocks.delete(key);
    });
    return next;
}

function rememberBase(absPath, mtimeMs, size, baseHash) {
    if (baseCache.has(absPath)) baseCache.delete(absPath);
    baseCache.set(absPath, { mtimeMs, size, baseHash });
    while (baseCache.size > BASE_CACHE_MAX) {
        const oldest = baseCache.keys().next().value;
        baseCache.delete(oldest);
    }
}

/**
 * 计算聊天文件内容哈希（sha256 hex），带 stat 缓存。
 * 文件不存在返回 null。
 */
async function getChatBaseHash(filePath) {
    if (!filePath) return null;
    const absPath = path.resolve(filePath);
    let st;
    try {
        st = await fs.promises.stat(absPath);
        if (!st.isFile()) return null;
    } catch {
        baseCache.delete(absPath);
        return null;
    }
    const cached = baseCache.get(absPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return { baseHash: cached.baseHash, size: st.size, mtimeMs: st.mtimeMs };
    }
    try {
        const raw = await fs.promises.readFile(absPath);
        // 读取期间文件可能被改写：以读取后的 stat 为准，避免缓存错配
        const st2 = await fs.promises.stat(absPath);
        const baseHash = sha256Hex(raw);
        if (st2.mtimeMs === st.mtimeMs && st2.size === st.size) {
            rememberBase(absPath, st.mtimeMs, st.size, baseHash);
        }
        return { baseHash, size: raw.length, mtimeMs: st.mtimeMs };
    } catch {
        baseCache.delete(absPath);
        return null;
    }
}

function getChatBaseHashSync(filePath) {
    if (!filePath) return null;
    const absPath = path.resolve(filePath);
    try {
        const st = fs.statSync(absPath);
        if (!st.isFile()) return null;
        const cached = baseCache.get(absPath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
            return { baseHash: cached.baseHash, size: st.size, mtimeMs: st.mtimeMs };
        }
        const raw = fs.readFileSync(absPath);
        const baseHash = sha256Hex(raw);
        rememberBase(absPath, st.mtimeMs, st.size, baseHash);
        return { baseHash, size: st.size, mtimeMs: st.mtimeMs };
    } catch {
        baseCache.delete(absPath);
        return null;
    }
}

function invalidateBaseCache(filePath) {
    if (filePath) baseCache.delete(path.resolve(filePath));
}

function countLines(raw) {
    if (!raw || raw.length === 0) return { lineCount: 0, msgCount: 0 };
    const isBuf = Buffer.isBuffer(raw);
    const nl = isBuf ? 10 : '\n';
    let count = 0;
    for (let i = 0; i < raw.length; i++) {
        if (raw[i] === nl) count++;
    }
    const endsWithNl = raw[raw.length - 1] === nl;
    const lineCount = count + (endsWithNl ? 0 : 1);
    return { lineCount, msgCount: Math.max(0, lineCount - 1) };
}

/**
 * 构建行偏移索引（缓存）。返回 { mtimeMs, size, lineStarts, lineEnds, totalCount }。
 * lineStarts/lineEnds 为原始字节偏移（不含换行符），索引 0 为 header 行。
 */
async function getLineIndex(filePath) {
    const absPath = path.resolve(filePath);
    const st = await fs.promises.stat(absPath);
    if (!st.isFile()) throw makeError('not_a_file', 400);
    const cached = lineIndexCache.get(absPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached;
    }
    const raw = await fs.promises.readFile(absPath);
    const lineStarts = [];
    const lineEnds = [];
    let pos = 0;
    const len = raw.length;
    while (pos <= len) {
        let nl = raw.indexOf(0x0A, pos);
        if (nl === -1) nl = len;
        let s = pos;
        let e = nl;
        // 跳过空行（与 readChatHeadAndTailRawJson 的 trimJsonLineBuf 行为一致）
        while (s < e && (raw[s] === 0x20 || raw[s] === 0x09 || raw[s] === 0x0D)) s++;
        while (e > s && (raw[e - 1] === 0x20 || raw[e - 1] === 0x09 || raw[e - 1] === 0x0D)) e--;
        if (e > s) {
            lineStarts.push(s);
            lineEnds.push(e);
        }
        if (nl >= len) break;
        pos = nl + 1;
    }
    const idx = {
        mtimeMs: st.mtimeMs,
        size: st.size,
        lineStarts,
        lineEnds,
        totalCount: Math.max(0, lineStarts.length - 1),
    };
    if (lineIndexCache.has(absPath)) lineIndexCache.delete(absPath);
    lineIndexCache.set(absPath, idx);
    while (lineIndexCache.size > LINE_INDEX_CACHE_MAX) {
        const oldest = lineIndexCache.keys().next().value;
        lineIndexCache.delete(oldest);
    }
    return idx;
}

function slimMessage(obj, maxChars = 0) {
    let mes = typeof obj?.mes === 'string' ? obj.mes : '';
    if (maxChars > 0 && mes.length > maxChars) {
        mes = `${mes.slice(0, maxChars)}…`;
    }
    const out = {
        mes,
        name: obj?.name ?? '',
        is_user: Boolean(obj?.is_user),
        send_date: obj?.send_date ?? '',
        swipe_id: Number.isFinite(Number(obj?.swipe_id)) ? Number(obj.swipe_id) : 0,
    };
    if (obj?.is_system === true) out.is_system = true;
    return out;
}

/**
 * 按楼层区间读取消息（start/end 均为 0 基楼层号，含端点）。
 * slim=true 时只返回展示字段；slim=false 返回原始解析对象。
 * 单次最多 50 楼、8MB，超限分别截断 / 抛 413。
 */
async function readChatRange(filePath, start, end, options = {}) {
    const slim = options.slim !== false;
    const absPath = path.resolve(filePath);
    let s = Number(start);
    let e = Number(end);
    if (!Number.isFinite(s)) s = 0;
    if (!Number.isFinite(e)) e = s;
    s = Math.max(0, Math.floor(s));
    e = Math.max(s, Math.floor(e));
    const requestedEnd = e;
    if (e - s + 1 > RANGE_MAX_FLOORS) {
        e = s + RANGE_MAX_FLOORS - 1;
    }

    const idx = await getLineIndex(absPath);
    const totalCount = idx.totalCount;
    const clampedEnd = Math.min(e, totalCount - 1);
    const truncated = requestedEnd > clampedEnd;
    if (s >= totalCount || clampedEnd < s) {
        return { baseHash: null, start: s, end: clampedEnd, totalCount, messages: [], truncated: requestedEnd > Math.max(s, totalCount - 1) };
    }

    const firstLine = s + 1;
    const lastLine = clampedEnd + 1;
    const startByte = idx.lineStarts[firstLine];
    const endByte = idx.lineEnds[lastLine];
    const byteLen = endByte - startByte;
    const maxBytes = slim ? RANGE_SLIM_MAX_BYTES : RANGE_MAX_BYTES;
    if (byteLen > maxBytes) {
        throw makeError('range_too_large', 413, { byteLen, maxBytes });
    }

    const fh = await fs.promises.open(absPath, 'r');
    let buf;
    try {
        buf = Buffer.allocUnsafe(byteLen);
        const { bytesRead } = await fh.read(buf, 0, byteLen, startByte);
        if (bytesRead < byteLen) buf = buf.subarray(0, bytesRead);
    } finally {
        await fh.close();
    }

    const messages = [];
    let pos = 0;
    const len = buf.length;
    while (pos < len && messages.length < (clampedEnd - s + 1)) {
        let nl = buf.indexOf(0x0A, pos);
        if (nl === -1) nl = len;
        let ls = pos;
        let le = nl;
        while (ls < le && (buf[ls] === 0x20 || buf[ls] === 0x09 || buf[ls] === 0x0D)) ls++;
        while (le > ls && (buf[le - 1] === 0x20 || buf[le - 1] === 0x09 || buf[le - 1] === 0x0D)) le--;
        if (le > ls) {
            const lineStr = buf.subarray(ls, le).toString('utf8');
            let obj;
            try {
                obj = JSON.parse(lineStr);
            } catch {
                throw makeError('invalid_jsonl_line', 500, { line: s + 1 + messages.length });
            }
            messages.push(slim ? slimMessage(obj, SLIM_MES_MAX_CHARS) : obj);
        }
        pos = nl + 1;
    }

    return {
        baseHash: null, // 由调用方填充，避免重复读文件
        start: s,
        end: clampedEnd,
        totalCount,
        messages,
        truncated,
    };
}

function sanitizeSnapshotBase(filePath) {
    const base = path.basename(filePath).replace(/\.jsonl$/i, '');
    return base.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'chat';
}

function formatSnapshotStamp(date = new Date()) {
    const pad = (n, l = 2) => String(n).padStart(l, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`;
}

async function pruneSnapshots(snapshotDir, prefix, maxCount, maxBytes) {
    try {
        const names = await fs.promises.readdir(snapshotDir);
        const entries = [];
        for (const name of names) {
            if (!name.startsWith(prefix)) continue;
            try {
                const st = await fs.promises.stat(path.join(snapshotDir, name));
                if (st.isFile()) entries.push({ name, mtimeMs: st.mtimeMs, size: st.size });
            } catch { /* ignore */ }
        }
        entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
        let total = 0;
        let kept = 0;
        for (const ent of entries) {
            const withinCount = kept < maxCount;
            const withinBytes = (total + ent.size) <= maxBytes;
            if (withinCount && withinBytes) {
                kept++;
                total += ent.size;
            } else {
                try { await fs.promises.unlink(path.join(snapshotDir, ent.name)); } catch { /* ignore */ }
            }
        }
    } catch { /* ignore */ }
}

/**
 * 写前快照：把即将被覆盖的旧文件内容复制到 snapshotDir，并按配额裁剪。
 */
async function snapshotChatFile(filePath, rawBuf, options = {}) {
    if (!options.snapshotDir || options.snapshot === false) return '';
    const snapshotDir = options.snapshotDir;
    const maxCount = Number.isFinite(Number(options.maxSnapshots)) ? Number(options.maxSnapshots) : DEFAULT_MAX_SNAPSHOTS;
    const maxBytes = Number.isFinite(Number(options.maxSnapshotBytes)) ? Number(options.maxSnapshotBytes) : DEFAULT_MAX_SNAPSHOT_BYTES;
    const minIntervalMs = Number.isFinite(Number(options.snapshotMinIntervalMs))
        ? Math.max(0, Number(options.snapshotMinIntervalMs))
        : DEFAULT_SNAPSHOT_MIN_INTERVAL_MS;
    const throttleKey = `${snapshotDir}|${filePath}`;
    const now = Date.now();
    const lastAt = lastSnapshotAtByFile.get(throttleKey) || 0;
    if (minIntervalMs > 0 && lastAt > 0 && (now - lastAt) < minIntervalMs) {
        return '';
    }
    try {
        await fs.promises.mkdir(snapshotDir, { recursive: true });
        const base = sanitizeSnapshotBase(filePath);
        const prefix = `chat_${base}_`;
        const rand = crypto.randomBytes(2).toString('hex');
        const name = `${prefix}${formatSnapshotStamp()}_${rand}.jsonl`;
        const target = path.join(snapshotDir, name);
        await fs.promises.writeFile(target, rawBuf);
        lastSnapshotAtByFile.set(throttleKey, now);
        await pruneSnapshots(snapshotDir, prefix, maxCount, maxBytes);
        return target;
    } catch {
        return '';
    }
}

function serializeChatLines(chatArray) {
    return (chatArray || []).map((m) => JSON.stringify(m)).join('\n');
}

/**
 * 单一提交入口：CAS + 幂等 + 写前快照 + 原子写（目标不存在时独占创建）。
 *
 * @param {string} filePath 目标聊天文件路径
 * @param {object} opts
 * @param {string} [opts.baseHash] 调用方认为的磁盘当前内容哈希（创建模式可省略）
 * @param {(currentRaw: Buffer|null) => string|Promise<string>} opts.buildContent 生成新文件内容（无末尾换行）
 * @param {string} [opts.snapshotDir] 快照目录（按用户隔离）
 * @param {boolean} [opts.requireBase=true] 文件已存在时是否强制校验 baseHash
 * @param {boolean} [opts.createOnly=false] 仅允许创建（目标已存在直接 409 file_exists）
 * @param {boolean} [opts.snapshot=true] 是否写前快照
 * @returns {Promise<{ok:true, baseHash:string, msgCount:number, created?:boolean, idempotent?:boolean, snapshotPath?:string}>}
 * @throws Error { code: 'stale_base'|'file_exists'|'base_required'|'io_error', status, diskBase?, diskMsgCount? }
 */
async function commitChatFile(filePath, opts = {}) {
    const absPath = path.resolve(filePath);
    const requireBase = opts.requireBase !== false;
    const createOnly = opts.createOnly === true;
    const snapshot = opts.snapshot !== false;
    const buildContent = opts.buildContent;

    if (typeof buildContent !== 'function') {
        throw makeError('build_content_required', 500);
    }

    return withFileLock(absPath, async () => {
        let exists = false;
        let currentRaw = null;
        try {
            const st = await fs.promises.stat(absPath);
            exists = st.isFile();
            if (exists) currentRaw = await fs.promises.readFile(absPath);
        } catch (err) {
            if (err && err.code !== 'ENOENT') throw err;
            exists = false;
        }

        if (!exists) {
            const content = String(await buildContent(null));
            // 独占创建：wx 保证绝不覆盖并发写入者
            try {
                const fh = await fs.promises.open(absPath, 'wx');
                try {
                    await fh.writeFile(content, 'utf8');
                } finally {
                    await fh.close();
                }
            } catch (err) {
                if (err && err.code === 'EEXIST') {
                    throw makeError('file_exists', 409);
                }
                throw err;
            }
            const { msgCount } = countLines(content);
            const baseHash = sha256Hex(content);
            try {
                const st = await fs.promises.stat(absPath);
                rememberBase(absPath, st.mtimeMs, st.size, baseHash);
            } catch { /* ignore */ }
            lineIndexCache.delete(absPath);
            return { ok: true, created: true, baseHash, msgCount };
        }

        if (createOnly) {
            throw makeError('file_exists', 409);
        }

        const diskBase = sha256Hex(currentRaw);
        const { msgCount: diskMsgCount } = countLines(currentRaw);

        if (requireBase && !opts.baseHash) {
            throw makeError('base_required', 409, { diskBase, diskMsgCount });
        }

        const newContent = String(await buildContent(currentRaw));
        const newHash = sha256Hex(newContent);
        if (newHash === diskBase) {
            // 幂等：内容与磁盘完全一致，不写盘不产生快照（即使 base 已过期也返回 200）
            try {
                const st = await fs.promises.stat(absPath);
                rememberBase(absPath, st.mtimeMs, st.size, diskBase);
            } catch { /* ignore */ }
            return { ok: true, baseHash: diskBase, msgCount: diskMsgCount, idempotent: true };
        }
        if (requireBase && opts.baseHash && opts.baseHash !== diskBase) {
            throw makeError('stale_base', 409, { diskBase, diskMsgCount });
        }

        let snapshotPath = '';
        if (snapshot) {
            snapshotPath = await snapshotChatFile(absPath, currentRaw, {
                snapshotDir: opts.snapshotDir,
                maxSnapshots: opts.maxSnapshots,
                maxSnapshotBytes: opts.maxSnapshotBytes,
                snapshotMinIntervalMs: opts.snapshotMinIntervalMs,
            });
        }

        const tmpPath = `${absPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        try {
            await fs.promises.writeFile(tmpPath, newContent, 'utf8');
            await fs.promises.rename(tmpPath, absPath);
        } catch (err) {
            try { await fs.promises.unlink(tmpPath); } catch { /* ignore */ }
            throw err;
        }

        const { msgCount } = countLines(newContent);
        try {
            const st = await fs.promises.stat(absPath);
            rememberBase(absPath, st.mtimeMs, st.size, newHash);
        } catch { /* ignore */ }
        lineIndexCache.delete(absPath);
        return { ok: true, baseHash: newHash, msgCount, idempotent: false, snapshotPath };
    });
}

module.exports = {
    sha256Hex,
    withFileLock,
    getChatBaseHash,
    getChatBaseHashSync,
    invalidateBaseCache,
    getLineIndex,
    readChatRange,
    snapshotChatFile,
    serializeChatLines,
    commitChatFile,
    countLines,
    slimMessage,
    RANGE_MAX_FLOORS,
    RANGE_MAX_BYTES,
    DEFAULT_MAX_SNAPSHOTS,
    DEFAULT_MAX_SNAPSHOT_BYTES,
    DEFAULT_SNAPSHOT_MIN_INTERVAL_MS,
};
