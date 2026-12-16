"use strict";
// This function also runs inside a worker. Consume one top-level KiCad object at a time.
function parseBoard(bytes) {
  const text=new TextDecoder().decode(bytes);
  if(!/^\s*\(kicad_pcb\b/.test(text)) throw Error("无法识别 KiCad PCB 格式");
  const layers=[],tracks=[],pads=[],zones=[],edges=[],refs=[],nets=new Map(),contours=[];
  const field=(o,k)=>o.find(v=>Array.isArray(v)&&v[0]===k);
  const value=(o,k)=>field(o,k)?.[1];
  const children=(o,k)=>o.filter(v=>Array.isArray(v)&&v[0]===k);
  const point=(o,k)=>{const v=field(o,k);return v?[+v[1],+v[2]]:null};
  function net(o) {
    const n=field(o,"net");
    return n ? n[2]??nets.get(n[1])??(n[1]==="0"?"":n[1]) : "";
  }
  function readEdge(o,transform=p=>p) {
    if(value(o,"layer")!=="Edge.Cuts") return;
    const type=o[0].slice(3);
    const pts=[];
    if(type==="poly") {
      for(const xy of children(field(o,"pts")||[],"xy")) pts.push(transform([+xy[1],+xy[2]]));
      if(pts.length) pts.push(pts[0]);
    } else if(type==="rect") {
      const [x,y]=point(o,"start"),[x2,y2]=point(o,"end");
      for(const p of [[x,y],[x2,y],[x2,y2],[x,y2],[x,y]]) pts.push(transform(p));
    } else if(type==="circle"||type==="arc"||type==="line") {
      for(const k of ["center","start","mid","end"]) {
        const p=point(o,k);
        if(p) pts.push(transform(p));
      }
    }
    if(pts.length>1) edges.push({type,pts});
  }
  function footprint(o) {
    const at=field(o,"at")||field(o,"position");
    if(!at) return;
    const x=+at[1],y=+at[2],angle=-(+at[3]||+value(o,"angle")||0)*Math.PI/180;
    const c=Math.cos(angle),s=Math.sin(angle);
    const pos=([dx,dy])=>[x+c*dx-s*dy,y+s*dx+c*dy];
    const ref=children(o,"property").find(v=>v[1]==="Reference")?.[2]||children(o,"fp_text").find(v=>v[1]==="reference")?.[2]||"";
    refs.push({x,y,ref,layer:value(o,"layer")});
    for(const p of children(o,"pad")) {
      const local=field(p,"at"),size=point(p,"size");
      if(!local||!size) continue;
      const [px,py]=pos([+local[1],+local[2]]);
      const drill=field(p,"drill");
      const hole=drill?+(drill[1]==="oval"?drill[2]:drill[1])||0:0;
      const copper=field(p,"layers")?.slice(1).filter(v=>typeof v==="string" && v.endsWith(".Cu"))||[];
      if(!copper.length&&!hole) continue;
      pads.push({x:px,y:py,w:size[0],h:size[1],angle:-(+local[3]||0)*Math.PI/180,shape:p[3],
        hole,layers:copper,net:net(p),ref,no:p[1]});
    }
    for(const fp of o) if(Array.isArray(fp)&&fp[0]?.startsWith("fp_")) readEdge(fp,pos);
  }
  function consume(o) {
    switch(o[0]) {
      case "layers":
        for(const l of o.slice(1)) if(l[1]?.endsWith(".Cu")) layers.push(l[1]);
        break;
      case "net": if(o.length>2) nets.set(o[1],o[2]);break;
      case "footprint":case "module":footprint(o);break;
      case "segment":case "arc": {
        const a=point(o,"start"),b=point(o,"end");
        if(a&&b) tracks.push({a,b,mid:point(o,"mid"),width:+value(o,"width")||.15,net:net(o),layer:value(o,"layer")});
        break;
      }
      case "via": {
        const p=point(o,"at"),size=+value(o,"size")||.6;
        if(!p) break;
        const span=field(o,"layers")?.slice(1)||[];
        const lo=layers.indexOf(span[0]),hi=layers.indexOf(span[1]);
        pads.push({x:p[0],y:p[1],w:size,h:size,hole:+value(o,"drill")||size*.42,angle:0,shape:"circle",
          layers:lo>=0&&hi>=0?layers.slice(Math.min(lo,hi),Math.max(lo,hi)+1):["*.Cu"],net:net(o),via:true});
        break;
      }
      case "zone": {
        const copper=field(o,"layers")?.slice(1)||[value(o,"layer")];
        const copperLayers=copper.includes("*.Cu")?layers:copper.filter(l=>typeof l==="string"&&l.endsWith(".Cu"));
        if(!field(o,"keepout")) for(const poly of children(o,"polygon")) {
          const pts=children(field(poly,"pts")||[],"xy").map(pt=>[+pt[1],+pt[2]]);
          for(const layer of copperLayers) for(let i=0;i<pts.length;i++) {
            contours.push({a:pts[i],b:pts[(i+1)%pts.length],layer,net:net(o),width:0,boundary:true});
          }
        }
        const filled=children(o,"filled_polygon");
        const polygons=filled.length?filled:children(o,"polygon");
        for(const poly of polygons) {
          const coords=children(field(poly,"pts")||[],"xy");
          if(coords.length<3) continue;
          const xy=new Float32Array(coords.length*2);
          for(let n=0;n<coords.length;n++) {xy[n*2]=+coords[n][1];xy[n*2+1]=+coords[n][2]}
          const layer=value(poly,"layer")||value(o,"layer")||value(o,"layers");
          if(layer?.endsWith(".Cu")) zones.push({xy,layer,net:net(o),filled:!!filled.length});
        }
        break;
      }
      default: if(o[0]?.startsWith("gr_")) readEdge(o);
    }
  }
  const tokens=/\(|\)|"(?:\\.|[^"\\])*"|[^\s()"]+/g;
  const stack=[];
  let match;
  while((match=tokens.exec(text))) {
    const tok=match[0];
    if(tok==="(") stack.push([]);
    else if(tok===")") {
      const o=stack.pop();
      if(stack.length===1) consume(o);
      else if(stack.length) stack[stack.length-1].push(o);
    } else if(stack.length) stack[stack.length-1].push(tok[0]==='"'?tok.slice(1,-1).replace(/\\(["\\])/g,"$1"):tok);
  }
  if(stack.length) throw Error("PCB 文件缺少结束括号");
  if(!layers.length) layers.push("F.Cu","B.Cu");
  return {layers,tracks,pads,zones,refs,edges,contours};
}
// Compare copper geometry, ignoring UUIDs, drawing direction and collinear splits.
let emphasize=true;
const nm=value=>Math.round(value*1e6);
function lineIndex(t) {
  const [x,y]=t.a.map(nm),[x2,y2]=t.b.map(nm);
  let dx=x2-x,dy=y2-y;
  if(dx===0 && dy===0) return null;
  let a=Math.abs(dx),b=Math.abs(dy);
  while(b) [a,b]=[b,a%b];
  if(dx<0 || (!dx && dy<0)) a=-a;
  dx/=a;dy/=a;
  const off=BigInt(dx)*BigInt(y)-BigInt(dy)*BigInt(x);
  const key=[t.net,t.layer,nm(t.width),dx,dy,String(off)].join('\t');
  const horizontal=Math.abs(dx)>=Math.abs(dy);
  return {key,from:horizontal?x:y,to:horizontal?x2:y2};
}
function arcKey(t) {
  const ends=[t.a,t.b].map(p=>p.map(nm).join(',')).sort();
  return JSON.stringify([t.net,t.layer,nm(t.width),ends,t.mid.map(nm)]);
}
function viaKey(v) {
  return JSON.stringify([v.net,nm(v.x),nm(v.y),nm(v.w),nm(v.hole),v.layers]);
}
function initialCopper(b) {
  const lines=new Map(),arcs=new Set(),vias=new Set();
  for(const t of [...b.tracks,...b.contours]) {
    if(t.mid) {arcs.add(arcKey(t));continue}
    const axis=lineIndex(t);
    if(!axis) continue;
    const {key,from,to}=axis;
    if(!lines.has(key)) lines.set(key,[]);
    lines.get(key).push([Math.min(from,to),Math.max(from,to)]);
  }
  for(const list of lines.values()) list.sort((a,b)=>a[0]-b[0]);
  for(const p of b.pads) if(p.via) vias.add(viaKey(p));
  return {lines,arcs,vias};
}
function additions(b,base) {
  const tracks=[],contours=[];
  for(const t of [...b.tracks,...b.contours]) {
    if(t.mid) {
      if(!base.arcs.has(arcKey(t))) tracks.push(t);
      continue;
    }
    const axis=lineIndex(t);
    if(!axis) continue;
    const {key,from,to}=axis;
    const target=t.boundary?contours:tracks;
    let cursor=Math.min(from,to);
    const end=Math.max(from,to);
    const at=x=>t.a.map((v,i)=>v+(t.b[i]-v)*(x-from)/(to-from));
    function gap(x) {
      if(x>cursor) target.push({...t,a:at(cursor),b:at(x)});
    }
    for(const [a,z] of base.lines.get(key)||[]) {
      if(z<=cursor) continue;
      if(a>=end) break;
      gap(a);
      cursor=Math.max(cursor,z);
      if(cursor>=end) break;
    }
    gap(end);
  }
  const vias=b.pads.filter(p=>p.via&&!base.vias.has(viaKey(p)));
  return {tracks,contours,vias};
}
function drawChanges(ctx,b,selected,filter,zoom,showFill) {
  const {tracks,contours,vias}=b.diff;
  ctx.save();
  const draw=(segments,boundary)=>{
    ctx.setLineDash(boundary?[5/zoom,3/zoom]:[]);
    for(const l of selected) {
      ctx.strokeStyle=color(l,b);
      for(const t of segments) {
        if(t.layer!==l || (filter && !filter(t))) continue;
        ctx.beginPath();ctx.moveTo(...t.a);
        if(t.mid) arc(ctx,t.a,t.mid,t.b);
        else ctx.lineTo(...t.b);
        ctx.lineWidth=Math.max(t.width,(boundary?1.4:1.95)/zoom);
        ctx.stroke();
      }
    }
  };
  ctx.globalAlpha=.82;
  if(showFill) draw(contours,true);
  ctx.globalAlpha=1;
  draw(tracks,false);
  for(const v of vias) {
    if((filter && !filter(v))||(!v.layers.includes("*.Cu")&&!selected.some(l=>v.layers.includes(l)))) continue;
    ctx.beginPath();
    ctx.arc(v.x,v.y,Math.max(v.w/2,1.65/zoom),0,Math.PI*2);
    ctx.fillStyle="#fcd678";ctx.fill();
    ctx.beginPath();ctx.arc(v.x,v.y,v.hole/2,0,Math.PI*2);
    ctx.fillStyle="#091321";ctx.fill();
  }
  ctx.restore();
}
function comparisonLabel(b,choice,fill) {
  if(!b.diff || !emphasize) return "";
  const {tracks,contours,vias}=b.diff;
  const count=xs=>choice?xs.filter(t=>t.layer===choice).length:xs.length;
  const holes=choice?vias.filter(p=>p.layers.includes(choice)||p.layers.includes("*.Cu")).length:vias.length;
  const edge=fill&&count(contours)?" · 铜边 "+count(contours):"";
  return "相对初始板 · 新增或改动 "+count(tracks)+" 段 · 过孔 "+holes+edge;
}
async function parseCached(file,id) {
  if(file.geometry) return file.geometry;
  if(cache.has(file)) return cache.get(file);
  const bytes=await file.read();
  if(id!==loadId) return;
  const geo=await workerParse(bytes);
  if(id!==loadId) return;
  worker.terminate();worker=null;
  cache.set(file,geo);
  if(cache.size>4) cache.delete(cache.keys().next().value);
  return geo;
}


const palette=["#fb736b","#f3c153","#9b89fb","#49d4a6","#f08dc0","#7ed4ea","#f59740","#83a1df"];
const color=(l,b=geometry)=>l==="B.Cu"?"#54afff":l==="F.Cu"?palette[0]:palette[(b.layers.indexOf(l)-1)%(palette.length-1)+1]||"#9bc5cd";
let geometry,visibleBoard,boardFocus,worker,loadId=0,animation=0;
let viewX=0,viewY=0,scale=1,autoFit=true,showZones=true,showRefs=false,highlight="",layer="";
const cache=new Map();
const canvas=$("pcb");
const boardCanvas=()=>({w:canvas.clientWidth,h:canvas.clientHeight});
function arc(path,a,m,b) {
  const x=m[0]-a[0],y=m[1]-a[1],u=b[0]-a[0],v=b[1]-a[1];
  const d=2*(x*v-u*y);
  if(Math.abs(d)<1e-10){path.lineTo(...b);return}
  const cx=((x*x+y*y)*v-(u*u+v*v)*y)/d,cy=((u*u+v*v)*x-(x*x+y*y)*u)/d;
  path.arc(a[0]+cx,a[1]+cy,Math.hypot(cx,cy),Math.atan2(-cy,-cx),Math.atan2(v-cy,u-cx),d<0);
}
function bounds(b,filter) {
  let x=Infinity,y=Infinity,x2=-Infinity,y2=-Infinity;
  function add(a,c,r=0){x=Math.min(x,a-r);y=Math.min(y,c-r);x2=Math.max(x2,a+r);y2=Math.max(y2,c+r)}
  if(!filter && b.edges.length) {
    for(const e of b.edges) {
      if(e.type==="circle") {
        const [a,c]=e.pts;add(...a,Math.hypot(a[0]-c[0],a[1]-c[1]));
      } else for(const p of e.pts) add(...p);
    }
  } else {
    for(const p of b.pads) if(!filter||filter(p)) add(p.x,p.y,Math.max(p.w,p.h)/2);
    for(const t of b.tracks) if(!filter||filter(t)) {add(...t.a);add(...t.b);if(t.mid)add(...t.mid)}
    for(const z of b.zones) if(!filter||filter(z)) for(let i=0;i<z.xy.length;i+=2) add(z.xy[i],z.xy[i+1]);
    for(const r of b.refs) if(!filter||filter(r)) add(r.x,r.y);
  }
  return isFinite(x+x2+y+y2)?{x:(x+x2)/2,y:(y+y2)/2,w:Math.max(2,x2-x),h:Math.max(2,y2-y)}:null;
}
function fit(rect) {
  const {w,h}=boardCanvas();
  if(!rect||!w||!h) return;
  scale=Math.min(w/rect.w,h/rect.h)*.9;
  viewX=rect.x;viewY=rect.y;
}
function fitAll() {autoFit=true;if(geometry)fit(geometry.rect);queueDraw()}
function queueDraw() {
  if(animation) return;
  animation=requestAnimationFrame(()=>{animation=0;renderBoard()});
}
function boardSelection(b,query,requestedNet) {
  const term=query.trim().toUpperCase();
  if(!term) return null;
  const exact=b.names.has(term);
  const device=b.pads.find(p=>p.ref?.toUpperCase()===term)?.ref;
  const nets=new Map();
  // Only collect nets on the selected footprint. A remote pad never adds its other nets.
  if(device) for(const pad of b.pads) {
    if(pad.ref!==device||!pad.net) continue;
    if(!nets.has(pad.net)) nets.set(pad.net,new Set());
    if(pad.no) nets.get(pad.net).add(pad.no);
  }
  const single=nets.has(requestedNet)?requestedNet:"";
  const matches=name=>exact?name?.toUpperCase()===term:!!name?.toUpperCase().includes(term);
  const netMatches=net=>device?(single?net===single:nets.has(net)):matches(net);
  const endpoints=new Set();
  for(const pad of b.pads) if(pad.ref&&netMatches(pad.net)) endpoints.add(pad.ref);
  const filter=obj=>{
    if(netMatches(obj.net)) return true;
    if(!obj.ref) return false;
    if(!obj.layers&&endpoints.size<=10&&endpoints.has(obj.ref)) return true;
    return matches(obj.ref)&&(!single||!obj.layers);
  };
  const tracks=b.tracks.filter(filter).length;
  const label=[query,single||(device?nets.size+" 个关联网络":""),tracks?tracks+" 段走线":"未见走线"].filter(Boolean).join(" · ");
  return {filter,device,nets,single,label};
}
function renderGeometry(ctx,b,w,h,x,y,zoom,choice,filter,showFill,labels,device) {
  ctx.fillStyle="#0d1b29";ctx.fillRect(0,0,w,h);
  const grid=10**Math.ceil(Math.log10(12/zoom))*zoom;
  ctx.fillStyle="#24384a";
  for(let i=(w/2-x*zoom)%grid;i<w;i+=grid) for(let j=(h/2-y*zoom)%grid;j<h;j+=grid) ctx.fillRect(i,j,1.2,1.2);
  ctx.save();
  ctx.translate(w/2,h/2);
  ctx.scale(zoom,zoom);
  ctx.translate(-x,-y);
  ctx.lineJoin="round";ctx.lineCap="round";
  for(const edge of b.edges) {
    const pts=edge.pts;
    ctx.beginPath();
    if(edge.type==="circle") ctx.arc(...pts[0],Math.hypot(pts[1][0]-pts[0][0],pts[1][1]-pts[0][1]),0,Math.PI*2);
    else {
      ctx.moveTo(...pts[0]);
      if(edge.type==="arc"&&pts.length===3) arc(ctx,...pts);
      else for(const p of pts.slice(1)) ctx.lineTo(...p);
    }
    ctx.strokeStyle="#c4d2dd";ctx.lineWidth=Math.max(.04,1.2/zoom);ctx.stroke();
  }
  const inView=(a,c,r)=>Math.abs(a-x)<w/(2*zoom)+r && Math.abs(c-y)<h/(2*zoom)+r;
  const diff=emphasize && b.diff;
  const selected=choice?[choice]:[...b.layers].reverse();
  if(showFill) for(const l of selected) for(const z of b.zones) {
    if(z.layer!==l) continue;
    if(!z.path) {
      z.path=new Path2D();
      for(let i=0;i<z.xy.length;i+=2) z.path.lineTo(z.xy[i],z.xy[i+1]);
      z.path.closePath();
    }
    if(filter) ctx.globalAlpha=filter(z)?(device ? .14 : .50):.018;
    else ctx.globalAlpha=diff?(choice?.21:.065):choice?.48:.15;
    ctx.strokeStyle=ctx.fillStyle=color(l,b);
    if(z.filled) ctx.fill(z.path,"evenodd");
    else {ctx.lineWidth=1/zoom;ctx.stroke(z.path)}
  }
  for(const pass of filter?[false,true]:[true]) {
    ctx.globalAlpha=diff?(filter?(pass?.55:.05):.22):pass?1:.105;
    for(const l of selected) {
      ctx.strokeStyle=color(l,b);
      for(const t of b.tracks) {
        if(t.layer!==l || (filter && filter(t)!==pass)) continue;
        if(!t.mid && !inView((t.a[0]+t.b[0])/2,(t.a[1]+t.b[1])/2,Math.max(Math.abs(t.a[0]-t.b[0]),Math.abs(t.a[1]-t.b[1]))/2+t.width)) continue;
        ctx.beginPath();ctx.moveTo(...t.a);
        if(t.mid) arc(ctx,t.a,t.mid,t.b);
        else ctx.lineTo(...t.b);
        ctx.lineWidth=Math.max(t.width,(filter&&pass?1.8:.62)/zoom);
        ctx.stroke();
      }
    }
    if(diff) ctx.globalAlpha=filter?(pass?.8:.065):.42;
    for(const p of b.pads) {
      if(!inView(p.x,p.y,p.w+p.h) || (choice && !p.layers.includes(choice) && !p.layers.includes("*.Cu")) || (filter&&filter(p)!==pass)) continue;
      const r=Math.min(p.w,p.h)/2;
      ctx.fillStyle=p.hole?"#e3c282":color(choice||p.layers[0],b);
      ctx.beginPath();
      if(p.shape==="circle") ctx.arc(p.x,p.y,r,0,Math.PI*2);
      else {
        ctx.save();ctx.translate(p.x,p.y);ctx.rotate(p.angle);
        ctx.roundRect(-p.w/2,-p.h/2,p.w,p.h,p.shape==="oval"?r:p.shape==="roundrect"?r*.45:0);
        ctx.restore();
      }
      ctx.fill();
      if(device&&pass&&p.ref===device) {
        ctx.strokeStyle="#81ffe4";
        ctx.lineWidth=1.5/zoom;
        ctx.stroke();
      }
      if(p.hole) {ctx.fillStyle="#0d1b29";ctx.beginPath();ctx.arc(p.x,p.y,p.hole/2,0,Math.PI*2);ctx.fill()}
      if(p.no && p.w*zoom>21 && p.h*zoom>15 && pass && !p.hole) {
        ctx.font=`${Math.min(11/zoom,p.w/(p.no.length*.8))}px monospace`;
        ctx.textAlign="center";ctx.textBaseline="middle";ctx.fillStyle="#11202e";ctx.fillText(p.no,p.x,p.y);
      }
    }
  }
  ctx.globalAlpha=1;
  if(diff) drawChanges(ctx,b,selected,filter,zoom,showFill);
  if(labels||filter) for(const r of b.refs) {
    if(!inView(r.x,r.y,1)||!r.ref||(filter&&!filter(r))||(choice && r.layer!==choice)) continue;
    ctx.font=`bold ${12/zoom}px monospace`;ctx.textAlign="center";ctx.textBaseline="middle";
    ctx.strokeStyle="#0b1828";ctx.lineWidth=3/zoom;ctx.strokeText(r.ref,r.x,r.y);
    ctx.fillStyle=r.ref===device?"#81ffe4":"#fff";ctx.fillText(r.ref,r.x,r.y);
  }
  ctx.restore();
}
function drawScale(ctx,w,h) {
  const base=10**Math.floor(Math.log10(90/scale));
  const mm=[5,2,1].find(n=>n*base*scale<=90)*base;
  const len=mm*scale;
  ctx.save();ctx.translate(w-18,h-17);
  ctx.fillStyle="#0d1b29d9";ctx.fillRect(-len-10,-23,len+20,32);
  ctx.fillStyle=ctx.strokeStyle="#e8f5ff";ctx.font="11px Consolas,monospace";ctx.textAlign="center";
  ctx.fillText((+mm.toPrecision(3))+" mm",-len/2,-8);
  ctx.beginPath();ctx.moveTo(-len,-4);ctx.lineTo(-len,1);ctx.lineTo(0,1);ctx.lineTo(0,-4);ctx.lineWidth=1.5;ctx.stroke();ctx.restore();
}
function contextFor(c,w,h) {
  const ratio=Math.min(devicePixelRatio||1,2);
  c.width=Math.round(w*ratio);c.height=Math.round(h*ratio);
  const ctx=c.getContext("2d");
  ctx.scale(ratio,ratio);
  return ctx;
}
function renderBoard() {
  const {w,h}=boardCanvas();
  if(!geometry||!w||!h||$("board").classList.contains("fold")) return;
  if(autoFit) fit(geometry.rect);
  const ctx=contextFor(canvas,w,h);
  renderGeometry(ctx,geometry,w,h,viewX,viewY,scale,layer,boardFocus?.filter,showZones,showRefs,boardFocus?.device);
  drawScale(ctx,w,h);
  const description=comparisonLabel(geometry,layer,showZones);
  $("viewInfo").textContent=[boardFocus?.label,visibleBoard.label,layer||"全部铜层",description||(!boardFocus&&geometry.tracks.length+" 段走线")].filter(Boolean).join("　");
}
function renderLayers() {
  const ls=geometry?.layers||[];
  $("layers").innerHTML=["",...ls].map((l,i)=>`<button data-layer="${i}" class="${layer===l?"on":""}">${l?'<i class="swatch" style="background:'+color(l)+'"></i>'+escapeHTML(l):"全部"}</button>`).join("")+
    `<div class="grow"></div>${geometry?.diff?`<button id="diffmode" aria-pressed="${emphasize}" title="以本题初始板为基准。亮线是新增或改形走线，暗线是原有走线，金色亮点是新增过孔，虚线是铜区边界变化。" class="${emphasize?"on":""}">走线高亮 ${emphasize?"开":"关"}</button>`:""}<button id="zones" class="${showZones?"on":""}">铺铜</button><button id="refs" class="${showRefs?"on":""}">位号</button>`;
  $("layers").querySelectorAll("[data-layer]").forEach((b,i)=>b.onclick=()=>{layer=ls[i-1]||"";renderLayers();queueDraw()});
  if($("diffmode")) $("diffmode").onclick=()=>{emphasize=!emphasize;renderLayers();queueDraw()};
  $("zones").onclick=()=>{showZones=!showZones;renderLayers();queueDraw()};
  $("refs").onclick=()=>{showRefs=!showRefs;renderLayers();queueDraw()};
}
let boards=[];
function boardMenu() {
  boards=[];
  const add=(files,label,owner=null)=>files.forEach((file,i)=>{
    const more=files.length>1?" · "+(i+1)+" "+last(file.path):"";
    boards.push({file,label:label+more,owner});
  });
  add(paper.boards,"当前卷 · "+paper.name,paper);
  add(task.start,"初始板");add(task.gold,"参考板");
  for(const p of visiblePapers()) if(p!==paper) add(p.boards,"对照 · "+p.name,p);
  $("boardSelect").innerHTML=boards.map((b,i)=>`<option value="${i}">${escapeHTML(b.label)}</option>`).join("")||"<option>无板图</option>";
  loadBoard(boards[0]);
}
function workerParse(bytes) {
  return new Promise((resolve,reject)=>{
    const code="onmessage=e=>{try{postMessage(("+parseBoard.toString()+")(e.data))}catch(err){postMessage({error:err.message})}}";
    const url=URL.createObjectURL(new Blob([code],{type:"text/javascript"}));
    worker=new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage=e=>e.data.error?reject(Error(e.data.error)):resolve(e.data);
    worker.onerror=e=>reject(Error(e.message||"解析线程失败"));
    worker.postMessage(bytes,[bytes.buffer]);
  });
}
async function loadBoard(b) {
  const id=++loadId;
  const selectedNet=boardFocus?.single;
  boardFocus=null;
  $("relatedNets").hidden=true;
  worker?.terminate();worker=null;
  geometry=null;visibleBoard=b;
  $("boardMsg").hidden=false;
  $("boardMsg").textContent=b?"正在解析 "+last(b.file.path)+"…":"本题未附 KiCad 板图，可直接打分或追加答卷";
  $("viewInfo").textContent="";
  $("layers").innerHTML="";
  if(!b) return;
  try {
    const start=task.start[0];
    const geo=await parseCached(b.file,id);
    if(id!==loadId) return;
    if(b.owner && start && !geo.diff) {
      $("boardMsg").textContent="正在比对初始板走线…";
      const original=await parseCached(start,id);
      if(id!==loadId) return;
      original.copper??=initialCopper(original);
      geo.diff=additions(geo,original.copper);
    }
    geo.rect=bounds(geo);
    geo.names=new Map();
    for(const obj of [...geo.tracks,...geo.pads,...geo.zones,...geo.refs]) {
      for(const key of [obj.net,obj.ref]) if(key) geo.names.set(key.toUpperCase(),key);
    }
    geometry=geo;
    if(!geo.layers.includes(layer)) layer="";
    $("nets").innerHTML=Array.from(geo.names.values()).sort(collate.compare).map(n=>'<option value="'+escapeHTML(n)+'"></option>').join("");
    $("boardMsg").hidden=true;
    renderLayers();queueDraw();
    if(highlight) focusNet(highlight,selectedNet);
    syncReviewTargets();
  } catch(e) {
    if(id===loadId) $("boardMsg").textContent="板图读取失败 · "+e.message;
  }
}
$("boardSelect").onchange=()=>loadBoard(boards[+$("boardSelect").value]);
function focusNet(term,selectedNet) {
  if(!geometry) return;
  const selection=boardSelection(geometry,term.trim(),selectedNet);
  const box=selection?bounds(geometry,selection.filter):null;
  if(selection&&!box) {tell("未找到匹配的网络或位号");return}
  boardFocus=selection;
  const picker=$("relatedNets");
  picker.hidden=!selection?.nets.size;
  picker.replaceChildren();
  if(!picker.hidden) {
    picker.add(new Option("全部关联网络 ("+selection.nets.size+")",""));
    for(const [net,pins] of [...selection.nets].sort(([a],[b])=>collate.compare(a,b))) {
      const numbers=pins.size>3?pins.size+" 个焊盘":"焊盘 "+[...pins].join("、");
      const label=pins.size?" · "+numbers:"";
      picker.add(new Option(net+label,net));
    }
    picker.value=selection.single;
  }
  $("net").value=highlight=term.trim();
  if(box&&layer) {layer="";renderLayers()}
  if(box) {autoFit=false;fit(box)}
  queueDraw();
}
$("relatedNets").onchange=e=>focusNet(highlight,e.target.value);
$("locate").onclick=()=>focusNet($("net").value);
$("net").onkeydown=e=>{if(e.key==="Enter") $("locate").click()};
$("net").onchange=()=>focusNet($("net").value);
$("net").oninput=e=>{if(!e.target.value)focusNet("")};
function zoomAt(factor,x=canvas.clientWidth/2,y=canvas.clientHeight/2) {
  const old=scale;
  scale=Math.max(.02,Math.min(3000,scale*factor));
  autoFit=false;
  viewX+=(x-canvas.clientWidth/2)*(1/old-1/scale);
  viewY+=(y-canvas.clientHeight/2)*(1/old-1/scale);
  queueDraw();
}
canvas.onwheel=e=>{e.preventDefault();zoomAt(Math.exp(-e.deltaY*.0016),e.offsetX,e.offsetY)};
$("plus").onclick=()=>zoomAt(1.4);
$("minus").onclick=()=>zoomAt(1/1.4);
$("fit").onclick=()=>{focusNet("");fitAll()};
canvas.ondblclick=$("fit").onclick;
canvas.onpointerdown=e=>{
  canvas.setPointerCapture(e.pointerId);
  const x=viewX,y=viewY;
  canvas.onpointermove=ev=>{
    autoFit=false;
    viewX=x-(ev.clientX-e.clientX)/scale;viewY=y-(ev.clientY-e.clientY)/scale;
    queueDraw();
  };
  canvas.onlostpointercapture=()=>canvas.onpointermove=null;
};
function fold(on) {
  $("board").classList.toggle("fold",on);
  $("handle").hidden=on;
  $("fold").innerHTML=icon(on?"down":"up")+'<span class="long">'+(on?"展开看板":"PCB 看板")+'</span>';
  queueDraw();
}
$("fold").onclick=()=>fold(!$("board").classList.contains("fold"));
function setHeight(h) {
  $("board").style.height=Math.max(140,Math.min(h,$("main").clientHeight-145))+"px";
}
$("expand").onclick=()=>{
  if($("board").clientHeight>$("main").clientHeight*.66) $("board").style.height="";
  else setHeight($("main").clientHeight*.76);
};
$("handle").onpointerdown=e=>{
  const h=$("board").clientHeight;
  $("handle").setPointerCapture(e.pointerId);
  $("handle").onpointermove=ev=>setHeight(h+ev.clientY-e.clientY);
  $("handle").onlostpointercapture=()=>$("handle").onpointermove=null;
};
new ResizeObserver(queueDraw).observe(canvas);
window.addEventListener("resize",()=>{if(task&&$("board").style.height)setHeight(parseFloat($("board").style.height))});


