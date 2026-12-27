"""Prepare a selected set of Harbor tasks for the local offline grader."""
import json
from pathlib import Path
import secrets
import socket

from grade import MANIFEST, OUTPUT, Package, check, describe_file, extend_manifest, sha
from materials import compact, encode, read_archive, read_materials


def selected_roots(package, numbers):
    roots = sorted(package.roots)
    if not numbers:
        return roots
    selected = []
    for number in numbers:
        names = {number}
        if number.isdecimal():
            names.add(number.zfill(5))
        elif number[:1].lower() == "t" and number[1:].isdecimal():
            names.add(number[1:].zfill(5))
        matches = [root for root in roots if Path(root or package.source).name in names]
        check(len(matches) == 1, f"题号 {number} 缺失或有多个版本，请核对阅卷目录")
        check(matches[0] not in selected, "题号重复 " + number)
        selected.append(matches[0])
    return selected


def binding(package, roots, *, generated=()):
    indexes = {name for name in package.files if Path(name).name == MANIFEST
               and any(root.startswith(name[:-len(MANIFEST)]) for root in roots)}
    check(len(indexes) <= 1, "批量保存需要同一阅卷目录清单，请分别载入各包")
    if not indexes:
        return None
    index = indexes.pop()
    prefix = index[:-len(MANIFEST)]
    check(all(root.startswith(prefix) for root in roots), "选题跨越清单边界")
    entries = {}
    fixed = []
    for name in package.files:
        if not name.startswith(prefix) or name == index:
            continue
        path = name[len(prefix):]
        row = describe_file(package.source / name, path)
        entries[path] = row
        if name not in generated and not any(name.startswith(root) and OUTPUT.fullmatch(name[len(root):]) for root in roots):
            fixed.append([path, row["size"], row["sha256"]])
    extend_manifest(package.read(index), entries, [])
    fixed.sort(key=lambda row: row[0].encode("utf-16-be"))
    return dict(path=index, digest=sha(compact(fixed)))


def review_file(path):
    if path.startswith(("tests/", "runtime/", "verifier/trusted/", ".git/")):
        return False
    if path.startswith(("verifier/validation/专家标注/", "review/专家标注/")):
        return path.endswith("原始标注.json")
    return Path(path).suffix.lower() in {
        ".md", ".toml", ".json", ".txt", ".csv", ".kicad_pcb", ".kicad_dru", ".png", ".jpg", ".jpeg"
    }


def input_key(package, roots, index, html, scores, evidence):
    # binding() has already verified every byte covered by the manifest, including
    # newly saved annotations. Independent tasks need a direct content inventory.
    if index:
        inventory = sha(package.read(index["path"]))
    else:
        inventory = [[name, describe_file(package.source / name, name)["sha256"]]
                     for name in sorted(package.files)]
    proofs = [describe_file(path, str(path.resolve())) for path in evidence]
    return sha(compact(["pcb-batch/1", str(package.source), roots, index, inventory, sha(html), sha(scores), proofs]))


def cached_writer(previous, key):
    # The fixed first field lets us verify the rest of the JSON without encoding
    # the compressed board pools again. Older pages fall through to a fresh build.
    prefix = b'{"batch":"' + key.encode() + b':'
    if not previous.startswith(prefix):
        return None
    end = len(prefix) + 64
    if previous[end:end + 2] != b'",' or sha(memoryview(previous)[end + 2:]).encode() != previous[len(prefix):end]:
        return None
    return json.loads(previous)["writer"]


def prepare_batch(directory, numbers, materials, previous=b"", evidence=()):
    check(directory.is_dir(), "预载请指定已解压的阅卷目录")
    package = Package(directory)
    if not numbers and directory.resolve().parent == package.source / "tasks":
        numbers = [directory.resolve().name]
    roots = selected_roots(package, numbers)
    package.roots = set(roots)
    index = binding(package, roots)
    html, scores = read_archive(materials)
    key = input_key(package, roots, index, html, scores, evidence)
    print("预载题目", "、".join(roots) or package.source.name, flush=True)
    writer = cached_writer(previous, key)
    if writer:
        check(writer["path"] == str(package.source), "预载目录与本批不符")
        print("已核对本批输入，复用评分页", flush=True)
        return previous, package, writer

    prefix = index["path"][:-len(MANIFEST)] if index else ""
    session = prefix + "grading-session.json"
    if materials:
        check(session not in package.files and not any(
            name.startswith(root + "verifier/validation/机评/") and name.endswith("/score.json")
            for root in roots for name in package.files
        ), "本批已有阅卷委托或机评，请直接预载阅卷目录，以免历史页面覆盖本次实测分")
    sources = read_materials(html, scores, package, roots) if materials else {}
    names = sorted(package.files)
    files = []
    for root in roots:
        for name in names:
            if not name.startswith(root):
                continue
            path = name[len(root):]
            if not review_file(path):
                continue
            if root in sources and path.lower().endswith(".kicad_pcb"):
                continue
            data = package.read(name)
            files.append([name, len(data), encode(data)])
    if session in package.files:
        for name in names:
            if name == session or name.startswith(prefix + "答卷/"):
                data = package.read(name)
                files.append([name, len(data), encode(data)])
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    writer = dict(path=str(package.source), port=port, token=secrets.token_urlsafe(24))
    payload = dict(folder=package.source.name, roots=roots, index=index, files=files, materials=sources, writer=writer)
    body = compact(payload).replace(b"<", b"\\u003c")[1:]
    data = b'{"batch":"' + key.encode() + b':' + sha(body).encode() + b'",' + body
    return data, package, writer


def prepare(directory, numbers, materials):
    return prepare_batch(directory, numbers, materials)[0]
