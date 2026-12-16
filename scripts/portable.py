"""给单题委托阅卷目录制作离线评分页，在独立副本中提取逐卷回传的标注。"""
import argparse
import csv
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sys
import zipfile

import annotations
from grade import (ADVICE_TAG, DATA_TAG, MANIFEST, OUTPUT, PAGE, VALIDATION, Package,
                   bound_package, check, describe_file, safe_name, sha, split_page, staging_directory)
from handoff import SESSION
from materials import compact, encode
from preload import binding, review_file

DEFAULT_OUTPUT = Path.home() / "PCB评分交接"
MACHINE = "verifier/validation/机评/"


def working_path(path):
    """Windows 的临时目录、题目库和图证路径叠加后可能超过 260 字符。"""
    text = str(path)
    if os.name != "nt" or text.startswith("\\\\?\\"):
        return path
    if text.startswith("\\\\"):
        return Path("\\\\?\\UNC\\" + text[2:])
    return Path("\\\\?\\" + text)


def load_source(path, stage):
    if path.name == SESSION:
        path = path.parent
    if path.is_dir():
        return Package(path)
    if path.suffix.lower() == ".zip":
        # 解包仅在暂存目录内进行，发卷人保留的原包只读。
        archive = stage / "source.zip"
        shutil.copyfile(path, archive)
        root = Package(archive).source
        sessions = list(root.rglob(SESSION))
        check(len(sessions) == 1, "请提供仅含一份 grading-session.json 的阅卷 ZIP。")
        return Package(sessions[0].parent)
    _, data = split_page(path.read_bytes())
    check(data, "请使用本机已绑定的单题 HTML 或委托阅卷目录。")
    packet = json.loads(data)
    check(packet.get("writer"), "请使用发卷人的本机原页或阅卷目录。")
    return bound_package(packet)


def inspect_desk(pkg):
    check(SESSION in pkg.files and MANIFEST in pkg.files, "请先用 handoff.py prepare 生成有委托清单的阅卷目录。")
    session = json.loads(pkg.read(SESSION))
    root = "tasks/" + safe_name(session["task_id"]) + "/"
    check(session["format"] == "pcb-grading-session/1" and pkg.roots == {root}
          and re.fullmatch("[0-9a-f]{64}", session["candidate"]), "请逐题核对委托、候选版本和题号。")
    trials = session["available"]
    expected = session["expected"]
    check(trials and len(set(trials)) == len(trials) and len(set(expected)) == len(expected)
          and set(trials) <= set(expected), "阅卷委托缺卷、重卷或名单不符。")
    for name in trials:
        check(re.fullmatch(r"[\w.-]+", name), "试次名称无效。")
        path = root + MACHINE + name + "/"
        identity = json.loads(pkg.read(path + "identity.json"))
        check(identity["trial_id"] == name and identity["task_id"] == session["task_id"]
              and identity["scorer_version"] == session["scorer_version"]
              and identity["board_sha256"] == sha(pkg.read(f"答卷/{name}/answer.kicad_pcb"))
              and identity["score_sha256"] == sha(pkg.read(path + "score.json")), name + " 身份或材料摘要不符。")
        check(not re.search("deep[-_ ]?seek|dpsk|深度求索", name+" "+identity["model"], re.I),
              "委托含免人工标注卷，请先按应标名单重新发卷。")
    index = binding(pkg, [root])
    check(index and index["path"] == MANIFEST, "阅卷清单位置与委托不符。")
    return root, session, index["digest"]


def clean_copy(pkg, directory):
    """仅保留 prepare 提供的材料。去掉旧标注并在新副本中更新清单。"""
    root, session, ticket = inspect_desk(pkg)
    manifest = json.loads(pkg.read(MANIFEST))
    allowed = {SESSION, root+"task.toml", root+"instruction.md"}
    prefixes = [root+"input/", root+"gold/"]
    for name in session["available"]:
        allowed.add(f"答卷/{name}/answer.kicad_pcb")
        prefixes.append(root + MACHINE + name + "/")
    rows = []
    directory.mkdir()
    for row in manifest["files"]:
        name = safe_name(row["path"])
        if name.startswith(root) and OUTPUT.fullmatch(name[len(root):]):
            continue
        check(name in allowed or name.startswith(tuple(prefixes)), "阅卷目录含委托外文件 " + name)
        dest = directory / name
        dest.parent.mkdir(exist_ok=True, parents=True)
        dest.write_bytes(pkg.read(name))
        rows.append(row)
    manifest["files"] = rows
    (directory / MANIFEST).write_bytes(compact(manifest))
    clean = Package(directory)
    check(binding(clean, [root])["digest"] == ticket, "创建发卷底稿时材料发生变化。")
    return clean, root, session, ticket


