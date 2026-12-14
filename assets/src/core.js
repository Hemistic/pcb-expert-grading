"use strict";
const $ = id => document.getElementById(id);
const icons = {
  book:"M12 6C8 3 4 4 2 5v15c3-1 6-1 10 1 4-2 7-2 10-1V5c-2-1-6-2-10 1v15",
  folder:"M3 20h18a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1h-9L9 4H3a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1zM2 10h20",
  download:"M12 3v12m-5-5 5 5 5-5M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4",
  upload:"M12 16V3m-5 5 5-5 5 5M3 14v5a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5",
  zip:"M6 2h9l5 5v15H4V2h2M15 2v6h5M9 3h2M11 6h2M9 9h2M11 12h2M9 15h3v3H9z",
  help:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 4 3c-1 .5-1 1-1 2m0 3h.01",
  layers:"m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  arrow:"M4 12h16m-6-6 6 6-6 6",plus:"M4 12h16M12 4v16",minus:"M4 12h16",
  up:"m5 15 7-7 7 7",down:"m5 9 7 7 7-7",x:"M6 6l12 12M18 6 6 18",
  target:"M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M12 2v5m0 10v5M2 12h5m10 0h5M12 12h.1",
  fit:"M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5M8 9h8v6H8z",
  expand:"M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5",
  check:"m4 12 5 5 11-11",edit:"m4 16 12-12a3 3 0 0 1 4 4L8 20l-5 1zM14 6l4 4",
  camera:"M3 7h4l2-3h6l2 3h4v13H3zM16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  image:"M3 3h18v18H3zM3 18l6-6 4 4 3-3 5 5M16 8a1 1 0 1 1-2 0 1 1 0 1 1 2 0",
  file:"M5 2h9l5 5v15H5zM14 2v6h5M8 12h8M8 16h6",
  table:"M3 4h18v16H3zM3 10h18M3 15h18M10 4v16"
};
const icon = name => '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+icons[name]+'"/></svg>';
document.querySelectorAll("[data-icon]").forEach(el=>{
  if(el.tagName==="I") el.outerHTML=icon(el.dataset.icon);
  else el.insertAdjacentHTML("afterbegin",icon(el.dataset.icon));
});
const escapeHTML = value => String(value??"").replace(/[&<>"']/g,s=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[s]));
const fmt = n => Number.isFinite(n) ? String(+n.toFixed(2)) : "—";
const num = n => (typeof n==="number"||typeof n==="string"&&n.trim()) && Number.isFinite(+n) ? +n : null;
// Rubrics can divide a point equally across many checks.
const sum = list => Number(list.reduce((a,b)=>a+b,0).toPrecision(15));
const last = path => path.split("/").pop();
const parent = path => path.slice(0,path.lastIndexOf("/")+1);
const collate = new Intl.Collator("zh-CN",{numeric:true});
const encoder = new TextEncoder(), utf8 = new TextDecoder();
let noticeTimer;
function tell(message) {
  clearTimeout(noticeTimer);
  $("toast").textContent=message;
  $("toast").hidden=false;
  noticeTimer=setTimeout(()=>$("toast").hidden=true,4200);
}
function dialog(title,html,mode="") {
  $("modalTitle").textContent=title;
  $("modal").className=mode;
  $("content").innerHTML=html;
  if(!$("modal").open) $("modal").showModal();
  $("modal").scrollTop=0;
}
const closeDialog=()=>$("modal").close();
$("close").onclick=closeDialog;
function problem(e) { dialog("无法完成操作",escapeHTML(e.message||e)); }
function choices(title,actions,foot="") {
  dialog(title,'<div class="choices">'+actions.map(([i,label,text])=>'<button>'+icon(i)+'<div>'+label+'<small>'+text+'</small></div></button>').join("")+foot+'</div>');
  $("content").querySelectorAll("button").forEach((b,i)=>b.onclick=()=>{closeDialog();Promise.resolve().then(actions[i][3]).catch(problem)});
}
async function digest(input) {
  const bytes=typeof input==="string"?encoder.encode(input):input;
  const hash=await crypto.subtle.digest("SHA-256",bytes);
  return Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,"0")).join("");
}
function download(name,blob) {
  const link=document.createElement("a");
  link.href=URL.createObjectURL(blob);
  link.download=name.replace(/[\\/:*?"<>|]/g,"_");
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),60000);
}


