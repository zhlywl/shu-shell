'use strict';
const http=require('node:http');
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:JSON.stringify(r.result).slice(0,300));
console.log(await ev(`JSON.stringify(state.tabs.map(t=>{const v=t.view;if(!v)return {no:1};const wv=v.querySelector('webview');const vr=v.getBoundingClientRect();const wr=wv?wv.getBoundingClientRect():null;return {u:(t.url||'').slice(-14),vdisp:getComputedStyle(v).display,vw:Math.round(vr.width),wv:wr?[Math.round(wr.x),Math.round(wr.width),Math.round(wr.height)]:null,cs:wv?getComputedStyle(wv).width+'/'+getComputedStyle(wv).height+'/'+getComputedStyle(wv).flex:'-',attr:wv?wv.getAttribute('style'):''}}))`));
ws.close();process.exit(0)})();
