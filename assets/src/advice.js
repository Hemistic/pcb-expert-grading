"use strict";
// Only a bound review packet can supply scores. The browser never calls a model.
function matchedAdvice(t,p) {
  if(p.blank||p.mismatch||p.record.custom||p.boards.length!==1) return null;
  if(t.demo) return p.exampleAdvice;
  const cards=t.source?.bound?.advice;
  if(!Array.isArray(cards)||!p.hashes[0]||!p.scoreHash) return null;
  return cards.find(a=>a.root===t.root&&a.trial===p.name&&a.board===p.hashes[0]&&a.score===p.scoreHash);
}

// Older packets can contain partial points. Round the sum once and give the
// remaining points to the largest fractions, using rubric order for ties.
function integerEntries(rows,entries,target) {
  const rounded=entries.map(item=>({...item,score:Math.floor(item.score)}));
  const remaining=target-sum(rounded.map(item=>item.score));
  const candidates=entries.map((item,i)=>({i,fraction:subjectiveDifference(item.score,rounded[i].score)}))
    .filter(({i,fraction})=>fraction>0&&rounded[i].score+1<=rows[i].limit)
    .sort((a,b)=>b.fraction-a.fraction);
  for(const {i} of candidates.slice(0,remaining)) rounded[i].score++;
  return rounded;
}

function quickProposal(t,p,guide) {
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
  const bound=p.max/20;
  const comparable=Number.isFinite(p.original)&&p.original>=0&&p.original<=p.max&&
    Math.abs(max-p.max)<1e-6&&rows.every(canAdopt);
  const inRange=value=>comparable&&Math.abs(subjectiveDifference(value,p.original))<=bound;
  const originalAllowed=inRange(adjusted?card.total:subtotal);
  let target=Math.round(subtotal);
  if(!adjusted&&originalAllowed&&!inRange(target)) {
    // At a 5% boundary only the other adjacent integer may be admissible.
    target=target>subtotal?Math.floor(subtotal):Math.ceil(subtotal);
  }
  const rounded=integerEntries(rows,entries,target);
  const second=rows.findIndex(row=>/^S2$/i.test(row.id));
  if(second>=0&&rounded[second].score===0) {
    const part=(guide||reviewGuide(p)).parts[second];
    const first=rows.findIndex(row=>/^S1$/i.test(row.id));
    if(first>=0&&part.blocked===rows[first].id&&!/S1\b/i.test(rounded[second].note)) {
      const cause=rows[first].original<rows[first].limit?"S1 未满分":"S1 的前置检查未通过";
      rounded[second].note=cause+"，S2 暂不计分。"+rounded[first].note;
    }
  }
  const points=sum(rounded.map(item=>item.score));
  const total=adjusted?Math.min(points,Math.floor(card.total)):points;
  const allowed=originalAllowed&&inRange(total);
  let status="缺少可比的机评或满分不一致，请手动给分。";
  if(comparable) {
    if(!originalAllowed) status="原建议与机评相差超过满分的 5%，请手动复核";
    else if(!allowed) status="取整后分差超过满分的 5%，请手动复核";
    else if(total===p.original) status="与机评同分";
    else status=(total>p.original?"高于":"低于")+"机评，分差在满分的 5% 以内";
  }
  return {entries:rounded,total,adjusted,allowed,status,overall:card.overall,override:card.override,evidence:card.evidence};
}

function adviceHeader(proposal,guide) {
  if(!proposal) return "<p>"+escapeHTML(guide.summary)+"</p>";
  if(proposal.problem) return '<p class="warn">'+escapeHTML(proposal.problem)+'</p><p>'+escapeHTML(guide.summary)+'</p>';
  const heading=proposal.allowed?"建议总分":"分差复核";
  return `<div class="adviceSummary">
    <div class="row wrap"><b>${heading} ${fmt(proposal.total)}</b>
      <span class="${proposal.allowed?"muted":"warn"}">${escapeHTML(proposal.status)}</span>
      ${proposal.allowed?'<span class="grow"></span><button class="primary" data-accept="all">一键采用评分</button>':""}</div>
    <p>${escapeHTML(guide.summary)}</p>
    ${proposal.override?`<p class="warn">${escapeHTML(proposal.override)}</p>`:""}
    <details><summary>快审核查依据</summary><p>${escapeHTML(proposal.evidence)}</p></details>
    <small>分项评语和终评仅供参考，请核对板图后用自己的话填写。</small>
    </div>`;
}

function overallReference(text) {
  const parts=text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  // Earlier packets have a single free-form comment.
  if(parts.length!==2) return `<div class="adviceLine"><b>终评参考</b><p>${escapeHTML(text)}</p></div>`;
  return `<div class="adviceLine overallReference" role="group" aria-label="终评参考">
    <div><b>评分标准是否合理</b><p>${escapeHTML(parts[0])}</p></div>
    <div><b>板上走线质量</b><p>${escapeHTML(parts[1])}</p></div>
  </div>`;
}

function adviceLine(proposal,i) {
  if(!proposal?.entries) return "";
  return `<div class="adviceLine"><b>评语参考</b><p>${escapeHTML(proposal.entries[i].note)}</p></div>`;
}

function scoreSuggestion(proposal,i) {
  if(!proposal?.allowed) return "";
  const text="建议 "+fmt(proposal.entries[i].score)+" 分";
  if(proposal.adjusted) return '<span class="muted">'+text+'（整卷采用）</span>';
  return `<button class="link" data-accept="${i}">采用${text}</button>`;
}

// Recheck score conflicts on each click. The plan only addresses numeric fields.
function advicePlan(p,proposal,scope) {
  const record=p.record,all=scope==="all";
  const conflict=record.items.some((item,i)=>item.value!==""&&num(item.value)!==proposal.entries[i].score)||
    (record.adjusted!==""&&num(record.adjusted)!==proposal.total);
  const indices=[];
  if(!proposal.allowed||conflict||(!all&&proposal.adjusted)) return {indices,conflict};
  record.items.forEach((item,i)=>{
    if(item.value===""&&(all||String(i)===scope)) indices.push(i);
  });
  const adjust=all&&proposal.adjusted&&record.adjusted==="";
  return {indices,adjust,conflict};
}

function bindAdvice(proposal) {
  if(!proposal?.allowed) return;
  const owner=paper,buttons=$("sheet").querySelectorAll("[data-accept]");
  const fields=$("sheet").querySelectorAll(".score");
  function refresh() {
    for(const button of buttons) {
      const plan=advicePlan(owner,proposal,button.dataset.accept);
      button.disabled=!plan.indices.length&&!plan.adjust;
      button.title=plan.conflict?"已有评分与建议不同，请手动复核":button.disabled?"分数已填写":"仅填写空白分数";
    }
  }
  for(const button of buttons) {
    button.onclick=()=>{
      if(owner!==paper||!button.isConnected) return;
      const {indices,adjust}=advicePlan(owner,proposal,button.dataset.accept);
      if(!indices.length&&!adjust) return;
      for(const i of indices) {
        fields[i].value=owner.record.items[i].value=String(proposal.entries[i].score);
      }
      if(adjust) $("adjusted").value=owner.record.adjusted=String(proposal.total);
      delete owner.record.history;
      owner.record.assisted=true;
      storeChange();
      refresh();
      tell("已填入建议分。请用自己的话填写评语。");
    };
  }
  $("sheet").oninput=refresh;
  refresh();
}
