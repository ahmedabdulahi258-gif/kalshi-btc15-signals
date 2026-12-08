import json,sys,statistics as st,time
def load(f): 
    try: return [json.loads(l) for l in open(f)]
    except: return []
since=float(sys.argv[1])*1000 if len(sys.argv)>1 else 0
pr=[r for r in load('probe.jsonl') if r['t']>=since]
k=[r for r in pr if r['k']=='kalshi']; v=[r for r in pr if r['k']=='visible']
def q(a,p): a=sorted(a); return a[min(len(a)-1,int(len(a)*p))] if a else None
print('probe kalshi n',len(k),'errors',sum(1 for r in k if 'err' in r),'non200',sum(1 for r in k if r.get('status',200)!=200),'empty',sum(1 for r in k if r.get('n')==0))
ms=[r['ms'] for r in k if 'err' not in r]; print(' latency ms p50',q(ms,.5),'p95',q(ms,.95),'max',max(ms) if ms else None)
for r in k:
    if 'err' in r or r.get('n')!=1 or r['ms']>3000: print('  anomaly',time.strftime('%H:%M:%S',time.localtime(r['t']/1000)),r)
print('visible n',len(v),'none',sum(1 for r in v if r.get('none')))
ka=[r['kalshiAge']/1000 for r in v if 'kalshiAge' in r]; pa=[r['pubAge']/1000 for r in v if 'pubAge' in r]
print(' browser-visible kalshiAge s p50',q(ka,.5),'p95',q(ka,.95),'max',max(ka) if ka else None)
print(' browser-visible publish age s p50',q(pa,.5),'p95',q(pa,.95),'max',max(pa) if pa else None)
sv=[r for r in load('srv.jsonl') if r['t']>=since]; print('server kalshi cycles',len(sv),'err',sum(1 for r in sv if r.get('err')),'notfound',sum(1 for r in sv if not r.get('found')),'max ms',max([r['ms'] for r in sv] or [0]))
for r in sv:
    if r.get('err') or not r.get('found') or r['ms']>3000: print('  srv anomaly',time.strftime('%H:%M:%S',time.localtime(r['t']/1000)),r)
pb=[r for r in load('pub.jsonl') if r['t']>=since]; ok=[r for r in pb if r.get('ok')]
print('publisher cycles',len(pb),'ok',len(ok),'fail',len(pb)-len(ok),'push ms p50',q([r['tPush'] for r in ok],.5),'p95',q([r['tPush'] for r in ok],.95),'max',max([r['tPush'] for r in ok] or [0]))
for r in pb:
    if not r.get('ok') : print('  pub fail',time.strftime('%H:%M:%S',time.localtime(r['t']/1000)),r)
gaps=[(ok[i]['t']-ok[i-1]['t'])/1000 for i in range(1,len(ok))]; print(' publish gap s p50',q(gaps,.5),'max',max(gaps) if gaps else None)
