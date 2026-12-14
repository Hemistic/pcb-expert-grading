"""Import only data blocks from archived grading pages and verify trial evidence."""
import base64
from concurrent.futures import ThreadPoolExecutor
import csv
import hashlib
import io
import json
from pathlib import Path
import zlib

from grade import check, sha, split_page


def encode(data):
    return base64.b64encode(zlib.compress(data, 6)).decode("ascii")


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def read_archive(path):
    """A legacy offline bundle has one HTML and a trial reconciliation CSV."""
    if not path:
        return b"", b""
    scores = b""
    if path.is_dir():
        pages = list(path.glob("*.html"))
        tables = list(path.glob("*.csv"))
        check(len(pages) == 1 and len(tables) == 1, "离线包目录应有一份打分 HTML 和一份试次核对 CSV")
        path = pages[0]
        scores = tables[0].read_bytes()
        check(scores, "试次核对 CSV 为空")
    html = path.read_bytes()
    check(html, "离线打分页为空")
    return html, scores


def block(html, key):
    tag = b'<script type="application/octet-stream" id="' + key.encode() + b'">'
    start = html.find(tag)
    check(start >= 0 and html.find(tag, start + len(tag)) == -1, "离线页中缺少唯一的资料块 " + key)
    start += len(tag)
    end = html.find(b"</script>", start)
    check(end >= 0, "离线资料块不完整 " + key)
    return html[start:end].strip()


def unpack(encoded):
    return zlib.decompress(base64.b64decode(encoded, validate=True))


def match_task(catalog, root, package, has_table):
    task_id = Path(root or package.source).name
    code = "T" + str(int(task_id)) if task_id.isdecimal() else task_id
    matches = [t for t in catalog if t.get("root") == root or
               ("root" not in t and t.get("code") == code)]
    check(len(matches) == 1, "离线答卷与题号不匹配 " + root)
    task = matches[0]
    config = package.read(root + "task.toml")
    if "root" not in task:
        check(has_table and "id" not in task and "configHash" not in task,
              "原始离线页请指定含试次核对 CSV 的目录 " + code)
        try:
            import tomllib
        except ImportError:
            raise ValueError("读取原始离线包的 task.toml 需要 Python 3.11+") from None
        fields = tomllib.loads(config.decode("utf-8-sig"))
        check(fields["task"]["version"] == task["version"] and
              fields["metadata"]["scoring_version"] == task["scoring"], "离线题目或评分器版本不符 " + code)
        task.update(id=task_id, root=root, configHash=sha(config))
    check(task["id"] == task_id and task["configHash"] == sha(config), "题目版本不匹配 " + root)
    prompt = package.read(root + "instruction.md").decode("utf-8-sig")
    check(prompt.strip() == task["instruction"].strip(), "题面不匹配 " + root)
    return task


def verify_table(task, rows):
    matching = [r for r in rows if r["题号"] == task["code"]]
    by_trial = {r["试次"]: r for r in matching}
    empty = [r["试次"] for r in matching if r["状态"] == "空交"]
    trials = [p["name"] for p in task["papers"]]
    check(len(by_trial) == len(matching) == len(trials) + len(empty) and
          set(by_trial) == set(trials + empty), "试次核对表与答卷不一致 " + task["code"])
    task["empty"] = empty
    for paper in task["papers"]:
        row = by_trial[paper["name"]]
        run = paper["run"]
        check(row["PCB SHA-256"] == paper["boards"][0]["sha"] and
              row["复评回执 SHA-256"] == run["assessment_sha256"] and
              row["作答版本"] == run["task_version"] and row["复评版本"] == task["scoring"] and
              float(row["复评分"]) == paper["data"]["score"] and float(row["交卷分"]) == run["score"],
              "答卷、版本或复评回执与试次核对表不一致 " + task["code"] + " " + paper["name"])


def board_hash(pool, board):
    """Hash shared board ranges in place, without reassembling multi-MB boards."""
    parts = board["parts"]
    check(parts and len(parts) % 2 == 0, "板图分段不完整")
    digest = hashlib.sha256()
    size = 0
    for start, length in zip(parts[::2], parts[1::2]):
        check(0 <= start and 0 <= length and start + length <= len(pool), "板图分段越界")
        digest.update(pool[start:start + length])
        size += length
    check(size == board["size"] and digest.hexdigest() == board["sha"], "板图校验失败 " + board["path"])
    return board["sha"]


def verify_task(task, encoded, package, rows):
    root = task["root"]
    pool = memoryview(unpack(encoded))
    for key, directory in (("start", "environment/input/"), ("gold", "solution/reference/")):
        board = task[key]
        path = directory + Path(board["path"]).name
        check(board_hash(pool, board) == sha(package.read(root + path)), "原板不匹配 " + root + path)
        board["path"] = path
    papers = task["papers"]
    check(papers and len({p["fingerprint"] for p in papers}) == len(papers), "答卷缺失或重复 " + root)
    limits = {r["id"]: r["limit"] for r in task["criteria"]}
    for paper in papers:
        hashes = [board_hash(pool, board) for board in paper["boards"]]
        check(hashes and hashes == paper["run"]["board_sha256"], "答卷摘要不符 " + paper["name"])
        points = paper["data"].get("rubric_points") or paper["data"]["points"]
        check(points.keys() == limits.keys(), "分项不匹配 " + paper["name"])
        if rows:
            check(abs(sum(points.values()) - paper["data"]["score"]) < 0.000051, "分项合计不符 " + paper["name"])
            for key, value in points.items():
                total = sum(row["score"] for row in paper["breakdown"][key])
                check(0 <= value <= limits[key] and abs(total - value) < 0.000051,
                      "分项明细不符 " + paper["name"] + " " + key)
    if rows:
        verify_table(task, rows)
    return dict(catalog=encode(compact(task)), pool=encoded.decode("ascii"))


def read_materials(html, scores, package, roots):
    rows = list(csv.DictReader(io.StringIO(scores.decode("utf-8-sig")))) if scores else []
    check(not scores or rows, "试次核对 CSV 缺少数据")
    _, data = split_page(html)
    if data:
        archived = json.loads(data)["materials"]
        check(all(root in archived for root in roots), "该评分页缺少指定题目的独立板图库，请直接使用原阅卷目录")
        catalog = [json.loads(unpack(archived[root]["catalog"])) for root in roots]
    else:
        archived = {}
        catalog = json.loads(unpack(block(html, "catalog")))

    tasks = [match_task(catalog, root, package, bool(rows)) for root in roots]

    def process(task):
        if archived:
            encoded = archived[task["root"]]["pool"].encode("ascii")
        else:
            encoded = block(html, "pool-" + task["code"])
        return verify_task(task, encoded, package, rows)

    with ThreadPoolExecutor(max_workers=min(len(roots), 3)) as workers:
        results = dict(zip(roots, workers.map(process, tasks)))
    for task in tasks:
        print(task["code"], task["version"], "评分器", task["scoring"], len(task["papers"]), "卷", flush=True)
    return results
