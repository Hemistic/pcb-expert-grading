"use strict";
// Stored papers are matched to the actual trial and board. Never restore by display order.
function boardHash(value) {
  if(Array.isArray(value)&&value.length===1) value=value[0];
  return typeof value==="string" && /^[0-9a-f]{64}$/i.test(value)?value.toLowerCase():null;
}
function sameLegacyPaper(p,obj) {
  if(!p.hashes.length || !Array.isArray(obj.hashes) || obj.hashes.length!==p.hashes.length) return false;
  if(obj.name!==p.name || !p.hashes.every((h,i)=>h===obj.hashes[i]) || p.run.model && p.run.model!==obj.model) return false;
  return obj.criteria?.length===p.rows.length && p.rows.every((row,i)=>{
    const old=obj.criteria[i];
    return row.id===old.id && row.limit===old.limit && row.original===old.original;
  });
}
async function recoverPackage(t) {
  const files=t.files.filter(f=>/^verifier\/validation\/专家标注\/(?:[^/]+_原始标注\.json|[0-9]{17}-[a-f0-9]{8}\/原始标注\.json)$/.test(f.path));
  const sources=[];
  for(const f of files) {
    const data=await readJSON(f,t.errors);
    const current=data.format==="pcb-review/1";
    const record=current?data.task:(data.tasks?.length===1?data.tasks[0]:data);
    const papers=current?data.papers:record.papers;
    if(!Array.isArray(papers) || !record) continue;
    if(current && record.key!==t.key) continue;
    if(!current && String(record.version)!==t.version &&
       !(record.version===t.answerVersion && record.scoring===t.scorer)) continue;
    sources.push({papers,current,scoring:record.scoring,time:data.savedAt||"",name:last(parent(f.path).slice(0,-1))});
  }
  sources.sort((a,b)=>b.time.localeCompare(a.time));
  for(const p of t.papers) {
    if(p.mismatch) continue;
    for(const src of sources) {
      const obj=src.papers.find(o=>src.current?o.fingerprint===p.fingerprint:sameLegacyPaper(p,o));
      if(!obj?.record||!validateRecord(p,obj.record)) continue;
      if(p.local && (p.record.editedAt||"")>=src.time) break;
      p.record=obj.record;
      if(!src.current && obj.original!=null) {
        p.record.history={version:src.scoring||t.scorer||"",score:obj.original,
          points:Object.fromEntries(obj.criteria.map(row=>[row.id,row.original]))};
      }
      p.fromPackage=src.time||src.name;
      break;
    }
  }
}

function explainRow(row) {
  const raw=row.raw||{};
  const reason=raw.review?.reason||raw.reason||raw.comment||raw.deduction_reason;
  const parts=[];
  if(row.original!==null) parts.push("获得 "+row.original+" / "+row.limit+" 分，距满分 "+fmt(row.limit-row.original)+" 分");
  if(row.method) parts.push("测量方法　"+row.method);
  if(reason) parts.push("判定说明　"+reason);
  const fields=[];
  function walk(data,key,depth) {
    if(fields.length>=120 || depth>7) return;
    if(data!==null && typeof data==="object") {
      for(const [name,child] of Object.entries(data)) {
        if(fields.length>=120) break;
        if(!depth && /^(?:id|name|title|max|maximum|criterion|criterion_text|expert_text|expert_original|measurement_method|points|score)$/.test(name)) continue;
        walk(child,key?key+" / "+name:name,depth+1);
      }
    } else if(data!==null) {
      const label=data===true?"是":data===false?"否":String(data);
      fields.push("<tr><td>"+escapeHTML(key)+"</td><td>"+escapeHTML(label)+"</td></tr>");
    }
  }
  walk(raw.evidence??raw.stage??raw,"",0);
  return parts.map(s=>"<p>"+escapeHTML(s)+"</p>").join("")+
    (fields.length?"<table>"+fields.join("")+"</table>":"")+
    "<details><summary>完整原始数据</summary><pre>"+escapeHTML(JSON.stringify(raw,null,2))+"</pre></details>";
}

