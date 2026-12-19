"use strict";
// The offline page and the receiving scripts use the same expressions.
function languageRules(id) {
  return new RegExp($(id).textContent.trim().split(/\r?\n/).join("|"),"iu");
}
const reviewLanguage=languageRules("reviewLanguageRules");
const acceptanceRules=languageRules("expertAcceptanceRules");

function visibleText(text) {
  return text.replace(/data:image\/png;base64,[a-zA-Z0-9+/=]+/g,"")
    .normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff]/g,"").replace(/\\_/g,"_").replace(/<br>/gi," ")
    .replace(/\s+/g," ");
}

function unrelatedText(text) {
  return reviewLanguage.test(visibleText(text));
}

function acceptanceConflict(text) {
  return acceptanceRules.test(visibleText(text).replace(/\s+/g,""));
}

function checkedText(text,where) {
  const visible=visibleText(text);
  if(acceptanceRules.test(visible.replace(/\s+/g,""))) {
    throw Error(where+" 与专家工程验收结论冲突。请保留实测问题和评分依据，核对整板验收措辞。");
  }
  if(reviewLanguage.test(visible)) {
    throw Error(where+" 含填写过程或与工程判断无关的表述。请核对原文，只保留板上事实、评分依据和处置意见。");
  }
  return text;
}

function hasParagraphBreak(text) {
  return /[\r\n\v\f\x85\u2028\u2029]|<br\s*\/?>/i.test(text.trim());
}

function checkComment(text,where) {
  checkedText(text,where);
  if(hasParagraphBreak(text)) {
    throw Error(where+" 请写成一段话，保留给分判断和主要原因。");
  }
}

function checkPaperLanguage(p) {
  checkComment(p.record.overall,p.name+" · 整卷评语");
  p.record.items.forEach((item,i)=>{
    const field=p.name+" · 第 "+(i+1)+" 项";
    checkComment(item.note,field+" · 评语");
    item.photos.forEach((pic,j)=>{
      const image=field+" · 图 "+(j+1)+" ";
      checkedText(pic.caption,image+"说明");
      checkedText(pic.source,image+"来源");
    });
  });
  for(const row of p.record.custom||[]) {
    checkedText(row.title,p.name+" · 分项名称");
    checkedText(row.rule??"",p.name+" · 评分依据");
  }
}
