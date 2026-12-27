"""Materialize verified zero-submission receipts separately from human reviews."""
import csv
from datetime import datetime
import io
import json
import re

from grade import VALIDATION, check, sha
from language import check_file
from quick_review import eligible

COMMENT = "模型做答结束后，未提交pcb，因此0分，属于模型问题"
FORMAT = "pcb-empty-submission/1"


def verified_empty(rows):
    """Only call with the selected rows returned by authoring.check_batch."""
    from post_handoff import export_identity

    result = {}
    for name, row in rows.items():
        if row.get("submission_state") != "empty" or not eligible(row["model"]):
            continue
        check(row["board_sha256"] is None and type(row["score"]) in (int, float)
              and row["score"] == 0 and row["accepted"] is False,
              name + " 空交状态与板图、复评或工程判定冲突")
        result[name] = dict(identity=export_identity(row), score=0, points=row["points"], accepted=False)
    return result


def marker(name):
    return f"答卷/{name}/空交记录.json"


def encode(data):
    return (json.dumps(data, ensure_ascii=False, sort_keys=True, indent=2, allow_nan=False) + "\n").encode()


def report_folder(entry):
    # Use the verified scoring time and receipt so partial returns share a folder.
    time = datetime.fromisoformat(entry["identity"]["graded_utc"].replace("Z", "+00:00"))
    stamp = time.strftime("%Y%m%d%H%M%S%f")[:17] + "-" + sha(encode(entry))[:8]
    return VALIDATION + stamp + "/"


def documents(session):
    """Return answer receipts and task-relative reports. They never represent a human vote."""
    markers, reports = {}, {}
    for name, entry in session.get("empty_submissions", {}).items():
        ref = entry["identity"]
        check(re.fullmatch(r"[\w.-]+", name) and name not in (".", "..")
              and name not in session["expected"] and name not in session["available"]
              and ref["trial_id"] == name and eligible(ref["model"])
              and ref["task_id"] == session["task_id"] and ref["task_version"] == session["task_version"]
              and ref["scorer_version"] == session["scorer_version"]
              and ref["submission_state"] == "empty" and ref["board_sha256"] is None
              and type(entry["score"]) is int and entry["score"] == 0 and entry["accepted"] is False
              and ref["job"] and all(re.fullmatch("[a-f0-9]{64}", ref[k]) for k in
                  ("trajectory_sha256", "run_sha256", "submission_sha256", "score_sha256", "scorer_sha256")),
              name + " 空交身份或零分依据不完整")
        markers[marker(name)] = encode(entry)
        folder = report_folder(entry)
        check(folder + "原始标注.json" not in reports, "空交记录目录冲突")
        raw = dict(format=FORMAT, candidate=session["candidate"], trial=name,
                   submission_state="empty", **entry, record=dict(overall=COMMENT, total=0))
        reports[folder + "原始标注.json"] = encode(raw)
        reports[folder + "专家评述.md"] = (
            f"# {name} · 正式空交\n\n机评总分　0\n\n{COMMENT}\n").encode()
        table = io.StringIO(newline="")
        writer = csv.writer(table, quoting=csv.QUOTE_ALL)
        writer.writerow(["试次", "总分", "提交状态", "整卷评语"])
        writer.writerow([name, 0, "正式空交", COMMENT])
        reports[folder + "评分对照.csv"] = table.getvalue().encode("utf-8-sig")
    for path, content in reports.items():
        check_file(path, content)
    return markers, reports


def write_documents(directory, root, session):
    """Write only to a fresh, unpublished staging directory."""
    markers, reports = documents(session)
    files = {**markers, **{root + path: content for path, content in reports.items()}}
    for path, content in files.items():
        dest = directory / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        with dest.open("xb") as stream:
            stream.write(content)
    return files
