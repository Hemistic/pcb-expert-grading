"use strict";
// Keep machine evidence separate from the editable review and its saved schema.
function briefText(value,limit=74) {
  if(typeof value!=="string") return "";
  const text=value.replace(/\s+/g," ").trim().replace(/[。；]+$/,"");
  return text.length>limit?text.slice(0,limit-1)+"…":text;
}
function evidenceText(value) {
  if(Array.isArray(value)) return value.slice(0,2).map(evidenceText).filter(Boolean).join("、");
  if(!value||typeof value!=="object") return briefText(value);
  const id=briefText(value.ref||value.net||value.reference||value.component||value.name||value.id);
  const detail=briefText(value.reason||value.message||value.description||value.error||value.why);
  if(detail) return id&&!detail.includes(id)?id+" "+detail:detail;
  if(value.check==="footprint"||value.footprint_ok===false) return (id+" 封装检查未通过").trim();
  return [id,briefText(value.check||value.code)].filter(Boolean).join(" ");
}
function evidenceList(value) {
  if(!Array.isArray(value)||!value.length) return "";
  const labels=value.slice(0,3).map(evidenceText).filter(Boolean);
  if(!labels.length) return "";
  return labels.join("、")+(value.length>3?" 等 "+value.length+" 项":"");
}
function checkError(key,errors) {
  if(!errors) return "";
  if(!Array.isArray(errors)&&typeof errors==="object") {
    const entry=Object.entries(errors).find(([,v])=>Array.isArray(v)?v.length:v);
    return entry?checkError(...entry):"";
  }
  const first=Array.isArray(errors)?errors[0]:errors;
  const prefix=key?key+" ":"";
  if(Array.isArray(first)) {
    if(first[0]==="open") return prefix+evidenceList(first[1])+" 未接通";
    const layer=first[0]==="F"?"顶层":first[0]==="B"?"底层":"";
    if(first.includes("clearance")) return prefix+layer+"间距检查未通过";
    if(first.includes("boundary")) return prefix+layer+"边界检查未通过";
    if(first[0]==="direction") return prefix+"走线方向检查未通过";
    if(first[0]==="unused") return prefix+"存在未使用的线段";
  }
  const message=evidenceText(first);
  return message?prefix+message:"";
}
// Only interpret explicit failed checks. A requirement alone never establishes the cause.
function failedCheck(data,key="",depth=0) {
  if(!data||typeof data!=="object"||depth>4) return "";
  const target=briefText(data.net||data.ref||key);
  const prefix=target?target+" ":"";
  if(data.bus?.invalid?.length&&Array.isArray(data.bus.invalid))
    return evidenceList(data.bus.invalid)+"未通过总线检查";
  if(data.complete===false&&typeof data.checks?.front_pair==="boolean") return "未满足完整互连条件";
  for(const [field,label] of [["unconnected_nets","未接通"],["disconnected","未接通"],
      ["open_pads","存在未接通焊盘"],["invalid","未通过检查"],["failed_nets","未通过检查"]]) {
    const list=evidenceList(data[field]);
    if(list) return field==="open_pads"?prefix+label+" "+list:list+" "+label;
  }
  const error=checkError(target,data.errors);
  if(error) return error;
  const connected=num(data.connected),total=num(data.total);
  if(connected!==null&&connected>=0&&total>connected) return prefix+"已接通 "+connected+" / "+total+"，尚有 "+(total-connected)+" 处未接通";
  if(data.connected===false||data.trunk===false) return prefix+(data.trunk===false?"主干未接通":"未接通");
  if(data.esd_pads_connected===false) return prefix+"ESD 焊盘未全部接通";
  if(data.footprint_ok===false) return prefix+"封装检查未通过";
  if(data.on_board===false) return prefix+"板内位置检查未通过";
  if(data.ok===false||data.passed===false) {
    if(data.reason||data.message) return prefix+evidenceText(data.reason||data.message);
    if(num(data.distance)!==null&&num(data.limit)!==null&&+data.distance>+data.limit)
      return prefix+"与 "+(briefText(data.target)||"目标")+" 的距离 "+exactPoints(+data.distance)+" 超过上限 "+exactPoints(+data.limit);
    const measure=evidenceText(data.measurement);
    if(measure) return prefix+measure;
  }
  if(data.chains) {
    const failed=Object.keys(data.chains).filter(name=>data.chains[name]===false);
    if(failed.length) return evidenceList(failed)+" 连接链检查未通过";
  }
  if(data.checks) {
    const labels={front_pair:"顶层伴走",back_pair:"底层伴走",front_space:"顶层空置率",back_space:"底层空置率",bends:"转角"};
    const failed=Object.keys(labels).filter(name=>data.checks[name]===false);
    if(failed.length) return failed.map(name=>labels[name]).join("、")+"检查未通过";
  }
  for(const [name,part] of Object.entries(data).slice(0,80)) {
    if(!part||typeof part!=="object"||/^(errors|reason|method|anchors)$/.test(name)) continue;
    const child=failedCheck(part,Array.isArray(data)?key:name,depth+1);
    if(child) return child;
  }
  if(target&&(data.passed===false||data.ok===false)) return prefix+"检查未通过";
  return "";
}
// Some score files record the S2 gate at the top level instead of blocked_by.
function s2Prerequisite(p,r,rows) {
  if(!/^S2$/i.test(r.id)||r.original!==0) return "";
  const first=rows.find(row=>/^S1$/i.test(row.id));
  if(!first||!canAdopt(first)||first.original>=first.limit) return "";
  const data=p.data||{};
  const gate=data.S2_gate_open??data.s2_gate_open??data.s2_gate??data.S2_gate;
  if(gate!=null) return gate===false||gate==="closed"?first.id:"";
  const rule=(r.rule||"").replace(/\s/g,"");
  const required=rule.match(/S1满(\d+(?:\.\d+)?)分才/i);
  const full=required&&Number(required[1])===first.limit;
  const explicit=/S1(?:须|需|必须|达到|获得)?满分(?:后|才|方|时)|S1(?:未全过|未满分|不满分)[^。；]{0,10}(?:为0|不(?:允许|能|得|予)?(?:计|评)分|不得分|跳过)/i;
  return full||explicit.test(rule)?first.id:"";
}
function reviewPart(p,r,rows) {
  const raw=r.raw||{},e=raw.evidence??raw.stage??p.data?.evidence?.[r.id]??raw;
  const loss=canAdopt(r)?Math.max(0,+(r.limit-r.original).toFixed(6)):null;
  const name=briefText(r.title,34)||r.id;
  const score=loss===null?"":exactPoints(r.original)+" / "+exactPoints(r.limit);
  const part={id:r.id,name,loss,score,partial:loss>0&&r.original>0,targets:[],reason:"",blocked:""};
  if(p.mismatch||p.record.custom||p.blank) return {...part,score:"",loss:null};
  const cells=p.breakdown?.[r.id];
  const cell=Array.isArray(cells)?cells.filter(c=>c.max>c.score).sort((a,b)=>(b.max-b.score)-(a.max-a.score))[0]:null;
  const blocked=e.blocked_by??raw.blocked_by??s2Prerequisite(p,r,rows);
  if(blocked) {
    part.blocked=String(blocked);
    const previous=rows.find(row=>row.id===part.blocked);
    const label=briefText(previous?.title,28)||part.blocked;
    part.reason="前置项「"+label+"」"+(previous&&canAdopt(previous)&&previous.original<previous.limit?"未满分":"受限")+"，本项暂不计分";
    if(e.reason) part.reason+="。"+briefText(e.reason,55);
  } else if(loss>0) {
    const reason=raw.deduction_reason||e.deduction_reason||e.reason||raw.reason||raw.review?.reason||raw.comment||e.message;
    const target=briefText(e.net||e.ref||raw.net||raw.ref);
    let text=evidenceText(reason)||briefText(e);
    if(text&&target&&!text.includes(target)) text=target+" "+text;
    if(!text&&cell) text="例如 "+[cell.name,cell.why].filter(Boolean).join("，");
    if(!text) text=failedCheck(e)||(raw.items&&e!==raw?failedCheck(raw.items):"");
    part.reason=briefText(text,96);
  }
  // Archived labels such as D1 are scoring groups, not necessarily board references.
  if(Array.isArray(cells)) {
    part.targets=(cell?[cell]:cells).map(c=>c.net).filter(t=>typeof t==="string").slice(0,3);
  } else {
    const terms=[e.net,e.ref,raw.net,raw.ref,...(Array.isArray(e.nets)?e.nets.slice(0,3):[])];
    part.targets=terms.filter(t=>typeof t==="string");
    part.search=part.reason||r.rule||name;
  }
  return part;
}
function totalFinding(p,rows) {
  const data=p.data||{},total=p.original;
  if(!Number.isFinite(total)) return "";
  const complete=rows.length&&rows.every(canAdopt);
  const subtotal=complete?sum(rows.map(r=>r.original)):null;
  const difference=complete&&Math.abs(subtotal-total)>.011;
  const zero=[data.zero_reason,data.zero_reasons,data.zero_score_reason,data.fatal_errors,data.hard_failures,
    data.scope_failures,data.integrity?.failures,data.integrity?.errors,data.failure_reason,data.reason,
    data.integrity?.passed===false&&data.integrity.reason];
  const why=total===0?zero.map(evidenceText).find(Boolean):"";
  const cap=evidenceText(data.cap_reason||data.score_cap_reason);
  const prefix=difference?"分项合计 "+exactPoints(subtotal)+" 分，":"";
  if(total===0&&(why||difference)) {
    return prefix+"整卷机评为 0 分"+(why?"。机评记录为“"+briefText(why)+"”":"，请核对归零依据");
  }
  if(cap&&(!complete||subtotal>total)) return prefix+"机评封顶至 "+exactPoints(total)+" 分，"+briefText(cap);
  if(difference) return prefix+"整卷机评为 "+exactPoints(total)+" 分，请核对总分计算规则";
  return "";
}
function reviewGuide(p) {
  const rows=rules(p),parts=rows.map(r=>reviewPart(p,r,rows));
  const guide={parts,summary:"",fact:"",totalIssue:""};
  if(p.mismatch||p.record.custom||p.blank) {
    guide.summary=p.mismatch?"本卷文件与机评记录不匹配，请先核对版本。":
      p.blank?"当前为待评空卷。导入实际答卷后可查看分项和扣分依据。":"当前采用自定义评分项，请对照题目和板图逐项核实。";
    return guide;
  }
  const ranked=parts.filter(part=>part.loss>0).sort((a,b)=>b.loss-a.loss);
  const top=ranked[0];
  const totalIssue=totalFinding(p,rows);
  guide.totalIssue=totalIssue;
  if(totalIssue) {
    guide.fact=totalIssue+"。";
  } else if(top) {
    const parent=top.blocked&&parts.find(part=>part.id===top.blocked);
    const main=parent?.loss>0?parent:top;
    const dependent=ranked.find(part=>part.blocked===main.id&&part!==main);
    const describe=(part,size)=>"「"+part.name+"」少 "+exactPoints(part.loss)+" 分"+
      (part.reason?"，"+briefText(part.reason,size):"")+"。";
    guide.fact=describe(main,56);
    if(dependent) {
      guide.fact+="「"+dependent.name+"」因前置条件未满足被跳过，两项合计少 "+exactPoints(main.loss+dependent.loss)+" 分。";
    }
    const remaining=ranked.filter(part=>part!==main&&!part.blocked);
    const other=remaining.find(part=>part.reason)||remaining[0];
    // Shared zeroes often hide the single subscore that explains what did work.
    const partial=remaining.find(part=>part.partial);
    if(!dependent&&!main.partial&&!other?.partial&&partial) {
      guide.fact+="「"+partial.name+"」得 "+partial.score+" 分"+(partial.reason?"，"+briefText(partial.reason,36):"")+"。";
    } else if(other&&(!dependent||other.reason)) {
      guide.fact+=describe(other,36);
    }
  } else if(parts.length&&parts.every(part=>part.loss===0)) {
    guide.fact="本卷各分项机评均为满分。";
  }
  guide.summary=guide.fact;
  if(!guide.fact) guide.summary="本卷缺少完整的分项机评，请对照评分要求和板图逐项判断。";
  else if(!totalIssue&&top&&!top.reason) guide.summary+="主要失分项未给出具体原因，请核对测量明细。";
  else if(!totalIssue&&!top) guide.summary+="请抽查关键连接与设计约束，写明核验对象和结果。";
  return guide;
}

