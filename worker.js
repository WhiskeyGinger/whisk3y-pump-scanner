// Whisk3y Pump Scanner | read-only, no trading or paid trade-stream methods.
import { Platform } from './platform.js';
import { EngineRunner } from './engine-runner.js';
import { timed } from './timed.js';
import { runFeed, HOST } from './feed-host.js';
const VERSION = '1.3.0';
// Counts SQL rows written (Durable Object free/paid budgets are per row written) so /health shows where writes go.
function countingSql(raw, owner) {
  owner.rowsWritten = 0; owner.rowsWrittenSince = Date.now();
  return { exec: (...a) => { const c = raw.exec(...a); try { owner.rowsWritten += c.rowsWritten || 0; } catch {} return c; },
    get databaseSize() { return raw.databaseSize; } };
}
function writeStats(o) {
  const h = Math.max(1 / 60, (Date.now() - o.rowsWrittenSince) / 3600000);
  return { rowsWritten: o.rowsWritten, since: new Date(o.rowsWrittenSince).toISOString(), perDayEstimate: Math.round(o.rowsWritten / h * 24) };
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const int = (x,d,min,max) => x == null || x === '' || !Number.isFinite(Number(x)) ? d : Math.max(min,Math.min(max,Math.floor(Number(x))));
const finite = x => x == null || x === '' || typeof x === 'boolean' || !Number.isFinite(Number(x)) || Number(x)<0 ? null : Number(x);
const clean = (x,n=80) => String(x??'').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/[\\`*_~|<>\[\]@]/g,'').trim().slice(0,n);
const sol = x => x == null ? 'Unavailable' : x.toLocaleString('en-US',{maximumFractionDigits:4})+' SOL';
const money = x => x == null ? 'Unavailable' : '$'+x.toLocaleString('en-US',{maximumFractionDigits:2});
const ts = x => new Date(x).toISOString();
const validHook = value => {
  try {const u=new URL(value);return u.protocol==='https:' && u.hostname==='discord.com' && /^\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+\/?$/.test(u.pathname) && !u.username && !u.password && !u.hash && !u.search;} catch{return false;}
};
export function normalize(raw, now=Date.now(), pumpOnly=true) {
  if (!raw || typeof raw!=='object' || !BASE58.test(raw.mint??'')) return null;
  const type=String(raw.txType??raw.type??'').toLowerCase();
  const pool=String(raw.pool??'').toLowerCase();
  const kind=type==='create'?'launch':['migration','migrate','graduation'].includes(type)?'graduation':null;
  if (!kind || (pumpOnly && pool && !['pump','pumpfun','pump.fun','pump-amm','pumpswap','pump-swap'].includes(pool))) return null;
  const sourceTime=finite(raw.blockTime??raw.timestamp);
  const sourceMs=sourceTime==null?null:sourceTime<1e12?sourceTime*1000:sourceTime;
  return {key:kind+':'+raw.mint,kind,mint:raw.mint,name:clean(raw.name)||'Unknown token',symbol:clean(raw.symbol,24)||'?',wallet:BASE58.test(raw.traderPublicKey??'')?raw.traderPublicKey:null,signature:SIGNATURE.test(raw.signature??'')?raw.signature:null,cap:finite(raw.marketCapSol),buy:finite(raw.solAmount),initialTokens:finite(raw.initialBuy),curveSol:finite(raw.vSolInBondingCurve),pool:pool||null,received:now,sourceMs:sourceMs!==null && sourceMs<=now+5000 && sourceMs>now-86400000?sourceMs:null};
}
export function launchEmbed(e,now=Date.now()) {
  const fields=[{name:'Market cap (feed)',value:sol(e.cap),inline:true},{name:'Initial buy (SOL)',value:sol(e.buy),inline:true},{name:'Feed → queued send',value:Math.max(0,now-e.received)+' ms',inline:true},{name:'Contract address',value:'`'+e.mint+'`'},{name:'Research',value:'[Pump.fun](https://pump.fun/coin/'+e.mint+') • [Solscan](https://solscan.io/token/'+e.mint+') • [DexScreener](https://dexscreener.com/solana/'+e.mint+')'}];
  if(e.wallet)fields.splice(3,0,{name:'Creator wallet (feed)',value:'[View wallet](https://solscan.io/account/'+e.wallet+')',inline:true});
  if(e.signature)fields.push({name:'Transaction',value:'[View on Solscan](https://solscan.io/tx/'+e.signature+')'});
  return {title:(e.kind==='graduation'?'🎓 MIGRATION DETECTED':'🚀 NEW LAUNCH')+' | '+e.name+' ($'+e.symbol+')',url:'https://pump.fun/coin/'+e.mint,color:e.kind==='graduation'?0x9b59b6:0x26d07c,fields,timestamp:ts(e.received),footer:{text:'WHISK3Y INTELLIGENCE • Unverified event • Not a buy signal'}};
}
export function detailEmbed(e,d,now=Date.now()){
  const fields=[{name:'Contract address',value:'`'+e.mint+'`'},{name:'DEX liquidity (indexed pair)',value:money(d.liquidity),inline:true},{name:'DEX volume (5m)',value:money(d.volume),inline:true},{name:'Top 10 token accounts',value:d.concentration==null?'Unavailable':d.concentration.toFixed(2)+'% of supply',inline:true},{name:'Creator recent signatures',value:d.signatures==null?'Unavailable':d.signatures+' (max 20; not token launches)',inline:true},{name:'Mint authority',value:d.mintAuthority??'Unavailable',inline:true},{name:'Freeze authority',value:d.freezeAuthority??'Unavailable',inline:true},{name:'Indexed social links',value:d.socials?.length?d.socials.join(' • '):'Not indexed / unavailable'}];
  return {title:'🔎 TOKEN SNAPSHOT | '+e.name+' ($'+e.symbol+')',url:'https://pump.fun/coin/'+e.mint,color:0x3498db,fields,description:'Account concentration can include bonding curves, pool vaults and multiple accounts per owner. Missing data is not a safety signal.',timestamp:ts(now),footer:{text:'WHISK3Y • Read-only snapshot • Not audited or a buy signal'}};
}
async function fetchTimed(url,opts={},ms=6000){
  return timed(signal=>fetch(url,{...opts,signal,redirect:'manual'}),ms);
}
async function rpc(url,method,params){
  if(!url)return null;
  try {const r=await fetchTimed(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}); if(!r.ok)return null; const j=await r.json();return j.error?null:j.result??null;}catch{return null;}
}
function safeSocial(x){
  try{const u=new URL(x);const host=u.hostname.toLowerCase(); if(u.protocol!=='https:'||u.username||u.password||!['x.com','twitter.com','t.me','discord.gg','discord.com','www.x.com'].includes(host))return null; return '['+host+']('+u.origin+u.pathname.split('/').map(encodeURIComponent).join('/')+')';}catch{return null;}
}
export async function enrich(e,rpcUrl){
  const opt={commitment:'confirmed'};
  const dex=async()=>{try{const r=await fetchTimed('https://api.dexscreener.com/token-pairs/v1/solana/'+e.mint);if(!r.ok)return null;const a=await r.json();return Array.isArray(a)?a.filter(p=>p.baseToken?.address===e.mint).sort((a,b)=>(finite(b.liquidity?.usd)??-1)-(finite(a.liquidity?.usd)??-1))[0]??null:null;}catch{return null;}};
  const [pair,largest,supply,info,sigs]=await Promise.all([dex(),rpc(rpcUrl,'getTokenLargestAccounts',[e.mint,opt]),rpc(rpcUrl,'getTokenSupply',[e.mint,opt]),rpc(rpcUrl,'getAccountInfo',[e.mint,{...opt,encoding:'jsonParsed'}]),e.wallet?rpc(rpcUrl,'getSignaturesForAddress',[e.wallet,{...opt,limit:20}]):null]);
  let concentration=null;
  try{const total=BigInt(supply?.value?.amount??0);if(total>0n&&Array.isArray(largest?.value)){const sum=largest.value.slice(0,10).reduce((a,b)=>a+BigInt(b.amount),0n);if(sum<=total)concentration=Number(sum*10000n/total)/100;}}catch{}
  const parsed=info?.value?.data?.parsed?.info;
  const authority=k=>parsed&&Object.hasOwn(parsed,k)?parsed[k]===null?'None reported':'Present':'Unavailable';
  return {liquidity:finite(pair?.liquidity?.usd),volume:finite(pair?.volume?.m5),concentration,signatures:Array.isArray(sigs)?sigs.length:null,mintAuthority:authority('mintAuthority'),freezeAuthority:authority('freezeAuthority'),socials:Array.isArray(pair?.info?.socials)?pair.info.socials.map(x=>safeSocial(x.url)).filter(Boolean).slice(0,3):[]};
}
export async function postDiscord(url,embeds){
  if(!validHook(url))return {permanent:true,status:0,error:'invalid_webhook_configuration'};
  try{
    const r=await fetchTimed(url+'?wait=true',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'Whisk3y',allowed_mentions:{parse:[]},embeds})},8000);
    const reset=Number(r.headers.get('x-ratelimit-reset-after'))||0;
    const blocked=r.headers.get('x-ratelimit-remaining')==='0'?Math.ceil(reset*1000)+100:0;
    if(r.ok){try{await r.body?.cancel();}catch{};return {ok:true,status:r.status,delay:blocked};}
    if(r.status===429){let j={};try{j=await r.json();}catch{};return {retry:true,status:429,delay:Math.max(1000,Math.ceil((Number(j.retry_after)||Number(r.headers.get('retry-after'))||2)*1000)+100)};}
    await r.arrayBuffer();
    return {permanent:r.status>=300&&r.status<500,status:r.status,retry:r.status>=500,error:'http_'+r.status};
  }catch(err){const m=String(err?.message??'');const tag=/timeout|timed out|abort/i.test(m)?'timeout_or_abort':/redirect/i.test(m)?'redirect_configuration':/network|connection|disconnected|fetch/i.test(m)?'network':'runtime_exception';return {retry:true,status:0,error:tag};}
}
const MAX_PENDING=2000, ALARM_MS=30000, HANDSHAKE_MS=20000, BAN_WAIT_MS=65*60000, HOST_SILENT_MS=45000, HOST_REDIAL_MS=5000;
export class Scanner {
  constructor(ctx,env){
    this.ctx=ctx;this.env=env;this.sql=countingSql(ctx.storage.sql,this);
    this.sql.exec('CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, received INTEGER NOT NULL, due INTEGER NOT NULL, state INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, latency INTEGER)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS pending_due ON events(kind,due) WHERE state=0');
    this.sql.exec('CREATE INDEX IF NOT EXISTS done_received ON events(received) WHERE state<>0');
    this.sql.exec("CREATE INDEX IF NOT EXISTS launch_latency ON events(received DESC) WHERE kind='launch' AND state=1 AND latency IS NOT NULL");
    this.sql.exec('CREATE TABLE IF NOT EXISTS metrics (key TEXT PRIMARY KEY, value INTEGER NOT NULL)');
    this.sock=null;this.connecting=null;this.draining=false;this.detailing=false;this.nextConnect=0;this.failures=0;this.lastWire=0;this.lastEvent=0;this.connectedSince=0;this.detailWindow=0;this.detailCount=0;this.hookReady=new Map();this.timer=null;this.timerAt=0;this.lastCleanup=0;this.error=null;
    this.discordStatus=null;this.discordError=null;this.lastDiscordAccepted=null;this.feedStage='idle';this.feedError=null;this.feedHandshakeStatus=null;this.lastConnectAttempt=0;this.lastFeedCloseCode=null;
    // WHISK3Y Blueprint Phase 1 platform, shadow mode. Isolated: any failure here leaves the alerts untouched.
    this.platform=null;this.platformError=null;this.born=Date.now();this.lastBeat=0;this.handovers=0;
    if(env.PLATFORM_ENABLED!=='false'){try{this.platform=new Platform(this.sql,{txn:fn=>ctx.storage.transactionSync(fn)}).init();}catch{this.platformError='init_failed';}}
    // Phase 2 engines (shadow). ENGINES_ENABLED=false turns them off; they need the platform.
    this.engines=null;
    if(this.platform&&env.ENGINES_ENABLED!=='false'){try{this.engines=new EngineRunner({sql:this.sql,platform:this.platform,env}).init();this.platform.onEvent=(e,t)=>this.engines.onEvent(e,t);}catch{this.platformError='engines_init_failed';}}
    const cooldown=this.sql.exec("SELECT key,value FROM metrics WHERE key IN ('feed_cooldown_until','feed_cooldown_status','feed_failures')").toArray();
    // Kept across restarts: without it every restart began again at zero and dialled at once, which PumpPortal answers with a timed ban.
    this.failures=Math.max(0,cooldown.find(x=>x.key==='feed_failures')?.value??0);
    this.nextConnect=Math.max(0,cooldown.find(x=>x.key==='feed_cooldown_until')?.value??0);
    if(this.nextConnect>Date.now()){this.feedHandshakeStatus=cooldown.find(x=>x.key==='feed_cooldown_status')?.value??null;this.feedStage='cooldown';this.feedError='provider_cooldown';}
  }
  platformCall(fn){if(!this.platform)return;try{return fn(this.platform);}catch{this.platformError='platform_call_failed';}}
  metric(k,n=1){this.sql.exec('INSERT INTO metrics VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=value+excluded.value',k,n);}
  async watchdog(){const at=await this.ctx.storage.getAlarm();if(at===null||at>Date.now()+ALARM_MS)await this.ctx.storage.setAlarm(Date.now()+ALARM_MS);}
  wake(ms=0){
    const at=Date.now()+ms;if(this.timer&&this.timerAt<=at)return;
    if(this.timer)clearTimeout(this.timer);this.timerAt=at;
    this.timer=setTimeout(()=>{this.timer=null;this.timerAt=0;this.ctx.waitUntil(this.tick().catch(()=>{this.error='tick_failed';}));},ms);
  }
  enabled(){return this.env.ENABLED!=='false'&&validHook(this.env.DISCORD_LAUNCH_WEBHOOK);}
  detailsEnabled(){const u=this.env.DISCORD_DETAILS_WEBHOOK;return validHook(u)&&u!==this.env.DISCORD_LAUNCH_WEBHOOK&&u!==this.env.DISCORD_GRADUATED_WEBHOOK;}
  hook(kind){return kind==='detail'?this.env.DISCORD_DETAILS_WEBHOOK:kind==='graduation'?(this.env.DISCORD_GRADUATED_WEBHOOK||this.env.DISCORD_LAUNCH_WEBHOOK):this.env.DISCORD_LAUNCH_WEBHOOK;}
  async connect(){
    if(this.sock?.readyState===1||this.connecting||this.host()||Date.now()<this.nextConnect||!this.enabled())return;
    const run=async()=>{
      this.lastConnectAttempt=Date.now();this.setMetric('last_dial',this.lastConnectAttempt);this.setMetric('last_dial_result',0);this.feedStage='handshake';this.feedHandshakeStatus=null;
      try{
        const base=this.env.PUMPPORTAL_URL||'https://pumpportal.fun/api/data',suffix=this.env.PUMPPORTAL_API_KEY?'?api-key='+encodeURIComponent(this.env.PUMPPORTAL_API_KEY):'';
        // Cloudflare's documented WebSocket upgrade path. No AbortSignal or
        // redirect-following: retain the handshake status and never forward a key.
        // A handshake that is never answered used to leave the scanner waiting forever (Dec 21 outage), so it gives up after 20 s.
        const dial=fetch(base+suffix,{headers:{Upgrade:'websocket'},redirect:'manual'});
        let late=false,timer;
        dial.then(x=>{if(late&&x.webSocket){try{x.webSocket.accept();x.webSocket.close(1000,'Too late');}catch{}}},()=>{});
        const r=await Promise.race([dial,new Promise((_,no)=>{timer=setTimeout(()=>{late=true;no(new Error('timeout'));},this.handshakeMs??HANDSHAKE_MS);})]).finally(()=>clearTimeout(timer));
        this.feedHandshakeStatus=r.status;
        const ws=r.webSocket;
        if(!ws||r.status!==101){
          this.feedError='upgrade_http_'+r.status;
          this.error=this.feedError;
          try{await r.body?.cancel();}catch{}
          this.scheduleReconnect([401,403,429].includes(r.status)?3600000:null);
          return;
        }
        this.feedStage='accepting';
        this.sock=ws;this.lastWire=Date.now();this.connectedSince=Date.now();
        ws.addEventListener('message',ev=>{if(this.sock!==ws)return;this.onWire(typeof ev.data==='string'?ev.data:new TextDecoder().decode(ev.data),()=>{this.sock=null;try{ws.close(1000,'Subscription rejected');}catch{}});});
        const lost=(ev)=>{if(this.sock!==ws)return;this.sock=null;this.platformCall(p=>p.disconnected());this.lastFeedCloseCode=Number.isInteger(ev?.code)?ev.code:null;this.feedError='socket_'+(this.lastFeedCloseCode??'error');this.error=this.feedError;try{ws.close();}catch{};this.scheduleReconnect(this.lastFeedCloseCode===1008?3600000:null);};
        ws.addEventListener('close',lost);ws.addEventListener('error',lost);
        ws.accept();
        this.feedStage='subscribing';
        ws.send(JSON.stringify({method:'subscribeNewToken'}));ws.send(JSON.stringify({method:'subscribeMigration'}));
        this.setMetric('last_dial_result',1);this.feedStage='connected';this.feedError=null;this.error=null;this.nextConnect=0;this.platformCall(p=>p.connected());
      }catch(err){
        const stage=this.feedStage;
        if(this.sock){const ws=this.sock;this.sock=null;try{ws.close();}catch{}}
        // Deliberately don't expose URLs, credentials, response bodies or raw errors.
        const msg=String(err?.message??'');const tag=/timeout|timed out/i.test(msg)?'timeout':/abort/i.test(msg)?'aborted':/network|connection|socket|fetch|disconnected/i.test(msg)?'network':/not supported|unsupported/i.test(msg)?'unsupported':'exception';
        this.feedError=stage+'_'+tag;this.error=this.feedError;
        const status=msg.match(/(?:status(?: code)?|response|HTTP)\s*[:=]?\s*(401|403|429)\b/i);
        if(status)this.feedHandshakeStatus=Number(status[1]);
        this.scheduleReconnect(status?3600000:null,tag==='timeout'&&stage==='handshake');
      }
    };
    this.connecting=run();try{await this.connecting;}finally{this.connecting=null;}
  }
  // One PumpPortal message, from our own socket or from the worker that holds it.
  onWire(text,drop){
    this.lastWire=Date.now();try{const data=JSON.parse(text);for(const raw of Array.isArray(data)?data:[data]){
      if(raw&&typeof raw==='object'&&(raw.error||typeof raw.message==='string'&&/error|invalid|denied|unauthorized|forbidden|rate.limit/i.test(raw.message))){
        this.feedError='subscription_rejected';this.error=this.feedError;this.feedStage='subscription_rejected';drop();
        this.scheduleReconnect(3600000);break;
      }
      this.platformCall(p=>p.ingest(raw));
      this.ingest(raw);
    }}catch{this.error='message_parse_failed';}
  }
  // ── the feed held by the minute worker (feed-host.js). FEED_HOST=object is the old way: this object keeps the socket itself. ──
  hostOn(){return this.env.FEED_HOST==='worker'&&typeof this.ctx.acceptWebSocket==='function';}
  hostsOf(role){return typeof this.ctx.getWebSockets==='function'?this.ctx.getWebSockets('feed').filter(w=>{try{return w.readyState===1&&w.deserializeAttachment()?.role===role;}catch{return false;}}):[];}
  host(){return this.hostsOf('active')[0]??null;}
  feedLive(){if(this.sock?.readyState===1)return true;const h=this.host();return Boolean(h&&h.deserializeAttachment().up);}
  // May this worker hold the feed? One active, at most one waiting. 409 = not now, the next minute asks again.
  hostFeed(req){
    const now=Date.now(),no=why=>Response.json({error:why},{status:409});
    if(!this.hostOn()||!this.enabled())return no('off');if(req.headers.get('upgrade')?.toLowerCase()!=='websocket')return new Response('Upgrade required',{status:426});
    const active=this.host();if(this.connecting)return no('dialling');
    if(active){if(this.hostsOf('standby').length||now-active.deserializeAttachment().at<(this.handMs??HOST.handMs))return no('busy');}
    else if(now<this.nextConnect)return no('waiting');
    const [client,server]=Object.values(new WebSocketPair());this.ctx.acceptWebSocket(server,['feed']);
    if(active){server.serializeAttachment({role:'standby',at:now});try{active.send('stop');}catch{this.hostGone(active);}}   // the old one closes PumpPortal, says "end", then this one may dial
    else{let wait=0;if(this.sock){const s=this.sock;this.sock=null;try{s.close();}catch{}wait=300;this.platformCall(p=>p.disconnected(now,'feed_handover'));}this.hostGo(server,wait);}
    return new Response(null,{status:101,webSocket:client});
  }
  hostGo(ws,wait=0){
    const now=Date.now();ws.serializeAttachment({role:'active',at:now,up:false});this.lastBeat=now;this.lastConnectAttempt=now;this.setMetric('last_dial',now);this.setMetric('last_dial_result',0);this.feedStage='handshake';this.feedHandshakeStatus=null;
    try{ws.send(wait?'go:'+wait:'go');}catch{this.hostGone(ws);}
  }
  retire(ws){try{ws.serializeAttachment({role:'done',at:Date.now()});}catch{}try{ws.close(1000,'Done');}catch{}}
  // The active worker stopped. Planned: the waiting one dials. Nobody waiting: this object dials itself until the next minute's worker takes over.
  hostEnded(ws,planned){
    this.retire(ws);this.platformCall(p=>p.disconnected(Date.now(),planned?'feed_handover':'feed_disconnected'));const next=this.hostsOf('standby')[0];
    if(next){this.handovers++;this.hostGo(next,300);return;}
    this.feedStage='retry_wait';this.nextConnect=Date.now()+(planned?300:HOST_REDIAL_MS);this.wake(planned?300:HOST_REDIAL_MS);
  }
  hostGone(ws){this.feedError='feed_worker_lost';this.error=this.feedError;this.hostEnded(ws,false);}
  hostFailed(ws,cooldown,silent=false){this.retire(ws);for(const w of this.hostsOf('standby'))this.retire(w);this.scheduleReconnect(cooldown,silent);}
  async webSocketMessage(ws,msg){
    const a=ws.deserializeAttachment();if(a?.role!=='active'||typeof msg!=='string')return;this.lastBeat=Date.now();const k=msg[0];
    if(k==='h')return;
    if(k==='m'){this.onWire(msg.slice(1),()=>{for(const w of [ws,...this.hostsOf('standby')])this.retire(w);});return;}
    if(k!=='j')return;let j;try{j=JSON.parse(msg.slice(1));}catch{return;}
    if(j.t==='up'){ws.serializeAttachment({...a,up:true});this.feedHandshakeStatus=101;this.setMetric('last_dial_result',1);this.lastWire=this.connectedSince=Date.now();this.feedStage='connected';this.feedError=null;this.error=null;this.nextConnect=0;this.platformCall(p=>p.connected());}
    else if(j.t==='end')this.hostEnded(ws,true);
    else if(j.t==='fail'){const st=Number.isInteger(j.status)?j.status:null;this.feedHandshakeStatus=st;this.feedError=String(j.tag||'handshake_exception').replace(/[^a-z0-9_]/g,'').slice(0,40);this.error=this.feedError;this.hostFailed(ws,[401,403,429].includes(st)?3600000:null,this.feedError==='handshake_timeout');}
    else if(j.t==='lost'){this.lastFeedCloseCode=Number.isInteger(j.code)?j.code:null;this.feedError='socket_'+(this.lastFeedCloseCode??'error');this.error=this.feedError;this.hostFailed(ws,this.lastFeedCloseCode===1008?3600000:null);}
  }
  async webSocketClose(ws){let a=null;try{a=ws.deserializeAttachment();}catch{}if(a?.role==='active')this.hostGone(ws);else this.retire(ws);}
  async webSocketError(ws){return this.webSocketClose(ws);}
  // Survives restarts, so /health can tell a feed that never connects from an object that keeps being restarted.
  saved(){const m=Object.fromEntries(this.sql.exec("SELECT key,value FROM metrics WHERE key IN ('last_tick','last_dial','last_dial_result','feed_failures')").toArray().map(x=>[x.key,x.value]));
    return {lastTick:m.last_tick?ts(m.last_tick):null,lastDial:m.last_dial?ts(m.last_dial):null,lastDialResult:m.last_dial===undefined?null:['no_answer_recorded','connected','failed'][m.last_dial_result]??null,failuresInARow:m.feed_failures??0};}
  setMetric(k,v){this.sql.exec('INSERT INTO metrics VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',k,v);}
  scheduleReconnect(cooldown=null,silent=false){
    // Three unanswered handshakes in a row look like PumpPortal's ban, which ends after an hour without attempts: stay quiet for 65 minutes, then try again.
    if(silent&&cooldown===null&&this.failures>=2)cooldown=BAN_WAIT_MS;
    this.platformCall(p=>p.disconnected());
    this.failures++;this.setMetric('last_dial_result',2);this.setMetric('feed_failures',Math.min(1000,this.failures));const delay=cooldown??Math.min(300000,10000*2**Math.min(5,this.failures-1))+Math.floor(Math.random()*1000);
    this.nextConnect=Date.now()+delay;this.feedStage=cooldown?'cooldown':'retry_wait';
    this.setMetric('feed_cooldown_until',this.nextConnect); // short waits too, so a restart keeps them
    if(cooldown){this.sql.exec("INSERT INTO metrics VALUES ('feed_cooldown_status',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",this.feedHandshakeStatus??0);}
    if(delay<=60000)this.wake(delay); // long waits are handled by the scheduled watchdog
  }
  ingest(raw){
    const e=normalize(raw,Date.now(),this.env.PUMP_ONLY!=='false');if(!e)return;this.lastEvent=Date.now();if(this.failures){this.failures=0;this.setMetric('feed_failures',0);}this.feedStage='receiving';this.feedError=null;
    const min=finite(this.env.MIN_DEV_BUY_SOL)??0;
    if(e.kind==='launch'&&min>0&&(e.buy===null||e.buy<min))return;
    if(e.sourceMs&&Date.now()-e.sourceMs>int(this.env.MAX_ALERT_AGE_SECONDS,300,30,3600)*1000)return;
    // Limit only pending rows, not the entire deduplication history.
    const full=this.sql.exec('SELECT 1 FROM events WHERE state=0 LIMIT 1 OFFSET ?',MAX_PENDING-1).toArray().length;
    if(full){this.metric('overflow');return;}
    const r=this.sql.exec('INSERT OR IGNORE INTO events(id,kind,payload,received,due) VALUES (?,?,?,?,?)',e.key,e.kind,JSON.stringify(e),e.received,e.received);
    if(r.rowsWritten)this.wake(0);
  }
  async tick(){
    this.setMetric('last_tick',Date.now());
    await this.watchdog();
    let dialling=null;
    if(!this.enabled()){for(const r of ['standby','active'])for(const w of this.hostsOf(r))this.retire(w);if(this.sock){const s=this.sock;this.sock=null;try{s.close();}catch{}}return;}
    const now=Date.now();
    if(this.sock&&((now-this.lastWire>120000)||(now-this.connectedSince>14*60*1000&&now-this.lastEvent>60000))){
      const s=this.sock;this.sock=null;try{s.close();}catch{};this.nextConnect=0;
    }
    // A worker that went silent, or a feed without one message for two minutes: start again. The times count from this object's own start.
    {const h=this.host();if(h){if(!this.hostOn())this.hostEnded(h,true);else if(now-Math.max(this.lastBeat,this.born)>HOST_SILENT_MS||h.deserializeAttachment().up&&now-Math.max(this.lastWire,this.born)>120000)this.hostGone(h);}}
    if(!this.sock&&!this.connecting&&!this.host()){if(now>=this.nextConnect)dialling=this.connect();else if(this.nextConnect-now<=60000)this.wake(this.nextConnect-now);}
    if(now-this.lastCleanup>3600000){
      this.sql.exec("UPDATE events SET state=2 WHERE state=0 AND kind='detail' AND received<?",now-300000);
      this.sql.exec('DELETE FROM events WHERE state<>0 AND received<?',now-7*86400000);this.lastCleanup=now;
    }
    this.platformCall(p=>p.flushIfDue(now));
    if(this.engines&&!this.stepping){this.stepping=true;this.ctx.waitUntil(this.engines.step(now).catch(()=>{this.platformError='engines_step_failed';}).finally(()=>{this.stepping=false;}));}
    if(this.platform&&validHook(this.env.DISCORD_SHADOW_WEBHOOK)&&!this.shadowing){this.shadowing=true;this.ctx.waitUntil(this.platform.deliver({shadow:this.env.DISCORD_SHADOW_WEBHOOK}).catch(()=>{this.platformError='shadow_delivery_failed';}).finally(()=>{this.shadowing=false;}));}
    if(!this.draining){this.draining=true;this.ctx.waitUntil(this.drain().catch(()=>{this.error='delivery_failed';}).finally(()=>{this.draining=false;this.schedulePending();}));}
    if(!this.detailing&&this.detailsEnabled()&&int(this.env.DETAILS_PER_MINUTE,6,0,30)>0){this.detailing=true;this.ctx.waitUntil(this.doDetail().catch(()=>{this.error='enrichment_failed';}).finally(()=>{this.detailing=false;this.schedulePending();}));}
    // Stay awake until the handshake is answered or gives up (20 s): left in the background, the object kept restarting before it finished.
    if(dialling)await dialling.catch(()=>{this.error='connect_failed';});
  }
  schedulePending(){
    const now=Date.now();const row=this.sql.exec('SELECT MIN(due) as due FROM events WHERE state=0 AND kind<>\'detail\'').one();
    if(row.due!=null){if(!this.draining)this.wake(Math.max(100,row.due-now));}
    if(this.detailsEnabled()&&int(this.env.DETAILS_PER_MINUTE,6,0,30)>0&&!this.detailing){
      const d=this.sql.exec("SELECT MIN(due) as due FROM events WHERE state=0 AND kind='detail'").one();
      if(d.due!=null)this.wake(Math.max(100,d.due-now));
    }
  }
  async drain(){
    const now=Date.now(), cutoff=now-int(this.env.MAX_ALERT_AGE_SECONDS,300,30,3600)*1000;
    this.sql.exec("UPDATE events SET state=2 WHERE state=0 AND kind<>'detail' AND received<?",cutoff);
    for(const kind of ['launch','graduation']){
      const url=this.hook(kind), ready=this.hookReady.get(url)||0;
      if(ready>Date.now()){this.sql.exec('UPDATE events SET due=? WHERE state=0 AND kind=? AND due<?',ready,kind,ready);continue;}
      const rows=this.sql.exec('SELECT * FROM events WHERE state=0 AND kind=? AND due<=? ORDER BY received LIMIT 4',kind,Date.now()).toArray();
      if(!rows.length)continue;
      const embeds=rows.map(x=>launchEmbed(JSON.parse(x.payload)));
      const result=await postDiscord(url,embeds); // max four short embeds to stay below Discord aggregate limits
      const delivered=Date.now();
      this.discordStatus=result.status??null;this.discordError=result.ok?null:(result.error??'http_'+result.status);
      if(result.ok){
        this.lastDiscordAccepted=delivered;
        if(this.error?.startsWith('discord_'))this.error=null;
        this.hookReady.set(url,delivered+(result.delay||0));
        for(const x of rows){
          this.sql.exec('UPDATE events SET state=1,latency=? WHERE id=?',delivered-x.received,x.id);
          if(kind==='launch'&&this.detailsEnabled()&&int(this.env.DETAILS_PER_MINUTE,6,0,30)>0){
            const cap=int(this.env.DETAILS_PER_MINUTE,6,0,30);const minute=Math.floor(delivered/60000);
            if(this.detailWindow!==minute){this.detailWindow=minute;this.detailCount=0;}
            if(this.detailCount<cap){this.detailCount++;this.sql.exec("INSERT OR IGNORE INTO events(id,kind,payload,received,due) VALUES (?,'detail',?,?,?)",'detail:'+x.id,x.payload,x.received,delivered+5000);}
          }
        }
      }else this.failRows(rows,result,url);
    }
  }
  failRows(rows,result,url){
    const now=Date.now();
    if(result.status===429)this.hookReady.set(url,now+result.delay);
    for(const x of rows){const terminal=result.permanent||x.attempts>=5;const delay=result.delay||Math.min(60000,1000*2**x.attempts);this.sql.exec('UPDATE events SET state=?, attempts=attempts+1,due=? WHERE id=?',terminal?2:0,now+delay,x.id);}
    this.error='discord_'+(result.status||result.error||'network_or_configuration');
  }
  async doDetail(){
    const now=Date.now();this.sql.exec("UPDATE events SET state=2 WHERE state=0 AND kind='detail' AND received<?",now-300000);
    const url=this.hook('detail'),ready=this.hookReady.get(url)||0;if(ready>now){this.sql.exec("UPDATE events SET due=? WHERE state=0 AND kind='detail' AND due<?",ready,ready);return;}
    const row=this.sql.exec("SELECT * FROM events WHERE state=0 AND kind='detail' AND due<=? ORDER BY received LIMIT 1",now).toArray()[0];if(!row)return;
    const e=JSON.parse(row.payload);const d=await enrich(e,this.env.SOLANA_RPC_URL);
    const result=await postDiscord(url,[detailEmbed(e,d)]);
    if(result.ok){this.hookReady.set(url,Date.now()+(result.delay||0));this.sql.exec('UPDATE events SET state=1,latency=? WHERE id=?',Date.now()-row.received,row.id);}
    else this.failRows([row],result,url);
  }
  async alarm(){await this.ctx.storage.setAlarm(Date.now()+ALARM_MS);await this.tick();}
  // Read-only handoff: accessible ONLY through a same-account Durable Object binding.
  // No public route, no new writes, no additional PumpPortal connection.
  hostHealth(){const h=this.host(),a=h?.deserializeAttachment();return {mode:this.hostOn()?'worker':'object',heldBy:this.sock?.readyState===1?'object':a?.up?'worker':null,since:a?ts(a.at):null,waiting:this.hostsOf('standby').length,handovers:this.handovers,awakeFor:Math.round((Date.now()-this.born)/1000)};}
  alphaFeed(since, now=Date.now()){
    const cutoff=Math.max(now-15*60000,Math.min(now,Number.isFinite(since)?since:now-180000));
    const cap=480;
    // Use existing indexes; pending and completed/failed rows are all eligible.
    const done=this.sql.exec("SELECT id,kind,received FROM events WHERE state<>0 AND received>=? AND kind IN ('launch','graduation') ORDER BY received DESC LIMIT ?",cutoff,cap+1).toArray();
    const pending=['launch','graduation'].flatMap(kind=>this.sql.exec("SELECT id,kind,received FROM events WHERE state=0 AND kind=? AND due>=? AND received>=? ORDER BY due DESC LIMIT ?",kind,cutoff,cutoff,cap+1).toArray());
    const rows=[...done,...pending].sort((a,b)=>b.received-a.received);
    const events=rows.slice(0,cap).map(r=>({mint:r.id.slice(r.kind.length+1),kind:r.kind,received:r.received})).filter(r=>BASE58.test(r.mint)&&r.received<=now);
    return {bridgeVersion:1,version:VERSION,events,limited:rows.length>cap,feedConnected:this.feedLive(),lastEvent:this.lastEvent||null,asOf:now};
  }
  async fetch(req){
    const path=new URL(req.url).pathname;
    if(path==='/feed-host')return this.hostFeed(req);   // only through this worker's own binding
    if(path==='/tick'){await this.tick();return Response.json({ok:true});}
    if(path==='/platform-replay'&&req.method==='GET'){
      if(!this.platform)return Response.json({enabled:false,error:this.platformError},{status:503});
      const q=new URL(req.url).searchParams,now=Date.now();
      const to=Math.min(now,Number(q.get('to'))||now),from=Math.max(to-3600000,Number(q.get('from'))||to-600000);
      this.platformCall(p=>p.flush(now));
      const r=await this.platform.replay(from,to);
      return Response.json({from:ts(from),to:ts(to),count:r.count,kinds:r.kinds,complete:r.complete,gaps:r.gaps,hash:r.hash},{headers:{'cache-control':'no-store'}});
    }
    if(path==='/alpha-feed'&&req.method==='GET'){
      const q=new URL(req.url).searchParams.get('since');
      return Response.json(this.alphaFeed(q===null?NaN:Number(q)),{headers:{'cache-control':'no-store'}});
    }
    if(path==='/health'){
      const rows=this.sql.exec('SELECT kind,state,COUNT(*) as count FROM events GROUP BY kind,state').toArray().map(r=>({...r,state:['pending','delivered','expired_or_failed'][r.state]}));
      const lat=this.sql.exec("SELECT latency FROM events WHERE kind='launch' AND state=1 AND latency IS NOT NULL ORDER BY received DESC LIMIT 1000").toArray().map(x=>x.latency).sort((a,b)=>a-b);
      const pct=p=>lat.length?lat[Math.ceil(lat.length*p)-1]:null;
      return Response.json({service:'Whisk3y Pump Scanner',version:VERSION,enabled:this.enabled(),feedConnected:this.feedLive(),feedHost:this.hostHealth(),feedStage:this.feedStage,feedHandshakeStatus:this.feedHandshakeStatus,feedError:this.feedError,lastConnectAttempt:this.lastConnectAttempt?ts(this.lastConnectAttempt):null,nextReconnectAt:this.nextConnect>Date.now()?ts(this.nextConnect):null,lastFeedCloseCode:this.lastFeedCloseCode,saved:this.saved(),pumpPortalKeyConfigured:Boolean(this.env.PUMPPORTAL_API_KEY),discordStatus:this.discordStatus,discordError:this.discordError,lastDiscordAccepted:this.lastDiscordAccepted?ts(this.lastDiscordAccepted):null,lastFeedMessage:this.lastWire?ts(this.lastWire):null,lastTokenEvent:this.lastEvent?ts(this.lastEvent):null,launchConfigured:validHook(this.env.DISCORD_LAUNCH_WEBHOOK),graduationConfigured:validHook(this.hook('graduation')),detailsConfigured:this.detailsEnabled(),rpcConfigured:Boolean(this.env.SOLANA_RPC_URL),storageWrites:writeStats(this),engines:this.engines?this.engines.health():{enabled:false},platform:this.platform?{...this.platformCall(p=>p.health()),shadowWebhookConfigured:validHook(this.env.DISCORD_SHADOW_WEBHOOK),error:this.platformError}:{enabled:false,error:this.platformError},counts:rows,overflow:this.sql.exec("SELECT value FROM metrics WHERE key='overflow'").toArray()[0]?.value??0,latency:{metric:'feed receipt to Discord HTTP acceptance, not blockchain-to-screen',samples:lat.length,p50Ms:pct(.5),p95Ms:pct(.95)},lastError:this.error});
    }
    return new Response('Not found',{status:404});
  }
}
function stub(env){return env.SCANNER.get(env.SCANNER.idFromName('whisk3y-singleton'));}
export default {
  async fetch(req,env){
    const path=new URL(req.url).pathname;
    if(path==='/'||path==='/health'){
      if(env.ADMIN_TOKEN&&req.headers.get('authorization')!=='Bearer '+env.ADMIN_TOKEN)return Response.json({service:'Whisk3y Pump Scanner',version:VERSION,diagnostics:'protected'});
      return stub(env).fetch('https://internal/health');
    }
    if(path==='/platform/replay'&&req.method==='GET'){
      if(env.ADMIN_TOKEN&&req.headers.get('authorization')!=='Bearer '+env.ADMIN_TOKEN)return new Response('Not found',{status:404});
      return stub(env).fetch('https://internal/platform-replay'+new URL(req.url).search);
    }
    if(path==='/start'&&req.method==='POST'&&env.ADMIN_TOKEN&&req.headers.get('authorization')==='Bearer '+env.ADMIN_TOKEN)return stub(env).fetch('https://internal/tick');
    return new Response('Not found',{status:404});
  },
  async scheduled(_event,env,ctx){
    ctx.waitUntil(runFeed(env,stub(env)).catch(()=>{}));   // first, so the tick below does not dial itself
    ctx.waitUntil(stub(env).fetch('https://internal/tick').then(r=>r.body?.cancel()));
  }
};
