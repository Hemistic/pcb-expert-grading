"""Bridge an authoring workspace to an isolated, portable grading folder."""
import argparse
from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

from annotations import assemble, load, machine_snapshot, machine_verdict
import empty_submissions as empty
from grade import check, sha, staging_directory
from language import check_file, review_output

SESSION = "grading-session.json"


def copy_verified(source, destination, expected):
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists():
        check(destination.is_file() and sha(destination.read_bytes()) == expected,
              "同路径原件已存在且摘要不同 " + destination.name)
        return
    with staging_directory(destination.parent) as tmp:
        staged = tmp / "evidence"
        shutil.copyfile(source, staged)
        check(sha(staged.read_bytes()) == expected, "原件复制期间内容有变动 " + source.name)
        os.link(staged, destination)


def prepare(output, task, work, originals, expected, lock, rows):
    import expert_handoff as expert
    from benchmark_tools import safe_relative, snapshot

    output = output.resolve()
    check(not output.exists(), "请指定新的包外阅卷目录")
    check(not any(output.is_relative_to(root) for root in (task, work, originals)), "阅卷目录须位于 T、W、O 之外")
    roster = expert.roster(work, interim=True)
    automatic = empty.verified_empty(rows)
    expected = [name for name in expected if name not in automatic]
    available = [key for key in expected if key in rows]
    check(available or automatic, "本批尚无已核验的应标卷")
    output.parent.mkdir(parents=True, exist_ok=True)
    with staging_directory(output.parent) as root:
        target = root / "tasks" / task.name
        # Only the public materials, reference board, signed scores and selected PCBs travel.
        for rel, info in lock["files"].items():
            if (rel in ("task.toml", "instruction.md") or rel.startswith("input/") or
                    (rel.startswith("gold/") and rel.lower().endswith(".kicad_pcb"))):
                copy_verified(safe_relative(task, rel), target / rel, info["sha256"])
        gold = work / "checks/gold"
        receipt = load(gold / "receipt.json")
        copy_verified(gold / "score.json", target / "gold/score.json", receipt["score_sha256"])
        expert.post.copy_evidence(gold, target / "gold", receipt.get("evidence_files", {}))
        for name in available:
            trial = roster[name]
            row = rows[name]
            check(row["board_sha256"] and trial.get("board"), name + " 缺少可标注的实板或有效空交依据")
            folder = safe_relative(originals, trial["folder"])
            board = safe_relative(safe_relative(folder, trial.get("output", "output")), trial["board"])
            copy_verified(board, root / "答卷" / name / "answer.kicad_pcb", row["board_sha256"])
            dest = target / expert.MACHINE / name
            src = work / "scores" / name
            copy_verified(src / "score.json", dest / "score.json", row["score_sha256"])
            expert.post.copy_evidence(src, dest, row["evidence_files"])
            expert.write_json(dest / "identity.json", expert.post.export_identity(row))
        session = dict(format="pcb-grading-session/1", candidate=expert.digest(lock), task_id=task.name,
                       task_version=lock["task_version"], scorer_version=lock["scorer_version"],
                       expected=expected, available=available)
        if automatic:
            session["empty_submissions"] = automatic
            empty.write_documents(root, f"tasks/{task.name}/", session)
        expert.write_json(root / SESSION, session)
        snapshot(root, root / "MANIFEST.json")
        root.rename(output)
    return dict(status="已生成内部阅卷目录", folder=str(output), available=available,
                empty_submissions=list(automatic), total=len(available)+len(automatic),
                awaiting_trials=sorted(set(expected) - rows.keys()))


