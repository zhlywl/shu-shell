'use strict';
const http=require('node:http');const fs=require('node:fs');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const send=(m,p)=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:m,params:p||{}}))});
const ev=e=>send('Runtime.evaluate',{expression:e,awaitPromise:true,returnByValue:true}).then(r=>r.result&&r.result.result?r.result.result.value:undefined);
await ev("(async()=>{await patchCfg({downloadDir:'D:\\\\下载\\\\枢',preconnect:true});openSettings();document.getElementById('adProbeUrl').value='https://hm.baidu.com/hm.js';document.getElementById('adProbe').click();return 1})()");
await sleep(900);
await ev("document.querySelector('.drawer .body')&&(document.querySelector('.drawer .body').scrollTop=700);1");
await sleep(500);
const r=await send('Page.captureScreenshot',{format:'png'});
fs.writeFileSync('/home/user/Doubao/chats/38459601546660610/shu-预连接与试地址-v16.png',Buffer.from(r.result.data,'base64'));
console.log('ok');ws.close();process.exit(0)})();
