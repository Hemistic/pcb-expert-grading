"use strict";
const mdText=x=>String(x??"").replace(/\\/g,"\\\\").replace(/[<>\[\]*`|_#]/g,c=>"\\"+c).replace(/\r?\n/g,"<br>");
// A blank paper or a partial draft carries no new expert verdict.
function expertAcceptance(p,summary) {
  if(p.blank || !summary.complete || !summary.count) return "";
  if(p.record.passed===false) throw Error(p.name+" 的历史验收记录须复核，请在整卷评语下方确认后另存新版。");
  return "合格";
}

function report(task,external,papers=reportPapers(task)) {
  papers.forEach(checkPaperLanguage);
  const images=[];
  const out=["# "+mdText(task.title)+" · 人工评分报告","",mdText([task.id,task.version&&"v"+task.version,new Date().toLocaleString("zh-CN")].filter(Boolean).join(" · ")),"",
    "| 答卷 | 原分 | 人工分 | 满分 | 分差 | 已评 |","|---|---:|---:|---:|---:|---:|"];
  for(const p of papers) {
    const s=stats(p);
    out.push(`| ${mdText(p.name)} | ${fmt(p.original)} | ${s.complete?fmt(s.total):"待评"} | ${fmt(s.max)} | ${s.complete&&p.original!==null?fmt(s.total-p.original):"—"} | ${s.count}/${rules(p).length} |`);
  }
  for(const p of papers) {
    const s=stats(p);
    out.push("","## "+mdText(p.name),"");
    if(p.mismatch) out.push("PCB 指纹与评分记录不同，需复核。","");
    for(const [i,b] of p.boards.entries()) out.push(mdText(b.path)+"　SHA-256　"+p.hashes[i],"");
    out.push("| 评分项 | 满分 | 原分 | 人工分 | 评语 |","|---|---:|---:|---:|---|");
    rules(p).forEach((r,i)=>{
      const item=p.record.items[i];
      out.push(`| ${mdText(r.title)} | ${fmt(r.limit)} | ${fmt(r.original)} | ${item.value?fmt(num(item.value)):"待评"} | ${mdText(item.note)} |`);
    });
    out.push("","已评小计 "+fmt(s.partial)+" / "+fmt(s.max)+"　最终分 "+(s.complete?fmt(s.total):"待评")+(s.adjusted===null?"":"（指定最终分 "+s.adjusted+"）"),"");
    const acceptance=expertAcceptance(p,s);
    if(acceptance) out.push("专家工程验收　"+acceptance,"");
    if(p.record.overall) out.push("整卷评语　"+mdText(p.record.overall),"");
    rules(p).forEach((r,i)=>{
      const item=p.record.items[i];
      if(!item.photos.length) return;
      out.push("### "+mdText(r.title),"");
      for(const pic of item.photos) {
        const path="images/board-"+String(images.length+1).padStart(3,"0")+".png";
        images.push([path,pic.src]);
        out.push("!["+mdText(pic.caption||r.title)+"]("+(external?path:pic.src)+")","",mdText(pic.source),"");
        if(pic.caption) out.push(mdText(pic.caption),"");
      }
    });
  }
  return {text:checkedText(out.join("\n"),"评分报告"),images};
}
// Excel uses the UTF-8 signature to detect the encoding when opening a CSV directly.
function csvText(rows) {
  function cell(value) {
    let text=String(value??"");
    if(typeof value==="string"&&/^\s*[=+\-@]/.test(text)) text="'"+text;
    return '"'+text.replaceAll('"','""')+'"';
  }
  return "\ufeff"+rows.map(row=>row.map(cell).join(",")).join("\r\n");
}
function csv() {
  const data=[["题目","版本","答卷","原分","人工分","满分","人工减原分","已评项","共计项","整卷评语","专家工程验收"]];
  for(const p of reportPapers()) {
    checkComment(p.record.overall,p.name+" · 整卷评语");
    const s=stats(p);
    data.push([task.title,task.version,p.name,p.original,s.total===null?"待评":fmt(s.total),s.max,s.complete&&p.original!==null?+fmt(s.total-p.original):null,s.count,rules(p).length,p.record.overall,expertAcceptance(p,s)]);
  }
  return checkedText(csvText(data),"成绩汇总");
}
function snapshot(task,papers=activePapers(task)) {
  const data={format:"pcb-review/1",task:{key:task.key,id:task.id,title:task.title,version:task.version,root:task.root,scoring:task.scorer},savedAt:new Date().toISOString(),
    candidate:task.session?.candidate,expected:task.session?.expected,
    papers:papers.map(p=>{
      const summary=stats(p);
      const record=expertAcceptance(p,summary) ? {...p.record,passed:true} : p.record;
      return {
        name:p.name,fingerprint:p.fingerprint,model:p.run.model,trial:p.run.trial_id||p.name,job:p.run.job,
        board_sha256:p.expected||(p.hashes.length===1?p.hashes[0]:null),score_sha256:p.scoreHash,at_label:labelTime(p,task),
        boards:p.boards.map((b,i)=>({path:b.path,sha256:p.hashes[i]})),
        original:p.original,reward:p.reward,summary,
        criteria:rules(p).map(({id,title,rule,limit,original})=>({id,title,rule,limit,original})),record
      };
    })};
  data.papers.forEach(checkPaperLanguage);
  return data;
}
function validateRecord(p,record) {
  const check=(v,limit)=>typeof v==="string" && (v==="" || (num(v)!==null&&+v>=0&&+v<=limit));
  const rows=record.custom||p.rows;
  if(!Array.isArray(rows)||!rows.length||!Array.isArray(record.items)||record.items.length!==rows.length) return false;
  if(record.custom && !rows.every(r=>typeof r.title==="string" && Number.isFinite(r.limit)&&r.limit>0 && (r.original===null||Number.isFinite(r.original)))) return false;
  if(typeof record.overall!=="string"||!check(record.adjusted,sum(rows.map(r=>r.limit)))) return false;
  return record.items.every((a,i)=>check(a.value,rows[i].limit)&&typeof a.note==="string"&&Array.isArray(a.photos)&&a.photos.every(pic=>
    typeof pic.caption==="string"&&typeof pic.source==="string"&&typeof pic.src==="string"&&/^data:image\/png;base64,[a-zA-Z0-9+/]+=*$/.test(pic.src)));
}
async function restore(file) {
  const data=JSON.parse(await file.text());
  if(data.format!=="pcb-review/1"||data.task?.key!==task.key || !Array.isArray(data.papers)) throw Error("记录与当前题目或版本不符，请先打开导出时的题包。");
  const pairs=[];
  for(const obj of data.papers) {
    const p=task.papers.find(candidate=>candidate.fingerprint===obj.fingerprint);
    if(!p) continue;
    if(!validateRecord(p,obj.record)) throw Error("评分记录存在越界分数或无效字段。");
    pairs.push([p,obj.record]);
  }
  if(!pairs.length) throw Error("没有找到相同的答卷，请先导入对应版本的答卷材料。");
  dialog("恢复评分记录",`<div class="stack"><p>匹配 ${pairs.length} / ${data.papers.length} 份答卷。恢复将替换这些答卷的当前分数、评语和附图。</p><p class="muted">${pairs.map(([p])=>escapeHTML(p.name)).join("、")}</p><button class="primary" id="confirmRestore">恢复匹配的答卷</button></div>`);
  $("confirmRestore").onclick=()=>{
    for(const [p,r] of pairs) {p.record=r;save(p)}
    closeDialog();choosePaper(pairs[0][0]);tell("已恢复 "+pairs.length+" 份评分记录");
  };
}
$("backup").onchange=e=>{if(e.target.files[0]) restore(e.target.files[0]).catch(problem)};
$("exports").onclick=()=>{
  const papers=reportPapers();
  if(!papers.length) {tab="all";paintSheet();tell("请先勾选要导出的答卷");return}
  const invalid=activePapers().find(p=>stats(p).invalid);
  if(invalid) {choosePaper(invalid);tell("请先修正越界分数");return}
  const name=task.title.slice(0,65)+(task.version?"_v"+task.version:"")+"_人工评分";
  const complete=papers.filter(p=>stats(p).complete).length;
  choices("保存与导出",[
    ["file","导出 Markdown","一份 .md 文件，内嵌各卷分项、评语和截图",()=>download(name+".md",new Blob([report(task,false).text],{type:"text/markdown;charset=utf-8"}))],
    ["zip",portableTask(task)?"报告与图片 ZIP（仅供自存）":"Markdown 与图片 ZIP","包含报告和独立 PNG，解压后可用相对路径查看",()=>{
      const {text,images}=report(task,true);
      const files=[["report.md",encoder.encode(text)]];
      for(const [path,src] of images) files.push([path,Uint8Array.from(atob(src.split(",")[1]),c=>c.charCodeAt(0))]);
      download(name+".zip",makeZip(files));
    }],
    ["table","成绩汇总 CSV","每卷一行，含原分、人工分、分差与整卷评语",()=>download(name+".csv",new Blob([csv()],{type:"text/csv;charset=utf-8"}))],
    ["download","完整评分 JSON","备份本题所有答卷的分项、意见和附图，供续评使用",()=>download(name+".json",new Blob([JSON.stringify(snapshot(task),null,2)],{type:"application/json"}))],
    ["upload","恢复评分 JSON","先打开同一题包和答卷，再恢复评分记录",()=>{$("backup").value="";$("backup").click()}]
  ],`<small>当前题目 · ${escapeHTML(task.title)}<br>报告和 CSV 已选 ${papers.length} / ${activePapers().length} 份，可在「成绩汇总」调整。已评完 ${complete} 份，其余标为待评。</small>`);
};


