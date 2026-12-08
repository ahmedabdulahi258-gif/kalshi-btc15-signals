// Publishes the latest Kalshi/signal state to a single-commit "data" branch every ~5s (force-pushed, no history growth).
// The static page reads it from raw.githubusercontent.com (CORS-enabled, fresh with a cache-buster).
// Outbound HTTPS only; nothing on the box is exposed. Read-only market data; no trading.
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const D = path.join(__dirname, 'datarepo'), log = m => console.log(new Date().toISOString(), m);
const H = 'Authorization: Basic ' + Buffer.from('x-access-token:' + process.env.GITHUB_TOKEN_SITE).toString('base64');
const git = (...a) => execFileSync('git', ['-C', D, '-c', 'user.name=ahmedabdulahi258-gif', '-c', 'user.email=ahmedabdulahi258-gif@users.noreply.github.com', '-c', 'http.extraHeader=' + H, ...a], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 40000 }).toString();
fs.mkdirSync(D, { recursive: true });
if (!fs.existsSync(path.join(D, '.git'))) { git('init', '-q', '-b', 'data'); git('remote', 'add', 'origin', 'https://github.com/ahmedabdulahi258-gif/kalshi-btc15-signals.git'); }
let busy = false, fails = 0;
async function tick() {
  if (busy) return; busy = true;
  try {
    const st = await (await fetch('http://127.0.0.1:8799/api/state', { signal: AbortSignal.timeout(6000) })).json();
    st.publishedAt = Date.now();
    fs.writeFileSync(path.join(D, 'snapshot.json'), JSON.stringify(st));
    git('add', 'snapshot.json');
    try { git('commit', '-q', '--amend', '-m', 'data'); } catch (e) { git('commit', '-q', '-m', 'data'); }
    git('push', '-q', '-f', 'origin', 'data'); fails = 0;
  } catch (e) { if (++fails % 10 === 1) log('publish fail ' + String(e.stderr || e.message).slice(0, 200)); }
  busy = false;
}
tick(); setInterval(tick, 5e3);
