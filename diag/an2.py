import json,time,re,sys
f=sys.argv[1]; rows=[json.loads(l) for l in open(f)]
ages=[];bad=[];prev=None;direct=0;gaps=[]
for i,r in enumerate(rows):
    if i and (r['t']-rows[i-1]['t'])>8000: gaps.append((time.strftime('%H:%M:%S',time.localtime(rows[i-1]['t']/1000)),round((r['t']-rows[i-1]['t'])/1000)))
    if 'main' not in r: bad.append(r); continue
    m=re.search(r'(\d+)s old',r['pill'])
    if m: ages.append(int(m.group(1)))
    if 'direct' in r['pill']: direct+=1
    if 'PAUSED' in r['main'] or 'STALE' in r['pill'] or 'slow' in r['pill'] or 'WAITING' in r['main'] or 'CONNECTING' in r['main']: bad.append(r)
    if r['strike']!=prev: print('round',time.strftime('%H:%M:%S',time.localtime(r['t']/1000)),r['main'],r['strike'],r['left'],'|',r['pill']); prev=r['strike']
print('samples',len(rows),'span min',round((rows[-1]['t']-rows[0]['t'])/60000,1),'sampling gaps(>8s) (browser/box frozen):',gaps)
a=sorted(ages); print('odds age s: p50',a[len(a)//2],'p95',a[int(len(a)*.95)],'max',a[-1],'| samples >15s:',sum(1 for x in a if x>15),'| via direct:',direct,'| PAUSED/STALE/slow:',len(bad))
for b in bad[:6]: print(' ',time.strftime('%H:%M:%S',time.localtime(b['t']/1000)),b.get('main'),b.get('pill'))
