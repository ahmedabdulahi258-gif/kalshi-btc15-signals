// Publishes the latest Kalshi/signal state to a single-commit "data" branch every ~5s (force-pushed, no history growth).
// Each tick is written to an immutable per-4-second-slot file (s/<slot>.json) because raw.githubusercontent.com caches by path for ~5 min;
// the page requests the newest slot URLs, so every URL is fetched fresh. Old slot files are pruned.
// Outbound HTTPS only; nothing on the box is exposed. Read-only market data; no trading.
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const D = path.join(__dirname, 'datarepo'), log = m => console.log(new Date().toISOString(), m);
const H = 'Authorization: Basic ' + Buffer.from('x-access-token:' + process.env.GITHUB_TOKEN_SITE).toString('base64');
const git = (...a) => execFileSync('git', ['-C', D, '-c', 'user.name=ahmedabdulahi258-gif', '-c', 'user.email=ahmedabdulahi258-gif@users.noreply.github.com', '-c', 'http.extraHeader=' + H, ...a], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 }).toString();
fs.mkdirSync(D, { recursive: true });
if (!fs.existsSync(path.join(D, '.git'))) { git('init', '-q', '-b', 'data'); git('remote', 'add', 'origin', 'https://github.com/ahmedabdulahi258-gif/kalshi-btc15-signals.git'); }
let busy = false, fails = 0;
const MET = fs.createWriteStream(path.join(__dirname, '..', 'diag', 'pub.jsonl'), { flags: 'a' });
const M = o => MET.write(JSON.stringify({ t: Date.now(), ...o }) + '\n');
async function tick() {
  if (busy) return; busy = true;
  const t0 = Date.now(); let tFetch = 0, tCommit = 0, tPush = 0, stage = 'fetch';
  try {
    const st = await (await fetch('http://127.0.0.1:8799/api/state', { signal: AbortSignal.timeout(6000) })).json();
    tFetch = Date.now() - t0;
    st.publishedAt = Date.now();
    const slot = Math.floor(Date.now() / 4000), sd = path.join(D, 's'); fs.mkdirSync(sd, { recursive: true });
    fs.writeFileSync(path.join(sd, slot + '.json'), JSON.stringify(st));
    for (const f of fs.readdirSync(sd)) if (+f.replace('.json', '') < slot - 12) fs.unlinkSync(path.join(sd, f));
    stage = 'commit'; const t1 = Date.now();
    git('add', '-A');
    try { git('commit', '-q', '--amend', '-m', 'data'); } catch (e) { git('commit', '-q', '-m', 'data'); }
    tCommit = Date.now() - t1; stage = 'push'; const t2 = Date.now();
    git('push', '-q', '-f', 'origin', 'data'); fails = 0; tPush = Date.now() - t2;
    M({ ok: 1, slot, tFetch, tCommit, tPush, total: Date.now() - t0, kalshiAge: st.publishedAt - st.kalshiAt });
  } catch (e) { M({ ok: 0, stage, err: String(e.stderr || e.message).slice(0, 300), total: Date.now() - t0 }); if (++fails % 10 === 1) log('publish fail ' + stage + ' ' + String(e.stderr || e.message).slice(0, 200)); }
  busy = false;
}
tick(); setInterval(tick, 4e3);
