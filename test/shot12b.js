'use strict';
const http=require('node:http');
const fs=require('node:fs');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const send=(m,p)=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:m,params:p||{}}))});
const ev=expr=>send('Runtime.evaluate',{expression:expr,awaitPromise:true,returnByValue:true}).then(r=>r.result&&r.result.result?r.result.result.value:undefined);
// 只留起始页 + 下载页
await ev(`(async()=>{state.tabs.slice().forEach(t=>{if(!t.url.includes('start.html')&&!t.url.includes('/dl.html'))closeTab(t.id)});await patchCfg({bookmarks:[{title:'本地慢源 · 下载页',url:'http://127.0.0.1:28124/dl.html'},{title:'开源中国',url:'https://www.oschina.net/'},{title:'国家统计局',url:'https://www.stats.gov.cn/'}],downloads:true,downloadGuard:true,autoDetect:true});const t=state.tabs.find(x=>x.url.includes('/dl.html'));if(t)activate(t.id);return 1})()`);
await sleep(1200);
await ev("(async()=>{const t=state.tabs.find(x=>x.url.includes('/dl.html'));if(t)await t.view.executeJavaScript(\"document.getElementById('real').click()\");return 1})()");
await sleep(2500);
const r=await send('Page.captureScreenshot',{format:'png'});
fs.writeFileSync('/home/user/Doubao/chats/38459601546660610/shu-收藏栏与下载条-v12.png',Buffer.from(r.result.data,'base64'));
console.log('ok');
ws.close();process.exit(0)})();
