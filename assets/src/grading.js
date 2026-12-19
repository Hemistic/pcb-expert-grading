"use strict";
const rules=p=>p.record.custom||p.rows;
function stats(p) {
  const rows=rules(p),items=p.record.items;
  const values=items.map(item=>num(item.value));
  const count=values.filter(n=>n!==null).length;
  const partial=sum(values.filter(n=>n!==null));
  const max=sum(rows.map(r=>r.limit));
  const adjusted=num(p.record.adjusted);
  const invalid=values.some((v,i)=>v!==null&&(v<0||v>rows[i].limit))||adjusted!==null&&(adjusted<0||adjusted>max);
  const complete=!invalid && count===rows.length;
  const total=complete?adjusted??partial:null;
  return {count,partial,max,complete,invalid,total,adjusted};
}
const modelHidden=p=>/deep[-_ ]?seek|dpsk|深度求索/i.test([p.name,p.run.model].join(" "));
function visiblePapers(t=task) {
  if(t.session) return t.papers.filter(p=>t.session.available.includes(p.name));
  if(t.source?.bound && $("showAll").checked) return t.papers;
  return t.papers.some(p=>!p.blank&&!modelHidden(p))?t.papers.filter(p=>!modelHidden(p)):t.papers;
}
const activePapers=(t=task)=>visiblePapers(t).filter(p=>!p.blank||stats(p).count||p.record.overall||p.record.items.some(x=>x.note||x.photos.length)||t.papers.length===1);
$("showAll").onchange=()=>selectTask(task,paper);
function machineLabel() {return task.archived?"复评分":"原分"}
function selectTask(t,p) {
  task=t;
  $("fill").textContent="未填项采用"+machineLabel();
  $("append").hidden=!!t.session||!!t.archived;
  $("moreTrials").hidden=!batchTasks().some(item=>!item.session&&item.papers.some(modelHidden));
  if(!p) p=t.lastPaper;
  if(!p||!activePapers().includes(p)) p=activePapers()[0];
  $("toPackage").hidden=!t.config||t.demo;
  const portable=portableTask(t);
  $("toPackage").title=portable?"逐卷确认并下载回传 ZIP":"逐卷核对答卷、目标目录和文件清单";
  $("toPackage").querySelector("span").textContent=portable?"导出回传 ZIP":tasks.length>1?"批量保存":"保存";
  batchNavigation();
  $("home").hidden=true;
  document.body.classList.add("in-work");
  for(const id of ["work","taskPicker","docs","imports","exports"]) $(id).hidden=false;
  $("imports").hidden=portable;
  $("taskPicker").innerHTML=tasks.map((a,i)=>`<option value="${i}">${escapeHTML((a.source?.bound?taskLabel(a):a.id)+" · "+a.title+(a.version?" · v"+a.version:""))}</option>`).join("");
  $("taskPicker").value=String(tasks.indexOf(t));
  $("taskPicker").title=t.title+" · "+t.id;
  document.title=t.title+" · 人工评分";
  if(!saveProblem) status(database?"本地自动暂存":"仅本次有效，请导出 JSON",!database);
  autoFit=true;
  layer=highlight=$("net").value="";
  cache.clear();
  fold(false);
  tab="grade";
  choosePaper(p);
}
$("taskPicker").onchange=()=>selectTask(tasks[+$("taskPicker").value]);
function choosePaper(p) {
  if(p!==paper) {
    highlight=$("net").value="";
    autoFit=true;
  }
  paper=task.lastPaper=p;
  if(tab==="all") tab="grade";
  boardMenu();
  const meta=[p.run.model,p.run.task_version&&"v"+p.run.task_version,p.reward!==null&&"reward "+p.reward].filter(Boolean);
  if(task.archived) meta.push("交卷 "+fmt(p.run.score)+" 分","复评 v"+task.scorer);
  $("identity").innerHTML=`<h2 class="clip">${escapeHTML(p.name)}</h2><small class="clip">${escapeHTML(meta.join(" · ") || (p.blank?"待追加答卷":p.boards.length+" 份板图"))}</small>`;
  $("origin").textContent=task.demo?"示例数据 · 仅供试评":[task.start.length+" 块初始板",task.gold.length+" 块参考板"].join(" · ");
  if(task.source?.bound) $("origin").textContent=task.title+(task.empty?.length?" · "+task.empty.join("、")+" 空交":"");
  paintSheet();
  updateTotals();
  $("papers").querySelector(".active")?.scrollIntoView({block:"nearest",inline:"nearest"});
}
function updateTotals() {
  updateTaskProgress();
  const papers=activePapers();
  let done=0;
  $("papers").innerHTML=papers.map((p,i)=>{
    const s=stats(p);
    if(s.complete) done++;
    const state=s.complete?"done":s.count?"part":"";
    const manual=s.invalid?"分数越界":s.complete?"人工 "+fmt(s.total):s.count?s.count+" / "+rules(p).length+" 项":"待评";
    return `<button class="paper ${p===paper?"active":""}" data-paper="${i}" title="${escapeHTML(p.name)}">
      <div class="row"><i class="dot ${state}"></i><b class="clip grow">${escapeHTML(p.name)}</b></div>
      <div class="row"><span class="grow">${machineLabel()} ${fmt(p.original)}</span><span class="${s.complete?"accent":""}">${manual}</span></div></button>`;
  }).join("");
  $("papers").querySelectorAll("button").forEach((b,i)=>b.onclick=()=>choosePaper(papers[i]));
  $("done").textContent=done+" / "+papers.length+(task.source?.bound?.batchId?" 已填分":" 已评");
  $("progress").style.width=100*done/papers.length+"%";
  const s=stats(paper);
  $("totals").innerHTML=`<span><small>${machineLabel()}</small><b>${fmt(paper.original)}</b></span>
    <span><small>${s.complete?"人工分":"已评小计"}</small><b class="${s.invalid?"warn":"accent"}">${s.invalid?"越界":fmt(s.total??(s.count?s.partial:null))}</b><small> / ${fmt(s.max)}</small></span>`;
  $("fill").disabled=!rules(paper).some((r,i)=>canAdopt(r) && !paper.record.items[i].value);
  if($("count")) $("count").textContent=s.count+" / "+rules(paper).length+" 项";
  if($("sum")) $("sum").textContent="分项合计 "+fmt(s.partial)+" / "+fmt(s.max)+(s.complete?" · 最终分 "+fmt(s.total):" · "+(s.invalid?"请修正越界分数":"尚未评完"));
}
const canAdopt=r=>Number.isFinite(r.original)&&r.original>=0&&r.original<=r.limit;
function storeChange(){save();updateTotals()}
$("fill").onclick=()=>{
  const prev=$("scroll").scrollTop;
  rules(paper).forEach((r,i)=>{
    const item=paper.record.items[i];
    if(canAdopt(r) && item.value==="") item.value=String(r.original);
  });
  paintSheet();storeChange();
  $("scroll").scrollTop=prev;
};
function paintSheet() {
  $("sheet").oninput=null;
  document.querySelectorAll("[data-tab]").forEach(b=>b.classList.toggle("active",b.dataset.tab===tab));
  $("scroll").scrollTop=0;
  $("rubric").hidden=tab!=="grade"||!!task.session||!!task.archived;
  if(tab==="all") return summaryTable();
  if(tab==="measure") return evidence();
  const rows=rules(paper),s=stats(paper);
  const guide=reviewGuide(paper);
  const proposal=quickProposal(task,paper);
  const warnings=[];
  if(task.session) warnings.push((portableTask(task)?"离线阅卷":"内部阅卷")+" · 作答版 "+task.version+" · 评分版 "+task.scorer+
    " · 本批 "+task.session.available.length+" / 应标 "+task.session.expected.length+" 卷");
  if(paper.blank) warnings.push("题包中未发现正式答卷。可先对照初始板与参考板，点「追加答卷」导入实卷。");
  else if(!paper.boards.length) warnings.push("本卷未附 PCB。看板显示可用的对照材料。");
  if(paper.boards.length>1) warnings.push("本卷有多块板，请在看板菜单中选择查看对象。");
  if(paper.mismatch) warnings.push("试次、PCB 或评分文件摘要不匹配，请核对版本后再导出。");
  if(paper.fromPackage) warnings.push("已读取包内标注 · "+paper.fromPackage);
  if(paper.post&&!paper.boards.length) warnings.push("可追加原卷或单块 PCB，系统将按板文件 SHA-256 匹配。");
  if(paper.run.task_version && task.version && String(paper.run.task_version)!==task.version) warnings.push("本卷作答版本为 "+paper.run.task_version+"，当前题目版本为 "+task.version+"。");
  if(!paper.record.custom && Math.abs(paper.max-s.max)>.001) warnings.push("分项满分合计与原卷满分不同，请核对分项或设置最终分。");
  const block=warnings.length?'<div class="notice">'+warnings.map(escapeHTML).join("<br>")+'</div>':"";
  $("sheet").innerHTML=block+reviewPanel(guide,proposal)+rows.map((r,i)=>{
    const item=paper.record.items[i];
    return `<article class="item">
      <div class="top">
        <div>
          <h3>${escapeHTML(r.title)}</h3>
          ${proposal?.entries?`<div class="locations" data-targets="${i}"></div>`:partHint(guide.parts[i],i)}
          ${r.rule && r.rule!==r.title?"<p>"+escapeHTML(r.rule)+"</p>":""}
          ${adviceLine(proposal,i)}
          ${r.raw||r.method?'<details><summary>给分明细与测量依据</summary><div class="detail"></div></details>':""}
        </div>
        <div class="scoreFields">
          <div class="row">
            <button class="adopt link" ${canAdopt(r)?"":"disabled"} title="采用该项${machineLabel()}">${machineLabel()} ${fmt(r.original)}</button>
            <input type="number" step="any" min="0" max="${r.limit}" class="score" value="${escapeHTML(item.value)}" placeholder="打分" aria-label="${escapeHTML(r.title)} 人工分">
            <span class="muted" title="满分 ${r.limit}">/ ${fmt(r.limit)}</span>
          </div>
          ${scoreSuggestion(proposal,i)}
        </div>
      </div>
      <div class="edit">
        <textarea rows="${item.note?2:1}" aria-label="分项评语" placeholder="用一段话说明这项做到了什么，为什么给这个分数。">${escapeHTML(item.note)}</textarea>
        <button class="partTemplate">${icon("edit")}评语模板</button>
        <button class="capture" ${boards.length?"":"disabled"}>${icon("camera")}截取板图</button>
        <button class="attach">${icon("image")}附图</button>
      </div>
      <div class="thumbs"></div>
      <details class="subjective" ${item.vlm?"open":""}><summary>主观项评述</summary>
        <div class="row wrap"><label>视觉模型分 <input class="vlm" type="number" min="0" max="${r.limit}" step="any" value="${escapeHTML(item.vlm||"")}" placeholder="可选"></label>
        <small>填写后请附图并写分项评语，导出时自动计算专家分减视觉模型分。</small></div></details>
    </article>`;
  }).join("")+`<section class="box stack"><div class="row wrap"><h3>整卷评语</h3><button class="wholeTemplate link">${icon("edit")}整卷评语模板</button><span class="grow"></span><small id="count"></small><strong id="sum"></strong></div>
    ${proposal?.overall?overallReference(proposal.overall):""}
    <label for="overall">总评写一段，说明完成情况和给分依据。验收结论见下方专栏。</label>
    <textarea id="overall" rows="3" placeholder="哪些工作已经完成？哪一个问题最影响这块板的得分？">${escapeHTML(paper.record.overall)}</textarea>
    <small class="warn" id="repeatedNote" hidden></small>
    <div class="row wrap"><label for="expertPass">专家工程验收</label>
      ${paper.record.passed===false
        ? '<select id="expertPass"><option value="">历史记录待复核</option><option value="yes">确认合格</option></select>'
        : '<output class="accent" id="expertPass">合格</output>'}</div>
    <div class="row wrap"><label for="adjusted">指定最终分</label><input id="adjusted" type="number" min="0" max="${s.max}" step="any" style="width:112px" placeholder="可选" value="${escapeHTML(paper.record.adjusted)}">
      <small class="grow">留空按分项合计，全部填完后生效</small><button id="next" class="primary">下一卷 ${icon("arrow")}</button></div></section>`;
  if(paper.record.passed===false) {
    $("expertPass").onchange=e=>{
      if(e.target.value!=="yes") return;
      paper.record.passed=true;
      e.target.disabled=true;
      save();
    };
  }
  for(const field of $("sheet").querySelectorAll(".edit textarea, #overall")) {
    const warning=document.createElement("small");
    warning.className="warn";
    warning.textContent="请保留具体问题和给分依据，核对与专家工程验收冲突的表述。";
    const anchor=field.closest(".edit")||field;
    anchor.after(warning);
    const check=()=>{warning.hidden=!acceptanceConflict(field.value)};
    field.addEventListener("input",check);
    check();
  }
  $("sheet").querySelectorAll("article").forEach((el,i)=>{
    const r=rows[i],item=paper.record.items[i];
    const input=el.querySelector(".score"),note=el.querySelector("textarea");
    input.oninput=()=>{item.value=input.value;delete paper.record.history;storeChange()};
    input.onkeydown=e=>{
      if(e.key==="Enter") {
        const next=$("sheet").querySelectorAll(".score")[i+1]||$("overall");
        next.focus();next.select();
      }
    };
    el.querySelector(".adopt").onclick=()=>{input.value=String(r.original);input.dispatchEvent(new Event("input",{bubbles:true}))};
    note.oninput=e=>{
      if(rejectReference(e,item.note,proposal?.entries?.[i].note)) return;
      item.note=note.value;
      note.rows=item.note?2:1;
      save();
    };
    const details=el.querySelector("details:not(.subjective)");
    if(details) details.ontoggle=()=>{
      if(!el.isConnected||!details.open||el.querySelector(".detail").childElementCount) return;
      el.querySelector(".detail").innerHTML=paper.breakdown?costTable(paper,r,false):explainRow(r);
    };
    const vlm=el.querySelector(".vlm");
    vlm.oninput=()=>{item.vlm=vlm.value;save()};
    const area=el.querySelector(".thumbs");
    drawPhotos(area,item);
    el.querySelector(".capture").onclick=()=>{
      if(!geometry || $("board").classList.contains("fold")) {fold(false);tell("请在看板显示后截取当前视图");return}
      renderBoard();
      const image=document.createElement("canvas");
      const ratio=canvas.width/canvas.clientWidth;
      image.width=canvas.width;image.height=canvas.height+Math.ceil(51*ratio);
      const ctx=image.getContext("2d");
      ctx.fillStyle="#122537";ctx.fillRect(0,0,image.width,image.height);
      ctx.drawImage(canvas,0,image.height-canvas.height);
      ctx.scale(ratio,ratio);
      ctx.fillStyle="white";ctx.font='bold 14px "Microsoft YaHei UI",sans-serif';
      const label=taskLabel(task)+" · 评分 "+paper.name+"   |   看板 "+visibleBoard.label;
      const info=(layer||"全部铜层")+"   ·   "+(boardFocus?"高亮 "+boardFocus.label+"   ·   ":"")+last(visibleBoard.file.path);
      ctx.fillText(label,14,20,canvas.clientWidth-28);
      ctx.font='12px "Microsoft YaHei UI",sans-serif';ctx.fillStyle="#b9cfdf";ctx.fillText(info,14,39,canvas.clientWidth-28);
      item.photos.push({src:image.toDataURL("image/png"),caption:"",source:label+" · "+info});
      drawPhotos(area,item);save();tell("当前视图已附到「"+r.title+"」");
    };
    el.querySelector(".attach").onclick=()=>{
      $("photos").value="";
      const owner=paper;
      $("photos").onchange=async e=>{
        try {
          for(const f of e.target.files) {
            const pic=await createImageBitmap(f);
            const ratio=Math.min(1,3000/Math.max(pic.width,pic.height));
            const c=document.createElement("canvas");
            c.width=pic.width*ratio;c.height=pic.height*ratio;
            c.getContext("2d").drawImage(pic,0,0,c.width,c.height);
            pic.close();
            if(owner!==paper) return;
            item.photos.push({src:c.toDataURL("image/png"),source:f.name,caption:""});
            drawPhotos(area,item);save();
          }
        } catch{problem(Error("图片无法读取，请使用 PNG 或 JPEG。"))}
      };
      $("photos").click();
    };
  });
  bindReviewGuide(guide,proposal);
  bindAdvice(proposal);
  checkReviewRepeat();
  $("overall").oninput=e=>{
    if(rejectReference(e,paper.record.overall,proposal?.overall)) return;
    paper.record.overall=e.target.value;
    checkReviewRepeat();
    save();
  };
  $("adjusted").oninput=e=>{paper.record.adjusted=e.target.value;delete paper.record.history;storeChange()};
  $("next").onclick=()=>{
    const papers=activePapers(),i=papers.indexOf(paper);
    if(i===papers.length-1){tab="all";paintSheet()}
    else choosePaper(papers[i+1]);
  };
  updateTotals();
}
function drawPhotos(area,item) {
  area.replaceChildren();
  item.photos.forEach((photo,i)=>{
    const fig=document.createElement("figure");
    fig.innerHTML=`<img alt="评分证据"><figcaption>${escapeHTML(photo.source)}</figcaption><div class="row"><input class="grow" placeholder="添加图注" value="${escapeHTML(photo.caption)}"><button class="flat" title="移除附图">${icon("x")}</button></div>`;
    const img=fig.querySelector("img");
    img.src=photo.src;
    img.onclick=()=>{dialog(photo.caption||photo.source,'<img alt="证据原图">',"image");$("content").querySelector("img").src=photo.src};
    fig.querySelector("input").oninput=e=>{photo.caption=e.target.value;save()};
    fig.querySelector("button").onclick=()=>{item.photos.splice(i,1);drawPhotos(area,item);save()};
    area.append(fig);
  });
}
document.querySelectorAll("[data-tab]").forEach(b=>b.onclick=()=>{tab=b.dataset.tab;paintSheet()});
const reportPapers=(t=task)=>activePapers(t).filter(p=>!p.omit);
function summaryTable() {
  const papers=activePapers();
  $("sheet").innerHTML=`<div class="box" style="overflow:auto">
    <div class="row wrap"><strong id="reportCount"></strong><small class="grow">勾选要${portableTask(task)?"回传":"保存"}的答卷。另存完整 JSON 可备份全部记录。</small><button id="exportNow">${icon("folder")}${portableTask(task)?"回传所选":$("toPackage").hidden?"导出所选":"保存所选"}</button></div>
    <table><thead><tr><th><input type="checkbox" id="selectAll" aria-label="全选答卷"></th><th>答卷</th><th>${machineLabel()}</th><th>人工分</th><th>分差</th><th>进度</th><th>整卷评语</th></tr></thead><tbody>${papers.map((p,i)=>{
    const s=stats(p);
    return `<tr><td><input type="checkbox" aria-label="导出 ${escapeHTML(p.name)}" ${p.omit?"":"checked"}></td><td><button class="link" data-id="${i}">${escapeHTML(p.name)}</button></td><td>${fmt(p.original)}</td><td>${fmt(s.total)}</td><td>${s.complete&&p.original!==null?fmt(s.total-p.original):"—"}</td><td>${s.invalid?"越界":s.count+" / "+rules(p).length}</td><td>${escapeHTML(p.record.overall)}</td></tr>`;
  }).join("")}</tbody></table></div>`;
  $("sheet").querySelectorAll("tbody button").forEach((b,i)=>b.onclick=()=>choosePaper(papers[i]));
  const checks=$("sheet").querySelectorAll("tbody input");
  function update() {
    const count=reportPapers().length;
    $("selectAll").checked=count===papers.length;
    $("selectAll").indeterminate=count>0&&count<papers.length;
    $("reportCount").textContent=`已选 ${count} / ${papers.length} 份`;
    $("exportNow").disabled=!count;
  }
  checks.forEach((box,i)=>box.onchange=()=>{papers[i].omit=!box.checked;update()});
  $("selectAll").onchange=e=>{
    checks.forEach((box,i)=>{box.checked=e.target.checked;papers[i].omit=!box.checked});
    update();
  };
  $("exportNow").onclick=()=>($("toPackage").hidden?$("exports"):$("toPackage")).click();
  update();
}
function applyDefinitions(p,defs,preserveItems) {
  const prior=rules(p);
  const items=defs.map(r=>preserveItems && r.index!==undefined ? p.record.items[r.index]:{value:"",note:"",photos:[]});
  p.record.custom=defs.map(({index,...rule})=>{
    const old=prior.find(o=>o.id===rule.id && o.limit===rule.limit);
    return {...rule,original:old?.original??null};
  });
  p.record.items=items;
}
$("rubric").onclick=()=>{
  let defs=rules(paper).map((r,i)=>({id:r.id,title:r.title,limit:r.limit,rule:r.rule||"",original:r.original,index:i}));
  dialog("编辑评分分项",`<div class="stack"><p class="muted">按题面填写分项。删除已有评分的项目会一并移除其评语和附图。</p>
    <div id="definitions" class="stack"></div><div class="row wrap"><button id="newRule">${icon("plus")}新增分项</button><label class="grow"><input type="checkbox" id="applyAll" ${paper.blank||paper.record.shareRules?"checked":""}> 同步到本题待评及后续追加的答卷</label><button id="setRules" class="primary">应用分项</button></div><p id="ruleError" class="warn"></p></div>`,"wide");
  function draw() {
    $("definitions").innerHTML=defs.map(r=>`<div class="box stack"><div class="row">
        <input class="grow" aria-label="分项名称" placeholder="分项名称" value="${escapeHTML(r.title)}">
        满分 <input aria-label="分项满分" type="number" style="width:85px" value="${escapeHTML(r.limit)}" min="0" step="any">
        <button title="删除分项">${icon("x")}</button></div><textarea rows="2" placeholder="通过条件与评分依据">${escapeHTML(r.rule)}</textarea></div>`).join("");
    [...$("definitions").children].forEach((el,i)=>{
      const [title,limit]=el.querySelectorAll("input");
      title.oninput=()=>defs[i].title=title.value;
      limit.oninput=()=>defs[i].limit=num(limit.value);
      el.querySelector("textarea").oninput=e=>defs[i].rule=e.target.value;
      el.querySelector("button").onclick=()=>{defs.splice(i,1);draw()};
    });
  }
  draw();
  $("newRule").onclick=()=>{
    defs.push({id:crypto.randomUUID(),title:"",rule:"",limit:10,original:null});
    draw();$("definitions").lastElementChild.querySelector("input").focus();
  };
  $("setRules").onclick=()=>{
    if(!defs.length||defs.some(r=>!r.title.trim()||!(r.limit>0))) { $("ruleError").textContent="每项都需要名称和正数满分。";return }
    const targets=task.papers.filter(p=>p===paper || $("applyAll").checked && !p.record.custom && !p.record.overall && p.record.adjusted==="" && p.record.items.every(i=>!i.value&&!i.note&&!i.photos.length));
    if($("applyAll").checked) task.override=defs;
    else if(paper.record.shareRules) task.override=null;
    for(const p of targets) {
      applyDefinitions(p,defs,p===paper);
      p.record.shareRules=$("applyAll").checked;
      save(p);
    }
    closeDialog();paintSheet();tell("已更新 "+targets.length+" 份评分表");
  };
};


