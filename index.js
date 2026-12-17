const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const http = require('node:http');
const https = require('node:https');
const { execFile } = require('node:child_process');
const express = require('express');
const sanitize = require('sanitize-filename');
const { installStreamResume } = require('./stream-resume');
const chatStore = require('./chat-store');

const PLUGIN_BUILD = '0.7.0';
const CAS_REQUIRE_BASE_DEFAULT = true;

let streamResumeCtrl = null;

const info = {
    id: 'st-native-smooth-server',
    name: 'Native Smooth Server Companion',
    description: '为 st-native-smooth 提供极速流式聊天读取、服务端尾楼直出、静态资源强缓存、接口缓存、早期交互降噪及首屏精简 SSR 预压缩缓存。',
};

const STATE_DIR = process.env.ST_NS_STATE_DIR || __dirname;
const SNAPSHOT_FILE = path.join(STATE_DIR, 'css-snapshot.json');
const FONT_CACHE_DIR = path.join(__dirname, 'font-cache');
const ALLOWED_FONT_HOSTS = new Set(['fontsapi.zeoseven.com', 'fonts.gstatic.com', 'fonts.googleapis.com']);

// 按账号缓存首屏 CSS 快照与预渲染 HTML（兼容默认用户旧 css-snapshot.json）
const ssrSnapshotsByUser = new Map();
const renderedHtmlByUser = new Map();
let cachedIndexStatMtime = 0;
let cachedRawIndexHtml = null;

function getUserSnapshotFilePath(userHandle = 'default-user') {
    const h = sanitize(String(userHandle || 'default-user').trim()) || 'default-user';
    if (h === 'default-user') return SNAPSHOT_FILE;
    return path.join(STATE_DIR, 'user-state', h, 'css-snapshot.json');
}

function loadUserSsrSnapshot(userHandle = 'default-user') {
    const h = sanitize(String(userHandle || 'default-user').trim()) || 'default-user';
    if (ssrSnapshotsByUser.has(h)) return ssrSnapshotsByUser.get(h);
    const targetFile = getUserSnapshotFilePath(h);
    let snap = null;
    try {
        if (fs.existsSync(targetFile)) {
            snap = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
        }
    } catch {
        snap = null;
    }
    ssrSnapshotsByUser.set(h, snap);
    return snap;
}

function rewriteFontUrls(cssText, baseUrl = '') {
    let out = String(cssText || '');
    if (baseUrl) {
        out = out.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi, (full, quote, rawRef) => {
            const ref = String(rawRef || '').trim();
            if (!ref || ref.startsWith('data:') || ref.startsWith('#') || ref.startsWith('/api/plugins/st-native-smooth-server/font-proxy')) {
                return full;
            }
            try {
                const abs = new URL(ref, baseUrl);
                if (abs.protocol === 'https:' && ALLOWED_FONT_HOSTS.has(abs.hostname)) {
                    return `url(${quote}/api/plugins/st-native-smooth-server/font-proxy?u=${encodeURIComponent(abs.href)}${quote})`;
                }
            } catch { /* ignore invalid url */ }
            return full;
        });
    }
    return out.replace(/https:\/\/(fontsapi\.zeoseven\.com|fonts\.gstatic\.com|fonts\.googleapis\.com)\/[^\s"')]+/gi, (match) => {
        return `/api/plugins/st-native-smooth-server/font-proxy?u=${encodeURIComponent(match)}`;
    });
}

/**
 * 将 CSS 中的 @import 规则提升至样式表最顶部，并代理外网字体 URL
 */
function buildSsrStyleContent(rootVarsCss, stylesCss) {
    const imports = [];
    const bodyCss = String(stylesCss || '').replace(/@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*')[^;]*;/gi, (rule) => {
        imports.push(rewriteFontUrls(rule));
        return '';
    });
    const safeImports = imports.join('\n').replace(/<\/style/gi, '<\\/style');
    const TRANSIENT_SSR_VAR_RE = /--(?:st-ns-playlist-poster|st-ns-vv-h|st-ns-textarea-max-h|st-ns-kb-h|st-ns-ime-lift|st-ns-topbar-bottom|st-ns-playerbar-bottom|doc-height)\s*:[^;{}]+;?/gi;
    const cleanedRootVars = rootVarsCss
        ? String(rootVarsCss).replace(TRANSIENT_SSR_VAR_RE, '').trim()
        : '';
    const safeRootVars = cleanedRootVars ? `:root,body{\n${cleanedRootVars.replace(/<\/style/gi, '<\\/style')}\n}\n` : '';
    const safeBodyCss = rewriteFontUrls(bodyCss)
        .replace(TRANSIENT_SSR_VAR_RE, '')
        .replace(/<\/style/gi, '<\\/style');
    return `${safeImports ? `${safeImports}\n` : ''}${safeRootVars}${safeBodyCss}`;
}

/**
 * 内联极轻量早期启动优化脚本（位于 baibaoku 之后、keyboard.js 与主模块之前）：
 * 1. DOM 零变化属性写入短路 (hidden / title / aria-* / inert / tabindex)：
 *    彻底掐断第三方插件在 MutationObserver 回调中重复写入相同属性值（如 o.hidden = true）
 *    导致的每帧自激死循环（原本在流式输出/打字/抽屉开关中每帧触发 90~360ms 全页重排！）。
 * 2. ResizeObserver 重复 disconnect()->observe(sameEl) 零尺寸变化回声去重。
 * 3. MutationObserver 精准降噪过滤器：
 *    - 过滤 keyboard.js 全局 observer 中无语义的 body/大容器 class 变动；
 *    - 过滤 #send_form / document.body 上属性前后值完全一致 (oldValue === curValue) 的假回声。
 * 4. 打字期间精准拦截 #send_textarea 光标移动引发的全局 selectionchange 广播。
 * 5. 抽屉切换过渡期在 <html> 标记 data-st-ns-drawer-busy（零 body mutation），辅助 CSS 首帧降载。
 */
const EARLY_BOOT_SCRIPT = `<script id="st_ns_early_boot">(function(){
var uid='';try{var cm=document.cookie.match(/(?:^|;\\s*)st_ns_uid=([^;]+)/);uid=cm?decodeURIComponent(cm[1]):'';}catch(e){}
var sk=function(k){return uid?(k+'::'+uid):'';};
try{if(uid&&localStorage.getItem(sk('st_ns_qra_enabled_v1'))==='1'){document.documentElement.dataset.stNsQra='1';}}catch(e){}
try{document.documentElement.dataset.stNsAcuGate='1';}catch(e){}
try{if(uid&&localStorage.getItem(sk('st_ns_hide_acu_desk_pet_v1'))==='1'){document.documentElement.dataset.stNsHideAcuPet='1';}}catch(e){}
try{if(uid&&localStorage.getItem(sk('st_ns_disable_early_preview_v1'))!=='1'){var rawA0=localStorage.getItem(sk('st_ns_last_active_chat_v1'));if(rawA0){var a0=JSON.parse(rawA0);if(a0&&((a0.avatar&&a0.file)||(a0.groupId&&a0.file))){document.documentElement.dataset.stNsBootPreview='1';}}}}catch(e){}
try{
  document.documentElement.dataset.stNsEarlyBootLock='1';
  document.addEventListener('click',function(ev){
    if(document.documentElement.dataset.stNsEarlyBootLock!=='1')return;
    var t=ev.target;
    if(t&&t.closest&&t.closest('#send_but, #option_regenerate, #option_continue, #mes_continue, #mes_impersonate, .swipe_right, .swipe_left')){
      ev.preventDefault();ev.stopImmediatePropagation();
    }
  },true);
  document.addEventListener('keydown',function(ev){
    if(document.documentElement.dataset.stNsEarlyBootLock!=='1')return;
    if(ev.key==='Enter'&&!ev.shiftKey&&ev.target&&ev.target.id==='send_textarea'){
      ev.preventDefault();ev.stopImmediatePropagation();
    }
  },true);
  setTimeout(function(){if(document.documentElement.dataset.stNsEarlyBootLock==='1')delete document.documentElement.dataset.stNsEarlyBootLock;if(document.documentElement.dataset.stNsAcuGate==='1')delete document.documentElement.dataset.stNsAcuGate;},22000);
}catch(e){}
try{if(uid){var eb=null;try{var raweb=localStorage.getItem(sk('st_ns_effective_bg_v1'));if(raweb)eb=JSON.parse(raweb);}catch(e2){}if(eb&&typeof eb==='object'){if(eb.enabled!==false&&eb.mode&&eb.mode!=='native'){var rp=localStorage.getItem(sk('st_ns_video_resume_path_v1'))||'';var pok=!eb.posterPath||!rp||eb.posterPath===rp;if(pok){document.documentElement.dataset.stNsPlaylistBoot='1';document.documentElement.style.setProperty('--st-ns-playlist-poster',eb.posterRef?('url("'+eb.posterRef+'")'):'none');}}}else if(localStorage.getItem(sk('st_ns_playlist_active_v1'))==='1'){var bp=localStorage.getItem(sk('st_ns_playlist_poster_v1'))||'';if(bp){document.documentElement.dataset.stNsPlaylistBoot='1';document.documentElement.style.setProperty('--st-ns-playlist-poster','url("'+bp+'")');}}}}catch(e){}
if(window.__stNsEarlyBootInstalled)return;window.__stNsEarlyBootInstalled=true;
try{if(localStorage.getItem('st_ns_core_opt_v')!=='1'){localStorage.setItem('st_ns_core_opt_v','1');['/script.js','/scripts/extensions.js','/scripts/i18n.js','/scripts/system-messages.js'].forEach(function(cu){fetch(cu,{cache:'reload',credentials:'same-origin'}).catch(function(){});});}}catch(e){}
try{
var pfBaseFetch=typeof window.fetch==='function'?window.fetch.bind(window):null;
if(pfBaseFetch&&location.pathname==='/'){
var bootCache=Object.create(null);
var bootLeft=6;
var bootActive=true;
var bootUntil=Date.now()+25000;
var kickGet=function(p){
var pr=pfBaseFetch(p,{method:'GET',credentials:'same-origin',cache:'no-store'}).catch(function(){return null;});
bootCache['GET '+p]=pr;
return pr;
};
var kickPost=function(p,token,withBody){
var h={'X-CSRF-Token':token};
var opts={method:'POST',credentials:'same-origin',cache:'no-store',headers:h};
if(withBody){h['Content-Type']='application/json';opts.body='{}';}
bootCache['POST '+p]=pfBaseFetch(p,opts).catch(function(){return null;});
};
var csrfPr=kickGet('/csrf-token');
kickGet('/version');
kickGet('/api/extensions/discover');
try{
var i18nMap=window.__stNsExtI18nMap;
if(i18nMap&&typeof i18nMap==='object'){
var rawLang=(localStorage.getItem('language')||navigator.language||'').toLowerCase();
var langKeys=[];
if(rawLang){langKeys.push(rawLang);var shortL=rawLang.split('-')[0];if(shortL&&shortL!==rawLang)langKeys.push(shortL);}
if(langKeys.indexOf('zh-cn')===-1)langKeys.push('zh-cn');
var seenI18n=Object.create(null);
for(var li=0;li<langKeys.length;li++){
var arrL=i18nMap[langKeys[li]];
if(!Array.isArray(arrL))continue;
for(var lj=0;lj<arrL.length;lj++){
var iu=arrL[lj];
if(iu&&!seenI18n[iu]){seenI18n[iu]=1;bootLeft++;kickGet(iu);}
}
}
}
}catch(e){}
csrfPr.then(function(r){
if(!r||!r.ok)return null;
return r.clone().json().catch(function(){return null;});
}).then(function(d){
var tok=d&&typeof d.token==='string'?d.token:'';
if(!tok){bootLeft-=3;if(bootLeft<=0)bootActive=false;return;}
kickPost('/api/characters/all',tok,true);
kickPost('/api/backgrounds/all',tok,true);
kickPost('/api/groups/all',tok,false);
}).catch(function(){});
window.fetch=function stNsEarlyPrefetchFetch(input,init){
if(!bootActive||Date.now()>bootUntil){bootActive=false;return pfBaseFetch(input,init);}
try{
var m=String((init&&init.method)||(input&&input.method)||'GET').toUpperCase();
var rawU=typeof input==='string'?input:(input&&input.url?input.url:'');
var u=new URL(rawU,location.href);
if(u.origin===location.origin){
var key=m+' '+u.pathname;
var entry=bootCache[key];
if(entry){
var canUse=(m==='GET');
if(!canUse&&m==='POST'){
var b=init&&init.body;
canUse=(b===undefined||b===null||b===''||b==='{}');
}
if(canUse){
delete bootCache[key];
bootLeft--;
if(bootLeft<=0)bootActive=false;
return entry.then(function(resp){
if(resp&&resp.ok){try{return resp.clone();}catch(e){}}
return pfBaseFetch(input,init);
}).catch(function(){return pfBaseFetch(input,init);});
}
}
}
}catch(e){}
return pfBaseFetch(input,init);
};
}
}catch(e){}
var SAFE_ATTRS={hidden:1,title:1,'aria-expanded':1,'aria-label':1,'aria-hidden':1,'aria-pressed':1,'aria-selected':1,'aria-controls':1,role:1,tabindex:1,'data-original-tabindex':1,inert:1};
try{
var origSetAttr=Element.prototype.setAttribute;
Element.prototype.setAttribute=function(name,value){
if(!window.__stNsDisableDomGuard&&typeof name==='string'){
var ln=name.toLowerCase();
if(SAFE_ATTRS[ln]){
var cur=this.getAttribute(name);
if(cur!==null&&cur===String(value))return;
}
}
return origSetAttr.call(this,name,value);
};
var hDesc=Object.getOwnPropertyDescriptor(HTMLElement.prototype,'hidden');
if(hDesc&&hDesc.get&&hDesc.set){
Object.defineProperty(HTMLElement.prototype,'hidden',{
configurable:true,enumerable:hDesc.enumerable,
get:hDesc.get,
set:function(v){
if(!window.__stNsDisableDomGuard){
var cur=hDesc.get.call(this);
if(typeof v==='boolean'&&cur===v)return;
}
return hDesc.set.call(this,v);
}
});
}
var tDesc=Object.getOwnPropertyDescriptor(HTMLElement.prototype,'title');
if(tDesc&&tDesc.get&&tDesc.set){
Object.defineProperty(HTMLElement.prototype,'title',{
configurable:true,enumerable:tDesc.enumerable,
get:tDesc.get,
set:function(v){
if(!window.__stNsDisableDomGuard&&tDesc.get.call(this)===String(v==null?'':v))return;
return tDesc.set.call(this,v);
}
});
}
}catch(e){}
try{
var BaseRO=window.ResizeObserver;
if(typeof BaseRO==='function'&&!BaseRO.__stNsDeduped){
var SmartRO=function ResizeObserver(cb){
if(typeof cb!=='function')return new BaseRO(cb);
var lastSizes=new WeakMap();
var reobserved=new WeakSet();
var hadDisconnect=false;
var wrappedCb=function(entries,obs){
if(window.__stNsDisableDomGuard||!hadDisconnect){
for(var i=0;i<entries.length;i++){
var en=entries[i];
if(en&&en.target&&en.contentRect){lastSizes.set(en.target,[en.contentRect.width,en.contentRect.height]);}
}
return cb.call(this,entries,obs);
}
var changed=false;
for(var j=0;j<entries.length;j++){
var e2=entries[j];if(!e2||!e2.target||!e2.contentRect)continue;
var w=e2.contentRect.width,h=e2.contentRect.height;
var prev=lastSizes.get(e2.target);
if(!prev||!reobserved.has(e2.target)||Math.abs(prev[0]-w)>=0.5||Math.abs(prev[1]-h)>=0.5){
changed=true;
}
lastSizes.set(e2.target,[w,h]);
reobserved.delete(e2.target);
}
if(!changed)return;
return cb.call(this,entries,obs);
};
var inst=new BaseRO(wrappedCb);
var origObs=inst.observe.bind(inst);
var origDisc=inst.disconnect.bind(inst);
inst.observe=function(target,opts){
if(hadDisconnect&&target&&lastSizes.has(target)){reobserved.add(target);}
return origObs(target,opts);
};
inst.disconnect=function(){
hadDisconnect=true;
return origDisc();
};
return inst;
};
SmartRO.prototype=BaseRO.prototype;
SmartRO.__stNsDeduped=true;
window.ResizeObserver=SmartRO;
}
}catch(e){}
var KEY_RE=/\\b(?:disabled|not_focusable|scroll-reset-container|interactable|custom_interactable|menu_button|drawer-icon|drawer-toggle|inline-drawer-toggle)\\b/;
var SKIP_IDS={sheld:1,chat:1,'top-settings-holder':1,form_sheld:1,WorldInfo:1,'left-nav-panel':1,'right-nav-panel':1,rm_extensions_block:1,'user-settings-block':1,Backgrounds:1,rm_api_block:1,AdvancedFormatting:1};
var SKIP_CLS=/\\b(?:drawer-content|inline-drawer-content|extensions_block|scrollableInner|mes)\\b/;
function keySig(cls){if(!cls)return '';var m=String(cls).match(/\\b(?:disabled|not_focusable|scroll-reset-container)\\b/g);return m?m.sort().join(' '):'';}
function isNoopClassMutation(m){
if(!m||m.type!=='attributes'||m.attributeName!=='class')return false;
var t=m.target;if(!t||t.nodeType!==1)return false;
var cur=typeof t.className==='string'?t.className:'';
var old=typeof m.oldValue==='string'?m.oldValue:null;
if(old!==null&&old===cur)return true;
if(t===document.body){return old!==null?keySig(old)===keySig(cur):!KEY_RE.test(cur);}
var id=t.id||'';
if(SKIP_IDS[id]||(t.childElementCount>=3&&SKIP_CLS.test(cur))){
if(old!==null)return keySig(old)===keySig(cur);
return !/\\b(?:disabled|not_focusable|scroll-reset-container)\\b/.test(cur);
}
return false;
}
try{
var BaseMO=window.MutationObserver;
if(typeof BaseMO==='function'&&!BaseMO.__stNsSmartFiltered){
var SmartMO=function MutationObserver(cb){
if(typeof cb!=='function')return new BaseMO(cb);
var isKb=false;
var filterSameAttr=false;
var wrappedCb=function(list,obs){
if(window.__stNsDisableKbFilter||(!isKb&&!filterSameAttr)){return cb.call(this,list,obs);}
var kept=null;
for(var i=0;i<list.length;i++){
var m=list[i];
var drop=false;
if(filterSameAttr&&m&&m.type==='attributes'&&m.oldValue!==null&&m.target&&m.target.nodeType===1){
if(m.target.getAttribute(m.attributeName)===m.oldValue)drop=true;
}
if(!drop&&isKb&&isNoopClassMutation(m))drop=true;
if(drop){if(!kept)kept=list.slice(0,i);}
else if(kept){kept.push(m);}
}
if(kept){if(!kept.length)return;return cb.call(this,kept,obs);}
return cb.call(this,list,obs);
};
var inst=new BaseMO(wrappedCb);
var origObserve=inst.observe.bind(inst);
inst.observe=function(target,opts){
var wantOld=false;
if(target===document.body&&opts&&opts.subtree&&(opts.attributes||(Array.isArray(opts.attributeFilter)&&opts.attributeFilter.indexOf('class')!==-1))){
isKb=true;filterSameAttr=true;wantOld=true;
}else if(opts&&(opts.attributes||opts.attributeFilter)&&(target===document.body||(target&&target.id==='send_form'))){
filterSameAttr=true;wantOld=true;
}
if(wantOld&&!opts.attributeOldValue){
var nextOpts=Object.assign({},opts,{attributeOldValue:true});
return origObserve(target,nextOpts);
}
return origObserve(target,opts);
};
return inst;
};
SmartMO.prototype=BaseMO.prototype;
SmartMO.__stNsSmartFiltered=true;
window.MutationObserver=SmartMO;
}
}catch(e){}
try{
document.addEventListener('selectionchange',function(e){
var de=document.documentElement;
if(!de||de.dataset.stNsTyping!=='1')return;
var ae=document.activeElement;
if(!ae||ae.id!=='send_textarea')return;
var sel=window.getSelection&&window.getSelection();
if(!sel||sel.isCollapsed){e.stopImmediatePropagation();}
},true);
}catch(e){}
try{
var busyTimer=0;
document.addEventListener('pointerdown',function(e){
var t=e.target;if(!(t instanceof Element))return;
if(!t.closest('.drawer-toggle,.drawer-icon,.inline-drawer-toggle'))return;
var de=document.documentElement;
if(!de||de.dataset.stNsBlur!=='smart')return;
de.dataset.stNsDrawerBusy='1';
clearTimeout(busyTimer);
busyTimer=setTimeout(function(){delete de.dataset.stNsDrawerBusy;},260);
},{capture:true,passive:true});
}catch(e){}
try{
var installSsrLock=function(){
var ssrEl=document.getElementById('st_ns_ssr_css');
if(!ssrEl||!ssrEl.textContent)return;
window.__stNsSsrLockReleased=false;
var lockObs=null;
var bodyObs=null;
var rootWatchObs=null;
var hadModernCls=false;
var movingTail=false;
var keepTail=function(){
if(movingTail||window.__stNsSsrLockReleased||!ssrEl.isConnected)return;
if(document.head.lastElementChild!==ssrEl){movingTail=true;try{document.head.appendChild(ssrEl);}finally{movingTail=false;}}
};
var watchBodyCls=function(){
if(!document.body||bodyObs||window.__stNsSsrLockReleased)return;
hadModernCls=document.body.classList.contains('th-modern-enabled');
if(!hadModernCls||typeof BaseMO!=='function')return;
bodyObs=new BaseMO(function(){
if(window.__stNsSsrLockReleased||!document.body)return;
if(hadModernCls&&!document.body.classList.contains('th-modern-enabled')){
document.body.classList.add('th-modern-enabled');
}
});
bodyObs.observe(document.body,{attributes:true,attributeFilter:['class']});
};
if(typeof BaseMO==='function'){
lockObs=new BaseMO(keepTail);
lockObs.observe(document.head,{childList:true});
if(document.body){watchBodyCls();}
else if(document.documentElement){
rootWatchObs=new BaseMO(function(){
if(document.body){try{rootWatchObs.disconnect();}catch(e){}watchBodyCls();}
});
rootWatchObs.observe(document.documentElement,{childList:true});
}
}
window.__stNsReleaseSsrLock=function(){
window.__stNsSsrLockReleased=true;
try{if(lockObs)lockObs.disconnect();}catch(e){}
try{if(bodyObs)bodyObs.disconnect();}catch(e){}
try{if(rootWatchObs)rootWatchObs.disconnect();}catch(e){}
};
setTimeout(window.__stNsReleaseSsrLock,35000);
};
installSsrLock();
}catch(e){}
try{
var applyEarlyChatPreview=function(){
if(!uid||window.__stNsPreviewApplied)return;
if(localStorage.getItem(sk('st_ns_disable_early_preview_v1'))==='1')return;
var chatEl=document.getElementById('chat');
if(!chatEl||chatEl.querySelector('.mes'))return;
var rawA=localStorage.getItem(sk('st_ns_last_active_chat_v1'));
var rawD=localStorage.getItem(sk('st_ns_last_chat_dom_v1'));
if(!rawA)return;
var active=JSON.parse(rawA);
if(!active||!((active.avatar&&active.file)||(active.groupId&&active.file)))return;
var domSnap=null;
try{domSnap=rawD?JSON.parse(rawD):null;}catch(e){}
var previewHtml='';
if(domSnap&&domSnap.html&&domSnap.avatar===active.avatar&&domSnap.file===active.file){
var tpl=document.createElement('template');
tpl.innerHTML=domSnap.html;
var scripts=tpl.content.querySelectorAll('script');
for(var i=0;i<scripts.length;i++){scripts[i].remove();}
var nodes=[];
var ch=tpl.content.children;
for(var j=0;j<ch.length;j++){if(ch[j].classList&&ch[j].classList.contains('mes'))nodes.push(ch[j]);}
for(var k=0;k<nodes.length;k++){
nodes[k].setAttribute('data-st-ns-chat-preview','1');
previewHtml+=nodes[k].outerHTML;
}
}
var hasDomPreview=Boolean(previewHtml);
var mountPreview=function(){
if(!hasDomPreview)return;
chatEl.innerHTML=previewHtml;
chatEl.scrollTop=chatEl.scrollHeight;
};
var installBootBottomPin=function(){
if(window.__stNsBootPinInstalled)return;
window.__stNsBootPinInstalled=true;
var pinUntil=Date.now()+20000;
var stDesc=Object.getOwnPropertyDescriptor(Element.prototype,'scrollTop');
var getST=stDesc&&stDesc.get?function(){return stDesc.get.call(chatEl);}:function(){return chatEl.scrollTop;};
var setST=stDesc&&stDesc.set?function(v){return stDesc.set.call(chatEl,v);}:function(v){chatEl.scrollTop=v;};
var prevAnchor=chatEl.style.overflowAnchor;
chatEl.style.overflowAnchor='none';
window.__stNsBootPinStats={blockedJumps:0,syncPins:0};
var pinReleased=false;
var pinCheckTimer=0;
var bootRafId=0;
var releasePin=function(){
if(pinReleased)return;
pinReleased=true;
chatEl.style.overflowAnchor=prevAnchor;
try{delete chatEl.scrollTop;}catch(e){}
if(pinCheckTimer){clearInterval(pinCheckTimer);pinCheckTimer=0;}
if(bootRafId){cancelAnimationFrame(bootRafId);bootRafId=0;}
};
window.__stNsReleaseBootPin=releasePin;
var markUserGesture=function(){
window.__stNsUserBootScrolled=true;
releasePin();
};
chatEl.addEventListener('wheel',markUserGesture,{passive:true,once:true});
chatEl.addEventListener('touchmove',markUserGesture,{passive:true,once:true});
chatEl.addEventListener('pointerdown',function(ev){
if(ev&&typeof ev.offsetX==='number'&&chatEl.clientWidth>0&&ev.offsetX>=chatEl.clientWidth-22){markUserGesture();}
},{passive:true});
if(stDesc&&stDesc.get&&stDesc.set){
try{
Object.defineProperty(chatEl,'scrollTop',{
configurable:true,
get:function(){return stDesc.get.call(this);},
set:function(v){
if(!pinReleased&&!window.__stNsUserBootScrolled&&Date.now()<=pinUntil){
var maxT=Math.max(0,this.scrollHeight-this.clientHeight);
if(maxT>20&&Number(v)<maxT-12){
window.__stNsBootPinStats.blockedJumps++;
return stDesc.set.call(this,this.scrollHeight);
}
}
return stDesc.set.call(this,v);
}
});
}catch(e){}
}
var syncPinNow=function(){
if(pinReleased||window.__stNsUserBootScrolled||Date.now()>pinUntil){releasePin();return;}
var sh=chatEl.scrollHeight;
var ch=chatEl.clientHeight;
if(sh>ch&&sh-getST()-ch>2){
window.__stNsBootPinStats.syncPins++;
setST(sh);
}
};
syncPinNow();
chatEl.addEventListener('scroll',syncPinNow,{passive:true});
if(typeof BaseRO==='function'){
var bRo=new BaseRO(syncPinNow);
bRo.observe(chatEl);
setTimeout(function(){releasePin();try{bRo.disconnect();}catch(e){}},20000);
}
if(typeof BaseMO==='function'){
var bMo=new BaseMO(syncPinNow);
bMo.observe(chatEl,{childList:true,subtree:true});
setTimeout(function(){releasePin();try{bMo.disconnect();}catch(e){}},20000);
}
};
if(hasDomPreview){
installBootBottomPin();
}
document.documentElement.dataset.stNsBootPreview='1';
if(hasDomPreview){
mountPreview();
window.__stNsPreviewApplied=true;
window.__stNsEarlyPreviewAt=Math.round(performance.now());
}
if(typeof BaseMO==='function'){
var guardEnd=Date.now()+45000;
var guardBusy=false;
var releaseBootPreview=function(){
delete document.documentElement.dataset.stNsBootPreview;
try{pObs.disconnect();}catch(e){}
};
document.addEventListener('pointerdown',function(e){
var t=e.target;if(!(t instanceof Element))return;
if(t.closest('#top-settings-holder .drawer-icon,#rm_button_characters,#option_close_chat')){releaseBootPreview();}
},{capture:true,passive:true});
var pObs=new BaseMO(function(){
if(guardBusy)return;
if(document.documentElement.dataset.stNsBootPreview!=='1'||Date.now()>guardEnd){
releaseBootPreview();
return;
}
var isWelcomeMes=function(m){
if(!m||!m.querySelector)return false;
if(m.querySelector('.drawer-opener,.welcomePanel,.recentChats'))return true;
if(active&&active.avatar!=='default_Assistant.png'){
var cn=m.getAttribute('ch_name')||m.querySelector('.name_text')?.textContent?.trim()||'';
if(cn==='Assistant')return true;
if(m.querySelector('img[src*="st-logo"],img[src*="default_Assistant"],img[src*="ai4.png"]'))return true;
}
return false;
};
var realMes=null;
var allMes=chatEl.querySelectorAll(':scope > .mes:not([data-st-ns-chat-preview="1"])');
for(var mIdx=0;mIdx<allMes.length;mIdx++){
if(!isWelcomeMes(allMes[mIdx])){realMes=allMes[mIdx];break;}
}
if(realMes){
guardBusy=true;
var oldPre=chatEl.querySelectorAll(':scope > .mes[data-st-ns-chat-preview="1"]');
for(var x=0;x<oldPre.length;x++){oldPre[x].remove();}
var oldWp=chatEl.querySelectorAll('.welcomePanel, #welcome_message');
for(var y=0;y<oldWp.length;y++){oldWp[y].remove();}
setTimeout(releaseBootPreview,120);
guardBusy=false;
return;
}
if(hasDomPreview&&!chatEl.querySelector(':scope > .mes[data-st-ns-chat-preview="1"]')){
guardBusy=true;
mountPreview();
guardBusy=false;
}
});
pObs.observe(chatEl,{childList:true});
setTimeout(releaseBootPreview,15000);
}
};
if(document.readyState==='loading'){
document.addEventListener('DOMContentLoaded',function(){try{applyEarlyChatPreview();}catch(e){}},{once:true});
}else{
applyEarlyChatPreview();
}
}catch(e){}
})();</script>`;

