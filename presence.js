(() => {
'use strict';
const HUB_ID='md-presence-admin-v1';
const TICK_MS=4000;
const STALE_MS=27000;
const $=id=>document.getElementById(id);
const panel=$('adminPanel'),setup=$('setup'),controls=document.querySelector('.controls');
const adminStatus=$('adminStatus'),metrics=$('adminMetrics'),roomRows=$('adminRoomRows');
const password=$('password');
const reports=new Map(),connections=new Set();
let adminMode=false,adminPeer=null,adminViewer=false,adminConnection=null;
let reporterPeer=null,reporterConnection=null,reporterLastDial=0,reporterLastSent=0;
let roomPrimary=null,roomTag=null,roomGeneration=0,mediaConnected=false,mediaPeerId=null;
let lastAdminConnection=0,lastSnapshot=null,adminLastDial=0;
let adminCreatedAt=0,adminRecoveredAt=0,viewerLastRequestedAt=0,reporterCreatedAt=0;
const session=(()=>{
try {
  let id=sessionStorage.getItem('muckyducky-presence-tab-v1');
  if(!id){id=crypto.randomUUID();sessionStorage.setItem('muckyducky-presence-tab-v1',id);}
  return id;
} catch {return crypto.randomUUID?.()||Math.random().toString(36).slice(2);}
})();
function setStatus(s){adminStatus.textContent=s;}
function clearReporter(){
  if(reporterConnection){try{if(reporterConnection.open)reporterConnection.send({type:'leave',session});}catch{}}
  try{reporterConnection?.close();}catch{}
  reporterConnection=null;
  try{reporterPeer?.destroy();}catch{}
  reporterPeer=null;reporterLastDial=0;reporterLastSent=0;reporterCreatedAt=0;
}
function onPresence(d){
  const next=typeof d?.room==='string'&&/^md-[a-f0-9]{42}-a$/.test(d.room)?d.room:null;
  const previousConnected=mediaConnected,previousPeerId=mediaPeerId;
  mediaConnected=!!d?.connected;
  mediaPeerId=typeof d?.peerId==='string'&&(/^md-[a-f0-9]{42}-[a-f]$/.test(d.peerId)||/^md-[a-f0-9]{32}-r-[a-z0-9-]+$/.test(d.peerId))?d.peerId:null;
  if(next===roomPrimary){if(previousConnected!==mediaConnected||previousPeerId!==mediaPeerId)sendReport();return;}
  roomPrimary=next;roomTag=null;
  const generation=++roomGeneration;
  clearReporter();
  if(!next)return;
  crypto.subtle.digest('SHA-256',new TextEncoder().encode('muckyducky-admin-room-tag-v1|'+next))
    .then(bytes=>{
      if(generation!==roomGeneration||!roomPrimary)return;
      roomTag=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('').slice(0,20);
      ensureReporter();
    }).catch(()=>{});
}
function sendReport(){
  if(!reporterConnection?.open||!roomTag)return;
  try {
    reporterConnection.send({type:'presence',session,room:roomTag,connected:mediaConnected,peerId:mediaPeerId});
    reporterLastSent=Date.now();
  }catch{}
}
function ensureReporter(){
  if(adminMode||!roomTag)return;
  // Mobile Safari may leave a PeerJS socket half-open after suspension.
  if(reporterPeer&&!reporterPeer.open&&reporterCreatedAt&&Date.now()-reporterCreatedAt>20000){
    clearReporter();
  }
  if(reporterPeer?.disconnected&&!reporterPeer.destroyed){
    try{reporterPeer.reconnect();}catch{}
  }
  if(!reporterPeer||reporterPeer.destroyed){
    try{reporterPeer=new Peer(undefined,{debug:0});reporterCreatedAt=Date.now();}catch{return;}
    const p=reporterPeer;
    p.on('open',()=>{if(reporterPeer===p)ensureReporter();});
    p.on('error',e=>{
      if(reporterPeer!==p)return;
      if(e.type==='peer-unavailable'){try{reporterConnection?.close();}catch{} reporterConnection=null;return;}
      if(['network','server-error','socket-error','socket-closed'].includes(e.type)){
        try{p.destroy();}catch{} if(reporterPeer===p){reporterPeer=null;reporterConnection=null;}
      }
    });
    p.on('disconnected',()=>{if(reporterPeer===p&&!p.destroyed)try{p.reconnect();}catch{}});
    return;
  }
  if(!reporterPeer.open)return;
  if(reporterConnection?.open){if(Date.now()-reporterLastSent>=TICK_MS)sendReport();return;}
  if(reporterConnection&&Date.now()-reporterLastDial<9000)return;
  try{reporterConnection?.close();}catch{}
  reporterConnection=null;
  if(Date.now()-reporterLastDial<9000)return;
  reporterLastDial=Date.now();
  try{
    const c=reporterPeer.connect(HUB_ID,{reliable:true});
    reporterConnection=c;
    c.on('open',()=>{if(reporterConnection===c)sendReport();});
    c.on('close',()=>{if(reporterConnection===c)reporterConnection=null;});
    c.on('error',()=>{if(reporterConnection===c)reporterConnection=null;});
  }catch{reporterConnection=null;}
}
function liveEntries(){
  const now=Date.now();
  for(const [key,value] of reports)if(now-value.at>STALE_MS)reports.delete(key);
  return [...reports.values()];
}
function snapshotFromReports(){
  const byRoom=new Map();
  const all=liveEntries();
  for(const r of all){
    const row=byRoom.get(r.room)||{room:r.room,participants:0,connected:0,latest:0,waitingPeers:[],callPeers:[],missingIds:0};
    row.participants++;if(r.connected)row.connected++;
    if(r.peerId)(r.connected?row.callPeers:row.waitingPeers).push(r.peerId);else row.missingIds++;
    row.latest=Math.max(row.latest,r.at);
    byRoom.set(r.room,row);
  }
  return {type:'snapshot',rooms:[...byRoom.values()].sort((a,b)=>a.room.localeCompare(b.room)),
    participants:all.length,connected:all.filter(x=>x.connected).length,updated:Date.now()};
}
async function joinReportedRoom(roomTag){
  if(typeof roomTag!=='string'||!/^[a-f0-9]{20}$/.test(roomTag))return;
  const typed=window.prompt('Enter this room\'s shared password to join:');
  if(typed===null)return;
  if(typed.length<4){setStatus('Room password must contain at least 4 characters.');return;}
  try{
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('muckyducky-private-room-v2\u0000'+typed));
    const hash=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
    const roomPrimary='md-'+hash.slice(0,42)+'-a';
    const check=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('muckyducky-admin-room-tag-v1|'+roomPrimary));
    const computed=Array.from(new Uint8Array(check),b=>b.toString(16).padStart(2,'0')).join('').slice(0,20);
    if(computed!==roomTag){setStatus('That password does not match the selected room.');return;}
    closeAdmin();
    window.dispatchEvent(new CustomEvent('muckyducky:admin-room-join',{detail:{roomPrimary}}));
  }catch{setStatus('Unable to verify the room password in this browser.');}
}
function render(snapshot){
  if(!adminMode||!snapshot)return;
  const rooms=Array.isArray(snapshot.rooms)?snapshot.rooms:[];
  const participants=Number(snapshot.participants)||0,connected=Number(snapshot.connected)||0;
  // "Collecting room reports" was a permanent message even after reports arrived.
  // Explain the real collector state, including genuinely empty snapshots.
  if(adminPeer?.open){
    if(participants){
      setStatus('Live — '+rooms.length+' room'+(rooms.length===1?'':'s')+
        ', '+participants+' participant'+(participants===1?'':'s')+
        ' reporting ('+connected+' in calls).');
    }else{
      setStatus('Live — 0 rooms reporting. Other browsers must have this site open to appear.');
    }
  }
  const soloUnverified=rooms.filter(r=>r.participants===1&&r.connected===1).length;
  const counts=[['Rooms reporting',rooms.length],['Rooms with call reports',rooms.filter(r=>(r.connected||0)>0).length],
    ['Participants reporting',participants],['Reporting a call',connected],['Reporting waiting',Math.max(0,participants-connected)],
    ['Solo call reports (unverified)',soloUnverified]];
  metrics.replaceChildren();
  for(const [title,count] of counts){
    const div=document.createElement('div');div.className='adminMetric';
    const value=document.createElement('strong');value.textContent=String(count);
    const label=document.createElement('span');label.textContent=title;
    div.append(value,label);metrics.append(div);
  }
  roomRows.replaceChildren();
  if(rooms.length===0){
    const row=document.createElement('tr'),cell=document.createElement('td');
    cell.colSpan=4;
    cell.textContent='No room activity reported yet. Existing callers must load this version for tracking.';
    row.append(cell);roomRows.append(row);
  } else {
    rooms.forEach((r,i)=>{
      const row=document.createElement('tr');
      const items=['Room '+(i+1),String(r.participants||0),String(r.connected||0),String(Math.max(0,(r.participants||0)-(r.connected||0)))];
      for(const value of items){const cell=document.createElement('td');cell.textContent=value;row.append(cell);}
      row.title='Anonymous room tag: '+String(r.room||'').slice(0,8);
      roomRows.append(row);
      if(r.participants>0&&r.participants<3&&((r.waitingPeers||[]).length+(r.callPeers||[]).length)>0){
        const actionRow=document.createElement('tr'),cell=document.createElement('td'),button=document.createElement('button');
        cell.colSpan=4;
        button.type='button';button.textContent='Join room';
        button.addEventListener('click',()=>joinReportedRoom(r.room));
        cell.append(button);actionRow.append(cell);roomRows.append(actionRow);
      }
      for(const id of [...(r.waitingPeers||[]),...(r.callPeers||[])]){
        if(typeof id!=='string'||!/^md-[a-f0-9]{42}-[a-f]$/.test(id)&&!/^md-[a-f0-9]{32}-r-[a-z0-9-]+$/.test(id))continue;
        const actionRow=document.createElement('tr'),cell=document.createElement('td'),button=document.createElement('button');
        cell.colSpan=4;
        button.type='button';button.textContent=(r.callPeers||[]).includes(id)?'Attempt rejoin to reported call':'Join waiting participant';
        button.addEventListener('click',()=>{
          closeAdmin();
          window.dispatchEvent(new CustomEvent('muckyducky:admin-join',{detail:{peerId:id}}));
        });
        cell.append(button);actionRow.append(cell);roomRows.append(actionRow);
      }
      if(r.missingIds>0){
        const explanationRow=document.createElement('tr'),cell=document.createElement('td');
        cell.colSpan=4;
        cell.textContent=r.missingIds+' reporting browser(s) did not provide a calling ID (older code or offline signaling). Cannot dial via admin; use the original room password.';
        explanationRow.append(cell);roomRows.append(explanationRow);
      }
      if(r.participants===1&&r.connected===1){
        const cautionRow=document.createElement('tr'),cell=document.createElement('td');
        cell.colSpan=4;
        cell.textContent='Unverified: this browser reports a call, but no second reporter is visible. Could be an old or interrupted connection.';
        cautionRow.append(cell);roomRows.append(cautionRow);
      }
    });
  }
}
function broadcast(){
  if(!adminMode||adminViewer)return;
  const snapshot=snapshotFromReports();
  render(snapshot);
  for(const c of connections)if(c.open)try{c.send(snapshot);}catch{}
}
function onHostConnection(c){
  connections.add(c);
  c.on('open',()=>{try{c.send(snapshotFromReports());}catch{}});
  c.on('data',m=>{
    if(!m||typeof m!=='object')return;
    if(m.type==='presence'&&typeof m.session==='string'&&m.session.length<=100&&/^[a-f0-9]{20}$/.test(m.room||'')){
      reports.set(m.session,{room:m.room,connected:!!m.connected,peerId:typeof m.peerId==='string'&&(/^md-[a-f0-9]{42}-[a-f]$/.test(m.peerId)||/^md-[a-f0-9]{32}-r-[a-z0-9-]+$/.test(m.peerId))?m.peerId:null,at:Date.now()});
      broadcast();
    }else if(m.type==='leave'&&typeof m.session==='string'){
      reports.delete(m.session);broadcast();
    }else if(m.type==='view'){try{c.send(snapshotFromReports());}catch{}}
  });
  c.on('close',()=>connections.delete(c));
  c.on('error',()=>connections.delete(c));
}
function stopAdminPeer(){
  try{adminConnection?.close();}catch{} adminConnection=null;
  try{adminPeer?.destroy();}catch{}adminPeer=null;
  for(const c of connections)try{c.close();}catch{}
  connections.clear();reports.clear();
  adminViewer=false;adminLastDial=0;lastSnapshot=null;viewerLastRequestedAt=0;adminCreatedAt=0;
}
function startAdminViewer(){
  if(!adminMode)return;
  adminViewer=true;adminCreatedAt=Date.now();
  setStatus('Connecting to the active admin collector…');
  try{adminPeer=new Peer(undefined,{debug:0});}
  catch{setStatus('Admin collector unavailable.');return;}
  const p=adminPeer;
  p.on('open',()=>{if(adminPeer===p)connectViewer();});
  p.on('error',e=>{
    if(adminPeer!==p)return;
    if(e.type==='peer-unavailable'){try{adminConnection?.close();}catch{}adminConnection=null;setStatus('Collector unavailable; retrying…');}
    else if(['network','server-error','socket-error','socket-closed'].includes(e.type))setStatus('Signaling unavailable; retrying…');
  });
  p.on('disconnected',()=>{if(adminPeer===p&&!p.destroyed)try{p.reconnect();}catch{}});
}
function connectViewer(){
  if(!adminMode||!adminViewer||!adminPeer?.open||adminConnection?.open)return;
  if(adminConnection&&Date.now()-adminLastDial<8500)return;
  try{adminConnection?.close();}catch{}adminConnection=null;
  if(Date.now()-adminLastDial<8500)return;
  adminLastDial=Date.now();
  try{
    const c=adminPeer.connect(HUB_ID,{reliable:true});adminConnection=c;
    c.on('open',()=>{if(adminConnection!==c)return;setStatus('Connected — requesting room reports…');viewerLastRequestedAt=Date.now();c.send({type:'view'});});
    c.on('data',m=>{if(adminConnection!==c||m?.type!=='snapshot')return;lastSnapshot=Date.now();render(m);});
    c.on('close',()=>{if(adminConnection===c){adminConnection=null;setStatus('Collector disconnected; retrying…');}});
    c.on('error',()=>{if(adminConnection===c)adminConnection=null;});
  }catch{adminConnection=null;}
}
function startAdminHost(){
  adminCreatedAt=Date.now();
  setStatus('Connecting to live presence collector…');
  try{adminPeer=new Peer(HUB_ID,{debug:0});}
  catch{setStatus('Could not start the collector.');return;}
  const p=adminPeer;
  p.on('open',()=>{
    if(!adminMode||adminPeer!==p){p.destroy();return;}
    adminViewer=false;
    p.on('connection',onHostConnection);
    broadcast();
  });
  p.on('error',e=>{
    if(!adminMode||adminPeer!==p)return;
    if(e.type==='unavailable-id'){
      try{p.destroy();}catch{}adminPeer=null;
      startAdminViewer();return;
    }
    setStatus('Collector signaling error ('+e.type+').');
  });
  p.on('disconnected',()=>{if(adminMode&&adminPeer===p&&!p.destroyed)try{p.reconnect();}catch{}});
}
function recoverAdminAfterResume(){
  if(document.hidden)return;
  if(adminMode){
    if(!adminPeer||adminPeer.destroyed){
      setStatus('Reconnecting admin collector after Safari resumed…');
      startAdminHost();
    }else if(adminPeer.disconnected){
      try{adminPeer.reconnect();}catch{}
    }else if(adminPeer.open){
      if(adminViewer)connectViewer();
      else broadcast();
    }
  }else if(roomTag){
    ensureReporter();
  }
}
function monitorAdmin(){
  if(!adminMode||document.hidden)return;
  const now=Date.now();
  if(!adminPeer||adminPeer.destroyed||
    (!adminPeer.open&&adminCreatedAt&&now-adminCreatedAt>16000)){
    // Recover when iOS discarded the WebSocket without firing a close event.
    if(now-adminRecoveredAt>14000){
      adminRecoveredAt=now;
      stopAdminPeer();
      startAdminHost(); // ID collision automatically switches to viewer.
    }
    return;
  }
  if(adminPeer.disconnected){
    try{adminPeer.reconnect();}catch{}
  }
  if(!adminPeer.open)return;
  if(!adminViewer){broadcast();return;}
  if(!adminConnection?.open){
    connectViewer();
    return;
  }
  if(!lastSnapshot||now-lastSnapshot>12000){
    if(now-viewerLastRequestedAt>7000){
      viewerLastRequestedAt=now;
      try{adminConnection.send({type:'view'});}catch{}
    }
  }
  if(lastSnapshot&&now-lastSnapshot>STALE_MS){
    setStatus('Collector is not responding — reconnecting for fresh reports…');
    try{adminConnection.close();}catch{}
    adminConnection=null;lastSnapshot=null;
    connectViewer();
  }
}
function openAdmin(){
  if(adminMode)return;
  // This is a convenience entry point, not authentication.
  adminMode=true;setup.hidden=true;controls.hidden=true;panel.hidden=false;
  $('slotCounts').hidden=true;
  clearReporter();roomPrimary=null;roomTag=null;++roomGeneration;
  render({rooms:[],participants:0,connected:0});
  startAdminHost();
}
function closeAdmin(){
  if(!adminMode)return;
  adminMode=false;stopAdminPeer();panel.hidden=true;setup.hidden=false;controls.hidden=false;
  password.value='';
  setStatus('Offline');
}
password.addEventListener('input',()=>{if(password.value==='1')openAdmin();});
$('closeAdmin').addEventListener('click',closeAdmin);
window.addEventListener('muckyducky:admin-open',openAdmin);
window.addEventListener('muckyducky:presence',e=>onPresence(e.detail));
setInterval(()=>{
  if(adminMode)monitorAdmin();
  else ensureReporter();
},TICK_MS);
// iPhone Safari can enter the back-forward cache or suspend networking.
window.addEventListener('pagehide',()=>{clearReporter();stopAdminPeer();});
window.addEventListener('pageshow',recoverAdminAfterResume);
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden)recoverAdminAfterResume();
});
})();