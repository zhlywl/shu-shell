'use strict';
const http=require('node:http');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:'');
const v=await ev("(()=>{const t=state.tabs.find(x=>x._discarded&&x.url.includes('/page.html'));return t?t.id:null})()");
console.log('victim',v);
const t0=Date.now();
await ev(`activate(${JSON.stringify(v)})`);
for(let i=0;i<60;i++){
  await sleep(60);
  const txt=await ev(`(async()=>{const t=state.tabs.find(x=>x.id===${JSON.stringify(v)});if(!t||!t.view)return '';try{return await t.view.executeJavaScript('document.body?document.body.innerText.slice(0,30):""')}catch(e){return ''}})()`);
  if(/page\.html/.test(txt||'')){console.log('离线切回成功',Date.now()-t0+'ms',JSON.stringify(txt.replace(/\s+/g,' ')));break}
  if(i===59)console.log('失败',JSON.stringify(txt));
}
ws.close();process.exit(0)})();
