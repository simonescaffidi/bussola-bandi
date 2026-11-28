#!/usr/bin/env python3
"""Lettore esterno di Bussola Bandi.
Legge da un computer con connessione italiana le fonti che il server non raggiunge e invia le pagine al sito.
Variabili: BB_API_KEY (obbligatoria), BB_BASE (facoltativa). Solo libreria standard di Python."""
import json, os, re, shutil, subprocess, sys, tempfile, time, urllib.request
from concurrent.futures import ThreadPoolExecutor

BASE = os.environ.get('BB_BASE', 'https://bussola-bandi-production.up.railway.app')
KEY = os.environ.get('BB_API_KEY', '')
UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'
CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
MAX_HTML = 2500000

def api(path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, headers={'x-api-key': KEY, 'content-type': 'application/json'})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)

def link(html):
    return len(re.findall(r'<a\s[^>]*href', html, re.I))

def con_curl(url):
    try:
        r = subprocess.run(['curl', '-sL', '--compressed', '-m', '25', '-A', UA, '-H', 'Accept-Language: it-IT,it;q=0.9', url], capture_output=True, timeout=35)
        return r.stdout.decode('utf-8', 'ignore')
    except Exception:
        return ''

def con_chrome(url):
    if not os.path.exists(CHROME):
        return ''
    profilo = tempfile.mkdtemp(prefix='bb-chrome-')
    try:
        r = subprocess.run([CHROME, '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + profilo,
                            '--user-agent=' + UA, '--virtual-time-budget=9000', '--dump-dom', url], capture_output=True, timeout=45)
        return r.stdout.decode('utf-8', 'ignore')
    except Exception:
        return ''
    finally:
        shutil.rmtree(profilo, ignore_errors=True)

def leggi(f):
    html = con_curl(f['url_bandi'])
    modo = 'diretta'
    if link(html) < 15:
        dom = con_chrome(f['url_bandi'])
        if link(dom) > link(html):
            html, modo = dom, 'browser'
    if link(html) < 3:
        return f['id'], 'non letta', False
    try:
        r = api('/api/fonti/esterne', {'id': f['id'], 'html': html[:MAX_HTML]})
        return f['id'], (modo if r.get('letta') else 'non letta'), bool(r.get('cambiata'))
    except Exception as e:
        return f['id'], 'errore invio: ' + str(e)[:80], False

def main():
    if not KEY:
        print('BB_API_KEY mancante'); sys.exit(1)
    fonti = api('/api/fonti/esterne')
    with ThreadPoolExecutor(4) as ex:
        esiti = list(ex.map(leggi, fonti))
    conta = {}
    for _, e, _c in esiti:
        k = 'errore invio' if e.startswith('errore') else e
        conta[k] = conta.get(k, 0) + 1
    cambiate = sum(1 for _, _e, c in esiti if c)
    print(time.strftime('%Y-%m-%d %H:%M'), 'fonti', len(fonti), conta, 'cambiate', cambiate, flush=True)

if __name__ == '__main__':
    main()