function accepted(data) {
  const flags=[data.engineering_pass,data.release_pass,data.passed,data.full_acceptance,
    data.engineering_release_ok,data.full_board?.accepted,data.evidence?.all_requirements_pass]
    .filter(v=>typeof v==="boolean");
  return flags.length && flags.every(v=>v===flags[0])?flags[0]:null;
}
function labelTime(p,task) {
  if(p.record.history) return p.record.history;
  if(p.original===null) return null;
  const version=p.run.scorer_version||p.data.scorer_version||p.data.verifier_version||p.data.scoring_version||task.scorer||"";
  const hash=p.run.scorer_sha256||p.data.scorer_sha256;
  const points=p.rows.every(r=>r.original!==null)?Object.fromEntries(p.rows.map(r=>[r.id,r.original])):undefined;
  return {version,score:p.original,passed:accepted(p.data),points,scorer_sha256:hash};
}
function comparison(task,selected) {
  const items=task.template.length?task.template:task.papers[0].rows;
  const rows=[["试次","模型",...items.map(r=>r.id+" "+r.title+" / "+r.limit),"总分","工程通过",
    "标注时评分版","标注时机评","专家分","人工减机评","分差说明"]];
  function add(name,model,details,total,data,old={},human=null,note="") {
    const points=items.map(item=>details.find(row=>row.id===item.id)?.original);
    const pass=accepted(data);
    rows.push([name,model,...points,total,pass===null?"":pass?"是":"否",old?.version,old?.score,human,
      human!==null && total!==null?Number((human-total).toFixed(10)):"",note]);
  }
  if(task.refScore) add("gold","金标",task.template,task.reference.score??task.reference.total,task.reference);
  const s=stats(selected);
  add(selected.run.trial_id||selected.name,selected.run.model,selected.rows,selected.original,selected.data,
      s.complete?labelTime(selected,task):null,s.total,selected.record.overall);
  function cell(value) {
    let text=String(value??"");
    if(typeof value==="string"&&/^\s*[=+\-@]/.test(text)) text="'"+text;
    return '"'+text.replaceAll('"','""')+'"';
  }
  return rows.map(row=>row.map(cell).join(",")).join("\r\n")+"\r\n";
}
function wasEdited(p) {
  return typeof p.record.passed==="boolean" || p.record.overall.trim() || p.record.adjusted!=="" ||
    p.record.items.some(x=>x.value!==""||x.note.trim()||x.photos.length||x.vlm);
}
// Match Decimal(str(expert)) - Decimal(str(vlm)) in the authoring checker.
function subjectiveDifference(expert,vlm) {
  const parts=[expert,vlm].map(n=>{
    const [mantissa,power="0"]=String(n).split("e");
    const [whole,fraction=""]=mantissa.split(".");
    return {units:BigInt(whole+fraction),scale:fraction.length-Number(power)};
  });
  const scale=Math.max(0,...parts.map(p=>p.scale));
  const [a,b]=parts.map(p=>p.units*10n**BigInt(scale-p.scale));
  return Number(String(a-b)+"e-"+scale);
}
function prepareExport(task,selected) {
  if(selected.mismatch||stats(selected).invalid||!validateRecord(selected,selected.record)) {
    throw Error(selected.name+" 存在分数越界、无效记录或摘要不符，请核对或跳过。");
  }
  const papers=[selected];
  const stamp=new Date().toISOString().replace(/\D/g,"")+"-"+crypto.randomUUID().slice(0,8);
  const dir="verifier/validation/专家标注/"+stamp+"/";
  const review="review/专家标注/"+stamp+"/";
  const data=snapshot(task,papers);
  data.subjective=[];
  const files={};
  const record=review+"主观评述.json";
  for(const p of data.papers) {
    p.record.items.forEach((item,i)=>{
      if(item.vlm==null||item.vlm==="") return;
      const r=p.criteria[i],vlm=num(item.vlm),expert=num(item.value);
      if(vlm===null||vlm<0||vlm>r.limit||expert===null||!item.photos.length||!item.note.trim()) {
        throw Error(p.name+" · "+r.title+" 请填写有效的视觉模型分、专家分、评语并附图。");
      }
      const image=review+"evidence-"+(data.subjective.length+1)+".png";
      files[image]=item.photos[0].src;
      data.subjective.push({id:p.trial,item:r.id,vlm,expert,difference:subjectiveDifference(expert,vlm),
        image,record,comment:item.note});
    });
  }
  if(data.subjective.length) files[record]=JSON.stringify(data.subjective,null,2);
  const {text,images}=report(task,true,papers);
  for(const [path,src] of images) files[dir+path]=src;
  files[dir+"原始标注.json"]=JSON.stringify(data,null,2);
  files[dir+"专家评述.md"]=text;
  files[dir+"评分对照.csv"]=comparison(task,selected);
  return {root:task.root,stamp,files,config:task.configHash,dir};
}

