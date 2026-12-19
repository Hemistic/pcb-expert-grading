"""Open a local Harbor package and append expert evidence without replacing answers."""
import argparse
import base64
from contextlib import ExitStack, contextmanager
import hashlib
from http.client import HTTPConnection
import json
import os
import re
import secrets
import shutil
import stat
import tempfile
import threading
import webbrowser
import zipfile
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath, PureWindowsPath

from language import check_file

PAGE = Path(__file__).resolve().parents[1] / "assets" / "PCB专家打分.html"
DATA_TAG = b'<script type="application/json" id="reviewData">'
ADVICE_TAG = b'<script type="application/json" id="reviewAdvice">'


def split_page(content, tag=DATA_TAG):
    start = content.find(tag)
    if start == -1:
        return content, b""
    start += len(tag)
    end = content.find(b"</script>", start)
    if end == -1:
        raise ValueError("预载数据不完整")
    return content[:start] + content[end:], content[start:end]


MANIFEST = "MANIFEST.json"
VALIDATION = "verifier/validation/专家标注/"
STAMP = r"[0-9]{17}-[a-f0-9]{8}"
OUTPUT = re.compile(
    rf"(?:{VALIDATION}({STAMP})/(?:原始标注\.json|专家评述\.md|评分对照\.csv|images/board-\d+\.png)"
    rf"|review/专家标注/({STAMP})/(?:主观评述\.json|evidence-\d+\.png))"
)


def check(condition, message):
    if not condition:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def safe_name(name):
    parts = name.split("/")
    check(all(p and p not in (".", "..") and not p.endswith((" ", ".")) and
              not re.search(r'[\\:\x00-\x1f]', p) and not PurePosixPath(p).is_absolute()
              for p in parts), f"无效包内路径 {name}")
    return name


def signature(path):
    s = path.lstat()
    check(not stat.S_ISLNK(s.st_mode) and not getattr(s, "st_file_attributes", 0) & 1024,
          f"题包包含链接或重解析点 {path.name}")
    return s.st_size, s.st_mtime_ns, s.st_ino


def scan(path):
    files = {}
    for folder, dirs, names in os.walk(path, onerror=raise_error):
        for d in dirs:
            signature(Path(folder) / d)
        for name in names:
            file = Path(folder) / name
            files[safe_name(file.relative_to(path).as_posix())] = signature(file)
    return files


def raise_error(error):
    raise error


def task_roots(files):
    roots = set()
    for name in files:
        if name != "task.toml" and not name.endswith("/task.toml"):
            continue
        root = name[:-len("task.toml")]
        if root + "instruction.md" in files:
            roots.add(root)
    return {root for root in roots if not any(root != other and root.startswith(other) for other in roots)}


@contextmanager
def staging_directory(parent):
    # A private Windows temp directory carries its restricted ACL into renamed output.
    # Stage beside the destination so new files inherit the destination parent's rules.
    stage = parent / (".pcb-review-" + secrets.token_hex(12))
    stage.mkdir()
    identity = signature(stage)[2]
    try:
        yield stage
    finally:
        if stage.exists():
            check(stage.resolve().parent == parent and signature(stage)[2] == identity,
                  "临时目录已变化，请检查 " + str(stage))
            shutil.rmtree(stage)


def unpack_for_review(path):
    """Keep every ZIP path, including wrapper and empty directories. Never merge into an existing tree."""
    before = signature(path)
    with zipfile.ZipFile(path) as archive, staging_directory(path.parent) as tree:
        names = set()
        for info in archive.infolist():
            name = safe_name(info.filename.removesuffix("/"))
            check(not stat.S_ISLNK(info.external_attr >> 16) and not PureWindowsPath(name).is_reserved(),
                  "压缩包包含链接或保留名称 " + name)
            check(name.casefold() not in names, "压缩包有重名路径 " + name)
            names.add(name.casefold())
            target = tree / name
            check(target.resolve().is_relative_to(tree), "压缩包路径越界 " + name)
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(info) as src, target.open("xb") as dst:
                shutil.copyfileobj(src, dst)
            if info.external_attr >> 16 & 0o111:
                target.chmod(0o755)
        check(task_roots(scan(tree)), "压缩包缺少题目的 task.toml 或 instruction.md")
        check(signature(path) == before, "解压期间源文件已改变，请重新打开")
        destination = path.with_name(path.stem + "_阅卷_" + secrets.token_hex(5))
        check(not destination.exists(), "目标目录已存在，请重新打开")
        tree.rename(destination)
        return destination


