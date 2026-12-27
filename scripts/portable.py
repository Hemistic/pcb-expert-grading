"""给单题委托阅卷目录制作离线评分页，在独立副本中提取逐卷回传的标注。"""
import argparse
import base64
import codecs
import csv
import io
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sys
import zipfile

import annotations
import empty_submissions as empty
from grade import (ADVICE_TAG, DATA_TAG, MANIFEST, OUTPUT, PAGE, STAMP, VALIDATION, Package,
                   bound_package, check, describe, describe_file, export_files, safe_name, sha, split_page, staging_directory)
from handoff import SESSION
from language import review_output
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
    # The receipt already travels inside the manifest-bound session. The board
    # directory copy is only a display file and must match it byte for byte.
    markers, reports = empty.documents(session)
    for path, content in {**markers, **{root + rel: data for rel, data in reports.items()}}.items():
        if path in pkg.files:
            check(pkg.read(path) == content, "空交记录与委托不一致 " + path)
    index = binding(pkg, [root], generated=markers)
    check(index and index["path"] == MANIFEST, "阅卷清单位置与委托不符。")
    return root, session, index["digest"]


def clean_copy(pkg, directory, *, restore_empty=False):
    """仅保留 prepare 提供的材料。去掉旧标注并在新副本中更新清单。"""
    root, session, ticket = inspect_desk(pkg)
    manifest = json.loads(pkg.read(MANIFEST))
    allowed = {SESSION, root+"task.toml", root+"instruction.md"}
    prefixes = [root+"input/", root+"gold/"]
    for name in session["available"]:
        allowed.add(f"答卷/{name}/answer.kicad_pcb")
        prefixes.append(root + MACHINE + name + "/")
    rows = []
    markers = {empty.marker(name) for name in session.get("empty_submissions", {})}
    directory.mkdir()
    for row in manifest["files"]:
        name = safe_name(row["path"])
        if name in markers or (name.startswith(root) and OUTPUT.fullmatch(name[len(root):])):
            continue
        check(name in allowed or name.startswith(tuple(prefixes)), "阅卷目录含委托外文件 " + name)
        dest = directory / name
        dest.parent.mkdir(exist_ok=True, parents=True)
        dest.write_bytes(pkg.read(name))
        rows.append(row)
    if restore_empty and markers:
        generated = empty.write_documents(directory, root, session)
        rows.extend(describe(path, content) for path, content in generated.items())
        rows.sort(key=lambda row: row["path"])
    manifest["files"] = rows
    (directory / MANIFEST).write_bytes(compact(manifest))
    clean = Package(directory)
    check(inspect_desk(clean)[2] == ticket, "创建发卷底稿时材料发生变化。")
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
2. 左侧切卷，每项用一段话说明完成情况和给分依据。可用「截取板图」附图。
3. 总评只写一段，说明完成情况和给分依据。有分差时说明原因。换电脑续评时，可在「报告与备份」导出完整评分 JSON。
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


def machine_basis(score, ref, name):
    """Use the same score fields as scoreRows and labelTime in the grading page."""
    passed, legacy_missing = annotations.machine_verdict(score, name)

    items = score.get("items")
    check(isinstance(items, (list, dict)) and items, name + " 缺少机评分项。")
    entries = items.items() if isinstance(items, dict) else enumerate(items)
    points, criteria = {}, []
    for key, row in entries:
        check(isinstance(row, dict), name + " 机评分项格式有误。")
        if row.get("enabled") is False or row.get("status") == "disabled":
            continue
        item_id = str(row.get("id", key))
        limit = next((row[k] for k in ("max_score", "max", "maximum", "max_points", "full_score",
                                        "maxScore", "maxPoints", "weight", "possible") if row.get(k) is not None), None)
        value = row.get("points") if row.get("points") is not None else row.get("score")
        check(item_id not in points and annotations.finite(limit) and limit > 0
              and annotations.finite(value) and value <= limit, name + " 机评分项或满分异常 " + item_id)
        criteria.append((item_id, limit))
        points[item_id] = value
    check(points and annotations.finite(score.get("score")), name + " 机评总分或分项缺失。")
    reference = dict(version=ref["scorer_version"], score=score["score"], passed=passed,
                     points=points, scorer_sha256=ref["scorer_sha256"])
    return reference, criteria, legacy_missing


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
    reference, criteria, legacy_missing = machine_basis(score, ref, name)
    captured = annotations.machine_snapshot(paper["at_label"], reference["passed"], legacy_missing)
    check(captured == reference and captured["passed"] is reference["passed"],
          name + " 标注时的评分依据与发卷记录不符。")
    record = paper["record"]
    check(paper["summary"]["complete"] is True and not record.get("custom")
          and [(r["id"], r["limit"]) for r in paper["criteria"]] == criteria,
          name + " 分数未填齐或评分标准有变动。")
    label = annotations.label(dict(paper, at_label=captured), folder + "原始标注.json")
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



