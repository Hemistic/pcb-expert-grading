"use strict";
// Only a bound review packet can supply scores. The browser never calls a model.
function matchedAdvice(t,p) {
  if(p.blank||p.mismatch||p.record.custom||p.boards.length!==1) return null;
  if(t.demo) return p.exampleAdvice;
  const cards=t.source?.bound?.advice;
  if(!Array.isArray(cards)||!p.hashes[0]||!p.scoreHash) return null;
  return cards.find(a=>a.root===t.root&&a.trial===p.name&&a.board===p.hashes[0]&&a.score===p.scoreHash);
}

function quickProposal(t,p) {
  const card=matchedAdvice(t,p);
  if(!card) return null;
  const rows=rules(p),max=sum(rows.map(r=>r.limit));
  const validText=s=>typeof s==="string"&&s.trim();
  const entries=rows.map(r=>card.items?.[r.id]);
  const complete=card.items&&Object.keys(card.items).length===rows.length&&
    entries.every((item,i)=>item&&Number.isFinite(item.score)&&item.score>=0&&
      item.score<=rows[i].limit&&validText(item.note));
  if(!complete||!validText(card.overall)||!validText(card.evidence))
    return {problem:"快审分项与本卷不一致，请重新核对。"};
  const subtotal=sum(entries.map(item=>item.score));
  const adjusted=Math.abs(subtotal-card.total)>=.000051;
  if(!Number.isFinite(card.total)||card.total<0||card.total>max||!max||
     adjusted&&(!validText(card.override)||card.total>subtotal)) {
    return {problem:"快审总分与分项不符，请复核整卷计分依据。"};
  }
  // Use actual item precision, including partial awards from archived assessments.
  const total=adjusted?card.total:subtotal;
  const bound=p.max/20;
  const comparable=Number.isFinite(p.original)&&p.original>=0&&p.original<=p.max&&
    Math.abs(max-p.max)<1e-6&&rows.every(canAdopt);
  const gap=comparable?Math.abs(subjectiveDifference(total,p.original)):null;
  const allowed=comparable&&gap<=bound;
  let status="缺少可比的机评或满分不一致，请手动给分。";
  if(comparable) {
    const sign=total>p.original?"+":"−";
    status="较机评 "+sign+exactPoints(gap)+" 分";
    if(gap<.000051) status=gap?"与机评仅有舍入差异":"与机评同分";
    status+=allowed?" · 分差上限 "+exactPoints(bound)+" 分（5%）":" · 超过满分的 5%，请手动复核";
  }
  return {entries,total,adjusted,allowed,status,overall:card.overall,override:card.override,evidence:card.evidence};
}

function adviceHeader(proposal,guide) {
  if(!proposal) return "<p>"+escapeHTML(guide.summary)+"</p>";
  if(proposal.problem) return '<p class="warn">'+escapeHTML(proposal.problem)+'</p><p>'+escapeHTML(guide.summary)+'</p>';
  const heading=proposal.allowed?"建议总分":"分差复核";
  return `<div class="adviceSummary">
    <div class="row wrap"><b>${heading} ${fmt(proposal.total)}</b>
      <span class="${proposal.allowed?"muted":"warn"}">${escapeHTML(proposal.status)}</span>
      <span class="grow"></span><button class="primary" data-accept="all"></button></div>
    <p>${escapeHTML(proposal.overall)}</p>
    ${proposal.override?`<p class="warn">${escapeHTML(proposal.override)}</p>`:""}
    <details><summary>核查依据与机评明细</summary>
      <p>${escapeHTML(proposal.evidence)}</p><p>${escapeHTML(guide.summary)}</p></details>
    </div>`;
}

function adviceLine(proposal,i) {
  if(!proposal?.entries) return "";
  const final=i==="final";
  const item=final?{note:proposal.overall,score:proposal.total}:proposal.entries[i];
  const label=final?"建议终评":"建议评语";
  return `<div class="adviceLine">
    <div class="row wrap"><b>${label}</b>
      ${proposal.allowed?`<span>建议 ${fmt(item.score)} 分</span>`:""}
      <span class="grow"></span><button class="link" data-accept="${i}"></button></div>
    <p>${escapeHTML(item.note)}</p></div>`;
}

// Produce a plan from the latest fields on every click. Never overwrite an expert edit.
function advicePlan(p,proposal,scope) {
  const edits=[];
  const record=p.record;
  const all=scope==="all",final=scope==="final";
  const conflict=record.items.some((item,i)=>item.value!==""&&num(item.value)!==proposal.entries[i].score);
  const canScore=proposal.allowed&&!conflict&&
    (record.adjusted===""||num(record.adjusted)===proposal.total);
  const add=(object,key,value)=>edits.push({object,key,value});
  if(!final) {
    proposal.entries.forEach((entry,i)=>{
      if(!all&&i!==Number(scope)) return;
      const item=record.items[i];
      if(canScore&&item.value===""&&(!proposal.adjusted||all)) add(item,"value",String(entry.score));
      if(!item.note.trim()) add(item,"note",entry.note);
    });
  }
  if((all||final)&&!record.overall.trim()) add(record,"overall",proposal.overall);
  if(all&&canScore&&proposal.adjusted&&record.adjusted==="") add(record,"adjusted",String(proposal.total));
  const scores=edits.some(e=>e.key==="value"||e.key==="adjusted");
  return {edits,scores,conflict:proposal.allowed&&!canScore};
}

function bindAdvice(proposal) {
  if(!proposal?.entries) return;
  const owner=paper,buttons=$("sheet").querySelectorAll("[data-accept]");
  function refresh() {
    for(const button of buttons) {
      const scope=button.dataset.accept;
      const plan=advicePlan(owner,proposal,scope);
      button.disabled=!plan.edits.length;
      button.title=plan.conflict?"已填分数与建议不同，仅补空白评语":"保留已填内容，仅补空白项";
      if(!plan.edits.length) button.textContent="已填写";
      else if(scope==="all") button.textContent=plan.scores?"一键采用整卷建议":"补齐空白评语";
      else if(scope==="final") button.textContent="采用终评";
      else button.textContent=plan.scores?"采用本项建议":"采用评语";
    }
  }
  for(const button of buttons) {
    button.onclick=()=>{
      if(owner!==paper||!button.isConnected) return;
      const {edits,scores}=advicePlan(owner,proposal,button.dataset.accept);
      if(!edits.length) return;
      for(const {object,key,value} of edits) object[key]=value;
      if(scores) delete owner.record.history;
      owner.record.assisted=true;
      const prev=$("scroll").scrollTop;
      save(owner);
      paintSheet();
      $("scroll").scrollTop=prev;
      tell(scores?"建议已填入空白项，可继续修改。":"已补充空白评语。");
    };
  }
  $("sheet").oninput=refresh;
  refresh();
}
