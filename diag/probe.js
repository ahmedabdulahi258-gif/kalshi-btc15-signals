// Independent probes (read-only public data). Logs JSON lines.
const fs=require('fs');
const out=fs.createWriteStream(__dirname+'/probe.jsonl',{flags:'a'});
const L=o=>out.write(JSON.stringify({t:Date.now(),...o})+'\n');
const K='https://api.elections.kalshi.com/trade-api/v2/markets?series_ticker=KXBTC15M&status=open&limit=100';
async function kalshi(){const t0=Date.now();try{const r=await fetch(K,{headers:{'User-Agent':'btc15-probe'},signal:AbortSignal.timeout(12000)});const txt=await r.text();let n=null,tk=null;try{const j=JSON.parse(txt);n=j.markets.length;tk=j.markets[0]&&j.markets[0].ticker;}catch(e){}L({k:'kalshi',ms:Date.now()-t0,status:r.status,n,tk,age:r.headers.get('age'),cc:r.headers.get('cache-control'),cf:r.headers.get('cf-cache-status')});}catch(e){L({k:'kalshi',ms:Date.now()-t0,err:String(e.message||e)});}}
const RAW='https://raw.githubusercontent.com/ahmedabdulahi258-gif/kalshi-btc15-signals/data/s/';
async function visible(){ // what the browser would see: newest slot among last 12
  const t0=Date.now();const top=Math.floor((Date.now()-4000)/4000);
  const res=await Promise.all(Array.from({length:12},(_,i)=>top-i).map(s=>fetch(RAW+s+'.json',{cache:'no-store',signal:AbortSignal.timeout(8000)}).then(async r=>r.ok?[s,await r.json()]:null).catch(()=>null)));
  const ok=res.filter(Boolean).sort((a,b)=>b[0]-a[0])[0];
  if(!ok) return L({k:'visible',ms:Date.now()-t0,none:true});
  L({k:'visible',ms:Date.now()-t0,slot:ok[0],slotLag:top-ok[0],pubAge:Date.now()-ok[1].publishedAt,kalshiAge:Date.now()-ok[1].kalshiAt,mk:ok[1].market&&ok[1].market.ticker});
}
setInterval(kalshi,2000); setInterval(visible,3000);
