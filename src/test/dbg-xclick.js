'use strict';
const http=require('node:http');
const {execSync}=require('node:child_process');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:undefined);
const U='http://127.0.0.1:28124/blank.html?x=z'+Date.now();
await ev(`addTab(${JSON.stringify(U)},'speed')`); await sleep(2200);
await ev("(async()=>{const t=state.tabs.find(x=>x.url.includes('blank.html?x=z'));activate(t.id);const r=t.view.getBoundingClientRect();window.__vy=r.y;return 1})()"); await sleep(700);
const vy=await ev("window.__vy");
console.log('before', await ev("state.tabs.length"), 'vy', vy);
// 元素在 guest 内 (8..86, 9..26) → 屏幕 (47, vy+17)
execSync(`DISPLAY=:99.0 xdotool mousemove 47 ${Math.round(vy+17)} click 1`,{stdio:'ignore'});
await sleep(3200);
console.log('after', await ev("state.tabs.length+' :: '+state.tabs.map(t=>(t.url||'').split('/').pop().slice(0,34)).join(' | ')"));
execSync(`DISPLAY=:99.0 xdotool mousemove 200 ${Math.round(vy+17)} click 1`,{stdio:'ignore'});
await sleep(2500);
console.log('final', await ev("state.tabs.length+' :: '+state.tabs.map(t=>(t.url||'').split('/').pop().slice(0,34)).join(' | ')"));
ws.close();process.exit(0)})();