async function requestLocal(path,options) {
  const response=await fetch(path,options);
  if(!response.ok) throw Error((await response.json()).error||"本地服务不可用");
  return response;
}
async function openLocal() {
  const catalog=await (await requestLocal("catalog")).json();
  const list=catalog.files.map(([path,size],i)=>entry(path,size,async()=>{
    const response=await requestLocal("file/"+i);
    return new Uint8Array(await response.arrayBuffer());
  }));
  await importEntries([],false,[{list,name:catalog.name,bridge:catalog}]);
}
function localWriter(t) {
  return t.source?.bound?.writer||t.source?.bridge;
}
function localPath(base,child) {
  return base+(base.endsWith("/")||base.endsWith("\\")?"":base.includes("\\")?"\\":"/")+
    (base.includes("\\")?child.replaceAll("/","\\"):child);
}
function promptFiles(t,payload) {
  const writer=localWriter(t);
  if(!writer?.path) return '<p class="warn">此页尚未绑定阅卷目录。请由打分负责人通过启动器绑定本题，草稿已保留。</p>';
  const groups=new Map();
  for(const file of Object.keys(payload.files)) {
    const folder=parent(file);
    if(!groups.has(folder)) groups.set(folder,[]);
    groups.get(folder).push(last(file));
  }
  const sections=[];
  for(const [folder,files] of groups) {
    const path=localPath(writer.path,t.root+folder);
    sections.push('<section><b>新增 '+files.length+' 个文件</b><div class="outPath">'+escapeHTML(path)+'</div>'+
      '<div class="outFiles">'+files.map(file=>'<span>'+escapeHTML(file)+'</span>').join("")+'</div></section>');
  }
  const index=t.source.bound?.index||t.source.list?.find(f=>last(f.path)==="MANIFEST.json"&&t.root.startsWith(parent(f.path)));
  if(index) sections.push('<section><b>同步更新清单</b><div class="outPath">'+escapeHTML(localPath(writer.path,index.path))+'</div></section>');
  return sections.join("");
}