def extend_manifest(old, entries, additions):
    data = json.loads(old.decode("utf-8-sig"))
    check(isinstance(data, dict) and isinstance(data.get("files"), list),
          "无法识别 MANIFEST.json 格式")
    rows = data["files"]
    check(len(rows) == len(entries) and {row["path"] for row in rows} == set(entries),
          "清单与当前文件列表不符，请核对原包")
    for row in rows:
        actual = entries[row["path"]]
        check(row["size"] == actual["size"] and row["sha256"].lower() == actual["sha256"],
              "清单与原件不符 " + row["path"])
    rows.extend(additions)
    rows.sort(key=lambda row: row["path"])
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode()


def describe(name, data):
    return dict(path=name, size=len(data), sha256=sha(data))


def describe_file(path, name):
    hasher = hashlib.sha256()
    with path.open("rb") as source:
        while block := source.read(1024 * 1024):
            hasher.update(block)
        size = source.tell()
    return dict(path=name, size=size, sha256=hasher.hexdigest())


def export_files(payload, roots):
    root = payload["root"]
    check(root in roots, "未匹配已打开的题号")
    stamp = payload["stamp"]
    check(re.fullmatch(STAMP, stamp), "标注版本格式错误")
    files = {}
    for name, text in payload["files"].items():
        match = OUTPUT.fullmatch(name)
        check(match and stamp in match.groups(), "无效的标注输出路径")
        if name.endswith(".png"):
            image = base64.b64decode(text.removeprefix("data:image/png;base64,"), validate=True)
            check(image.startswith(b"\x89PNG\r\n\x1a\n"), "图证格式错误")
            files[root + name] = image
        else:
            files[root + name] = text.encode("utf-8")
    prefix = root + VALIDATION + stamp + "/"
    for name in ("原始标注.json", "专家评述.md", "评分对照.csv"):
        check(files.get(prefix + name), "缺少标注文件 " + name)
    original = json.loads(files[prefix + "原始标注.json"])
    check(original["task"]["root"] == root and original["format"] == "pcb-review/1",
          "原始记录和本题不匹配")
    return files


@contextmanager
def exclusive_save(location):
    """Serialize separate launcher processes sharing a manifest or standalone task."""
    key = sha(os.fsencode(os.path.normcase(location.resolve())))
    guard = Path(tempfile.gettempdir()) / ("pcb-grading-" + key + ".lock")
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_TEMPORARY", 0)
    try:
        descriptor = os.open(guard, flags, 0o600)
    except FileExistsError:
        raise ValueError("另一个阅卷窗口正在保存，请稍后重新打开目录") from None
    try:
        yield
    finally:
        os.close(descriptor)
        if not hasattr(os, "O_TEMPORARY"):
            guard.unlink()


