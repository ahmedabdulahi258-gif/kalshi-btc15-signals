// Publishes (1) the current relay URL -> endpoint.json (only when it changes) and (2) a stale-fallback snapshot.json every 2 min
// to the GitHub Pages repo. Uses a git token from env GITHUB_TOKEN_SITE. Read-only market data; no trading.
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const R = path.join(__dirname, '..'), TUN = path.join(__dirname, 'tunnel.log');
const log = m => console.log(new Date().toISOString(), m);
const H = 'Authorization: Basic ' + Buffer.from('x-access-token:' + process.env.GITHUB_TOKEN_SITE).toString('base64');
const git = (...a) => execFileSync('git', ['-C', R, '-c', 'user.name=ahmedabdulahi258-gif', '-c', 'user.email=ahmedabdulahi258-gif@users.noreply.github.com', '-c', 'http.extraHeader=' + H, ...a], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 }).toString();
function tunnelUrl() { try { const m = fs.readFileSync(TUN, 'utf8').match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g); return m ? m[m.length - 1] : null; } catch (e) { return null; } }
async function tick(force) {
  try {
    const st = await (await fetch('http://127.0.0.1:8799/api/state', { signal: AbortSignal.timeout(8000) })).json();
    fs.writeFileSync(path.join(R, 'snapshot.json'), JSON.stringify(st));
    const u = tunnelUrl(), ef = path.join(R, 'endpoint.json');
    if (u) { let cur = null; try { cur = JSON.parse(fs.readFileSync(ef)).url; } catch (e) {} if (cur !== u) { fs.writeFileSync(ef, JSON.stringify({ url: u, updated: new Date().toISOString() })); log('endpoint -> ' + u); } }
    git('add', 'snapshot.json', 'endpoint.json');
    try { git('commit', '-qm', 'update data'); } catch (e) { return; }
    try { git('push', '-q', 'origin', 'main'); } catch (e) { try { git('pull', '-q', '--rebase', '-X', 'theirs', 'origin', 'main'); git('push', '-q', 'origin', 'main'); } catch (e2) { log('push failed ' + String(e2.stderr || e2).slice(0, 200)); } }
  } catch (e) { log('tick ' + e.message); }
}
tick(); setInterval(tick, 120e3);