loadUserSsrSnapshot('default-user');

const LIST_CACHE_TTL_MS = 10 * 60 * 1000; // 10 分钟 TTL（配合目录 mtimeMs 校验 + 写操作精准失效）
const bgCache = new Map();
const bgFoldersCache = new Map();
const charCache = new Map();
const groupsCache = new Map();
let hooksInstalled = false;

const stats = {
    staticCacheHeadersApplied: 0,
    encodedQueryFixed: 0,
    bgCacheHits: 0,
    bgCacheMisses: 0,
    bgFoldersCacheHits: 0,
    bgFoldersCacheMisses: 0,
    charCacheHits: 0,
    charCacheMisses: 0,
    groupsCacheHits: 0,
    groupsCacheMisses: 0,
    ssrHtmlHits: 0,
    ssrCssInjected: 0,
    fastChatHits: 0,
    fastChatFallbacks: 0,
    chatTailHits: 0,
};

function isLoopbackReq(req) {
    const ip = String(req.ip || req.socket?.remoteAddress || '');
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function isPathUnderParent(parent, child) {
    const rel = path.relative(path.resolve(parent), path.resolve(child));
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 严格按 SillyTavern 原生规则解析聊天文件路径并校验防越界
 */
function resolveSafeChatFilePath(req, avatarUrl, fileName) {
    const chatsDir = req.user?.directories?.chats;
    if (!chatsDir || !avatarUrl || !fileName) return null;
    const dirName = String(avatarUrl).replace(/\.png$/i, '');
    if (!dirName || dirName.includes('..') || dirName.includes('/') || dirName.includes('\\')) return null;
    const directoryPath = path.join(chatsDir, dirName);
    if (!isPathUnderParent(chatsDir, directoryPath)) return null;
    const rawFile = String(fileName).replace(/\.jsonl$/i, '');
    const chatFileName = sanitize(`${rawFile}.jsonl`);
    if (!chatFileName) return null;
    const chatFilePath = path.join(directoryPath, chatFileName);
    if (!isPathUnderParent(directoryPath, chatFilePath)) return null;
    return { directoryPath, chatFilePath };
}

const extPreloadCacheByUser = new Map();
const disabledExtCacheByUser = new Map();

function getDisabledExtensionsSet(userHandle) {
    const settingsPath = path.join(process.cwd(), 'data', userHandle, 'settings.json');
    let mtimeMs = 0;
    try {
        mtimeMs = fs.statSync(settingsPath).mtimeMs || 0;
    } catch {
        return new Set();
    }
    const cached = disabledExtCacheByUser.get(userHandle);
    if (cached && cached.mtimeMs === mtimeMs) {
        return cached.set;
    }
    const disabledSet = new Set();
    try {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        const list = parsed?.extension_settings?.disabledExtensions;
        if (Array.isArray(list)) {
            for (const name of list) {
                if (typeof name === 'string' && name) disabledSet.add(name);
            }
        }
    } catch { /* ignore */ }
    disabledExtCacheByUser.set(userHandle, { mtimeMs, set: disabledSet });
    return disabledSet;
}

const extSettingsCacheByUser = new Map();

/**
 * 读取 st-native-smooth 扩展设置（data/<user>/settings.json → extension_settings['st-native-smooth']），按 mtime 缓存
 */
function getExtSettings(userHandle = 'default-user') {
    const h = sanitize(String(userHandle || 'default-user').trim()) || 'default-user';
    const settingsPath = path.join(process.cwd(), 'data', h, 'settings.json');
    let mtimeMs = 0;
    try {
        mtimeMs = fs.statSync(settingsPath).mtimeMs || 0;
    } catch {
        return {};
    }
    const cached = extSettingsCacheByUser.get(h);
    if (cached && cached.mtimeMs === mtimeMs) return cached.value;
    let value = {};
    try {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        const raw = parsed?.extension_settings?.['st-native-smooth'];
        if (raw && typeof raw === 'object') value = raw;
    } catch { /* ignore */ }
    extSettingsCacheByUser.set(h, { mtimeMs, value });
    return value;
}

function getChatSnapshotDir(userHandle = 'default-user') {
    const h = sanitize(String(userHandle || 'default-user').trim()) || 'default-user';
    return path.join(STATE_DIR, 'chat-snapshots', h);
}

function normalizeExtAssetUrl(extName, assetPath) {
    if (typeof assetPath !== 'string') return '';
    const raw = assetPath.trim();
    if (!raw || raw.startsWith('//') || /^[a-z]+:\/\//i.test(raw)) return '';
    if (raw.startsWith('/')) return raw;
    const cleanAsset = raw.replace(/^\.\/+/, '');
    const encExt = extName.split('/').map(encodeURIComponent).join('/');
    const encAsset = cleanAsset.split('/').map(encodeURIComponent).join('/');
    return `/scripts/extensions/${encExt}/${encAsset}`;
}

function getExtensionPreloadMeta(userHandle = 'default-user') {
    const h = sanitize(String(userHandle || 'default-user').trim()) || 'default-user';
    const sysDir = path.join(process.cwd(), 'public', 'scripts', 'extensions');
    const global3pDir = path.join(sysDir, 'third-party');
    const user3pDir = path.join(process.cwd(), 'data', h, 'extensions');
    const disabledSet = getDisabledExtensionsSet(h);

    const sig = [
        getSafeDirMtime(sysDir),
        getSafeDirMtime(global3pDir),
        getSafeDirMtime(user3pDir),
        disabledSet.size,
    ].join(':');

    const cached = extPreloadCacheByUser.get(h);
    if (cached && cached.sig === sig) {
        return cached;
    }

    const entries = new Map();
    const scanDir = (baseDir, prefix) => {
        if (!baseDir || !fs.existsSync(baseDir)) return;
        let items;
        try {
            items = fs.readdirSync(baseDir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const item of items) {
            if (!item.isDirectory() && !item.isSymbolicLink()) continue;
            if (prefix === '' && item.name === 'third-party') continue;
            if (item.name.startsWith('.')) continue;
            const extName = prefix ? `${prefix}/${item.name}` : item.name;
            const extDir = path.join(baseDir, item.name);
            const manifestPath = path.join(extDir, 'manifest.json');
            if (!fs.existsSync(manifestPath)) continue;
            try {
                const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
                if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
                    entries.set(extName, { manifest, extDir });
                }
            } catch { /* ignore */ }
        }
    };

    scanDir(sysDir, '');
    scanDir(global3pDir, 'third-party');
    scanDir(user3pDir, 'third-party');

    const linkTags = [];
    const i18nMap = {};
    const seenUrls = new Set();

    for (const [extName, { manifest, extDir }] of entries) {
        if (disabledSet.has(extName)) continue;
        // 仅预加载首屏必须同步挂钩的核心扩展（酒馆伴侣），避免 20+ 大体积第三方包挤占 <head> 解析与 settings 预取
        if (extName === 'third-party/st-native-smooth') {
            const jsUrl = normalizeExtAssetUrl(extName, manifest.js);
            if (jsUrl && !seenUrls.has(`js:${jsUrl}`)) {
                seenUrls.add(`js:${jsUrl}`);
                linkTags.push(`<link rel="modulepreload" href="${jsUrl}">`);
            }
            const cssUrl = normalizeExtAssetUrl(extName, manifest.css);
            if (cssUrl && !seenUrls.has(`css:${cssUrl}`)) {
                seenUrls.add(`css:${cssUrl}`);
                linkTags.push(`<link rel="preload" as="style" href="${cssUrl}">`);
            }
        }
        if (manifest.i18n && typeof manifest.i18n === 'object') {
            for (const [loc, relFile] of Object.entries(manifest.i18n)) {
                if (typeof relFile !== 'string' || !relFile) continue;
                const cleanRel = relFile.replace(/^\.\/+/, '');
                const fullI18nPath = path.join(extDir, cleanRel);
                if (!fs.existsSync(fullI18nPath)) continue;
                const i18nUrl = normalizeExtAssetUrl(extName, cleanRel);
                if (!i18nUrl) continue;
                const locKey = String(loc).toLowerCase();
                if (!i18nMap[locKey]) i18nMap[locKey] = [];
                i18nMap[locKey].push(i18nUrl);
            }
        }
    }

    const result = {
        sig,
        linksHtml: linkTags.join('\n'),
        i18nScriptHtml: Object.keys(i18nMap).length > 0
            ? `<script>window.__stNsExtI18nMap=${JSON.stringify(i18nMap).replace(/<\//g, '<\\/')};</script>`
            : '',
    };
    extPreloadCacheByUser.set(h, result);
    return result;
}

/**
 * 获取或构建预渲染、预压缩的首屏 HTML（按登录账号隔离 CSS 快照）
 */
function getRenderedHomePage(userHandle = 'default-user') {
    const h = sanitize(String(userHandle || 'default-user').trim()) || 'default-user';
    const indexPath = path.join(process.cwd(), 'public', 'index.html');
    let stat;
    try {
        stat = fs.statSync(indexPath);
    } catch {
        return null;
    }
    if (!cachedRawIndexHtml || stat.mtimeMs !== cachedIndexStatMtime) {
        cachedRawIndexHtml = fs.readFileSync(indexPath, 'utf8');
        cachedIndexStatMtime = stat.mtimeMs;
    }

    const userSnap = loadUserSsrSnapshot(h);
    const snapTs = userSnap?.updatedAt || 0;
    const extPreload = getExtensionPreloadMeta(h);
    const pluginEnabled = getExtSettings(h).enabled !== false;
    const cacheKey = `${h}:${cachedIndexStatMtime}:${snapTs}:${extPreload.sig}:${pluginEnabled ? 'on' : 'off'}`;
    const existingCache = renderedHtmlByUser.get(h);
    if (existingCache && existingCache.key === cacheKey && existingCache.html) {
        return existingCache;
    }

    // 第 0ms 在首屏 HTML 直接将 viewport 的 interactive-widget 设为 resizes-visual，确保移动端浏览器从首次解析起即启用分离模式
    let html = cachedRawIndexHtml.replace(
        /<meta\s+name=["']viewport["'][^>]*>/i,
        (tag) => (/interactive-widget=/i.test(tag)
            ? tag.replace(/interactive-widget=[^"'\s,>]+/gi, 'interactive-widget=resizes-visual')
            : tag.replace(/content=(["'])([^"']*)\1/i, (_m, q, c) => `content=${q}${c}, interactive-widget=resizes-visual${q}`)),
    );
    let injectedCss = false;
    let headInject = '';

    // 注入全量首屏与菜单页 SSR 样式（上限 1MB，由 gzip 预压缩极速下发）；总开关关闭时不注入
    if (pluginEnabled && userSnap && typeof userSnap.stylesCss === 'string' && userSnap.stylesCss.length > 0 && userSnap.stylesCss.length <= 1024 * 1024) {
        const ssrCssContent = buildSsrStyleContent(userSnap.rootVarsCss, userSnap.stylesCss);
        headInject += `<style id="st_ns_ssr_css">${ssrCssContent}</style>\n`;
        injectedCss = true;

        const safeClasses = Array.isArray(userSnap.bodyClasses)
            ? userSnap.bodyClasses.filter((c) => /^[a-zA-Z0-9_-]+$/.test(c))
            : [];
        if (safeClasses.length > 0) {
            const classStr = safeClasses.join(' ');
            html = html.replace(/<body([^>]*)>/i, (full, attrs) => {
                if (/class\s*=\s*["']/i.test(attrs)) {
                    return `<body${attrs.replace(/class\s*=\s*(["'])([^"']*)\1/i, (_m, q, existing) => `class=${q}${existing} ${classStr}${q}`)}>`;
                }
                return `<body${attrs} class="${classStr}">`;
            });
        }
    }

    if (pluginEnabled) headInject += `<style id="st_ns_playlist_boot_css">html[data-st-ns-early-boot-lock="1"] #send_but{opacity:0.42!important;filter:grayscale(0.5);cursor:not-allowed!important;pointer-events:auto!important;}html[data-st-ns-playlist-boot="1"] #bg1{background-image:var(--st-ns-playlist-poster,none)!important;background-color:#000!important;}html[data-st-ns-boot-preview="1"] #chat > .welcomePanel,html[data-st-ns-boot-preview="1"] .welcomePanel,html[data-st-ns-boot-preview="1"] #welcome_message,html[data-st-ns-boot-preview="1"] #right-nav-panel.openDrawer,html[data-st-ns-boot-preview="1"] #chat > .mes:has(.drawer-opener,.welcomePanel,.recentChats),html[data-st-ns-boot-preview="1"] #chat > .mes[ch_name="Assistant"],html[data-st-ns-boot-preview="1"] #chat > .mes:has(img[src*="st-logo"]){display:none!important;}html[data-st-ns-acu-gate="1"] .acu-desk-pet-layer,html[data-st-ns-acu-gate="1"] .acu-desk-pet,html[data-st-ns-acu-gate="1"] .acu-notice-bubble{display:none!important;}html[data-st-ns-hide-acu-pet="1"] .acu-desk-pet{display:none!important;}html[data-st-ns-qra="1"] #qr--bar > .qr--buttons:not(.qrq-wrapper-visible):not(.qrq-whitelisted-original),html[data-st-ns-qra="1"] #qr--bar > div[id^="script_container_"]:not(.qrq-whitelisted-original):not(.qrq-wrapper-visible){display:none!important;}</style>\n${extPreload.linksHtml ? `${extPreload.linksHtml}\n` : ''}${extPreload.i18nScriptHtml ? `${extPreload.i18nScriptHtml}\n` : ''}${EARLY_BOOT_SCRIPT}\n`;
    html = html.replace('</head>', `${headInject}</head>`);

    let gzipBuf = null;
    try {
        gzipBuf = zlib.gzipSync(Buffer.from(html, 'utf8'), { level: 4 });
    } catch {
        gzipBuf = null;
    }

    const built = { key: cacheKey, html, gzip: gzipBuf, injectedCss };
    renderedHtmlByUser.set(h, built);
    return built;
}

const CORE_MODULE_FILES = {
    '/script.js': ['public', 'script.js'],
    '/scripts/extensions.js': ['public', 'scripts', 'extensions.js'],
    '/scripts/i18n.js': ['public', 'scripts', 'i18n.js'],
    '/scripts/system-messages.js': ['public', 'scripts', 'system-messages.js'],
};
const patchedCoreModuleCache = new Map();

function patchCoreI18nJs(source) {
    const target = `export async function initLocales() {\n    langs = await fetch('/locales/lang.json').then(response => response.json());\n    localeData = await getLocaleData(localeFile);`;
    if (!source.includes(target)) return source;
    return source.replace(target, [
        'export async function initLocales() {',
        `    const stNsLangsPromise = fetch('/locales/lang.json').then(response => response.json());`,
        `    const stNsLocalePromise = localeFile ? fetch(\`./locales/\${localeFile}.json\`).then(response => {`,
        `        console.log(\`Loading locale data from ./locales/\${localeFile}.json\`);`,
        `        if (!response.ok) return {};`,
        `        return response.json();`,
        `    }).catch(() => ({})) : Promise.resolve({});`,
        `    langs = await stNsLangsPromise;`,
        `    localeData = findLang(localeFile) ? await stNsLocalePromise : {};`,
    ].join('\n'));
}

function patchCoreSystemMessagesJs(source) {
    if (source.includes('stNsPreloadedTemplates')) return source;
    const markerRegex = /(\s*\/\*\* @type \{Record<string, ChatMessage>\} \*\/\r?\n\s*const result = \{)/;
    if (!markerRegex.test(source)) return source;
    const preload = [
        '',
        '    const stNsPreloadedTemplates = await Promise.all([',
        "        renderTemplateAsync('help'),",
        "        renderTemplateAsync('hotkeys'),",
        "        renderTemplateAsync('formatting'),",
        "        renderTemplateAsync('welcome', { displayVersion }),",
        "        renderTemplateAsync('welcomePrompt'),",
        "        renderTemplateAsync('assistantNote'),",
        '    ]);',
        '    const [stNsTplHelp, stNsTplHotkeys, stNsTplFormatting, stNsTplWelcome, stNsTplWelcomePrompt, stNsTplAssistantNote] = stNsPreloadedTemplates;',
    ].join('\n');
    let out = source.replace(markerRegex, (match) => `${preload}${match}`);
    out = out
        .replace(`mes: await renderTemplateAsync('help'),`, 'mes: stNsTplHelp,')
        .replace(`mes: await renderTemplateAsync('hotkeys'),`, 'mes: stNsTplHotkeys,')
        .replace(`mes: await renderTemplateAsync('formatting'),`, 'mes: stNsTplFormatting,')
        .replace(`mes: await renderTemplateAsync('welcome', { displayVersion }),`, 'mes: stNsTplWelcome,')
        .replace(`mes: await renderTemplateAsync('welcomePrompt'),`, 'mes: stNsTplWelcomePrompt,')
        .replace(`mes: await renderTemplateAsync('assistantNote'),`, 'mes: stNsTplAssistantNote,');
    return out;
}

function patchCoreExtensionsJs(source) {
    let out = source;
    out = out.replace(
        `async function activateExtensions() {\n    extensionLoadErrors.clear();`,
        `async function activateExtensions(onlyNames = null) {\n    if (!Array.isArray(onlyNames)) {\n        extensionLoadErrors.clear();\n    }`,
    );
    out = out.replace(
        `        if (activeExtensions.has(name)) {\n            continue;\n        }`,
        `        if (activeExtensions.has(name)) {\n            continue;\n        }\n        if (Array.isArray(onlyNames) && !onlyNames.includes(name)) {\n            continue;\n        }`,
    );
    out = out.replace(
        `                const promise = addExtensionLocale(name, manifest).finally(() =>\n                    Promise.all([addExtensionScript(name, manifest), addExtensionStyle(name, manifest)]),\n                );\n                await promise\n                    .then(() => {\n                        activeExtensions.add(name);\n                        return callExtensionHook(name, 'activate');\n                    })\n                    .catch(err => {\n                        console.log('Could not activate extension', name, err);\n                        extensionLoadErrors.add(t\`Extension "\${displayName}" failed to load: \${err}\`);\n                    });\n                promises.push(promise);`,
        `                const promise = addExtensionLocale(name, manifest).finally(() =>\n                    Promise.all([addExtensionScript(name, manifest), addExtensionStyle(name, manifest)]),\n                );\n                const stNsActivationPromise = promise\n                    .then(() => {\n                        activeExtensions.add(name);\n                        return callExtensionHook(name, 'activate');\n                    })\n                    .catch(err => {\n                        console.log('Could not activate extension', name, err);\n                        extensionLoadErrors.add(t\`Extension "\${displayName}" failed to load: \${err}\`);\n                    });\n                promises.push(stNsActivationPromise);`,
    );
    out = out.replace(
        `    await activateExtensions();\n    if (extension_settings.autoConnect && extension_settings.apiUrl) {\n        connectToApi(extension_settings.apiUrl);\n    }`,
        [
            `    if (Object.hasOwn(manifests, 'third-party/st-native-smooth') && !extension_settings.disabledExtensions.includes('third-party/st-native-smooth')) {`,
            `        await activateExtensions(['third-party/st-native-smooth']);`,
            `    }`,
            `    const stNsRunDeferredExtensions = async () => {`,
            `        try {`,
            `            await activateExtensions();`,
            `            if (extension_settings.autoConnect && extension_settings.apiUrl) {`,
            `                connectToApi(extension_settings.apiUrl);`,
            `            }`,
            `        } catch (err) {`,
            `            console.error('[st-native-smooth] deferred extension activation failed:', err);`,
            `        } finally {`,
            `            window.__stNsDeferredExtDone = true;`,
            `        }`,
            `    };`,
            `    const stNsScheduleDeferredExtensions = () => {`,
            `        if (window.__stNsDeferredExtPromise) return;`,
            `        window.__stNsDeferredExtPromise = new Promise((resolve) => {`,
            `            setTimeout(() => {`,
            `                void stNsRunDeferredExtensions().finally(resolve);`,
            `            }, 0);`,
            `        });`,
            `    };`,
            `    try {`,
            `        eventSource.once(event_types.APP_READY, stNsScheduleDeferredExtensions);`,
            `    } catch {`,
            `        stNsScheduleDeferredExtensions();`,
            `    }`,
        ].join('\n'),
    );
    return out;
}

function patchCoreScriptJs(source) {
    let out = source;
    out = out.replace(
        `    applyBrowserFixes();\n    await getClientVersion();\n    await initSecrets();\n    await readSecretState();\n    await initLocales();`,
        [
            `    applyBrowserFixes();`,
            `    try {`,
            `        [event_types.EXTENSION_SETTINGS_LOADED, event_types.SETTINGS_LOADED, event_types.SETTINGS_UPDATED]`,
            `            .filter(Boolean).forEach((evName) => eventSource?.autoFireAfterEmit?.add?.(evName));`,
            `    } catch {}`,
            `    const stNsVersionPromise = getClientVersion();`,
            `    await initSecrets();`,
            `    await Promise.all([stNsVersionPromise, readSecretState(), initLocales()]);`,
        ].join('\n'),
    );
    out = out.replace(
        `    await initPresetManager();\n    await initSystemMessages();\n    await getSettings(initLoaderHandle);`,
        [
            `    await initPresetManager();`,
            `    await Promise.all([initSystemMessages(), getSettings(initLoaderHandle)]);`,
        ].join('\n'),
    );
    out = out.replace(
        `    await getUserAvatars(true, user_avatar);\n    await getCharacters();\n    await getBackgrounds();\n    await initTokenizers();`,
        [
            `    await Promise.all([`,
            `        getUserAvatars(true, user_avatar),`,
            `        getCharacters(),`,
            `        getBackgrounds(),`,
            `        initTokenizers(),`,
            `    ]);`,
        ].join('\n'),
    );
    out = out.replace(
        [
            `    initServerHistory();`,
            `    initSettingsSearch();`,
            `    initBulkEdit();`,
            `    initReasoning();`,
            `    initWelcomeScreen();`,
            `    await initScrapers();`,
            `    initCustomSelectedSamplers();`,
            `    initDataMaid();`,
            `    initItemizedPrompts();`,
            `    initAccessibility();`,
            `    initSwipePicker();`,
            `    addDebugFunctions();`,
            `    doDailyExtensionUpdatesCheck();`,
            `    await eventSource.emit(event_types.APP_INITIALIZED);`,
            `    await initLoaderHandle.hide();`,
            `    await fixViewport();`,
            `    await eventSource.emit(event_types.APP_READY);`,
        ].join('\n'),
        [
            `    initServerHistory();`,
            `    initWelcomeScreen();`,
            `    const stNsPostPaintInit = async () => {`,
            `        try {`,
            `            initSettingsSearch();`,
            `            initBulkEdit();`,
            `            initReasoning();`,
            `            await initScrapers();`,
            `            initCustomSelectedSamplers();`,
            `            initDataMaid();`,
            `            initItemizedPrompts();`,
            `            initAccessibility();`,
            `            if (typeof initSwipePicker === 'function') initSwipePicker();`,
            `            addDebugFunctions();`,
            `            doDailyExtensionUpdatesCheck();`,
            `        } catch (err) {`,
            `            console.error('[st-native-smooth] post-paint init failed:', err);`,
            `        }`,
            `    };`,
            `    (globalThis.requestIdleCallback || function (cb) { return setTimeout(cb, 1); })(() => { void stNsPostPaintInit(); });`,
            `    await eventSource.emit(event_types.APP_INITIALIZED);`,
            `    const stNsLoaderHidePromise = initLoaderHandle.hide();`,
            `    await fixViewport();`,
            `    const stNsAppReadyPromise = eventSource.emit(event_types.APP_READY);`,
            `    await Promise.all([stNsLoaderHidePromise, stNsAppReadyPromise]);`,
        ].join('\n'),
    );
    return out;
}

function getPatchedCoreModule(reqPath) {
    const relParts = CORE_MODULE_FILES[reqPath];
    if (!relParts) return null;
    const fullPath = path.join(process.cwd(), ...relParts);
    let stat;
    try {
        stat = fs.statSync(fullPath);
    } catch {
        return null;
    }
    const cached = patchedCoreModuleCache.get(reqPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
        return cached;
    }
    try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        let code = raw;
        if (reqPath === '/script.js') code = patchCoreScriptJs(raw);
        else if (reqPath === '/scripts/extensions.js') code = patchCoreExtensionsJs(raw);
        else if (reqPath === '/scripts/i18n.js') code = patchCoreI18nJs(raw);
        else if (reqPath === '/scripts/system-messages.js') code = patchCoreSystemMessagesJs(raw);
        const buf = Buffer.from(code, 'utf8');
        let gzip = null;
        try {
            gzip = zlib.gzipSync(buf, { level: 4 });
        } catch {
            gzip = null;
        }
        const etag = `"stns-${stat.mtimeMs}-${buf.length}"`;
        const entry = { mtimeMs: stat.mtimeMs, buf, gzip, etag, patched: code !== raw };
        patchedCoreModuleCache.set(reqPath, entry);
        return entry;
    } catch {
        return null;
    }
}

/**
 * 静态资源与首页前置优化中间件：
 * 1) 修复插件加载器将 ?ver= 错误编码为 %3Fver%3D 导致的 404
 * 2) 首页 GET / 返回预渲染+预压缩的 HTML（含精简 SSR 样式 + 早期降噪脚本）
 * 3) 为静态资源注入强缓存响应头
 */
function staticOptimizerMiddleware(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        return next();
    }

    // 修复 %3Fver%3D 404
    if (req.url.includes('%3F') || req.url.includes('%3f')) {
        req.url = req.url.replace(/%3f/gi, '?');
        if (typeof req.originalUrl === 'string') {
            req.originalUrl = req.originalUrl.replace(/%3f/gi, '?');
        }
        delete req._parsedUrl;
        delete req._parsedOriginalUrl;
        stats.encodedQueryFixed++;
    }

    const reqPath = req.path || req.url.split('?')[0];

    // 启动关键核心 ES 模块并行化与延迟扩展激活直出（零修改原版磁盘文件）
    if (req.method === 'GET' && Object.hasOwn(CORE_MODULE_FILES, reqPath)) {
        const mod = getPatchedCoreModule(reqPath);
        if (mod && mod.patched && mod.buf) {
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Vary', 'Accept-Encoding');
            res.setHeader('ETag', mod.etag);
            res.setHeader('X-ST-NS-Core-Opt', '1');
            if (req.headers['if-none-match'] === mod.etag) {
                return res.status(304).end();
            }
            const acceptEnc = String(req.headers['accept-encoding'] || '');
            if (mod.gzip && /\bgzip\b/i.test(acceptEnc)) {
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Content-Length', String(mod.gzip.length));
                return res.end(mod.gzip);
            }
            res.setHeader('Content-Length', String(mod.buf.length));
            return res.end(mod.buf);
        }
    }

    // 首屏预渲染 + 预压缩直出（若未登录则放行给原路由跳转 /login）
    if (req.method === 'GET' && reqPath === '/' && req.user) {
        try {
            const uid = String(req.user?.profile?.handle || 'default-user');
            const rendered = getRenderedHomePage(uid);
            if (rendered && rendered.html) {
                stats.ssrHtmlHits++;
                if (rendered.injectedCss) stats.ssrCssInjected++;
                res.cookie('st_ns_uid', uid, { path: '/', sameSite: 'lax' });
                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                res.setHeader('Cache-Control', 'no-cache, no-transform');
                res.setHeader('Vary', 'Accept-Encoding');
                res.setHeader('X-ST-NS-SSR-CSS', rendered.injectedCss ? 'HIT' : 'EARLY-ONLY');

                const acceptEnc = String(req.headers['accept-encoding'] || '');
                if (rendered.gzip && /\bgzip\b/i.test(acceptEnc)) {
                    res.setHeader('Content-Encoding', 'gzip');
                    res.setHeader('Content-Length', String(rendered.gzip.length));
                    return res.end(rendered.gzip);
                }
                return res.send(rendered.html);
            }
        } catch { /* 回退原 index.html */ }
    }

    let cacheControlValue = null;
    if (
        (reqPath.startsWith('/lib/') && /\.(?:js|css|woff2|woff|ttf)$/i.test(reqPath))
        || (reqPath.startsWith('/webfonts/') && /\.(?:woff2|woff|ttf|css)$/i.test(reqPath))
        || (reqPath.startsWith('/img/') && /\.(?:png|jpg|jpeg|webp|svg|ico|gif)$/i.test(reqPath))
    ) {
        cacheControlValue = 'public, max-age=86400, immutable';
    } else if (
        !Object.hasOwn(CORE_MODULE_FILES, reqPath) && (
            ((reqPath === '/style.css' || reqPath.startsWith('/scripts/') || reqPath.startsWith('/css/'))
                && /\.(?:js|css)$/i.test(reqPath)
                && !reqPath.includes('perf-reports')
                && !reqPath.includes('st-native-smooth/'))
            || (reqPath.startsWith('/scripts/extensions/')
                && !reqPath.endsWith('/manifest.json')
                && !reqPath.includes('st-native-smooth/')
                && /\.(?:js|css|json)$/i.test(reqPath))
            || (reqPath.startsWith('/scripts/templates/') && reqPath.endsWith('.html'))
        )
    ) {
        cacheControlValue = 'public, max-age=1800, stale-while-revalidate=86400';
    }

    if (cacheControlValue) {
        stats.staticCacheHeadersApplied++;
        const origWriteHead = res.writeHead.bind(res);
        res.writeHead = function stNsWriteHead(statusCode, ...rest) {
            if ((statusCode >= 200 && statusCode < 300) || statusCode === 304) {
                res.setHeader('Cache-Control', cacheControlValue);
            }
            return origWriteHead(statusCode, ...rest);
        };
    }

    return next();
}

/**
 * 极速零解析 /api/chats/get 中间件：
 * 将 .jsonl 文件直接零 JSON.parse / 零 JSON.stringify 转换为 JSON 数组流式输出，
 * 并在本机环回跳过慢速 Brotli 压缩（23MB 响应从 5000ms 降至 ~40ms）。
 * 遇到损坏行或目录缺失时自动无缝回退给原生处理器。
 */
async function fastChatGetMiddleware(req, res, next) {
    if (req.method !== 'POST' || !req.user) return next();
    const urlPath = (req.originalUrl || req.url || '').split('?')[0];
    if (urlPath === '/api/chats/group/get') {
        if (req.body?.id) {
            const gResolved = resolveSafeGroupChatFilePath(req, req.body.id);
            if (gResolved) {
                const gRev = getChatFileRevSync(gResolved.chatFilePath);
                if (gRev) res.setHeader('X-ST-NS-Chat-Rev', gRev);
                try {
                    const gBase = await chatStore.getChatBaseHash(gResolved.chatFilePath);
                    if (gBase?.baseHash) res.setHeader('X-ST-NS-Chat-Base', gBase.baseHash);
                } catch { /* ignore */ }
            }
        }
        return next();
    }
    if (urlPath !== '/api/chats/get') return next();
    if (!req.body?.avatar_url || !req.body?.file_name) return next();

    const resolved = resolveSafeChatFilePath(req, req.body.avatar_url, req.body.file_name);
    if (!resolved) return next();

    let stat;
    try {
        stat = await fs.promises.stat(resolved.chatFilePath);
        if (!stat.isFile()) return next();
    } catch {
        return next();
    }

    const fileRev = buildChatRevFromStat(stat);
    if (fileRev) {
        res.setHeader('X-ST-NS-Chat-Rev', fileRev);
    }
    // 内容哈希（baseHash）：任何调用方（酒馆/扩展）的读取都带，供后续保存做 CAS
    try {
        const baseInfo = await chatStore.getChatBaseHash(resolved.chatFilePath);
        if (baseInfo?.baseHash) res.setHeader('X-ST-NS-Chat-Base', baseInfo.baseHash);
    } catch { /* ignore */ }

    // 空文件直接返回 []
    if (stat.size === 0) {
        stats.fastChatHits++;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('X-ST-NS-Fast-Chat', 'EMPTY');
        return res.end('[]');
    }

    const loopback = isLoopbackReq(req);

    // 中大文件 (< 128MB)：异步单次读入 Buffer + 原地 0 拷贝将换行替换为逗号，耗时 ~75ms（60x+ 提速）
    if (stat.size < 128 * 1024 * 1024) {
        try {
            const raw = await fs.promises.readFile(resolved.chatFilePath);
            let pos = 0;
            let count = 0;
            let prevLineEnd = -1;
            const len = raw.length;

            while (pos < len) {
                let nl = raw.indexOf(0x0A, pos);
                if (nl === -1) nl = len;
                let s = pos;
                let e = nl;
                while (s < e && (raw[s] === 0x20 || raw[s] === 0x09 || raw[s] === 0x0D)) s++;
                while (e > s && (raw[e - 1] === 0x20 || raw[e - 1] === 0x09 || raw[e - 1] === 0x0D)) e--;
                if (e > s) {
                    // 快速结构完整性检查：每行必须是合法 JSON 对象（以 { 开头且以 } 结尾）
                    if (raw[s] !== 0x7B || raw[e - 1] !== 0x7D) {
                        stats.fastChatFallbacks++;
                        return next();
                    }
                    if (count > 0 && prevLineEnd >= 0) {
                        // 在上一行结尾与当前行开头之间至少有一个 \n 字节，原地改写为逗号 ','
                        raw[prevLineEnd] = 0x2C;
                    }
                    prevLineEnd = nl < len ? nl : -1;
                    count++;
                }
                pos = nl + 1;
            }

            stats.fastChatHits++;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('X-ST-NS-Fast-Chat', loopback ? 'ZERO-COPY-RAW' : 'ZERO-COPY');
            if (loopback) {
                res.setHeader('Cache-Control', 'no-store, no-transform');
                res.setHeader('Content-Length', String(raw.length + 2));
            }
            res.write('[');
            res.write(raw);
            return res.end(']');
        } catch {
            stats.fastChatFallbacks++;
            return next();
        }
    }

    // 超大文件 (>= 128MB)：O(N) 队列流式扫描转换（绝不 O(N^2) 重复 Buffer.concat）
    try {
        stats.fastChatHits++;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('X-ST-NS-Fast-Chat', 'STREAM');
        if (loopback) {
            res.setHeader('Cache-Control', 'no-store, no-transform');
        }
        res.write('[');

        const stream = fs.createReadStream(resolved.chatFilePath, { highWaterMark: 1024 * 1024 });
        let pendingChunks = [];
        let writtenCount = 0;

        const emitLine = (buf) => {
            let s = 0;
            let e = buf.length;
            while (s < e && (buf[s] === 0x20 || buf[s] === 0x09 || buf[s] === 0x0D)) s++;
            while (e > s && (buf[e - 1] === 0x20 || buf[e - 1] === 0x09 || buf[e - 1] === 0x0D)) e--;
            if (e <= s) return true;
            if (buf[s] !== 0x7B || buf[e - 1] !== 0x7D) {
                try {
                    const parsed = JSON.parse(buf.subarray(s, e).toString('utf8'));
                    if (!parsed) return true;
                } catch {
                    return true;
                }
            }
            if (writtenCount > 0) res.write(',');
            writtenCount++;
            return res.write(buf.subarray(s, e));
        };

        for await (const chunk of stream) {
            let pos = 0;
            while (pos < chunk.length) {
                const nl = chunk.indexOf(0x0A, pos);
                if (nl === -1) {
                    pendingChunks.push(chunk.subarray(pos));
                    break;
                }
                const part = chunk.subarray(pos, nl);
                const lineBuf = pendingChunks.length > 0
                    ? Buffer.concat([...pendingChunks, part])
                    : part;
                pendingChunks = [];
                const ok = emitLine(lineBuf);
                if (!ok) {
                    await new Promise((r) => res.once('drain', r));
                }
                pos = nl + 1;
            }
        }
        if (pendingChunks.length > 0) {
            emitLine(Buffer.concat(pendingChunks));
        }
        return res.end(']');
    } catch {
        if (!res.headersSent) {
            stats.fastChatFallbacks++;
            return next();
        }
        try { res.end(); } catch { /* ignore */ }
    }
}

function trimJsonLineBuf(buf, start, end) {
    let s = start;
    let e = end;
    while (s < e && (buf[s] === 0x20 || buf[s] === 0x09 || buf[s] === 0x0D)) s++;
    while (e > s && (buf[e - 1] === 0x20 || buf[e - 1] === 0x09 || buf[e - 1] === 0x0D)) e--;
    if (e <= s) return null;
    if (buf[s] !== 0x7B || buf[e - 1] !== 0x7D) return null;
    return buf.subarray(s, e);
}

/**
 * 零解析纯 Buffer 读取大聊天文件的第 1 行（header）和最后 N 行（tail），
 * 彻底消除 20MB+ header 的 JSON.parse + JSON.stringify 耗时（614ms -> ~30ms）
 */
/**
 * 将聊天文件首行 header 裁剪为尾楼秒开所需的最小集合：user_name / character_name / create_date / chat_metadata.integrity。
 * 巨型 header（>256KB，常见于内嵌 TavernDB/ACU 数据库或大变量）不整段 JSON.parse，仅从头部窗口正则提取关键字段；
 * 提取不到 integrity 时原样返回，绝不伪造或丢弃完整性标识。
 */
function buildSlimTailHeaderBuf(headerBuf) {
    if (!headerBuf || headerBuf.length === 0) return headerBuf;
    if (headerBuf.length <= 256 * 1024) {
        try {
            const h = JSON.parse(headerBuf.toString('utf8'));
            const meta = h && typeof h.chat_metadata === 'object' && h.chat_metadata ? h.chat_metadata : {};
            const slim = {
                user_name: h?.user_name || 'unused',
                character_name: h?.character_name || 'unused',
                ...(h?.create_date ? { create_date: h.create_date } : {}),
                chat_metadata: meta.integrity ? { integrity: meta.integrity } : {},
            };
            return Buffer.from(JSON.stringify(slim), 'utf8');
        } catch {
            return headerBuf;
        }
    }
    try {
        const winLen = Math.min(headerBuf.length, 1024 * 1024);
        const win = headerBuf.subarray(0, winLen).toString('utf8');
        const pick = (re) => {
            const m = win.match(re);
            return m ? m[1] : '';
        };
        const integrity = pick(/"integrity"\s*:\s*"([^"]+)"/);
        if (!integrity) return headerBuf;
        const user_name = pick(/"user_name"\s*:\s*"([^"]*)"/) || 'unused';
        const character_name = pick(/"character_name"\s*:\s*"([^"]*)"/) || 'unused';
        const create_date = pick(/"create_date"\s*:\s*"([^"]*)"/);
        const slim = {
            user_name,
            character_name,
            ...(create_date ? { create_date } : {}),
            chat_metadata: { integrity },
        };
        return Buffer.from(JSON.stringify(slim), 'utf8');
    } catch {
        return headerBuf;
    }
}

async function readChatHeadAndTailRawJson(chatFilePath, tailCount = 6) {
    const stat = await fs.promises.stat(chatFilePath);
    if (!stat.isFile() || stat.size === 0) return null;

    let headerBuf = null;
    let tailBufs = [];
    let totalCount = null;
    let exactCount = false;

    if (stat.size <= 1.5 * 1024 * 1024) {
        const raw = await fs.promises.readFile(chatFilePath);
        const valid = [];
        let pos = 0;
        while (pos < raw.length) {
            let nl = raw.indexOf(0x0A, pos);
            if (nl === -1) nl = raw.length;
            const lineBuf = trimJsonLineBuf(raw, pos, nl);
            if (lineBuf) valid.push(lineBuf);
            pos = nl + 1;
        }
        if (valid.length < 2) return null;
        headerBuf = valid[0];
        tailBufs = valid.slice(1).slice(-tailCount);
        totalCount = valid.length - 1;
        exactCount = true;
    } else {
        const fh = await fs.promises.open(chatFilePath, 'r');
        try {
            // 1. 增量读取首行原始 Buffer（支持高达 32MB 的巨型 header，零 JSON.parse）
            const headChunks = [];
            let headOffset = 0;
            const headStep = 512 * 1024;
            const maxHeadBytes = 32 * 1024 * 1024;
            while (headOffset < stat.size && headOffset < maxHeadBytes) {
                const readLen = Math.min(headStep, stat.size - headOffset);
                const buf = Buffer.allocUnsafe(readLen);
                const { bytesRead } = await fh.read(buf, 0, readLen, headOffset);
                if (bytesRead <= 0) break;
                const slice = buf.subarray(0, bytesRead);
                const nl = slice.indexOf(0x0A, 0);
                if (nl !== -1) {
                    headChunks.push(slice.subarray(0, nl));
                    const full = headChunks.length === 1 ? headChunks[0] : Buffer.concat(headChunks);
                    headerBuf = trimJsonLineBuf(full, 0, full.length);
                    break;
                }
                headChunks.push(slice);
                headOffset += bytesRead;
                if (headOffset >= stat.size) {
                    const full = headChunks.length === 1 ? headChunks[0] : Buffer.concat(headChunks);
                    headerBuf = trimJsonLineBuf(full, 0, full.length);
                    break;
                }
            }
            if (!headerBuf) return null;

            // 2. 反向扩窗读取最后 tailCount 行原始 Buffer（零 JSON.parse）
            let tailWin = 512 * 1024;
            while (tailWin <= 16 * 1024 * 1024) {
                const readLen = Math.min(tailWin, stat.size);
                const offset = stat.size - readLen;
                const buf = Buffer.allocUnsafe(readLen);
                const { bytesRead } = await fh.read(buf, 0, readLen, offset);
                const view = buf.subarray(0, bytesRead);
                // 找到首行边界（跳过残片或第 0 行 header）
                const firstNl = view.indexOf(0x0A, 0);
                if (firstNl !== -1) {
                    const found = [];
                    let end = view.length;
                    while (end > firstNl + 1 && found.length < tailCount) {
                        const prevNl = view.lastIndexOf(0x0A, end - 1);
                        const lineStart = prevNl >= firstNl ? prevNl + 1 : firstNl + 1;
                        const lb = trimJsonLineBuf(view, lineStart, end);
                        if (lb) found.push(lb);
                        if (prevNl <= firstNl) break;
                        end = prevNl;
                    }
                    tailBufs = found.reverse();
                }
                if (tailBufs.length >= tailCount || offset === 0) break;
                tailWin *= 4;
            }
        } finally {
            await fh.close();
        }
        // 3. 分块流式统计总楼层数（1MB 分块、低内存），供前端尾楼楼层号与保存锁精确判断
        try {
            let nlCount = 0;
            let lastByte = 0;
            const countStream = fs.createReadStream(chatFilePath, { highWaterMark: 1024 * 1024 });
            for await (const chunk of countStream) {
                let idx = chunk.indexOf(0x0A, 0);
                while (idx !== -1) {
                    nlCount++;
                    idx = chunk.indexOf(0x0A, idx + 1);
                }
                if (chunk.length > 0) lastByte = chunk[chunk.length - 1];
            }
            if (nlCount > 0) {
                totalCount = lastByte === 0x0A ? nlCount - 1 : nlCount;
                exactCount = true;
            }
        } catch { /* 统计失败时保持 totalCount=null，不阻塞尾楼返回 */ }
    }

    if (!headerBuf || tailBufs.length === 0) return null;

    // 尾楼秒开只需要展示字段 + chat_metadata.integrity：巨型 header（几十 MB 的数据库/变量元数据）原样回传会让
    // chat-tail 动辄 20MB+（经 gzip 甚至超时），这里统一瘦身，避免把大元数据拖进每次打开/预热的传输
    const slimHeaderBuf = buildSlimTailHeaderBuf(headerBuf);

    const parts = [
        Buffer.from('{"ok":true,"header":'),
        slimHeaderBuf,
        Buffer.from(',"tail":['),
    ];
    const comma = Buffer.from(',');
    for (let i = 0; i < tailBufs.length; i++) {
        if (i > 0) parts.push(comma);
        parts.push(tailBufs[i]);
    }
    parts.push(Buffer.from(`],"totalCount":${totalCount === null ? 'null' : totalCount},"exactCount":${exactCount},"size":${stat.size},"mtimeMs":${stat.mtimeMs}}`));
    return Buffer.concat(parts);
}

/**
 * 列表类接口内存缓存中间件（按用户隔离，只读子路径白名单不误删缓存 + 可选目录 mtime 校验）
 */
function createListCacheMiddleware({ targetPath, readOnlyPaths, invalidatePrefix, cacheMap, hitKey, missKey, getDirMtime, transformPayload, shouldBypass }) {
    const readOnlySet = new Set(readOnlyPaths || [targetPath]);
    return function listCacheMiddleware(req, res, next) {
        if (req.method !== 'POST') return next();
        if (!req.user) return next();

        const handle = req.user?.profile?.handle || 'default';
        const urlPath = (req.originalUrl || req.path || '').split('?')[0];

        // 仅写操作路径才失效缓存，避免 /folders、/get、/chats 等只读请求误清空刚建好的缓存
        if (!readOnlySet.has(urlPath) && urlPath.startsWith(invalidatePrefix)) {
            cacheMap.delete(handle);
            return next();
        }
        if (urlPath !== targetPath) {
            return next();
        }
        if (typeof shouldBypass === 'function' && shouldBypass(req)) {
            return next();
        }

        const dirMtime = getDirMtime ? getDirMtime(req) : 0;
        const cached = cacheMap.get(handle);
        if (
            cached
            && (Date.now() - cached.ts) < LIST_CACHE_TTL_MS
            && (!dirMtime || cached.dirMtime === dirMtime)
        ) {
            stats[hitKey]++;
            res.setHeader('X-ST-NS-Server-Cache', 'HIT');
            const acceptEnc = String(req.headers['accept-encoding'] || '');
            if (cached.gzipBuf && /\bgzip\b/i.test(acceptEnc)) {
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Vary', 'Accept-Encoding');
                res.setHeader('Content-Length', String(cached.gzipBuf.length));
                return res.end(cached.gzipBuf);
            }
            if (cached.jsonBuf) {
                res.setHeader('Content-Type', 'application/json; charset=utf-8');
                res.setHeader('Content-Length', String(cached.jsonBuf.length));
                return res.end(cached.jsonBuf);
            }
            return res.json(cached.payload);
        }

        stats[missKey]++;
        const origJson = res.json.bind(res);
        res.json = (body) => {
            let finalBody = body;
            if (res.statusCode >= 200 && res.statusCode < 300 && finalBody) {
                if (typeof transformPayload === 'function') {
                    try {
                        finalBody = transformPayload(req, finalBody) || finalBody;
                    } catch { /* ignore */ }
                }
                let jsonBuf = null;
                let gzipBuf = null;
                try {
                    jsonBuf = Buffer.from(JSON.stringify(finalBody), 'utf8');
                    gzipBuf = zlib.gzipSync(jsonBuf, { level: 4 });
                } catch {
                    jsonBuf = null;
                    gzipBuf = null;
                }
                cacheMap.set(handle, {
                    ts: Date.now(),
                    dirMtime: getDirMtime ? getDirMtime(req) : 0,
                    payload: finalBody,
                    jsonBuf,
                    gzipBuf,
                });
            }
            res.setHeader('X-ST-NS-Server-Cache', 'MISS');
            return origJson(finalBody);
        };

        return next();
    };
}

function getSafeDirMtime(dirPath) {
    if (!dirPath) return 0;
    try {
        return fs.statSync(dirPath).mtimeMs || 0;
    } catch {
        return 0;
    }
}

const backgroundsCacheMiddleware = createListCacheMiddleware({
    targetPath: '/api/backgrounds/all',
    readOnlyPaths: ['/api/backgrounds/all', '/api/backgrounds/folders'],
    invalidatePrefix: '/api/backgrounds/',
    cacheMap: bgCache,
    hitKey: 'bgCacheHits',
    missKey: 'bgCacheMisses',
    getDirMtime: (req) => getSafeDirMtime(req.user?.directories?.backgrounds),
    transformPayload: (req, body) => {
        if (!body || !Array.isArray(body.images)) return body;
        const bgDir = req.user?.directories?.backgrounds;
        if (!bgDir) return body;
        try {
            const existing = new Set(body.images.map((item) => item?.filename));
            const entries = fs.readdirSync(bgDir, { withFileTypes: true });
            const videos = [];
            for (const entry of entries) {
                if (!entry.isFile()) continue;
                if (!/\.(mp4|webm)$/i.test(entry.name)) continue;
                if (existing.has(entry.name)) continue;
                videos.push({ filename: entry.name, isAnimated: true });
            }
            if (videos.length > 0) {
                return { ...body, images: [...videos, ...body.images] };
            }
        } catch { /* ignore */ }
        return body;
    },
});

function videoBgThumbnailMiddleware(req, res, next) {
    if (req.method !== 'GET') return next();
    if (req.query?.type !== 'bg') return next();
    const fileName = String(req.query?.file || '');
    if (!/\.(mp4|webm)$/i.test(fileName)) return next();

    const extLabel = fileName.toLowerCase().endsWith('.webm') ? 'WEBM' : 'MP4';
    const shortName = fileName.replace(/\.(mp4|webm)$/i, '').slice(0, 18)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="140" viewBox="0 0 240 140">`
        + `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1b2230"/><stop offset="100%" stop-color="#2b3648"/></linearGradient></defs>`
        + `<rect width="240" height="140" rx="8" fill="url(#g)"/>`
        + `<circle cx="120" cy="58" r="22" fill="rgba(255,255,255,0.14)" stroke="rgba(154,214,207,0.85)" stroke-width="2"/>`
        + `<polygon points="113,47 133,58 113,69" fill="#9ad6cf"/>`
        + `<rect x="10" y="10" width="46" height="20" rx="4" fill="rgba(154,214,207,0.2)"/>`
        + `<text x="33" y="24" font-family="sans-serif" font-size="11" font-weight="700" fill="#9ad6cf" text-anchor="middle">${extLabel}</text>`
        + `<text x="120" y="112" font-family="sans-serif" font-size="12" fill="#e8e8e4" text-anchor="middle">${shortName}</text>`
        + `</svg>`;
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.status(200).send(svg);
}

const backgroundsFoldersCacheMiddleware = createListCacheMiddleware({
    targetPath: '/api/backgrounds/folders',
    readOnlyPaths: ['/api/backgrounds/all', '/api/backgrounds/folders'],
    invalidatePrefix: '/api/backgrounds/',
    cacheMap: bgFoldersCache,
    hitKey: 'bgFoldersCacheHits',
    missKey: 'bgFoldersCacheMisses',
    getDirMtime: (req) => getSafeDirMtime(req.user?.directories?.backgrounds),
});

function toShallowCharacterCard(c) {
    if (!c || typeof c !== 'object') return c;
    return {
        shallow: true,
        name: c.name,
        avatar: c.avatar,
        chat: c.chat,
        fav: c.fav,
        date_added: c.date_added,
        create_date: c.create_date,
        date_last_chat: c.date_last_chat,
        chat_size: c.chat_size,
        data_size: c.data_size,
        tags: c.tags,
        data: {
            name: c.data?.name ?? '',
            character_version: c.data?.character_version ?? '',
            creator: c.data?.creator ?? '',
            creator_notes: c.data?.creator_notes ?? '',
            tags: Array.isArray(c.data?.tags) ? c.data.tags : [],
            extensions: {
                fav: c.data?.extensions?.fav ?? false,
                world: c.data?.extensions?.world ?? '',
            },
        },
    };
}

const charactersCacheMiddleware = createListCacheMiddleware({
    targetPath: '/api/characters/all',
    readOnlyPaths: ['/api/characters/all', '/api/characters/get', '/api/characters/chats'],
    invalidatePrefix: '/api/characters/',
    cacheMap: charCache,
    hitKey: 'charCacheHits',
    missKey: 'charCacheMisses',
    getDirMtime: (req) => getSafeDirMtime(req.user?.directories?.characters),
    shouldBypass: (req) => req.body?.shallow === false || req.body?.full === true,
    transformPayload: (_req, body) => (Array.isArray(body) ? body.map(toShallowCharacterCard) : body),
});

const groupsCacheMiddleware = createListCacheMiddleware({
    targetPath: '/api/groups/all',
    readOnlyPaths: ['/api/groups/all'],
    invalidatePrefix: '/api/groups/',
    cacheMap: groupsCache,
    hitKey: 'groupsCacheHits',
    missKey: 'groupsCacheMisses',
    getDirMtime: (req) => getSafeDirMtime(req.user?.directories?.groups),
});

function buildChatRevFromStat(stat) {
    if (!stat) return '';
    return `${Math.round((Number(stat.mtimeMs) || 0) * 1000)}:${Number(stat.size) || 0}`;
}

function getChatFileRevSync(chatFilePath) {
    if (!chatFilePath) return '';
    try {
        const st = fs.statSync(chatFilePath);
        return st.isFile() ? buildChatRevFromStat(st) : '';
    } catch {
        return '';
    }
}

function getFloorZeroFingerprint(msg) {
    if (!msg || typeof msg !== 'object') return '';
    const name = String(msg.name || '').trim();
    const isUser = Boolean(msg.is_user) ? '1' : '0';
    const snippet = String(msg.mes || '').slice(0, 64);
    return `${name}|${isUser}|${snippet}`;
}

function resolveSafeGroupChatFilePath(req, fileId) {
    const groupChatsDir = req.user?.directories?.groupChats;
    if (!groupChatsDir || !fileId) return null;
    const rawFile = String(fileId).replace(/\.jsonl$/i, '');
    const chatFileName = sanitize(`${rawFile}.jsonl`);
    if (!chatFileName) return null;
    const chatFilePath = path.join(groupChatsDir, chatFileName);
    if (!isPathUnderParent(groupChatsDir, chatFilePath)) return null;
    return { directoryPath: groupChatsDir, chatFilePath, fileId: rawFile };
}

/**
 * 防断崖覆盖保护 + 写盘完成广播中间件：
 * 1) 拦截单聊 POST /api/chats/save 与群聊 POST /api/chats/group/save 两类高危异常覆盖写入（规则 1/2 对 force: true 同样生效，仅规则 3 版本号校验在 force: true 时放行）：
 *    - 规则 1a：传入聊天恰为磁盘聊天的末尾后缀且明显缩水（尾楼缓存/截断视图整份覆盖的典型特征）；
 *    - 规则 1b：多楼层断崖缩水（原 >=9 楼、传入 <=7 且 <=35%）且 0 楼内容指纹不匹配（放行用户合法删楼/回溯）；
 *    - 规则 2：原文件含 chat_metadata.integrity，但传入丢失 integrity 或 integrity 不一致且楼层变少（补齐酒馆原生漏洞）；
 *    - 规则 3：X-ST-NS-Chat-Rev 乐观锁版本并发校验（force: true 时跳过）；
 * 2) 放行后监听响应成功（2xx），若该聊天刚结束/中止托管任务，立刻向同账号广播 chat_persisted。
 */
async function chatSaveCliffGuardMiddleware(req, res, next) {
    if (req.method !== 'POST' || !req.user) return next();
    const urlPath = (req.originalUrl || req.url || '').split('?')[0];
    const isSingleSave = urlPath === '/api/chats/save';
    const isGroupSave = urlPath === '/api/chats/group/save';
    if (!isSingleSave && !isGroupSave) return next();
    if (!Array.isArray(req.body?.chat)) return next();

    const userHandle = String(req.user?.profile?.handle || 'default-user').trim() || 'default-user';
    let resolved = null;
    let rawNotifyKey = '';

    if (isSingleSave) {
        if (!req.body?.avatar_url || !req.body?.file_name) return next();
        resolved = resolveSafeChatFilePath(req, req.body.avatar_url, req.body.file_name);
        rawNotifyKey = `char:${String(req.body.avatar_url)}:${String(req.body.file_name)}`;
    } else {
        if (!req.body?.id) return next();
        resolved = resolveSafeGroupChatFilePath(req, req.body.id);
        rawNotifyKey = `groupFile:${String(req.body.id).replace(/\.jsonl$/i, '')}`;
    }

    if (!resolved) return next();

    const incomingLen = req.body.chat.length;
    const incomingMsgs = req.body.chat.slice(1);
    const incomingMsgCount = Math.max(0, incomingLen - 1);
    const forceSave = req.body?.force === true;
    const clientBase = String(req.get('x-st-ns-chat-base') || '').trim();
    const clientVersion = String(req.get('x-st-ns-client') || '').trim();
    const snapshotDir = getChatSnapshotDir(userHandle);

    // 创建模式：目标文件不存在 → 独占 wx 创建（无论 force 真假、无需 base），绝不覆盖已有文件
    let stat = null;
    try {
        stat = await fs.promises.stat(resolved.chatFilePath);
        if (!stat.isFile()) stat = null;
    } catch {
        stat = null;
    }
    if (!stat) {
        try {
            const content = chatStore.serializeChatLines(req.body.chat);
            const created = await chatStore.commitChatFile(resolved.chatFilePath, {
                createOnly: true,
                requireBase: false,
                snapshot: false,
                buildContent: () => content,
            });
            const newRev = getChatFileRevSync(resolved.chatFilePath);
            if (newRev) res.setHeader('X-ST-NS-Chat-Rev', newRev);
            res.setHeader('X-ST-NS-Chat-Base', created.baseHash);
            return res.status(200).json({ ok: true, created: true, baseHash: created.baseHash, msgCount: created.msgCount });
        } catch (err) {
            if (err && err.code === 'file_exists') {
                return res.status(409).json({
                    error: 'file_exists',
                    code: 'file_exists',
                    message: '目标聊天文件已存在，已拒绝覆盖创建',
                });
            }
            console.error('[st-native-smooth-server] 创建聊天文件失败:', err);
            return res.status(500).json({ error: 'create_failed', message: '创建聊天文件失败' });
        }
    }

    try {
        if (stat.size > 0) {
            const buf = await fs.promises.readFile(resolved.chatFilePath);
            // 仅扫描换行记录每行起止偏移，不一次性 JSON.parse 全文件（大聊天 64MB+ 也很快）
            const lineStarts = [];
            const lineEnds = [];
            let ls = 0;
            for (let i = 0; i < buf.length; i++) {
                if (buf[i] === 10) {
                    lineStarts.push(ls);
                    lineEnds.push(i);
                    ls = i + 1;
                }
            }
            if (ls < buf.length) {
                lineStarts.push(ls);
                lineEnds.push(buf.length);
            }
            const lineCount = lineStarts.length;
            const diskMsgCount = Math.max(0, lineCount - 1);
            const parseDiskLine = (idx) => {
                if (idx < 0 || idx >= lineCount) return null;
                try {
                    return JSON.parse(buf.subarray(lineStarts[idx], lineEnds[idx]).toString('utf8'));
                } catch {
                    return null;
                }
            };
            const blockSave = (code, message, logLine, extra = {}) => {
                console.warn(logLine);
                return res.status(409).json({ error: code, code, message, ...extra });
            };

            // 规则 1a：尾部残片覆盖保护（与 force 无关，始终生效）
            if (incomingMsgCount >= 2 && diskMsgCount >= 3) {
                const dropped = diskMsgCount - incomingMsgCount;
                const looksLikeTailSlice = dropped >= 2 && (incomingMsgCount <= 8 || dropped * 2 >= diskMsgCount);
                if (looksLikeTailSlice) {
                    let suffixMatch = false;
                    try {
                        const diskFirst = parseDiskLine(diskMsgCount - incomingMsgCount + 1); // 第 0 楼在 line 1
                        const diskLast = parseDiskLine(lineCount - 1);
                        const fpDiskFirst = getFloorZeroFingerprint(diskFirst);
                        const fpDiskLast = getFloorZeroFingerprint(diskLast);
                        suffixMatch = Boolean(fpDiskFirst && fpDiskLast)
                            && fpDiskFirst === getFloorZeroFingerprint(incomingMsgs[0])
                            && fpDiskLast === getFloorZeroFingerprint(incomingMsgs[incomingMsgs.length - 1]);
                    } catch {
                        suffixMatch = false;
                    }
                    if (suffixMatch) {
                        return blockSave(
                            'cliff_truncation_guard',
                            '检测到传入聊天只是磁盘聊天的末尾片段（疑似尾楼缓存/截断视图整份覆盖），已拦截写入以防历史楼层丢失',
                            `[st-native-smooth-server] 尾部残片覆盖保护已拦截 ${urlPath}: file=${resolved.chatFilePath} diskMsgs=${diskMsgCount} incomingMsgs=${incomingMsgCount} force=${forceSave}`,
                        );
                    }
                }
            }

            // 规则 1b：多楼层断崖缩水 + 0 楼内容指纹突变保护（允许合法删楼保留 0 楼；force 也生效）
            if (diskMsgCount >= 9 && incomingMsgCount <= 7 && incomingMsgCount <= Math.floor(diskMsgCount * 0.35)) {
                let floorZeroMismatch = incomingMsgCount < 1;
                if (!floorZeroMismatch) {
                    try {
                        const origFloor0 = parseDiskLine(1);
                        const origFp = getFloorZeroFingerprint(origFloor0);
                        const incomingFp = getFloorZeroFingerprint(incomingMsgs[0]);
                        if (origFp && incomingFp !== origFp) {
                            floorZeroMismatch = true;
                        }
                    } catch {
                        floorZeroMismatch = true;
                    }
                }
                if (floorZeroMismatch) {
                    return blockSave(
                        'cliff_truncation_guard',
                        '检测到聊天记录从多楼层异常缩水且 0 楼发生突变，已拦截覆盖写入以防数据丢失',
                        `[st-native-smooth-server] 防断崖覆盖保护已拦截异常 ${urlPath}: file=${resolved.chatFilePath} size=${stat.size}B diskMsgs=${diskMsgCount} incomingMsgs=${incomingMsgCount} force=${forceSave}`,
                    );
                }
            }

            // 规则 2：完整性覆盖保护（原文件有 integrity 但传入丢失 integrity 且楼层变少；或 integrity 不一致且楼层变少；force 也生效）
            if (diskMsgCount >= 1 && incomingMsgCount < diskMsgCount) {
                try {
                    const origHeader = parseDiskLine(0);
                    const origIntegrity = origHeader?.chat_metadata?.integrity;
                    const incomingIntegrity = req.body.chat[0]?.chat_metadata?.integrity;
                    if (origIntegrity && !incomingIntegrity) {
                        return blockSave(
                            'integrity_loss_guard',
                            '检测到残缺聊天元数据尝试覆盖完整聊天文件，已拦截以防 0 楼与历史消息丢失',
                            `[st-native-smooth-server] 完整性覆盖保护已拦截残缺 ${urlPath}: file=${resolved.chatFilePath} diskMsgs=${diskMsgCount} incomingMsgs=${incomingMsgCount} force=${forceSave}`,
                        );
                    }
                    if (origIntegrity && incomingIntegrity && origIntegrity !== incomingIntegrity) {
                        return blockSave(
                            'integrity_loss_guard',
                            '检测到传入聊天的完整性标识与磁盘不一致且楼层变少（疑似过期/残片视图覆盖），已拦截写入以防数据丢失',
                            `[st-native-smooth-server] 完整性覆盖保护已拦截标识不一致缩水写入 ${urlPath}: file=${resolved.chatFilePath} diskMsgs=${diskMsgCount} incomingMsgs=${incomingMsgCount} force=${forceSave}`,
                        );
                    }
                } catch {
                    // 头部非合法 JSON 时不误拦
                }
            }

            // 规则 4：刚定稿楼层防覆盖（服务端 /gen-finalize-message 刚写入带 st_ns_job_id 的尾楼，短时间内被旧页面/旧视图整份保存覆盖掉）
            // 仅当传入聊天缺失该刚定稿楼层且为磁盘前缀（旧快照形态）时拦截；用户主动删楼（MESSAGE_DELETED 后携带 X-ST-NS-Tail-Delete: 1）放行
            try {
                const recentFinalized = streamResumeCtrl?.getRecentFinalizedInfo?.(resolved.chatFilePath) || null;
                if (recentFinalized && incomingMsgCount >= 1 && incomingMsgCount < diskMsgCount) {
                    const diskLastLine = parseDiskLine(lineCount - 1);
                    const diskTailJobId = String(diskLastLine?.extra?.st_ns_job_id || '');
                    if (diskTailJobId && diskTailJobId === String(recentFinalized.jobId || '')) {
                        let incomingHasFinalized = false;
                        for (let i = 0; i < incomingMsgs.length; i++) {
                            if (String(incomingMsgs[i]?.extra?.st_ns_job_id || '') === diskTailJobId) {
                                incomingHasFinalized = true;
                                break;
                            }
                        }
                        const allowTailDelete = String(req.get('x-st-ns-tail-delete') || '').trim() === '1';
                        if (!incomingHasFinalized && !allowTailDelete) {
                            let looksLikeStalePrefix = false;
                            try {
                                const diskAtIncomingLast = parseDiskLine(incomingMsgCount);
                                looksLikeStalePrefix = Boolean(diskAtIncomingLast)
                                    && JSON.stringify(diskAtIncomingLast) === JSON.stringify(incomingMsgs[incomingMsgs.length - 1]);
                            } catch {
                                looksLikeStalePrefix = false;
                            }
                            if (looksLikeStalePrefix) {
                                return blockSave(
                                    'finalized_overwrite_guard',
                                    '检测到刚定稿的新楼层将被旧页面或旧视图覆盖，已拦截写入并同步最新内容',
                                    `[st-native-smooth-server] 刚定稿楼层防覆盖已拦截 ${urlPath}: file=${resolved.chatFilePath} diskMsgs=${diskMsgCount} incomingMsgs=${incomingMsgCount} finalizedJob=${diskTailJobId}`,
                                    { diskBase: chatStore.sha256Hex(buf), diskMsgCount, appendOnly: true, recentJobId: diskTailJobId },
                                );
                            }
                        }
                    }
                }
            } catch { /* ignore */ }

            // 规则 3（v0.7）：内容哈希 CAS（X-ST-NS-Chat-Base）
            // - 携带 base：必须等于磁盘当前内容哈希；不等时若传入内容哈希 == 磁盘哈希 → 幂等 200；否则 409 stale_base（force 不豁免）
            // - 未携带 base：走旧 X-ST-NS-Chat-Rev 乐观锁（force 时跳过），保持旧客户端兼容
            const diskBase = chatStore.sha256Hex(buf);
            if (!clientBase && clientVersion === '2') {
                // v2 客户端保存已存在文件必须携带 base（创建副本/新建文件目标不存在走上面的创建模式）
                return res.status(409).json({
                    error: 'stale_base',
                    code: 'stale_base',
                    message: '缺少内容哈希（baseHash），已拒绝覆盖已有聊天文件',
                    diskBase,
                    diskMsgCount,
                    reason: 'base_missing',
                });
            }
            if (clientBase) {
                if (clientBase !== diskBase) {
                    const incomingContent = chatStore.serializeChatLines(req.body.chat);
                    const incomingHash = chatStore.sha256Hex(incomingContent);
                    if (incomingHash === diskBase) {
                        const idemRev = buildChatRevFromStat(stat);
                        if (idemRev) res.setHeader('X-ST-NS-Chat-Rev', idemRev);
                        res.setHeader('X-ST-NS-Chat-Base', diskBase);
                        return res.status(200).json({ ok: true, idempotent: true, baseHash: diskBase, msgCount: diskMsgCount });
                    }
                    // 仅当传入聊天是磁盘聊天的严格前缀（磁盘只是多了尾部新消息）时标记 appendOnly，供前端静默合并
                    let appendOnly = false;
                    try {
                        if (incomingMsgCount < diskMsgCount) {
                            appendOnly = true;
                            for (let i = 0; i < incomingMsgCount; i++) {
                                const diskMsg = parseDiskLine(i + 1);
                                if (!diskMsg || JSON.stringify(diskMsg) !== JSON.stringify(incomingMsgs[i])) {
                                    appendOnly = false;
                                    break;
                                }
                            }
                        }
                    } catch { appendOnly = false; }
                    return res.status(409).json({
                        error: 'stale_base',
                        code: 'stale_base',
                        message: '聊天记录已在其他页面或后端更新（内容哈希不一致），已拦截旧版本覆盖保存',
                        diskBase,
                        diskMsgCount,
                        reason: 'base_mismatch',
                        appendOnly,
                    });
                }
            } else if (!forceSave) {
                const clientRev = String(req.get('x-st-ns-chat-rev') || '').trim();
                const diskRev = buildChatRevFromStat(stat);
                if (clientRev && diskRev && clientRev !== diskRev) {
                    return blockSave(
                        'chat_rev_conflict',
                        '检测到该聊天记录已在其他页面或后端更新，已拦截旧页面覆盖保存以防数据丢失',
                        `[st-native-smooth-server] 乐观锁版本冲突已拦截 ${urlPath}: file=${resolved.chatFilePath} expected=${diskRev} received=${clientRev} incomingLen=${incomingLen}`,
                    );
                }
            }
        } else if (clientBase) {
            // 空文件：磁盘内容哈希 = 空内容哈希；base 不一致则按 stale_base 处理
            const emptyBase = chatStore.sha256Hex(Buffer.alloc(0));
            if (clientBase !== emptyBase) {
                const incomingHash = chatStore.sha256Hex(chatStore.serializeChatLines(req.body.chat));
                if (incomingHash !== emptyBase) {
                    return res.status(409).json({
                        error: 'stale_base',
                        code: 'stale_base',
                        message: '聊天文件已被其他写入者改动，已拦截旧版本覆盖保存',
                        diskBase: emptyBase,
                        diskMsgCount: 0,
                        reason: 'base_mismatch',
                    });
                }
            }
        }
    } catch {
        // 文件不存在或不可读时不拦截
    }

    // 写盘成功后在响应头回传最新 X-ST-NS-Chat-Rev 与 X-ST-NS-Chat-Base，确保本页后续保存携带最新版本号与内容哈希
    const origJson = res.json.bind(res);
    const origSend = res.send.bind(res);
    const attachNewHeaders = () => {
        if (!res.headersSent && res.statusCode >= 200 && res.statusCode < 300) {
            const newRev = getChatFileRevSync(resolved.chatFilePath);
            if (newRev) res.setHeader('X-ST-NS-Chat-Rev', newRev);
            try {
                chatStore.invalidateBaseCache(resolved.chatFilePath);
                const baseInfo = chatStore.getChatBaseHashSync(resolved.chatFilePath);
                if (baseInfo?.baseHash) res.setHeader('X-ST-NS-Chat-Base', baseInfo.baseHash);
            } catch { /* ignore */ }
        }
    };
    res.json = function (body) {
        attachNewHeaders();
        return origJson(body);
    };
    res.send = function (body) {
        attachNewHeaders();
        return origSend(body);
    };

    // 监听本次原生写盘成功完成，若该聊天刚有托管任务结束/中止则立即广播 chat_persisted 给同账号其他端
    res.on('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300 && rawNotifyKey) {
            try {
                streamResumeCtrl?.notifyExternalChatSaved?.(userHandle, rawNotifyKey, resolved.chatFilePath);
            } catch { /* ignore */ }
        }
    });

    return next();
}

function ensureAppHooks(app) {
    if (hooksInstalled || !app || !app._router || !Array.isArray(app._router.stack)) {
        return hooksInstalled;
    }

    const tempRouter = express.Router();
    tempRouter.use(staticOptimizerMiddleware);
    const staticLayer = tempRouter.stack[0];

    const apiRouter = express.Router();
    apiRouter.use('/api/backgrounds', backgroundsCacheMiddleware);
    apiRouter.use('/thumbnail', videoBgThumbnailMiddleware);
    apiRouter.use('/api/backgrounds', backgroundsFoldersCacheMiddleware);
    apiRouter.use('/api/characters', charactersCacheMiddleware);
    apiRouter.use('/api/groups', groupsCacheMiddleware);
    apiRouter.use('/api/chats', chatSaveCliffGuardMiddleware);
    apiRouter.use('/api/chats', fastChatGetMiddleware);
    const apiLayers = apiRouter.stack;

    const stack = app._router.stack;

    // 插入到 GET / 路由或 serveStatic 之前，确保拦截首页并添加静态缓存头
    const rootRouteIdx = stack.findIndex((l) => l && l.route && l.route.path === '/');
    const staticIdx = stack.findIndex((l) => l && l.name === 'serveStatic');
    const insertAt = rootRouteIdx >= 0 ? rootRouteIdx : staticIdx;
    if (insertAt >= 0) {
        stack.splice(insertAt, 0, staticLayer);
    } else {
        stack.unshift(staticLayer);
    }

    // 插入到 requireLoginMiddleware 之后（确保 req.user 与 req.body 已就绪，且位于业务路由之前）
    const authIdx = stack.findIndex((l) => l && l.name === 'requireLoginMiddleware');
    if (authIdx >= 0) {
        stack.splice(authIdx + 1, 0, ...apiLayers);
    } else {
        stack.push(...apiLayers);
    }

    hooksInstalled = true;
    console.log('[st-native-smooth-server] 前置冷启动与极速聊天读取中间件已激活');
    return true;
}

async function init(router, app) {
    if (app) {
        ensureAppHooks(app);
    }
    // 启动即后台预构建首屏 SSR HTML + 核心启动模块 Gzip 缓存，确保首次访问零冷构建延迟
    setImmediate(() => {
        try {
            const warmed = getRenderedHomePage();
            for (const corePath of Object.keys(CORE_MODULE_FILES)) {
                getPatchedCoreModule(corePath);
            }
            if (warmed?.html) {
                console.log(`[st-native-smooth-server] 已预热首屏 HTML (${Math.round(warmed.html.length / 1024)}KB, ssr=${warmed.injectedCss ? 'on' : 'off'})`);
            }
        } catch { /* ignore */ }
    });
    if (!streamResumeCtrl) {
        streamResumeCtrl = installStreamResume(router, {
            resolveSafeChatFilePath,
            isPathUnderParent,
            chatStore,
            getChatSnapshotDir,
            getReqUserHandle: (req) => String(req?.user?.profile?.handle || 'default-user').trim() || 'default-user',
        });
    }

    router.get('/status', (req, res) => {
        const active = ensureAppHooks(req.app);
        const uHandle = String(req.user?.profile?.handle || 'default-user').trim() || 'default-user';
        const userSnap = loadUserSsrSnapshot(uHandle);
        const extSettings = getExtSettings(uHandle);
        res.json({
            ok: true,
            build: PLUGIN_BUILD,
            capabilities: {
                cas: true,
                chatRange: true,
                creationMode: true,
                snapshot: true,
                previewOnlyHeader: true,
                casRequireBase: extSettings.casRequireBase !== false,
                previewRangeFetch: extSettings.previewRangeFetch !== false,
                conflictDialog: extSettings.conflictDialog !== false,
            },
            hooksInstalled: active,
            bgCacheEntries: bgCache.size,
            bgFoldersCacheEntries: bgFoldersCache.size,
            charCacheEntries: charCache.size,
            ssrSnapshotKB: userSnap?.stylesCss ? Math.round(userSnap.stylesCss.length / 1024) : 0,
            stats,
        });
    });

    // 冲突副本清理（问题 19）：只清理按“原名 - 冲突副本 #N - YYYYMMDD-HHmmss.jsonl”命名的副本文件，不触碰正常聊天
    router.post('/conflict-copies/cleanup', express.json({ limit: '16kb' }), async (req, res) => {
        if (!req.user) return res.status(401).json({ ok: false, error: 'Unauthorized' });
        const body = req.body || {};
        const rawDays = Number(body.olderThanDays);
        const olderThanDays = Number.isFinite(rawDays) ? Math.max(0, Math.min(3650, rawDays)) : 7;
        const cutoffMs = Date.now() - olderThanDays * 24 * 60 * 60 * 1000;
        const conflictCopyRe = / - 冲突副本 #\d+ - \d{8}-\d{6}\.jsonl$/i;
        const dirs = [req.user?.directories?.chats, req.user?.directories?.groupChats]
            .filter((d) => d && typeof d === 'string');
        const deleted = [];
        let kept = 0;
        let scanned = 0;
        for (const dir of dirs) {
            let subDirs = [];
            try { subDirs = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
            for (const ent of subDirs) {
                const dirPath = ent.isDirectory() ? path.join(dir, ent.name) : dir;
                let files = [];
                try {
                    if (ent.isDirectory()) {
                        files = (await fs.promises.readdir(dirPath, { withFileTypes: true }))
                            .filter((f) => f.isFile() && conflictCopyRe.test(f.name))
                            .map((f) => path.join(dirPath, f.name));
                    } else if (ent.isFile() && conflictCopyRe.test(ent.name)) {
                        files = [path.join(dir, ent.name)];
                    }
                } catch { continue; }
                for (const filePath of files) {
                    scanned++;
                    try {
                        const st = await fs.promises.stat(filePath);
                        if (st.mtimeMs <= cutoffMs) {
                            await fs.promises.unlink(filePath);
                            deleted.push(path.relative(dir, filePath));
                        } else {
                            kept++;
                        }
                    } catch { /* ignore */ }
                }
            }
        }
        res.json({ ok: true, olderThanDays, scanned, deletedCount: deleted.length, keptCount: kept, deleted: deleted.slice(0, 100) });
    });

    // 预览期按段取历史（只读）：返回 [start, end] 楼层的展示字段或原始对象，永不返回 header / 全量
    router.post('/chat-range', express.json({ limit: '32kb' }), async (req, res) => {
        if (!req.user) return res.status(401).json({ ok: false, error: 'Unauthorized' });
        const body = req.body || {};
        let resolved = null;
        if (body.group_id) {
            resolved = resolveSafeGroupChatFilePath(req, body.group_id);
        } else {
            resolved = resolveSafeChatFilePath(req, body.avatar_url, body.file_name);
        }
        if (!resolved) return res.status(400).json({ ok: false, error: 'Invalid chat path' });

        const start = Number(body.start);
        const end = Number(body.end);
        if (!Number.isFinite(start) || !Number.isFinite(end)) {
            return res.status(400).json({ ok: false, error: 'Invalid range' });
        }
        const slim = body.raw === true || body.raw === 1 || body.raw === '1' ? false : (body.slim !== false && body.slim !== 0 && body.slim !== '0');
        try {
            const baseInfo = await chatStore.getChatBaseHash(resolved.chatFilePath);
            if (!baseInfo?.baseHash) return res.status(404).json({ ok: false, error: 'Chat not found' });
            const range = await chatStore.readChatRange(resolved.chatFilePath, start, end, { slim });
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store, no-transform');
            res.setHeader('X-ST-NS-Chat-Base', baseInfo.baseHash);
            res.setHeader('X-ST-NS-Preview-Only', '1');
            res.setHeader('Total-Count', String(range.totalCount));
            res.setHeader('Range-Start', String(range.start));
            res.setHeader('Range-End', String(range.end));
            return res.json({
                ok: true,
                baseHash: baseInfo.baseHash,
                start: range.start,
                end: range.end,
                totalCount: range.totalCount,
                truncated: Boolean(range.truncated),
                raw: !slim,
                messages: range.messages,
            });
        } catch (err) {
            if (err && err.code === 'range_too_large') {
                return res.status(413).json({ ok: false, error: 'range_too_large', byteLen: err.byteLen });
            }
            if (err && (err.code === 'ENOENT' || err.code === 'not_a_file')) {
                return res.status(404).json({ ok: false, error: 'Chat not found' });
            }
            console.error('[st-native-smooth-server] /chat-range 失败:', err);
            return res.status(500).json({ ok: false, error: 'range_read_failed' });
        }
    });

    // 极速零解析尾楼直出接口：仅 seek 读首行 + 尾 N 行原始 Buffer 直接拼接
    router.post('/chat-tail', async (req, res) => {
        if (!req.user) return res.status(401).json({ ok: false, error: 'Unauthorized' });
        const { avatar_url, file_name, count } = req.body || {};
        const resolved = resolveSafeChatFilePath(req, avatar_url, file_name);
        if (!resolved) return res.status(400).json({ ok: false, error: 'Invalid chat path' });

        const tailCount = Math.max(1, Math.min(30, Number(count) || 6));
        try {
            const rawJsonBuf = await readChatHeadAndTailRawJson(resolved.chatFilePath, tailCount);
            if (!rawJsonBuf) {
                return res.status(404).json({ ok: false, error: 'Empty or missing chat' });
            }
            stats.chatTailHits++;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('X-ST-NS-Chat-Tail', 'ZERO-PARSE');
            res.setHeader('X-ST-NS-Preview-Only', '1');
            try {
                const baseInfo = await chatStore.getChatBaseHash(resolved.chatFilePath);
                if (baseInfo?.baseHash) res.setHeader('X-ST-NS-Chat-Base', baseInfo.baseHash);
            } catch { /* ignore */ }
            if (isLoopbackReq(req)) {
                res.setHeader('Cache-Control', 'no-store, no-transform');
                res.setHeader('Content-Length', String(rawJsonBuf.length));
            }
            return res.end(rawJsonBuf);
        } catch {
            return res.status(404).json({ ok: false, error: 'Chat not found' });
        }
    });

    const getUserLastActiveChatFile = (req) => {
        const userRoot = req.user?.directories?.root
            ? path.resolve(String(req.user.directories.root))
            : path.join(STATE_DIR, 'user-state', sanitize(String(req.user?.profile?.handle || 'default-user')) || 'default-user');
        return path.join(userRoot, '.st-ns-last-active-chat.json');
    };

    router.post('/last-active-chat', express.json({ limit: '16kb' }), (req, res) => {
        const avatar = typeof req.body?.avatar === 'string' ? req.body.avatar.trim() : '';
        const groupId = typeof req.body?.groupId === 'string' ? req.body.groupId.trim() : '';
        const file = typeof req.body?.file === 'string' ? req.body.file.trim() : '';
        if ((!avatar && !groupId) || !file) {
            return res.status(400).json({ ok: false, error: 'Missing avatar/groupId or file' });
        }
        const resolved = groupId
            ? resolveSafeGroupChatFilePath(req, file)
            : resolveSafeChatFilePath(req, avatar, file);
        if (!resolved || !fs.existsSync(resolved.chatFilePath)) {
            return res.status(404).json({ ok: false, error: 'Chat file not found' });
        }
        try {
            const targetFile = getUserLastActiveChatFile(req);
            fs.mkdirSync(path.dirname(targetFile), { recursive: true });
            const payload = groupId
                ? { isGroup: true, groupId, file, updatedAt: Date.now() }
                : { isGroup: false, avatar, file, updatedAt: Date.now() };
            fs.writeFileSync(targetFile, JSON.stringify(payload));
            return res.json({ ok: true, entry: payload });
        } catch {
            return res.status(500).json({ ok: false, error: 'Save failed' });
        }
    });

    router.get('/last-active-chat', (req, res) => {
        try {
            const targetFile = getUserLastActiveChatFile(req);
            if (!fs.existsSync(targetFile)) {
                return res.json({ ok: true, entry: null });
            }
            const parsed = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
            if (!parsed?.file || (!parsed?.avatar && !parsed?.groupId)) {
                return res.json({ ok: true, entry: null });
            }
            const resolved = parsed.groupId
                ? resolveSafeGroupChatFilePath(req, parsed.file)
                : resolveSafeChatFilePath(req, parsed.avatar, parsed.file);
            if (!resolved || !fs.existsSync(resolved.chatFilePath)) {
                return res.json({ ok: true, entry: null });
            }
            return res.json({ ok: true, entry: parsed });
        } catch {
            return res.json({ ok: true, entry: null });
        }
    });

    router.post('/css-snapshot', express.json({ limit: '1536kb' }), (req, res) => {
        const body = req.body;
        if (!body || typeof body !== 'object' || typeof body.stylesCss !== 'string') {
            return res.status(400).json({ ok: false, error: 'Invalid snapshot' });
        }
        // 防御上限：接受完整现代化界面快照（<= 1MB）
        if (body.stylesCss.length > 1024 * 1024) {
            return res.status(413).json({ ok: false, error: 'Snapshot exceeds critical CSS budget' });
        }
        const uHandle = sanitize(String(req.user?.profile?.handle || 'default-user').trim()) || 'default-user';
        const snapObj = {
            rootVarsCss: typeof body.rootVarsCss === 'string' ? body.rootVarsCss : '',
            stylesCss: body.stylesCss,
            bodyClasses: Array.isArray(body.bodyClasses) ? body.bodyClasses : [],
            updatedAt: Date.now(),
        };
        ssrSnapshotsByUser.set(uHandle, snapObj);
        renderedHtmlByUser.delete(uHandle);
        try {
            const targetPath = getUserSnapshotFilePath(uHandle);
            fs.mkdirSync(path.dirname(targetPath), { recursive: true });
            fs.writeFileSync(targetPath, JSON.stringify(snapObj), 'utf8');
        } catch { /* ignore */ }
        return res.json({ ok: true, bytes: body.stylesCss.length });
    });

    const BG_POSTER_DIR = path.join(__dirname, 'bg-posters');
    router.post('/bg-poster', express.json({ limit: '512kb' }), (req, res) => {
        const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
        const dataUrl = typeof req.body?.dataUrl === 'string' ? req.body.dataUrl : '';
        const m = dataUrl.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/i);
        if (!key || !m) {
            return res.status(400).json({ ok: false, error: 'Invalid poster payload' });
        }
        try {
            fs.mkdirSync(BG_POSTER_DIR, { recursive: true });
            const hash = crypto.createHash('sha1').update(key).digest('hex');
            const ext = m[1].toLowerCase() === 'png' ? 'png' : (m[1].toLowerCase() === 'webp' ? 'webp' : 'jpg');
            const fileName = `${hash}.${ext}`;
            fs.writeFileSync(path.join(BG_POSTER_DIR, fileName), Buffer.from(m[2], 'base64'));
            // V6：统一返回带 ?v=<updatedAt> 的短 URL，避免同一文件出现两个缓存键
            return res.json({ ok: true, posterUrl: `/api/plugins/st-native-smooth-server/bg-poster/${fileName}?v=${Date.now()}` });
        } catch {
            return res.status(500).json({ ok: false, error: 'Save poster failed' });
        }
    });

    router.get('/bg-poster/:file', (req, res) => {
        const file = String(req.params.file || '');
        if (!/^[a-f0-9]{40}\.(jpg|png|webp)$/i.test(file)) {
            return res.status(400).send('Invalid file');
        }
        const fullPath = path.join(BG_POSTER_DIR, file);
        if (!fs.existsSync(fullPath)) {
            return res.status(404).send('Not found');
        }
        if (req.query.v) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
            res.setHeader('Cache-Control', 'no-cache');
        }
        return res.sendFile(fullPath);
    });

    router.get('/font-proxy', async (req, res) => {
        const rawUrl = String(req.query.u || '');
        let parsed;
        try {
            parsed = new URL(rawUrl);
        } catch {
            return res.status(400).send('Invalid url');
        }
        if (parsed.protocol !== 'https:' || !ALLOWED_FONT_HOSTS.has(parsed.hostname)) {
            return res.status(403).send('Forbidden host');
        }

        const hash = crypto.createHash('sha1').update(parsed.href).digest('hex');
        const binPath = path.join(FONT_CACHE_DIR, `${hash}.bin`);
        const metaPath = path.join(FONT_CACHE_DIR, `${hash}.json`);

        try {
            if (fs.existsSync(binPath) && fs.existsSync(metaPath)) {
                const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
                let buf = fs.readFileSync(binPath);
                const ct = meta.contentType || 'font/woff2';
                if (ct.includes('text/css')) {
                    const cssStr = buf.toString('utf8');
                    const fixed = rewriteFontUrls(cssStr, meta.url || parsed.href);
                    if (fixed !== cssStr) {
                        buf = Buffer.from(fixed, 'utf8');
                        try { fs.writeFileSync(binPath, buf); } catch { /* ignore */ }
                    }
                }
                res.setHeader('Content-Type', ct);
                res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
                res.setHeader('X-ST-NS-Font-Cache', 'HIT');
                return res.send(buf);
            }
        } catch { /* fallback to fetch */ }

        try {
            const upstream = await fetch(parsed.href, { signal: AbortSignal.timeout(8000) });
            if (!upstream.ok) return res.status(upstream.status).send('Upstream error');
            const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
            let buf = Buffer.from(await upstream.arrayBuffer());
            if (contentType.includes('text/css')) {
                const rewritten = rewriteFontUrls(buf.toString('utf8'), parsed.href);
                buf = Buffer.from(rewritten, 'utf8');
            }
            fs.mkdirSync(FONT_CACHE_DIR, { recursive: true });
            fs.writeFileSync(binPath, buf);
            fs.writeFileSync(metaPath, JSON.stringify({ url: parsed.href, contentType }));
            res.setHeader('Content-Type', contentType);
            res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
            res.setHeader('X-ST-NS-Font-Cache', 'MISS');
            return res.send(buf);
        } catch (err) {
            return res.status(502).send(err?.message || 'Fetch error');
        }
    });

const { once } = require('node:events');

const SMB_VIDEO_MIME = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
};
const SMB_READ_CHUNK_SIZE = 0x00010000; // 64KB
const smbSessions = new Map();
let SMB2Client = null;
let SMB2File = null;
let SMB2PacketType = null;
try {
    const pkg = require(path.join(__dirname, 'node_modules', '@awo00', 'smb2'));
    SMB2Client = pkg.Client || pkg.default?.Client || null;
    const fl = require(path.join(__dirname, 'node_modules', '@awo00', 'smb2', 'dist', 'client', 'File'));
    SMB2File = fl.default || fl;
    const pt = require(path.join(__dirname, 'node_modules', '@awo00', 'smb2', 'dist', 'protocol', 'smb2', 'PacketType'));
    SMB2PacketType = pt.default || pt;
} catch {
    SMB2Client = null;
    SMB2File = null;
    SMB2PacketType = null;
}

function parseSmbInput(rawUrl, port = '', username = '', password = '', domain = '') {
    let input = String(rawUrl || '').trim();
    if (!input) return null;

    if (input.startsWith('\\\\')) {
        input = 'smb://' + input.slice(2).replace(/\\/g, '/');
    } else if (!/^smb:\/\//i.test(input)) {
        input = 'smb://' + input.replace(/\\/g, '/');
    }

    let parsed;
    try {
        parsed = new URL(input);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'smb:' || !parsed.hostname) return null;

    const segments = parsed.pathname
        .split('/')
        .map((s) => decodeURIComponent(s).trim())
        .filter(Boolean);
    if (segments.length === 0) return null;

    for (const seg of segments) {
        if (seg === '.' || seg === '..') return null;
    }

    const shareName = segments[0];
    const subPath = segments.length > 1 ? '/' + segments.slice(1).join('/') : '/';
    const urlUser = parsed.username ? decodeURIComponent(parsed.username) : '';
    const urlPass = parsed.password ? decodeURIComponent(parsed.password) : '';

    return {
        host: parsed.hostname,
        port: Number(port) || Number(parsed.port) || 445,
        shareName,
        subPath,
        username: String(username || urlUser || 'Guest'),
        password: String(password || urlPass || ''),
        domain: String(domain || ''),
    };
}

async function openSmbTree(cfg) {
    if (!SMB2Client) {
        throw new Error('服务端缺少 @awo00/smb2 依赖');
    }
    const client = new SMB2Client(cfg.host, {
        port: cfg.port,
        connectTimeout: 10000,
        requestTimeout: 25000,
    });
    const session = await client.authenticate({
        domain: cfg.domain,
        username: cfg.username,
        password: cfg.password,
    });
    try { client.socket?.setNoDelay?.(true); } catch { /* ignore */ }
    const tree = await session.connectTree(cfg.shareName);
    return { client, session, tree };
}

const scanProgressMap = new Map();

function updateScanProgress(scanId, patch) {
    if (!scanId) return;
    const prev = scanProgressMap.get(scanId) || { dirsScanned: 0, videosFound: 0, currentDir: '', done: false };
    const next = { ...prev, ...patch, updatedAt: Date.now() };
    scanProgressMap.set(scanId, next);
    if (next.done) {
        setTimeout(() => {
            if (scanProgressMap.get(scanId) === next) scanProgressMap.delete(scanId);
        }, 30000);
    }
}

async function scanSmbVideos(cfg, recursive = true, scanId = '') {
    const { client, tree } = await openSmbTree(cfg);
    const videos = [];
    const queue = [cfg.subPath || '/'];
    const visited = new Set();
    const maxDirs = recursive ? 200 : 1;
    const maxVideos = 1500;

    try {
        while (queue.length > 0 && visited.size < maxDirs && videos.length < maxVideos) {
            const cur = queue.shift();
            if (visited.has(cur)) continue;
            visited.add(cur);
            updateScanProgress(scanId, { dirsScanned: visited.size, videosFound: videos.length, currentDir: cur });

            let entries;
            try {
                entries = await tree.readDirectory(cur);
            } catch (err) {
                if (cur === (cfg.subPath || '/')) throw err;
                continue;
            }

            for (const item of entries || []) {
                const rawName = String(item?.filename || '').replace(/^\.\//, '');
                if (!rawName || rawName === '.' || rawName === '..') continue;
                const name = path.posix.basename(rawName);
                const relPath = cur === '/' ? `/${name}` : `${cur}/${name}`;
                if (item.type === 'Directory') {
                    if (recursive && !visited.has(relPath) && visited.size + queue.length < maxDirs) {
                        queue.push(relPath);
                    }
                    continue;
                }
                const ext = path.extname(name).toLowerCase();
                if (!SMB_VIDEO_MIME[ext]) continue;
                videos.push({
                    path: relPath,
                    name,
                    size: Number(item.fileSize) || 0,
                    ext,
                });
                if (videos.length >= maxVideos) break;
            }
            updateScanProgress(scanId, { dirsScanned: visited.size, videosFound: videos.length, currentDir: cur });
        }
    } finally {
        try { await client.close(); } catch { /* ignore */ }
    }

    videos.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
    return videos;
}

    router.get('/scan-progress', (req, res) => {
        const id = String(req.query.id || '').trim();
        const prog = id ? scanProgressMap.get(id) : null;
        return res.json({ ok: true, progress: prog || null });
    });

    router.post('/smb-scan', express.json({ limit: '64kb' }), async (req, res) => {
        const { smbUrl, port, username, password, domain, recursive, scanId } = req.body || {};
        const cfg = parseSmbInput(smbUrl, port, username, password, domain);
        if (!cfg) {
            return res.status(400).json({ ok: false, error: 'SMB 共享链接格式无效（示例：192.168.1.100/share 或 smb://192.168.1.100:445/share）' });
        }

        const sid = typeof scanId === 'string' ? scanId.trim() : '';
        try {
            updateScanProgress(sid, { dirsScanned: 0, videosFound: 0, currentDir: cfg.subPath || '/', done: false });
            const videos = await scanSmbVideos(cfg, recursive !== false, sid);
            updateScanProgress(sid, { videosFound: videos.length, done: true });
            const sessionId = crypto.createHash('sha1')
                .update(`${cfg.host}:${cfg.port}|${cfg.shareName}|${cfg.subPath}|${cfg.username}|${cfg.password}|${cfg.domain}|${recursive !== false}`)
                .digest('hex')
                .slice(0, 16);

            if (smbSessions.size >= 20 && !smbSessions.has(sessionId)) {
                const oldestKey = smbSessions.keys().next().value;
                smbSessions.delete(oldestKey);
            }
            smbSessions.set(sessionId, {
                cfg,
                allowedPaths: new Set(videos.map((v) => v.path)),
                updatedAt: Date.now(),
            });

            return res.json({
                ok: true,
                sessionId,
                total: videos.length,
                videos,
            });
        } catch (err) {
            updateScanProgress(sid, { done: true, error: err?.message || 'failed' });
            return res.status(502).json({
                ok: false,
                error: err?.message || err?.code || '连接 SMB 共享文件夹失败',
            });
        }
    });

    router.post('/smb-browse', express.json({ limit: '64kb' }), async (req, res) => {
        const { smbUrl, port, username, password, domain, subPath } = req.body || {};
        const cfg = parseSmbInput(smbUrl, port, username, password, domain);
        if (!cfg) {
            return res.status(400).json({ ok: false, error: 'SMB 共享链接格式无效' });
        }
        const targetSub = typeof subPath === 'string' && subPath.trim()
            ? '/' + subPath.trim().replace(/^\/+|\/+$/g, '')
            : (cfg.subPath || '/');
        if (targetSub.includes('..')) {
            return res.status(400).json({ ok: false, error: '非法路径' });
        }

        let client = null;
        try {
            const conn = await openSmbTree(cfg);
            client = conn.client;
            const entries = await conn.tree.readDirectory(targetSub);
            const dirs = [];
            const videos = [];
            for (const item of entries || []) {
                const rawName = String(item?.filename || '').replace(/^\.\//, '');
                if (!rawName || rawName === '.' || rawName === '..') continue;
                const name = path.posix.basename(rawName);
                const full = targetSub === '/' ? `/${name}` : `${targetSub}/${name}`;
                if (item.type === 'Directory') {
                    dirs.push({ name, subPath: full });
                } else {
                    const ext = path.extname(name).toLowerCase();
                    if (SMB_VIDEO_MIME[ext]) {
                        videos.push({ name, path: full, size: Number(item.fileSize) || 0, ext });
                    }
                }
            }
            dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
            videos.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
            const parentSub = targetSub === '/' ? null : (path.posix.dirname(targetSub) || '/');
            return res.json({
                ok: true,
                shareUrl: `${cfg.host}/${cfg.shareName}${targetSub === '/' ? '' : targetSub}`,
                subPath: targetSub,
                parentSub,
                dirs,
                videos: videos.slice(0, 300),
                videoCount: videos.length,
            });
        } catch (err) {
            return res.status(502).json({ ok: false, error: err?.message || err?.code || '浏览 SMB 目录失败' });
            } finally {
            if (client) {
                try { await client.close(); } catch { /* ignore */ }
            }
        }
    });

    const smbIndexCache = new Map();
    const SMB_INDEX_TTL_MS = 60 * 1000;

    function registerSmbSession(cfg, paths) {
        const sid = crypto.createHash('sha1')
            .update(`${cfg.host}:${cfg.port}|${cfg.shareName}|${cfg.subPath}|${cfg.username}|${cfg.password}|${cfg.domain}|resolve`)
            .digest('hex')
            .slice(0, 16);
        let session = smbSessions.get(sid);
        if (!session) {
            if (smbSessions.size >= 24) {
                const oldestKey = smbSessions.keys().next().value;
                smbSessions.delete(oldestKey);
            }
            session = { cfg, allowedPaths: new Set(), updatedAt: Date.now() };
            smbSessions.set(sid, session);
        }
        session.cfg = cfg;
        session.updatedAt = Date.now();
        for (const p of paths) {
            if (p) session.allowedPaths.add(p);
        }
        return sid;
    }

    async function getOrBuildSmbIndex(cfg) {
        const key = `${cfg.host}:${cfg.port}|${cfg.shareName}|${cfg.subPath}|${cfg.username}|${cfg.password}|${cfg.domain}`;
        const cached = smbIndexCache.get(key);
        if (cached && (Date.now() - cached.at) < SMB_INDEX_TTL_MS) {
            return cached;
        }
        const videos = await scanSmbVideos(cfg, true);
        const byPath = new Map();
        const byFolderAndName = new Map();
        const folderNames = new Set();
        for (const v of videos) {
            byPath.set(v.path, v);
            const dir = path.posix.dirname(v.path);
            const folderName = dir === '/' ? '' : path.posix.basename(dir);
            if (folderName) folderNames.add(folderName);
            const fnKey = `${folderName}/${v.name}`;
            if (!byFolderAndName.has(fnKey)) byFolderAndName.set(fnKey, v);
        }
        const entry = { at: Date.now(), videos, byPath, byFolderAndName, folderNames };
        if (smbIndexCache.size >= 10) {
            smbIndexCache.delete(smbIndexCache.keys().next().value);
        }
        smbIndexCache.set(key, entry);
        return entry;
    }

    router.post('/smb-resolve', express.json({ limit: '64kb' }), async (req, res) => {
        const { primary, fallback, skipPrimaryCred } = req.body || {};
        let primaryCredFailed = false;
        let primaryFolderMissing = false;

        // 1. 第一级匹配：根据记录的 IP/端口/账号密码直连匹配路径
        if (!skipPrimaryCred && primary?.smbUrl && primary?.path) {
            const pCfg = parseSmbInput(primary.smbUrl, primary.port, primary.username, primary.password, primary.domain);
            if (pCfg) {
                let client = null;
                try {
                    const conn = await openSmbTree(pCfg);
                    client = conn.client;
                    const exists = await conn.tree.exists(primary.path);
                    if (exists) {
                        const sid = registerSmbSession(pCfg, [primary.path]);
                        return res.json({ ok: true, matchedBy: 'primary', sessionId: sid, path: primary.path });
                    }
                    const dir = path.posix.dirname(primary.path);
                    if (dir && dir !== '/') {
                        try {
                            const dirExists = await conn.tree.exists(dir);
                            if (!dirExists) primaryFolderMissing = true;
                        } catch { primaryFolderMissing = true; }
                    }
                } catch {
                    primaryCredFailed = true;
                } finally {
                    if (client) {
                        try { await client.close(); } catch { /* ignore */ }
                    }
                }
            } else {
                primaryCredFailed = true;
            }
        }

        // 2. 第二级匹配：使用当前已连接的局域网配置查找同名文件夹及同名视频
        if (fallback?.smbUrl && primary?.name) {
            const fCfg = parseSmbInput(fallback.smbUrl, fallback.port, fallback.username, fallback.password, fallback.domain);
            if (fCfg) {
                try {
                    const idx = await getOrBuildSmbIndex(fCfg);
                    let matched = primary.path ? idx.byPath.get(primary.path) : null;
                    if (!matched && primary.folderName) {
                        matched = idx.byFolderAndName.get(`${primary.folderName}/${primary.name}`) || null;
                    }
                    if (!matched && !primary.folderName) {
                        matched = idx.byFolderAndName.get(`/${primary.name}`) || null;
                    }
                    if (matched) {
                        const sid = registerSmbSession(fCfg, [matched.path]);
                        return res.json({
                            ok: true,
                            matchedBy: 'fallback_folder',
                            sessionId: sid,
                            path: matched.path,
                            primaryCredFailed,
                        });
                    }
                    const fallbackFolderMissing = Boolean(primary.folderName && !idx.folderNames.has(primary.folderName));
                    return res.json({
                        ok: false,
                        primaryCredFailed,
                        primaryFolderMissing,
                        fallbackFolderMissing,
                        error: '同名文件夹内未找到该视频',
                    });
                } catch (err) {
                    return res.status(502).json({
                        ok: false,
                        primaryCredFailed,
                        fallbackCredFailed: true,
                        error: err?.message || '当前局域网连接失败',
                    });
                }
            }
        }

        return res.json({
            ok: false,
            primaryCredFailed,
            primaryFolderMissing,
            error: '无法匹配局域网视频',
        });
    });

    router.post('/local-check', express.json({ limit: '32kb' }), async (req, res) => {
        const rawPath = String(req.body?.filePath || '').trim();
        if (!rawPath) return res.status(400).json({ ok: false, error: 'Missing path' });
        const dir = resolveSafeLocalDir(path.dirname(rawPath));
        if (!dir) return res.json({ ok: false, missing: true });
        const fullPath = path.join(dir, path.basename(rawPath));
        try {
            const st = await fs.promises.stat(fullPath);
            if (!st.isFile()) return res.json({ ok: false, missing: true });
            const sid = crypto.createHash('sha1').update(`check|${dir}`).digest('hex').slice(0, 16);
            let session = localSessions.get(sid);
            if (!session) {
                if (localSessions.size >= 24) {
                    localSessions.delete(localSessions.keys().next().value);
                }
                session = { dir, allowedPaths: new Set(), updatedAt: Date.now() };
                localSessions.set(sid, session);
            }
            session.allowedPaths.add(fullPath);
            return res.json({ ok: true, sessionId: sid, path: fullPath });
        } catch {
            return res.json({ ok: false, missing: true });
        }
    });

    const SMB_CACHE_DIR = path.join(__dirname, 'smb-cache');
    const SMB_CACHE_CFG_FILE = path.join(__dirname, 'smb-cache-config.json');
    let smbCacheMaxBytes = 1024 * 1024 * 1024;
    let videoMaxKBps = 1536;
    let videoGenMaxKBps = 512;
    let pausePrefetchDuringGen = true;
    try {
        if (fs.existsSync(SMB_CACHE_CFG_FILE)) {
            const rawCfg = JSON.parse(fs.readFileSync(SMB_CACHE_CFG_FILE, 'utf8'));
            const mb = Number(rawCfg?.maxMB);
            if (Number.isFinite(mb) && mb >= 100) {
                smbCacheMaxBytes = Math.round(mb) * 1024 * 1024;
            }
            if (Number.isFinite(Number(rawCfg?.videoMaxKBps)) && Number(rawCfg.videoMaxKBps) >= 0) {
                videoMaxKBps = Math.round(Number(rawCfg.videoMaxKBps));
            }
            if (Number.isFinite(Number(rawCfg?.videoGenMaxKBps)) && Number(rawCfg.videoGenMaxKBps) >= 0) {
                videoGenMaxKBps = Math.round(Number(rawCfg.videoGenMaxKBps));
            }
            if (typeof rawCfg?.pausePrefetchDuringGen === 'boolean') {
                pausePrefetchDuringGen = rawCfg.pausePrefetchDuringGen;
            }
        }
    } catch { /* ignore */ }

    const { Transform } = require('stream');
    function isAiGenerating() {
        return Number(streamResumeCtrl?.getStats?.().activeGenJobs || 0) > 0;
    }
    function getEffectiveVideoBytesPerSec() {
        const kbps = (pausePrefetchDuringGen && isAiGenerating()) ? videoGenMaxKBps : videoMaxKBps;
        return kbps > 0 ? kbps * 1024 : 0;
    }
    async function throttleChunkWait(byteLen, state, isAbortedFn, isCurrent = false) {
        if (byteLen <= 0) return;
        // 当前正在切换/播放的视频，在非 AI 生成期间不限速，跑满带宽快速缓存完
        if (isCurrent && !(pausePrefetchDuringGen && isAiGenerating())) return;
        const limitBps = getEffectiveVideoBytesPerSec();
        if (limitBps <= 0) return;
        const now = Date.now();
        if (!state.windowStart) {
            state.windowStart = now;
            state.windowBytes = 0;
        }
        state.windowBytes += byteLen;
        const expectedMs = (state.windowBytes / limitBps) * 1000;
        const elapsedMs = now - state.windowStart;
        if (expectedMs > elapsedMs + 8) {
            const waitMs = Math.min(2000, Math.round(expectedMs - elapsedMs));
            await new Promise((r) => setTimeout(r, waitMs));
        }
        if (Date.now() - state.windowStart >= 2000) {
            state.windowStart = Date.now();
            state.windowBytes = 0;
        }
        if (isAbortedFn?.()) return;
    }
    function createVideoThrottleTransform() {
        const state = { windowStart: 0, windowBytes: 0 };
        let destroyed = false;
        const tf = new Transform({
            transform(chunk, _enc, cb) {
                if (destroyed) return cb();
                const limitBps = getEffectiveVideoBytesPerSec();
                if (limitBps <= 0 || !chunk?.length) {
                    return cb(null, chunk);
                }
                const now = Date.now();
                if (!state.windowStart || now - state.windowStart >= 2000) {
                    state.windowStart = now;
                    state.windowBytes = 0;
                }
                state.windowBytes += chunk.length;
                const expectedMs = (state.windowBytes / limitBps) * 1000;
                const elapsedMs = now - state.windowStart;
                const waitMs = expectedMs > elapsedMs + 8 ? Math.min(2000, Math.round(expectedMs - elapsedMs)) : 0;
                if (waitMs <= 0) {
                    return cb(null, chunk);
                }
                setTimeout(() => {
                    if (!destroyed) cb(null, chunk);
                }, waitMs);
            },
        });
        tf.on('close', () => { destroyed = true; });
        return tf;
    }
    const SMB_PIPELINE_CONCURRENCY = 8;
    const smbPrefetchInFlight = new Map();
    const smbActiveDownloads = new Map();
    const smbPrefetchQueue = [];
    let smbPrefetchQueueRunning = false;

    function readSmbChunk(tree, fileId, offset, len) {
        const lengthBuffer = Buffer.alloc(4);
        lengthBuffer.writeInt32LE(len, 0);
        const offsetBuffer = Buffer.alloc(8);
        offsetBuffer.writeBigUInt64LE(BigInt(offset));
        return tree.request(
            { type: SMB2PacketType.Read },
            { fileId, length: lengthBuffer, offset: offsetBuffer },
        );
    }

    async function readSmbRangePipelined(tree, fileId, startOffset, endOffset, isClosedFn, onChunk) {
        let nextOffset = startOffset;
        while (!isClosedFn() && nextOffset <= endOffset) {
            const batch = [];
            for (let i = 0; i < SMB_PIPELINE_CONCURRENCY && nextOffset <= endOffset; i++) {
                const len = Math.min(SMB_READ_CHUNK_SIZE, endOffset - nextOffset + 1);
                const curOff = nextOffset;
                nextOffset += len;
                batch.push(readSmbChunk(tree, fileId, curOff, len));
            }
            const responses = await Promise.all(batch);
            for (const response of responses) {
                if (isClosedFn()) return;
                const buf = response?.body?.buffer;
                if (!buf || buf.length === 0) return;
                await onChunk(buf);
            }
        }
    }

    function getSmbCachePath(cfg, relPath, ext) {
        const key = crypto.createHash('sha1')
            .update(`${cfg.host}:${cfg.port}|${cfg.shareName}|${relPath}`)
            .digest('hex');
        return path.join(SMB_CACHE_DIR, `${key}${ext || '.mp4'}`);
    }

    async function getSmbCacheStats() {
        let usedBytes = 0;
        let fileCount = 0;
        try {
            const files = await fs.promises.readdir(SMB_CACHE_DIR);
            for (const name of files) {
                if (name.includes('.tmp') || name.endsWith('.json')) continue;
                try {
                    const st = await fs.promises.stat(path.join(SMB_CACHE_DIR, name));
                    if (st.isFile()) {
                        usedBytes += st.size;
                        fileCount++;
                    }
                } catch { /* ignore */ }
            }
        } catch { /* ignore */ }
        return {
            maxMB: Math.round(smbCacheMaxBytes / (1024 * 1024)),
            usedBytes,
            fileCount,
        };
    }

    let protectedPartialDest = '';

    function getPartialFilePath(dest) {
        return `${dest}.part`;
    }

    function getPartialMetaPath(dest) {
        return `${dest}.part.meta.json`;
    }

    function getPartialCacheInfo(dest) {
        const partPath = getPartialFilePath(dest);
        const metaPath = getPartialMetaPath(dest);
        try {
            if (!fs.existsSync(partPath) || !fs.existsSync(metaPath)) return null;
            const st = fs.statSync(partPath);
            if (!st.isFile() || st.size <= 0) return null;
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            const totalSize = Number(meta?.totalSize) || 0;
            if (totalSize <= 0) return null;
            const prefixBytes = Math.min(st.size, Number(meta?.prefixBytes) || st.size, totalSize);
            if (prefixBytes <= 0) return null;
            return { partPath, metaPath, totalSize, prefixBytes };
        } catch {
            return null;
        }
    }

    function removePartialCache(dest) {
        try { if (fs.existsSync(getPartialFilePath(dest))) fs.unlinkSync(getPartialFilePath(dest)); } catch { /* ignore */ }
        try { if (fs.existsSync(getPartialMetaPath(dest))) fs.unlinkSync(getPartialMetaPath(dest)); } catch { /* ignore */ }
    }

    async function servePartialFileWithRange(req, res, partInfo, mime) {
        const rangeHeader = String(req.headers.range || '');
        const rangeMatch = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader);
        if (!rangeMatch) return false;
        const start = Number(rangeMatch[1]) || 0;
        if (start >= partInfo.prefixBytes) return false;
        const reqEnd = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), partInfo.totalSize - 1) : (partInfo.totalSize - 1);
        const end = Math.min(reqEnd, partInfo.prefixBytes - 1);
        if (start > end || start >= partInfo.totalSize) {
            res.setHeader('Content-Range', `bytes */${partInfo.totalSize}`);
            res.status(416).end();
            return true;
        }
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${partInfo.totalSize}`);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Length', String(end - start + 1));
        res.setHeader('Content-Type', mime);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-ST-NS-SMB-Cache', 'PARTIAL-HIT');
        const rs = fs.createReadStream(partInfo.partPath, { start, end, highWaterMark: 256 * 1024 });
        rs.on('error', () => { if (!res.writableEnded) res.end(); });
        res.on('close', () => rs.destroy());
        rs.pipe(res);
        return true;
    }

    async function pruneSmbCache(reserveBytes = 0, extraKeepPaths = []) {
        try {
            const files = await fs.promises.readdir(SMB_CACHE_DIR);
            const entries = [];
            const now = Date.now();
            const keepSet = new Set(extraKeepPaths.filter(Boolean));
            if (protectedPartialDest) keepSet.add(protectedPartialDest);
            let totalBytes = 0;
            for (const name of files) {
                const fp = path.join(SMB_CACHE_DIR, name);
                try {
                    const st = await fs.promises.stat(fp);
                    if (name.includes('.tmp')) {
                        // 清理超过 10 分钟未更新的残留 .tmp 僵尸文件
                        if (st.isFile() && (now - st.mtimeMs > 10 * 60 * 1000)) {
                            await fs.promises.unlink(fp).catch(() => {});
                        }
                        continue;
                    }
                    if (name.endsWith('.json')) continue;
                    if (st.isFile()) {
                        entries.push({ fp, size: st.size, mtimeMs: st.mtimeMs });
                        totalBytes += st.size;
                    }
                } catch { /* ignore */ }
            }
            const limitBytes = Math.max(0, smbCacheMaxBytes - Math.max(0, Number(reserveBytes) || 0));
            if (totalBytes <= limitBytes) return;
            // 超出缓存文件夹大小上限时，按最早缓存时间从旧到新删除（保留当前正在使用的保护文件）
            entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
            for (const d of entries) {
                if (totalBytes <= limitBytes) break;
                if (keepSet.has(d.fp)) continue;
                try {
                    await fs.promises.unlink(d.fp);
                    if (d.fp.endsWith('.part')) {
                        await fs.promises.unlink(`${d.fp}.meta.json`).catch(() => {});
                    }
                    totalBytes -= d.size;
                } catch { /* ignore */ }
            }
        } catch { /* ignore */ }
    }

    async function serveLocalFileWithRange(req, res, fullPath, mime, cacheTag = '') {
        const st = await fs.promises.stat(fullPath);
        if (!st.isFile()) return res.status(404).send('Not a file');
        const totalSize = st.size;
        const rangeHeader = String(req.headers.range || '');
        const rangeMatch = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader);
        if (cacheTag) res.setHeader('X-ST-NS-SMB-Cache', cacheTag);

        if (rangeMatch && totalSize > 0) {
            const start = Number(rangeMatch[1]) || 0;
            const end = rangeMatch[2] ? Math.min(Number(rangeMatch[2]), totalSize - 1) : (totalSize - 1);
            if (start >= totalSize || start > end) {
                res.setHeader('Content-Range', `bytes */${totalSize}`);
                return res.status(416).end();
            }
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
            res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Content-Length', String(end - start + 1));
            res.setHeader('Content-Type', mime);
            res.setHeader('Cache-Control', 'no-store');
            const rs = fs.createReadStream(fullPath, { start, end, highWaterMark: 256 * 1024 });
            rs.on('error', () => { if (!res.writableEnded) res.end(); });
            res.on('close', () => rs.destroy());
            return rs.pipe(res);
        }

        res.status(200);
        res.setHeader('Content-Length', String(totalSize));
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', mime);
        res.setHeader('Cache-Control', 'no-store');
        const rs = fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 });
        rs.on('error', () => { if (!res.writableEnded) res.end(); });
        res.on('close', () => rs.destroy());
        return rs.pipe(res);
    }

    async function serveGrowingFileWithRange(req, res, dlState, mime) {
        // 等待获取到总大小（open 完成）
        while (!dlState.done && !dlState.error && dlState.totalSize <= 0) {
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 150);
                dlState.listeners.add(() => { clearTimeout(timer); resolve(); });
            });
        }
        if (dlState.error && dlState.downloadedBytes <= 0) {
            throw new Error('Active download failed');
        }
        if (dlState.done) {
            if (fs.existsSync(dlState.dest)) {
                return await serveLocalFileWithRange(req, res, dlState.dest, mime, 'HIT');
            }
            const partInfo = getPartialCacheInfo(dlState.dest);
            if (partInfo) {
                return await servePartialFileWithRange(req, res, partInfo, mime);
            }
        }
        const totalSize = dlState.totalSize;
        const rangeHeader = String(req.headers.range || '');
        const rangeMatch = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader);
        let start = 0;
        let end = totalSize > 0 ? totalSize - 1 : 0;
        if (rangeMatch && totalSize > 0) {
            start = Number(rangeMatch[1]) || 0;
            if (rangeMatch[2]) end = Math.min(Number(rangeMatch[2]), totalSize - 1);
            if (start >= totalSize || start > end) {
                res.setHeader('Content-Range', `bytes */${totalSize}`);
                res.status(416).end();
                return true;
            }
            // 若浏览器请求超出当前下载进度或超出大文件前缀缓存目标，直接回退直读 Range，避免阻塞
            if (dlState.partialTarget > 0 && start >= dlState.partialTarget) {
                return false;
            }
            if (!dlState.done && start > dlState.downloadedBytes + 512 * 1024) {
                return false;
            }
            res.status(206);
            res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
        } else {
            res.status(200);
        }
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Length', String(end - start + 1));
        res.setHeader('Content-Type', mime);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-ST-NS-SMB-Cache', 'STREAMING');

        let closed = false;
        let wakeWaiter = null;
        const onAbort = () => {
            closed = true;
            if (wakeWaiter) {
                try { wakeWaiter(); } catch { /* ignore */ }
            }
        };
        res.on('close', onAbort);
        req.on('aborted', onAbort);

        let cursor = start;
        let fh = null;
        try {
            const readPath = dlState.done && fs.existsSync(dlState.dest) ? dlState.dest : dlState.tmpPath;
            fh = await fs.promises.open(readPath, 'r');
            const chunkBuf = Buffer.allocUnsafe(256 * 1024);
            while (!closed && cursor <= end) {
                let avail = dlState.done ? (end + 1) : 0;
                if (!dlState.done) {
                    try {
                        const st = await fh.stat();
                        avail = Math.min(dlState.downloadedBytes, st.size);
                    } catch {
                        avail = 0;
                    }
                }
                if (cursor < avail) {
                    const toRead = Math.min(chunkBuf.length, avail - cursor, end - cursor + 1);
                    const { bytesRead } = await fh.read(chunkBuf, 0, toRead, cursor);
                    if (bytesRead > 0) {
                        const slice = chunkBuf.subarray(0, bytesRead);
                        cursor += bytesRead;
                        if (!res.write(slice)) {
                            await new Promise((resolve) => {
                                if (closed || res.destroyed || res.writableEnded) return resolve();
                                const done = () => {
                                    res.off('drain', done);
                                    res.off('close', done);
                                    req.off('aborted', done);
                                    resolve();
                                };
                                res.once('drain', done);
                                res.once('close', done);
                                req.once('aborted', done);
                            });
                        }
                        continue;
                    }
                }
                if (dlState.done || dlState.error || closed) break;
                await new Promise((resolve) => {
                    let settled = false;
                    const finish = () => {
                        if (settled) return;
                        settled = true;
                        clearTimeout(timer);
                        dlState.listeners.delete(finish);
                        if (wakeWaiter === finish) wakeWaiter = null;
                        resolve();
                    };
                    const timer = setTimeout(finish, 120);
                    wakeWaiter = finish;
                    dlState.listeners.add(finish);
                });
            }
        } finally {
            res.off('close', onAbort);
            req.off('aborted', onAbort);
            if (fh) {
                try { await fh.close(); } catch { /* ignore */ }
            }
        }
        if (!closed && !res.writableEnded) {
            res.end();
        }
        return true;
    }

    function ensureSmbCached(cfg, relPath, ext, isCurrent = false, userHandle = '') {
        const dest = getSmbCachePath(cfg, relPath, ext);
        if (fs.existsSync(dest)) return Promise.resolve('cached');
        const maxPrefixBytes = Math.max(32 * 1024 * 1024, Math.floor(smbCacheMaxBytes * 0.9));
        const existingPart = getPartialCacheInfo(dest);
        if (existingPart && existingPart.prefixBytes >= Math.min(existingPart.totalSize, maxPrefixBytes) - 64 * 1024) {
            protectedPartialDest = existingPart.partPath;
            return Promise.resolve('partial');
        }
        if (smbPrefetchInFlight.has(dest)) return smbPrefetchInFlight.get(dest);

        const tmpPath = `${dest}.${Date.now()}.tmp`;
        const dlState = {
            tmpPath,
            dest,
            userHandle: String(userHandle || ''),
            downloadedBytes: 0,
            totalSize: 0,
            startedAt: Date.now(),
            speedBps: 0,
            done: false,
            error: false,
            listeners: new Set(),
            notify() {
                for (const cb of Array.from(this.listeners)) {
                    try { cb(); } catch { /* ignore */ }
                }
            },
        };
        smbActiveDownloads.set(dest, dlState);

        const job = (async () => {
            let client = null;
            let file = null;
            let ws = null;
            try {
                await fs.promises.mkdir(SMB_CACHE_DIR, { recursive: true });
                const conn = await openSmbTree(cfg);
                client = conn.client;
                const tree = conn.tree;
                file = new SMB2File(tree);
                tree.registerFile(file);
                await file.open(relPath);
                const totalSize = Number(file.fileSize) || 0;
                if (totalSize <= 0) {
                    dlState.error = true;
                    dlState.notify();
                    return 'failed';
                }
                const isPartialMode = totalSize > maxPrefixBytes;
                const targetLimit = isPartialMode ? maxPrefixBytes : totalSize;
                dlState.totalSize = totalSize;
                dlState.partialTarget = isPartialMode ? targetLimit : 0;
                dlState.notify();
                await pruneSmbCache(Math.min(targetLimit, smbCacheMaxBytes));

                ws = fs.createWriteStream(tmpPath);
                ws.on('error', () => {});
                let reachedPartialLimit = false;
                await readSmbRangePipelined(
                    tree,
                    file._id,
                    0,
                    targetLimit - 1,
                    () => Boolean(dlState.aborted || reachedPartialLimit || !ws || ws.destroyed),
                    async (buf) => {
                        if (dlState.aborted || reachedPartialLimit || !ws || ws.destroyed || ws.writableEnded) return;
                        let writeBuf = buf;
                        if (isPartialMode && dlState.downloadedBytes + writeBuf.length >= targetLimit) {
                            const remain = Math.max(0, targetLimit - dlState.downloadedBytes);
                            writeBuf = writeBuf.subarray(0, remain);
                            reachedPartialLimit = true;
                        }
                        if (writeBuf.length > 0) {
                            if (!ws.write(writeBuf)) {
                                await new Promise((resolve) => {
                                    if (!ws || ws.destroyed || dlState.aborted) return resolve();
                                    ws.once('drain', resolve);
                                    ws.once('close', resolve);
                                });
                            }
                            dlState.downloadedBytes += writeBuf.length;
                            const elapsedSec = Math.max(0.25, (Date.now() - dlState.startedAt) / 1000);
                            dlState.speedBps = dlState.downloadedBytes / elapsedSec;
                            dlState.notify();
                        }
                    },
                );
                if (dlState.aborted) {
                    try { ws.destroy(); } catch { /* ignore */ }
                    ws = null;
                    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
                    return 'aborted';
                }
                await new Promise((resolve, reject) => {
                    ws.on('error', reject);
                    ws.end(resolve);
                });
                ws = null;
                if (isPartialMode) {
                    const partPath = getPartialFilePath(dest);
                    await fs.promises.rename(tmpPath, partPath);
                    const st = await fs.promises.stat(partPath);
                    await fs.promises.writeFile(getPartialMetaPath(dest), JSON.stringify({ totalSize, prefixBytes: st.size }), 'utf8');
                    protectedPartialDest = partPath;
                    dlState.done = true;
                    dlState.partial = true;
                    dlState.notify();
                    await pruneSmbCache(0, [partPath]);
                    return 'partial';
                }
                removePartialCache(dest);
                await fs.promises.rename(tmpPath, dest);
                dlState.done = true;
                dlState.notify();
                await pruneSmbCache(0, [dest]);
                return 'downloaded';
            } catch {
                dlState.error = true;
                dlState.notify();
                try { if (ws) ws.destroy(); } catch { /* ignore */ }
                try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
                return 'failed';
            } finally {
                if (file) try { await file.close(); } catch { /* ignore */ }
                if (client) try { await client.close(); } catch { /* ignore */ }
                smbPrefetchInFlight.delete(dest);
                if (smbActiveDownloads.get(dest) === dlState) {
                    setTimeout(() => {
                        if (smbActiveDownloads.get(dest) === dlState) {
                            smbActiveDownloads.delete(dest);
                        }
                    }, 5000);
                }
            }
        })();

        smbPrefetchInFlight.set(dest, job);
        return job;
    }

    async function drainPrefetchQueue() {
        if (smbPrefetchQueueRunning) return;
        smbPrefetchQueueRunning = true;
        try {
            while (smbPrefetchQueue.length > 0) {
                if (activeDirectStreams > 0 || (pausePrefetchDuringGen && isAiGenerating())) {
                    await new Promise((r) => setTimeout(r, 1000));
                    continue;
                }
                const task = smbPrefetchQueue.shift();
                if (!task) continue;
                try {
                    await ensureSmbCached(task.cfg, task.relPath, task.ext);
                } catch { /* ignore */ }
            }
        } finally {
            smbPrefetchQueueRunning = false;
        }
    }

    router.post('/smb-prefetch', express.json({ limit: '32kb' }), (req, res) => {
        const sid = String(req.body?.sid || '').trim();
        const relPath = String(req.body?.p || '').trim();
        const priority = String(req.body?.priority || 'normal');
        const session = smbSessions.get(sid);
        if (!session) return res.status(404).json({ ok: false, error: 'Session expired' });
        if (!relPath || relPath.includes('..') || !session.allowedPaths.has(relPath)) {
            return res.status(403).json({ ok: false, error: 'Forbidden path' });
        }
        const reqHandle = String(req.user?.profile?.handle || 'default-user').trim() || 'default-user';
        const ext = path.extname(relPath).toLowerCase();
        const dest = getSmbCachePath(session.cfg, relPath, ext);
        if (priority === 'current') {
            abortAllBackgroundDownloads(dest, reqHandle);
            if (protectedPartialDest && protectedPartialDest !== getPartialFilePath(dest)) {
                protectedPartialDest = '';
            }
        }
        if (fs.existsSync(dest)) {
            return res.json({ ok: true, status: 'cached' });
        }
        const maxPrefixBytes = Math.max(32 * 1024 * 1024, Math.floor(smbCacheMaxBytes * 0.9));
        const partInfo = getPartialCacheInfo(dest);
        if (priority === 'current') {
            if (partInfo && partInfo.prefixBytes >= Math.min(partInfo.totalSize, maxPrefixBytes) - 64 * 1024) {
                protectedPartialDest = partInfo.partPath;
                return res.json({ ok: true, status: 'partial' });
            }
            ensureSmbCached(session.cfg, relPath, ext, true, reqHandle).catch(() => {});
            return res.json({ ok: true, status: 'downloading' });
        }
        if (protectedPartialDest) {
            try {
                if (fs.existsSync(protectedPartialDest) && fs.statSync(protectedPartialDest).size >= smbCacheMaxBytes * 0.5) {
                    return res.json({ ok: true, status: 'deferred' });
                }
            } catch { /* ignore */ }
        }
        if (partInfo && partInfo.prefixBytes >= Math.min(partInfo.totalSize, maxPrefixBytes) - 64 * 1024) {
            return res.json({ ok: true, status: 'partial' });
        }
        // 预缓存下一个视频放入串行队列，避免与当前播放抢带宽
        if (!smbPrefetchQueue.some((t) => t.dest === dest) && !smbPrefetchInFlight.has(dest)) {
            smbPrefetchQueue.push({ dest, cfg: session.cfg, relPath, ext, userHandle: reqHandle });
            drainPrefetchQueue().catch(() => {});
        }
        return res.json({ ok: true, status: 'queued' });
    });

    router.get('/smb-stream', async (req, res) => {
        const sid = String(req.query.sid || '').trim();
        const relPath = String(req.query.p || '').trim();
        const session = smbSessions.get(sid);
        if (!session) {
            return res.status(404).send('SMB session expired');
        }
        if (!relPath || relPath.includes('..') || !session.allowedPaths.has(relPath)) {
            return res.status(403).send('Forbidden SMB path');
        }

        const ext = path.extname(relPath).toLowerCase();
        const mime = SMB_VIDEO_MIME[ext] || 'video/mp4';

        // 命中服务端本地缓存时直接走磁盘极速 Range 输出，彻底避免局域网波动卡顿
        const cachedFile = getSmbCachePath(session.cfg, relPath, ext);
        if (fs.existsSync(cachedFile)) {
            try {
                return await serveLocalFileWithRange(req, res, cachedFile, mime, 'HIT');
            } catch { /* 缓存读取失败时自动回退到 SMB 实时流 */ }
        }
        const partInfo = getPartialCacheInfo(cachedFile);
        if (partInfo) {
            protectedPartialDest = partInfo.partPath;
            try {
                if (await servePartialFileWithRange(req, res, partInfo, mime)) return;
            } catch { /* 超出前缀或读取失败时回退到 SMB 实时流 */ }
        }
        // 若正在下载同一文件（边下边播），直接复用本地增长中的缓存流，避免重复开 SMB 连接抢占带宽
        const activeDl = smbActiveDownloads.get(cachedFile);
        if (activeDl && !activeDl.error) {
            try {
                if (await serveGrowingFileWithRange(req, res, activeDl, mime)) return;
            } catch { /* 回退到直读流 */ }
        }

        const rangeHeader = String(req.headers.range || '');

        let client = null;
        let file = null;
        let closed = false;
        const cleanup = async () => {
            if (closed) return;
            closed = true;
            if (file) {
                try { await file.close(); } catch { /* ignore */ }
                file = null;
            }
            if (client) {
                try { await client.close(); } catch { /* ignore */ }
                client = null;
            }
        };

        res.on('close', () => { cleanup(); });
        req.on('aborted', () => { cleanup(); });

        try {
            const conn = await openSmbTree(session.cfg);
            client = conn.client;
            const tree = conn.tree;
            file = new SMB2File(tree);
            tree.registerFile(file);
            await file.open(relPath);
            if (closed) {
                await cleanup();
                return;
            }

            const totalSize = Number(file.fileSize) || 0;
            let start = 0;
            let end = totalSize > 0 ? totalSize - 1 : 0;
            let hasRange = false;
            const rangeMatch = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader);
            if (rangeMatch && totalSize > 0) {
                hasRange = true;
                start = Number(rangeMatch[1]) || 0;
                if (rangeMatch[2]) end = Math.min(Number(rangeMatch[2]), totalSize - 1);
                if (start >= totalSize || start > end) {
                    await cleanup();
                    res.setHeader('Content-Range', `bytes */${totalSize}`);
                    return res.status(416).end();
                }
                res.status(206);
                res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
                res.setHeader('Accept-Ranges', 'bytes');
                res.setHeader('Content-Length', String(end - start + 1));
                res.setHeader('Content-Type', mime);
                res.setHeader('Cache-Control', 'no-store');
            } else {
                res.status(200);
                if (totalSize > 0) res.setHeader('Content-Length', String(totalSize));
                res.setHeader('Accept-Ranges', 'bytes');
                res.setHeader('Content-Type', mime);
                res.setHeader('Cache-Control', 'no-store');
            }

            await readSmbRangePipelined(
                tree,
                file._id,
                start,
                end,
                () => closed,
                async (buf) => {
                    if (!res.write(buf)) {
                        await once(res, 'drain');
                    }
                },
            );

            if (!closed && !res.writableEnded) {
                res.end();
            }
            await cleanup();
        } catch (err) {
            await cleanup();
            if (!res.headersSent) {
                return res.status(502).send(err?.message || 'SMB stream failed');
            }
            if (!res.writableEnded) {
                res.end();
            }
        }
    });

    const localSessions = new Map();
    const LOCAL_FORBIDDEN_PREFIXES = ['/etc', '/proc', '/sys', '/dev', '/root'];

    function resolveSafeLocalDir(rawDir) {
        let dir = String(rawDir || '').trim();
        if (!dir) return null;
        if (dir.startsWith('~/') || dir === '~') {
            const home = process.env.HOME || '/data/data/com.termux/files/home';
            dir = path.join(home, dir.slice(1));
        }
        const resolved = path.resolve(dir);
        for (const p of LOCAL_FORBIDDEN_PREFIXES) {
            if (resolved === p || resolved.startsWith(p + '/')) return null;
        }
        try {
            const st = fs.statSync(resolved);
            if (!st.isDirectory()) return null;
            return resolved;
        } catch {
            return null;
        }
    }

    function getLocalPresetRoots() {
        const home = process.env.HOME || '/data/data/com.termux/files/home';
        const candidates = [
            { label: 'Termux Download (~/storage/downloads)', path: path.join(home, 'storage', 'downloads') },
            { label: '手机 Download (/storage/emulated/0/Download)', path: '/storage/emulated/0/Download' },
            { label: '手机 Movies (/storage/emulated/0/Movies)', path: '/storage/emulated/0/Movies' },
            { label: '手机 DCIM (/storage/emulated/0/DCIM)', path: '/storage/emulated/0/DCIM' },
            { label: '内部存储根目录 (/storage/emulated/0)', path: '/storage/emulated/0' },
            { label: '酒馆背景目录 (public/backgrounds)', path: path.resolve(__dirname, '..', '..', 'public', 'backgrounds') },
            { label: 'Termux 主目录 (~)', path: home },
        ];
        const out = [];
        const seenReal = new Set();
        for (const c of candidates) {
            const valid = resolveSafeLocalDir(c.path);
            if (!valid) continue;
            let real = valid;
            try { real = fs.realpathSync(valid); } catch { /* ignore */ }
            if (seenReal.has(real)) continue;
            seenReal.add(real);
            out.push({ label: c.label, path: valid });
        }
        return out;
    }

    router.get('/local-roots', (_req, res) => {
        res.json({ ok: true, roots: getLocalPresetRoots() });
    });

    router.post('/local-browse', express.json({ limit: '32kb' }), async (req, res) => {
        const rawDir = req.body?.dirPath || '';
        const dir = resolveSafeLocalDir(rawDir) || getLocalPresetRoots()[0]?.path;
        if (!dir) {
            return res.status(404).json({ ok: false, error: '未找到可访问的本地目录，请先在 Termux 执行 termux-setup-storage 授权存储' });
        }
        try {
            const entries = await fs.promises.readdir(dir, { withFileTypes: true });
            const dirs = [];
            const videos = [];
            for (const ent of entries) {
                if (ent.name.startsWith('.')) continue;
                const full = path.join(dir, ent.name);
                let isDir = ent.isDirectory();
                if (!isDir && ent.isSymbolicLink()) {
                    try { isDir = fs.statSync(full).isDirectory(); } catch { isDir = false; }
                }
                if (isDir) {
                    dirs.push({ name: ent.name, path: full });
                } else {
                    const ext = path.extname(ent.name).toLowerCase();
                    if (SMB_VIDEO_MIME[ext]) {
                        let size = 0;
                        try { size = fs.statSync(full).size; } catch { /* ignore */ }
                        videos.push({ name: ent.name, path: full, size, ext });
                    }
                }
            }
            dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
            videos.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
            const parentPath = path.dirname(dir) !== dir ? path.dirname(dir) : null;
            return res.json({
                ok: true,
                currentPath: dir,
                parentPath,
                dirs,
                videos: videos.slice(0, 300),
                videoCount: videos.length,
            });
        } catch (err) {
            return res.status(403).json({ ok: false, error: err?.message || '无权限读取该目录' });
        }
    });

    router.post('/local-scan', express.json({ limit: '32kb' }), async (req, res) => {
        const dir = resolveSafeLocalDir(req.body?.dirPath);
        if (!dir) {
            return res.status(400).json({ ok: false, error: '本地文件夹路径无效或不存在' });
        }
        const sid = typeof req.body?.scanId === 'string' ? req.body.scanId.trim() : '';
        const recursive = req.body?.recursive !== false;
        const maxDirs = recursive ? 300 : 1;
        const maxVideos = 1500;
        const queue = [dir];
        const visited = new Set();
        const videos = [];
        updateScanProgress(sid, { dirsScanned: 0, videosFound: 0, currentDir: dir, done: false });

        while (queue.length > 0 && visited.size < maxDirs && videos.length < maxVideos) {
            const cur = queue.shift();
            if (visited.has(cur)) continue;
            visited.add(cur);
            updateScanProgress(sid, { dirsScanned: visited.size, videosFound: videos.length, currentDir: cur });

            let entries;
            try {
                entries = await fs.promises.readdir(cur, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const ent of entries) {
                if (ent.name.startsWith('.')) continue;
                const full = path.join(cur, ent.name);
                let isDir = ent.isDirectory();
                if (!isDir && ent.isSymbolicLink()) {
                    try { isDir = fs.statSync(full).isDirectory(); } catch { isDir = false; }
                }
                if (isDir) {
                    if (recursive && !visited.has(full) && visited.size + queue.length < maxDirs) {
                        queue.push(full);
                    }
                    continue;
                }
                const ext = path.extname(ent.name).toLowerCase();
                if (!SMB_VIDEO_MIME[ext]) continue;
                let size = 0;
                try { size = fs.statSync(full).size; } catch { /* ignore */ }
                videos.push({
                    path: full,
                    name: ent.name,
                    size,
                    ext,
                });
                if (videos.length >= maxVideos) break;
            }
        }

        videos.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
        updateScanProgress(sid, { dirsScanned: visited.size, videosFound: videos.length, done: true });
        const sessionId = crypto.createHash('sha1').update(`${dir}|${recursive}`).digest('hex').slice(0, 16);
        if (localSessions.size >= 20 && !localSessions.has(sessionId)) {
            const oldest = localSessions.keys().next().value;
            localSessions.delete(oldest);
        }
        localSessions.set(sessionId, {
            dir,
            allowedPaths: new Set(videos.map((v) => v.path)),
            updatedAt: Date.now(),
        });
        return res.json({ ok: true, sessionId, dir, total: videos.length, videos });
    });

    router.get('/local-stream', async (req, res) => {
        const sid = String(req.query.sid || '').trim();
        const fullPath = String(req.query.p || '').trim();
        const session = localSessions.get(sid);
        if (!session) return res.status(404).send('Local session expired');
        if (!fullPath || !session.allowedPaths.has(fullPath)) {
            return res.status(403).send('Forbidden local path');
        }
        try {
            const ext = path.extname(fullPath).toLowerCase();
            const mime = SMB_VIDEO_MIME[ext] || 'video/mp4';
            return await serveLocalFileWithRange(req, res, fullPath, mime);
        } catch (err) {
            if (!res.headersSent) return res.status(502).send(err?.message || 'Local stream error');
        }
    });

    // ==================== 网络视频支持 (WebDAV / HTTP 目录 / 视频直链) ====================
    const webSessions = new Map();
    const webPrefetchInFlight = new Map();
    const webActiveDownloads = new Map();
    let activeDirectStreams = 0;
    const webPrefetchQueue = [];
    let webPrefetchQueueRunning = false;

    // 启动时清理上一次进程遗留的未完成 .tmp 缓存文件
    try {
        if (fs.existsSync(SMB_CACHE_DIR)) {
            for (const f of fs.readdirSync(SMB_CACHE_DIR)) {
                if (f.includes('.tmp')) {
                    try { fs.unlinkSync(path.join(SMB_CACHE_DIR, f)); } catch { /* ignore */ }
                }
            }
        }
    } catch { /* ignore */ }

    function normalizeWebUrl(rawUrl) {
        let s = String(rawUrl || '').trim();
        if (!s) return '';
        if (!/^https?:\/\//i.test(s)) {
            s = `http://${s}`;
        }
        try {
            const u = new URL(s);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
            return u.href;
        } catch {
            return '';
        }
    }

    function buildWebAuthHeaders(cfg) {
        const headers = {};
        const user = String(cfg?.username || '');
        const pass = String(cfg?.password || '');
        if (user || pass) {
            headers.Authorization = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
        }
        return headers;
    }

    function decodeWebEntities(str) {
        return String(str || '')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#39;|&apos;/gi, "'");
    }

    function getWebCachePath(targetUrl, ext) {
        const key = crypto.createHash('sha1').update(`web|${targetUrl}`).digest('hex');
        return path.join(SMB_CACHE_DIR, `web_${key}${ext || '.mp4'}`);
    }

    function safeUrlExt(rawUrl) {
        try {
            const pathname = new URL(rawUrl).pathname;
            return path.extname(decodeURIComponent(pathname)).toLowerCase();
        } catch {
            return '';
        }
    }

    function safeUrlName(rawUrl, fallback = 'video.mp4') {
        try {
            const pathname = new URL(rawUrl).pathname.replace(/\/+$/, '');
            const seg = pathname.split('/').pop() || '';
            return decodeURIComponent(seg) || fallback;
        } catch {
            return fallback;
        }
    }

    // 可选增强：静默检测系统是否有 ffmpeg（零强制依赖，未安装时自动跳过）
    let hasFfmpeg = false;
    execFile('ffmpeg', ['-version'], { timeout: 2500 }, (err) => {
        hasFfmpeg = !err;
    });

    const LATEST_POSTERS_FILE = path.join(BG_POSTER_DIR, 'latest-posters.json');
    let latestPostersMap = {};
    try {
        if (fs.existsSync(LATEST_POSTERS_FILE)) {
            latestPostersMap = JSON.parse(fs.readFileSync(LATEST_POSTERS_FILE, 'utf8')) || {};
        }
    } catch { latestPostersMap = {}; }

    const saveLatestPostersMap = () => {
        try {
            fs.mkdirSync(BG_POSTER_DIR, { recursive: true });
            fs.writeFileSync(LATEST_POSTERS_FILE, JSON.stringify(latestPostersMap));
        } catch { /* ignore */ }
    };

    const resolveCachedSourceForPoster = (mode, videoPath, sid) => {
        if (!videoPath) return null;
        if (mode === 'local') {
            return fs.existsSync(videoPath) ? videoPath : null;
        }
        if (mode === 'web') {
            const fp = getWebCachePath(videoPath, safeUrlExt(videoPath));
            return fs.existsSync(fp) ? fp : null;
        }
        if (mode === 'smb' && sid) {
            const sess = typeof smbSessions !== 'undefined' ? smbSessions.get(sid) : null;
            if (sess) {
                const fp = getSmbCachePath(sess, videoPath, path.extname(videoPath));
                return fs.existsSync(fp) ? fp : null;
            }
        }
        return null;
    };

    const activeFfmpegExtractKeys = new Set();
    router.post('/video-poster-sync', express.text({ type: '*/*', limit: '16kb' }), (req, res) => {
        let payload = null;
        try {
            payload = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
        } catch {
            return res.status(400).json({ ok: false, error: 'Invalid payload' });
        }
        const mode = String(payload?.mode || '');
        const videoPath = String(payload?.path || '');
        const sid = String(payload?.sid || '');
        const time = Math.max(0, Number(payload?.time) || 0);
        const posterKey = String(payload?.posterKey || `playlist::${mode}::${videoPath}`);
        const userScope = String(payload?.userScope || 'default-user').slice(0, 64);

        if (!videoPath || !posterKey) {
            return res.status(400).json({ ok: false, error: 'Missing path' });
        }
        if (!hasFfmpeg) {
            return res.json({ ok: true, skipped: true, reason: 'no_ffmpeg' });
        }
        const sourceFile = resolveCachedSourceForPoster(mode, videoPath, sid);
        if (!sourceFile) {
            return res.json({ ok: true, skipped: true, reason: 'not_cached' });
        }
        if (activeFfmpegExtractKeys.has(userScope)) {
            return res.json({ ok: true, skipped: true, reason: 'busy' });
        }

        res.json({ ok: true, queued: true });
        activeFfmpegExtractKeys.add(userScope);
        try {
            fs.mkdirSync(BG_POSTER_DIR, { recursive: true });
            const hash = crypto.createHash('sha1').update(posterKey).digest('hex');
            const fileName = `${hash}.jpg`;
            const outFile = path.join(BG_POSTER_DIR, fileName);
            const seekSec = Math.max(0, time).toFixed(2);
            execFile(
                'ffmpeg',
                ['-ss', seekSec, '-i', sourceFile, '-vframes', '1', '-vf', 'scale=480:-2', '-q:v', '4', '-y', outFile],
                { timeout: 8000 },
                (err) => {
                    activeFfmpegExtractKeys.delete(userScope);
                    if (err || !fs.existsSync(outFile)) return;
                    const now = Date.now();
                    latestPostersMap[userScope] = {
                        path: videoPath,
                        mode,
                        posterKey,
                        time,
                        posterUrl: `/api/plugins/st-native-smooth-server/bg-poster/${fileName}?v=${now}`,
                        updatedAt: now,
                    };
                    saveLatestPostersMap();
                },
            );
        } catch {
            activeFfmpegExtractKeys.delete(userScope);
        }
    });

    router.get('/latest-video-poster', (req, res) => {
        const userScope = String(req.query.userScope || 'default-user').slice(0, 64);
        const videoPath = String(req.query.path || '');
        const reqTimeRaw = req.query.time;
        const reqTime = reqTimeRaw !== undefined && reqTimeRaw !== '' ? Number(reqTimeRaw) : null;
        const reqMode = String(req.query.mode || '');
        const reqPosterKey = String(req.query.posterKey || '');
        const entry = latestPostersMap[userScope] || null;
        if (!entry || !entry.posterUrl || (videoPath && entry.path !== videoPath)) {
            return res.json({ ok: true, hasFfmpeg, entry: null });
        }
        // V1：服务端海报必须与请求的续播时间点一致（±1.5s），旧时间戳海报直接拒绝，避免画面停在旧位置
        if (reqTime !== null && Number.isFinite(reqTime) && Number.isFinite(Number(entry.time))) {
            if (Math.abs(Number(entry.time) - reqTime) > 1.5) {
                return res.json({ ok: true, hasFfmpeg, entry: null, stale: true, reason: 'time_mismatch' });
            }
        }
        if (reqMode && entry.mode && String(entry.mode) !== reqMode) {
            return res.json({ ok: true, hasFfmpeg, entry: null, stale: true, reason: 'mode_mismatch' });
        }
        if (reqPosterKey && entry.posterKey && String(entry.posterKey) !== reqPosterKey) {
            return res.json({ ok: true, hasFfmpeg, entry: null, stale: true, reason: 'poster_key_mismatch' });
        }
        return res.json({ ok: true, hasFfmpeg, entry });
    });

    function parseWebDavPropfind(xmlText, baseUrl) {
        const baseNorm = new URL(baseUrl).pathname.replace(/\/+$/, '') || '/';
        const dirs = [];
        const videos = [];
        const seen = new Set();
        const respRe = /<(?:[a-zA-Z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/gi;
        let m;
        while ((m = respRe.exec(xmlText)) !== null) {
            const block = m[1];
            const hrefMatch = /<(?:[a-zA-Z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?href>/i.exec(block);
            if (!hrefMatch) continue;
            const rawHref = decodeWebEntities(hrefMatch[1].trim());
            let fullUrl = '';
            try {
                fullUrl = new URL(rawHref, baseUrl).href;
            } catch {
                continue;
            }
            const itemPathNorm = new URL(fullUrl).pathname.replace(/\/+$/, '') || '/';
            if (itemPathNorm === baseNorm) continue;
            if (seen.has(fullUrl)) continue;
            seen.add(fullUrl);

            const isCollection = /<(?:[a-zA-Z0-9_-]+:)?collection\s*(?:\/>|>)/i.test(block) || rawHref.endsWith('/');
            const dispMatch = /<(?:[a-zA-Z0-9_-]+:)?displayname\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?displayname>/i.exec(block);
            const name = dispMatch ? decodeWebEntities(dispMatch[1].trim()) : safeUrlName(fullUrl, isCollection ? 'folder' : 'video');
            if (!name || name.startsWith('.')) continue;

            if (isCollection) {
                const dirUrl = fullUrl.endsWith('/') ? fullUrl : `${fullUrl}/`;
                dirs.push({ name, path: dirUrl });
            } else {
                const ext = path.extname(name).toLowerCase() || safeUrlExt(fullUrl);
                if (!SMB_VIDEO_MIME[ext]) continue;
                const lenMatch = /<(?:[a-zA-Z0-9_-]+:)?getcontentlength\b[^>]*>(\d+)<\/(?:[a-zA-Z0-9_-]+:)?getcontentlength>/i.exec(block);
                const size = lenMatch ? Number(lenMatch[1]) || 0 : 0;
                videos.push({ name, path: fullUrl, size, ext });
            }
        }
        dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
        videos.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
        return { dirs, videos };
    }

    function parseHttpDirectoryHtml(htmlText, baseUrl) {
        const baseObj = new URL(baseUrl);
        const basePathNorm = baseObj.pathname.replace(/\/+$/, '') || '/';
        const dirs = [];
        const videos = [];
        const seen = new Set();
        const linkRe = /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
        let m;
        while ((m = linkRe.exec(htmlText)) !== null) {
            const rawHref = decodeWebEntities((m[1] ?? m[2] ?? m[3] ?? '').trim());
            if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('?') || /^(?:javascript|mailto|data):/i.test(rawHref)) {
                continue;
            }
            if (rawHref === '.' || rawHref === './' || rawHref === '..' || rawHref === '../' || rawHref === '/') {
                continue;
            }
            let fullUrl = '';
            try {
                fullUrl = new URL(rawHref, baseUrl).href;
            } catch {
                continue;
            }
            const uObj = new URL(fullUrl);
            if (uObj.origin !== baseObj.origin) continue;
            const pNorm = uObj.pathname.replace(/\/+$/, '') || '/';
            if (pNorm === basePathNorm) continue;
            // 忽略指向父级目录的返回链接
            if (basePathNorm !== '/' && !pNorm.startsWith(`${basePathNorm}/`) && pNorm.length < basePathNorm.length) {
                continue;
            }
            if (seen.has(fullUrl)) continue;
            seen.add(fullUrl);

            const innerText = decodeWebEntities(String(m[4] || '').replace(/<[^>]+>/g, '').trim());
            const isDir = rawHref.endsWith('/') || uObj.pathname.endsWith('/');
            if (isDir) {
                const name = safeUrlName(fullUrl, innerText || 'folder');
                if (!name || name.startsWith('.') || name === '..') continue;
                dirs.push({ name, path: fullUrl.endsWith('/') ? fullUrl : `${fullUrl}/` });
            } else {
                const ext = safeUrlExt(fullUrl) || path.extname(innerText).toLowerCase();
                if (!SMB_VIDEO_MIME[ext]) continue;
                const name = safeUrlName(fullUrl, innerText || `video${ext}`);
                if (!name || name.startsWith('.')) continue;
                videos.push({ name, path: fullUrl, size: 0, ext });
            }
        }
        dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
        videos.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
        return { dirs, videos };
    }

    function openWebRequest(targetUrl, { method = 'GET', headers = {}, body = null, timeoutMs = 10000, maxRedirects = 4 } = {}) {
        return new Promise((resolve, reject) => {
            const doReq = (curUrl, left) => {
                let u;
                try {
                    u = new URL(curUrl);
                } catch {
                    return reject(new Error('无效的 URL'));
                }
                const mod = u.protocol === 'https:' ? https : http;
                const reqOpts = {
                    method,
                    headers: { ...headers },
                    timeout: timeoutMs,
                };
                if (body != null && !reqOpts.headers['Content-Length']) {
                    reqOpts.headers['Content-Length'] = Buffer.byteLength(body);
                }
                const req = mod.request(u, reqOpts, (res) => {
                    const code = res.statusCode || 0;
                    if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && left > 0) {
                        res.resume();
                        try {
                            const nextUrl = new URL(res.headers.location, curUrl).href;
                            return doReq(nextUrl, left - 1);
                        } catch {
                            return reject(new Error('重定向 URL 无效'));
                        }
                    }
                    resolve({ res, finalUrl: curUrl, req });
                });
                req.on('timeout', () => {
                    req.destroy(new Error('网络请求超时'));
                });
                req.on('error', reject);
                if (body != null) req.write(body);
                req.end();
            };
            doReq(targetUrl, maxRedirects);
        });
    }

    function readStreamText(stream, maxBytes = 1024 * 1024) {
        return new Promise((resolve, reject) => {
            const chunks = [];
            let total = 0;
            stream.on('data', (chunk) => {
                total += chunk.length;
                if (total <= maxBytes) chunks.push(chunk);
                else {
                    stream.destroy();
                    resolve(Buffer.concat(chunks).toString('utf8'));
                }
            });
            stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
            stream.on('error', reject);
        });
    }

    async function inspectWebTarget(cfg, rawTargetUrl) {
        const targetUrl = normalizeWebUrl(rawTargetUrl);
        if (!targetUrl) throw new Error('无效的网络视频 URL（仅支持 http:// 或 https://）');
        const proto = String(cfg?.protocol || 'auto').toLowerCase();
        const authHeaders = buildWebAuthHeaders(cfg);
        const urlExt = safeUrlExt(targetUrl);

        // 若链接本身就是视频文件直链，直接返回单视频项
        if (urlExt && SMB_VIDEO_MIME[urlExt]) {
            return {
                protocolUsed: proto === 'webdav' ? 'webdav' : 'http',
                isSingleVideo: true,
                currentUrl: targetUrl,
                dirs: [],
                videos: [{ name: safeUrlName(targetUrl, `video${urlExt}`), path: targetUrl, size: 0, ext: urlExt }],
            };
        }

        // 1. 尝试 WebDAV PROPFIND (Depth: 1)
        if (proto === 'auto' || proto === 'webdav') {
            try {
                const propBody = '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:displayname/><D:getcontentlength/><D:resourcetype/></D:prop></D:propfind>';
                const { res: r } = await openWebRequest(targetUrl, {
                    method: 'PROPFIND',
                    headers: {
                        ...authHeaders,
                        Depth: '1',
                        'Content-Type': 'application/xml; charset=utf-8',
                    },
                    body: propBody,
                    timeoutMs: 8000,
                });
                const status = r.statusCode || 0;
                if (status === 401) {
                    r.resume();
                    throw new Error('WebDAV 认证失败（用户名或密码错误）');
                }
                if (status === 207 || (status >= 200 && status < 300)) {
                    const xml = await readStreamText(r, 1024 * 1024);
                    if (/<(?:[a-zA-Z0-9_-]+:)?multistatus/i.test(xml) || /<(?:[a-zA-Z0-9_-]+:)?response\b/i.test(xml)) {
                        const parsed = parseWebDavPropfind(xml, targetUrl);
                        return {
                            protocolUsed: 'webdav',
                            isSingleVideo: false,
                            currentUrl: targetUrl.endsWith('/') ? targetUrl : `${targetUrl}/`,
                            dirs: parsed.dirs,
                            videos: parsed.videos,
                        };
                    }
                } else {
                    r.resume();
                }
                if (proto === 'webdav') {
                    throw new Error(`WebDAV PROPFIND 返回 HTTP ${status}`);
                }
            } catch (err) {
                if (proto === 'webdav' || String(err?.message || '').includes('认证失败')) {
                    throw err;
                }
            }
        }

        // 2. 回退到 HTTP GET（识别视频直链或 HTML 目录列表）
        const { res: r, finalUrl } = await openWebRequest(targetUrl, {
            method: 'GET',
            headers: authHeaders,
            timeoutMs: 10000,
        });
        const status = r.statusCode || 0;
        if (status === 401) {
            r.resume();
            throw new Error('HTTP 认证失败（用户名或密码错误）');
        }
        if (status < 200 || status >= 300) {
            r.resume();
            throw new Error(`HTTP ${status}`);
        }

        const ct = String(r.headers['content-type'] || '').toLowerCase();
        if (ct.startsWith('video/') || ct.includes('application/octet-stream')) {
            r.destroy();
            const resolved = finalUrl || targetUrl;
            const finalExt = safeUrlExt(resolved) || '.mp4';
            return {
                protocolUsed: 'http',
                isSingleVideo: true,
                currentUrl: resolved,
                dirs: [],
                videos: [{
                    name: safeUrlName(resolved, `video${finalExt}`),
                    path: resolved,
                    size: Number(r.headers['content-length']) || 0,
                    ext: SMB_VIDEO_MIME[finalExt] ? finalExt : '.mp4',
                }],
            };
        }

        const html = await readStreamText(r, 1024 * 1024);
        const resolved = finalUrl || targetUrl;
        const finalDirUrl = resolved.endsWith('/') ? resolved : `${resolved}/`;
        const parsed = parseHttpDirectoryHtml(html, finalDirUrl);
        return {
            protocolUsed: 'http',
            isSingleVideo: false,
            currentUrl: finalDirUrl,
            dirs: parsed.dirs,
            videos: parsed.videos,
        };
    }

    function registerWebSession(cfg, urls) {
        const baseKey = `${cfg.webUrl}|${cfg.username || ''}|${cfg.protocol || 'auto'}`;
        const sessionId = crypto.createHash('sha1').update(baseKey).digest('hex').slice(0, 16);
        const existing = webSessions.get(sessionId);
        const allowedUrls = existing ? existing.allowedUrls : new Set();
        for (const u of (urls || [])) {
            if (u) allowedUrls.add(u);
        }
        if (webSessions.size >= 30 && !webSessions.has(sessionId)) {
            const oldest = webSessions.keys().next().value;
            webSessions.delete(oldest);
        }
        webSessions.set(sessionId, {
            cfg: {
                webUrl: cfg.webUrl,
                username: String(cfg.username || ''),
                password: String(cfg.password || ''),
                protocol: String(cfg.protocol || 'auto'),
            },
            allowedUrls,
            updatedAt: Date.now(),
        });
        return sessionId;
    }

    function abortAllBackgroundDownloads(keepDest = '', userHandle = '') {
        const target = String(userHandle || '').trim();
        for (let i = webPrefetchQueue.length - 1; i >= 0; i--) {
            if (!target || !webPrefetchQueue[i].userHandle || webPrefetchQueue[i].userHandle === target) {
                webPrefetchQueue.splice(i, 1);
            }
        }
        for (let i = smbPrefetchQueue.length - 1; i >= 0; i--) {
            if (!target || !smbPrefetchQueue[i].userHandle || smbPrefetchQueue[i].userHandle === target) {
                smbPrefetchQueue.splice(i, 1);
            }
        }
        for (const [dest, dlState] of webActiveDownloads.entries()) {
            if (dest !== keepDest && !dlState.done && !dlState.error) {
                if (target && dlState.userHandle && dlState.userHandle !== target) continue;
                try { dlState.abort?.(); } catch { /* ignore */ }
            }
        }
        for (const [dest, dlState] of smbActiveDownloads.entries()) {
            if (dest !== keepDest && !dlState.done && !dlState.error) {
                if (target && dlState.userHandle && dlState.userHandle !== target) continue;
                try { dlState.abort?.(); } catch { /* ignore */ }
            }
        }
    }

    function ensureWebCached(cfg, targetUrl, ext, isCurrent = false, userHandle = '') {
        const dest = getWebCachePath(targetUrl, ext);
        if (fs.existsSync(dest)) return Promise.resolve('cached');
        const maxPrefixBytes = Math.max(32 * 1024 * 1024, Math.floor(smbCacheMaxBytes * 0.9));
        const existingPart = getPartialCacheInfo(dest);
        if (existingPart && existingPart.prefixBytes >= Math.min(existingPart.totalSize, maxPrefixBytes) - 64 * 1024) {
            protectedPartialDest = existingPart.partPath;
            return Promise.resolve('partial');
        }
        if (webPrefetchInFlight.has(dest)) return webPrefetchInFlight.get(dest);

        const tmpPath = `${dest}.${Date.now()}.tmp`;
        const dlState = {
            tmpPath,
            dest,
            userHandle: String(userHandle || ''),
            downloadedBytes: 0,
            totalSize: 0,
            startedAt: Date.now(),
            speedBps: 0,
            done: false,
            error: false,
            aborted: false,
            listeners: new Set(),
            notify() {
                for (const cb of Array.from(this.listeners)) {
                    try { cb(); } catch { /* ignore */ }
                }
            },
            abort: null,
        };
        webActiveDownloads.set(dest, dlState);

        const job = (async () => {
            let ws = null;
            let reqRef = null;
            let resRef = null;
            dlState.abort = () => {
                dlState.aborted = true;
                dlState.error = true;
                dlState.notify();
                try { resRef?.destroy(); } catch { /* ignore */ }
                try { reqRef?.destroy(); } catch { /* ignore */ }
                try { ws?.destroy(); } catch { /* ignore */ }
            };
            try {
                await fs.promises.mkdir(SMB_CACHE_DIR, { recursive: true });
                const opened = await openWebRequest(targetUrl, {
                    method: 'GET',
                    headers: buildWebAuthHeaders(cfg),
                    timeoutMs: 30000,
                });
                reqRef = opened.req;
                resRef = opened.res;
                const r = resRef;
                if (dlState.aborted) {
                    r.destroy();
                    return 'aborted';
                }
                const status = r.statusCode || 0;
                if (status < 200 || status >= 300) {
                    r.resume();
                    dlState.error = true;
                    dlState.notify();
                    return 'failed';
                }
                const len = Number(r.headers['content-length']) || 0;
                const isPartialMode = len > maxPrefixBytes;
                const targetLimit = isPartialMode ? maxPrefixBytes : len;
                dlState.totalSize = len;
                dlState.partialTarget = isPartialMode ? targetLimit : 0;
                dlState.notify();
                await pruneSmbCache(Math.min(targetLimit || maxPrefixBytes, smbCacheMaxBytes));

                ws = fs.createWriteStream(tmpPath);
                ws.on('error', () => {});
                let reachedPartialLimit = false;
                const throttleState = { windowStart: 0, windowBytes: 0 };
                for await (const chunk of r) {
                    if (dlState.aborted || !ws || ws.destroyed || ws.writableEnded) break;
                    let writeBuf = chunk;
                    if (isPartialMode && targetLimit > 0 && dlState.downloadedBytes + writeBuf.length >= targetLimit) {
                        const remain = Math.max(0, targetLimit - dlState.downloadedBytes);
                        writeBuf = writeBuf.subarray(0, remain);
                        reachedPartialLimit = true;
                    }
                    if (writeBuf.length > 0) {
                        if (!ws.write(writeBuf)) {
                            await new Promise((resolve) => {
                                if (!ws || ws.destroyed || dlState.aborted) return resolve();
                                ws.once('drain', resolve);
                                ws.once('close', resolve);
                            });
                        }
                        dlState.downloadedBytes += writeBuf.length;
                        const elapsedSec = Math.max(0.25, (Date.now() - dlState.startedAt) / 1000);
                        dlState.speedBps = dlState.downloadedBytes / elapsedSec;
                        dlState.notify();
                        await throttleChunkWait(writeBuf.length, throttleState, () => dlState.aborted, isCurrent);
                    }
                    if (reachedPartialLimit) break;
                }
                if (reachedPartialLimit) {
                    try { resRef?.destroy(); } catch { /* ignore */ }
                    try { reqRef?.destroy(); } catch { /* ignore */ }
                }
                if (dlState.aborted) {
                    try { ws.destroy(); } catch { /* ignore */ }
                    ws = null;
                    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
                    return 'aborted';
                }
                await new Promise((resolve, reject) => {
                    ws.on('error', reject);
                    ws.end(resolve);
                });
                ws = null;
                if (isPartialMode && len > 0) {
                    const partPath = getPartialFilePath(dest);
                    await fs.promises.rename(tmpPath, partPath);
                    const st = await fs.promises.stat(partPath);
                    await fs.promises.writeFile(getPartialMetaPath(dest), JSON.stringify({ totalSize: len, prefixBytes: st.size }), 'utf8');
                    protectedPartialDest = partPath;
                    dlState.done = true;
                    dlState.partial = true;
                    dlState.notify();
                    await pruneSmbCache(0, [partPath]);
                    return 'partial';
                }
                removePartialCache(dest);
                await fs.promises.rename(tmpPath, dest);
                dlState.done = true;
                dlState.notify();
                await pruneSmbCache(0, [dest]);
                return 'downloaded';
            } catch {
                dlState.error = true;
                dlState.notify();
                try { if (ws) ws.destroy(); } catch { /* ignore */ }
                try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
                return 'failed';
            } finally {
                webPrefetchInFlight.delete(dest);
                if (webActiveDownloads.get(dest) === dlState) {
                    setTimeout(() => {
                        if (webActiveDownloads.get(dest) === dlState) {
                            webActiveDownloads.delete(dest);
                        }
                    }, 5000);
                }
            }
        })();

        webPrefetchInFlight.set(dest, job);
        return job;
    }

    async function drainWebPrefetchQueue() {
        if (webPrefetchQueueRunning) return;
        webPrefetchQueueRunning = true;
        try {
            while (webPrefetchQueue.length > 0) {
                // 若当前已有高优先级视频正在下载，或正在走远端直连流播放，或 AI 正在生成，等待后再预缓存下一条，避免抢占带宽
                const activeCount = Array.from(webActiveDownloads.values()).filter((d) => !d.done && !d.error).length;
                if (activeCount > 0 || activeDirectStreams > 0 || (pausePrefetchDuringGen && isAiGenerating())) {
                    await new Promise((r) => setTimeout(r, 1000));
                    continue;
                }
                const task = webPrefetchQueue.shift();
                if (!task) continue;
                try {
                    await ensureWebCached(task.cfg, task.targetUrl, task.ext);
                } catch { /* ignore */ }
            }
        } finally {
            webPrefetchQueueRunning = false;
        }
    }

    router.post('/web-browse', express.json({ limit: '64kb' }), async (req, res) => {
        const webUrl = normalizeWebUrl(req.body?.targetUrl || req.body?.webUrl || '');
        if (!webUrl) {
            return res.status(400).json({ ok: false, error: '请填写有效的 WebDAV / HTTP URL' });
        }
        const cfg = {
            webUrl,
            username: String(req.body?.username || ''),
            password: String(req.body?.password || ''),
            protocol: String(req.body?.protocol || 'auto'),
        };
        try {
            const info = await inspectWebTarget(cfg, webUrl);
            const sessionId = registerWebSession(cfg, info.videos.map((v) => v.path));
            let parentUrl = null;
            try {
                const u = new URL(info.currentUrl);
                const cleanPath = u.pathname.replace(/\/+$/, '');
                if (cleanPath && cleanPath !== '') {
                    const parentPath = cleanPath.slice(0, cleanPath.lastIndexOf('/') + 1) || '/';
                    parentUrl = `${u.origin}${parentPath}`;
                    if (parentUrl === info.currentUrl) parentUrl = null;
                }
            } catch { /* ignore */ }
            return res.json({
                ok: true,
                sessionId,
                protocolUsed: info.protocolUsed,
                isSingleVideo: info.isSingleVideo,
                currentUrl: info.currentUrl,
                parentUrl,
                dirs: info.dirs,
                videos: info.videos.slice(0, 300),
                videoCount: info.videos.length,
            });
        } catch (err) {
            return res.status(502).json({ ok: false, error: err?.message || '连接网络视频源失败' });
        }
    });

    router.post('/web-scan', express.json({ limit: '64kb' }), async (req, res) => {
        const webUrl = normalizeWebUrl(req.body?.webUrl || '');
        if (!webUrl) {
            return res.status(400).json({ ok: false, error: '请填写有效的 WebDAV / HTTP URL' });
        }
        const sid = typeof req.body?.scanId === 'string' ? req.body.scanId.trim() : '';
        const cfg = {
            webUrl,
            username: String(req.body?.username || ''),
            password: String(req.body?.password || ''),
            protocol: String(req.body?.protocol || 'auto'),
        };
        const recursive = req.body?.recursive !== false;
        const maxDirs = recursive ? 100 : 1;
        const maxVideos = 1500;
        const queue = [webUrl];
        const visited = new Set();
        const videos = [];
        updateScanProgress(sid, { dirsScanned: 0, videosFound: 0, currentDir: webUrl, done: false });

        try {
            while (queue.length > 0 && visited.size < maxDirs && videos.length < maxVideos) {
                const cur = queue.shift();
                if (!cur || visited.has(cur)) continue;
                visited.add(cur);
                updateScanProgress(sid, { dirsScanned: visited.size, videosFound: videos.length, currentDir: cur });

                let info;
                try {
                    info = await inspectWebTarget(cfg, cur);
                } catch (err) {
                    if (visited.size === 1) throw err;
                    continue;
                }
                for (const v of info.videos) {
                    videos.push(v);
                    if (videos.length >= maxVideos) break;
                }
                if (recursive && !info.isSingleVideo) {
                    for (const d of info.dirs) {
                        if (!visited.has(d.path) && visited.size + queue.length < maxDirs) {
                            queue.push(d.path);
                        }
                    }
                }
                updateScanProgress(sid, { dirsScanned: visited.size, videosFound: videos.length, currentDir: cur });
            }
            updateScanProgress(sid, { dirsScanned: visited.size, videosFound: videos.length, done: true });
            const sessionId = registerWebSession(cfg, videos.map((v) => v.path));
            return res.json({ ok: true, sessionId, baseUrl: webUrl, total: videos.length, videos });
        } catch (err) {
            updateScanProgress(sid, { done: true, error: err?.message || 'failed' });
            return res.status(502).json({ ok: false, error: err?.message || '扫描网络目录失败' });
        }
    });

    router.post('/web-resolve', express.json({ limit: '64kb' }), (req, res) => {
        const targetUrl = normalizeWebUrl(req.body?.url || '');
        if (!targetUrl) return res.status(400).json({ ok: false, error: '无效的视频 URL' });
        const cfg = {
            webUrl: targetUrl,
            username: String(req.body?.username || ''),
            password: String(req.body?.password || ''),
            protocol: String(req.body?.protocol || 'auto'),
        };
        const sessionId = registerWebSession(cfg, [targetUrl]);
        return res.json({ ok: true, sessionId, url: targetUrl });
    });

    router.post('/web-prefetch', express.json({ limit: '64kb' }), (req, res) => {
        const sid = String(req.body?.sid || '').trim();
        const targetUrl = String(req.body?.u || '').trim();
        const priority = String(req.body?.priority || 'normal');
        const session = webSessions.get(sid);
        if (!session) return res.status(404).json({ ok: false, error: 'Web session expired' });
        if (!targetUrl || !session.allowedUrls.has(targetUrl)) {
            return res.status(403).json({ ok: false, error: 'Forbidden Web URL' });
        }
        const reqHandle = String(req.user?.profile?.handle || 'default-user').trim() || 'default-user';
        const ext = safeUrlExt(targetUrl) || '.mp4';
        const dest = getWebCachePath(targetUrl, ext);
        if (priority === 'current') {
            abortAllBackgroundDownloads(dest, reqHandle);
            if (protectedPartialDest && protectedPartialDest !== getPartialFilePath(dest)) {
                protectedPartialDest = '';
            }
        }
        if (fs.existsSync(dest)) return res.json({ ok: true, status: 'cached' });
        const maxPrefixBytes = Math.max(32 * 1024 * 1024, Math.floor(smbCacheMaxBytes * 0.9));
        const partInfo = getPartialCacheInfo(dest);
        if (priority === 'current') {
            if (partInfo && partInfo.prefixBytes >= Math.min(partInfo.totalSize, maxPrefixBytes) - 64 * 1024) {
                protectedPartialDest = partInfo.partPath;
                return res.json({ ok: true, status: 'partial' });
            }
            ensureWebCached(session.cfg, targetUrl, ext, true, reqHandle).catch(() => {});
            return res.json({ ok: true, status: 'downloading' });
        }
        if (protectedPartialDest) {
            try {
                if (fs.existsSync(protectedPartialDest) && fs.statSync(protectedPartialDest).size >= smbCacheMaxBytes * 0.5) {
                    return res.json({ ok: true, status: 'deferred' });
                }
            } catch { /* ignore */ }
        }
        if (partInfo && partInfo.prefixBytes >= Math.min(partInfo.totalSize, maxPrefixBytes) - 64 * 1024) {
            return res.json({ ok: true, status: 'partial' });
        }
        if (!webPrefetchQueue.some((t) => t.dest === dest) && !webPrefetchInFlight.has(dest)) {
            webPrefetchQueue.push({ dest, cfg: session.cfg, targetUrl, ext, userHandle: reqHandle });
            drainWebPrefetchQueue().catch(() => {});
        }
        return res.json({ ok: true, status: 'queued' });
    });

    router.get('/web-stream', async (req, res) => {
        const sid = String(req.query.sid || '').trim();
        const targetUrl = String(req.query.u || '').trim();
        const session = webSessions.get(sid);
        if (!session) return res.status(404).send('Web session expired');
        if (!targetUrl || !session.allowedUrls.has(targetUrl)) {
            return res.status(403).send('Forbidden Web URL');
        }

        const ext = safeUrlExt(targetUrl) || '.mp4';
        const mime = SMB_VIDEO_MIME[ext] || 'video/mp4';
        const cachedFile = getWebCachePath(targetUrl, ext);
        if (fs.existsSync(cachedFile)) {
            try {
                return await serveLocalFileWithRange(req, res, cachedFile, mime, 'HIT');
            } catch { /* fallback to upstream */ }
        }
        const partInfo = getPartialCacheInfo(cachedFile);
        if (partInfo) {
            protectedPartialDest = partInfo.partPath;
            try {
                if (await servePartialFileWithRange(req, res, partInfo, mime)) return;
            } catch { /* 超出前缀或读取失败时回退到远端直连 */ }
        }
        // 复用正在进行中的单连接缓存流（边下边播），避免与后台预缓存双倍抢带宽
        const activeDl = webActiveDownloads.get(cachedFile);
        if (activeDl && !activeDl.error) {
            try {
                if (await serveGrowingFileWithRange(req, res, activeDl, mime)) return;
            } catch { /* 回退到直读流 */ }
        }

        let upstreamReq = null;
        let upstreamRes = null;
        let closed = false;
        let directCounted = true;
        activeDirectStreams++;
        const releaseDirectCount = () => {
            if (directCounted) {
                directCounted = false;
                activeDirectStreams = Math.max(0, activeDirectStreams - 1);
            }
        };
        const abortUpstream = () => {
            closed = true;
            releaseDirectCount();
            try { upstreamRes?.destroy(); } catch { /* ignore */ }
            try { upstreamReq?.destroy(); } catch { /* ignore */ }
        };
        res.on('close', abortUpstream);
        res.on('finish', releaseDirectCount);
        req.on('aborted', abortUpstream);

        try {
            const headers = buildWebAuthHeaders(session.cfg);
            if (req.headers.range) headers.Range = String(req.headers.range);
            const opened = await openWebRequest(targetUrl, {
                method: 'GET',
                headers,
                timeoutMs: 30000,
            });
            upstreamReq = opened.req;
            upstreamRes = opened.res;
            if (closed) {
                abortUpstream();
                return;
            }
            const status = upstreamRes.statusCode || 0;
            if (status !== 200 && status !== 206) {
                upstreamRes.resume();
                return res.status(status || 502).send(`Upstream HTTP ${status}`);
            }

            res.status(status);
            const copyHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
            for (const h of copyHeaders) {
                const v = upstreamRes.headers[h];
                if (v) res.setHeader(h, v);
            }
            if (!upstreamRes.headers['content-type']) res.setHeader('Content-Type', mime);
            if (!upstreamRes.headers['accept-ranges']) res.setHeader('Accept-Ranges', 'bytes');
            res.setHeader('Cache-Control', 'no-store');

            const throttleTf = createVideoThrottleTransform();
            const cleanupStream = () => {
                try { throttleTf.destroy(); } catch { /* ignore */ }
            };
            res.on('close', cleanupStream);
            upstreamRes.on('error', () => {
                cleanupStream();
                if (!res.writableEnded) res.end();
            });
            return upstreamRes.pipe(throttleTf).pipe(res);
        } catch (err) {
            if (closed) return;
            if (!res.headersSent) return res.status(502).send(err?.message || 'Web stream failed');
            if (!res.writableEnded) res.end();
        }
    });

    router.post('/cache-status', express.json({ limit: '512kb' }), (req, res) => {
        const items = Array.isArray(req.body?.items) ? req.body.items : null;
        if (items) {
            const cachedPaths = [];
            for (const it of items) {
                if (!it || !it.path) continue;
                try {
                    if (it.sourceType === 'web') {
                        const targetUrl = String(it.webUrl || it.path || '').trim();
                        const ext = safeUrlExt(targetUrl) || '.mp4';
                        const dest = getWebCachePath(targetUrl, ext);
                        if (fs.existsSync(dest)) cachedPaths.push(it.path);
                    } else if (it.sourceType === 'smb') {
                        const cfg = parseSmbInput(it.smbUrl || '', Number(it.smbPort) || 445, '', '', '');
                        if (cfg) {
                            const ext = path.extname(it.path).toLowerCase() || '.mp4';
                            const dest = getSmbCachePath(cfg, it.path, ext);
                            if (fs.existsSync(dest)) cachedPaths.push(it.path);
                        }
                    } else if (it.sourceType === 'local') {
                        cachedPaths.push(it.path);
                    }
                } catch { /* ignore */ }
            }
            return res.json({ ok: true, cachedPaths });
        }

        const type = String(req.body?.type || '').trim();
        const sid = String(req.body?.sid || '').trim();
        const target = String(req.body?.p || req.body?.u || '').trim();
        if (!target || !sid) return res.json({ ok: true, status: 'none', progress: 0 });

        let dest = '';
        let activeMap = null;
        let queue = null;
        if (type === 'web') {
            const session = webSessions.get(sid);
            if (!session) return res.json({ ok: true, status: 'none', progress: 0 });
            const ext = safeUrlExt(target) || '.mp4';
            dest = getWebCachePath(target, ext);
            activeMap = webActiveDownloads;
            queue = webPrefetchQueue;
        } else if (type === 'smb') {
            const session = smbSessions.get(sid);
            if (!session) return res.json({ ok: true, status: 'none', progress: 0 });
            const ext = path.extname(target).toLowerCase() || '.mp4';
            dest = getSmbCachePath(session.cfg, target, ext);
            activeMap = smbActiveDownloads;
            queue = smbPrefetchQueue;
        } else {
            return res.json({ ok: true, status: 'cached', progress: 1 });
        }

        if (fs.existsSync(dest)) {
            let size = 0;
            try { size = fs.statSync(dest).size; } catch { /* ignore */ }
            return res.json({ ok: true, status: 'cached', downloadedBytes: size, totalSize: size, progress: 1, speedBps: 0 });
        }
        const partInfo = getPartialCacheInfo(dest);
        if (partInfo) {
            const progress = partInfo.totalSize > 0 ? Math.min(1, partInfo.prefixBytes / partInfo.totalSize) : 0;
            return res.json({
                ok: true,
                status: 'partial',
                downloadedBytes: partInfo.prefixBytes,
                totalSize: partInfo.totalSize,
                progress,
                speedBps: 0,
            });
        }
        const dl = activeMap?.get(dest);
        if (dl) {
            const totalSize = Number(dl.totalSize) || 0;
            const downloadedBytes = Number(dl.downloadedBytes) || 0;
            const progress = totalSize > 0 ? Math.min(1, downloadedBytes / totalSize) : 0;
            const elapsedSec = dl.startedAt ? Math.max(0.25, (Date.now() - dl.startedAt) / 1000) : 1;
            const speedBps = dl.speedBps || (downloadedBytes / elapsedSec);
            return res.json({
                ok: true,
                status: dl.done ? (dl.partial ? 'partial' : 'cached') : (dl.error ? 'error' : 'downloading'),
                downloadedBytes,
                totalSize,
                progress,
                speedBps: Math.round(speedBps),
                elapsedSec: Number(elapsedSec.toFixed(1)),
            });
        }
        if (queue?.some((t) => t.dest === dest)) {
            return res.json({ ok: true, status: 'queued', downloadedBytes: 0, totalSize: 0, progress: 0, speedBps: 0 });
        }
        return res.json({ ok: true, status: 'none', downloadedBytes: 0, totalSize: 0, progress: 0, speedBps: 0 });
    });

    router.post('/abort-cache', express.json({ limit: '64kb' }), (req, res) => {
        const type = String(req.body?.type || '').trim();
        const sid = String(req.body?.sid || '').trim();
        const target = String(req.body?.p || req.body?.u || '').trim();
        if (!target || !sid) return res.json({ ok: false });

        let dest = '';
        let activeMap = null;
        let queue = null;
        if (type === 'web') {
            const session = webSessions.get(sid);
            if (!session) return res.json({ ok: false });
            dest = getWebCachePath(target, safeUrlExt(target) || '.mp4');
            activeMap = webActiveDownloads;
            queue = webPrefetchQueue;
        } else if (type === 'smb') {
            const session = smbSessions.get(sid);
            if (!session) return res.json({ ok: false });
            dest = getSmbCachePath(session.cfg, target, path.extname(target).toLowerCase() || '.mp4');
            activeMap = smbActiveDownloads;
            queue = smbPrefetchQueue;
        } else {
            return res.json({ ok: false });
        }

        if (Array.isArray(queue)) {
            for (let i = queue.length - 1; i >= 0; i--) {
                if (queue[i]?.dest === dest) queue.splice(i, 1);
            }
        }
        const dl = activeMap?.get(dest);
        if (dl && !dl.done && !dl.error) {
            try { dl.abort?.(); } catch { /* ignore */ }
            return res.json({ ok: true, aborted: true });
        }
        return res.json({ ok: true, aborted: false });
    });

    router.get('/cache-config', async (_req, res) => {
        const stats = await getSmbCacheStats();
        return res.json({
            ok: true,
            ...stats,
            videoMaxKBps,
            videoGenMaxKBps,
            pausePrefetchDuringGen,
        });
    });

    router.post('/cache-config', express.json({ limit: '32kb' }), async (req, res) => {
        try {
            if (req.body?.clear === true) {
                try {
                    const files = await fs.promises.readdir(SMB_CACHE_DIR);
                    for (const name of files) {
                        if (name.includes('.tmp') || name.endsWith('.json')) continue;
                        await fs.promises.unlink(path.join(SMB_CACHE_DIR, name)).catch(() => {});
                    }
                } catch { /* ignore */ }
            }
            let cfgChanged = false;
            const maxMB = Number(req.body?.maxMB);
            if (Number.isFinite(maxMB) && maxMB >= 100 && maxMB <= 51200) {
                smbCacheMaxBytes = Math.round(maxMB) * 1024 * 1024;
                cfgChanged = true;
                await pruneSmbCache();
            }
            if (req.body?.videoMaxKBps !== undefined) {
                const v = Number(req.body.videoMaxKBps);
                if (Number.isFinite(v) && v >= 0 && v <= 102400) {
                    videoMaxKBps = Math.round(v);
                    cfgChanged = true;
                }
            }
            if (req.body?.videoGenMaxKBps !== undefined) {
                const v = Number(req.body.videoGenMaxKBps);
                if (Number.isFinite(v) && v >= 0 && v <= 102400) {
                    videoGenMaxKBps = Math.round(v);
                    cfgChanged = true;
                }
            }
            if (typeof req.body?.pausePrefetchDuringGen === 'boolean') {
                pausePrefetchDuringGen = req.body.pausePrefetchDuringGen;
                cfgChanged = true;
            }
            if (cfgChanged) {
                await fs.promises.writeFile(SMB_CACHE_CFG_FILE, JSON.stringify({
                    maxMB: Math.round(smbCacheMaxBytes / (1024 * 1024)),
                    videoMaxKBps,
                    videoGenMaxKBps,
                    pausePrefetchDuringGen,
                }), 'utf8').catch(() => {});
            }
            const stats = await getSmbCacheStats();
            return res.json({
                ok: true,
                ...stats,
                videoMaxKBps,
                videoGenMaxKBps,
                pausePrefetchDuringGen,
            });
        } catch (err) {
            return res.status(500).json({ ok: false, error: err?.message || 'cache-config failed' });
        }
    });

    // ===== 后端自更新：对比运行中的后端与随前端扩展下发的 server-plugin 内容哈希 =====
    const SELF_FILES = ['index.js', 'stream-resume.js', 'package.json', 'package-lock.json'];
    const hashDirFiles = (dir) => {
        const h = crypto.createHash('sha1');
        for (const f of SELF_FILES) {
            try { h.update(f + '\0'); h.update(fs.readFileSync(path.join(dir, f))); } catch { h.update('missing'); }
        }
        return h.digest('hex').slice(0, 12);
    };
    const findBundledPluginDir = () => {
        const roots = [process.cwd(), path.resolve(__dirname, '..', '..')];
        const cands = [];
        for (const r of roots) {
            cands.push(path.join(r, 'public', 'scripts', 'extensions', 'third-party', 'st-native-smooth', 'server-plugin'));
            try {
                const dataDir = path.join(r, 'data');
                for (const u of fs.readdirSync(dataDir)) cands.push(path.join(dataDir, u, 'extensions', 'st-native-smooth', 'server-plugin'));
            } catch { /* ignore */ }
        }
        let best = null;
        for (const c of cands) {
            try {
                if (!fs.existsSync(path.join(c, 'index.js'))) continue;
                if (path.resolve(c) === path.resolve(__dirname)) continue;
                const mt = fs.statSync(path.join(c, 'index.js')).mtimeMs;
                if (!best || mt > best.mt) best = { dir: c, mt };
            } catch { /* ignore */ }
        }
        return best ? best.dir : null;
    };
    const getSelfUpdateInfo = () => {
        const runningHash = hashDirFiles(__dirname);
        const bundledDir = findBundledPluginDir();
        const bundledHash = bundledDir ? hashDirFiles(bundledDir) : '';
        const gitManaged = fs.existsSync(path.join(__dirname, '.git'));
        return { runningHash, bundledHash, bundledDir, gitManaged, updateAvailable: !gitManaged && Boolean(bundledHash && bundledHash !== runningHash) };
    };

    router.post('/self-update', async (_req, res) => {
        try {
            const st = getSelfUpdateInfo();
            if (st.gitManaged) return res.json({ ok: true, updated: false, message: '后端由 Git 管理，酒馆启动时会自动更新' });
            if (!st.bundledDir) return res.status(404).json({ ok: false, error: '未找到随前端扩展下发的 server-plugin 目录，请先在扩展管理更新「酒馆伴侣」' });
            if (!st.updateAvailable) return res.json({ ok: true, updated: false, message: '后端已是最新' });
            let depsChanged = false;
            try { depsChanged = !fs.readFileSync(path.join(st.bundledDir, 'package.json')).equals(fs.readFileSync(path.join(__dirname, 'package.json'))); } catch { /* ignore */ }
            const copied = [];
            for (const f of SELF_FILES) {
                const src = path.join(st.bundledDir, f);
                if (!fs.existsSync(src)) continue;
                const dst = path.join(__dirname, f);
                const tmp = dst + '.st-ns-new';
                fs.copyFileSync(src, tmp);
                fs.renameSync(tmp, dst);
                copied.push(f);
            }
            return res.json({ ok: true, updated: true, copied, depsChanged, needRestart: true, newHash: hashDirFiles(__dirname) });
        } catch (err) {
            return res.status(500).json({ ok: false, error: err?.message || 'self-update failed' });
        }
    });

    router.get('/plugin-status', async (_req, res) => {
        try {
            const cacheStats = await getSmbCacheStats();
            const mem = process.memoryUsage();
            const activeSmbDownloads = Array.from(smbActiveDownloads.values()).filter((d) => !d.done && !d.error).length;
            const activeWebDownloads = Array.from(webActiveDownloads.values()).filter((d) => !d.done && !d.error).length;
            return res.json({
                ok: true,
                pluginVersion: info.version || '1.0.0',
                selfUpdate: (() => { try { const u = getSelfUpdateInfo(); return { runningHash: u.runningHash, bundledHash: u.bundledHash, updateAvailable: u.updateAvailable }; } catch { return null; } })(),
                nodeVersion: process.version,
                uptimeSec: Math.round(process.uptime()),
                memoryMB: {
                    rss: Math.round(mem.rss / (1024 * 1024)),
                    heapUsed: Math.round(mem.heapUsed / (1024 * 1024)),
                },
                cache: {
                    ...cacheStats,
                    activeSmbDownloads,
                    activeWebDownloads,
                    smbQueueLen: smbPrefetchQueue.length,
                    webQueueLen: webPrefetchQueue.length,
                },
                sessions: {
                    smbSessions: smbSessions.size,
                    webSessions: webSessions.size,
                    localSessions: localSessions.size,
                    activeGenJobs: streamResumeCtrl?.getStats?.().activeGenJobs || 0,
                },
                serverCaches: {
                    bgCacheSize: bgCache.size,
                    charCacheSize: charCache.size,
                    groupsCacheSize: groupsCache.size,
                    hasRenderedHtmlCache: renderedHtmlByUser.size > 0,
                },
            });
        } catch (err) {
            return res.status(500).json({ ok: false, error: err?.message || 'status failed' });
        }
    });

    router.post('/clear-cache', (_req, res) => {
        bgCache.clear();
        bgFoldersCache.clear();
        charCache.clear();
        groupsCache.clear();
        renderedHtmlByUser.clear();
        res.json({ ok: true, cleared: true });
    });
}

async function exit() {
    bgCache.clear();
    bgFoldersCache.clear();
    charCache.clear();
    groupsCache.clear();
    renderedHtmlByUser.clear();
    hooksInstalled = false;
    if (streamResumeCtrl) {
        await streamResumeCtrl.shutdown().catch(() => {});
        streamResumeCtrl = null;
    }
}

module.exports = {
    info,
    init,
    exit,
};
