"""PCB 专家评分台 CLI。上传到公共任务池，按认领人下载回传包。"""
import argparse
import base64
import hashlib
import re
import getpass
import io
import json
import os
import secrets
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from http.cookiejar import CookieJar
from pathlib import Path

SITE = "https://www.artinfact.site/pcb/"
SKILL = Path(os.getenv("PCB_SKILL", str(Path.home()/".codex/skills/pcb-expert-grading")))


# The Windows user key lives in CNG. Only the public key and signatures leave the provider.
CNG_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
$inputData = [Console]::ReadLine() | ConvertFrom-Json
$keyName = 'Artinfact.PCB.' + $inputData.account
$provider = [System.Security.Cryptography.CngProvider]::MicrosoftSoftwareKeyStorageProvider
if ([System.Security.Cryptography.CngKey]::Exists($keyName, $provider)) {
    $key = [System.Security.Cryptography.CngKey]::Open($keyName, $provider)
} elseif ($inputData.create) {
    $options = [System.Security.Cryptography.CngKeyCreationParameters]::new()
    $options.Provider = $provider
    $options.ExportPolicy = [System.Security.Cryptography.CngExportPolicies]::None
    $options.KeyUsage = [System.Security.Cryptography.CngKeyUsages]::Signing
    $key = [System.Security.Cryptography.CngKey]::Create(
        [System.Security.Cryptography.CngAlgorithm]::ECDsaP256, $keyName, $options)
} else {
    exit 0
}
try {
    if ($key.ExportPolicy -ne 0 -or $key.IsMachineKey) { throw 'Unexpected key policy' }
    $signer = [System.Security.Cryptography.ECDsaCng]::new($key)
    if ($inputData.message) {
        $bytes = [Convert]::FromBase64String($inputData.message)
        $result = $signer.SignData($bytes, [System.Security.Cryptography.HashAlgorithmName]::SHA256,
            [System.Security.Cryptography.DSASignatureFormat]::Rfc3279DerSequence)
    } else {
        $result = $signer.ExportSubjectPublicKeyInfo()
    }
    [Console]::Write([Convert]::ToBase64String($result))
} finally {
    if ($signer) { $signer.Dispose() }
    $key.Dispose()
}
"""


def windows_key(user, *, create=False, message=b""):
    if os.name != "nt":
        if create:
            raise ValueError("本机密钥需要 Windows 和 PowerShell 7")
        return ""
    shell = Path(os.environ["ProgramFiles"]) / "PowerShell/7/pwsh.exe"
    if not shell.is_file():
        if create:
            raise ValueError("需要 PowerShell 7 才能绑定本机密钥")
        return ""
    request = dict(account=hashlib.sha256(user.encode()).hexdigest(), create=create,
                   message=base64.b64encode(message).decode("ascii"))
    result = subprocess.run([str(shell), "-NoProfile", "-NonInteractive", "-Command", CNG_SCRIPT],
                            input=json.dumps(request)+"\n", capture_output=True, text=True,
                            encoding="utf8", timeout=30, creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise ValueError("当前 Windows 用户无法使用评分台密钥，请检查密钥提供程序。")
    return result.stdout.strip()


def sign_login(client, user, public, browser_code=""):
    if not public:
        raise ValueError("此账号在本机尚未绑定密钥，请先执行 device-bind")
    key_id = hashlib.sha256(base64.b64decode(public, validate=True)).hexdigest()
    nonce = client.request("device/challenge", {"device":key_id})["challenge"]
    if not re.fullmatch("[0-9a-f]{64}", nonce):
        raise ValueError("设备登录请求格式错误")
    message = f"PCB-login-v1\n{SITE}\n{key_id}\n{nonce}\n{browser_code}".encode("ascii")
    signature = windows_key(user, message=message)
    result = client.request("login", dict(device=key_id, challenge=nonce, signature=signature,
                                          browser=browser_code))
    if result.get("name") != user:
        raise ValueError("设备绑定的账号与请求不符")


def open_desk(user, code):
    if code and not re.fullmatch("[0-9a-f]{32}", code):
        raise ValueError("请从当前评分台登录页复制完整的配对码")
    if not code:
        verifier = secrets.token_hex(32)
        code = hashlib.sha256(verifier.encode("ascii")).hexdigest()[:32]
        launch = True
    else:
        launch = False
    sign_login(Client(), user, windows_key(user), code)
    if launch:
        # The fragment is removed by the page before redemption and never sent in a GET.
        os.startfile(SITE+"#device="+verifier)
        print("已为 "+user+" 打开评分台")
    else:
        print("已授权当前登录页，等待网页完成登录。")


class Client:
    def __init__(self, user=None, password=None):
        self.http = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))
        if user is not None:
            self.request("login", {"name": user, "password": password})

    def request(self, path, data=None, content_type="application/json"):
        if isinstance(data,dict):
            data=json.dumps(data,ensure_ascii=False).encode()
        req=urllib.request.Request(SITE+"api/"+path, data=data,
              headers={"X-PCB-Request":"1","Content-Type":content_type})
        try:
            with self.http.open(req,timeout=180) as response:
                if response.headers.get_content_type()=="application/zip":
                    return response.read()
                return json.load(response)
        except urllib.error.HTTPError as error:
            content=error.read()
            try:
                reason=json.loads(content)["error"]
            except (ValueError,KeyError):
                reason="请求失败，HTTP "+str(error.code)
            raise ValueError(reason) from None

    def upload(self, path, title, advice=None, *, allow_missing=False):
        if path.stat().st_size > 128*1024**2:
            raise ValueError("单题阅卷包过大，请按题分批")
        boundary=secrets.token_hex(24)
        form=io.BytesIO()
        if allow_missing:
            form.write(f'--{boundary}\r\nContent-Disposition: form-data; name="allowMissingAdvice"\r\n\r\n1\r\n'.encode())
        form.write(f'--{boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\n{title}\r\n'.encode())
        form.write(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="desk.zip"\r\nContent-Type: application/zip\r\n\r\n'.encode())
        form.write(path.read_bytes())
        if advice:
            form.write(f'\r\n--{boundary}\r\nContent-Disposition: form-data; name="advice"; filename="advice.json"\r\nContent-Type: application/json\r\n\r\n'.encode())
            form.write(json.dumps(advice,ensure_ascii=False).encode())
        form.write(f'\r\n--{boundary}--\r\n'.encode())
        if form.tell()>128*1024**2:
            raise ValueError("单题阅卷包过大，请按题分批")
        return self.request("tasks",form.getvalue(),"multipart/form-data; boundary="+boundary)


def skill():
    if not (SKILL/"scripts/portable.py").is_file():
        raise ValueError("请安装 pcb-expert-grading 或设置 PCB_SKILL 为技能目录")
    sys.path.insert(0,str(SKILL/"scripts"))
    import portable
    return portable


def prepare(args):
    tool=SKILL/"scripts/handoff.py"
    subprocess.run([sys.executable,"-B","-X","utf8",str(tool),"prepare","--task",str(args.task),
                    "--work",str(args.work),"--originals",str(args.originals),
                    "--output",str(args.desk),"--expected",*args.expected],check=True)


def page_advice(path, expected=None):
    """Extract the verified reference block, leaving local drafts and writer settings on disk."""
    raw = path.read_bytes()
    def block(name):
        tag = ('<script type="application/json" id="'+name+'">').encode()
        value = raw.partition(tag)[2].partition(b"</script>")[0]
        return json.loads(value) if value else None

    packet = block("reviewData") or {}
    ticket = packet.get("ticket") or (packet.get("index") or {}).get("digest")
    if expected and ticket != expected:
        return None
    cards = block("reviewAdvice")
    if not cards and expected:
        return None
    if not ticket or not isinstance(cards,list) or not cards:
        raise ValueError("请选择已合入分项建议和终评的单题评分 HTML")
    return {"ticket":ticket,"cards":cards}


def read_advice(path, expected=None):
    from language import check_json

    source = load_advice(path, expected)
    if source:
        check_json(source["cards"], str(path))
    return source


def load_advice(path, expected=None):
    """Read only the reference cards and the matching commission digest."""
    if path.suffix.lower() != ".json":
        return page_advice(path,expected)
    data = json.loads(path.read_bytes())
    if isinstance(data,list):
        # A separate quick-review result is tied to the adjacent source packet.
        packet = path.with_name("batch.bin")
        if not packet.is_file():
            if expected:
                return None
            raise ValueError("请将 review-advice.json 与同批的 batch.bin 放在同一目录")
        raw = packet.read_bytes()
        index = json.loads(raw).get("index") or {}
        ticket = index.get("digest")
        if expected and ticket != expected:
            return None
        stamp = path.parent / "quick/batch.sha256"
        if stamp.is_file() and stamp.read_text(encoding="ascii").strip() != hashlib.sha256(raw).hexdigest():
            raise ValueError("快审批次与 batch.bin 不一致，请核对评分参考")
        cards = data
    elif isinstance(data,dict):
        ticket = data.get("ticket")
        cards = data.get("cards")
    else:
        raise ValueError("无法识别评分参考 JSON")
    if expected and ticket != expected:
        return None
    if not isinstance(ticket,str) or not re.fullmatch("[0-9a-f]{64}",ticket) or not isinstance(cards,list) or not cards:
        raise ValueError("评分参考缺少题包摘要或分卷建议")
    return {"ticket":ticket,"cards":cards}


def upload_advice(args, ticket):
    if args.advice:
        source = read_advice(args.advice)
        if source["ticket"] != ticket:
            raise ValueError("评分参考与发卷材料不符，请核对版本")
        return source
    folder = args.desk.resolve().parent
    sources = (folder/"review-advice.json", folder/"local-grader/assets/PCB专家打分.html",
               SKILL/"assets/PCB专家打分.html")
    for path in sources:
        if path.is_file():
            source = read_advice(path,ticket)
            if source:
                return source
    return None


def check_cards(packet, expected, total):
    """Match each reference to the board and machine score used by the online desk."""
    root, = packet["roots"]
    hashes = {entry[0]: entry[3] for entry in packet["files"]}
    trials = {path.split("/")[1] for path in hashes
              if re.fullmatch(r"答卷/[^/]+/answer\.kicad_pcb", path)}
    cards = packet["advice"]
    if not total or len(cards) != total or len(trials) != total or {c["trial"] for c in cards} != trials:
        raise ValueError("评分参考份数或试次与答卷不符")
    originals = {c["trial"]: c for c in expected["cards"]} if expected else {}
    if expected and (len(expected["cards"]) != total or set(originals) != trials):
        raise ValueError("本地评分参考与线上试次不符")
    notes = 0
    for card in cards:
        trial = card["trial"]
        board = hashes[f"答卷/{trial}/answer.kicad_pcb"]
        score = hashes[f"{root}verifier/validation/机评/{trial}/score.json"]
        if card["root"] != root or card["board"] != board or card["score"] != score:
            raise ValueError(trial+" 的板图或机评版本不符")
        items = card["items"]
        if type(card["total"]) is not int or card["total"] < 0:
            raise ValueError(trial+" 缺少有效的建议总分")
        if not items or not card["overall"].strip() or not card["evidence"].strip():
            raise ValueError(trial+" 缺少分项、终评或核查依据")
        if not all(item["note"].strip() and type(item["score"]) is int for item in items.values()):
            raise ValueError(trial+" 缺少分项评语或建议分")
        for key,text in [("总评",card["overall"])]+[(k,v["note"]) for k,v in items.items()]:
            if len(re.findall(r"[㐀-䶿一-鿿]",text))<50:
                raise ValueError(f"{trial} 的 {key} 参考评语不足 50 个汉字")
        if expected:
            original = originals[trial]
            fields = ("board", "score", "root", "total", "evidence")
            local_items = {key: {"score": row["score"], "note": row["note"].strip()}
                           for key, row in original["items"].items()}
            if (any(card[key] != original[key] for key in fields)
                    or card.get("override", "") != (original.get("override") or "")
                    or card["overall"] != original["overall"].strip() or items != local_items):
                raise ValueError(trial+" 的线上评分参考与本地内容不一致")
        notes += len(items)
    return notes


def verify_publication(client, result, expected=None, allow_missing=False):
    batch = result["id"]
    try:
        packet = client.request("tasks/"+batch+"/materials")
        if packet["batchId"] != batch or packet["ticket"] != result["ticket"]:
            raise ValueError("线上阅卷材料与发卷回执不一致")
        if expected and expected["ticket"] != packet["ticket"]:
            raise ValueError("线上阅卷材料与本地评分参考不一致")
        count = len(packet["advice"])
        if allow_missing and not expected and packet["advice"] == []:
            return dict(result, advice=0, advice_status="pending")
        notes = check_cards(packet, expected, result["total"])
        return dict(result, advice=count, advice_status="verified", item_notes=notes, overall_notes=count)
    except (ValueError, OSError, KeyError, TypeError, IndexError, AttributeError) as exc:
        raise ValueError(f"任务 {batch} 已保存，评分参考回读失败。{exc}") from exc


def upload(client,args):
    path=args.desk.resolve(strict=True)
    # The CLI only sends the commission's allowlisted material. Prior grades stay local.
    if path.is_file() and path.suffix.lower()==".zip":
        with zipfile.ZipFile(path) as z:
            names=[name for name in z.namelist() if not name.endswith("/")]
            pages=[name for name in names if name.endswith("_专家评分.html")]
            offline=len(pages)==1 and all(n==pages[0] or Path(n).name=="使用说明.txt" for n in names)
        if offline or not (SKILL/"scripts/portable.py").is_file():
            source = read_advice(args.advice) if args.advice else None
            result = client.upload(path, args.title, source, allow_missing=args.allow_missing_advice)
            return verify_publication(client, result, source, args.allow_missing_advice)
    portable=skill()
    with tempfile.TemporaryDirectory(prefix="pcb-publish-") as tmp:
        stage=portable.working_path(Path(tmp))
        pkg=portable.load_source(path,stage)
        desk,root,session,ticket=portable.clean_copy(pkg,stage/"desk")
        print("题号",session["task_id"],"试次","、".join(session["available"]))
        target=stage/"desk.zip"
        with zipfile.ZipFile(target,"w",zipfile.ZIP_DEFLATED) as archive:
            for name in sorted(desk.files):
                archive.write(desk.source/name,name)
        source = upload_advice(args,ticket)
        result = client.upload(target, args.title, source, allow_missing=args.allow_missing_advice)
        if ticket!=result["ticket"]:
            raise ValueError("服务器回执与本地清单不一致，请核对")
        return verify_publication(client, result, source, args.allow_missing_advice)


def pull(client,args):
    name = args.reviewer
    if not name:
        task = next((t for t in client.request("tasks") if t["id"] == args.batch), None)
        if not task or not task["manage"]:
            raise ValueError("任务不存在或没有收卷权限")
        submitted = [r["name"] for r in task["reviewers"] if r["done"]]
        if task["claimant"]:
            name = task["claimant"]
        elif len(submitted)==1:
            name = submitted[0]
        elif not submitted:
            raise ValueError("本题还没有已提交的评分")
        else:
            raise ValueError("请在任务 ID 后指定历史提交人："+"、".join(submitted))
    reviewer=urllib.parse.quote(name,safe="")
    print("收卷账号", name)
    content=client.request("tasks/"+args.batch+"/results/"+reviewer)
    with zipfile.ZipFile(io.BytesIO(content)) as archive:
        if archive.testzip() or "回传清单.json" not in archive.namelist():
            raise ValueError("回传包校验失败")
        if (SKILL / "scripts/portable.py").is_file():
            tool = skill()
            plan = tool.return_index(archive)
            if tool.needs_return_upgrade(archive, plan):
                converted = io.BytesIO()
                with zipfile.ZipFile(converted, "w", zipfile.ZIP_DEFLATED) as target:
                    papers = ((t, tool.return_payload(archive, plan, t)) for t in plan["trials"])
                    tool.write_return(target, plan["batch"], papers)
                content = converted.getvalue()
            else:
                for trial in plan["trials"]:
                    tool.return_payload(archive, plan, trial)
    args.out.mkdir(parents=True,exist_ok=True)
    output=args.out/(args.batch+"_"+reviewer+"_"+secrets.token_hex(4)+"_回传.zip")
    with output.open("xb") as f:
        f.write(content)
    print("已保存",output.resolve())
    if args.source:
        tool=skill()
        tool.receive(output.resolve(),args.out.resolve(),args.source.resolve(strict=True))


def unique_fields(pairs):
    data = {}
    for key,value in pairs:
        if key in data:
            raise ValueError("返修文件含重复字段 "+key)
        data[key] = value
    return data


def rework(client,args):
    base = "tasks/"+args.batch
    route = base+"/rework"
    if args.action=="rework-status":
        return client.request(route)
    if args.action=="rework-template":
        data = client.request(route+"/template")
        with args.out.open("x",encoding="utf-8") as output:
            json.dump(data,output,ensure_ascii=False,indent=2)
            output.write("\n")
        return dict(path=str(args.out.resolve()),reviewer=data["reviewer"],
                    revision=data["revision"],trials=len(data["papers"]))
    data = json.loads(args.file.read_text(encoding="utf-8-sig"),object_pairs_hook=unique_fields)
    if not isinstance(data,dict) or data.get("batch")!=args.batch or data.get("format")!="pcb-rework/1":
        raise ValueError("请使用当前任务的 pcb-rework/1 模板")
    from language import check_text

    expected = []
    try:
        for paper in data["papers"]:
            items = {k:v.strip() for k,v in paper["items"].items() if v.strip()}
            overall,acceptance = paper["overall"].strip(),paper["acceptance"].strip()
            if acceptance:
                check_text("工程验收" + acceptance, paper["trial"] + " · 工程验收")
            for field, text in [*items.items(), ("总评", overall)]:
                check_text(text, paper["trial"] + " · " + field)
            if items or overall or acceptance:
                expected.append(dict(paper,items=items,overall=overall,acceptance=acceptance))
    except (KeyError,AttributeError,TypeError) as exc:
        raise ValueError("返修模板的分卷字段无效") from exc
    if args.close and expected:
        raise ValueError("模板中还有返修建议，请先核对待返修答卷")
    if not args.close and not expected:
        raise ValueError("请在模板中填写返修建议")
    receipt = client.request(route+("?close=1" if args.close else ""),data)
    state = client.request(route)
    packet = client.request(base+"/materials")
    if (any(state[key]!=data[key] for key in ("batch","ticket","claimRevision","reviewer","format"))
            or receipt["revision"]!=state["revision"] or state["papers"]!=expected
            or packet["claim"]["rework"]!=state):
        raise ValueError("返修回读不一致，请运行 rework-status 核对当前版本")
    count = sum(len(p["items"])+bool(p["overall"])+bool(p["acceptance"]) for p in expected)
    return dict(batch=args.batch,reviewer=state["reviewer"],revision=state["revision"],
                papers=len(expected),notes=count,returned=len(state["returned"]),verified=True)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--user",default=os.getenv("PCB_USER","admin"),help="账号，默认 admin")
    parser.add_argument("--password",action="store_true",help="本次使用账号密码登录")
    commands=parser.add_subparsers(dest="action",required=True)
    commands.add_parser("device-bind",help="首次使用账号密码绑定本机 Windows 用户密钥")
    commands.add_parser("device-revoke",help="解除该账号的设备绑定并退出其他会话")
    browser=commands.add_parser("open",help="用本机密钥打开评分台或授权当前浏览器登录页")
    browser.add_argument("--code",help="仅使用自己刚打开的评分台登录页显示的配对码")
    commands.add_parser("list",help="查看可访问的任务和提交进度")
    commands.add_parser("users",help="列出账号")
    create=commands.add_parser("create",help="管理员新建账号")
    create.add_argument("name")
    create.add_argument("--role",choices=["publisher","expert"],default="expert")
    template=commands.add_parser("rework-template",help="按当前专家已提交的版本生成返修模板")
    template.add_argument("batch")
    template.add_argument("--out",type=Path,required=True,help="新建 UTF-8 JSON 文件")
    feedback=commands.add_parser("rework",help="推送整题返修建议并回读核对")
    feedback.add_argument("batch")
    feedback.add_argument("file",type=Path,help="填写后的 pcb-rework/1 模板")
    feedback.add_argument("--close",action="store_true",help="复核通过后用最新空模板结束返修")
    commands.add_parser("rework-status",help="查看返修意见和已重交的卷名").add_argument("batch")
    reference=commands.add_parser("advice",help="给已有任务补充或更新评分参考")
    reference.add_argument("batch")
    reference.add_argument("page",type=Path,help="含参考评语的单题评分 HTML 或同批 review-advice.json")
    for action in ("upload","publish"):
        p=commands.add_parser(action,help="上传单题阅卷目录或 ZIP" if action=="upload" else "从出题工作区生成委托并发卷")
        p.add_argument("desk",type=Path,help="阅卷目录或 ZIP。publish 使用新的包外阅卷目录")
        p.add_argument("--to",nargs="+",help=argparse.SUPPRESS)
        p.add_argument("--title",default="")
        p.add_argument("--advice",type=Path,help="含参考评语的单题评分 HTML 或同批 review-advice.json")
        p.add_argument("--allow-missing-advice",action="store_true",help="明确允许缺少评分参考时先发卷")
        if action=="publish":
            for field in ("task","work","originals"):
                p.add_argument("--"+field,type=Path,required=True)
            p.add_argument("--expected",nargs="+",required=True)
    download=commands.add_parser("pull",help="按专家下载回传 ZIP，可同时核对并提取")
    download.add_argument("batch")
    download.add_argument("reviewer",nargs="?",help="默认回收当前认领人的评分，也可指定历史提交人")
    download.add_argument("--out",type=Path,required=True)
    download.add_argument("--source",type=Path,help="发卷时保留的原始阅卷目录或 ZIP")
    args=parser.parse_args()
    if hasattr(args,"batch") and (len(args.batch)!=24 or any(c not in "0123456789abcdef" for c in args.batch)):
        parser.error("请从 list 复制任务 id")
    if args.action=="open":
        return open_desk(args.user,args.code)
    client=Client()
    password=os.getenv("PCB_PASSWORD")
    if args.action=="device-bind":
        password=password or getpass.getpass("首次绑定，请输入评分台密码：")
        public=windows_key(args.user,create=True)
        client.request("login",dict(name=args.user,password=password,bindKey=public))
    elif args.password or password:
        client.request("login",dict(name=args.user,password=password or getpass.getpass("评分台密码：")))
    else:
        public=windows_key(args.user)
        if public:
            sign_login(client,args.user,public)
        elif sys.stdin.isatty():
            client.request("login",dict(name=args.user,password=getpass.getpass("评分台密码：")))
        else:
            raise ValueError("当前账号尚无本机密钥，请先在终端运行 device-bind")
    try:
        if args.action=="device-bind":
            print("已绑定本机密钥："+args.user)
            return
        if args.action=="device-revoke":
            client.request("device/revoke",{})
            print("已解除设备绑定："+args.user)
            return
        if args.action=="create":
            result=client.request("users",{"name":args.name,"role":args.role,"password":getpass.getpass("新账号密码（至少 12 位）：")})
        elif args.action in ("rework-template","rework","rework-status"):
            result=rework(client,args)
        elif args.action=="advice":
            source = read_advice(args.page)
            receipt = client.request("tasks/"+args.batch+"/advice",source)
            if receipt["id"] != args.batch:
                raise ValueError("评分参考回执与指定的任务不符")
            result = verify_publication(client, receipt, source)
        elif args.action in ("upload","publish"):
            if args.to:
                print("已改为全员认领，旧参数 --to 不再限制可见范围。", file=sys.stderr)
            if args.action=="publish":
                prepare(args)
            result=upload(client,args)
            print("评分入口",SITE+"desk/"+result["id"])
            if result["advice_status"] == "pending":
                print("评分参考待补齐。补录命令 pcb.py advice "+result["id"]+" review-advice.json",file=sys.stderr)
        elif args.action=="pull":
            return pull(client,args)
        else:
            result=client.request("tasks" if args.action=="list" else "users")
        print(json.dumps(result,ensure_ascii=False,indent=2))
    finally:
        client.request("logout",{})


if __name__=="__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError, zipfile.BadZipFile) as exc:
        sys.exit(str(exc))