function reviewPanel(guide,proposal) {
  const links=guide.parts.map((part,i)=>{
    let status=part.loss===0?"满分":"";
    if(part.loss>0) status="−"+exactPoints(part.loss);
    if(part.blocked) status="暂不计分";
    return `<button data-jump="${i}" title="转到${escapeHTML(part.name)}"><span class="clip">${escapeHTML(part.name)}</span>
      <b class="${part.loss?"warn":"accent"}">${status}</b></button>`;
  });
  return `<section class="box review" aria-label="阅卷提示">
    <div class="row wrap"><h3>阅卷提示</h3><small class="grow">${proposal?.entries?"PCB 快审建议":"机评依据"}</small>
      <button class="wholeTemplate link">${icon("edit")}整卷评语模板</button></div>
    ${adviceHeader(proposal,guide)}
    <div class="reviewNav">${proposal?.entries?"<small>机评分项</small>":""}${links.join("")}</div>
    <div class="locations" data-targets="all"></div>
  </section>`;
}
function partHint(part,i) {
  let message=part.reason;
  if(part.loss>0&&!message) message="机评未提供具体扣分原因，请对照本项要求和测量明细核实";
  const state=part.blocked?"前置条件":part.loss>0?"机评少 "+exactPoints(part.loss)+" 分":"";
  return `${state?`<p class="reason"><strong class="warn">${state}</strong>${escapeHTML(message)}</p>`:""}
    <div class="locations" data-targets="${i}"></div>`;
}
// Resolve names against the answer board itself, including unique hierarchical net names.
function syncReviewTargets(guide) {
  if(!geometry||tab!=="grade"||visibleBoard?.owner!==paper||paper.mismatch||paper.record.custom) return;
  const view=visibleBoard,owner=paper;
  const names=geometry.names,shortNames=new Map();
  for(const [key,name] of names) {
    const tail=key.split("/").pop();
    shortNames.set(tail,shortNames.has(tail)?null:name);
  }
  guide??=reviewGuide(owner);
  function targets(part) {
    const words=part.search?.match(/\+?[a-zA-Z0-9][a-zA-Z0-9_+~-]*/g)||[];
    const found=new Set();
    for(const term of [...part.targets,...words.filter(w=>w.length>1&&/[a-zA-Z]/.test(w))]) {
      const key=term.trim().toUpperCase();
      const hit=names.get(key)||shortNames.get(key);
      if(hit) found.add(hit);
      else if(key.endsWith("_")&&part.targets.includes(term)) {
        for(const [tail,full] of shortNames) {
          if(full&&tail.startsWith(key)) found.add(full);
          if(found.size===3) break;
        }
      }
      if(found.size>=3) break;
    }
    return [...found];
  }
  const proposal=quickProposal(task,owner,guide);
  const byPart=guide.parts.map((part,i)=>{
    const entry=proposal?.entries?.[i];
    // In old score sheets labels like D1 mean a group. Use their explicit net bindings.
    if(!entry||owner.breakdown) return targets(part);
    return targets({...part,search:entry.note+" "+(part.search||"")});
  });
  const focus=guide.parts.map((part,i)=>({part,names:byPart[i]})).filter(x=>x.part.loss>0)
    .sort((a,b)=>Number(!!a.part.blocked)-Number(!!b.part.blocked)||b.part.loss-a.part.loss);
  const headline=targets({search:(owner.breakdown?"":proposal?.overall||"")+" "+guide.totalIssue,targets:[]});
  const primary=focus.map(x=>x.names[0]).filter(Boolean);
  const highlights=[...new Set([...headline,...primary,...focus.flatMap(x=>x.names)])].slice(0,4);
  for(const area of $("sheet").querySelectorAll(".locations")) {
    const key=area.dataset.targets;
    const matches=key==="all"?highlights:byPart[+key];
    area.replaceChildren();
    if(!matches?.length) continue;
    const label=document.createElement("small");
    label.textContent="板上定位";
    area.append(label);
    for(const name of matches) {
      const btn=document.createElement("button");
      btn.innerHTML=icon("target")+escapeHTML(name);
      btn.title=geometry.pads.some(pad=>pad.ref===name)?"定位 "+name+" 及关联网络":"定位当前答卷的 "+name;
      btn.onclick=async()=>{
        fold(false);
        if(visibleBoard!==view) {
          $("boardSelect").value=String(boards.indexOf(view));
          await loadBoard(view);
        }
        if(owner!==paper||visibleBoard!==view||!geometry) return;
        focusNet(name);
      };
      area.append(btn);
    }
  }
}
function reviewTemplates(guide,part) {
  const choices=[];
  if(!part) {
    if(guide.totalIssue) {
      choices.push(["总分复核","整卷归零或封顶的处理是否符合问题的严重程度？哪些走线受影响，哪些局部成果仍值得肯定？"]);
    }
    if(guide.parts.some(p=>p.blocked)) {
      choices.push(["前置条件","前一项未通过就暂停下一项计分，是否合理？结合本卷的断点或已完成的局部走线说明。"]);
    }
    choices.push(
      ["分值分配","哪项分值与实际影响相称，哪项偏重或偏轻？举一处走线说明这份板做得怎么样。"],
      ["给分依据","哪条评分标准能反映走线质量？对照实际焊盘、走线或过孔，说明这卷的给分是否恰当。"],
      ["遗漏或误判","评分标准漏掉了什么，或机评把哪里判错了？结合具体网络说明实际走线和应给的分数。"]
    );
    return choices;
  }
  if(part.blocked) {
    choices.push(["前置条件","哪项还没通过？请说明它为什么会影响本项计分，以及该先复查哪里。"]);
  }
  if(part.loss>0) {
    choices.push(["扣分依据","指出具体位号、网络或板层，说明哪处不符合要求、影响了什么。"]);
  }
  choices.push(
    ["完成情况","写明检查对象、已完成的部分、尚存问题及给分依据。"],
    ["调整评分","写出机评与板上实际情况的差别、建议分值及依据。"],
    ["证据不足","写明无法确认的对象、缺少的测量或图证，以及如何复核。"]
  );
  return choices;
}

