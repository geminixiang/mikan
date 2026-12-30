import base64, hashlib, io, json, os, sys, tarfile, zipfile

out = sys.argv[1]
registries = sys.argv[2:]


def wheel(file, name, requires, script):
    module = name.replace("-", "_")
    info = module + "-1.0.0.dist-info/"
    metadata = f"Metadata-Version: 2.1\nName: {name}\nVersion: 1.0.0\n"
    metadata += "".join(f"Requires-Dist: {item}\n" for item in requires)
    files = {
        module + "/__init__.py": 'def main():\n    print("synthetic-python")\n',
        module + "/owner.txt": name,
        module + "/payload.bin": os.urandom(3 * 1024 * 1024),
        info + "METADATA": metadata,
        info + "WHEEL": "Wheel-Version: 1.0\nGenerator: fixture\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
    }
    if script:
        files[info + "entry_points.txt"] = f"[console_scripts]\n{script}={module}:main\n"
    records = []
    for path, data in files.items():
        raw = data if isinstance(data, bytes) else data.encode()
        digest = base64.urlsafe_b64encode(hashlib.sha256(raw).digest()).decode().rstrip("=")
        records.append(f"{path},sha256={digest},{len(raw)}\n")
    files[info + "RECORD"] = "".join(records) + info + "RECORD,,\n"
    with zipfile.ZipFile(os.path.join(out, file), "w", compression=zipfile.ZIP_STORED) as archive:
        for path, data in files.items():
            archive.writestr(path, data)
    if not registries:
        return
    py_source, _ = registries
    with open(os.path.join(out, file), "rb") as artifact:
        digest = hashlib.sha256(artifact.read()).hexdigest()
    with open(os.path.join(out, name + ".html"), "w") as page:
        url = f"{py_source}/{name}/{file}#sha256={digest}"
        page.write(f'<!DOCTYPE html><html><body><a href="{url}">{file}</a></body></html>')


def tarball(file, package, extra):
    with tarfile.open(os.path.join(out, file), "w:gz", compresslevel=1) as archive:
        entries = [("package.json", json.dumps(package).encode(), 0o644)]
        entries += [("owner.txt", package["name"].encode(), 0o644), *extra]
        for path, data, mode in entries:
            info = tarfile.TarInfo("package/" + path)
            info.size = len(data)
            info.mode = mode
            archive.addfile(info, io.BytesIO(data))
    if not registries:
        return
    _, npm_source = registries
    name, version = package["name"], package["version"]
    with open(os.path.join(out, file), "rb") as artifact:
        digest = hashlib.sha512(artifact.read()).digest()
    scope = name.rpartition("/")[0]
    package["dist"] = {
        "integrity": "sha512-" + base64.b64encode(digest).decode(),
        "tarball": f"{npm_source}/{name}/-/{scope + '/' if scope else ''}{file}",
    }
    with open(os.path.join(out, file + ".json"), "w") as page:
        json.dump({"name": name, "dist-tags": {"latest": version}, "versions": {version: package}}, page)


wheel("acme_demo-1.0.0-py3-none-any.whl", "acme-demo", ["transitonly==1.0.0"], "stagepy")
wheel("transitonly-1.0.0-py3-none-any.whl", "transitonly", [], None)
if registries:
    wheel("check_group-1.0.0-py3-none-any.whl", "check-group", [], None)
    wheel("check_extra-1.0.0-py3-none-any.whl", "check-extra", [], None)
tarball(
    "demo-1.0.0-RC.1.tgz",
    {
        "name": "@acme/demo",
        "version": "1.0.0-RC.1",
        "bin": {"stagejs": "bin/hello.js"},
        "dependencies": {"plain-dep": "1.0.0"},
        "scripts": {"postinstall": "touch postinstall-ran"},
    },
    [
        ("bin/hello.js", b'#!/usr/bin/env node\nconsole.log("synthetic-js");\n', 0o755),
        ("payload.bin", os.urandom(3 * 1024 * 1024), 0o644),
    ],
)
tarball("plain-dep-1.0.0.tgz", {"name": "plain-dep", "version": "1.0.0"}, [])