def verify_record(source, record, lock, rows, expected, automatic):
    import expert_handoff as expert
    from benchmark_tools import verify

    check(source.name == lock["task_id"] and source.parent.name == "tasks", "请指定阅卷目录中的原始标注")
    root = source.parents[1]
    session = load(root / SESSION)
    check(session["format"] == "pcb-grading-session/1" and session["candidate"] == expert.digest(lock)
          and session["task_id"] == source.name and set(session["expected"]) == set(expected),
          "阅卷批次与冻结候选或应标清单不符")
    check(verify(root, root / "MANIFEST.json")["ok"], "阅卷目录清单校验失败，核对导出原件")
    if "empty_submissions" in session:
        check(session["empty_submissions"] == automatic, "空交名单或复评依据已变化，请核对发卷底稿")
    # Older commissions held only the boards. Rebuild empty receipts from the
    # verified authoring rows, never from a missing file in the returned ZIP.
    markers, reports = empty.documents(dict(session, empty_submissions=automatic))
    for base, files in ((root, markers), (source, reports)):
        for rel, content in files.items():
            if (base / rel).exists():
                check((base / rel).read_bytes() == content, "空交记录与本版依据不符 " + rel)
    data = load(record)
    if data["format"] == empty.FORMAT:
        check(reports.get(record.relative_to(source).as_posix()) == record.read_bytes(),
              "空交记录与本题正式作业不符")
        return {}, reports
    check(data.get("candidate") == session["candidate"] and data.get("expected") == session["expected"],
          "缺少匹配的阅卷委托信息")
    recovered = {}
    for paper in data["papers"]:
        name = paper["trial"]
        check(name in session["available"] and name in rows and name in expected, "未委托或未到卷 " + name)
        live = rows[name]
        identity = load(source / expert.MACHINE / name / "identity.json")
        check(identity == expert.post.export_identity(live), name + " 试次、作业、轨迹或复评回执已变化")
        check(paper.get("board_sha256") == live["board_sha256"]
              and [board["sha256"] for board in paper["boards"]] == [live["board_sha256"]]
              and expert.proof(root / "答卷" / name / "answer.kicad_pcb") == live["board_sha256"],
              name + " PCB 摘要或实际阅卷板不符")
        check(paper["model"] == live["model"] and paper["job"] == live["job"], name + " 模型或作业不符")
        check(paper.get("score_sha256") == live["score_sha256"]
              and expert.proof(source / expert.MACHINE / name / "score.json") == live["score_sha256"],
              name + " 标注时评分文件不匹配")
        old = paper["at_label"]
        if isinstance(old, dict) and "passed" in old and old["passed"] is None:
            score = load(source / expert.MACHINE / name / "score.json")
            old = machine_snapshot(old, *machine_verdict(score, name))
            if old is not paper["at_label"]:
                recovered[name] = old
        check(old and old.get("version") == live["scorer_version"] and old.get("scorer_sha256") == live["scorer_sha256"]
              and old.get("points") == live["points"] and old.get("score") == live["score"]
              and old.get("passed") is live["accepted"], name + " 本轮标注时机评与委托不符，请保留原件并核对版本")
        check(not paper["record"].get("custom") and {r["id"] for r in paper["criteria"]} == live["points"].keys(),
              name + " 分项与冻结评分项不符")
    return recovered, reports


def install_record(source, task, work, result, previous, reports):
    from benchmark_tools import safe_relative

    path = work / "annotations.json"
    for rel, digest in result["originals"].items():
        check(rel.startswith(("review/", "verifier/validation/")), "专家原件路径不属于交接区域")
        dest = safe_relative(task, rel)
        if dest.exists():
            content = dest.read_bytes()
            check(sha(content) == digest, "题目录已有不同原件 " + rel)
            check_file(rel, content)
        elif rel not in reports:
            src = safe_relative(source, rel)
            check(src.is_file() and sha(src.read_bytes()) == digest, "原件缺失或内容已变 " + rel)
    if previous and json.loads(previous) == result:
        review_output(path)
        check(all(safe_relative(task, rel).is_file() for rel in result["originals"]), "请核对既有标注原件")
        return
    with tempfile.TemporaryDirectory(dir=work) as tmp:
        staged = Path(tmp) / "annotations.json"
        for rel, content in reports.items():
            file = Path(tmp) / rel
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(content)
        staged.write_text(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
        review_output(staged)
        if previous:
            copy_verified(path, safe_relative(work, "history/annotations-" + sha(previous) + ".json"), sha(previous))
        written = []
        try:
            for rel, digest in result["originals"].items():
                dest = safe_relative(task, rel)
                if not dest.exists():
                    origin = Path(tmp) if rel in reports else source
                    copy_verified(safe_relative(origin, rel), dest, digest)
                    written.append(dest)
            if previous is None:
                os.link(staged, path)
            else:
                check(path.read_bytes() == previous, "工作区标注在接收期间发生变化")
                staged.replace(path)
        except Exception:
            for item in reversed(written):
                if sha(item.read_bytes()) == result["originals"][item.relative_to(task).as_posix()]:
                    item.unlink()
            raise


def receive(record, task, work, originals, expected, lock, rows):
    import authoring
    from benchmark_tools import safe_relative
    from expert_handoff import digest

    path = safe_relative(work, "annotations.json")
    # Write evidence before the index and keep each superseded index outside the task.
    guard = work / ".grading-receive"
    guard.mkdir()
    try:
        previous = path.read_bytes() if path.exists() else None
        automatic = empty.verified_empty(rows)
        expected = [name for name in expected if name not in automatic]
        if load(record).get("format") == empty.FORMAT:
            source = record.parents[4]
            result = json.loads(previous) if previous else dict(candidate=digest(lock), expected=expected,
                                                                 labels=[], originals={}, subjective=[])
            check(result["candidate"] == digest(lock) and set(result["expected"]) == set(expected),
                  "空交记录与既有标注的候选或名单不符")
        else:
            source, result = assemble(record, work, expected)
        check(not source.is_relative_to(task), "应从独立阅卷副本接收标注")
        recovered, reports = verify_record(source, record, lock, rows, expected, automatic)
        if previous:
            check(json.loads(previous).get("empty_submissions", automatic) == automatic,
                  "已归档的空交记录发生变化，请核对原作业和复评版本")
        if automatic:
            result["empty_submissions"] = automatic
            for rel, content in reports.items():
                digest_value = sha(content)
                check(result["originals"].setdefault(rel, digest_value) == digest_value, "空交记录路径冲突 " + rel)
        for label in result["labels"]:
            row = rows.get(label["id"])
            if label["id"] in recovered and label["original"] == record.relative_to(source).as_posix():
                label["at_label"] = recovered[label["id"]]
            check(row and label["board_sha256"] == row["board_sha256"], label["id"] + " 标注对应原卷已变")
        install_record(source, task, work, result, previous, reports)
        if result["labels"]:
            output = StringIO()
            with redirect_stdout(output):
                code = authoring.main(["reconcile", "--task", str(task), "--work", str(work), "--originals", str(originals)])
            report = json.loads(output.getvalue())
        else:
            code = 2
            report = dict(status="已归档正式空交，尚无人工阅板记录", awaiting_labels=expected)
        report["empty_submissions"] = sorted(automatic)
        report["record_count"] = len(result["labels"]) + len(automatic)
        report["annotations"] = str(path)
        report["awaiting_trials"] = sorted(set(load(work / "trials.json")["expected"]) - rows.keys())
        if not result["subjective"] and not (task / "review/适用性说明.md").is_file():
            report["missing_applicability"] = True
        reasons = {label["id"]: label.get("reason", "") for label in result["labels"]}
        report["missing_reasons"] = [name for name in report.get("issues", {}) if not reasons[name].strip()]
        incomplete = any(report.get(k) for k in ("awaiting_trials", "awaiting_labels", "missing_reasons", "missing_applicability"))
        status = code or (2 if incomplete else 0)
        receipt = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False).encode()
        dest = safe_relative(work, "grading-receipts/" + sha(receipt) + ".json")
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not dest.exists():
            with tempfile.TemporaryDirectory(dir=work) as tmp:
                item = Path(tmp) / "reconcile.json"
                item.write_bytes(receipt)
                os.link(item, dest)
        check(sha(dest.read_bytes()) == sha(receipt), "接收回执摘要冲突")
        report["grading_receipt"] = str(dest)
        return report, status
    finally:
        guard.rmdir()