class Package:
    def __init__(self, source):
        source = source.resolve(strict=True)
        if source.is_file():
            source = unpack_for_review(source)
        elif source.name == "tasks" and (source.parent / MANIFEST).is_file():
            source = source.parent
        elif source.parent.name == "tasks" and (source.parent.parent / MANIFEST).is_file():
            source = source.parent.parent
        self.source = source
        self.lock = threading.RLock()
        self.files = scan(source)
        check(len(self.files) == len({name.casefold() for name in self.files}), "包内路径存在大小写冲突")
        self.keys = list(self.files)
        self.roots = task_roots(self.files)
        check(self.roots, "请指定包含 task.toml 和 instruction.md 的题包文件夹或 ZIP")
        self.revision = secrets.token_hex(12)

    def read(self, name):
        with self.lock:
            path = self.source / name
            check(path.resolve().is_relative_to(self.source) and signature(path) == self.files[name],
                  "题包已改变，请重新打开")
            return path.read_bytes()

    def catalog(self):
        with self.lock:
            return dict(files=[[key, self.files[key][0]] for key in self.keys],
                        name=self.source.name, path=str(self.source), revision=self.revision, folder=True)

    def destination(self):
        with self.lock:
            return dict(path=str(self.source), roots=sorted(self.roots), revision=self.revision)

    def save(self, payload):
        with self.lock:
            additions = export_files(payload, self.roots)
            root = payload["root"]
            check(payload["config"] == sha(self.read(root + "task.toml")), "题目版本已改变")
            manifests = [name for name in self.files if PurePosixPath(name).name == MANIFEST
                         and root.startswith(name[:-len(MANIFEST)])]
            check(len(manifests) <= 1, "题包中有多层清单，请单独打开目标包")
            index = manifests[0] if manifests else None
            if all(name in self.files for name in additions):
                for name, data in additions.items():
                    content = self.read(name)
                    check(content == data, "同名标注已有其他内容")
                    check_file(name, content)
                return dict(path=str(self.source), revision=self.revision, manifest=index)
            check(payload["revision"] == self.revision, "题包已更新，请重新核对后重试")
            with exclusive_save(self.source / (index or root)):
                self.write_folder(additions, index, root, payload["stamp"])
            known = set(self.keys)
            self.keys.extend(name for name in self.files if name not in known)
            self.revision = secrets.token_hex(12)
            return dict(path=str(self.source), revision=self.revision, manifest=index)

    def make_index(self, index, additions):
        prefix = index[:-len(MANIFEST)]
        entries = {}
        for name in self.files:
            if name.startswith(prefix) and name != index:
                rel = name[len(prefix):]
                entries[rel] = describe_file(self.source / name, rel)
        extra = [describe(path[len(prefix):], data) for path, data in additions.items()]
        return extend_manifest(self.read(index), entries, extra)

    def write_folder(self, additions, index, root, stamp):
        check(scan(self.source) == self.files, "题包内容已变化，请重新打开再保存")
        updated = self.make_index(index, additions) if index else None
        check(scan(self.source) == self.files, "保存期间题包发生变化")
        versions = [Path(root) / VALIDATION / stamp, Path(root) / "review/专家标注" / stamp]
        with ExitStack() as stages:
            created = []
            published = []
            try:
                for version in versions:
                    files = {Path(name).relative_to(version): data for name, data in additions.items()
                             if Path(name).is_relative_to(version)}
                    if not files:
                        continue
                    target = self.source / version
                    check(target.resolve().is_relative_to(self.source) and not target.exists(),
                          "标注版本已存在或目标目录已改变")
                    parent = self.source
                    for part in version.parent.parts:
                        parent = parent / part
                        if not parent.exists():
                            parent.mkdir()
                            created.append(parent)
                        signature(parent)
                    stage = stages.enter_context(staging_directory(target.parent))
                    for relative, data in files.items():
                        output = stage / relative
                        output.parent.mkdir(parents=True, exist_ok=True)
                        output.write_bytes(data)
                        check(sha(output.read_bytes()) == sha(data), "标注写入校验失败")
                    stage.rename(target)
                    published.append((target, stage))
                for name, data in additions.items():
                    content = (self.source / name).read_bytes()
                    check(sha(content) == sha(data), "标注回读失败")
                    check_file(name, content)
                if index:
                    target = self.source / index
                    stage = stages.enter_context(staging_directory(target.parent))
                    pending = stage / MANIFEST
                    pending.write_bytes(updated)
                    check(pending.read_bytes() == updated, "清单写入校验失败")
                    check(signature(target) == self.files[index], "清单已更新，请重新打开")
                    os.replace(pending, target)
            except Exception:
                for target, stage in reversed(published):
                    target.rename(stage)
                stages.close()
                for folder in reversed(created):
                    try:
                        folder.rmdir()
                    except OSError:
                        pass
                raise
        self.files = scan(self.source)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def local_headers(self):
        if self.server.bound and self.headers.get("Origin") == "null":
            self.send_header("Access-Control-Allow-Origin", "null")
            self.send_header("Vary", "Origin")

    def send_data(self, data, mime="application/json", status=200):
        if isinstance(data, dict):
            data = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.local_headers()
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; "
                         "style-src 'unsafe-inline'; connect-src 'self'; img-src data: blob:; "
                         "worker-src blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.end_headers()
        self.wfile.write(data)

    def handle_request(self, post=False):
        server = self.server
        prefix = "/" + server.token + "/"
        if self.headers.get("Host") != server.host or not self.path.startswith(prefix):
            self.send_error(404)
            return
        route = self.path[len(prefix):]
        package = server.package
        try:
            if server.bound:
                check(route in ("destination", "export") and self.headers.get("Origin") == "null",
                      "仅接受本批本机评分页的保存请求")
            if self.command == "OPTIONS":
                check(server.bound and route == "export", "保存地址无效")
                self.send_response(204)
                self.local_headers()
                self.send_header("Access-Control-Allow-Methods", "POST")
                self.send_header("Access-Control-Allow-Headers", "Content-Type")
                self.end_headers()
                return
            if post:
                origin = "null" if server.bound else "http://" + server.host
                check(route == "export" and self.headers.get("Origin") == origin
                      and self.headers.get_content_type() == "application/json", "请求来源无效")
                size = int(self.headers.get("Content-Length", "0"))
                check(0 < size <= 256 * 1024 * 1024, "单次导出超过 256 MiB，请减少截图")
                payload = json.loads(self.rfile.read(size))
                check(payload["destination"] == str(package.source), "目标目录与确认单不一致")
                original = VALIDATION + payload["stamp"] + "/原始标注.json"
                record = json.loads(payload["files"][original])
                check(len(record["papers"]) == 1, "请逐卷确认，每次仅保存一份答卷")
                trial = record["papers"][0]["trial"]
                check(all(row["id"] == trial for row in record.get("subjective", [])), "主观项与确认卷不符")
                self.send_data(package.save(payload))
            elif route == "destination":
                self.send_data(package.destination())
            elif route == "":
                template, _ = split_page(PAGE.read_bytes())
                template, _ = split_page(template, ADVICE_TAG)
                page = re.sub(rb"connect-src [^;]+;", b"connect-src 'self';", template, count=1)
                self.send_data(page, "text/html; charset=utf-8")
            elif route == "catalog":
                self.send_data(package.catalog())
            elif re.fullmatch("file/[0-9]+", route):
                name = package.keys[int(route[5:])]
                self.send_data(package.read(name), "application/octet-stream")
            else:
                self.send_error(404)
        except (OSError, ValueError, KeyError, TypeError, IndexError, zipfile.BadZipFile) as exc:
            self.send_data({"error": str(exc)}, status=400)

    def do_GET(self):
        self.handle_request()

    def do_POST(self):
        self.handle_request(post=True)

    def do_OPTIONS(self):
        self.handle_request()