function sameReference(text,reference) {
  const clean=s=>s.normalize("NFKC").replace(/\s+/g,"").replace(/[。.!！?？]+$/,"");
  if(!reference||!text) return false;
  const input=clean(text);
  if(!input) return false;
  return input===clean(reference)||reference.split(/\r?\n/).some(line=>clean(line)===input);
}

function rejectReference(event,previous,reference) {
  const field=event.target;
  if(!reference||event.isComposing) return false;
  if(!sameReference(event.data,reference)&&!sameReference(field.value,reference)) return false;
  if(sameReference(previous,reference)) return false;
  field.value=previous;
  tell("请用自己的话转述板上发现和给分理由。");
  return true;
}

function openReviewTemplate(guide,reference,index) {
  const part=guide.parts[index],owner=paper;
  const target=part?$("sheet").querySelectorAll(".edit textarea")[index]:$("overall");
  const choices=reviewTemplates(guide,part);
  const context=reference||(part?part.reason:guide.fact);
  const label=part?"分项评语":"整卷评语";
  const example=!part&&reference?overallReference(reference):
    context?`<div class="draft"><small>${reference?"评语参考":"机评依据"}</small><p>${escapeHTML(context)}</p></div>`:"";
  dialog("选择"+label+"模板",`<div class="stack templates">
    <div class="row wrap"><b>${escapeHTML(owner.name)}</b><small>${escapeHTML(part?.name||"整卷")}</small></div>
    ${example}
    <div class="row wrap modes">${choices.map(([name])=>`<button>${name}</button>`).join("")}</div>
    <label for="expertObservation"><strong>${part?"你的复核意见":"你对评分标准和实际走线的评价"}</strong></label>
    <p id="writingPrompt"></p>
    <textarea rows="3" id="expertObservation" placeholder="用自己的话写下判断和依据"></textarea>
    <small class="warn" id="rewriteHint" hidden>请用自己的话转述后再写入。</small>
    <div class="row wrap"><small class="grow">${target.value?"原评语会保留，另起一行追加。":"仅写入你填写的复核意见。"}</small>
      <button id="cancelDraft">取消</button><button id="applyDraft" class="primary" disabled>${target.value?"追加到":"写入"}${label}</button></div>
  </div>`,"templateDialog");
  const input=$("expertObservation"),apply=$("applyDraft");
  const buttons=$("content").querySelectorAll(".modes button");
  buttons.forEach((button,i)=>button.onclick=()=>{
    buttons.forEach((b,j)=>b.setAttribute("aria-pressed",String(i===j)));
    $("writingPrompt").textContent=choices[i][1];
  });
  buttons[0].click();
  input.oninput=()=>{
    const copied=sameReference(input.value,context);
    $("rewriteHint").hidden=!copied;
    apply.disabled=copied||!input.value.trim();
  };
  $("cancelDraft").onclick=closeDialog;
  apply.onclick=()=>{
    const text=input.value.trim();
    if(!text||sameReference(text,context)||owner!==paper||!target.isConnected) return;
    target.value+=(target.value?"\n":"")+text;
    target.dispatchEvent(new Event("input",{bubbles:true}));
    closeDialog();
    target.focus();
    target.setSelectionRange(target.value.length,target.value.length);
    target.scrollIntoView({block:"nearest"});
  };
}
function bindReviewGuide(guide,proposal) {
  const articles=$("sheet").querySelectorAll(".item");
  $("sheet").querySelectorAll("[data-jump]").forEach(button=>button.onclick=()=>{
    const article=articles[+button.dataset.jump];
    article.scrollIntoView({block:"start"});
    article.querySelector(".score").focus({preventScroll:true});
  });
  $("sheet").querySelectorAll(".wholeTemplate").forEach(button=>button.onclick=()=>openReviewTemplate(guide,proposal?.overall));
  articles.forEach((article,i)=>{
    article.querySelector(".partTemplate").onclick=()=>openReviewTemplate(guide,proposal?.entries?.[i].note,i);
  });
  syncReviewTargets(guide);
}
function checkReviewRepeat() {
  const text=paper.record.overall.trim();
  const other=text&&activePapers().find(p=>p!==paper&&p.record.overall.trim()===text);
  $("repeatedNote").hidden=!other;
  if(other) $("repeatedNote").textContent="整卷评语与「"+other.name+"」相同，请核对本卷的失分点和板上证据。";
}
