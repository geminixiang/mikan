import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


tool, phase, digest = sys.argv[1:]
first = phase == 'lock'
base = Path('/tmp') / (tool + '-lock')
work = Path('/tmp') / (tool + '-' + phase)
work.mkdir()
os.chdir(work)
public = 'https://127.0.0.2:18783/'
source = 'https://us-central1-python.pkg.dev/cloud-lab-1234/private/simple/'
registry = 'https://us-central1-npm.pkg.dev/cloud-lab-1234/private/'
env = dict(os.environ, HOME=str(work), HTTPS_PROXY='http://127.0.0.1:18444',
           NO_PROXY='127.0.0.2', no_proxy='127.0.0.2', SSL_CERT_FILE='/tmp/bundle',
           NODE_EXTRA_CA_CERTS='/tmp/bundle', UV_HTTP_RETRIES='0', UV_PYTHON_DOWNLOADS='never',
           npm_config_update_notifier='false', npm_config_cache=str(work / 'cache'))
if tool == 'uv':
    files = {'pyproject.toml': f'''[project]
name="consumer"
version="0.1.0"
requires-python=">=3.13"
dependencies=["mikan-lab-demo==1.0.0"]
[tool.uv.sources]
"mikan-lab-demo"={{index="internal"}}
[[tool.uv.index]]
name="internal"
url="{source}"
explicit=true
[[tool.uv.index]]
name="external"
url="{public}simple/"
default=true
'''}
    lock = 'uv.lock'
    action = ['lock'] if first else ['sync', '--locked', '--no-install-project']
    cmd = ['uv', *action, '--no-build', '--no-cache', '--no-python-downloads', '--no-progress']
else:
    files = {
        '.npmrc': f'registry={public}\n@bound:registry={registry}\n',
        'package.json': json.dumps({'name': 'consumer', 'version': '1.0.0',
                                    'dependencies': {'@bound/mikan-lab-demo': '1.0.0'}}),
    }
    lock = 'package-lock.json'
    action = ['install', '--package-lock-only'] if first else ['ci']
    cmd = ['npm', *action, '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0']

if first:
    for path, text in files.items():
        Path(path).write_text(text)
else:
    for path in [*files, lock]:
        shutil.copyfile(base / path, path)


def hashes():
    paths = list(files) if first else [*files, lock]
    return [hashlib.sha256(Path(path).read_bytes()).digest() for path in paths]


def installed(pattern, tag):
    return any(p.read_text() == tag for p in work.glob(pattern))


before = hashes()
rc = subprocess.run(cmd, env=env, timeout=25, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL).returncode
private = external = False
locked = Path(lock).read_text() if Path(lock).exists() else ''
if tool == 'uv':
    integrity = 'sha256:' + digest in locked
    prefix = '.venv/lib/python*/site-packages/'
    private = installed(prefix + 'mikan_lab_demo/owner.txt', 'private')
    external = installed(prefix + 'transitonly/owner.txt', 'public')
else:
    key = 'node_modules/@bound/mikan-lab-demo'
    integrity = bool(locked) and json.loads(locked)['packages'][key]['integrity'] == digest
    private = installed(key + '/owner.txt', 'private')
    external = installed('node_modules/**/@synthetic/transitonly/owner.txt', 'public')
    if private:
        integrity = integrity and Path(key + '/payload.bin').stat().st_size == 41 * 1024 * 1024
print(json.dumps(dict(integrity=integrity, rc=rc, same=before == hashes(), private=private,
                      public=external, lock=bool(locked), hosts='pkg.dev' in locked and public in locked)))
