'use strict';

/**
 * 输出通道伪工具解包器（Output Channel Unwrapper）
 *
 * 某些预设（例如「我即浪潮」的输出通道功能）会在请求里临时追加一个「伪工具」，
 * 要求模型把整轮正文写进该工具调用的参数（标准形状 {"content":"..."}）里，
 * 再由浏览器端脚本把 tool_calls 还原成普通 delta.content。
 *
 * 一旦请求改由插件后端转发，浏览器端的还原脚本可能看不到响应流，
 * 前端就只剩空的 delta.content。本模块在服务端把这类伪工具调用解包回正文：
 *   1. detectOutputChannelTools(payload)  —— 请求阶段从 tools 定义里识别输出通道工具；
 *   2. OutputChannelStreamRewriter        —— 逐帧改写 SSE：tool_call 增量 → delta.content；
 *   3. rewriteNonStreamJsonForOutputChannel —— 非流式 JSON 响应的同类解包。
 *
 * 安全闸门：
 *   - 只接管在请求 tools 里被识别为输出通道的工具；
 *   - 若响应里已经出现普通正文（delta.content / Gemini text），一律不再接管；
 *   - 可用环境变量 ST_NS_OUTPUT_CHANNEL_DISABLE=1 关闭，或用
 *     ST_NS_OUTPUT_CHANNEL_TOOLS=name1,name2 追加自定义工具名。
 */

const KNOWN_OUTPUT_TOOL_NAMES = ['actual_content'];

const CONTENT_KEYS = [
    'content', 'actual_content', 'text', 'output',
    'response', 'reply', 'message', 'result', 'ans', 'answer',
];

const ESCAPE_MAP = {
    '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
};

function normalizeToolName(name) {
    let s = String(name || '').trim().toLowerCase();
    if (!s) return '';
    // 去掉命名空间前缀：functions.xxx / default_api:xxx / ns/xxx
    const seg = s.match(/(?:^|[.:/])([^.:/]+)$/);
    if (seg && seg[1]) s = seg[1];
    // 去掉双下划线命名空间：ns__xxx
    const dunder = s.lastIndexOf('__');
    if (dunder >= 0 && dunder + 2 < s.length) s = s.slice(dunder + 2);
    return s;
}

function isOutputChannelDisabled() {
    return String(process.env.ST_NS_OUTPUT_CHANNEL_DISABLE || '').trim() === '1';
}

function getConfiguredToolNames() {
    const set = new Set();
    for (const n of KNOWN_OUTPUT_TOOL_NAMES) {
        const bare = normalizeToolName(n);
        if (bare) set.add(bare);
    }
    const env = String(process.env.ST_NS_OUTPUT_CHANNEL_TOOLS || '');
    for (const part of env.split(',')) {
        const bare = normalizeToolName(part);
        if (bare) set.add(bare);
    }
    return set;
}

function isOutputChannelDescription(desc) {
    const d = String(desc || '');
    if (!d) return false;
    if (/浪潮/.test(d) && /(输出|回复|reply|output)/i.test(d)) return true;
    if (/(全部|所有|整轮|完整).{0,12}(输出|回复|正文|内容).{0,12}(写|放|填)/.test(d)) return true;
    if (/put\s+(?:your\s+)?(?:complete|entire|full)\s+(?:final\s+)?(?:reply|response|output|answer)/i.test(d)) return true;
    return false;
}

function isOutputChannelSchema(params) {
    let p = params;
    if (typeof p === 'string') {
        try { p = JSON.parse(p); } catch { return false; }
    }
    if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
    const props = p.properties;
    if (!props || typeof props !== 'object' || Array.isArray(props)) return false;
    const keys = Object.keys(props);
    if (keys.length !== 1 || keys[0] !== 'content') return false;
    const c = props.content;
    if (!c || typeof c !== 'object' || String(c.type || '').toLowerCase() !== 'string') return false;
    const req = Array.isArray(p.required) ? p.required : [];
    return req.includes('content');
}

