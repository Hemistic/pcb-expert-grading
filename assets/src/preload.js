"use strict";
async function inflateReview(encoded) {
  const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(encoded):Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
  const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Older assignments store reference boards and trial PCBs as ranges in a shared pool.
let lastPool;
function archivedBoard(material,board) {
  return entry(board.path,board.size,async()=>{
    if(lastPool?.material!==material) lastPool={material,data:inflateReview(material.pool)};
    const pool=await lastPool.data;
    const data=new Uint8Array(board.size);
    let offset=0;
    for(let i=0;i<board.parts.length;i+=2) {
      const start=board.parts[i],length=board.parts[i+1];
      data.set(pool.subarray(start,start+length),offset);
      offset+=length;
    }
    if(offset!==board.size||await digest(data)!==board.sha) throw Error("板图校验失败 "+board.path);
    return data;
  });
}
function reviewJSON(path,record) {
  const data=encoder.encode(JSON.stringify(record,null,2));
  return entry(path,data.length,async()=>data);
}
async function bindArchive(t,material) {
  const original=JSON.parse(utf8.decode(await inflateReview(material.catalog)));
  if(original.root!==t.root||original.configHash!==t.configHash||original.version!==t.version||
     original.instruction.trim()!==t.instruction.trim()) throw Error("答卷与题目版本不符 "+t.root);
  const {id,title,key,criteria,reference,scoring,start,gold,empty}=original;
  Object.assign(t,{id,title,key,reference,scorer:scoring,archived:true,empty});
  t.start=[archivedBoard(material,start)];
  t.gold=[archivedBoard(material,gold)];
  t.files.push(...t.start,...t.gold);
  t.refScore=reviewJSON("gold/score.json",reference);
  const template=reference.rubric_points||reference.points;
  t.template=criteria.map(row=>({...row,original:template[row.id]}));
  t.groups=[];
  for(const p of original.papers) {
    p.hashes=p.boards.map(b=>b.sha);
    p.boards=p.boards.map(b=>archivedBoard(material,b));
    const base="submission/"+p.name+"/";
    p.files=[...p.boards,reviewJSON(base+"复评记录.json",p.data),
      reviewJSON(base+"交卷记录.json",p.receipt),reviewJSON(base+"复评来源.json",p.run)];
    const values=p.data.rubric_points||p.data.points;
    p.rows=criteria.map(row=>({...row,original:values[row.id],raw:p.breakdown[row.id]}));
    p.original=p.data.score;
    p.scoreHash=p.run.assessment_sha256;
    p.expected=boardHash(p.run.board_sha256);
    p.mismatch=!p.expected||p.hashes[0]!==p.expected;
    p.reward=p.data.reward??null;
    p.max=100;
    p.record=freshRecord(p);
    await restoreDraft(t,p);
    t.papers.push(p);
  }
}
async function openPreloaded() {
  const data=$("reviewData");
  if(!data.textContent) return;
  $("veil").hidden=false;
  $("veil").textContent="正在打开本批题目…";
  try {
    const bound=JSON.parse(data.textContent);
    data.textContent="";
    const advice=$("reviewAdvice");
    if(advice.textContent) {
      bound.advice=JSON.parse(advice.textContent);
      advice.textContent="";
    }
    const list=bound.files.map(([name,size,value])=>entry(name,size,()=>inflateReview(value)));
    delete bound.files;
    await importEntries([],false,[{name:bound.folder,list,bound}]);
  } finally {
    $("veil").hidden=true;
  }
}
function batchTasks() {
  return task?.source?.bound ? tasks.filter(t=>t.source===task.source) : [];
}
function taskLabel(t) {
  const id=t.root?.match(/(?:^|\/)tasks\/(\d+)\/$/)?.[1]||t.id;
  return /^\d+$/.test(id)?"第 "+Number(id)+" 题":id;
}
function updateTaskProgress() {
  for(const [i,button] of Array.from($("taskNav").children).entries()) {
    const t=tasks[i];
    const papers=activePapers(t).filter(p=>!p.blank);
    button.querySelector("small").textContent=papers.filter(p=>stats(p).complete).length+" / "+papers.length;
    button.setAttribute("aria-pressed",String(t===task));
  }
}
function batchNavigation() {
  const nav=$("taskNav");
  nav.replaceChildren();
  const batch=batchTasks();
  nav.hidden=batch.length<2||batch.length>5;
  if(nav.hidden) return;
  for(const t of batch) {
    const button=document.createElement("button");
    button.innerHTML="<b>"+escapeHTML(taskLabel(t))+"</b><small></small>";
    button.title=t.title;
    button.onclick=()=>{if(t!==task) selectTask(t)};
    nav.append(button);
  }
  updateTaskProgress();
}

function markScore(x) {
  return x.score<=0?"empty":x.score+1e-6>=x.max?"full":"some";
}
const exactPoints=x=>Number.isFinite(x)?String(+x.toFixed(6)):"—";
function costTable(p,r,expand) {
  const cells=p.breakdown[r.id];
  const hits=cells.filter(x=>x.score>0).length;
  const missed=cells.filter(x=>x.score+1e-6<x.max).length;
  const rows=cells.map(x=>{
    const label=x.net?`<button type="button" class="link" data-locate="${escapeHTML(x.net)}" title="在当前看板定位 ${escapeHTML(x.net)}">${escapeHTML(x.name)}</button>`:escapeHTML(x.name);
    return `<tr class="${markScore(x)}"><td>${label}</td><td>${escapeHTML(x.why)}</td>
      <td class="amount"><strong>${exactPoints(x.score)}</strong>${x.max===0?"（额外扣分）":" / "+exactPoints(x.max)}</td></tr>`;
  }).join("");
  return `<div class="cost" data-mode="all">
      <div class="row wrap costhead">
        <b>复评明细</b>
        <button data-set="all" aria-pressed="true">全部 ${cells.length}</button>
        <button data-set="earned" aria-pressed="false" ${hits?"":"disabled"}>得分 ${hits}</button>
        <button data-set="lost" aria-pressed="false" ${missed?"":"disabled"}>扣分 ${missed}</button>
        <span class="grow"></span><b class="costloss">${Math.abs(r.limit-r.original)<.00001?"本项满分":"扣 "+exactPoints(r.limit-r.original)+" 分"}</b>
      </div>
      <div class="costbody ${expand?"expanded":""}"><table><thead><tr><th>检查对象</th><th>测量与给分依据</th><th>得分 / 满分</th></tr></thead><tbody>${rows}</tbody></table></div>
      ${cells.length>5?`<button class="link resize-cost">${expand?"收起明细":"展开全部明细"}</button>`:""}
    </div>`;
}
$("sheet").addEventListener("click",event=>{
  const btn=event.target.closest("button");
  const box=btn?.closest(".cost");
  if(!box) return;
  if(btn.dataset.locate) {
    fold(false);
    if(!geometry) {tell("请等板图加载完成后再定位");return}
    layer="";renderLayers();focusNet(btn.dataset.locate);
    return;
  }
  const body=box.querySelector(".costbody");
  if(btn.dataset.set) {
    box.dataset.mode=btn.dataset.set;
    body.scrollTop=0;
    for(const b of box.querySelectorAll("[data-set]")) b.setAttribute("aria-pressed",String(b===btn));
  }
  if(btn.classList.contains("resize-cost")) {
    btn.textContent=body.classList.toggle("expanded")?"收起明细":"展开全部明细";
  }
});
