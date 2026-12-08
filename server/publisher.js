// Publishes the latest Kalshi/signal state to a single-commit "data" branch every ~5s (force-pushed, no history growth).
// Each tick is written to an immutable per-4-second-slot file (s/<slot>.json) because raw.githubusercontent.com caches by path for ~5 min;
// the page requests the newest slot URLs, so every URL is fetched fresh. Old slot files are pruned.
// Outbound HTTPS only; nothing on the box is exposed. Read-only market data; no trading.
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const D = path.join(__dirname, 'datarepo'), log = m => console.log(new Date().toISOString(), m);
const H = 'Authorization: Basic ' + Buffer.from('x-access-token:' + process.env.GITHUB_TOKEN_SITE).toString('base64');
const { spawnSync } = require('child_process');
// every git child runs under `timeout -k 3 20` in its own process group, so a hung push (and its remote-https children) is killed hard
const git = (...a) => { const r = spawnSync('timeout', ['-k', '3', '20', 'git', '-C', D, '-c', 'user.name=ahmedabdulahi258-gif', '-c', 'user.email=ahmedabdulahi258-gif@users.noreply.github.com', '-c', 'http.extraHeader=' + H, ...a], { encoding: 'utf8', detached: true }); if (r.status !== 0) { const e = new Error('git ' + a[0] + ' exit ' + r.status + (r.status === 124 || r.status === 137 ? ' (timeout)' : '')); e.stderr = r.stderr; throw e; } return r.stdout; };
function killStaleGit() { // kill leftover git push processes from a previous (frozen/killed) publisher
  try { const out = spawnSync('pgrep', ['-f', 'git.*datarepo.*push|git-remote-https|git send-pack'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
    for (const pid of out) { try { process.kill(+pid, 'SIGKILL'); } catch (e) {} } } catch (e) {}
}
killStaleGit();
fs.mkdirSync(D, { recursive: true });
if (!fs.existsSync(path.join(D, '.git'))) { git('init', '-q', '-b', 'data'); git('remote', 'add', 'origin', 'https://github.com/ahmedabdulahi258-gif/kalshi-btc15-signals.git'); }
let busy = false, busyAt = 0, fails = 0, lastOk = Date.now(), startedAt = Date.now();
// internal self-watchdog: exit (supervisor restarts us) if no successful push for 45s
setInterval(() => { if (Date.now() - lastOk > 45000) { log('self-watchdog: no successful push for ' + Math.round((Date.now() - lastOk) / 1000) + 's, exiting'); M({ ok: 0, stage: 'selfwatchdog' }); process.exit(3); } }, 5000);
process.on('uncaughtException', e => { log('uncaughtException ' + (e && e.stack || e)); process.exit(1); });
const MET = fs.createWriteStream(path.join(__dirname, '..', 'diag', 'pub.jsonl'), { flags: 'a' });
const M = o => MET.write(JSON.stringify({ t: Date.now(), ...o }) + '\n');
async function tick() {
  if (busy && Date.now() - busyAt < 45000) return;
  if (busy) { M({ ok: 0, stage: 'stuck', err: 'previous tick stuck >45s' }); }
  busy = true; busyAt = Date.now();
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
    git('push', '-q', '-f', 'origin', 'data'); fails = 0; tPush = Date.now() - t2; lastOk = Date.now();
    M({ ok: 1, slot, tFetch, tCommit, tPush, total: Date.now() - t0, kalshiAge: st.publishedAt - st.kalshiAt });
  } catch (e) { M({ ok: 0, stage, err: String(e.stderr || e.message).slice(0, 300), total: Date.now() - t0 }); if (++fails % 10 === 1) log('publish fail ' + stage + ' ' + String(e.stderr || e.message).slice(0, 200)); }
  busy = false;
}
tick(); setInterval(tick, 4e3);
