"use strict";
// Read just the central directory and selected members, even for multi-GB job archives.
const crcTable=Uint32Array.from({length:256},(_,i)=>{
  for(let bit=0;bit<8;bit++) i=(i>>>1)^((i&1)?0xedb88320:0);
  return i>>>0;
});
function crc32(bytes) {
  let crc=-1;
  for(let i=0;i<bytes.length;i++) crc=(crc>>>8)^crcTable[(crc^bytes[i])&255];
  return (crc^-1)>>>0;
}
const view=async (file,offset,length)=>new DataView(await file.slice(offset,offset+length).arrayBuffer());
const u16=(data,i)=>data.getUint16(i,true);
const u32=(data,i)=>data.getUint32(i,true);
const u64=(data,i)=>Number(data.getBigUint64(i,true));
function entry(path,size,read) {
  path=path.replaceAll("\\","/").replace(/^(\.\/|\/)+/,"").normalize("NFC");
  if(path.split("/").includes("..")) throw Error("无效的相对路径 "+path);
  return {path,size,read, text:async()=>utf8.decode(await read()).replace(/\r+\n?/g,"\n")};
}
async function unzip(file) {
  const start=Math.max(0,file.size-65557);
  const tail=await view(file,start,file.size-start);
  let end=tail.byteLength-22;
  while(end>=0 && (u32(tail,end)!==0x06054b50 || end+22+u16(tail,end+20)!==tail.byteLength)) end--;
  if(end<0) throw Error("找不到 ZIP 目录，请检查压缩包是否完整。");
  let offset=u32(tail,end+16),length=u32(tail,end+12);
  if(offset===0xffffffff || length===0xffffffff || u16(tail,end+10)===65535) {
    const locator=await view(file,start+end-20,20);
    if(u32(locator,0)!==0x07064b50) throw Error("缺少 ZIP64 定位记录");
    const header=await view(file,u64(locator,8),56);
    offset=u64(header,48);
    length=u64(header,40);
  }
  if(offset+length>file.size || length>256*1024*1024) throw Error("ZIP 目录过大或损坏，可解压后打开文件夹。");
  const directory=await view(file,offset,length);
  const list=[];
  for(let p=0;p<length;) {
    if(u32(directory,p)!==0x02014b50) throw Error("ZIP 目录记录损坏");
    const flags=u16(directory,p+8),method=u16(directory,p+10),crc=u32(directory,p+16);
    let compressed=u32(directory,p+20),size=u32(directory,p+24),local=u32(directory,p+42);
    const nameLen=u16(directory,p+28),extra=u16(directory,p+30);
    const nameBytes=new Uint8Array(directory.buffer,p+46,nameLen);
    let path=utf8.decode(nameBytes);
    if(!(flags&2048) && path.includes("\ufffd")) path=new TextDecoder("gb18030").decode(nameBytes);
    const extraStart=p+46+nameLen;
    for(let j=extraStart;j+4<=extraStart+extra;j+=4+u16(directory,j+2)) {
      if(u16(directory,j)!==1) continue;
      let v=j+4;
      if(size===0xffffffff) {size=u64(directory,v);v+=8}
      if(compressed===0xffffffff) {compressed=u64(directory,v);v+=8}
      if(local===0xffffffff) local=u64(directory,v);
    }
    const next=extraStart+extra+u16(directory,p+32);
    p=next;
    if(path.endsWith("/")||path.startsWith("__MACOSX/")) continue;
    list.push(entry(path,size,async()=>{
      if(flags&1 || ![0,8].includes(method)) throw Error("请先解压后选择文件夹，压缩方式或加密格式无法直接读取。");
      const head=await view(file,local,30);
      const pos=local+30+u16(head,26)+u16(head,28);
      if(u32(head,0)!==0x04034b50 || pos+compressed>file.size) throw Error("ZIP 文件记录损坏 "+path);
      const raw=file.slice(pos,pos+compressed);
      const buffer=method===0 ? await raw.arrayBuffer() :
        await new Response(raw.stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer();
      if(buffer.byteLength!==size || crc32(new Uint8Array(buffer))!==crc) throw Error("文件校验失败 "+path);
      return new Uint8Array(buffer);
    }));
  }
  return list;
}
// Only the optional Markdown and image report is an archive.
function makeZip(files) {
  const parts=[],central=[];
  let offset=0,cdLength=0;
  const count=files.length;
  for(const [path,bytes] of files) {
    const name=encoder.encode(path);
    const rec=new DataView(new ArrayBuffer(46));
    rec.setUint32(0,0x02014b50,true);
    rec.setUint16(4,20,true);
    rec.setUint16(6,20,true);
    rec.setUint16(8,2048,true);
    rec.setUint16(14,33,true);
    rec.setUint32(16,crc32(bytes),true);
    rec.setUint32(20,bytes.length,true);
    rec.setUint32(24,bytes.length,true);
    rec.setUint16(28,name.length,true);
    rec.setUint32(42,offset,true);
    const head=new Uint8Array(30);
    head.set([80,75,3,4]);
    head.set(new Uint8Array(rec.buffer,6,24),4);
    parts.push(head,name,bytes);
    central.push(rec.buffer,name);
    offset+=30+name.length+bytes.length;
    cdLength+=46+name.length;
  }
  if(offset+cdLength>=0xffffffff || count>=65535) throw Error("导出超过普通 ZIP 容量，请通过启动器打开。");
  const end=new DataView(new ArrayBuffer(22));
  end.setUint32(0,0x06054b50,true);
  end.setUint16(8,count,true);
  end.setUint16(10,count,true);
  end.setUint32(12,cdLength,true);
  end.setUint32(16,offset,true);
  return new Blob([...parts,...central,end.buffer],{type:"application/zip"});
}

// Task metadata, scoring records and public Markdown rubrics.
function tomlFields(text) {
  let section="";
  const fields={};
  for(const line of text.split("\n")) {
    const header=line.match(/^\s*\[([^\]]+)\]/);
    if(header) section=header[1].trim()+".";
    const pair=line.match(/^\s*([\w.-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^#]+))/);
    if(pair) fields[section+pair[1]]=(pair[2]??pair[3]??pair[4]).trim();
  }
  return fields;
}
const clean=s=>String(s??"").replace(/`|\*\*/g,"").replace(/\[([^\]]+)\]\([^)]+\)/g,"$1").trim();
const groupNames=new Map(Object.entries({
  layout:"器件布局",placement:"元件摆放",service:"阻容服务关系",connectivity:"网络连通",
  slots:"隔离槽",power:"电源与回流",functional:"功能验收",release:"整板放行",
  routing:"走线工艺",delivery:"交付文件",drc:"设计规则检查",timing:"时序与等长"
}));
const cells=s=>s.trim().replace(/^\||\|$/g,"").split("|").map(clean);
const isSeparator=s=>/^\s*\|?[\s|:-]*---[\s|:-]*$/.test(s||"");
function tableRules(text) {
  const lines=text.split("\n");
  const groups=[];
  for(let i=0;i<lines.length-1;i++) {
    if(!lines[i].includes("|")||!isSeparator(lines[i+1])) continue;
    const headers=cells(lines[i]);
    const points=headers.findIndex(x=>/^(?:分值|分数|满分|配分|权重|最高分|得分上限|points?|max(?:imum)?(?:[ _]score)?|weight|score)(?:[（( /%]|$)/i.test(x));
    if(points<0) continue;
    const rows=[];
    for(let j=i+2;j<lines.length && lines[j].includes("|");j++) {
      const cols=cells(lines[j]);
      const limit=num(cols[points]?.replace(/\s*(分|%|pts?|points?)$/i,""));
      if(!limit||limit<0||cols.some(x=>/^(合计|总计|总分|total)$/i.test(x))) continue;
      const names=cols.filter((x,n)=>n!==points && x && !/^\d+[.、]?$/.test(x));
      const headline=names.shift()||"分项 "+(rows.length+1);
      const title=headline.split(/[。，；]/)[0].slice(0,38);
      rows.push({id:"row"+rows.length,title,limit,rule:(names.length?names.join(" · "):headline),hasTitle:names.length>0,original:null});
    }
    if(rows.length) groups.push(rows);
  }
  const complete=groups.find(rows=>sum(rows.map(r=>r.limit))===100);
  if(complete) return complete;
  if(groups.length) return groups.sort((a,b)=>b.length-a.length)[0];
  const formula=clean(lines.find(l=>/评分|总分|满分/.test(l)&&/\d+\s*分[^+＋\n]+[+＋]\s*\d+\s*分/.test(l))||"").split("。")[0];
  const rows=Array.from(formula.matchAll(/(\d+(?:\.\d+)?)\s*分\s*([^+＋]+)/g),([,n,title],i)=>({id:"row"+i,title:title.trim(),limit:+n,rule:formula,original:null}));
  return sum(rows.map(r=>r.limit))===100 ? rows : [];
}
function scoreRows(data) {
  if(!data||typeof data!=="object") return [];
  // In split rubrics "score" is a fraction, "points" is the weighted award.
  if(Array.isArray(data.quality_rows) || Array.isArray(data.basic?.rows)) {
    const weighted=[...(data.quality_rows||[]),...(data.basic?.rows||[])];
    return scoreRows({items:weighted.map(row=>({...row,score:row.points??null}))});
  }
  const criteria=Array.isArray(data.criteria)&&data.groups?
    data.criteria.map(row=>({...row,...data.groups[row.id]})):data.criteria;
  const sources=[data.items,criteria,data.groups,data.stages,data.dimensions,data.breakdown,data.components,data.details,
    data.scores,data.score_items,data.rubric,data.sections,data.subscores,data.categories,data.checks,data.rules,data.rows,data];
  for(const source of sources) {
    if(!source || typeof source!=="object") continue;
    const rows=[];
    for(const [key,v] of Object.entries(source)) {
      if(!v || typeof v!=="object"||Array.isArray(v)||v.enabled===false||v.status==="disabled") continue;
      const limit=num(v.max_score??v.max??v.maximum??v.max_points??v.full_score??v.maxScore??v.maxPoints??v.weight??v.possible);
      if(!(limit>0)) continue;
      const id=String(v.id??v.key??v.code??v.criterion_id??key);
      const rule=clean(v.criterion_text??v.expert_text??v.expert_original??v.expert_criterion??v.criterion??v.description??v.rule??v.requirement??v.check);
      const original=num(v.points??v.score??v.awarded??v.earned??v.value??v.actual_score??v.awarded_points);
      const method=v.measurement_method??(typeof v.measurement==="string"?v.measurement:null)??(v.anchors?Object.entries(v.anchors).map(([grade,detail])=>grade+"　"+detail).join("\n"):"");
      rows.push({id,title:clean(v.title??v.name??v.label),limit,rule,method:clean(method),original,raw:data.stages?.[id]?{...v,stage:data.stages[id]}:v});
    }
    if(rows.length) return rows;
  }
  return [];
}
function combineRows(data,publicRows,template) {
  let rows=scoreRows(data);
  if(!rows.length) {
    const explicit=Object.entries(data).filter(([k,v])=>/_points_out_of_\d+$/.test(k)&&num(v)!==null);
    const selected=explicit.filter(([key])=>publicRows.some(r=>r.limit===+key.split("_").pop()));
    if(selected.length && sum(selected.map(([key])=>+key.split("_").pop()))===(num(data.maximum)??100)){
      rows=selected.map(([key,n])=>({id:key,limit:+key.split("_").pop(),original:+n}));
    }
  }
  if(!rows.length) {
    const candidates=template.length?template:publicRows;
    const scores=data.scores??data.items??data.breakdown??data.criteria??{};
    return candidates.map(r=>{
      const v=Object.hasOwn(scores,r.id)?scores[r.id]:null;
      const original=num(v?.score??v?.earned??v?.points??v);
      return {...r,original,raw:v??undefined};
    });
  }
  // Reordered groups can have repeated weights. Resolve labelled rows first.
  const aligned=rows.length===publicRows.length && rows.every((r,i)=>{
    const distinct=publicRows.filter(o=>o.limit===r.limit).length===1;
    return distinct || publicRows[i].limit===r.limit;
  });
  const seen=new Set();
  return rows.map((r,i)=>{
    const options=publicRows.filter(o=>o.limit===r.limit);
    const named=options.find(o=>o.id===r.id||o.title===r.title||o.title.startsWith(r.id+" "));
    const match=named??(options.length===1?options[0]:aligned?publicRows[i]:null);
    const other=template.find(o=>o.id===r.id && o.limit===r.limit);
    const groupTitle=match?.hasTitle===false?groupNames.get(r.id.toLowerCase()):"";
    const title=r.title||groupTitle||match?.title||other?.title||groupNames.get(r.id.toLowerCase())||r.rule?.split(/[。；]/)[0].slice(0,42)||r.id;
    const id=seen.has(r.id)?r.id+"-"+i:r.id;
    seen.add(id);
    return {...r,id,title,rule:r.rule||match?.rule||other?.rule||"",method:r.method||match?.method||other?.method||""};
  });
}
function relative(list,prefix) {
  return list.filter(f=>f.path.startsWith(prefix)).map(f=>({...f,path:f.path.slice(prefix.length)}));
}
function findFile(files,pattern) {return files.find(f=>pattern.test(f.path))}
async function readJSON(file,errors) {
  if(!file) return {};
  try {return JSON.parse(await file.text())??{}}
  catch(e){errors.push("读取失败 "+file.path+" · "+e.message);return {}}
}
const boardFile=f=>/\.kicad_pcb$/i.test(f.path) && !/(?:^|\/)(?:~|\.|[^/]+-backups\/)/.test(f.path);
const excluded=/(^|\/)(tests?|verifier\/(?:trusted|validation)|runtime|input|environment|solution|gold|reference|initial|starter|review|参考解|起始板|预检证据|评审证据|历史[^/]*|模板|校准|oracle|nop|__MACOSX)(\/|$)/i;
const recordPath=/(^|\/)(?:score\.json|scores\.json|run\.json|reward\.txt|reward\.json|result\.json)$/i;
function paperGroups(list,label,allowBare) {
  // A job can have sibling output/ and verifier/ directories, or a single submission/ tree.
  const groups=new Map();
  const files=list.filter(f=>!excluded.test(f.path));
  const keys=new Set();
  for(const f of files) {
    if(!recordPath.test(f.path)) continue;
    let root=parent(f.path).replace(/(?:logs\/)?verifier\/$|(?:reports|results|评分原始记录|评分记录)\/$/i,"");
    if(/(^|\/)(?:submission|submissions|answers|papers)\/$/i.test(root) && /\/run\.json$/i.test(f.path)) continue;
    if(/result\.json$/i.test(f.path) && !files.some(g=>g.path.startsWith(root)&&boardFile(g))) continue;
    keys.add(root);
  }
  for(const key of [...keys]) {
    const inJob=key.match(/^(.*?)(?:artifacts\/)?(?:output|submission)\/$/i);
    if(inJob && keys.has(inJob[1])) keys.delete(key);
  }
  const ordered=[...keys].sort((a,b)=>b.length-a.length);
  for(const f of files) {
    let root=ordered.find(k=>f.path.startsWith(k));
    if(root===undefined && boardFile(f)) {
      root=parent(f.path).replace(/(?:(?:project|engineering|output|artifacts|original-output|submission|pcb)\/)+$/i,"");
      if(!root && !allowBare && !/^(?:submissions?|answers|papers|output|artifacts)\//i.test(f.path)) continue;
    }
    if(root===undefined) continue;
    if(!groups.has(root)) groups.set(root,[]);
    groups.get(root).push(f);
  }
  const output=[];
  for(const [root,items] of groups) {
    const boards=items.filter(boardFile);
    const name=last(root.slice(0,-1))||label||"答卷";
    const score=items.some(f=>recordPath.test(f.path) && !/result\.json$/i.test(f.path));
    if(!boards.length && !score) continue;
    if(boards.length>1 && !score && boards.every(f=>parent(f.path)===root)) {
      for(const b of boards) output.push({name:last(b.path).replace(/\.kicad_pcb$/i,""),files:[b],boards:[b]});
    } else output.push({name,files:items,boards});
  }
  return output.sort((a,b)=>collate.compare(a.name,b.name));
}
async function identifyTask(files,label,extra,errors) {
  const config=findFile(files,/^task\.toml$/i);
  const toml=tomlFields(config?await config.text():"");
  const prompt=findFile(files,/^instruction\.md$/i);
  const instruction=prompt?await prompt.text():"";
  const start=files.filter(f=>boardFile(f)&&/^(environment|input|starter|initial)\//i.test(f.path));
  const gold=files.filter(f=>boardFile(f)&&/^(solution|gold|reference)\//i.test(f.path));
  const docs=files.filter(f=>/^(?!tests\/|verifier\/|runtime\/|submission\/|solution\/|gold\/).*\.md$/i.test(f.path));
  const notes=docs.filter(f=>/评分|给分|验收|rubric|scoring|criteria/i.test(last(f.path)));
  const text=[instruction];
  for(const f of notes) text.push(await f.text());
  let publicRows=tableRules(text.join("\n"));
  const rubricFile=findFile(files,/(?:^|\/)(?:rubric|criteria|scoring_rules|评分规则)\.json$/i);
  const rubric=await readJSON(rubricFile,errors);
  const basicFile=findFile(files,/(^|\/)rubrics\/basic\.json$/i);
  const qualityFile=findFile(files,/(^|\/)rubrics\/quality\.json$/i);
  const jsonRows=[...scoreRows(await readJSON(qualityFile,errors)),...scoreRows(await readJSON(basicFile,errors))];
  if(jsonRows.length) publicRows=jsonRows;
  else if(!publicRows.length) publicRows=scoreRows(rubric);
  const refScore=findFile(files,/^(?:gold|solution)\/(?:.*\/)?score\.json$/i)||
    findFile(extra,/^(?!.*历史)(?:.*\/)?(?:oracle|gold)\/score\.json$/i);
  const reference=await readJSON(refScore,errors);
  const template=combineRows(reference,publicRows,[]);
  const groups=paperGroups(files,label,!config);
  for(const score of files.filter(f=>/^verifier\/validation\/机评\/[^/]+\/score\.json$/.test(f.path))){
    const dir=parent(score.path);
    const name=dir.split("/").at(-2);
    const records=files.filter(f=>f.path.startsWith(dir));
    const identity=records.find(f=>f.path===dir+"identity.json");
    const run=await readJSON(identity,errors);
    const old=groups.find(g=>g.name===name);
    const group={name,boards:old?.boards||[],files:records,identity:run,post:true};
    if(old) groups.splice(groups.indexOf(old),1,group);
    else groups.push(group);
  }
  const run=await readJSON(findFile(groups[0]?.files||[],/(^|\/)run\.json$/i),errors);
  const id=toml["task.id"]||toml["task.name"]||toml.task_id||toml["metadata.task_id"]||run.task_id||label;
  const title=clean(instruction.match(/^#\s+(.+)/m)?.[1]||toml["task.title"]||toml["task.description"]||toml.title||toml["metadata.description"]||last(id)||label);
  const version=String(toml["task.version"]||toml.version||run.task_version||run.version||"");
  const scale=num(toml["scoring.score_scale"]??toml["scoring.max_score"]??toml["task.max_score"]);
  const key=await digest(JSON.stringify([id,version,instruction.trim(),publicRows.map(r=>[r.id,r.title,r.limit,r.rule])]));
  const scorer=toml["task.scorer_version"]||toml["scoring.scorer_version"]||toml["scoring.scoring_version"]||toml["scoring.version"];
  return {key,id,title,version,scale,files,config,answerVersion:toml["task.answer_version"],scorer,
    instruction,docs,publicRows,template,refScore,reference,start,gold,groups,papers:[],errors};
}
async function makePaper(group,t) {
  const {files,boards,name}=group;
  const scoreFile=findFile(files,/(^|\/)score\.json$/i)||findFile(files,/(^|\/)scores\.json$/i);
  const score=await readJSON(scoreFile,t.errors);
  const run=group.identity||await readJSON(findFile(files,/(^|\/)run\.json$/i),t.errors);
  const rewardFile=findFile(files,/(^|\/)reward\.(json|txt)$/i);
  const resultFile=files.filter(f=>/(^|\/)result\.json$/i.test(f.path)).sort((a,b)=>a.path.split("/").length-b.path.split("/").length)[0];
  const result=await readJSON(resultFile,t.errors);
  const rewardData=rewardFile?await readJSON(rewardFile,t.errors):null;
  const reward=num(score.reward??rewardData?.reward??num(rewardData)??result.reward??result.verifier_result?.rewards?.reward??run.reward);
  const data=scoreFile?score:result;
  const rows=combineRows(data,t.publicRows,t.template);
  const max=num(data.max_score??data.maximum??data.max) || t.scale || sum(rows.map(r=>r.limit)) || 100;
  let original=num(data.score??data.total_score??data.total??run.score);
  if(original===null && rows.length && rows.every(r=>r.original!==null)) original=sum(rows.map(r=>r.original));
  if(!rows.length) rows.push({id:"total",title:"整卷评分",limit:max,original,rule:"可根据题面手动设置分项及权重。"});
  if(rows.length===1 && rows[0].limit===max && rows[0].original==null) rows[0].original=original;
  const hashes=[];
  for(const f of boards) hashes.push(await digest(await f.read()));
  const scoreHash=scoreFile?await digest(await scoreFile.read()):null;
  const expected=boardHash(run.board_sha256)||boardHash(data.pcb_sha256)||boardHash(data.board_sha256);
  const link=group.post?[expected,run.batch_id,run.job,run.scoring_revision]:hashes;
  const fingerprint=await digest(JSON.stringify([name,link,run.trial_id,run.task_version,scoreHash??data,reward,original,rows.map(r=>[r.id,r.limit])]));
  const declared=[run.board_sha256,data.board_sha256,data.pcb_sha256].map(boardHash).filter(Boolean);
  const mismatch=declared.some(hash=>hash!==expected || (hashes.length && !hashes.includes(hash))) ||
    Boolean(group.post && (!expected || run.trial_id!==name || (run.task_id && String(run.task_id)!==String(t.id)) ||
      (run.score_sha256 && run.score_sha256!==scoreHash)));
  const paper={...group,original,max,rows,run,data,reward,hashes,fingerprint,mismatch,scoreFile,scoreHash,expected};
  paper.record=freshRecord(paper);
  if(t.override) applyDefinitions(paper,t.override,false);
  return paper;
}
function freshRecord(paper) {
  return {items:paper.rows.map(()=>({value:"",note:"",photos:[]})),overall:"",adjusted:"",custom:null};
}


let tasks=[],task,paper,tab="grade",database,saveProblem=false;
const saved=new Map();
const ready=new Promise(resolve=>{
  try {
    const request=indexedDB.open("pcb-expert-grading-v1",1);
    request.onupgradeneeded=()=>request.result.createObjectStore("reviews");
    request.onsuccess=()=>{database=request.result;resolve()};
    request.onerror=request.onblocked=()=>resolve();
  } catch {resolve()}
});
const portableTask=t=>!!t?.source?.bound?.dispatch;
function draftKey(t,p) {
  const prefix=portableTask(t)?"offline:"+t.source.bound.dispatch+":" : t.archived?"three-set-v1:":"";
  return prefix+t.key+":"+p.fingerprint;
}
async function restoreDraft(t,p) {
  const key=draftKey(t,p);
  await ready;
  let record=saved.get(key);
  if(!record && database) {
    record=await new Promise(resolve=>{
      const r=database.transaction("reviews").objectStore("reviews").get(key);
      r.onsuccess=()=>resolve(r.result);
      r.onerror=()=>resolve();
    });
  }
  if(record && validateRecord(p,record)) {p.record=record;p.local=true}
}
function status(text,error=false) {
  $("status").className=error?"error":"";
  $("status").textContent=text;
}
let writeIndex=0;
function save(p=paper) {
  p.unsaved=true;
  const key=draftKey(task,p);
  const index=++writeIndex;
  p.record.editedAt=new Date().toISOString();
  saved.set(key,p.record);
  const fail=()=>{
    saveProblem=true;
    status("仅本次有效，请导出 JSON",true);
  };
  if(!database) return fail();
  try {
    const tx=database.transaction("reviews","readwrite");
    tx.objectStore("reviews").put(p.record,key);
    tx.oncomplete=()=>{if(index===writeIndex && !saveProblem) status("已暂存到本机")};
    tx.onabort=tx.onerror=fail;
  } catch {fail()}
}
async function addGroups(t,groups) {
  const added=[];
  for(const group of groups) {
    $("veil").textContent="正在读取 "+group.name;
    const p=await makePaper(group,t);
    if(t.papers.some(x=>x.fingerprint===p.fingerprint)) continue;
    const post=t.papers.filter(x=>x.post);
    if(post.length && !p.post && p.boards.length) {
      const matching=post.filter(x=>p.hashes.includes(x.expected));
      const trial=p.run.trial_id||p.name;
      const target=matching.find(x=>x.name===trial) || (!p.run.trial_id && !post.some(x=>x.name===trial) && matching.length===1 ? matching[0] : null);
      if(!target || target.mismatch || p.run.model && target.run.model && p.run.model!==target.run.model ||
          p.run.job && target.run.job && p.run.job!==target.run.job) {
        t.errors.push(p.name+" 与本题试次、模型或 PCB 摘要不符，已跳过");
        continue;
      }
      const index=p.hashes.indexOf(target.expected);
      const linked={...target,boards:[p.boards[index]],hashes:[p.hashes[index]]};
      t.papers[t.papers.indexOf(target)]=linked;
      added.push(linked);
      continue;
    }
    let suffix=2;
    while(t.papers.some(x=>x.name===p.name)) p.name=group.name+" ("+(suffix++)+")";
    await restoreDraft(t,p);
    if(p.record.custom && p.record.shareRules) t.override=p.record.custom;
    t.papers.push(p);
    added.push(p);
  }
  return added;
}
function sourceName(path) {return last(path.replace(/\/$/,"")).replace(/\.zip$/i,"")}
async function readSource(source,errors,appendMode) {
  const result=[];
  const list=source.list;
  const roots=list.filter(f=>/(^|\/)task\.toml$/i.test(f.path)&&!/(^|\/)(runtime|tests|verifier|environment|solution|\.git)\//i.test(f.path))
    .map(f=>parent(f.path)).filter(root=>list.some(f=>f.path===root+"instruction.md"||f.path.startsWith(root+"environment/")||f.path.startsWith(root+"input/")));
  const heads=source.bound?.roots||roots.filter(root=>!roots.some(other=>root!==other && root.startsWith(other)));
  if(source.bound && heads.some(root=>!roots.includes(root))) throw Error("预载题目缺少配置或题面。");
  if(!heads.length && !appendMode) {
    for(const f of list) {
      if(/(^|\/)instruction\.md$/i.test(f.path) && !excluded.test(f.path)) heads.push(parent(f.path));
    }
  }
  if(!heads.length) {
    const groups=paperGroups(list,source.name,true);
    if(groups.length) result.push({groups,source});
    return result;
  }
  for(const root of heads) {
    const files=relative(list,root);
    const t=await identifyTask(files,sourceName(root)||source.name,heads.length===1?list:[],errors);
    t.root=root;
    t.source=source;
    const sessionPath=root.replace(/tasks\/[^/]+\/$/, "")+"grading-session.json";
    const sessionFile=list.find(f=>f.path===sessionPath);
    if(sessionFile) {
      const session=JSON.parse(await sessionFile.text());
      if(session.format!=="pcb-grading-session/1" || session.task_id!==t.id || session.task_version!==t.version ||
        session.scorer_version!==t.scorer || !Array.isArray(session.expected) || !Array.isArray(session.available) ||
        !boardHash(session.candidate) || session.available.some(id=>!session.expected.includes(id))) {
        throw Error("阅卷委托与本题版本或清单不符。");
      }
      t.session=session;
      t.key=await digest(JSON.stringify([t.key,session.candidate]));
    }
    t.configHash=t.config?await digest(await t.config.read()):"";
    const material=source.bound?.materials[root];
    if(material) await bindArchive(t,material);
    if(heads.length===1 && root) {
      const siblings=list.filter(f=>!f.path.startsWith(root));
      const external=siblings.filter(f=>/(^|\/)(submissions?|answers|jobs|trials|答卷|实卷|模型成品|模型答卷|作答结果)\//i.test(f.path));
      t.groups.push(...paperGroups(external,source.name,false));
    }
    result.push({t,groups:t.groups,source});
  }
  return result;
}
async function sourcesFor(entries) {
  const sources=[],loose=[];
  for(const {file,path} of entries) {
    if(/\.zip$/i.test(path) && !path.includes("/")) {
      sources.push({name:sourceName(path),list:await unzip(file)});
    } else loose.push(entry(path,file.size,async()=>new Uint8Array(await file.arrayBuffer())));
  }
  if(loose.length) {
    const root=loose[0].path.split("/")[0]+"/";
    const folder=loose.every(f=>f.path.startsWith(root));
    const list=folder?relative(loose,root):loose;
    if(list.every(f=>/\.zip$/i.test(f.path))) {
      for(const f of list) sources.push({name:sourceName(f.path),list:await unzip(new Blob([await f.read()]))});
    } else sources.push({name:folder?sourceName(root):last(loose[0].path).replace(/\.\w+$/,""),list});
  }
  return sources;
}
let importing=false;
async function importEntries(entries,appendMode=false,sources=null) {
  if((!entries.length&&!sources)||importing) return;
  importing=true;
  $("veil").hidden=false;
  $("veil").textContent="正在读取题包目录…";
  try {
    const errors=[],found=[];
    for(const source of sources||await sourcesFor(entries)) found.push(...await readSource(source,errors,appendMode));
    const primary=found.filter(x=>x.t);
    const separate=found.filter(x=>!x.t);
    if(!primary.length && !separate.length) throw Error("没有找到题目或答卷。请选择含 task.toml 和 instruction.md 的题包、答卷目录或 .kicad_pcb 文件。");
    if(appendMode && task) {
      if(task.session) throw Error("委托阅卷使用已核验的原板，追加答卷请由出题方更新本批目录。");
      const groups=found.flatMap(x=>x.groups);
      if(!groups.length) throw Error("这份文件中没有找到可追加的答卷。");
      const clone={...task,papers:[...task.papers],errors};
      const added=await addGroups(clone,groups);
      if(!added.length) {if(errors.length) throw Error(errors.join(" · "));tell("这些答卷已经导入");return}
      task.papers=clone.papers;
      task.errors=errors;
      selectTask(task,added[0]);
      tell("已追加 "+added.length+" 份答卷");
    } else {
      if(!primary.length) {
        const first=separate.shift();
        const t=await identifyTask(first.source.list,first.source.name,[],errors);
        primary.push({...first,t});
      }
      const next=[];
      for(const {t,groups} of primary) {
        const existing=next.find(x=>x.key===t.key && x.source===t.source && x.root===t.root);
        if(existing) existing.groups.push(...groups);
        else next.push(t);
      }
      if(next.length>1 && separate.length) throw Error("本批有多道题和单独的答卷。请先打开题包，切换到对应题目后点「追加答卷」。");
      next[0].groups.push(...separate.flatMap(x=>x.groups));
      for(const t of next) {
        await addGroups(t,t.groups.sort((a,b)=>Number(!!b.post)-Number(!!a.post)));
        if(t.session && (t.papers.length!==t.session.available.length ||
          t.session.available.some(id=>!t.papers.some(p=>p.post&&p.name===id&&!p.mismatch&&p.hashes[0]===p.expected)))) {
          throw Error("委托中的答卷、机评或 PCB 摘要不匹配，请重新核对阅卷目录。");
        }
        await recoverPackage(t);
        if(!t.papers.length) {
          // Use an editable blank sheet for pre-rollout tasks. Never treat an oracle as a submission.
          await addGroups(t,[{name:"空白评分表",boards:[],files:[],blank:true}]);
        }
      }
      tasks=next;
      selectTask(tasks[0]);
      tell("已打开 "+tasks.length+" 道题，共 "+sum(tasks.map(t=>t.papers.filter(p=>!p.blank).length))+" 份答卷");
    }
    if(errors.length) dialog("部分材料读取失败",errors.map(escapeHTML).join("<br>"));
  } catch(e) {problem(e)}
  finally {importing=false;$("veil").hidden=true}
}
let appendNext=false;
function chooseFiles(folder=false,append=false) {
  appendNext=append;
  const el=$(folder?"folder":"files");
  el.value="";
  el.click();
}
for(const id of ["files","folder"]) $(id).onchange=e=>importEntries(Array.from(e.target.files,file=>({file,path:file.webkitRelativePath||file.name})),appendNext);
$("pick").onclick=()=>chooseFiles();
$("directory").onclick=()=>chooseFiles(true);
$("help").onclick=()=>dialog("导入与续评",`<div class="doc">
  <h3>选择题包</h3><p>打开 ZIP 或解压后的目录。可一次选择多个 ZIP。支持 Harbor 单题、含 tasks/ 的多题包和单独的审阅包。推荐使用新版 Edge 或 Chrome。</p>
  <h3>追加答卷</h3><p>专家 POST 只有机评时，请以试次和 PCB 摘要匹配归档答卷。打开题目后点「追加答卷」，可选作业文件夹、答卷 ZIP 或单块 KiCad 板。按卷放置 PCB、score.json 和 run.json，可以一并读取原分与证据。</p>
  <h3>逐卷保存</h3><p>在成绩汇总勾选答卷，点击保存。每份答卷单独列出新增文件和完整路径。确认后由本机服务写入对应题目。有异议可跳过本卷或本题，草稿保留供续评。</p>
  <h3>下次接着评</h3><p>重新打开上次保存的阅卷目录，并提供外部追加的原卷。网页按版本和指纹恢复分数、意见和截图。换电脑前可在「报告与备份」另存完整 JSON。</p>
  <p>网页读取现有成绩。只提供验证脚本的题目可自行设置分项。板图按文件中已保存的几何和填充显示。</p></div>`);
$("append").onclick=()=>choices("追加到当前题目",[
  ["zip","选择答卷","可多选 ZIP、KiCad 板或评分文件",()=>chooseFiles(false,true)],
  ["folder","打开答卷文件夹","可含多卷，每卷有独立的输出与评分记录",()=>chooseFiles(true,true)]
],'<small>当前题目 · '+escapeHTML(task.title)+'</small>');
$("imports").onclick=()=>choices("导入材料",[
  ["zip","打开新题包","选择一个或多个 ZIP，也可选择单块 PCB",()=>chooseFiles()],
  ["folder","打开题包文件夹","自动定位目录中的单题或多题",()=>chooseFiles(true)],
  ...(task?.session?[]:[["plus","追加当前题目的答卷","保留已打开的答卷和评分记录",()=>$("append").click()]]),
  ["file","恢复评分 JSON","在当前题目中恢复分数、意见和附图",()=>{$("backup").value="";$("backup").click()}],
  ["help","导入与续评","查看支持的目录和续评方式",()=>$("help").click()]
]);
async function dropped(node,path="") {
  if(node.isFile) {
    const file=await new Promise((ok,fail)=>node.file(ok,fail));
    return [{file,path:path+file.name}];
  }
  const reader=node.createReader(),items=[];
  while(true) {
    const batch=await new Promise((ok,fail)=>reader.readEntries(ok,fail));
    if(!batch.length) return items;
    for(const child of batch) items.push(...await dropped(child,path+node.name+"/"));
  }
}
window.ondragover=e=>{
  if(!e.dataTransfer.types.includes("Files")) return;
  e.preventDefault();
  if(!portableTask(task)) $("dragover").hidden=false;
};
window.ondragleave=e=>{if(!e.relatedTarget) $("dragover").hidden=true};
window.ondrop=async e=>{
  e.preventDefault();
  $("dragover").hidden=true;
  if(portableTask(task)||$("modal").open||importing) return;
  try {
    const roots=Array.from(e.dataTransfer.items,i=>i.webkitGetAsEntry?.()).filter(Boolean);
    const files=roots.length?(await Promise.all(roots.map(n=>dropped(n)))).flat():Array.from(e.dataTransfer.files,file=>({file,path:file.name}));
    if(task) choices("将文件导入到哪里？",[
      ["plus","追加为当前题目的答卷",escapeHTML(task.title),()=>importEntries(files,true)],
      ["folder","打开新题包","在同一浏览器可重新导入原题续评",()=>importEntries(files)]
    ]);
    else await importEntries(files);
  } catch(err){problem(err)}
};