const WAVE_MESSAGE_MARKERS = /【本轮交付方式】|<wave_delivery>|<\/wave_delivery>|\[\[WAVE_CONTEXT_BEGIN_|wave_context_reference/;

function messageContentText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        let out = '';
        for (const p of content) {
            if (typeof p === 'string') out += p;
            else if (p && typeof p.text === 'string') out += p.text;
        }
        return out;
    }
    return '';
}

function payloadLooksLikeWaveRequest(payload) {
    const messages = Array.isArray(payload?.messages) ? payload.messages : [];
    for (const m of messages) {
        if (!m || typeof m !== 'object') continue;
        if (WAVE_MESSAGE_MARKERS.test(messageContentText(m.content))) return true;
    }
    return false;
}

function detectOutputChannelTools(payload) {
    const names = new Set();
    if (isOutputChannelDisabled()) return names;
    const configured = getConfiguredToolNames();
    const tools = Array.isArray(payload?.tools) ? payload.tools : [];
    const declaredBareNames = new Set();
    let hasWaveContextTool = false;
    for (const t of tools) {
        if (!t || typeof t !== 'object') continue;
        const fn = t.function && typeof t.function === 'object' ? t.function : t;
        const rawName = typeof fn.name === 'string' ? fn.name.trim() : '';
        if (!rawName) continue;
        const bare = normalizeToolName(rawName);
        declaredBareNames.add(bare);
        const desc = String(fn.description || '');
        if (bare === 'wave_context_reference' || /本轮续写资料/.test(desc)) hasWaveContextTool = true;
        const matched = configured.has(bare)
            || isOutputChannelDescription(desc)
            || (isOutputChannelSchema(fn.parameters) && /(输出|回复|reply|output|final|完整)/i.test(desc));
        if (matched) names.add(bare);
    }
    // 兜底：浪潮系预设（我即浪潮 / 我即渊神 …）的请求里没有注入 actual_content 工具定义时，
    // 仍按已知输出通道名接管响应里的 actual_content 伪工具调用。
    // 典型场景 1：预设前端脚本在沙箱 iframe 里 fetch 钩子失配，没能把 actual_content 注入请求，
    //   但上游仍按约定返回该伪工具调用；此时服务端照样把正文解包出来。
    // 典型场景 2：请求没有任何 tools（如「我即渊神」预设），浪潮输出通道走「文本标记」模式
    //   （【本轮交付方式】 / <wave_delivery>），浏览器脚本会在回包时把整段正文重新拼成单帧，
    //   且只认 delta.content，不认 actual_content 工具调用；服务端先解包成正文才能被前端还原。
    // 普通请求（既没有浪潮搬运工具、消息里也没有浪潮标记）不会触发此兜底，避免影响真实客户端工具。
    const waveRequest = hasWaveContextTool || payloadLooksLikeWaveRequest(payload);
    if (waveRequest) {
        for (const n of configured) {
            if (!declaredBareNames.has(n)) names.add(n);
        }
    }
    return names;
}

/* ---------------- 参数内容提取 ---------------- */

function extractContentFromArgsObject(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    for (const k of CONTENT_KEYS) {
        if (typeof obj[k] === 'string') return obj[k];
    }
    const vals = Object.values(obj).filter((v) => typeof v === 'string');
    if (vals.length === 1) return vals[0];
    return null;
}

/**
 * 从（可能不完整的）arguments 原始 JSON 文本里扫描正文前缀。
 * 只负责标准形状 "content":"..." 的增量解码，供流式实时吐字使用。
 */
function scanContentStringPrefix(raw) {
    const src = String(raw || '');
    const keyRe = /"(content|actual_content|text|output|response|reply|message|result|ans|answer)"\s*:\s*"/i;
    const m = keyRe.exec(src);
    if (!m) return { found: false, value: '', complete: false };
    let i = m.index + m[0].length;
    let out = '';
    while (i < src.length) {
        const ch = src[i];
        if (ch === '"') return { found: true, value: out, complete: true };
        if (ch === '\\') {
            if (i + 1 >= src.length) break;
            const esc = src[i + 1];
            if (esc === 'u') {
                if (i + 6 > src.length) break;
                const hex = src.slice(i + 2, i + 6);
                if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
                out += String.fromCharCode(parseInt(hex, 16));
                i += 6;
                continue;
            }
            if (Object.prototype.hasOwnProperty.call(ESCAPE_MAP, esc)) out += ESCAPE_MAP[esc];
            else out += esc;
            i += 2;
            continue;
        }
        out += ch;
        i += 1;
    }
    return { found: true, value: out, complete: false };
}