def batch_label(session):
    task = session["task_id"]
    numeric = task.removeprefix("pcb-")
    if numeric.isdecimal():
        task = "T" + str(int(numeric))
    label = f"{task}_v{session['task_version']}_{session['scorer_version']}"
    return re.sub(r"[^\w.-]", "_", label)


def make_page(pkg, root, ticket, label):
    page = (PAGE.parent / "PCB专家打分模板.html").read_bytes()
    check(all(page.count(tag+b"</script>") == 1 for tag in (DATA_TAG, ADVICE_TAG))
          and b"connect-src 'none'" in page and b"function confirmReturns(" in page,
          "请运行 scripts/build.py 更新空白评分模板。")
    files = []
    for name in sorted(pkg.files):
        if name.startswith(root) and not review_file(name[len(root):]):
            continue
        if name == MANIFEST:
            continue
        content = pkg.read(name)
        files.append([name, len(content), encode(content)])
    data = dict(folder=label, label=label, roots=[root], materials={}, files=files,
                ticket=ticket, dispatch=secrets.token_hex(16))
    return page.replace(DATA_TAG, DATA_TAG + compact(data).replace(b"<", b"\\u003c"))


def send(path, output):
    with staging_directory(working_path(output)) as stage:
        source = load_source(path, stage)
        check(not output.is_relative_to(source.source), "请把交接目录放在原阅卷目录外。")
        package, root, session, ticket = clean_copy(source, stage/"review-desk")
        label = batch_label(session)
        target = output / "外发" / f"{label}_{ticket[:10]}_外发评分.zip"
        master = working_path(output) / "发卷底稿" / ticket
        notes = f"""{label}　专家评分　共 {len(session['available'])} 卷

1. 先解压，用新版 Edge 或 Chrome 打开评分 HTML。无需联网或安装软件。
2. 左侧切卷，逐项填写分数与依据。先核对关键端点，再看走线和局部可得分之处。可用「截取板图」附图。
3. 整卷评语请评价评分标准是否合理和实际走线质量。换电脑续评时，可在「报告与备份」导出完整评分 JSON。
4. 点右上角「导出回传 ZIP」，逐卷确认，核对卷数后点「下载回传 ZIP」。请把文件名含「回传」的 ZIP 发回。
"""
        out = stage / "send.zip"
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            archive.writestr(label + "_专家评分.html", make_page(package, root, ticket, label))
            archive.writestr("使用说明.txt", notes.encode("utf-8-sig"))
        with zipfile.ZipFile(out) as archive:
            check(archive.testzip() is None, "外发 ZIP 回读失败。")
        master.parent.mkdir(exist_ok=True)
        target.parent.mkdir(exist_ok=True)
        if master.exists():
            existing = Package(master)
            check(inspect_desk(existing)[2] == ticket and set(existing.files) == set(package.files),
                  "已有发卷底稿发生变化。")
        else:
            package.source.rename(master)
        out.replace(target)
    print("已生成外发 ZIP", target)
    return target