async function writeConfirmed(t,payload) {
  const writer=localWriter(t);
  const url=writer.port?"http://127.0.0.1:"+writer.port+"/"+writer.token+"/":"";
  try {
    const actual=await (await requestLocal(url+"destination")).json();
    if(actual.path!==writer.path||!actual.roots.includes(t.root)) throw Error("保存服务绑定了其他目录或题号，请核对本批阅卷目录。");
    const request={...payload,destination:writer.path,revision:actual.revision};
    const response=await requestLocal(url+"export",{
      method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(request)
    });
    const result=await response.json();
    if(result.path!==writer.path) throw Error("回执路径与本次确认不一致，请检查保存结果。");
    return localPath(result.path,payload.root+payload.dir+"原始标注.json");
  } catch(e) {
    if(e instanceof TypeError) throw Error("本机保存服务未连接。请保留当前页面，启动同批次的「启动专家打分.cmd」后重试。");
    throw e;
  }
}
function confirmReviews() {
  if(importing||!task?.config) return;
  const queue=[];
  for(const t of tasks) {
    if(!t.config||t.demo) continue;
    for(const p of reportPapers(t)) {
      if(!p.blank&&wasEdited(p)&&(!p.savedReview||p.unsaved)) queue.push({t,p});
    }
  }
  if(!queue.length) {
    dialog("保存确认单","<p>当前没有待保存的答卷。请先填写分数或评语，并在成绩汇总中勾选相应答卷。</p>");
    return;
  }
  const results=[];
  const title=({t,p})=>taskLabel(t)+" · "+p.name;
  const modal=$("modal");
  let busy=false;
  function finish() {
    modal.oncancel=null;
    $("close").onclick=closeDialog;
    const count=results.filter(row=>row.path).length;
    const pending=queue.length-results.length;
    status("已保存 "+count+" 份 · 跳过 "+(results.length-count)+" 份 · 待处理 "+pending+" 份");
    const rows=queue.map((entry,i)=>{
      const result=results[i];
      const state=!result?"待处理":result.path?"已保存":"已跳过";
      return '<section><b>'+state+"　"+escapeHTML(title(entry))+'</b>'+
        (result?.path?'<div class="outPath">'+escapeHTML(result.path)+'</div>':"")+'</section>';
    });
    dialog("本次已保存 "+count+" / "+queue.length+" 份",'<div class="savePlan">'+rows.join("")+
      '<button id="doneSaving" class="primary">完成</button></div>',"wide");
    $("doneSaving").onclick=closeDialog;
  }
  function next() {
    if(results.length===queue.length) return finish();
    const entry=queue[results.length];
    const {t,p}=entry;
    let payload;
    let error="";
    try {payload=prepareExport(t,p)} catch(e) {error=e.message}
    const boards=p.boards.map(board=>board.path).join("、");
    const score=stats(p);
    const heading=escapeHTML(title(entry))+"　"+escapeHTML(t.title);
    const verdict=score.complete?"人工分 "+fmt(score.total)+" / "+fmt(score.max):"草稿 · 已填 "+score.count+" / "+rules(p).length+" 项";
    const remaining=queue.slice(results.length+1).some(row=>row.t===t);
    const previous=results.at(-1);
    dialog("保存确认单　"+(results.length+1)+" / "+queue.length,
      '<div class="savePlan">'+(previous?'<small>'+escapeHTML(title(queue[results.length-1]))+(previous.path?" 已保存":" 已跳过")+'</small>':"")+
      '<div><h3>'+heading+'</h3><p>'+escapeHTML([t.version&&"题目 v"+t.version,t.scorer&&"评分 v"+t.scorer,verdict].filter(Boolean).join("　"))+'</p>'+
      (boards?'<div class="outPath">答卷 PCB　'+escapeHTML(boards)+'</div>':"")+'</div>'+
      (payload?promptFiles(t,payload):"")+'<p id="saveError" role="alert" class="warn">'+escapeHTML(error)+'</p>'+
      '<div class="saveActions row wrap"><button id="endSaving">结束本次保存</button><div class="grow"></div>'+
      (remaining?'<button id="skipTask">跳过本题剩余卷</button>':"")+
      '<button id="skipReview">有异议，跳过本卷</button><button class="primary" id="confirmReview">确认保存本卷</button></div></div>',"wide");
    const end=()=>{if(!busy) finish()};
    $("close").onclick=end;
    modal.oncancel=e=>{e.preventDefault();end()};
    $("endSaving").onclick=end;
    $("skipReview").onclick=()=>{results.push({});next()};
    if(remaining) $("skipTask").onclick=()=>{
      while(queue[results.length]?.t===t) results.push({});
      next();
    };
    const confirm=$("confirmReview");
    confirm.disabled=!payload||!localWriter(t)?.path;
    confirm.onclick=async()=>{
      if(busy||confirm.disabled||!confirm.isConnected) return;
      busy=true;
      const controls=modal.querySelectorAll("button");
      for(const button of controls) button.disabled=true;
      confirm.textContent="正在核对并保存…";
      $("saveError").textContent="";
      try {
        const path=await writeConfirmed(t,payload);
        p.savedReview=path;
        p.unsaved=false;
        results.push({path});
      } catch(e) {
        $("saveError").textContent=e.message;
        confirm.textContent="重试保存本卷";
        return;
      } finally {
        busy=false;
        for(const button of controls) button.disabled=false;
      }
      next();
    };
  }
  next();
}
$("toPackage").onclick=()=>portableTask(task)?confirmReturns():confirmReviews();
if(location.hostname==="127.0.0.1" && /^\/[\w-]{32}\/$/.test(location.pathname)) openLocal().catch(problem);
else openPreloaded().catch(problem);