function extractContentFromArgsRaw(raw) {
    const s = String(raw || '');
    if (!s.trim()) return null;
    try {
        const parsed = JSON.parse(s);
        if (typeof parsed === 'string') return parsed;
        const v = extractContentFromArgsObject(parsed);
        if (typeof v === 'string') return v;
    } catch { /* fall through */ }
    const prefix = scanContentStringPrefix(s);
    if (prefix.found && prefix.value) return prefix.value;
    const m = s.match(/"(?:content|actual_content|text|output|response|reply|message|result|ans|answer)"\s*:\s*"((?:[^"\\]|\\.)*)/i);
    if (m && m[1] !== undefined) {
        try { return JSON.parse(`"${m[1]}"`); } catch {
            return m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"');
        }
    }
    return null;
}

/* ---------------- SSE 帧工具 ---------------- */

function parseSseEvent(rawEvent) {
    const lines = String(rawEvent || '').split(/\r?\n/);
    const otherLines = [];
    const dataLines = [];
    for (const line of lines) {
        if (!line) continue;
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        else otherLines.push(line);
    }
    return {
        otherLines,
        dataLines,
        data: dataLines.join('\n'),
        hasData: dataLines.length > 0,
    };
}

function buildSseEvent(otherLines, dataStr) {
    const lines = [];
    for (const l of otherLines || []) lines.push(l);
    lines.push(`data: ${dataStr}`);
    return lines.join('\n');
}

function cloneWithout(obj, key) {
    const out = {};
    for (const k of Object.keys(obj)) {
        if (k !== key) out[k] = obj[k];
    }
    return out;
}

function makeOpenAiContentEvent(prefixLines, base, choiceIndex, text) {
    const frame = {
        ...base,
        choices: [{ index: choiceIndex, delta: { content: text }, finish_reason: null }],
    };
    return buildSseEvent(prefixLines, JSON.stringify(frame));
}

function makeOpenAiToolEvent(prefixLines, obj, choice, fromMessage, toolCalls) {
    const clonedChoice = { ...choice };
    if (fromMessage) {
        clonedChoice.message = { ...choice.message, tool_calls: toolCalls };
    } else {
        clonedChoice.delta = { ...(choice.delta || {}), tool_calls: toolCalls };
    }
    const cloned = { ...obj, choices: [clonedChoice] };
    return buildSseEvent(prefixLines, JSON.stringify(cloned));
}

function makeOpenAiFinishEvent(prefixLines, obj, choice, finishReason) {
    const clonedChoice = { ...choice, finish_reason: finishReason };
    const cloned = { ...obj, choices: [clonedChoice] };
    return buildSseEvent(prefixLines, JSON.stringify(cloned));
}

function makeGeminiPartsEvent(prefixLines, base, cand, parts, finishReason) {
    const content = { ...(cand.content || {}), role: cand.content?.role || 'model', parts };
    const newCand = { ...cand, content };
    if (finishReason !== undefined) newCand.finishReason = finishReason;
    const frame = { ...base, candidates: [newCand] };
    return buildSseEvent(prefixLines, JSON.stringify(frame));
}

/* ---------------- 流式改写器 ---------------- */

class OutputChannelStreamRewriter {
    constructor(options = {}) {
        const rawNames = options.toolNames instanceof Set
            ? Array.from(options.toolNames)
            : (Array.isArray(options.toolNames) ? options.toolNames : []);
        this.toolNames = new Set(rawNames.map(normalizeToolName).filter(Boolean));
        this.enabled = this.toolNames.size > 0;
        this.sawPlainContent = false;
        this.sawDone = false;
        this.tools = new Map();
        this.stats = { rewrote: false, toolName: '', decodedChars: 0 };
    }

    _getTool(index) {
        let st = this.tools.get(index);
        if (!st) {
            st = {
                index,
                name: '',
                decided: null,
                pending: [],
                argsRaw: '',
                emitted: '',
                emittedAny: false,
                contentTemplate: null,
            };
            this.tools.set(index, st);
        }
        return st;
    }

