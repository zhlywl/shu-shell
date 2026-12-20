'use strict';
const http=require('node:http');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:JSON.stringify(r).slice(0,300));
await ev("(async()=>{const t=state.tabs.find(x=>x.url.includes('/dl.html'));activate(t.id);return 1})()");
await sleep(500);
console.log('tab', await ev("JSON.stringify({url:(activeTab()||{}).url,title:(activeTab()||{}).title,isStart:isStart((activeTab()||{}).url)})"));
console.log('add', await ev("(addBookmark(),'ok')"));
await sleep(600);
console.log('cfg', await ev("JSON.stringify(state.cfg.bookmarks)"));
console.log('status', await ev("$('statusLoad').textContent"));
console.log('raw', await ev("window.shu.getSettings().then? 'promise' : 'x'"));
console.log('saved', await ev("(async()=>JSON.stringify((await window.shu.getSettings()).bookmarks))()"));
ws.close();process.exit(0)})();