RETURN_V1 = "pcb-review-return/1"
RETURN_V2 = "pcb-review-return/2"
RETURN_INDEX = "回传清单.json"


def display_files(name, content):
    """Omit the retired column in new exports, keeping the submitted JSON byte-exact."""
    if name.endswith("专家评述.md"):
        text = content.decode("utf-8")
        return re.sub(r"(?m)^专家工程验收　(?:通过|未通过|合格|不合格|未判定|历史记录待复核)\r?$(?:\n\r?\n)?",
                      "", text).encode("utf-8")
    if not name.endswith(".csv"):
        return content
    summary = name.endswith("评分汇总.csv")
    rows = list(csv.reader(io.StringIO(content.decode("utf-8-sig"), newline="")))
    retired = ("专家工程验收", "工程验收") if summary else ("专家工程验收",)
    if rows and any(title in rows[0] for title in retired):
        check(all(len(row) == len(rows[0]) for row in rows), "评分表列数不一致。")
        keep = [i for i, title in enumerate(rows[0]) if title not in retired]
        output = io.StringIO(newline="")
        writer = csv.writer(output, quoting=csv.QUOTE_MINIMAL if summary else csv.QUOTE_ALL)
        writer.writerows([row[i] for i in keep] for row in rows)
        return output.getvalue().encode("utf-8-sig")
    return content if content.startswith(codecs.BOM_UTF8) else codecs.BOM_UTF8 + content


def write_return(archive, ticket, papers):
    """Write the same task-relative files as the local grader, one version per trial."""
    records = {}
    seen = set()
    for trial, payload in papers:
        check(trial not in records, "回传试次重复 " + trial)
        root = payload["root"]
        check(root.startswith("tasks/") and root.endswith("/"), "标注目录与委托不符。")
        stamp = payload["stamp"]
        hashes = {}
        for path, content in export_files(payload, {root}).items():
            safe_name(path)
            check(path not in seen, "标注版本目录重复，请重新提交 " + trial)
            seen.add(path)
            content = display_files(path, content)
            archive.writestr(path, content)
            hashes[path[len(root):]] = sha(content)
        records[trial] = dict(root=root, stamp=stamp, config=payload["config"], sha256=hashes)
    check(records, "没有可回传的答卷")
    plan = dict(format=RETURN_V2, batch=ticket, trials=list(records), records=records)
    archive.writestr(RETURN_INDEX, compact(plan))


def return_index(archive):
    """Reject missing, duplicate and unrelated members before importing any paper."""
    names = archive.namelist()
    check(RETURN_INDEX in names, "请选择评分台导出的回传 ZIP。")
    check(sum(f.file_size for f in archive.infolist()) <= 1024**3, "回传内容过大，请分卷提交。")
    plan = json.loads(archive.read(RETURN_INDEX))
    check(isinstance(plan, dict) and plan.get("format") in (RETURN_V1, RETURN_V2)
          and re.fullmatch("[0-9a-f]{64}", plan.get("batch", "")), "回传清单格式或批次无效。")
    trials = plan.get("trials")
    check(isinstance(trials, list) and trials and all(isinstance(t, str) and re.fullmatch(r"[\w.-]+", t) for t in trials)
          and len(set(trials)) == len(trials), "回传试次有空缺、重复或名称错误。")
    expected = [RETURN_INDEX]
    if plan["format"] == RETURN_V1:
        expected.extend(t + ".json" for t in trials)
    else:
        records = plan.get("records")
        check(isinstance(records, dict) and set(records) == set(trials), "回传试次与版本索引不符。")
        for trial, record in records.items():
            check(isinstance(record, dict) and isinstance(record.get("sha256"), dict)
                  and isinstance(record.get("root"), str) and isinstance(record.get("stamp"), str)
                  and isinstance(record.get("config"), str), trial + " 版本索引无效。")
            root, stamp = record["root"], record["stamp"]
            check(root.startswith("tasks/") and root.endswith("/") and re.fullmatch(STAMP, stamp),
                  trial + " 标注目录无效。")
            prefix = VALIDATION + stamp + "/"
            hashes = record["sha256"]
            check(all(prefix + file in hashes for file in ("原始标注.json", "专家评述.md", "评分对照.csv")),
                  trial + " 缺少原件、评述或对照表。")
            for path in hashes:
                match = OUTPUT.fullmatch(path)
                check(match and stamp in match.groups(), trial + " 标注路径与版本不符。")
                expected.append(safe_name(root + path))
    check(len(names) == len(set(names)) and sorted(names) == sorted(expected), "回传文件多余、重复或缺失。")
    return plan


def needs_return_upgrade(archive, plan):
    if plan["format"] == RETURN_V1:
        return True
    for name in archive.namelist():
        if name.endswith((".csv", "专家评述.md")):
            content = archive.read(name)
            if display_files(name, content) != content:
                return True
    return False


