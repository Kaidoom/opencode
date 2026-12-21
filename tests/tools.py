"""Test the optional local browser against a page entirely inside the test lab."""

import subprocess as sp
import json
import sys
from smoke import ROOT, guest
import smoke

proc = sp.Popen(
    [sys.executable, "-I", str(ROOT / "helper.py"), "serve", "temp", "--no-network"],
    stdin=sp.PIPE,
    stdout=sp.PIPE,
    text=True,
)
try:
    smoke.lab = json.loads(proc.stdout.readline())
    assert smoke.lab["event"] == "ready"
    print(
        guest(
            """
import json,os,pathlib,subprocess as sp,time,urllib.request as http
cfg=json.loads(next(pathlib.Path('/var/tmp').glob('oc-fedlab-*/config/opencode/opencode.json')).read_text())
model=cfg['providers']['flap']['settings']
query=dict(model='laptop-qwen4',stream=False,max_tokens=12,messages=[dict(role='user',content='Reply OK.')])
r=http.Request(model['baseURL']+'/chat/completions',data=json.dumps(query).encode(),headers={'Authorization':'Bearer '+model['apiKey'],'Content-Type':'application/json'})
assert json.load(http.urlopen(r,timeout=50))['choices']
print("Flap completion received")
pathlib.Path("index.html").write_text("<h1>Private Fedlab check 318</h1>")
site=sp.Popen(['python3','-m','http.server','5173','--bind','127.0.0.1'],stdout=sp.DEVNULL,stderr=sp.DEVNULL)
time.sleep(.2)
entry=cfg['mcp']['servers']['playwright-local']
def call(name,arguments):
    r={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':arguments}}
    return json.loads(sp.check_output(entry['command'],input=json.dumps(r)+'\\\\n',text=True,timeout=26))
try:
    res=call('browser_navigate',dict(url='http://127.0.0.1:5173/'))
    assert 'Private Fedlab check 318' in str(res),str(res)[:350]
    print('Playwright local reached the lab website')
finally:
    call('browser_close',{})
    site.terminate()
    site.wait()
""".replace("\\\\n", "\\n")
        )
    )
finally:
    proc.stdin.close()
    proc.wait(timeout=20)