    _decideName(name) {
        const bare = normalizeToolName(name);
        if (!bare) return null;
        if (this.toolNames.has(bare)) return true;
        for (const cand of this.toolNames) {
            if (cand.startsWith(bare) || bare.startsWith(cand)) return null; // 可能还在分片里
        }
        return false;
    }

    _takeDecodedDelta(st, value) {
        if (typeof value !== 'string' || value.length === 0) return '';
        if (!st.emitted) {
            st.emitted = value;
            st.emittedAny = true;
            this.stats.rewrote = true;
            this.stats.decodedChars += value.length;
            return value;
        }
        if (value.length > st.emitted.length && value.startsWith(st.emitted)) {
            const delta = value.slice(st.emitted.length);
            st.emitted = value;
            st.emittedAny = true;
            this.stats.rewrote = true;
            this.stats.decodedChars += delta.length;
            return delta;
        }
        return '';
    }

    _flushTool(st) {
        if (st.decided === true) {
            const full = extractContentFromArgsRaw(st.argsRaw);
            if (typeof full === 'string' && full.length > 0) {
                const delta = this._takeDecodedDelta(st, full);
                if (delta && st.contentTemplate) {
                    const t = st.contentTemplate;
                    return [makeOpenAiContentEvent(t.prefixLines, t.base, t.choiceIndex, delta)];
                }
            }
            return [];
        }
        if (st.decided === null) {
            st.decided = false;
            const pend = st.pending.slice();
            st.pending.length = 0;
            return pend;
        }
        return [];
    }

    _flushAll() {
        const out = [];
        for (const st of this.tools.values()) {
            const events = this._flushTool(st);
            for (const ev of events) out.push(ev);
        }
        return out;
    }

    /** 流结束/EOF 时调用，补齐尚未吐出的尾部正文（幂等）。 */
    flush() {
        if (!this.enabled) return [];
        return this._flushAll();
    }

    /** 逐条处理一个 SSE 事件文本（不含结尾空行），返回需要下发的事件文本数组。 */
    rewriteEvent(rawEvent) {
        if (!this.enabled) return [rawEvent];
        const parsed = parseSseEvent(rawEvent);
        if (!parsed.hasData) return [rawEvent];
        const data = parsed.data;
        if (data === '[DONE]') {
            this.sawDone = true;
            const out = this._flushAll();
            out.push(rawEvent);
            return out;
        }
        let obj;
        try { obj = JSON.parse(data); } catch { return [rawEvent]; }
        if (!obj || typeof obj !== 'object') return [rawEvent];
        if (Array.isArray(obj.candidates)) return this._handleGeminiEvent(rawEvent, parsed, obj);
        if (Array.isArray(obj.choices)) return this._handleOpenAiEvent(rawEvent, parsed, obj);
        return [rawEvent];
    }