def return_payload(archive, plan, trial):
    if plan["format"] == RETURN_V1:
        return json.loads(archive.read(trial + ".json"))
    record = plan["records"][trial]
    files = {}
    for path, checksum in record["sha256"].items():
        content = archive.read(record["root"] + path)
        check(sha(content) == checksum, trial + " 文件摘要不符 " + path)
        if path.endswith(".png"):
            files[path] = "data:image/png;base64," + base64.b64encode(content).decode("ascii")
        else:
            files[path] = content.decode("utf-8")
    return dict(root=record["root"], stamp=record["stamp"], config=record["config"],
                dir=VALIDATION + record["stamp"] + "/", files=files)


def receive(path, output, source=None):
    check(path.stat().st_size <= 1024**3, "回传包超过 1 GB，请分卷导出。")
    digest = describe_file(path, path.name)["sha256"]
    with zipfile.ZipFile(path) as archive, staging_directory(working_path(output)) as stage:
        plan = return_index(archive)
        ticket = plan["batch"]
        # 回传 ZIP 仅能提供批次摘要。源路径来自本机的底稿目录或发卷人指定的原件。
        origin = source or (working_path(output) / "发卷底稿" / ticket)
        check(origin.exists(), "找不到对应底稿，请核对交接目录，或用 --source 指定原发卷材料。")
        result = stage / "output"
        result.mkdir()
        pkg, root, session, initial = clean_copy(load_source(origin, stage), result/"review-desk", restore_empty=True)
        if ticket != initial:
            # 兼容早期以原发卷 ZIP 文件摘要作批次号的回传包。
            check(source and source.suffix.lower() == ".zip" and (stage / "source.zip").is_file()
                  and describe_file(stage / "source.zip", "source")["sha256"] == ticket, "回传批次与底稿不符。")
        trials = plan["trials"]
        check(set(trials) <= set(session["available"]), "回传清单含未委托的答卷。")
        target = output / "收卷结果" / (batch_label(session) + "_" + digest[:12])
        summary = []
        notes = {}
        folder = result / "专家标注原文"
        folder.mkdir()
        for name in trials:
            payload = return_payload(archive, plan, name)
            paper, label = validate(pkg, root, session, name, payload)
            pkg.save(dict(payload, revision=pkg.revision))
            notes[name] = extract_notes(folder, pkg, root, paper, label)
            record = paper["record"]
            if not summary:
                columns = [c for r in paper["criteria"] for c in (r["id"] + " 分数", r["id"] + " 评语")]
                summary.append(["答卷", "人工总分", "整卷评语", *columns, "截图数", "原始标注"])
            check(list(notes[name]["items"]) == list(next(iter(notes.values()))["items"]), "同题评分项顺序不一致。")
            details = [c for item in record["items"] for c in (item["value"], item["note"])]
            count = sum(len(item["photos"]) for item in record["items"])
            summary.append([name, label["human"], record["overall"], *details, count,
                            "review-desk/" + root + label["original"]])
        automatic = session.get("empty_submissions", {})
        for name, entry in automatic.items():
            notes[name] = dict(submission_state="empty", total=0, overall=empty.COMMENT, items={})
            report = root + empty.report_folder(entry) + "原始标注.json"
            summary.append([name, "", empty.COMMENT, *([""] * len(columns)), 0, "review-desk/" + report])
        if automatic:
            summary[0].extend(["提交状态", "空交计分"])
            for row in summary[1:]:
                row.extend(["正式空交", 0] if row[0] in automatic else ["已交板", ""])
        check(initial == inspect_desk(pkg)[2], "原始材料的摘要有变化，已停止收卷。")
        (folder / "专家标注.json").write_text(json.dumps(notes, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        with (result / "评分汇总.csv").open("w", encoding="utf-8-sig", newline="") as file:
            csv.writer(file).writerows([cell(v) for v in row] for row in summary)
        review_output(folder / "专家标注.json")
        review_output(result / "评分汇总.csv")
        check(describe_file(path, path.name)["sha256"] == digest, "提取期间 ZIP 发生变化，请重试。")
        target.parent.mkdir(exist_ok=True)
        if target.exists():
            prior = display_files("评分汇总.csv", (target / "评分汇总.csv").read_bytes())
            check(prior == (result / "评分汇总.csv").read_bytes()
                  and all((target / folder.name / f.name).read_bytes() == f.read_bytes() for f in folder.iterdir())
                  and inspect_desk(Package(target / "review-desk"))[2] == initial
                  and (target / "review-desk" / MANIFEST).read_bytes() == pkg.read(MANIFEST),
                  "同批收卷目录已有改动，请核对原件。")
            print("这份回传 ZIP 已经提取过，沿用原目录。")
        else:
            result.rename(target)
    print(f"已收 {len(trials)} / {len(session['expected'])} 卷", target)
    if automatic:
        print("正式空交", "、".join(automatic), "计入后共", len(notes), "份记录")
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
