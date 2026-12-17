'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const fs=require('node:fs');
const {api,server}=require('./server');
const {gates}=require('./course');
test('Game, room API, two-player free roam, authentication and countdown',async t=>{
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port;
  const post=async(path,b,status=200)=>{
    const r=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:base},body:JSON.stringify(b)});
    assert.equal(r.status,status,path);return r.json();
  };
  for(const url of ['/','/index.html','/?room=ABCDE2']){
    const r=await fetch(base+url);assert.equal(r.status,200);
    assert.equal(await r.text(),fs.readFileSync(__dirname+'/public/index.html','utf8'));
  }
  assert.equal((await fetch(base+'/healthz')).status,200);
  assert.equal((await fetch(base+'/server.js')).status,404);
  const body={name:'One',clientKey:'d'.repeat(32)};
  const a=await post('/api/rooms/create',body);
  assert.equal((await post('/api/rooms/create',body)).token,a.token);
  const path='/api/rooms/'+a.snapshot.code+'/';
  const b=await post(path+'join',{name:'Two'});
  assert.equal(b.snapshot.players.length,2);assert(!JSON.stringify(b.snapshot).includes(a.token));
  await post(path+'sync',{token:'wrong'},401);
  await post(path+'start',{token:a.token},409);
  const v=await post(path+'sync',{token:a.token,raceId:0,cruising:true,seq:1,pose:{x:-420,z:2011,a:0,speed:15,posRev:1}});
  assert.equal(v.snapshot.players[0].x,-420);
  for(const player of [a,b])await post(path+'ready',{token:player.token,ready:true});
  await post(path+'start',{token:b.token},403);
  assert.equal((await post(path+'start',{token:a.token})).snapshot.phase,'countdown');
  await post(path+'leave',{token:a.token});
  assert.equal((await post(path+'sync',{token:b.token})).snapshot.hostId,b.playerId);
  await post(path+'leave',{token:b.token});
});
test('Public matching, 12 gates, standings, results, reset and rescue',()=>{
  let now=Date.now();
  const a=api('/api/rooms/match',{name:'One'},now),b=api('/api/rooms/match',{name:'Two'},now);
  assert.equal(a.snapshot.code,b.snapshot.code);
  const act=(m,op,data={})=>api('/api/rooms/'+a.snapshot.code+'/'+op,{token:m.token,...data},now).snapshot;
  for(const player of [a,b])act(player,'ready',{ready:true});
  const r=act(a,'start');now=r.startAt+1;
  assert.equal(act(b,'sync').phase,'racing');
  let seq=0,s;
  for(const [i,g] of gates.entries()){
    for(const offset of [-2,2]){
      now+=offset<0?7000:115;
      for(const player of [a,b]){
        s=act(player,'sync',{raceId:r.raceId,seq:++seq,pose:{posRev:2,speed:35,x:g.x+offset*Math.sin(g.a),z:g.z+offset*Math.cos(g.a),a:g.a}});
        now+=5;
      }
    }
    assert.equal(s.players[0].checkpoint,i+1);assert.equal(s.players[1].checkpoint,i+1);
  }
  assert.equal(s.phase,'results');assert(s.players[0].finishMs<s.players[1].finishMs);
  assert.equal(s.players[0].rank,1);
  assert.equal(act(a,'reset').phase,'lobby');
  assert.equal(act(a,'rescue',{raceId:1}).players[0].posRev,4);
  act(b,'leave');act(a,'leave');
});
