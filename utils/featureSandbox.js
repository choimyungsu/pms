/**
 * 기능설명 HTML 샌드박스 유틸
 *
 * 기능설명 문서의 원본 HTML 은 "불투명 origin(opaque origin)" 샌드박스 iframe 에서 실행된다.
 *  - sandbox 속성(allow-scripts, allow-same-origin 없음) 또는
 *    응답 헤더 CSP `sandbox allow-scripts ...` 로 격리하면
 *    window.localStorage / window.sessionStorage 접근이 SecurityError 를 던진다.
 *  - 문서 스크립트가 초기화(DOMContentLoaded) 단계에서 저장소를 읽다가 예외로 죽으면
 *    그 뒤에 실행되어야 할 차트 생성 / 목록 렌더링까지 전부 멈춘다.
 *
 * 그래서 문서의 스크립트보다 먼저 실행되는 아주 작은 스크립트를 <head> 시작 지점에 끼워 넣어,
 *  - 저장소 접근이 막혀 있는 경우에만 메모리 기반 저장소(localStorage/sessionStorage)로 대체한다.
 *  - 정상 접근이 가능한 환경(같은 origin)에서는 아무 것도 바꾸지 않는다.
 *
 * 주의: 저장소는 메모리에만 있으므로 새로고침하면 초기화된다(샌드박스 격리 유지).
 */

const STORAGE_SHIM_MARKER = 'data-fe-sandbox-shim';

const STORAGE_SHIM = `(function(){try{var ok=false;try{window.localStorage.getItem('__fe_probe__');ok=true;}catch(e){ok=false;}if(ok)return;var data={};var store={getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(data,k)?data[k]:null;},setItem:function(k,v){data[String(k)]=String(v);},removeItem:function(k){delete data[String(k)];},clear:function(){data={};},key:function(i){var ks=Object.keys(data);return(i>=0&&i<ks.length)?ks[i]:null;}};try{Object.defineProperty(store,'length',{get:function(){return Object.keys(data).length;}});}catch(e){}try{Object.defineProperty(window,'localStorage',{configurable:true,get:function(){return store;}});}catch(e){}try{Object.defineProperty(window,'sessionStorage',{configurable:true,get:function(){return store;}});}catch(e){}}catch(e){}})();`;

// HTML 에 스니펫을 <head> 시작 직후(없으면 <body> 앞, 그것도 없으면 DOCTYPE 뒤)에 끼워 넣는다.
function injectIntoHead(html, snippet) {
    const s = String(html === null || html === undefined ? '' : html);
    if (!snippet) return s;

    const head = /<head\b[^>]*>/i.exec(s);
    if (head) {
        const at = head.index + head[0].length;
        return s.slice(0, at) + '\n' + snippet + s.slice(at);
    }
    const body = /<body\b[^>]*>/i.exec(s);
    if (body) {
        return s.slice(0, body.index) + snippet + '\n' + s.slice(body.index);
    }
    const doctype = /^\s*<!doctype[^>]*>/i.exec(s);
    if (doctype) {
        const at = doctype[0].length;
        return s.slice(0, at) + '\n' + snippet + s.slice(at);
    }
    return snippet + '\n' + s;
}

// 샌드박스 원본 보기용: 저장소 가드 스크립트를 주입한 HTML 을 돌려준다.
function injectStorageShim(html) {
    const s = String(html === null || html === undefined ? '' : html);
    if (!s || s.includes(STORAGE_SHIM_MARKER)) return s;
    const snippet = '<script ' + STORAGE_SHIM_MARKER + '="1">' + STORAGE_SHIM + '</script>';
    return injectIntoHead(s, snippet);
}

module.exports = {
    STORAGE_SHIM,
    STORAGE_SHIM_MARKER,
    injectIntoHead,
    injectStorageShim
};