    _handleOpenAiEvent(rawEvent, parsed, obj) {
        const choice = obj.choices[0];
        if (!choice || typeof choice !== 'object') return [rawEvent];
        const delta = choice.delta;
        const message = choice.message;

        if (delta) {
            if (typeof delta.content === 'string' && delta.content.length > 0) this.sawPlainContent = true;
            else if (Array.isArray(delta.content) && delta.content.some((p) => typeof p?.text === 'string' && p.text.length > 0)) this.sawPlainContent = true;
        } else if (message && typeof message.content === 'string' && message.content.length > 0) {
            this.sawPlainContent = true;
        }

        let toolCalls = null;
        let fromMessage = false;
        if (delta && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
            toolCalls = delta.tool_calls;
        } else if (!delta && message && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
            toolCalls = message.tool_calls;
            fromMessage = true;
        }

        const base = cloneWithout(obj, 'choices');
        const choiceIndex = Number.isInteger(choice.index) ? choice.index : 0;

        if (toolCalls) {
            const contentOut = [];
            const passthrough = [];
            let handled = false;
            for (let i = 0; i < toolCalls.length; i++) {
                const tc = toolCalls[i];
                if (!tc || typeof tc !== 'object') continue;
                handled = true;
                const index = Number.isInteger(tc.index) && tc.index >= 0 ? tc.index : i;
                const st = this._getTool(index);
                if (!st.contentTemplate) {
                    st.contentTemplate = { prefixLines: parsed.otherLines, base, choiceIndex };
                }
                const fn = tc.function && typeof tc.function === 'object' ? tc.function : null;
                const nameDelta = fn && typeof fn.name === 'string' ? fn.name : '';
                const argsDelta = fn && typeof fn.arguments === 'string' ? fn.arguments : '';
                if (nameDelta) st.name += nameDelta;
                if (argsDelta) st.argsRaw += argsDelta;
                if (st.decided === null && st.name) {
                    const decision = this._decideName(st.name);
                    if (decision === false || (decision === true && this.sawPlainContent)) {
                        st.decided = false;
                    } else if (decision === true) {
                        st.decided = true;
                        this.stats.toolName = this.stats.toolName || st.name;
                    }
                }
                if (st.decided === null) {
                    st.pending.push(makeOpenAiToolEvent(parsed.otherLines, obj, choice, fromMessage, [tc]));
                    continue;
                }
                if (st.decided === false) {
                    if (st.pending.length) {
                        for (const ev of st.pending) passthrough.push(ev);
                        st.pending.length = 0;
                    }
                    passthrough.push(makeOpenAiToolEvent(parsed.otherLines, obj, choice, fromMessage, [tc]));
                    continue;
                }
                // 输出通道工具：解码正文增量，丢弃工具帧
                const prefix = scanContentStringPrefix(st.argsRaw);
                if (prefix.found) {
                    const deltaText = this._takeDecodedDelta(st, prefix.value);
                    if (deltaText) contentOut.push(makeOpenAiContentEvent(parsed.otherLines, base, choiceIndex, deltaText));
                }
            }
            if (!handled) return this._handleOpenAiPlainFrame(rawEvent, parsed, obj, choice);
            if (choice.finish_reason) {
                const flushed = this._flushAll();
                const finishEvent = this._buildOpenAiFinishEvent(rawEvent, parsed, obj, choice);
                return [...contentOut, ...passthrough, ...flushed, finishEvent];
            }
            return [...contentOut, ...passthrough];
        }

        return this._handleOpenAiPlainFrame(rawEvent, parsed, obj, choice);
    }

    _buildOpenAiFinishEvent(rawEvent, parsed, obj, choice) {
        const fr = choice.finish_reason;
        if (this.stats.rewrote && (fr === 'tool_calls' || fr === 'function_call')) {
            return makeOpenAiFinishEvent(parsed.otherLines, obj, choice, 'stop');
        }
        return rawEvent;
    }

    _handleOpenAiPlainFrame(rawEvent, parsed, obj, choice) {
        if (!choice.finish_reason) return [rawEvent];
        const flushed = this._flushAll();
        const main = this._buildOpenAiFinishEvent(rawEvent, parsed, obj, choice);
        if (!flushed.length) return [main];
        return [...flushed, main];
    }

    _handleGeminiEvent(rawEvent, parsed, obj) {
        const cand = obj.candidates[0];
        if (!cand || typeof cand !== 'object') return [rawEvent];
        const parts = cand?.content?.parts;
        if (Array.isArray(parts)) {
            for (const p of parts) {
                if (typeof p?.text === 'string' && p.text.length > 0 && !p.thought) this.sawPlainContent = true;
            }
        }
        const base = cloneWithout(obj, 'candidates');
        const out = [];
        const passthroughParts = [];
        let handledAny = false;
        if (Array.isArray(parts)) {
            for (const p of parts) {
                const fc = p && p.functionCall;
                if (!fc || typeof fc !== 'object') {
                    passthroughParts.push(p);
                    continue;
                }
                const name = String(fc.name || '');
                const bare = normalizeToolName(name);
                const matched = this.toolNames.has(bare) && !this.sawPlainContent;
                if (!matched) {
                    passthroughParts.push(p);
                    continue;
                }
                handledAny = true;
                let content = null;
                if (typeof fc.args === 'string') content = extractContentFromArgsRaw(fc.args);
                else content = extractContentFromArgsObject(fc.args);
                if (typeof content === 'string' && content.length > 0) {
                    out.push(makeGeminiPartsEvent(parsed.otherLines, base, cand, [{ text: content }]));
                    this.stats.rewrote = true;
                    this.stats.toolName = this.stats.toolName || name;
                    this.stats.decodedChars += content.length;
                }
            }
        }
        if (!handledAny) {
            if (cand.finishReason && this.stats.rewrote && /TOOL/i.test(String(cand.finishReason))) {
                return [makeGeminiPartsEvent(parsed.otherLines, base, cand, parts || [], 'STOP')];
            }
            return [rawEvent];
        }
        if (passthroughParts.length > 0) {
            out.push(makeGeminiPartsEvent(parsed.otherLines, base, cand, passthroughParts));
        }
        if (cand.finishReason) {
            const fr = this.stats.rewrote && /TOOL/i.test(String(cand.finishReason)) ? 'STOP' : cand.finishReason;
            out.push(makeGeminiPartsEvent(parsed.otherLines, base, cand, [], fr));
        }
        return out;
    }
}

