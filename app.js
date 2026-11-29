(() => {
'use strict';
const $ = id => document.getElementById(id);
const ui=Object.fromEntries(['dot','status','timer','password','setup','callBtn','muteBtn','endBtn','scanBtn','slotCounts','restoreBtn','error','browserLink','localState','remoteState','diagnostics','remoteAudio'].map(id=>[id,$(id)]));
const events=[];
const isiOS=/iPad|iPhone|iPod/.test(navigator.userAgent||'')||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
const REJOIN_KEY='muckyducky-rejoin-v1';
const LAST_ROOM_KEY='muckyducky-last-call-room-v1';
const RECENT_PEERS_KEY='muckyducky-recent-connected-peer-ids-v1';
const REJOIN_TTL=24*60*60*1000;
const rescueJoin=new URLSearchParams(window.location.search).get('rescue')==='1';
let activeRoomPrimary=null,refreshRejoinActive=false,autoRescue=false,directTarget=null;
function readSavedCall(){
try{
const raw=sessionStorage.getItem(REJOIN_KEY);
if(!raw)return null;
const saved=JSON.parse(raw);
if(!saved||typeof saved.roomPrimary!=='string'||!/^md-[a-f0-9]{42}-a$/.test(saved.roomPrimary)||
!Number.isFinite(saved.savedAt)||Date.now()-saved.savedAt>REJOIN_TTL||saved.savedAt>Date.now()+60000){
sessionStorage.removeItem(REJOIN_KEY);return null;
}
return saved;
}catch{return null;}
}
function rememberCall(){
if(!activeRoomPrimary)return;
try{sessionStorage.setItem(REJOIN_KEY,JSON.stringify({roomPrimary:activeRoomPrimary,muted:userMuted,savedAt:Date.now()}));}
catch{log('tab storage unavailable; refreshing may require joining manually');}
}
function forgetCall(){activeRoomPrimary=null;refreshRejoinActive=false;try{sessionStorage.removeItem(REJOIN_KEY);}catch{}}
function wasInThisRoom(room){
  try{return sessionStorage.getItem(LAST_ROOM_KEY)===room;}catch{return false;}
}
function markRoomJoined(room){
  if(!room)return;
  try{sessionStorage.setItem(LAST_ROOM_KEY,room);}catch{}
}
function idsFromPrimary(primary){
if(!/^md-[a-f0-9]{42}-a$/.test(primary))throw Error('saved room is invalid');
const tag=primary.slice(3,-2);
const fresh=()=> 'md-'+tag.slice(0,32)+'-r-'+(crypto.randomUUID?.().replace(/-/g,'')||Math.random().toString(36).slice(2));
return [primary,'md-'+tag+'-b',...['c','d','e','f'].map(s=>'md-'+tag+'-'+s),fresh(),fresh()];
}
function validRoomPeerId(id){return typeof id==='string'&&(/^md-[a-f0-9]{42}-[a-f]$/.test(id)||/^md-[a-f0-9]{32}-r-[a-z0-9-]+$/.test(id));}
function recentRoomPeers(){
if(!ids?.[0])return [];
try{const a=JSON.parse(localStorage.getItem(RECENT_PEERS_KEY)||'[]');return Array.isArray(a)?a.filter(x=>x?.room===ids[0]&&validRoomPeerId(x.id)&&Number.isFinite(x.at)&&Date.now()-x.at<7*86400000&&x.at<Date.now()+60000).slice(0,4):[];}catch{return [];}
}
function rememberConnectedPeer(id){
if(!ids?.[0]||!validRoomPeerId(id)||id===peer?.id)return;
try{
const a=JSON.parse(localStorage.getItem(RECENT_PEERS_KEY)||'[]');
const existing=Array.isArray(a)?a:[];
const filtered=existing.filter(x=>x?.room!==ids[0]||x.id!==id).filter(x=>validRoomPeerId(x.id)&&Number.isFinite(x.at)&&Date.now()-x.at<7*86400000);
filtered.unshift({room:ids[0],id,at:Date.now()});
localStorage.setItem(RECENT_PEERS_KEY,JSON.stringify(filtered.slice(0,20)));
}catch{}
}
const deviceId=(()=>{try{let id=localStorage.getItem('muckyducky-device-v1');if(!id){id=crypto.randomUUID();localStorage.setItem('muckyducky-device-v1',id);}return id;}catch{return crypto.randomUUID?.()||String(Date.now())+'-'+Math.random();}})();

let peer=null,media=null,data=null,stream=null,ids=null,slot=-1,epoch=0,stopping=false,starting=false,connecting=false,dialTargetIndex=0,remoteDevice=null,targetHistory={},dialTargetName='none',occupiedSlots=new Set(),pendingInbound=null,manualScan=false,emptyReports={};
const extraCalls=new Map(),extraData=new Map(),discoveredPeers=new Map(),extraRetryAt=new Map();
let nextExtraAttemptAt=0,lastMeshAnnouncement=0;
let healthTimer=null,redialTimer=null,clockTimer=null,startedAt=0,lastRemote=0,lastHeartbeat=0,remoteReason='',remoteState='offline',pendingAudio=false,callAttemptAt=0,dataAttemptAt=0;
let recoveryBusy=false,lastRecoveryAt=0,peerRetryAt=0,roomRetryTimer=null,presenceLost=false,hadPresence=false,mediaOpenedAt=0;
let playbackCheckAt=0,playbackCheckTime=null,playbackStalledAt=0,lastPlaybackRepair=0,playbackRepairCount=0,inboundStalledAt=0,lastTransportRepair=0,playbackRepairBusy=false;
let mediaRepairAttempts=0,lastMediaRepairAt=0,mediaPathVerified=false,mediaPathNote='not checked',cachedIceServers=null;
let lastStats=null,statsBusy=false,quality='unknown',retryCount=0,nextRetry=0,holdRemote=false,lastAudioFlow=0,lastInboundPackets=null,remoteSession=null,sessionId=crypto.randomUUID?.()||String(Date.now())+'-'+Math.random().toString(36).slice(2),recoveryMode=false,heartbeatAt=0,remoteAudioInterruptedAt=0,remotePageHidden=false,remoteMicInterrupted=false,localMicInterruptedAt=0,userMuted=false,micRetryTimer=null,micRetryCount=0,audioSessionState='unknown',audioSessionInterrupted=false,audioResumeTimer=null,transportFailedAt=0;
function log(m){events.push(new Date().toLocaleTimeString()+'  '+m);if(events.length>100)events.shift();ui.diagnostics.textContent=events.join('\n');}
function state(m,t=''){if(ui.status.textContent!==m)log(m);ui.status.textContent=m;ui.dot.className='dot '+t;}
function problem(m,micBlocked=false){ui.error.textContent=m;ui.error.hidden=!m;ui.browserLink.hidden=!micBlocked;if(m)log('error: '+m);}
function remote(m){remoteState=m;ui.remoteState.textContent=m;}
function track(){return stream?.getAudioTracks()[0];}
function captureError(e,prefix='start failed'){
const denied=e?.name==='NotAllowedError'||e?.name==='SecurityError';
if(denied){
const standalone=!!navigator.standalone||!!window.matchMedia?.('(display-mode: standalone)').matches;
log('mic blocked: '+e.name+'; standalone: '+standalone);
const ios=/iPad|iPhone|iPod/.test(navigator.userAgent||'');
problem(ios?'Microphone access is blocked in this browser context. Open the site directly in Safari, check its microphone permission, and try again. iOS restrictions cannot be overridden by this page.':'Microphone access is blocked. Allow microphone access in Vivaldi or your browser site settings and check Linux microphone permissions.',ios);
return;
}
if(e?.name==='NotReadableError'||e?.name==='TrackStartError'){
problem('Microphone is unavailable to the browser. On Linux, check the selected input device, PipeWire/PulseAudio capture routing and Vivaldi microphone permission.');
return;
}
if(e?.name==='NotFoundError'||e?.name==='DevicesNotFoundError'){
problem('No microphone detected. Check the Linux audio input device and browser permissions.');
return;
}
problem(prefix+': '+(e?.message||e?.name||String(e)));
}

/* Keep the established two-person call as the primary media connection.
   A second, independent call supplies the only additional audio stream. */
function isSameRoomPeer(id){
if(!ids?.[0]||!validRoomPeerId(id))return false;
const hash=ids[0].slice(3,-2);
return id.startsWith('md-'+hash+'-')||id.startsWith('md-'+hash.slice(0,32)+'-r-');
}
function connectedExtras(){return [...extraCalls.values()].filter(r=>r.connected&&r.call.open);}
function hasConnectedCall(){return !!media?.open||connectedExtras().length>0;}
function roomPeersForDiscovery(){
const found=[peer?.id,media?.peer,...extraCalls.keys()].filter(x=>x&&isSameRoomPeer(x));
return [...new Set(found)].slice(0,3);
}
function relayMesh(){
if(!peer?.open||!stream||stopping)return;
const msg={type:'mesh-peers',peers:roomPeersForDiscovery()};
if(data?.open)try{data.send(msg);}catch{}
for(const c of extraData.values())if(c.open)try{c.send(msg);}catch{}
lastMeshAnnouncement=Date.now();
}
function learnMesh(m){
if(m?.type!=='mesh-peers'||!Array.isArray(m.peers))return;
for(const id of m.peers.slice(0,3)){
if(isSameRoomPeer(id)&&id!==peer?.id)discoveredPeers.set(id,Date.now());
}
}
function removeExtra(call,reason='closed'){
const rec=extraCalls.get(call.peer);
if(!rec||rec.call!==call)return;
extraCalls.delete(call.peer);
updateAudioControl();
const channel=extraData.get(call.peer);
if(channel){extraData.delete(call.peer);try{channel.close();}catch{}}
try{rec.audio.pause();rec.audio.srcObject=null;rec.audio.remove();}catch{}
try{call.close();}catch{}
extraRetryAt.set(call.peer,Date.now()+(/timed out|unavailable|stalled/.test(reason)?60000:9000));
log('additional audio connection '+reason);
if(!stopping){
if(hasConnectedCall())state('connected','live');
else state('reconnecting','wait');
refresh();relayMesh();
}
}
function clearExtras(){
for(const rec of [...extraCalls.values()])removeExtra(rec.call,'closed');
for(const channel of extraData.values())try{channel.close();}catch{}
extraCalls.clear();extraData.clear();discoveredPeers.clear();extraRetryAt.clear();
nextExtraAttemptAt=0;lastMeshAnnouncement=0;
}
function playExtras(){
for(const rec of extraCalls.values()){
if(rec.connected&&rec.audio.srcObject&&rec.audio.paused){
rec.audio.play().catch(()=>{ui.restoreBtn.hidden=false;});
}
}
}
function watchExtraData(c){
if(!extraCalls.has(c.peer)){try{c.close();}catch{}return;}
const old=extraData.get(c.peer);
if(old&&old!==c){
if(old.open){try{c.close();}catch{}return;}
try{old.close();}catch{}
}
extraData.set(c.peer,c);
c.on('open',()=>{if(extraData.get(c.peer)===c){relayMesh();}});
c.on('data',m=>{if(extraData.get(c.peer)===c){learnMesh(m);if(m?.type==='exit'){const rec=extraCalls.get(c.peer);if(rec)removeExtra(rec.call,'remote left');}}});
c.on('close',()=>{if(extraData.get(c.peer)===c)extraData.delete(c.peer);});
c.on('error',()=>{if(extraData.get(c.peer)===c)extraData.delete(c.peer);});
}
function startExtraCall(c,device=null,session=null){
if(stopping||!stream||!isSameRoomPeer(c.peer)||c.peer===peer?.id||c.peer===media?.peer||extraCalls.has(c.peer)||extraCalls.size>=1){
try{c.close();}catch{}
return false;
}
const audio=document.createElement('audio');
audio.autoplay=true;audio.playsInline=true;audio.style.display='none';
document.body.appendChild(audio);
const rec={call:c,audio,connected:false,at:Date.now(),device,session,lastPackets:null,lastProgress:Date.now()};
extraCalls.set(c.peer,rec);
c.on('stream',s=>{
if(extraCalls.get(c.peer)!==rec)return;
rec.connected=true;rec.at=Date.now();rec.lastProgress=Date.now();
audio.srcObject=s;
rememberConnectedPeer(c.peer);
audio.play().catch(()=>{ui.restoreBtn.hidden=false;});
for(const t of s.getAudioTracks()){
t.addEventListener('unmute',()=>{if(extraCalls.get(c.peer)===rec)audio.play().catch(()=>{});});
t.addEventListener('ended',()=>{if(extraCalls.get(c.peer)===rec)removeExtra(c,'remote track ended');});
}
state('connected','live');startClock();refresh();relayMesh();
if(peer?.open&&peer.id>c.peer&&!extraData.has(c.peer)){
try{watchExtraData(peer.connect(c.peer,{reliable:true}));}catch{}
}
});
c.on('close',()=>removeExtra(c,'closed'));
c.on('error',()=>removeExtra(c,'error'));
return true;
}
function tryMeshJoin(){
if(stopping||!peer?.open||!stream||!media?.open||directTarget||extraCalls.size>=1||Date.now()<nextExtraAttemptAt)return;
const now=Date.now();
for(const [id,at] of discoveredPeers)if(now-at>90000)discoveredPeers.delete(id);
const candidates=[...discoveredPeers.keys()].filter(id=>
isSameRoomPeer(id)&&id!==peer.id&&id!==media.peer&&!extraCalls.has(id)&&now>=(extraRetryAt.get(id)||0));
if(!candidates.length)return;
const preferred=candidates.find(id=>peer.id>id)||candidates.find(id=>now-(discoveredPeers.get(id)||now)>15000);
if(!preferred)return;
nextExtraAttemptAt=now+3500;
try{
const c=peer.call(preferred,stream,{metadata:{device:deviceId,session:sessionId,rejoin:refreshRejoinActive,mesh:true}});
if(c){log('connecting additional audio');startExtraCall(c,deviceId,sessionId);}
}catch(e){log('additional connection failed: '+(e.name||e.message));extraRetryAt.set(preferred,Date.now()+10000);}
}
function checkExtras(){
const now=Date.now();
for(const rec of [...extraCalls.values()]){
if(!rec.connected&&now-rec.at>11000){removeExtra(rec.call,'timed out');continue;}
const pc=rec.call.peerConnection;
if(rec.connected&&pc&&(pc.connectionState==='failed'||pc.iceConnectionState==='failed')&&now-rec.at>18000){
removeExtra(rec.call,'transport failed');continue;
}
if(rec.connected&&pc?.getStats&&now-rec.lastProgress>40000&&!document.hidden&&!audioSessionInterrupted){
const current=rec;
pc.getStats().then(reports=>{
if(extraCalls.get(current.call.peer)!==current)return;
let packets=null;
reports.forEach(r=>{if(r.type==='inbound-rtp'&&(r.kind==='audio'||r.mediaType==='audio'))packets=r.packetsReceived??0;});
if(packets!==null){
if(current.lastPackets===null||packets>current.lastPackets)current.lastProgress=Date.now();
current.lastPackets=packets;
if(Date.now()-current.lastProgress>60000&&!document.hidden&&!audioSessionInterrupted)removeExtra(current.call,'incoming audio stalled');
}else current.lastProgress=Date.now();
}).catch(()=>{current.lastProgress=Date.now();});
}
}
if(now-lastMeshAnnouncement>5000)relayMesh();
tryMeshJoin();
playExtras();
}

function allRoomSlots(){
if(!ids)return [];
const original=ids[0];
return [
{label:'A',id:ids[0]},
{label:'B',id:ids[1]},
{label:'C',id:original.slice(0,-1)+'c'},
{label:'D',id:original.slice(0,-1)+'d'},
{label:'E',id:original.slice(0,-1)+'e'},
{label:'F',id:original.slice(0,-1)+'f'}
];
}
function targetCandidates(){
if(!peer?.id)return [];
if(directTarget)return directTarget===peer.id?[]:[{label:'reported peer',id:directTarget}];
const known=recentRoomPeers().filter(x=>x.id!==peer.id).map((x,i)=>({label:'prior '+(i+1),id:x.id}));
const standard=allRoomSlots().filter(t=>t.id!==peer.id&&!known.some(k=>k.id===t.id));
return [...known,...standard].filter(t=>!extraCalls.has(t.id));
}
function updateSlotCounts(){
ui.slotCounts.hidden=!stream;
if(!stream)return;
if(directTarget){ui.slotCounts.textContent='Direct waiting-peer connection: '+(media?.open?'connected':'trying');return;}
const connectedPeer=media?.open?media.peer:null;
const extraPeers=new Set(connectedExtras().map(r=>r.call.peer));
const lines=allRoomSlots().map(t=>{
if(t.id===peer?.id)return t.label+': 1 confirmed (you)';
if(t.id===connectedPeer||extraPeers.has(t.id))return t.label+': 1 confirmed (connected)';
const result=targetHistory[t.label];
if(result==='trying')return t.label+': checking…';
if(emptyReports[t.label]&&Date.now()-emptyReports[t.label]<30000)return t.label+': empty (not registered at last check)';
if(occupiedSlots.has(t.label))return t.label+': ID occupied (possibly stale)';
if(result==='no answer'||result==='closed before connected')return t.label+': no answer (occupancy unknown)';
return t.label+': not checked / unknown';
});
if(slot>=6&&peer?.open)lines.push('backup: 1 confirmed (you)');
ui.slotCounts.textContent=lines.join('\n');
}
function markTarget(label,result){
if(label&&label!=='none'){targetHistory[label]=result;if(result==='trying'||result==='connected')delete emptyReports[label];}
refresh();
}
function advanceTarget(reason){
const targets=targetCandidates();
if(!targets.length)return;
if(dialTargetName&&dialTargetName!=='none')targetHistory[dialTargetName]=reason;
dialTargetIndex=(dialTargetIndex+1)%targets.length;
nextRetry=(rescueJoin||autoRescue)?0:Date.now()+1200;
refresh();
}
function refresh(){
window.dispatchEvent(new CustomEvent('muckyducky:presence',{detail:{room:stream?activeRoomPrimary:null,connected:hasConnectedCall(),peerId:peer?.open?peer.id:null}}));
const t=track();
updateSlotCounts();
updateAudioControl();
ui.scanBtn.hidden=false;ui.scanBtn.disabled=hasConnectedCall()||starting;
ui.scanBtn.textContent=hasConnectedCall()?'connected':'find waiting participant';
const slots=Object.entries(targetHistory).map(([k,v])=>k+': '+v).join(', ')||'none';
ui.localState.textContent='signaling: '+(peer?.open?'online':'offline')+
'\nmic: '+(!t?'off':t.readyState==='ended'?'ended':t.muted?'interrupted':t.enabled?'on':'muted')+
'\naudio session: '+audioSessionState+
'\npage: '+document.visibilityState+
'\nnetwork: '+(navigator.onLine?'online':'offline')+
'\ncall: '+(hasConnectedCall()?'open':'not connected')+
'\nyour slot: '+(slot<0?'not assigned':slot<6?String.fromCharCode(65+slot):'backup')+
'\ntrying: '+(media?.open?'connected':dialTargetName)+
'\nslot attempts: '+slots+'\noccupied IDs: '+(occupiedSlots.size?[...occupiedSlots].join(', ')+' (may be stale)':'none detected');
}
function transmit(msg){if(data?.open){try{data.send(msg);}catch(e){log('diagnostic send failed');}}}
function heartbeat(){refresh();transmit({type:'status',session:sessionId,state:ui.localState.textContent,time:Date.now(),pageHidden:document.hidden,micInterrupted:!!track()?.muted,device:deviceId});relayMesh();heartbeatAt=Date.now();}
async function roomIds(password){
const bytes=new TextEncoder().encode('muckyducky-private-room-v2\u0000'+password);
const digest=await crypto.subtle.digest('SHA-256',bytes);
const h=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
return idsFromPrimary('md-'+h.slice(0,42)+'-a');
}
function stopClock(){clearInterval(clockTimer);clockTimer=null;ui.timer.textContent='00:00';}
function startClock(){if(clockTimer)return;startedAt=Date.now();clockTimer=setInterval(()=>{const n=Math.floor((Date.now()-startedAt)/1000);ui.timer.textContent=String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0');},1000);}
function requestAudioSession(){
const s=navigator.audioSession;
if(!s)return;
try{if('type' in s&&s.type!=='play-and-record')s.type='play-and-record';}catch(e){log('audio session request unavailable: '+e.name);}
}
/* Safari can report a playing WebRTC stream with no audible hardware output.
   Reset the routing around microphone capture and support a manual repair tap. */
function prepareIOSAudioCapture(){
 if(!isiOS||!navigator.audioSession||!('type' in navigator.audioSession))return;
 try{navigator.audioSession.type='auto';log('iPhone audio route reset before microphone capture');}
 catch(e){log('iPhone route preparation unavailable: '+e.name);}
}
function recoverIOSAudioRouting(reason){
 if(!isiOS)return;
 const s=navigator.audioSession;
 if(s&&'type' in s){
  try{s.type='auto';s.type='play-and-record';log('iPhone audio route refreshed: '+reason);}
  catch(e){log('iPhone route refresh unavailable: '+e.name);}
 }
 // Starting a brief silent Web Audio context on a tap can unlock a stuck output.
 const AudioContextClass=window.AudioContext||window.webkitAudioContext;
 if(!AudioContextClass)return;
 try{
  const ctx=new AudioContextClass();
  const silence=ctx.createBufferSource();
  silence.buffer=ctx.createBuffer(1,1,ctx.sampleRate);
  silence.connect(ctx.destination);
  silence.start();
  const started=ctx.resume();started?.catch?.(()=>{});
  setTimeout(()=>{try{const closed=ctx.close();closed?.catch?.(()=>{});}catch{}},1200);
  log('iPhone audio output reactivated');
 }catch(e){log('iPhone audio output reactivation unavailable: '+e.name);}
}
function updateAudioControl(){
 if(!stream){ui.restoreBtn.hidden=true;return;}
 const extras=[...extraCalls.values()].filter(r=>r.connected&&r.audio.srcObject);
 if(!ui.remoteAudio.srcObject&&!extras.length){ui.restoreBtn.hidden=true;return;}
 if(isiOS)ui.restoreBtn.textContent='fix iPhone sound';
 ui.restoreBtn.hidden=!(isiOS||pendingAudio||ui.remoteAudio.srcObject&&ui.remoteAudio.paused||extras.some(r=>r.audio.paused));
}
/* Public Open Relay Project static-auth TURN is optional transport for iPhones.
   Only our browser needs TURN: an unchanged remote browser can accept its candidate.
   WebRTC protects media with DTLS-SRTP, including on a relay. */
async function callIceServers(){
 if(cachedIceServers)return cachedIceServers;
 const stun=[{urls:'stun:stun.l.google.com:19302'},{urls:'stun:stun1.l.google.com:19302'}];
 if(!isiOS)return stun;
 try{
  const username=String(Math.floor(Date.now()/1000)+86400)+':muckyducky';
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode('openrelayprojectsecret'),{name:'HMAC',hash:'SHA-1'},false,['sign']);
  const sig=await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(username));
  const credential=btoa(String.fromCharCode(...new Uint8Array(sig)));
  cachedIceServers=[...stun,{urls:[
   'turn:staticauth.openrelay.metered.ca:80?transport=udp',
   'turn:staticauth.openrelay.metered.ca:80?transport=tcp',
   'turns:staticauth.openrelay.metered.ca:443?transport=tcp'
  ],username,credential}];
  log('TURN relay fallback available on this iPhone (whether ICE uses it is not yet known)');
  return cachedIceServers;
 }catch(e){log('TURN credentials unavailable: '+(e.name||e.message));return stun;}
}
function canRetryMicrophone(){
return !stopping&&!!stream&&!document.hidden&&!audioSessionInterrupted&&navigator.onLine!==false;
}
function scheduleMicRecovery(reason,immediate=false){
if(!canRetryMicrophone())return;
const t=track();
if(!t||t.readyState==='live'&&!t.muted){clearTimeout(micRetryTimer);micRetryTimer=null;micRetryCount=0;return;}
if(micRetryTimer||recoveryBusy)return;
const delays=[1800,5000,10000,20000,30000];
const delay=immediate?0:delays[Math.min(micRetryCount,delays.length-1)];
micRetryTimer=setTimeout(()=>{
micRetryTimer=null;
if(!canRetryMicrophone())return;
const current=track();
if(current&&(current.readyState==='ended'||current.muted)){
micRetryCount++;
recoverMicrophone(current.muted);
}
},delay);
log('microphone recovery scheduled: '+reason+' ('+delay+'ms)');
}
async function recoverMicrophone(force=false){
if(!canRetryMicrophone()||recoveryBusy)return;
const old=track();
if(old&&old.readyState==='live'&&(!force||!old.muted))return;
if(Date.now()-lastRecoveryAt<3500){scheduleMicRecovery('cooldown');return;}
recoveryBusy=true;lastRecoveryAt=Date.now();
let next=null;
try{
if(isiOS)prepareIOSAudioCapture();else requestAudioSession();
next=await microphone();
requestAudioSession();
if(!canRetryMicrophone()||stream?.getAudioTracks()[0]!==old){next.getTracks().forEach(t=>t.stop());return;}
const replacement=next.getAudioTracks()[0];
if(!replacement||replacement.readyState!=='live'||replacement.muted){
next.getTracks().forEach(t=>t.stop());log('new microphone not yet available');return;
}
replacement.enabled=!userMuted;
for(const connection of [media,...[...extraCalls.values()].map(r=>r.call)]){
for(const sender of connection?.peerConnection?.getSenders?.()||[]){
if(sender.track?.kind==='audio')await sender.replaceTrack(replacement);
}
}
if(!canRetryMicrophone()||stream?.getAudioTracks()[0]!==old){
next.getTracks().forEach(t=>t.stop());return;
}
const prior=stream;stream=next;watchMicrophone(next);
if(prior)prior.getTracks().forEach(t=>t.stop());
localMicInterruptedAt=0;micRetryCount=0;
log('microphone recovered');problem('');heartbeat();
}catch(e){
if(next&&stream!==next)next.getTracks().forEach(t=>t.stop());
log('microphone recovery: '+(e.name||e.message));
if(e.name==='NotAllowedError'||e.name==='SecurityError')captureError(e,'mic recovery failed');
}finally{
recoveryBusy=false;
if(canRetryMicrophone()&&(track()?.readyState==='ended'||track()?.muted))scheduleMicRecovery('still interrupted');
}
}
function resetPlaybackTracking(){
playbackCheckAt=0;playbackCheckTime=null;playbackStalledAt=0;playbackRepairCount=0;lastPlaybackRepair=0;inboundStalledAt=0;playbackRepairBusy=false;
}
async function repairIncomingPlayback(reason){
if(playbackRepairBusy||!media?.open||!ui.remoteAudio.srcObject||stopping||document.hidden||audioSessionInterrupted)return;
if(Date.now()-lastPlaybackRepair<20000)return;
if(playbackRepairCount>=2&&Date.now()-lastPlaybackRepair<120000)return;
if(Date.now()-lastPlaybackRepair>=120000)playbackRepairCount=0;
const call=media,original=ui.remoteAudio.srcObject;
playbackRepairBusy=true;lastPlaybackRepair=Date.now();playbackRepairCount++;
log('restarting incoming playback ('+reason+'), keeping call');
try{
ui.remoteAudio.pause();
ui.remoteAudio.srcObject=null;
await new Promise(resolve=>setTimeout(resolve,180));
if(stopping||media!==call||!call.open||document.hidden||audioSessionInterrupted)return;
ui.remoteAudio.srcObject=original;
ui.remoteAudio.autoplay=true;
ui.remoteAudio.playsInline=true;
await play();
}catch(e){log('playback restart failed: '+(e.name||e.message));}
finally{playbackRepairBusy=false;playbackStalledAt=0;playbackCheckTime=null;playbackCheckAt=0;}
}
function inspectPlayback(){
if(!media?.open||!ui.remoteAudio.srcObject||stopping||document.hidden||audioSessionInterrupted||playbackRepairBusy)return;
const a=ui.remoteAudio,now=Date.now();
if(a.paused||pendingAudio){scheduleAudioResume('playback watchdog');return;}
if(a.readyState<2){
if(!playbackStalledAt)playbackStalledAt=now;
}else if(playbackCheckTime!==null&&Number.isFinite(a.currentTime)&&a.currentTime>playbackCheckTime+0.12){
playbackStalledAt=0;
}else if(playbackCheckAt&&now-playbackCheckAt>1800){
if(!playbackStalledAt)playbackStalledAt=now;
}
if(playbackStalledAt&&now-playbackStalledAt>10000&&lastStats?.quality==='good'&&
!remoteMicInterrupted&&!remotePageHidden){
repairIncomingPlayback('incoming RTP arriving but playback time stalled');
}
playbackCheckAt=now;
playbackCheckTime=Number.isFinite(a.currentTime)?a.currentTime:null;
}
function scheduleAudioResume(reason){
if(!media||!ui.remoteAudio.srcObject||stopping||document.hidden||audioSessionInterrupted)return;
if(audioResumeTimer)return;
audioResumeTimer=setTimeout(()=>{
audioResumeTimer=null;
if(media&&ui.remoteAudio.srcObject&&!document.hidden&&!audioSessionInterrupted&&(ui.remoteAudio.paused||pendingAudio)){
log('resuming incoming audio: '+reason);
play();
}
},300);
}
function resumeCall(reason){
if(stopping||!stream)return;
playExtras();
requestAudioSession();
syncAudioSession();
if(audioSessionInterrupted)return;
if(track()?.readyState==='ended'||track()?.muted)scheduleMicRecovery(reason);
scheduleAudioResume(reason);
if(peer?.disconnected&&!peer.destroyed){try{peer.reconnect();}catch{}}
}
function syncAudioSession(){
const s=navigator.audioSession;
if(!s||!('state' in s))return;
const next=s.state;
if(next===audioSessionState)return;
audioSessionState=next;
audioSessionInterrupted=next==='interrupted';
log('audio session: '+next);
if(audioSessionInterrupted){
clearTimeout(micRetryTimer);micRetryTimer=null;
clearTimeout(audioResumeTimer);audioResumeTimer=null;
}else resumeCall('audio session resumed');
refresh();
}
function watchAudioSession(){
const s=navigator.audioSession;
if(!s)return;
requestAudioSession();
if(typeof s.addEventListener==='function'&&'state' in s){
s.addEventListener('statechange',syncAudioSession);
syncAudioSession();
}
}
function closeMedia(){callAttemptAt=0;mediaOpenedAt=0;lastStats=null;lastInboundPackets=null;resetPlaybackTracking();let c=media;media=null;if(c)try{c.close();}catch{}ui.remoteAudio.srcObject=null;pendingAudio=false;updateAudioControl();if(!hasConnectedCall())stopClock();}
function clearTimers(){clearInterval(healthTimer);clearInterval(redialTimer);clearTimeout(roomRetryTimer);clearTimeout(micRetryTimer);clearTimeout(audioResumeTimer);micRetryTimer=audioResumeTimer=null;healthTimer=redialTimer=roomRetryTimer=null;}
function controls(active){ui.setup.hidden=active;ui.callBtn.hidden=active;ui.muteBtn.hidden=!active;ui.endBtn.hidden=!active;ui.scanBtn.hidden=false;ui.callBtn.disabled=false;ui.scanBtn.textContent='find waiting participant';}
function teardown(reason='hang up button pressed'){
stopping=true;epoch++;forgetCall();transmit({type:'exit',reason});userMuted=false;micRetryCount=0;audioSessionInterrupted=false;transportFailedAt=0;log('you: '+reason);clearTimers();for(const c of extraData.values())if(c.open)try{c.send({type:'exit',reason});}catch{}closeMedia();clearExtras();const d=data;data=null;const p=peer;peer=null;if(d||p)setTimeout(()=>{if(d)try{d.close();}catch{}if(p)try{p.destroy();}catch{}},650);if(stream){stream.getTracks().forEach(t=>t.stop());stream=null;}ids=null;slot=-1;starting=false;connecting=false;lastRemote=0;remoteReason='';presenceLost=false;hadPresence=false;holdRemote=false;remoteSession=null;remoteDevice=null;mediaRepairAttempts=0;lastMediaRepairAt=0;mediaPathVerified=false;mediaPathNote='not checked';dialTargetIndex=0;dialTargetName='none';targetHistory={};occupiedSlots.clear();emptyReports={};manualScan=false;autoRescue=false;directTarget=null;retryCount=0;nextRetry=0;lastAudioFlow=0;remoteAudioInterruptedAt=0;remotePageHidden=false;remoteMicInterrupted=false;localMicInterruptedAt=0;remote('offline');controls(false);ui.restoreBtn.hidden=true;ui.muteBtn.textContent='mute';state('offline');problem('');refresh();stopping=false;
}
async function play(){
playExtras();
if(!ui.remoteAudio.srcObject)return;
try{await ui.remoteAudio.play();pendingAudio=false;updateAudioControl();log('audio element playing (output not verified)');}
catch(e){pendingAudio=true;ui.restoreBtn.hidden=false;log('playback blocked: '+e.name);problem('tap restore audio');}
}
function mediaEvents(c){
if(media&&media!==c){c.close();return;}
media=c;if(!hasConnectedCall())state('connecting','wait');
const rtc=c.peerConnection;
if(rtc){
const check=()=>{log('webrtc: '+rtc.connectionState+' / ice '+rtc.iceConnectionState);
const failed=rtc.connectionState==='failed'||rtc.iceConnectionState==='failed';
if(failed&&!transportFailedAt)transportFailedAt=Date.now();
if(!failed)transportFailedAt=0;
if(rtc.connectionState==='closed'&&media===c&&!stopping){closeMedia();state('reconnecting','wait');}
};
rtc.addEventListener('connectionstatechange',check);
rtc.addEventListener('iceconnectionstatechange',check);
}
c.on('stream',s=>{if(media!==c)return;remoteAudioInterruptedAt=0;callAttemptAt=0;mediaOpenedAt=Date.now();mediaPathVerified=false;mediaPathNote='negotiating';retryCount=0;nextRetry=0;lastAudioFlow=Date.now();rememberConnectedPeer(c.peer);resetPlaybackTracking();ui.remoteAudio.autoplay=true;ui.remoteAudio.playsInline=true;ui.remoteAudio.muted=false;ui.remoteAudio.volume=1;ui.remoteAudio.srcObject=s;updateAudioControl();transportFailedAt=0;markTarget(dialTargetName,'connected');for(const t of s.getAudioTracks()){t.addEventListener('mute',()=>{remoteAudioInterruptedAt=Date.now();log('remote microphone temporarily interrupted; preserving call');});t.addEventListener('unmute',()=>{remoteAudioInterruptedAt=0;log('remote track resumed');play();});t.addEventListener('ended',()=>{log('remote audio track ended; requesting a fresh call');if(media===c&&!stopping){closeMedia();state('reconnecting','wait');}});}state('connected','live');holdRemote=false;problem('');relayMesh();if(!data?.open||remoteState==='offline'||remoteState.startsWith('disconnected'))remote('audio connected\ndiagnostics: '+(data?.open?'waiting for status':'connecting')+'\nincoming sound: not yet verified');startClock();play();heartbeat();dialData();});
c.on('close',()=>{if(media!==c)return;media=null;ui.remoteAudio.srcObject=null;if(!hasConnectedCall())stopClock();if(!stopping){if(!c.open)advanceTarget('closed before connected');nextRetry=Date.now()+1200;if(hasConnectedCall())state('connected','live');else{state('reconnecting','wait');remote('disconnected\nreason: '+(remoteReason||'unknown; connection ended'));}relayMesh();}});
c.on('error',e=>{log('media error: '+(e.type||e.message));if(media===c){closeMedia();if(!stopping)state(hasConnectedCall()?'connected':'reconnecting',hasConnectedCall()?'live':'wait');}});
}
function watchData(c){
if(data&&data!==c){if(data.open&&media?.open&&data.peer===media.peer){c.close();return;}if(data.open&&data.peer!==c.peer){c.close();return;}try{data.close();}catch{}}
data=c;
c.on('open',()=>{dataAttemptAt=0;presenceLost=false;hadPresence=true;lastRemote=Date.now();log('diagnostics linked');heartbeat();relayMesh();});
c.on('data',m=>{
if(c!==data||!m||typeof m!=='object')return;
lastRemote=Date.now();presenceLost=false;hadPresence=true;
if(m.type==='mesh-peers'){learnMesh(m);tryMeshJoin();}
if(m.type==='status'){if(m.device&&remoteDevice&&m.device!==remoteDevice&&media){log('ignored status from different participant');return;}if(m.device)remoteDevice=m.device;if(m.session&&remoteSession&&m.session!==remoteSession){log('remote session changed; preserving media until a new call is established');}remoteSession=m.session||remoteSession;holdRemote=false;remotePageHidden=!!m.pageHidden;remoteMicInterrupted=!!m.micInterrupted;if(remoteMicInterrupted&&!remoteAudioInterruptedAt)remoteAudioInterruptedAt=Date.now();if(!remoteMicInterrupted&&remoteAudioInterruptedAt)remoteAudioInterruptedAt=0;remote(m.state+'\nupdated: just now');}
if(m.type==='exit'){transmit({type:'exit-ack'});remoteReason=m.reason||'hang up';log('other person: '+remoteReason);holdRemote=true;closeMedia();if(hasConnectedCall())state('connected','live');else{remote('offline\nreason: '+remoteReason);state('waiting for rejoin','wait');}const stale=data;data=null;if(stale)try{stale.close();}catch{}}
});
c.on('close',()=>{if(data!==c)return;data=null;if(!stopping){log('diagnostics disconnected');if(media?.open)remote('audio connected\ndiagnostics: reconnecting');else if(Date.now()-lastRemote>25000)remote('unreachable\nreason: unknown');}});
c.on('error',e=>log('diagnostics error: '+e.message));
}
function dial(){
if(stopping||holdRemote||(slot<1&&!manualScan&&!rescueJoin&&!autoRescue)||!peer?.open||!stream||media||extraCalls.size>=2)return;
const targets=targetCandidates();
if(!targets.length)return;
const selected=targets[dialTargetIndex%targets.length];
if(!selected||selected.id===peer.id){log('skipped own peer ID');advanceTarget('self skipped');return;}
dialTargetName=selected.label;
markTarget(selected.label,'trying');
log('trying room slot '+selected.label);
try{
if(refreshRejoinActive){
  sessionId=crypto.randomUUID?.()||String(Date.now())+'-'+Math.random().toString(36).slice(2);
  log('rejoin attempt with a fresh session ID');
}
const c=peer.call(selected.id,stream,{metadata:{device:deviceId,session:sessionId,rejoin:refreshRejoinActive}});
if(c){callAttemptAt=Date.now();mediaEvents(c);}
else advanceTarget('no call created');
}catch(e){log('dial failed: '+e.message);advanceTarget('dial error');}
}
function dialData(){
if(stopping||!peer?.open||data||!media?.open||!media.peer)return;
try{dataAttemptAt=Date.now();log('connecting diagnostics to current audio peer');watchData(peer.connect(media.peer,{reliable:true}));}catch(e){log('data dial failed: '+e.message);}
}
/* A remote stream event does not prove either direction is carrying audio.
   Rejoin the same device with fresh metadata; the other participant need not reload. */
function repairDeadMedia(reason,manual=false){
 if(stopping||!stream||!peer?.open||!media?.open||document.hidden||audioSessionInterrupted)return false;
 if(connectedExtras().length)return false;
 const now=Date.now(),delays=[14000,23000,40000,65000,100000,150000];
 const delay=delays[Math.min(mediaRepairAttempts,delays.length-1)];
 if(!manual&&lastMediaRepairAt&&now-lastMediaRepairAt<delay)return false;
 if(manual&&lastMediaRepairAt&&now-lastMediaRepairAt<2500)return false;
 const oldPeer=media.peer;
 if(!oldPeer||!isSameRoomPeer(oldPeer)&&!directTarget)return false;
 lastMediaRepairAt=now;mediaRepairAttempts++;
 mediaPathVerified=false;mediaPathNote='rebuilding RTP';
 log('no usable WebRTC audio ('+reason+'); redialing the SAME participant without asking them to reload');
 if(isSameRoomPeer(oldPeer))rememberConnectedPeer(oldPeer);
 refreshRejoinActive=true;manualScan=true;holdRemote=false;autoRescue=true;
 sessionId=crypto.randomUUID?.()||String(Date.now())+'-'+Math.random().toString(36).slice(2);
 closeMedia();
 const oldData=data;data=null;dataAttemptAt=0;
 if(oldData)try{oldData.close();}catch{}
 dialTargetIndex=0;nextRetry=0;retryCount=0;
 state('repairing audio','wait');
 remote('reconnecting existing participant\nreason: RTP never started; no reload needed');
 if(peer?.open)dial();
 return true;
}
async function inspectAudio(){
if(statsBusy||!media?.peerConnection||stopping)return;
const currentCall=media,pc=currentCall.peerConnection;if(pc.connectionState==='closed')return;
statsBusy=true;
try{
const reports=await pc.getStats();let inbound=null,outbound=null,loss=0,jitter=0,rtt=null;
reports.forEach(x=>{if(x.type==='inbound-rtp'&&(x.kind==='audio'||x.mediaType==='audio'))inbound=x;if(x.type==='outbound-rtp'&&(x.kind==='audio'||x.mediaType==='audio'))outbound=x;if(x.type==='candidate-pair'&&x.state==='succeeded'&&x.currentRoundTripTime!=null)rtt=x.currentRoundTripTime;});
 if(media!==currentCall||stopping)return;
 const inboundPackets=typeof inbound?.packetsReceived==='number'?inbound.packetsReceived:null;
 const outboundPackets=typeof outbound?.packetsSent==='number'?outbound.packetsSent:null;
 const pathHealthy=inboundPackets!==null&&inboundPackets>0&&(outboundPackets===null||outboundPackets>0);
 if(pathHealthy){mediaPathVerified=true;mediaPathNote='RTP received';mediaRepairAttempts=0;lastMediaRepairAt=0;}
 const elapsed=mediaOpenedAt?Date.now()-mediaOpenedAt:0;
 const ice=pc.iceConnectionState,transport=pc.connectionState;
 const noInbound=inboundPackets===null||inboundPackets===0,noOutbound=outboundPackets===0;
 if(isiOS&&elapsed>16000&&!mediaPathVerified&&!userMuted&&!remotePageHidden&&!remoteMicInterrupted&&!document.hidden&&!audioSessionInterrupted&&
    ((noInbound&&noOutbound)||(noInbound&&['failed','disconnected'].includes(ice))||
    (noInbound&&['failed','disconnected'].includes(transport)))){
    mediaPathNote='RTP absent — reconnecting';
    if(repairDeadMedia('incoming '+String(inboundPackets)+', outgoing '+String(outboundPackets)+', ICE '+ice))return;
 }
 mediaPathNote=mediaPathVerified?'RTP received':elapsed>7000?'waiting for RTP / ICE '+ice:'negotiating';
if(inbound){let count=inbound.packetsReceived||0;loss=inbound.packetsLost||0;jitter=inbound.jitter||0;
if(lastInboundPackets===null||count>lastInboundPackets)lastAudioFlow=Date.now();
lastInboundPackets=count;
const age=Date.now()-lastAudioFlow;
quality=age>15000?'dead':age>6500?'degraded':'good';
const energy=typeof inbound.totalAudioEnergy==='number'?inbound.totalAudioEnergy:null;
const emitted=typeof inbound.jitterBufferEmittedCount==='number'?inbound.jitterBufferEmittedCount:null;
const level=typeof inbound.audioLevel==='number'?inbound.audioLevel:null;
const energyGrowing=energy!==null&&lastStats?.energy!==null&&lastStats?.energy!==undefined&&energy>lastStats.energy;
const decodedGrowing=emitted!==null&&lastStats?.emitted!==null&&lastStats?.emitted!==undefined&&emitted>lastStats.emitted;
if(age>40000&&mediaOpenedAt&&Date.now()-mediaOpenedAt>45000&&!remotePageHidden&&!remoteMicInterrupted&&
!document.hidden&&!audioSessionInterrupted&&Date.now()-lastTransportRepair>60000&&media?.open){
lastTransportRepair=Date.now();
log('incoming audio packets stopped for 40s; reconnecting call');
closeMedia();state('reconnecting','wait');return;
}
if(age>30000&&!document.hidden&&!audioSessionInterrupted&&(pc.connectionState==='failed'||pc.connectionState==='closed'||pc.iceConnectionState==='failed')){log('transport failed and RTP stalled; rebuilding');closeMedia();state('reconnecting','wait');}
const previous=lastStats?.quality;if(quality!==previous)log('audio flow: '+quality+'; jitter '+Math.round(jitter*1000)+'ms'+(rtt!==null?', RTT '+Math.round(rtt*1000)+'ms':''));
lastStats={quality,packets:count,loss,jitter,rtt,energy,emitted,level,energyGrowing,decodedGrowing};
}else{
 quality='unknown (no inbound audio stats)';
 if(media?.open&&mediaOpenedAt&&Date.now()-mediaOpenedAt>12000)remote('audio stream attached\nincoming RTP: NOT CONFIRMED\nICE: '+(pc.iceConnectionState||'unknown'));
}
refresh();ui.localState.textContent+='\naudio quality: '+quality+(lastStats?.rtt!=null?'\nRTT: '+Math.round(lastStats.rtt*1000)+'ms':'')+
'\nincoming packets: '+(inbound?.packetsReceived??'unknown')+'\noutgoing packets: '+(outbound?.packetsSent??'unknown')+
'\ndecoding: '+(lastStats?.emitted==null?'unknown':lastStats.decodedGrowing?'active':'no new frames in last sample')+
'\nincoming sound: '+(lastStats?.energy==null?'unknown':lastStats.energyGrowing?'detected recently':'quiet / not detected')+
'\nplayback: '+(ui.remoteAudio.paused?'paused':ui.remoteAudio.readyState<2?'buffering':'playing (not proof of audible sound)')+'; session type: '+(navigator.audioSession?.type||'unavailable')+
'\nplayback restarts: '+playbackRepairCount+
'\nwebrtc: '+(pc.connectionState||'unknown')+'; ICE: '+(pc.iceConnectionState||'unknown')+
'\nmedia transport: '+mediaPathNote;
}catch(e){log('stats unavailable: '+e.name);}finally{statsBusy=false;}
}
function peerReady(p,index,ticket){
p.on('open',()=>{
if(p!==peer||ticket!==epoch||stopping){p.destroy();return;}
slot=index;dialTargetIndex=0;if(!hasConnectedCall())state((rescueJoin||autoRescue)?'finding existing call':'waiting','wait');refresh();
if(index>=1||manualScan||rescueJoin||autoRescue){holdRemote=false;dial();}
clearTimers();
redialTimer=setInterval(()=>{
if(stopping||ticket!==epoch||!navigator.onLine)return;
if(peer?.disconnected&&!peer.destroyed){try{peer.reconnect();}catch{}}
if(slot>=1||manualScan||rescueJoin||autoRescue){if(media&&!media.open&&callAttemptAt&&Date.now()-callAttemptAt>((rescueJoin||autoRescue)?4500:8000)){log('outgoing call timed out on slot '+dialTargetName+'; trying another slot');advanceTarget('no answer');closeMedia();if(rescueJoin||autoRescue)nextRetry=0;}if(data&&!data.open&&dataAttemptAt&&Date.now()-dataAttemptAt>12000){log('diagnostics timed out; reconnecting');const old=data;data=null;try{old.close();}catch{}}if(!media&&!holdRemote&&Date.now()>=nextRetry){dial();retryCount=Math.min(retryCount+1,7);nextRetry=Date.now()+((rescueJoin||autoRescue)?600:Math.min(9000,1200*Math.pow(1.5,retryCount)));}if(!data&&media?.open)dialData();}
},2000);
healthTimer=setInterval(()=>{
if(stopping||ticket!==epoch)return;
heartbeat();
checkExtras();
inspectAudio();
inspectPlayback();
if(hadPresence&&lastRemote&&!presenceLost&&!document.hidden&&!audioSessionInterrupted&&Date.now()-lastRemote>60000&&media?.peerConnection&&['failed','closed'].includes(media.peerConnection.connectionState)){
  presenceLost=true;
  log('remote transport failed and signaling absent; reconnecting');
  remote('reconnecting\nreason: transport failure');
  closeMedia();
  const stale=data;data=null;if(stale)try{stale.close();}catch{}
  state('waiting for rejoin','wait');
}
if(track()?.readyState==='ended'||track()?.muted)scheduleMicRecovery('health check');
if(ui.remoteAudio.srcObject&&(ui.remoteAudio.paused||pendingAudio))scheduleAudioResume('health check');
if(peer?.destroyed&&Date.now()-peerRetryAt>14000){peerRetryAt=Date.now();log('signaling closed; attempting recovery');const old=peer;peer=null;try{old.destroy();}catch{}if(slot>=0)openPeer(slot,ticket);}
if(media?.peerConnection?.connectionState==='failed'&&transportFailedAt&&Date.now()-transportFailedAt>30000&&!document.hidden&&!audioSessionInterrupted){log('webrtc failed persistently; redialing');closeMedia();if(hasConnectedCall())state('connected','live');else state('reconnecting','wait');}
},3000);
});
p.on('call',c=>{
if(p!==peer||stopping||!stream){c.close();return;}
const existingExtra=extraCalls.get(c.peer);
if(existingExtra){
 if(!existingExtra.connected||existingExtra.call.peerConnection?.connectionState==='failed')removeExtra(existingExtra.call,'replaced');
 else{c.close();return;}
}
const incomingDevice=c.metadata?.device;
const incomingSession=c.metadata?.session;
if(media){
if(c.peer!==media.peer&&isSameRoomPeer(c.peer)&&incomingDevice&&incomingDevice!==remoteDevice&&extraCalls.size<1){
  if(startExtraCall(c,incomingDevice,incomingSession)){c.answer(stream);return;}
}
const prior=media.peerConnection;
const transportBad=prior?.connectionState==='failed'||prior?.connectionState==='closed'||prior?.iceConnectionState==='failed';
const oldUnresponsive=lastRemote>0&&Date.now()-lastRemote>30000;
const previousSession=remoteSession;
const stalledMedia=!!(lastAudioFlow&&Date.now()-lastAudioFlow>25000&&mediaOpenedAt&&Date.now()-mediaOpenedAt>25000);
const sameDeviceRejoin=!!(c.metadata?.rejoin&&incomingDevice&&remoteDevice&&incomingDevice===remoteDevice&&incomingSession&&
(previousSession?incomingSession!==previousSession:(transportBad||stalledMedia)));
if(!sameDeviceRejoin&&(!incomingDevice||!remoteDevice||incomingDevice!==remoteDevice||!incomingSession||incomingSession===previousSession||(!transportBad&&!oldUnresponsive))){
log('rejected incoming duplicate while existing call is protected');
c.close();return;
}
log(sameDeviceRejoin?'returning device reclaiming call after refresh':'returning device taking over unresponsive call');
closeMedia();
const old=data;data=null;if(old)try{old.close();}catch{}
}
if(incomingDevice)remoteDevice=incomingDevice;
if(incomingSession)remoteSession=incomingSession;
dialTargetName=allRoomSlots().find(t=>t.id===c.peer)?.label||'incoming';
mediaEvents(c);c.answer(stream);
});
p.on('connection',c=>{
if(p!==peer){c.close();return;}
if(media&&c.peer!==media.peer){
 if(extraCalls.has(c.peer)){watchExtraData(c);return;}
 c.close();return;
}
if(data?.open&&data.peer!==c.peer){c.close();return;}
watchData(c);
});
p.on('disconnected',()=>{if(p!==peer)return;log('signaling disconnected (reason unknown)');refresh();if(!stopping&&!p.destroyed){try{p.reconnect();}catch{}}});
p.on('close',()=>{if(p===peer)log('signaling closed');});
p.on('error',e=>{
if(p!==peer||ticket!==epoch||stopping)return;
log('PeerJS error: '+e.type);
if(e.type==='unavailable-id'&&index<ids.length-1){
const label=index<6?String.fromCharCode(65+index):'backup';
occupiedSlots.add(label);
log('slot '+label+' occupied (possibly a stale signaling session)');
try{p.destroy();}catch{}if(peer===p)peer=null;
if(index===0&&!rescueJoin){
  autoRescue=true;manualScan=true;
  log('A occupied: using an independent rescue ID and scanning A-F, without claiming B');
  state('finding existing call','wait');
  openPeer(ids.length-1,ticket);
}else openPeer(index+1,ticket);
return;
}
if(e.type==='unavailable-id'&&index===ids.length-1){occupiedSlots.add('backup');
  log('fresh reconnect identifiers unavailable; creating new identifiers');
  state('waiting for room','wait');
  try{p.destroy();}catch{}if(peer===p)peer=null;
  clearTimeout(roomRetryTimer);
  roomRetryTimer=setTimeout(()=>{if(ticket===epoch&&!stopping&&!peer&&stream){ids[6]='md-'+ids[0].slice(3,35)+'-r-'+(crypto.randomUUID?.().replace(/-/g,'')||Math.random().toString(36).slice(2));ids[7]='md-'+ids[0].slice(3,35)+'-r-'+(crypto.randomUUID?.().replace(/-/g,'')||Math.random().toString(36).slice(2));openPeer((rescueJoin||autoRescue)?7:6,ticket);}},2500);
  return;
}
if(e.type==='peer-unavailable'){const staleId=[...extraCalls.keys()].find(id=>String(e.message||'').includes(id));if(staleId){const rec=extraCalls.get(staleId);if(rec)removeExtra(rec.call,'peer unavailable');extraRetryAt.set(staleId,Date.now()+90000);discoveredPeers.delete(staleId);log('unregistered third-person ID; pausing retries');return;}if(media&&!media.open){const unavailableId=media.peer;const target=allRoomSlots().find(t=>t.id===unavailableId);if(target){emptyReports[target.label]=Date.now();markTarget(target.label,'empty (server says peer unavailable)');log('slot '+target.label+' not registered at last check');}advanceTarget('empty (not registered)');closeMedia();}if(!media)state(hasConnectedCall()?'connected':'waiting',hasConnectedCall()?'live':'wait');return;}
if(['network','server-error','socket-error','socket-closed','disconnected'].includes(e.type)){if(!hasConnectedCall())state('reconnecting','wait');return;}
problem('connection: '+e.type);
});
}
async function openPeer(index,ticket){
 if(stopping||ticket!==epoch||!stream)return;
 const iceServers=await callIceServers();
 if(stopping||ticket!==epoch||!stream)return;
 try{
  clearTimeout(roomRetryTimer);roomRetryTimer=null;
  const p=new Peer(ids[index],{debug:0,config:{iceServers}});
  peer=p;peerReady(p,index,ticket);
 }catch(e){problem('signaling setup failed: '+e.message);}
}
async function microphone(){
const supported=navigator.mediaDevices.getSupportedConstraints?.()||{};
const constraints={echoCancellation:true,autoGainControl:true,sampleRate:{ideal:48000},channelCount:{ideal:1}};
if(supported.noiseSuppression!==false)constraints.noiseSuppression=true;
let capture;
try{capture=await navigator.mediaDevices.getUserMedia({audio:constraints,video:false});}
catch(e){
if(e.name!=='OverconstrainedError'&&e.name!=='TypeError')throw e;
log('advanced audio constraints unavailable; using basic microphone');
capture=await navigator.mediaDevices.getUserMedia({audio:true,video:false});
}
const voice=capture.getAudioTracks()[0];
if(voice&&'contentHint' in voice){try{voice.contentHint='speech';}catch{}}
if(voice?.getSettings){const settings=voice.getSettings();log('voice processing: '+(settings.noiseSuppression===true?'enabled':settings.noiseSuppression===false?'unavailable/disabled':'browser-managed'));}
return capture;
}
function watchMicrophone(s){
for(const t of s.getAudioTracks()){
t.addEventListener('mute',()=>{if(stream!==s)return;localMicInterruptedAt=Date.now();log('microphone interrupted by another app or system; preserving call');refresh();heartbeat();scheduleMicRecovery('track muted');});
t.addEventListener('unmute',()=>{if(stream!==s)return;clearTimeout(micRetryTimer);micRetryTimer=null;micRetryCount=0;localMicInterruptedAt=0;log('microphone resumed');refresh();heartbeat();resumeCall('microphone resumed');});
t.addEventListener('ended',()=>{if(stopping||stream!==s)return;log('microphone ended; attempting recovery');refresh();scheduleMicRecovery('track ended');});
}
}
async function begin(scanRequested=false,options={}){
if(starting||stream||peer)return;
if(!options.directPeerId&&!options.roomPrimary&&ui.password.value==='1'){
window.dispatchEvent(new Event('muckyducky:admin-open'));
return;
}
starting=true;ui.callBtn.disabled=true;problem('');
try{
if(!window.Peer)throw Error('PeerJS did not load');
if(!navigator.mediaDevices?.getUserMedia)throw Error('microphone unavailable (HTTPS required)');
const savedPrimary=options.roomPrimary||null;
const requestedPeer=options.directPeerId||null;
if(requestedPeer&&!/^md-[a-f0-9]{42}-[a-f]$/.test(requestedPeer)&&!/^md-[a-f0-9]{32}-r-[a-z0-9-]+$/.test(requestedPeer))throw Error('invalid waiting peer');
const password=ui.password.value;
if(!savedPrimary&&!requestedPeer&&password.length<4)throw Error('enter a shared room password (4+ characters)');
state(savedPrimary?'rejoining':'starting','wait');
const ticket=++epoch;
const newIds=requestedPeer?idsFromPrimary('md-'+Array.from(crypto.getRandomValues(new Uint8Array(21)),v=>v.toString(16).padStart(2,'0')).join('')+'-a'):savedPrimary?idsFromPrimary(savedPrimary):await roomIds(password);
if(ticket!==epoch)return;
const isReturnToRoom=!!requestedPeer||rescueJoin||!!savedPrimary||wasInThisRoom(newIds[0]);
ids=newIds;clearExtras();directTarget=requestedPeer;dialTargetIndex=0;remoteDevice=null;targetHistory={};dialTargetName='none';occupiedSlots.clear();emptyReports={};manualScan=scanRequested||!!requestedPeer;autoRescue=false;
refreshRejoinActive=isReturnToRoom;
sessionId=crypto.randomUUID?.()||String(Date.now())+'-'+Math.random().toString(36).slice(2);
if(isReturnToRoom)log('returning to existing room with new call session');
prepareIOSAudioCapture();
const acquired=await microphone();
if(ticket!==epoch){acquired.getTracks().forEach(t=>t.stop());return;}
stream=acquired;
watchAudioSession();
userMuted=!!options.muted;
const t=track();if(t)t.enabled=!userMuted;
ui.muteBtn.textContent=userMuted?'unmute':'mute';
activeRoomPrimary=requestedPeer?null:ids[0];if(!requestedPeer){rememberCall();markRoomJoined(ids[0]);}
watchMicrophone(stream);controls(true);ui.restoreBtn.textContent=isiOS?'fix iPhone sound':'restore audio';ui.restoreBtn.hidden=true;refresh();if(rescueJoin){log('rescue join: using fresh ID, calling existing A/B slots without claiming them');state('finding existing call','wait');manualScan=true;openPeer(ids.length-1,ticket);}else if(requestedPeer){log('joining a reported waiting peer directly (no room password)');state('connecting to waiting peer','wait');openPeer(ids.length-1,ticket);}else openPeer(0,ticket);
}catch(e){
if(options.auto){
state('tap to rejoin','wait');
captureError(e,'automatic rejoin failed');
controls(true);
ui.muteBtn.hidden=true;
ui.restoreBtn.textContent='tap to rejoin';
ui.restoreBtn.hidden=false;
log('automatic rejoin needs a tap or microphone permission');
}else{state('offline');captureError(e);controls(false);}
if(stream){stream.getTracks().forEach(t=>t.stop());stream=null;}
}
finally{starting=false;ui.callBtn.disabled=false;}
}
window.addEventListener('muckyducky:admin-room-join',e=>{
  const primary=e.detail?.roomPrimary;
  if(typeof primary!=='string'||!/^md-[a-f0-9]{42}-a$/.test(primary))return;
  begin(true,{roomPrimary:primary});
});
window.addEventListener('muckyducky:admin-join',e=>{
  const target=e.detail?.peerId;
  if(typeof target!=='string')return;
  begin(true,{directPeerId:target});
});
ui.callBtn.addEventListener('click',()=>begin(false));
ui.endBtn.addEventListener('click',()=>teardown());
ui.muteBtn.addEventListener('click',()=>{const t=track();if(!t)return;userMuted=!userMuted;t.enabled=!userMuted;ui.muteBtn.textContent=userMuted?'unmute':'mute';rememberCall();log(userMuted?'muted':'unmuted');heartbeat();});
ui.scanBtn.addEventListener('click',()=>{
if(stopping||starting||hasConnectedCall())return;
if(!stream){begin(true);return;}
manualScan=true;holdRemote=false; // a previous exit must not permanently block a requested rejoin
if(media){closeMedia();}
if(dialTargetName!=='none')advanceTarget('skipped manually');
nextRetry=0;retryCount=0;
log('find waiting participant: scanning all known slots in this password-protected room');
if(peer?.open)dial();
else if(peer?.disconnected&&!peer.destroyed){try{peer.reconnect();}catch{}state('reconnecting signaling','wait');}
else if(peer?.destroyed||!peer){const old=peer;peer=null;try{old?.destroy();}catch{}openPeer(ids.length-1,epoch);}
else state('waiting for signaling','wait');
refresh();
});
ui.restoreBtn.addEventListener('click',()=>{
if(!stream&&!peer){const saved=readSavedCall();if(saved){begin(true,{roomPrimary:saved.roomPrimary,muted:!!saved.muted,auto:true});return;}}
if(isiOS&&stream){
  if(media?.open&&!mediaPathVerified&&mediaOpenedAt&&Date.now()-mediaOpenedAt>3000){
   if(repairDeadMedia('manual iPhone sound repair',true))return;
  }
  recoverIOSAudioRouting('restore button');
  const reattach=a=>{if(!a.srcObject)return;const original=a.srcObject;try{a.pause();a.srcObject=null;a.muted=false;a.volume=1;a.srcObject=original;}catch(e){log('audio reattach: '+e.name);}};
  reattach(ui.remoteAudio);
  for(const rec of extraCalls.values())if(rec.connected)reattach(rec.audio);
 }
 requestAudioSession();play();if(track()?.muted||track()?.readyState==='ended')scheduleMicRecovery('manual restore',true);
});
document.addEventListener('visibilitychange',()=>{log('page '+document.visibilityState);heartbeat();if(document.hidden){clearTimeout(micRetryTimer);micRetryTimer=null;}else{resumeCall('page visible');if(isiOS&&ui.remoteAudio.srcObject)repairIncomingPlayback('returned to Safari');}});
window.addEventListener('pagehide',()=>{log('pagehide: navigation, tab closure, or browser suspension (unknown)');});
window.addEventListener('pageshow',()=>{log('page resumed');refresh();resumeCall('page shown');});
window.addEventListener('focus',()=>{if(stream)resumeCall('window focused');});
window.addEventListener('online',()=>{log('internet reported online');heartbeat();resumeCall('network online');});
window.addEventListener('offline',()=>{log('internet reported offline');quality='degraded';heartbeat();});
navigator.mediaDevices?.addEventListener?.('devicechange',()=>{log('audio devices changed');refresh();resumeCall('audio device changed');if(isiOS&&ui.remoteAudio.srcObject)repairIncomingPlayback('audio device changed');});
ui.remoteAudio.addEventListener('pause',()=>{if(media&&!playbackRepairBusy){log('remote playback paused');scheduleAudioResume('playback paused');}});
ui.remoteAudio.addEventListener('stalled',()=>{if(media){log('incoming media playback stalled');scheduleAudioResume('stalled event');}});
ui.remoteAudio.addEventListener('waiting',()=>{if(media)log('incoming media buffering');});
ui.remoteAudio.addEventListener('playing',()=>{pendingAudio=false;updateAudioControl();});
ui.remoteAudio.addEventListener('error',()=>{log('audio element error');ui.restoreBtn.hidden=false;scheduleAudioResume('audio error');});
window.addEventListener('error',e=>problem('script error: '+e.message));
window.addEventListener('unhandledrejection',e=>problem('error: '+(e.reason?.message||String(e.reason))));
updateOnBoot();
function updateOnBoot(){
const saved=readSavedCall();
if(!saved){refresh();return;}
activeRoomPrimary=saved.roomPrimary;
controls(true);ui.muteBtn.hidden=true;
ui.restoreBtn.textContent='tap to rejoin';ui.restoreBtn.hidden=true;
state('rejoining','wait');refresh();
log('restoring previous active call after full refresh');
begin(true,{roomPrimary:saved.roomPrimary,muted:!!saved.muted,auto:true});
}
})();