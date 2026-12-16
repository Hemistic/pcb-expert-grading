"use strict";
// A small self-contained training board also supplies the interactive cover preview.
function sampleBoard(variant) {
  const b={layers:["F.Cu","B.Cu"],pads:[],tracks:[],refs:[],edges:[],zones:[],contours:[]};
  const front="F.Cu",back="B.Cu";
  b.edges.push({type:"poly",pts:[[2,0],[59,0],[61,2],[61,38],[59,40],[2,40],[0,38],[0,2],[2,0]]});
  function pad(x,y,w,h,net,ref,layer=front,hole=0,shape="roundrect") {
    b.pads.push({x,y,w,h,net,ref,layers:hole?["*.Cu"]:[layer],hole,shape,angle:0});
  }
  function route(pts,net,layer=front,width=.21) {
    for(let i=1;i<pts.length;i++) b.tracks.push({a:pts[i-1],b:pts[i],net,layer,width});
  }
  function via(x,y,n) {pad(x,y,.69,.69,n,"",front,.33,"circle")}
  for(const x of [3,58]) for(const y of [3,37]) pad(x,y,3.2,3.2,"GND","",front,2.2,"circle");
  b.refs.push({ref:"U1",x:18,y:20,layer:front},{ref:"J1",x:56,y:20,layer:front});
  for(let i=0;i<16;i++) {
    const y=10.625+i*1.25,net="IO"+Math.floor(i/2)+(i%2?"_N":"_P");
    for(let j=0;j<16;j++) {
      const x=8.625+j*1.25;
      if(j>3&&j<12&&i>3&&i<12) continue;
      pad(x,y,.65,.65,j===15?net:"GND","U1",front,0,"circle");
      if(i%2===0&&j%2===0&&j!==14) via(x+.625,y+.625,"GND");
    }
    const jY=5+i*2;
    pad(56,jY,3.2,.96,net,"J1");
    if(variant!=="start") {
      const shift=(7.5-i)*.75;
      const bend=36+Math.abs(shift)*.3;
      if(variant==="gap"&&i===7) route([[27.375,y],[32,y]],net);
      else route([[27.375,y],[bend,y],[bend+Math.abs(shift),jY],[56,jY]],net);
    }
    const mirror=i<8?1:-1;
    const bx=9+i*1.19;
    route([[bx,mirror===1?9:31],[bx-4,mirror===1?5:35],[5,mirror===1?5:35]],"GND",back,.28);
    if(i%2===0) {
      const cx=30+i*1.45;
      for(const cy of [4,36]) {
        pad(cx,cy,1,1.5,"GND","C"+i);
        pad(cx+1.4,cy,1,1.5,"VCC","C"+i);
        via(cx+1.4,cy+(cy===4?1.7:-1.7),"VCC");
      }
    }
  }
  for(let i=0;i<8;i++) {
    const x=31+i*1.4,y=7+i*.9;
    const n="CLK"+i;
    via(x,y,n);via(x-2,33-i*.9,n);
    route([[x,y],[x,18-i*.32],[x-2,20-i*.32],[x-2,33-i*.9]],n,back,.25);
  }
  for(let i=0;i<12;i++) {
    const x=6.5+i*1.8;
    pad(x,3,1.23,1.23,"GND","J2",front,.62,"circle");
    pad(x,37,1.23,1.23,"GND","J3",front,.62,"circle");
    route([[x,3],[x,5],[x+3,8],[x+3,10]],"GND",front);
    route([[x,37],[x,35],[x+3,32],[x+3,30]],"GND",front);
  }
  return b;
}
const preview=sampleBoard("full");
new ResizeObserver(()=>{
  const c=$("cover"),w=c.clientWidth,h=c.clientHeight;
  if(!w||!h) return;
  const ctx=contextFor(c,w,h);
  ctx.translate(w/2,h/2);ctx.rotate(-.29);ctx.translate(-w,-h);
  renderGeometry(ctx,preview,w*2,h*2,32,20,Math.max(w/54,h/47),"",null,false,false);
}).observe($("cover"));
$("demo").onclick=async()=>{
  const text="# 双层接口板 · 试评示例\n\n将 U1 右侧的 8 对信号连接到 J1。对照初始板和参考板，检查每根走线能否到达接插件，核对成对走线的间距和转角。\n\n| 分项 | 满分 | 条件 |\n|---|---:|---|\n| 端点连接 | 80 | 每根线从 U1 接至 J1 得 5 分。 |\n| 成对布线 | 20 | 各对线同层并行，转角规整，每对 2.5 分。 |";
  const board=(dir,v)=>({...entry(dir+"/sample.kicad_pcb",0,async()=>encoder.encode(v)),geometry:sampleBoard(v)});
  const t=await identifyTask([entry("instruction.md",text.length,async()=>encoder.encode(text))],"试评示例",[],[]);
  t.demo=true;t.start=[board("input","start")];t.gold=[board("gold","full")];
  // The sample scorer misses the endpoint gap. The board review catches it.
  for(const [name,v,scores] of [["示例卷 A","gap",[80,17.5]],["示例卷 B","full",[80,20]]]) {
    const score=JSON.stringify({score:sum(scores),items:scores.map((n,i)=>({name:t.publicRows[i].title,max:t.publicRows[i].limit,score:n}))});
    const f=entry(name+"/score.json",score.length,async()=>encoder.encode(score));
    await addGroups(t,[{name,files:[f],boards:[board(name,v)]}]);
    const p=t.papers.at(-1),[connection,pair]=p.rows;
    const gap=v==="gap";
    connection.raw.evidence={net:"IO3_N"};
    pair.raw.evidence={nets:["IO3_P","IO3_N"],reason:gap?"IO3_N 缺少后半段，无法与 IO3_P 全程并行":""};
    p.exampleAdvice={
      items:{
        [connection.id]:{score:gap?75:80,note:gap?"IO3_N 从 U1 出来只走到板中间，J1 端还没接上。":"从 U1 到 J1 的信号线都接到了对应焊盘。"},
        [pair.id]:{score:gap?18:20,note:gap?"IO3 这对线只并排走了前半段，补线时沿着正线走。":"各对线在同一面并排走，转角处也保持了间距。"}
      },
      total:gap?93:100,
      overall:gap
        ?"端点连通占八成，成对布线占两成，这样分配合理。一根负线断开就会影响整对信号，机评漏掉了这个断点，端点分给高了。\nU1 到 J1 的其余线对走向规整。IO3_N 只走到板中间，J1 端悬空，后半段只剩 IO3_P 单独走线。"
        :"端点连通占大头，再按每对线的伴走情况给分，轻重合适。这份板两项都做到了，给满分有依据。\nU1 到 J1 的八对差分线都接到了对应焊盘，正负线在同一铜层并行，转弯处间距也保持得好。",
      evidence:gap?"机评漏掉了 IO3_N 的断点。只接通了 15 根线，按端点要求应扣 5 分。":"示例板的各组端点和成对布线均满足题目要求。"
    };
  }
  tasks=[t];selectTask(t);
};