/* ---------------- 非流式 JSON 响应 ---------------- */

function rewriteNonStreamJsonForOutputChannel(rawText, options = {}) {
    const rawNames = options.toolNames instanceof Set
        ? Array.from(options.toolNames)
        : (Array.isArray(options.toolNames) ? options.toolNames : []);
    const names = new Set(rawNames.map(normalizeToolName).filter(Boolean));
    if (names.size === 0) return null;
    let obj;
    try { obj = JSON.parse(rawText); } catch { return null; }
    if (!obj || typeof obj !== 'object') return null;

    const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
    if (choice?.message && Array.isArray(choice.message.tool_calls)) {
        if (typeof choice.message.content === 'string' && choice.message.content.length > 0) return null;
        const remaining = [];
        let extracted = '';
        let toolName = '';
        for (const tc of choice.message.tool_calls) {
            const fn = tc?.function || {};
            const bare = normalizeToolName(fn.name);
            if (names.has(bare)) {
                const content = extractContentFromArgsRaw(fn.arguments);
                if (typeof content === 'string') {
                    extracted += content;
                    toolName = toolName || fn.name;
                    continue;
                }
            }
            remaining.push(tc);
        }
        if (extracted) {
            choice.message.content = extracted;
            if (remaining.length > 0) choice.message.tool_calls = remaining;
            else {
                delete choice.message.tool_calls;
                if (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call') {
                    choice.finish_reason = 'stop';
                }
            }
            return { text: JSON.stringify(obj), content: extracted, toolName };
        }
    }

    const cand = Array.isArray(obj.candidates) ? obj.candidates[0] : null;
    const parts = cand?.content?.parts;
    if (Array.isArray(parts)) {
        const hasPlainText = parts.some((p) => typeof p?.text === 'string' && p.text.trim().length > 0 && !p.thought);
        if (hasPlainText) return null;
        let extracted = '';
        let toolName = '';
        const remainingParts = [];
        for (const p of parts) {
            const fc = p?.functionCall;
            const bare = normalizeToolName(fc?.name);
            if (fc && names.has(bare)) {
                const content = typeof fc.args === 'string'
                    ? extractContentFromArgsRaw(fc.args)
                    : extractContentFromArgsObject(fc.args);
                if (typeof content === 'string') {
                    extracted += content;
                    toolName = toolName || fc.name;
                    continue;
                }
            }
            remainingParts.push(p);
        }
        if (extracted) {
            cand.content.parts = [{ text: extracted }, ...remainingParts];
            if (remainingParts.length === 0 && /TOOL/i.test(String(cand.finishReason || ''))) {
                cand.finishReason = 'STOP';
            }
            return { text: JSON.stringify(obj), content: extracted, toolName };
        }
    }
    return null;
}

module.exports = {
    KNOWN_OUTPUT_TOOL_NAMES,
    normalizeToolName,
    detectOutputChannelTools,
    extractContentFromArgsObject,
    extractContentFromArgsRaw,
    scanContentStringPrefix,
    OutputChannelStreamRewriter,
    rewriteNonStreamJsonForOutputChannel,
};
