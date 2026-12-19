"""Check the text of completed grading artifacts without editing source evidence."""
import argparse
import json
from pathlib import Path
import re
import unicodedata
import zipfile


def load_rules(rule_id):
    # Shared with the standalone HTML, including file:// use without a server.
    source = Path(__file__).resolve().parents[1] / "assets/src/index.html"
    html = source.read_text(encoding="utf-8")
    start = f'<script type="text/plain" id="{rule_id}">'
    body = html.partition(start)[2].partition("</script>")[0]
    rules = body.strip().splitlines()
    if not rules or not all(rules):
        raise ValueError("请检查标注文字审查规则")
    return re.compile("|".join(rules), re.IGNORECASE)


LANGUAGE = load_rules("reviewLanguageRules")
ACCEPTANCE = load_rules("expertAcceptanceRules")
PHOTO = re.compile(r"data:image/png;base64,[a-zA-Z0-9+/=]+")
TEXT_SUFFIXES = {".md", ".csv", ".json", ".txt"}
TEXT_FIELDS = {"overall", "note", "caption", "source", "comment", "reason", "override", "evidence", "text", "feedback"}


def check_text(text, location, *, evidence=False):
    visible = unicodedata.normalize("NFKC", PHOTO.sub("", text))
    visible = re.sub(r"[\u200b-\u200f\u2060\ufeff]", "", visible).replace(r"\_", "_")
    visible = re.sub(r"<br>", " ", visible, flags=re.I)
    if not evidence and ACCEPTANCE.search(re.sub(r"\s+", "", visible)):
        raise ValueError(f"{location} 与专家工程验收结论冲突。请保留实测问题和评分依据，核对整板验收措辞。")
    if LANGUAGE.search(re.sub(r"\s+", " ", visible)):
        raise ValueError(f"{location} 含填写过程或与工程判断无关的表述，请核对原文后重新导出。")


def check_paragraph(text, location):
    if re.search(r"[\r\n\v\f\x85\u2028\u2029]|<br\s*/?>", text.strip(), re.I):
        raise ValueError(f"{location} 请写成一段话，保留给分判断和主要原因。")


def check_json(value, location):
    """Check prose fields, leaving trial identities, score metadata and PNG data alone."""
    if isinstance(value, list):
        for index, item in enumerate(value, 1):
            check_json(item, f"{location}[{index}]")
    elif isinstance(value, dict):
        if ("human_passed" in value or ("human_points" in value and "human" in value)) and value.get("human_passed") is not True:
            raise ValueError(f"{location} 缺少专家工程验收合格记录，请复核后提交新版。")
        if isinstance(value.get("record"), dict) and value["record"].get("passed") is False:
            raise ValueError(f"{location} 的专家工程验收记录须复核，请核对原件后另存新版。")
        for key, item in value.items():
            field = f"{location}.{key}"
            if key in TEXT_FIELDS and isinstance(item, str):
                check_text(item, field, evidence=key == "evidence")
                if key in {"overall", "note", "comment", "reason"}:
                    check_paragraph(item, field)
            elif key == "custom" and isinstance(item, list):
                for index, row in enumerate(item, 1):
                    if not isinstance(row, dict):
                        raise ValueError(f"{field}[{index}] 评分项格式有误")
                    for attr in ("title", "rule"):
                        if isinstance(row.get(attr), str):
                            check_text(row[attr], f"{field}[{index}].{attr}")
            elif key == "files" and isinstance(item, dict):
                # A returned paper wraps the actual output files as strings.
                for name, content in item.items():
                    if isinstance(content, str):
                        check_content(f"{location}/{name}", content)
            elif isinstance(item, (dict, list)):
                check_json(item, field)


def check_content(name, content):
    suffix = Path(name).suffix.lower()
    if suffix in {".md", ".csv", ".txt"}:
        check_text(content, name)
    elif suffix == ".json":
        check_json(json.loads(content), name)


def check_file(name, content):
    if Path(name).suffix.lower() in TEXT_SUFFIXES:
        check_content(str(name), content.decode("utf-8-sig"))


def review_output(path):
    if path.is_dir():
        files = (f for f in path.rglob("*") if f.is_file() and f.suffix.lower() in TEXT_SUFFIXES)
        return sum(review_output(file) for file in files)
    if path.suffix.lower() == ".zip":
        count = 0
        with zipfile.ZipFile(path) as archive:
            for member in archive.infolist():
                if Path(member.filename).suffix.lower() in TEXT_SUFFIXES:
                    check_file(member.filename, archive.read(member))
                    count += 1
        return count
    if path.suffix.lower() not in TEXT_SUFFIXES:
        raise ValueError(f"请指定标注文字文件、版本目录或回传 ZIP　{path}")
    check_file(path, path.read_bytes())
    return 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", type=Path, nargs="+", help="本次输出的文件、版本目录或回传 ZIP")
    args = parser.parse_args()
    try:
        for target in args.paths:
            checked = review_output(target)
            if not checked:
                raise ValueError(f"没有可检查的文字文件　{target}")
            print(f"已复查 {checked} 个文字文件　{target}")
    except (ValueError, OSError, zipfile.BadZipFile) as exc:
        parser.exit(1, str(exc) + "\n")
