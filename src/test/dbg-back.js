'use strict';
const http=require('node:http');
const CDP=9333;const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(CDP);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:JSON.stringify(r));
const victim=await ev(`(()=>{const t=state.tabs.find(x=>x._discarded && x.url.includes('/page.html'));return t?{id:t.id,url:t.url,title:t.title}:null})()`);
console.log('victim',JSON.stringify(victim));
if(victim){
  console.log('activate ->',await ev(`(()=>{try{activate(${JSON.stringify(victim.id)});return 'ok'}catch(e){return 'ERR '+e.message}})()`));
  await sleep(3000);
  console.log('state',await ev(`(()=>{const t=state.tabs.find(x=>x.id===${JSON.stringify(victim.id)});return JSON.stringify({view:!!t.view,conn:t.view?t.view.isConnected:null,ready:t._viewReady,loaded:t.loadedUrl,loadMs:t._loadMs,wait:t._wantUrl,disc:t._discarded,active:state.activeId===t.id})})()`));
  console.log('text',await ev(`(async()=>{const t=state.tabs.find(x=>x.id===${JSON.stringify(victim.id)});if(!t||!t.view)return 'no view';try{return (await t.view.executeJavaScript('document.title+" | "+(document.body?document.body.innerText.slice(0,30):"")')).slice(0,60)}catch(e){return 'ERR '+e.message}})()`));
}
ws.close();process.exit(0)})();
