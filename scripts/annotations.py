"""Bind one exported review to its authoring workspace, retaining original evidence."""
import argparse
from decimal import Decimal
import json
import math
from pathlib import Path
import re
import tempfile

from grade import OUTPUT, VALIDATION, STAMP, check, sha
from language import check_file, review_output


def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                      allow_nan=False).encode()


def finite(value):
    return type(value) in (float, int) and math.isfinite(value) and 0 <= value <= 100


def machine_verdict(score, name):
    """Read only the verdicts emitted by the grader."""
    flags = [score.get(k) for k in ("engineering_pass", "release_pass", "passed",
                                    "full_acceptance", "engineering_release_ok")]
    for group, key in (("full_board", "accepted"), ("evidence", "all_requirements_pass")):
        if isinstance(score.get(group), dict):
            flags.append(score[group].get(key))
    flags = {flag for flag in flags if type(flag) is bool}
    legacy_missing = not flags and type(score.get("accepted")) is bool
    if type(score.get("accepted")) is bool:
        flags.add(score["accepted"])
    check(len(flags) <= 1, name + " 机评验收字段不一致。")
    passed = next(iter(flags), None)
    return passed, legacy_missing


def machine_snapshot(captured, passed, legacy_missing):
    # Older pages wrote null if the only verdict in score.json was "accepted".
    if legacy_missing and isinstance(captured, dict) and "passed" in captured and captured["passed"] is None:
        return dict(captured, passed=passed)
    return captured


def label(paper, original):
    name = paper["trial"]
    board = paper.get("board_sha256")
    check(isinstance(board, str) and re.fullmatch("[0-9a-f]{64}", board), name + " 缺少唯一的原卷 PCB 摘要")
    human = paper["summary"]["total"]
    check(finite(human), name + " 缺少有效专家总分")
    old = paper["at_label"]
    if old is not None:
        check(old.get("version") and finite(old.get("score")), name + " 缺少标注时机评版本或分数")
        check(old.get("points") is None or (isinstance(old["points"], dict) and old["points"]
              and all(finite(v) for v in old["points"].values())), name + " 标注时分项无效")
    else:
        check(paper.get("original") is None, name + " 已有机评分，不能转录为盲标")
    record = paper["record"]
    points = {}
    for row, item in zip(paper["criteria"], record["items"], strict=True):
        score = float(item["value"])
        check(finite(score) and score <= row["limit"] and row["id"] not in points, name + " 分项异常")
        points[row["id"]] = score
    check(points, name + " 无评分项")
    adjusted = record.get("adjusted", "")
    total = float(adjusted) if adjusted != "" else sum(points.values())
    check(math.isclose(human, total, rel_tol=0, abs_tol=1e-10), name + " 人工总分与原始填写不符")
    row = dict(id=name, original=original, board_sha256=board, human=human, human_points=points,
               at_label=old, reason=record["overall"].strip())
    return row