def validate(pkg, root, session, name, payload):
    check(payload["root"] == root, "题目不符。")
    folder = VALIDATION + payload["stamp"] + "/"
    data = json.loads(payload["files"][folder + "原始标注.json"])
    task = data["task"]
    check(task["id"] == session["task_id"] and task["version"] == session["task_version"]
          and task["scoring"] == session["scorer_version"] and data["candidate"] == session["candidate"]
          and data["expected"] == session["expected"], "题号、版本或委托批次不符。")
    paper, = data["papers"]
    path = root + MACHINE + name + "/"
    ref = json.loads(pkg.read(path + "identity.json"))
    score = json.loads(pkg.read(path + "score.json"))
    check(paper["trial"] == paper["name"] == ref["trial_id"] == name
          and all(paper[k] == ref[k] for k in ("model", "job", "board_sha256", "score_sha256"))
          and [b["sha256"] for b in paper["boards"]] == [ref["board_sha256"]], name + " 答卷身份不符。")
    reference = dict(version=ref["scorer_version"], score=score["score"], passed=score["passed"],
                     points={k:v["score"] for k,v in score["items"].items()}, scorer_sha256=ref["scorer_sha256"])
    check(paper["at_label"] == reference, name + " 标注时的评分依据与发卷记录不符。")
    record = paper["record"]
    check(paper["summary"]["complete"] is True and not record.get("custom")
          and [(r["id"], r["limit"]) for r in paper["criteria"]] == [(k, v["max"]) for k,v in score["items"].items()],
          name + " 分数未填齐或评分标准有变动。")
    label = annotations.label(paper, folder + "原始标注.json")
    photos = [pic["src"] for item in record["items"] for pic in item["photos"]]
    images = {folder + f"images/board-{i:03}.png":src for i,src in enumerate(photos, 1)}
    check(images == {k:v for k,v in payload["files"].items() if k.startswith(folder + "images/")},
          name + " 截图与原始标注不符。")
    return paper, label


def extract_notes(folder, pkg, root, paper, label):
    """保持专家标注原文格式，按试次和分项命名附图。"""
    items = {}
    photo_index = 0
    source = root + label["original"].removesuffix("原始标注.json") + "images/"
    for rule, entry in zip(paper["criteria"], paper["record"]["items"], strict=True):
        key = rule["id"]
        safe_name(key)
        check("/" not in key, "分项编号不适合用于图证文件名。")
        note = dict(value=entry["value"], note=entry["note"])
        for i, _ in enumerate(entry["photos"], 1):
            photo_index += 1
            suffix = "" if i == 1 else f"-{i}"
            name = f"{label['id']}-{key}{suffix}.png"
            with (folder / name).open("xb") as out:
                out.write(pkg.read(source + f"board-{photo_index:03}.png"))
            note.setdefault("photos", []).append(name)
        items[key] = note
    return dict(items=items, total=label["human"], overall=paper["record"]["overall"])


def cell(text):
    return "'" + text if isinstance(text, str) and text.lstrip().startswith(("=", "+", "-", "@")) else text



