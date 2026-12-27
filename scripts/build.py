"""Build the offline grader and package just this skill's distributable files."""
import argparse
import json
from pathlib import Path
import re
import zipfile
from grade import ADVICE_TAG, DATA_TAG, PAGE, serve, split_page, staging_directory
from language import check_json
from preload import prepare_batch
from quick_review import collect

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "assets" / "src"
TEMPLATE = ROOT / "assets" / "PCB专家打分模板.html"
SHELL = SOURCE / "index.html"
CSS = SOURCE / "style.css"
TOOLS = (
    "SKILL.md",
    "agents/openai.yaml",
    "references/harbor.md",
    "启动专家打分.cmd",
    "1_生成外发包.cmd",
    "2_提取回传包.cmd",
    "scripts/portable.py",
    "scripts/pcb.py",
    "scripts/grade.py",
    "scripts/language.py",
    "scripts/annotations.py",
    "scripts/empty_submissions.py",
    "scripts/handoff.py",
    "scripts/build.py",
    "scripts/preload.py",
    "scripts/materials.py",
    "scripts/quick_review.py",
)


def compile_page():
    html = SHELL.read_text(encoding="utf-8")
    link = '<link rel="stylesheet" href="style.css">'
    names = re.findall(r'^<script src="([a-zA-Z0-9_-]+\.js)"></script>$', html, re.MULTILINE)
    tags = "\n".join(f'<script src="{name}"></script>' for name in names)
    if html.count(link) != 1 or not names or html.count(tags) != 1 or len(set(names)) != len(names):
        raise ValueError("源页面应引用 style.css，并将各 JS 文件按加载顺序连续列出，每行一项。")
    sources = [SOURCE / name for name in names]
    strict = '"use strict";\n'
    parts = [strict]
    for file in sources:
        code = file.read_text(encoding="utf-8")
        if "</script" in code.lower():
            raise ValueError(f"{file.name} 包含可截断内联脚本的结束标签。")
        parts.append(code.removeprefix(strict))
        if not code.endswith("\n"):
            parts.append("\n")
    css = CSS.read_text(encoding="utf-8")
    html = html.replace("style-src 'self' 'unsafe-inline'", "style-src 'unsafe-inline'")
    html = html.replace("script-src 'self'", "script-src 'unsafe-inline'")
    html = html.replace(link, "<style>\n" + css + "</style>")
    html = html.replace(tags, "<script>\n" + "".join(parts) + "</script>")
    return html.replace("\n", "\r\n").encode("utf-8"), [SHELL, CSS, *sources]


def package(sources, template):
    target = ROOT.parent / "pcb-expert-grading.zip"
    files = [ROOT / name for name in TOOLS] + [PAGE, TEMPLATE, *sources]
    with staging_directory(target.parent) as temp:
        staged = temp / target.name
        with zipfile.ZipFile(staged, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for path in files:
                if path.is_symlink() or not path.resolve().is_relative_to(ROOT):
                    raise ValueError(f"打包路径超出 Skill 目录 {path}")
                name = "pcb-expert-grading/" + path.relative_to(ROOT).as_posix()
                if path in (PAGE, TEMPLATE):
                    archive.writestr(name, template)
                else:
                    archive.write(path, name)
        with zipfile.ZipFile(staged) as archive:
            if archive.testzip() is not None:
                raise ValueError("压缩包回读失败")
        staged.replace(target)
    print(target)


def update(path, content, check_only):
    if path.exists() and path.read_bytes() == content:
        return
    if check_only:
        raise ValueError(f"{path.name} 与源码不一致，请运行 scripts/build.py")
    with staging_directory(path.parent) as temp:
        staged = temp / path.name
        staged.write_bytes(content)
        if staged.read_bytes() != content:
            raise ValueError("评分页回读不一致")
        staged.replace(path)


def main():
    parser = argparse.ArgumentParser(description="从内置模板生成并启动单题或批量 PCB 专家打分页")
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--check", action="store_true", help="检查内置模板、单文件网页和源码是否一致")
    action.add_argument("--zip", action="store_true", help="生成可分享的 pcb-expert-grading.zip")
    action.add_argument("--package", type=Path, help="要预载的未压缩阅卷目录")
    action.add_argument("--clear", action="store_true", help="清除本机网页中的预载材料，恢复通用入口")
    parser.add_argument("--tasks", nargs="+", help="按顺序预载指定的题号，例如 5 7 12 或 T5 T7 T12")
    parser.add_argument("--materials", type=Path, help="已核准的同版历史网页，或含 HTML 和试次核对 CSV 的目录")
    parser.add_argument("--evidence", nargs="+", type=Path, default=[], help="本批评分器、候选或复评回执文件，逐个校验内容变化")
    parser.add_argument("--advice", type=Path, help="将本批快审目录的分项建议、终评和核查依据写入已预载的网页")
    parser.add_argument("--serve", action="store_true", help="生成后直接启动本批保存服务")
    parser.add_argument("--no-browser", action="store_true", help="与 --serve 同用，交由代理打开网页")
    args = parser.parse_args()
    if args.advice and (args.clear or args.check):
        parser.error("--advice 不能同时清空或仅检查网页")
    if (args.tasks or args.materials or args.evidence or args.serve) and not args.package:
        parser.error("--tasks、--materials、--evidence 和 --serve 需与 --package 一起使用")
    if args.no_browser and not args.serve:
        parser.error("--no-browser 需与 --serve 一起使用")

    if args.package and TEMPLATE.is_file():
        template = TEMPLATE.read_bytes()
        if template.count(DATA_TAG + b"</script>") != 1 or template.count(b"connect-src 'none'") != 1:
            parser.error("内置模板已改变，请运行 scripts/build.py 重建")
    else:
        template, sources = compile_page()
        update(TEMPLATE, template, args.check)

    existing = PAGE.read_bytes() if PAGE.exists() else b""
    shell, previous = split_page(existing)
    shell, previous_advice = split_page(shell, ADVICE_TAG)
    if args.package:
        data, batch, writer = prepare_batch(args.package, args.tasks, args.materials, previous, args.evidence)
    else:
        data = b"" if args.clear else previous
        writer = json.loads(data).get("writer") if data else None
    if data:
        if not writer:
            parser.error("请用 --package 重新绑定实际阅卷目录")
        origin = "http://127.0.0.1:" + str(int(writer["port"]))
        shell_target = template.replace(b"connect-src 'none'", b"connect-src " + origin.encode(), 1)
    else:
        shell_target = template
    advice = previous_advice if data and data == previous else b""
    if args.advice:
        advice = collect(data, args.advice)
    if advice:
        check_json(json.loads(advice), "预载评语")
    if data != previous or advice != previous_advice or shell != shell_target or not existing:
        page = shell_target.replace(ADVICE_TAG, ADVICE_TAG + advice, 1)
        update(PAGE, page.replace(DATA_TAG, DATA_TAG + data, 1), args.check)
    print("评分页", PAGE, flush=True)
    if args.zip:
        package(sources, template)
    if args.serve:
        del existing, previous, data
        serve(batch, writer, args.no_browser)


if __name__ == "__main__":
    main()