def assemble(original, work, expected):
    original = original.resolve(strict=True)
    work = work.resolve(strict=True)
    stamp = original.parent.name
    check(original.name == "原始标注.json" and re.fullmatch(STAMP, stamp), "请选择本工具导出的原始标注.json")
    task = original.parents[4]
    relative = original.relative_to(task).as_posix()
    check(relative == VALIDATION + stamp + "/原始标注.json", "原件目录与题目不匹配")
    check(not work.is_relative_to(task), "工作区应位于题目录外")
    candidate = load(work / "candidate.json")
    data = load(original)
    check(data["format"] == "pcb-review/1" and str(data["task"]["id"]) == candidate["task_id"],
          "标注题号与候选不符")
    if candidate.get("task_version"):
        check(data["task"]["version"] == candidate["task_version"], "作答题版与候选不符")
    if data.get("candidate"):
        check(data["candidate"] == sha(canonical(candidate)), "阅卷目录与当前冻结候选不符")
    for key in ("task.toml", "instruction.md"):
        check(sha((task / key).read_bytes()) == candidate["files"][key]["sha256"],
              key + " 与候选不符")
    register = load(work / "trials.json")
    roster = {row["id"]: row for row in register["trials"]}
    check(len(roster) == len(register["trials"]), "实卷登记存在重复编号")
    check(expected and len(expected) == len(set(expected)), "需要明确本题应标注的试次，且不可重复")
    if "expected" in register:
        check(set(expected) <= set(register["expected"]), "应标试次超出实卷计划")
    if data.get("expected") is not None:
        check(set(expected) == set(data["expected"]), "应标清单与阅卷委托不符")
    originals = {}
    folders = [original.parent]
    review = task / "review" / "专家标注" / stamp
    if data.get("subjective"):
        folders.append(review)
    for folder in folders:
        for path in sorted(folder.rglob("*")):
            check(not path.is_symlink() and path.resolve().is_relative_to(task), "原件路径异常")
            if path.is_file():
                rel = path.relative_to(task).as_posix()
                check(OUTPUT.fullmatch(rel), "标注目录混入其他文件 " + rel)
                content = path.read_bytes()
                check_file(rel, content)
                originals[rel] = sha(content)
    labels = {}
    seen = set()
    drafts = set()
    for paper in data["papers"]:
        name = paper["trial"]
        if name not in expected:
            continue
        check(name not in seen, "标注原件存在重复试次 " + name)
        seen.add(name)
        if paper["summary"]["complete"] is not True:
            record = paper["record"]
            if record.get("overall") or record.get("adjusted") or any(
                item["value"] != "" or item.get("note") or item.get("photos") or item.get("vlm")
                for item in record["items"]
            ):
                drafts.add(name)
            continue
        check(name in roster, "缺少实卷登记 " + name)
        for field in ("model", "job"):
            check(not paper.get(field) or paper[field] == roster[name][field], name + " 模型或作业编号不符")
        labels[name] = label(paper, relative)
    check(labels, "没有与应标清单匹配的完整专家评分")
    subjective = []
    subject_keys = set()
    entered = {
        (paper["trial"], row["id"]): float(item["vlm"])
        for paper in data["papers"] if paper["trial"] in labels
        for row, item in zip(paper["criteria"], paper["record"]["items"], strict=True)
        if item.get("vlm") not in (None, "")
    }
    for entry in data.get("subjective", []):
        if entry["id"] not in labels:
            continue
        for field in ("image", "record"):
            check(entry[field].startswith("review/") and entry[field] in originals, "缺主观项图证或原件")
        key = entry["id"], entry["item"]
        check(key not in subject_keys and entry["expert"] == labels[key[0]]["human_points"].get(key[1]),
              "主观分与专家原始分项不一致或项目重复")
        subject_keys.add(key)
        check(finite(entry["vlm"]) and entry["vlm"] == entered.get(key) and finite(entry["expert"])
              and entry in load(task / entry["record"]),
              "主观项分数与评述原件不符")
        delta = Decimal(str(entry["expert"])) - Decimal(str(entry["vlm"]))
        check(Decimal(str(entry["difference"])) == delta, "请核实原始主观分差精度")
        subjective.append(entry)
    check(subject_keys == entered.keys(), "有视觉模型分的项目缺少主观评述或图证")
    result = dict(candidate=sha(canonical(candidate)), originals=originals,
                  expected=expected, labels=list(labels.values()), subjective=subjective)
    output = work / "annotations.json"
    if output.exists():
        previous = load(output)
        check(previous["candidate"] == result["candidate"], "已有标注属于其他候选")
        check(set(previous["expected"]) == set(expected), "请核对应标清单与已有标注的差异")
        retained = [row for row in previous["labels"] if row["id"] not in labels]
        check(not any(row["id"] in drafts for row in retained), "本批含已标卷的未完成改稿，请评完或取消勾选后再转录")
        if relative in previous["originals"]:
            check(all(previous["originals"].get(rel) == digest for rel, digest in originals.items()),
                  "已接收的标注原件内容发生变化，请重新导出独立版本")
            for row in previous["labels"]:
                if row["id"] in labels:
                    check(row["original"] == relative, "这份原件已被后续标注取代，请核对最新版本")
            return task, previous
        for row in retained:
            row.pop("human_passed", None)
        result["labels"].extend(retained)
        result["subjective"].extend(r for r in previous.get("subjective", []) if r["id"] not in labels)
        for path, value in previous["originals"].items():
            check(path not in originals or originals[path] == value, "同名标注原件内容有变动")
            originals[path] = value
    return task, result


def convert(original, work, expected):
    check(not load(original).get("candidate"), "委托阅卷原件请用 handoff.py receive 核对原卷并接收")
    _, result = assemble(original, work, expected)
    output = work / "annotations.json"
    if output.exists() and load(output) != result:
        output = work / ("annotations." + original.parent.name + ".json")
    if output.exists():
        check(load(output) == result, "该版本已生成，内容不一致")
        review_output(output)
        return output
    with tempfile.TemporaryDirectory(dir=work) as tmp:
        staged = Path(tmp) / output.name
        staged.write_text(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
                          encoding="utf-8")
        review_output(staged)
        check(not output.exists(), "目标文件已生成，请重试")
        staged.rename(output)
    print("已转录", len(result["labels"]), "卷，待收", len(expected) - len(result["labels"]), "卷")
    return output


def main():
    parser = argparse.ArgumentParser(description="转录专家原件至包外出题工作区")
    parser.add_argument("original", type=Path)
    parser.add_argument("--work", required=True, type=Path)
    parser.add_argument("--expected", required=True, nargs="+", help="约定应标注的试次，可含待收卷")
    args = parser.parse_args()
    print(convert(args.original, args.work, args.expected))


if __name__ == "__main__":
    main()
