# PCB 专家打分

用于 PCB 基准题的 Codex Skill。按题号生成单题或批量评分网页，支持 KiCad 板图对照、走线差异查看、分项打分、截图评述和续评。

## 安装

将本仓库克隆到 Codex 的个人技能目录。Windows PowerShell 示例

```powershell
git clone https://github.com/Hemistic/pcb-expert-grading.git "$env:USERPROFILE\.codex\skills\pcb-expert-grading"
```

如果已安装同名技能，请先备份本地预载页面和未交回的标注。日常阅卷需要 Python 3.10 或更高版本及现代浏览器。读取带试次核对 CSV 的原始离线包需要 Python 3.11 或更高版本。

## 使用

在 Codex 中指定题号，例如「用 `$pcb-expert-grading` 标注第 5、7、12 题」。技能会先追溯相关对话，核对最新有效答卷、本地评分器和复评记录。验证或返修证据不足时，逐题询问是否继续。

材料核准后，Codex 可按[并行快审与建议评分](SKILL.md#并行快审与建议评分)准备整数建议分和参考评语。点击“一键采用评分”或单项建议只填写空白分数。建议总分与机评总分的差值上限为整卷满分的 5%。

每条分项参考评语和整卷参考评语均为一段，至少 50 个汉字。专家核对板图后可选用参考句或自行填写，并说明给分依据和分差原因。

使用[在线评分台](SKILL.md#在线发卷与收卷)时，可通过 [CLI](scripts/pcb.py) 上传题包、查看认领进度、[推送返修建议](SKILL.md#在线返修)和下载回传 ZIP。每卷包含专家评述、原始标注和可用 Excel 打开的评分对照 CSV。

在“板上定位”点击位号，或在看板输入完整位号，可同时查看器件、关联网络的走线、过孔和对端焊盘。在“全部关联网络”中选一条网即可单独追线。试用时打开[通用 HTML 模板](assets/PCB专家打分模板.html)，点“试评示例”，定位 U1 后选择 IO3_N 查看断点。

如需直接手工阅卷，可在仓库根目录运行以下命令。将示例目录和题号换成本批实际值。

```powershell
python -B -X utf8 scripts/build.py --package "阅卷根目录" --tasks 5 7 12 --serve
```

保存时逐卷显示目标路径和文件清单，可单独确认或跳过。标注写入对应题目下的 `verifier/validation/专家标注/`，主观评述写入 `review/专家标注/`。阅卷期间请保持保存服务运行。

## 文件与维护

- [技能说明与生成参数](SKILL.md)
- [Harbor 目录、复评依据与交接规则](references/harbor.md)
- [通用 HTML 模板](assets/PCB专家打分模板.html)

本机生成的 `assets/PCB专家打分.html` 可能包含真实答卷、路径和本机保存凭据，请仅在本地使用。分享技能时运行 `python -B -X utf8 scripts/build.py --zip`，使用生成的通用分发包。正式发卷、收卷和复核联动另需配套的 `pcb-benchmark-authoring` 技能。