def main():
    parser = argparse.ArgumentParser(description="在出题端准备内部阅卷目录或接收专家原件，调用出题方现有核对流程")
    commands = parser.add_subparsers(dest="action", required=True)
    for command in ("prepare", "receive"):
        sub = commands.add_parser(command)
        sub.add_argument("--authoring", type=Path, default=Path.home()/".codex/skills/pcb-benchmark-authoring",
                         help="可信的 pcb-benchmark-authoring Skill 根目录")
        for arg in ("--task", "--work", "--originals", "--output" if command == "prepare" else "--record"):
            sub.add_argument(arg, type=Path, required=True)
        sub.add_argument("--expected", nargs="+", required=True, help="本题约定的完整应标试次")
    args = parser.parse_args()
    check(sys.version_info >= (3, 11), "与出题端联动需要 Python 3.11+")
    scripts = args.authoring.resolve() / "scripts"
    check((scripts / "authoring.py").is_file(), "请用 --authoring 指定已安装的出题 Skill 根目录")
    sys.path.insert(0, str(scripts))
    import expert_handoff as expert
    from benchmark_tools import root_path
    task, work, originals = map(root_path, (args.task, args.work, args.originals))
    check(not task.is_relative_to(work) and not work.is_relative_to(task)
          and not originals.is_relative_to(task) and not task.is_relative_to(originals), "请核对 T、W、O 的隔离位置")
    check(not (task/expert.MACHINE).exists() and not (task/expert.SUMMARY).exists(),
          "请选择干净的出题源目录，机评目录和正式评分对照表留给 bundle 生成")
    expected = args.expected
    check(len(set(expected)) == len(expected) and set(expected) <= set(load(work/"trials.json")["expected"]),
          "应标卷重复或超出实卷计划")
    _, lock = expert.locked(task, work)
    rows, _ = expert.check_batch(task, work, originals, interim=True)
    if args.action == "prepare":
        report = prepare(args.output, task, work, originals, expected, lock, rows)
        code = 0
    else:
        report, code = receive(args.record.resolve(strict=True), task, work, originals, expected, lock, rows)
    print(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False))
    return code


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError, AttributeError, ImportError, ArithmeticError) as exc:
        print(json.dumps(dict(ok=False, error=str(exc)), ensure_ascii=False))
        sys.exit(1)