function evidence() {
  const e=paper.data.evidence||{};
  let html=`<section class="box stack"><div class="row wrap"><h3 class="grow">${escapeHTML(paper.name)} · 原始记录</h3><button id="evidenceFiles">${icon("folder")}查看文件</button></div>
    <p class="muted">${machineLabel()} ${fmt(paper.original)} / ${fmt(paper.max)}${paper.reward!==null?"　Harbor reward "+paper.reward:""}${paper.data.run_status?"　"+escapeHTML(paper.data.run_status):""}</p>
    ${paper.boards.map((b,i)=>`<div style="overflow-wrap:anywhere">${escapeHTML(b.path)}<br><small>SHA-256　${paper.hashes[i]}</small></div>`).join("")}
    </section>`;
  const lines=Object.entries(e.lines||{});
  const pairs=Object.entries(e.pairs||{});
  const comparisons=Array.isArray(e.comparisons)?e.comparisons:[];
  const verdict=v=>v===true?"通过":v===false?"未通过":"—";
  const mm=v=>Number.isFinite(v)?String(+v.toFixed(4)):"—";
  const locate=n=>`<button class="link" data-focus="${escapeHTML(n)}">${escapeHTML(n)}</button>`;
  function table(title,headers,rows) {
    return `<details open class="box" style="overflow:auto"><summary>${title} · ${rows.length}</summary><table><tr>${headers.map(h=>"<th>"+h+"</th>").join("")}</tr>${rows.map(row=>"<tr>"+row.map(c=>"<td>"+c+"</td>").join("")+"</tr>").join("")}</table></details>`;
  }
  if(pairs.length) html+=table("差分线对",["线对","P / mm","N / mm","差值 / mm","均长 / mm","结果"],pairs.map(([key,p])=>{
    const match=lines.find(([k])=>k.toUpperCase().endsWith("_"+key.toUpperCase()+"_P"));
    return [locate(match?match[0].slice(0,-1):key),mm(p?.p_mm),mm(p?.n_mm),mm(p?.skew_mm),mm(p?.mean_mm),verdict(p?.qualifies)];
  }));
  if(lines.length) html+=table("主线与端点",["网络","起点","终点","长度 / mm","未耦合 / mm","端点"],lines.map(([k,v])=>[
    locate(v?.net||k),escapeHTML(v?.source),escapeHTML(v?.sink),mm(v?.length_mm),mm(v?.routing?.uncoupled_mm),verdict(v?.endpoint_ok)
  ]));
  if(comparisons.length) html+=table("长度组合",["线对 A","线对 B","长度差 / mm","结果"],comparisons.map(v=>[escapeHTML(v?.pair_a),escapeHTML(v?.pair_b),mm(v?.delta_mm),verdict(v?.passed)]));
  if(paper.breakdown) html+=paper.rows.map(r=>'<section class="box"><h3>'+escapeHTML(r.title)+'</h3>'+costTable(paper,r,true)+'</section>').join("");
  const sources=[["本卷评分",paper.data],["交卷记录",paper.receipt||{}],["作答记录",paper.run],["参考板评分",task.reference]].filter(([,d])=>Object.keys(d).length);
  for(const [label] of sources) html+=`<details class="box raw"><summary>${label} · JSON</summary><pre></pre></details>`;
  $("sheet").innerHTML=html;
  $("evidenceFiles").onclick=()=>openFiles(true);
  $("sheet").querySelectorAll("[data-focus]").forEach(b=>b.onclick=()=>{fold(false);focusNet(b.dataset.focus)});
  $("sheet").querySelectorAll(".raw").forEach((el,i)=>el.ontoggle=()=>{
    if(el.open) el.querySelector("pre").textContent=JSON.stringify(sources[i][1],null,2);
  });
}
function markdown(text) {
  const inline=x=>escapeHTML(x).replace(/\*\*(.+?)\*\*/g,"<b>$1</b>").replace(/`([^`]+)`/g,"<code>$1</code>");
  const lines=text.split("\n");
  let out="",code=false;
  for(let i=0;i<lines.length;i++) {
    const line=lines[i];
    if(/^```/.test(line)) {out+=code?"</pre>":"<pre>";code=!code;continue}
    if(code) {out+=escapeHTML(line)+"\n";continue}
    if(!line.trim()) continue;
    if(line.includes("|") && isSeparator(lines[i+1])) {
      out+="<div style='overflow:auto'><table><tr>"+cells(line).map(x=>"<th>"+inline(x)+"</th>").join("")+"</tr>";
      i++;
      while(lines[i+1]?.includes("|")) out+="<tr>"+cells(lines[++i]).map(x=>"<td>"+inline(x)+"</td>").join("")+"</tr>";
      out+="</table></div>";
    } else {
      const tag=/^# /.test(line)?"h2":/^#{2,6} /.test(line)?"h3":"p";
      out+="<"+tag+">"+inline(line.replace(/^#{1,6} /,""))+"</"+tag+">";
    }
  }
  return out+(code?"</pre>":"");
}
function openFiles(current=false) {
  const distinct=new Map();
  for(const f of [...task.files,...paper.files,task.refScore].filter(Boolean)) distinct.set(f.read,f);
  const material=current?paper.files:[...distinct.values()];
  const files=[...material].sort((a,b)=>collate.compare(a.path,b.path));
  dialog(current?paper.name+" · 答卷材料":"题面与文件",`<div class="stack">
    <div class="row wrap"><select id="docSelect" class="grow" aria-label="查看题面或证据">
    <option value="-1">题面 · instruction.md</option><option value="-2">文件列表（${files.length}）</option>
    ${files.map((f,i)=>`<option value="${i}">${escapeHTML(f.path)}</option>`).join("")}</select>
    <button id="saveFile" data-icon="download">${icon("download")}另存文件</button></div>
    <div id="docBody" class="doc"></div></div>`,"wide");
  let revision=0;
  async function show(index) {
    const token=++revision;
    $("docSelect").value=String(index);
    const file=files[index];
    $("saveFile").disabled=!file;
    const area=$("docBody");
    if(index===-1) {
      area.innerHTML=markdown(task.instruction||"未附题面，可从文件列表选择随卷材料。");return;
    }
    if(index===-2) {
      area.innerHTML='<input type="search" id="fileSearch" placeholder="搜索文件名或目录" style="width:100%"><div id="matches"></div>';
      const update=()=>{
        const q=$("fileSearch").value.toLowerCase();
        $("matches").innerHTML=files.map((f,i)=>f.path.toLowerCase().includes(q)?`<div class="row"><button class="link grow" style="white-space:normal;text-align:left;justify-content:start;overflow-wrap:anywhere" data-n="${i}">${escapeHTML(f.path)}</button><small>${fmt(f.size/1024)} KB</small></div>`:"").join("");
        $("matches").querySelectorAll("button").forEach(b=>b.onclick=()=>show(+b.dataset.n));
      };
      $("fileSearch").oninput=update;update();return;
    }
    area.textContent="正在读取…";
    try {
      if(/\.(png|jpeg|jpg|webp|gif)$/i.test(file.path)) {
        const bytes=await file.read();
        if(token!==revision) return;
        const img=new Image(),url=URL.createObjectURL(new Blob([bytes]));
        img.onload=img.onerror=()=>URL.revokeObjectURL(url);img.src=url;area.replaceChildren(img);
      } else if(/\.(md|jsonl?|txt|toml|csv|py|sh|log|tsv|yaml|yml|rpt|drc|kicad_pro)$/i.test(file.path)&&file.size<16*1024*1024) {
        const text=await file.text();
        if(token!==revision) return;
        if(/\.md$/i.test(file.path)) area.innerHTML=markdown(text);
        else {const el=document.createElement("pre");el.textContent=text;area.replaceChildren(el)}
      } else area.textContent="可另存此文件后使用本地软件打开。";
    } catch(e){area.textContent=e.message}
  }
  $("docSelect").onchange=e=>show(+e.target.value);
  $("saveFile").onclick=async()=>{
    const f=files[+$("docSelect").value];
    try {download(last(f.path),new Blob([await f.read()]))}catch(e){problem(e)}
  };
  show(current?-2:-1);
}
$("docs").onclick=()=>openFiles();
