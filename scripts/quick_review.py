"""Prepare per-answer PCB review packets and bind finished advice to the same batch."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from math import isfinite
from pathlib import Path
import re
import shutil
import subprocess

from grade import PAGE, check, sha, split_page
from language import check_json
from materials import board_hash, compact, unpack


def eligible(model):
    return bool(re.search(r"qwen|千问|gpt|astra|(?:^|[-/])sol\b", model, re.I)) and not re.search(
        r"deep[-_ ]?seek|dpsk|深度求索", model, re.I)


def archived_trials(material):
    catalog = json.loads(unpack(material["catalog"]))
    pool = unpack(material["pool"])

    def read_board(board):
        board_hash(pool, board)
        parts = iter(board["parts"])
        return b"".join(pool[offset:offset + size] for offset, size in zip(parts, parts))

    initial = read_board(catalog["start"])
    for paper in catalog["papers"]:
        run = paper["run"]
        if not eligible(run["model"]):
            continue
        check(len(paper["boards"]) == 1, "需人工核实多板对应关系 " + paper["name"])
        score = paper["data"]
        details = dict(criteria=catalog["criteria"], breakdown=paper["breakdown"])
        yield (paper["name"], initial, read_board(paper["boards"][0]), compact(score),
               run["assessment_sha256"], details)


def current_trials(files, root):
    prefix = root + "verifier/validation/机评/"
    base = root.rsplit("tasks/", 1)[0] if "tasks/" in root else root
    session = files.get(base + "grading-session.json")
    available = json.loads(unpack(session))["available"] if session else None
    starts = [path for path in files if path.startswith((root+"input/", root+"environment/input/"))
              and path.lower().endswith(".kicad_pcb")]
    initial = unpack(files[starts[0]]) if len(starts) == 1 else None
    for path in sorted(files):
        match = re.fullmatch(r"(.+/)?([^/]+)/score\.json", path)
        if not match or match[1] not in (prefix, root + "submission/"):
            continue
        name = match[2]
        if available is not None and name not in available:
            continue
        post = match[1] == prefix
        if not post and prefix + name + "/score.json" in files:
            continue
        directory = path[:-len("score.json")]
        identity = files.get(directory + ("identity.json" if post else "run.json"))
        if not identity:
            continue
        run = json.loads(unpack(identity))
        if not eligible(run.get("model", "")):
            continue
        check(run.get("trial_id", name) == name, "试次不符 " + name)
        score = unpack(files[path])
        check(run.get("score_sha256", sha(score)) == sha(score), "评分摘要不符 " + name)
        expected = run.get("board_sha256") or json.loads(score).get("board_sha256")
        if isinstance(expected, list) and len(expected) == 1:
            expected = expected[0]
        folders = (base + "答卷/" + name + "/", root + "submission/" + name + "/")
        boards = [unpack(b) for k, b in files.items() if k.startswith(folders) and k.lower().endswith(".kicad_pcb")]
        if expected:
            boards = [b for b in boards if sha(b) == expected]
        if not boards:
            print("缺少匹配 PCB，保留人工复核", root, name)
            continue
        check(len(boards) == 1, "需核实多块答卷板 " + name)
        yield name, initial, boards[0], score, sha(score), {}


def packets(data):
    bound = json.loads(data)
    files = {name: value for name, _, value in bound["files"]}
    for i, root in enumerate(bound["roots"], 1):
        material = bound.get("materials", {}).get(root)
        trials = archived_trials(material) if material else current_trials(files, root)
        for j, (name, initial, board, score, score_hash, details) in enumerate(trials, 1):
            info = dict(root=root, trial=name, board=sha(board), score=score_hash)
            packet = {"answer.kicad_pcb": board, "score.json": score, "identity.json": compact(info)}
            if details:
                packet["criteria.json"] = compact(details)
            shared = {}
            if initial:
                shared["start.kicad_pcb"] = initial
            for key in ("instruction.md", "input/design_requirements.md", "environment/input/design_requirements.md"):
                if root + key in files:
                    shared[Path(key).name] = unpack(files[root + key])
            yield Path(f"task-{i:02d}", f"paper-{j:03d}"), info, packet, shared


def check_boards(folder, cli=None):
    cli = cli or shutil.which("kicad-cli")
    if not cli:
        windows = Path("C:/Program Files/KiCad")
        cli = max(windows.glob("*/bin/kicad-cli.exe"), key=lambda path: path.stat().st_mtime, default=None)
    if not cli:
        print("未发现 KiCad CLI，仅准备原板和测量证据，请手动核实连通")
        return

    def inspect(board):
        output = board.with_suffix(".drc.json")
        try:
            subprocess.run([str(cli), "pcb", "drc", "--format", "json", "--severity-error",
                            "--refill-zones", "--output", str(output), str(board)],
                           check=True, capture_output=True, timeout=90)
            result = json.loads(output.read_bytes())
            print(board.relative_to(folder), "未连接", len(result["unconnected_items"]),
                  "错误", len(result["violations"]), flush=True)
        except (OSError, subprocess.SubprocessError, ValueError, KeyError) as exc:
            print(board.relative_to(folder), "DRC 待复核", str(exc)[:240], flush=True)

    # Check only copies, never save re-filled zones over a submitted board.
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(inspect, sorted(folder.glob("task-*/**/*.kicad_pcb"))))


def prepare(data, folder):
    check(data, "请先预载已核实的题包")
    source = Path(json.loads(data)["writer"]["path"])
    check(not folder.resolve().is_relative_to(source.resolve()), "快审工作目录应放在题包外")
    folder.mkdir(parents=True, exist_ok=False)
    count = 0
    for relative, info, packet, shared in packets(data):
        location = folder / relative
        location.mkdir(parents=True)
        for name, content in shared.items():
            path = location.parent / name
            if not path.exists():
                path.write_bytes(content)
        for name, content in packet.items():
            (location / name).write_bytes(content)
        print(relative, info["root"], info["trial"])
        count += 1
    check(count, "找不到有原板、评分记录和模型身份的入选答卷")
    (folder / "batch.sha256").write_text(sha(data), encoding="ascii")
    print("待快审", count, "卷，每卷写入各自目录下的 advice.json")


def review_prose(text, location):
    count = len(re.findall(r"[㐀-䶿一-鿿]", text))
    check(count >= 50, f"{location} 的参考评语只有 {count} 个汉字，至少需要 50 个。请补充实板依据与给分理由。")
    # Technical detail can be essential at a threshold. Flag it for review, never round the evidence.
    if re.fullmatch(r"(?:本项|本卷|这项|整体)?(?:合理|正常|符合要求|不符合要求|评分合理|给分合理|完成得很好|走线较差|满分|零分|扣分)[。！.!]?", text):
        raise ValueError(f"{location} 请补充影响得分的具体事实")
    measurements = re.findall(r"\d+(?:\.\d+)?\s*(?:mm|mil|μm|µm|毫米|微米|%|％|°|Ω|ns|ps)", text, re.I)
    if len(measurements) >= 3 or re.search(r"\d+\.\d{4,}", text):
        print(f"{location} 请核对这些数值是否影响给分。测量明细放在核查依据里。")


def validate(advice, name, packet):
    def text(value):
        return isinstance(value, str) and value.strip()

    def number(value):
        return type(value) in (int, float) and isfinite(value) and value >= 0

    check(isinstance(advice, dict), "建议文件应为 JSON 对象 " + name)
    check_json(advice, name)
    rows = advice.get("items")
    check(isinstance(rows, dict) and rows, "缺少分项 " + name)
    # Only enforce schemas with explicit item IDs here. The browser also checks
    # its normalized rubric, including legacy and split rubrics.
    if "criteria.json" in packet:
        criteria = json.loads(packet["criteria.json"])["criteria"]
    else:
        criteria = json.loads(packet["score.json"]).get("items", [])
    if isinstance(criteria, dict):
        criteria = [dict(row, id=row.get("id", key)) if isinstance(row, dict) else row
                    for key, row in criteria.items()]
    limits = {}
    if isinstance(criteria, list):
        for item in criteria:
            if not isinstance(item, dict) or item.get("id") is None:
                break
            if item.get("enabled") is False or item.get("status") == "disabled":
                continue
            limit = item.get("limit", item.get("max", item.get("maximum", item.get("max_score"))))
            if not number(limit) or not limit:
                break
            item_id = str(item["id"])
            check(item_id not in limits, f"{name} 的评分项编号重复 {item_id}")
            limits[item_id] = limit
        else:
            if limits:
                check(set(rows) == set(limits), "建议缺项或评分标准已变化 " + name)
    for key, row in rows.items():
        check(isinstance(row, dict) and number(row.get("score")) and text(row.get("note")),
              f"{name} 的 {key} 缺建议分或评语")
        check(row["score"] == int(row["score"]), f"{name} 的 {key} 建议分须为整数，请按整卷合计分配余分")
        row["score"] = int(row["score"])
        row["note"] = row["note"].strip()
        review_prose(row["note"], f"{name} 的 {key} 项")
        if key in limits:
            check(row["score"] <= limits[key], f"{name} 的 {key} 超出满分")
    total = advice.get("total")
    check(number(total) and text(advice.get("overall")) and text(advice.get("evidence")),
          "需给出建议总分、终评和核查依据 " + name)
    check(total == int(total), "建议总分须为整数 " + name)
    advice["total"] = int(total)
    advice["overall"] = advice["overall"].strip()
    review_prose(advice["overall"], f"{name} 的总评")
    subtotal = sum(row["score"] for row in rows.values())
    check(subtotal == total or (total < subtotal and text(advice.get("override"))),
          "分项之和与总分不同，请说明归零或封顶依据 " + name)


def collect(data, folder):
    check(data and (folder / "batch.sha256").read_text(encoding="ascii").strip() == sha(data),
          "快审批次与当前页面不符，请重新核对答卷、评分器与会话")
    result = []
    for relative, info, packet, shared in packets(data):
        location = folder / relative
        for base, expected in ((location, packet), (location.parent, shared)):
            for name, content in expected.items():
                check((base / name).read_bytes() == content, f"快审输入已变化 {relative} {name}")
        advice = json.loads((location / "advice.json").read_text(encoding="utf-8-sig"))
        validate(advice, str(relative), packet)
        fields = ("items", "total", "overall", "evidence", "override")
        result.append({**info, **{key: advice[key] for key in fields if key in advice}})
    check(result, "没有匹配的快审建议")
    print("已核对快审材料", len(result), "卷")
    return compact(result).replace(b"<", b"\\u003c")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="从预载页提取已核准答卷，用于分卷并行快审")
    parser.add_argument("folder", type=Path, help="题包外的新工作目录")
    parser.add_argument("--kicad-cli", type=Path, help="KiCad 命令行程序路径")
    args = parser.parse_args()
    prepare(split_page(PAGE.read_bytes())[1], args.folder)
    check_boards(args.folder, args.kicad_cli)