def receive(path, output, source=None):
    check(path.stat().st_size <= 1024**3, "回传包超过 1 GB，请分卷导出。")
    digest = describe_file(path, path.name)["sha256"]
    with zipfile.ZipFile(path) as archive, staging_directory(working_path(output)) as stage:
        check("回传清单.json" in archive.namelist(), "请选择网页「导出回传 ZIP」生成的文件。")
        check(sum(f.file_size for f in archive.infolist()) <= 1024**3, "回传内容过大，请分卷导出。")
        plan = json.loads(archive.read("回传清单.json"))
        ticket = plan["batch"]
        check(plan["format"] == "pcb-review-return/1" and re.fullmatch("[0-9a-f]{64}", ticket),
              "回传清单格式或批次无效。")
        # 回传 ZIP 仅能提供批次摘要。源路径来自本机的底稿目录或发卷人指定的原件。
        origin = source or (working_path(output) / "发卷底稿" / ticket)
        check(origin.exists(), "找不到对应底稿，请核对交接目录，或用 --source 指定原发卷材料。")
        result = stage / "output"
        result.mkdir()
        pkg, root, session, initial = clean_copy(load_source(origin, stage), result/"review-desk")
        if ticket != initial:
            # 兼容早期以原发卷 ZIP 文件摘要作批次号的回传包。
            check(source and source.suffix.lower() == ".zip" and (stage / "source.zip").is_file()
                  and describe_file(stage / "source.zip", "source")["sha256"] == ticket, "回传批次与底稿不符。")
        trials = plan["trials"]
        check(trials and len(set(trials)) == len(trials) and set(trials) <= set(session["available"]),
              "回传清单有空缺、重复卷或未委托的答卷。")
        check(sorted(archive.namelist()) == sorted(["回传清单.json"] + [n+".json" for n in trials]),
              "回传文件多余、重复或缺失。")
        target = output / "收卷结果" / (batch_label(session) + "_" + digest[:12])
        summary = []
        notes = {}
        folder = result / "专家标注原文"
        folder.mkdir()
        for name in trials:
            payload = json.loads(archive.read(name + ".json"))
            paper, label = validate(pkg, root, session, name, payload)
            pkg.save(dict(payload, revision=pkg.revision))
            notes[name] = extract_notes(folder, pkg, root, paper, label)
            record = paper["record"]
            if not summary:
                columns = [c for r in paper["criteria"] for c in (r["id"] + " 分数", r["id"] + " 评语")]
                summary.append(["答卷", "人工总分", "整卷评语", "工程验收", *columns, "截图数", "原始标注"])
            check(list(notes[name]["items"]) == list(next(iter(notes.values()))["items"]), "同题评分项顺序不一致。")
            passed = {True:"通过", False:"未通过", None:"未判定"}[record.get("passed")]
            details = [c for item in record["items"] for c in (item["value"], item["note"])]
            count = sum(len(item["photos"]) for item in record["items"])
            summary.append([name, label["human"], record["overall"], passed, *details, count,
                            "review-desk/" + root + label["original"]])
        check(initial == binding(pkg, [root])["digest"], "原始材料的摘要有变化，已停止收卷。")
        (folder / "专家标注.json").write_text(json.dumps(notes, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        with (result / "评分汇总.csv").open("w", encoding="utf-8-sig", newline="") as file:
            csv.writer(file).writerows([cell(v) for v in row] for row in summary)
        check(describe_file(path, path.name)["sha256"] == digest, "提取期间 ZIP 发生变化，请重试。")
        target.parent.mkdir(exist_ok=True)
        if target.exists():
            check((target / "评分汇总.csv").read_bytes() == (result / "评分汇总.csv").read_bytes()
                  and all((target / folder.name / f.name).read_bytes() == f.read_bytes() for f in folder.iterdir())
                  and binding(Package(target / "review-desk"), [root])["digest"] == initial
                  and (target / "review-desk" / MANIFEST).read_bytes() == pkg.read(MANIFEST),
                  "同批收卷目录已有改动，请核对原件。")
            print("这份回传 ZIP 已经提取过，沿用原目录。")
        else:
            result.rename(target)
    print(f"已收 {len(trials)} / {len(session['expected'])} 卷", target)
    missing = [name for name in session["expected"] if name not in trials]
    if missing:
        print("本次未收", "、".join(missing))
    return target


def choose_file(send_mode):
    try:
        from tkinter import Tk, filedialog
    except ImportError:
        raise ValueError("请把阅卷目录或 ZIP 直接拖到相应的 CMD 上。") from None
    window = Tk()
    window.withdraw()
    try:
        if send_mode:
            return filedialog.askopenfilename(title="选择阅卷目录中的 grading-session.json、阅卷 ZIP 或绑定 HTML",
                                               filetypes=[("阅卷材料", "*.json *.zip *.html")])
        return filedialog.askopenfilename(title="选择专家回传的 ZIP", filetypes=[("回传 ZIP", "*.zip")])
    finally:
        window.destroy()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["send", "receive"])
    parser.add_argument("file", nargs="?", type=Path)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUTPUT, help="本机交接目录，发卷和收卷用同一处")
    parser.add_argument("--source", type=Path, help="缺底稿时明确指定本机原阅卷目录或原发卷 ZIP")
    parser.add_argument("--show", action="store_true")
    args = parser.parse_args()
    path = args.file or choose_file(args.mode == "send")
    if not path:
        return
    output = args.out.resolve()
    path = Path(path).resolve(strict=True)
    if path.is_dir() or path.name == SESSION:
        directory = path if path.is_dir() else path.parent
        check(not output.is_relative_to(directory), "交接目录应位于原阅卷目录外。")
    output.mkdir(parents=True, exist_ok=True)
    if args.mode == "send":
        result = send(path, output)
    else:
        result = receive(path, output, args.source)
    if args.show and sys.stdout.isatty():
        os.startfile(result.parent if result.is_file() else result)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit(f"处理失败　{exc}")
