'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const track = require('./course.json');
const html = fs.readFileSync(path.join(__dirname,'public/index.html'));
const compressed = zlib.gzipSync(html,{level:6});
const kit = path.join(__dirname,'public/horizon-coast-lan.zip');
const rooms = new Map(), retries = new Map();
const id = n => crypto.randomBytes(n).toString('hex');
const color = value => typeof value==='string' && /^#[a-f0-9]{6}$/i.test(value);
const clamp = (n,a,b) => Number.isFinite(n) ? Math.min(b,Math.max(a,n)) : 0;
const check = (ok,status,message) => { if(!ok)throw Object.assign(new Error(message),{status}); };
const digest = s => crypto.createHash('sha256').update(s).digest();
const admin = process.env.HC_ADMIN_PASSWORD ? digest(process.env.HC_ADMIN_PASSWORD) : null;
let attempts=0, nextWindow=0;
function makeCode(){
  const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do { code=Array.from(crypto.randomBytes(6),b=>alphabet[b & 31]).join(''); } while(rooms.has(code));
  return code;
}
function respawn(p,reset){
  if(reset)Object.assign(p,{ready:false,cruising:false,checkpoint:0,retired:false,finishMs:null,rank:p.slot+1});
  const last=track.gates[p.checkpoint-1];
  Object.assign(p,last?{x:last.x,z:last.z,a:last.a}:track.grid[p.slot],
    {speed:0,bodyY:null,bodyPitch:0,bodyRoll:0,rocketPower:0,wrecked:false,wreckBurst:null,posRev:p.posRev+1});
}
function member(room,body,now){
  const taken=new Set(room.members.map(m=>m.p.slot));
  const slot=track.grid.findIndex((_,i)=>!taken.has(i));
  check(slot>=0,409,'This room is full.');
  const name=typeof body.name==='string'?body.name.replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,24):'';
  const paint=color(body.color)?body.color:'#54b8dc';
  const appearance={paint};
  for(const key of ['hoodColor','roofColor','lowerColor','accent','livery','roofFinish','wheelStyle','rim','tireStyle']){
    const val=body.appearance?.[key];
    if(typeof val==='string'&&/^[a-zA-Z0-9#_-]{1,28}$/.test(val))appearance[key]=val;
  }
  const p={id:id(10),name:name||'Driver',slot,color:paint,appearance,
    vehicleModel:track.models.includes(body.vehicleModel)?body.vehicleModel:'coast',
    evStage:Math.trunc(clamp(body.evStage,0,4)),connected:true,posRev:0};
  respawn(p,true);
  const m={p,token:id(32),last:now,seq:0,burst:0};
  room.members.push(m);
  if(!room.hostId)room.hostId=p.id;
  return m;
}
function rank(room){
  const gap=p=>{
    const gate=track.gates[p.checkpoint];
    return gate?Math.hypot(p.x-gate.x,p.z-gate.z):0;
  };
  room.members.map(m=>m.p).sort((a,b)=>Number(a.retired)-Number(b.retired)||
    (a.finishMs??Infinity)-(b.finishMs??Infinity)||b.checkpoint-a.checkpoint||
    gap(a)-gap(b)||a.slot-b.slot).forEach((p,i)=>{p.rank=i+1;});
}
function refresh(room,now){
  for(const m of room.members){
    const elapsed=now-m.last;
    m.p.connected=elapsed<16000;
    if(!m.p.connected)m.p.ready=false;
    if(elapsed>45000&&room.phase!=='lobby'&&m.p.finishMs===null)m.p.retired=true;
  }
  room.members=room.members.filter(m=>now-m.last<90000);
  if(!room.members.length){rooms.delete(room.code);return;}
  if(!room.members.some(m=>m.p.id===room.hostId&&m.p.connected)){
    room.hostId=room.members.find(m=>m.p.connected)?.p.id??room.members[0].p.id;
  }
  if(room.phase==='countdown'&&now>=room.startAt)room.phase='racing';
  if(room.phase==='racing'){
    if(now-room.startAt>900000)for(const {p} of room.members)if(p.finishMs===null)p.retired=true;
    if(room.members.every(m=>m.p.retired||m.p.finishMs!==null))room.phase='results';
  }
  if(room.phase!=='lobby')rank(room);
}
function clean(){
  const now=Date.now();
  for(const room of rooms.values())refresh(room,now);
  for(const [key,item] of retries)if(item.expire<now||!rooms.has(item.room.code)||!item.room.members.includes(item.m))retries.delete(key);
}
setInterval(clean,10000).unref();
function snapshot(room,now,joined){
  refresh(room,now);
  const {code,publicMatch,hostId,phase,raceId,startAt}=room;
  return {serverNow:now,snapshot:{code,publicMatch,hostId,phase,raceId,startAt,players:room.members.map(m=>m.p)},
    ...(joined?{playerId:joined.p.id,token:joined.token}:{})};
}
function connect(code,op,body,now){
  clean();
  const key=typeof body.clientKey==='string'&&/^[a-f0-9]{32}$/i.test(body.clientKey)?op+':'+code+':'+body.clientKey:null;
  const old=key&&retries.get(key);
  if(old){old.m.last=now;return snapshot(old.room,now,old.m);}
  let room;
  if(op==='join'){
    room=rooms.get(code);
    check(room,404,'Room not found. Check the code.');
    check(room.phase==='lobby',409,'This race has already started.');
  }else{
    if(op==='match')room=Array.from(rooms.values()).find(r=>r.publicMatch&&r.phase==='lobby'&&r.members.length<8&&r.members.some(m=>m.p.connected));
    if(!room){
      check(rooms.size<256,503,'All rooms are busy. Try again soon.');
      room={code:makeCode(),publicMatch:op==='match',raceId:0,startAt:null,phase:'lobby',members:[]};
      rooms.set(room.code,room);
    }
  }
  const m=member(room,body,now);
  if(key)retries.set(key,{m,room,expire:now+90000});
  return snapshot(room,now,m);
}
// Check the same directed gate segment as the browser, interpolating between reports.
function crosses(p,v,g){
  const x=Math.sin(g.a),z=Math.cos(g.a);
  const a=(p.x-g.x)*x+(p.z-g.z)*z,b=(v.x-g.x)*x+(v.z-g.z)*z;
  if(a>0||b<=0||b-a<.0001)return false;
  const t=-a/(b-a);
  return Math.abs((p.x+(v.x-p.x)*t-g.x)*z-(p.z+(v.z-p.z)*t-g.z)*x)<=15;
}
function move(r,m,b,now){
  const p=m.p,v=b.pose;
  if(r.phase==='lobby'&&typeof b.cruising==='boolean')p.cruising=b.cruising;
  if(!v||b.raceId!==r.raceId||v.posRev!==p.posRev||p.retired||p.finishMs!==null||
    !(r.phase==='racing'||(r.phase==='lobby'&&p.cruising))||!Number.isSafeInteger(b.seq)||b.seq<=m.seq)return;
  if(![v.x,v.z,v.a,v.speed].every(Number.isFinite))return;
  m.seq=b.seq;
  if(v.x<track.west-5||v.x>track.east+5||v.z<track.south-5||v.z>track.north+5){respawn(p,false);return;}
  if(r.phase==='racing'){
    if(Math.hypot(v.x-p.x,v.z-p.z)>25+Math.max(0,now-(m.poseTime||r.startAt))*.22){p.posRev++;m.poseTime=now;return;}
    if(crosses(p,v,track.gates[p.checkpoint])){
      p.checkpoint++;
      if(p.checkpoint===track.gates.length)p.finishMs=now-r.startAt;
    }
  }
  m.poseTime=now;
  const wrecked=v.wrecked===true;
  const bodyY=Number.isFinite(v.bodyY)?clamp(v.bodyY,-80,1200):null;
  Object.assign(p,{x:v.x,z:v.z,a:Math.atan2(Math.sin(v.a),Math.cos(v.a)),bodyY,
    bodyRoll:clamp(v.bodyRoll,-7,7),bodyPitch:clamp(v.bodyPitch,-7,7),rocketPower:clamp(v.rocketPower,0,1),
    speed:p.finishMs===null?clamp(v.speed,0,240):0});
  if(wrecked&&!p.wrecked)p.wreckBurst={id:++m.burst,at:now,x:p.x,y:p.bodyY,z:p.z,a:p.a};
  p.wrecked=wrecked;
}
function api(url,b,now){
  if(url==='/api/admin/unlock'){
    check(admin,403,'Admin access is disabled on this server.');
    if(now>=nextWindow){attempts=0;nextWindow=now+60000;}
    check(++attempts<=12,429,'Please try again later.');
    check(typeof b.password==='string'&&crypto.timingSafeEqual(digest(b.password),admin),403,'Access denied.');
    return {unlocked:true};
  }
  if(url==='/api/rooms/create'||url==='/api/rooms/match')return connect('',url.split('/').pop(),b,now);
  const route=/^\/api\/rooms\/([A-Z0-9]{6})\/(join|leave|ready|start|reset|sync|rescue)$/.exec(url);
  check(route,404,'Unknown route.');
  const [,code,op]=route;
  if(op==='join')return connect(code,op,b,now);
  const r=rooms.get(code);
  check(r,404,'Room has closed.');
  const m=r.members.find(m=>m.token===b.token);
  check(m&&now-m.last<90000,401,'Session expired.');
  m.last=now;refresh(r,now);
  if(op==='leave'){
    r.members=r.members.filter(item=>item!==m);
    refresh(r,now);return {ok:true};
  }
  const p=m.p;
  if(op==='sync')move(r,m,b,now);
  if(op==='ready'){
    check(r.phase==='lobby',409,'Race already in progress.');
    p.ready=b.ready===true;
  }
  if(op==='start'||op==='reset'){
    check(r.hostId===p.id,403,'Only the host can do this.');
    if(op==='start'){
      check(r.phase==='lobby',409,'Race already started.');
      const active=r.members.filter(m=>m.p.connected);
      check(active.length>=2&&active.every(m=>m.p.ready),409,'At least two drivers must be ready and everyone must confirm.');
      r.members=active;r.raceId++;r.startAt=now+3500;r.phase='countdown';
    }else{
      check(r.phase==='results',409,'Finish the race first.');
      r.startAt=null;r.phase='lobby';
    }
    r.members.forEach((item,i)=>{item.p.slot=i;respawn(item.p,true);item.poseTime=r.startAt;});
  }
  if(op==='rescue'&&b.raceId===r.raceId&&!p.retired&&p.finishMs===null){
    respawn(p,false);m.poseTime=now;
  }
  return snapshot(r,now);
}
const server=http.createServer(async (req,res)=>{
  const url=req.url.split('?')[0];
  const send=(status,data)=>{
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
    res.end(JSON.stringify(data));
  };
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','same-origin');
  try{
    if(req.method==='GET'||req.method==='HEAD'){
      if(url==='/healthz')return send(200,{ok:true});
      if(url==='/api/info')return send(200,{lan:!fs.existsSync(kit),version:'49.8'});
      if(url==='/'||url==='/index.html'){
        const gzip=/\bgzip\b/i.test(req.headers['accept-encoding']||'');
        const bytes=gzip?compressed:html;
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Length':bytes.length,
          'Cache-Control':'no-cache',Vary:'Accept-Encoding',...(gzip?{'Content-Encoding':'gzip'}:{})});
        return res.end(bytes);
      }
      if(url==='/horizon-coast-lan.zip'&&fs.existsSync(kit)){
        res.writeHead(200,{'Content-Type':'application/zip','Content-Disposition':'attachment; filename="horizon-coast-lan.zip"'});
        if(req.method==='HEAD')return res.end();
        const stream=fs.createReadStream(kit);
        stream.on('error',()=>res.destroy());return stream.pipe(res);
      }
      return send(404,{error:'Not found.'});
    }
    check(req.method==='POST',405,'Use POST.');
    check(/^application\/json(?:;|$)/i.test(req.headers['content-type']||''),415,'Expected JSON.');
    if(req.headers.origin)check(new URL(req.headers.origin).host===req.headers.host,403,'Invalid origin.');
    let body='';
    req.setEncoding('utf8');
    for await(const chunk of req){body+=chunk;check(body.length<=8192,413,'Payload too large.');}
    const b=JSON.parse(body);
    check(b&&typeof b==='object'&&!Array.isArray(b),400,'Invalid body.');
    send(200,api(url,b,Date.now()));
  }catch(e){
    const status=e.status||(e instanceof SyntaxError||e instanceof TypeError?400:500);
    send(status,{error:e.status?e.message:'Invalid request.'});
  }
});
if(require.main===module){
  const port=Number(process.env.PORT||10000);
  server.listen(port,'0.0.0.0',()=>console.log('Horizon Coast listening on port '+server.address().port));
  process.on('SIGTERM',()=>server.close());
}
module.exports={server,api};
