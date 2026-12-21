"""Exercise a fresh private OpenCode server with no direct networking."""

import base64
import json
from pathlib import Path
import subprocess as sp
import sys
import urllib.request
import urllib.error
import time

ROOT = Path(__file__).resolve().parents[1]


def call(path, data=None, auth=True):
    h = {"Content-Type": "application/json"}
    if auth:
        h["Authorization"] = "Basic " + base64.b64encode(("opencode:" + lab["password"]).encode()).decode()
    req = urllib.request.Request(
        lab["url"] + "/api/" + path, headers=h, data=json.dumps(data).encode() if data is not None else None
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        raw = r.read()
        return json.loads(raw) if raw else None


def guest(code):
    return sp.check_output(
        ["podman", "exec", "-i", lab["container"], "python3", "-I", "-"], input=code, text=True, timeout=100
    )


def main():
    global lab
    worker = sp.Popen(
        [sys.executable, "-I", str(ROOT / "helper.py"), "serve", "temp", "--no-network"],
        stdin=sp.PIPE,
        stdout=sp.PIPE,
        text=True,
    )
    try:
        lab = json.loads(worker.stdout.readline())
        assert lab["event"] == "ready", lab.get("message")
        print("Connected", lab["models"], lab["container"])
        try:
            call("info", auth=False)
        except urllib.error.HTTPError as e:
            assert e.code == 401
        else:
            raise AssertionError("unauthenticated")
        settings = call("config?directory=/work")
        assert "searxng" in str(settings)
        print(
            guest("""
import json, urllib.request as u, urllib.error as err, pathlib,subprocess as sp,os
cfg=json.loads(next(pathlib.Path('/var/tmp').glob('oc-fedlab-*/config/opencode/opencode.json')).read_text())
assert os.getcwd()=='/work' and not any(pathlib.Path('/home').glob('*/.ssh'))
for k,prov in cfg['providers'].items():
    settings=prov['settings']
    req=u.Request(settings['baseURL']+'/models',headers={'Authorization':'Bearer '+settings['apiKey']})
    print(k,json.load(u.urlopen(req,timeout=5))['data'][0]['id'])
for key,entry in cfg['mcp']['servers'].items():
    request=json.dumps({'jsonrpc':'2.0','id':1,'method':'tools/list'})+'\\n'
    r=json.loads(sp.check_output(entry['command'],input=request,text=True,timeout=12))
    print(key,'disabled:',entry['disabled'],'definitions:',len(r['result']['tools']))
""")
        )
        session = call("session", {"location": {"directory": "/work"}})
        print("Session", list(session)[:8])
        if "--model" in sys.argv:
            sid = session["data"]["id"]
            call(
                "session/" + sid + "/prompt",
                {
                    "text": "Use the shell tool once to execute exactly: pwd && printf fedlab-ok > /work/smoke-check . The final period here is punctuation, not part of the command. After that reply DONE."
                },
            )
            for _ in range(70):
                time.sleep(1)
                if (
                    guest("from pathlib import Path; print(Path('/work/smoke-check').exists())").strip()
                    == "True"
                ):
                    assert guest("print(open('/work/smoke-check').read())").strip() == "fedlab-ok"
                    print("Agent wrote the expected file")
                    break
            else:
                print("No marker file from the selected model")
                sys.exit(1)
    except urllib.error.HTTPError as e:
        print(e.code, e.read()[:230])
        raise
    finally:
        worker.stdin.close()
        worker.wait(timeout=20)


if __name__ == "__main__":
    main()
