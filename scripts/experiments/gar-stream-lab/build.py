import base64
import hashlib
import io
import json
import os
import tarfile
import zipfile


class Noise:
    def read(self, size):
        return os.urandom(size)


def wheel(tag, name):
    module = name.replace('-', '_')
    info = module + '-1.0.0.dist-info/'
    metadata = f'Metadata-Version: 2.1\nName: {name}\nVersion: 1.0.0\n'
    if tag == 'private':
        metadata += 'Requires-Dist: transitonly==1.0.0\n'
    files = {
        module + '/owner.txt': tag,
        info + 'METADATA': metadata,
        info + 'WHEEL': 'Wheel-Version: 1.0\nGenerator: fixture\nRoot-Is-Purelib: true\nTag: py3-none-any\n',
    }
    records = []
    for path, text in files.items():
        digest = base64.urlsafe_b64encode(hashlib.sha256(text.encode()).digest()).decode().rstrip('=')
        records.append(f'{path},sha256={digest},{len(text)}\n')
    files[info + 'RECORD'] = ''.join(records) + info + 'RECORD,,\n'
    with zipfile.ZipFile(tag + '.whl', 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for path, text in files.items():
            archive.writestr(path, text)


def tarball(tag, name):
    package = {'name': name, 'version': '1.0.0'}
    with tarfile.open(tag + '.tgz', 'w:gz', compresslevel=1) as archive:
        if tag == 'private':
            package['dependencies'] = {'@synthetic/transitonly': '1.0.0'}
            payload = tarfile.TarInfo('package/payload.bin')
            payload.size = 41 * 1024 * 1024
            archive.addfile(payload, Noise())
        for path, text in [('package.json', json.dumps(package)), ('owner.txt', tag)]:
            entry = tarfile.TarInfo('package/' + path)
            entry.size = len(text)
            archive.addfile(entry, io.BytesIO(text.encode()))


wheel('private', 'mikan-lab-demo')
wheel('public', 'transitonly')
tarball('private', '@bound/mikan-lab-demo')
tarball('public', '@synthetic/transitonly')