def bound_package(data):
    from preload import binding

    writer = data["writer"]
    directory = Path(writer["path"])
    check(directory.is_absolute() and directory.is_dir() and directory.resolve() == directory,
          "预绑定的阅卷目录已移动，请核对原路径")
    package = Package(directory)
    roots = data["roots"]
    check(package.source == directory and roots and set(roots) <= package.roots, "阅卷目录或题号不匹配")
    check(binding(package, roots) == data["index"], "题包清单与本批题目不符")
    package.roots = set(roots)
    for name, size, encoded in data["files"]:
        if name.endswith(("task.toml", "instruction.md", ".kicad_pcb", "grading-session.json")):
            original = zlib.decompress(base64.b64decode(encoded, validate=True))
            check(len(original) == size and package.read(name) == original, "阅卷原件不匹配 " + name)
    return package


def running(writer):
    conn = HTTPConnection("127.0.0.1", writer["port"], timeout=2)
    try:
        conn.request("GET", "/" + writer["token"] + "/destination", headers={"Origin": "null"})
        response = conn.getresponse()
        return response.status == 200 and json.loads(response.read())["path"] == writer["path"]
    except (OSError, ValueError, KeyError):
        return False
    finally:
        conn.close()


def main():
    parser = argparse.ArgumentParser(description="PCB Harbor 专家打分")
    parser.add_argument("package", type=Path, nargs="?", help="Harbor 文件夹或 ZIP")
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--bound", action="store_true", help="使用评分页已核准的目录，无需选择路径")
    args = parser.parse_args()
    path = args.package
    data = None
    if path is None:
        _, embedded = split_page(PAGE.read_bytes())
        data = json.loads(embedded) if embedded else None
    if args.bound and not data:
        parser.error("请先使用 build.py --package 绑定阅卷目录")
    if not data and path is None:
        name = input("请把一个 Harbor 题包 ZIP 或文件夹拖入窗口，按回车打开网页。\n").strip().strip('"')
        if not name:
            return
        path = Path(name)
    writer = data["writer"] if data else None
    package = bound_package(data) if data else Package(path)
    serve(package, writer, args.no_browser)


class ReviewServer(ThreadingHTTPServer):
    # Windows SO_REUSEADDR lets two services listen on the same live port.
    allow_reuse_address = os.name != "nt"


def serve(package, writer, no_browser):
    port = writer["port"] if writer else 0
    try:
        listener = ReviewServer(("127.0.0.1", port), Handler)
    except OSError:
        if not writer or not running(writer):
            raise
        print("本批保存服务已在运行", package.source, flush=True)
        if not no_browser:
            webbrowser.open(PAGE.as_uri())
        return
    with listener as server:
        server.bound = bool(writer)
        server.host = f"127.0.0.1:{server.server_port}"
        server.token = writer["token"] if writer else secrets.token_urlsafe(24)
        server.package = package
        url = PAGE.as_uri() if writer else "http://" + server.host + "/" + server.token + "/"
        print(url, flush=True)
        print("阅卷目录", package.source, flush=True)
        print("请保留此窗口，保存完成后按 Ctrl+C 关闭。", flush=True)
        if not no_browser:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
