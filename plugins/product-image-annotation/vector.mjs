import sharp from 'sharp';
import { createHash } from 'node:crypto';

const limit = 4_000_000;
const complex = '色层过多或轮廓过于复杂，无法可靠转成路径。请优先选择未压缩的平面标志原稿。';
const hex = c => '#' + c.map(v => v.toString(16).padStart(2,'0')).join('').toUpperCase();
const distance = (a,b) => (a[0]-b[0])**2 + (a[1]-b[1])**2 + (a[2]-b[2])**2;

// Sample flat interiors. Mixed edge pixels carry coverage, not new printing inks.
function palette(pixels, width, lossy) {
  const counts = new Map(), lines = new Map();
  let opaque = 0, clear = 0, soft = 0;
  for (let p=0;p<pixels.length;p+=4) {
    const a=pixels[p+3];
    if (a<16) { clear++; continue; }
    if (a<250) { soft++; continue; }
    opaque++;
    const key=pixels.readUIntBE(p,3);
    const same = d => p+d>=0 && p+d<pixels.length && pixels[p+d+3]>=250 && pixels.readUIntBE(p+d,3)===key;
    const flatX=p/4%width>0 && p/4%width<width-1 && same(-4) && same(4);
    const flatY=same(-4*width) && same(4*width);
    if (!lossy && !(flatX && flatY)) {
      const isolatedLine = flatX && same(-8) && same(8) && same(-12) && same(12) ||
        flatY && same(-8*width) && same(8*width) && same(-12*width) && same(12*width);
      if (isolatedLine) lines.set(key,(lines.get(key)||0)+1);
      continue;
    }
    counts.set(key,(counts.get(key)||0)+1);
    if (counts.size>60000) throw Error(complex);
  }
  if (opaque<4) throw Error('没有足够的实色像素，请换用更清晰的 LOGO。');
  if (soft>Math.max(60,(opaque+clear)*.18)) throw Error('暂不支持大面积半透明，请提供实色 LOGO。');
  const colors=[];
  for (const [key,n] of [...counts].sort((a,b)=>b[1]-a[1])) {
    if (n<(lossy?Math.max(8,opaque*.00018):2)) break;
    const c=[key>>16,key>>8&255,key&255];
    if (colors.some(v=>distance(v,c)<(lossy?1600:4))) continue;
    colors.push(c);
    if (colors.length>12) {
      // History stores the decoded JPEG in a PNG. Retry the compressed-art
      // palette only when most top swatches are noise around the same paper.
      if(!lossy && !clear && !soft && counts.size>24 &&
        colors.filter(c=>distance(c,colors[0])<=12**2).length>=9) {
        return palette(pixels,width,true);
      }
      throw Error(complex);
    }
  }
  if (colors.length<2 && !lossy && !clear && !soft) {
    const line=[...lines].filter(([k,n])=>n>=2 && !counts.has(k)).sort((a,b)=>b[1]-a[1])[0];
    if(line) colors.push([line[0]>>16,line[0]>>8&255,line[0]&255]);
  }
  if (!colors.length) throw Error(complex);
  return {colors,transparent:!!(clear || soft),lossy};
}

function separate(pixels, colors) {
  const size=pixels.length/4, first=new Uint8Array(size), second=new Uint8Array(size), amount=new Uint8Array(size);
  let bad=0, visible=0;
  for(let i=0;i<size;i++) {
    const p=i*4;
    if(!pixels[p+3]) continue;
    visible++;
    const rgb=[pixels[p],pixels[p+1],pixels[p+2]];
    let j=0, min=Infinity;
    for(let k=0;k<colors.length;k++) {
      const d=distance(rgb,colors[k]);
      if(d<min) { min=d; j=k; }
    }
    first[i]=second[i]=j;
    if(!min) continue;
    let residual=min;
    for(let m=0;m<colors.length;m++) for(let k=m+1;k<colors.length;k++) {
      const a=colors[m];
      const b=colors[k];
      const t=Math.min(1,((rgb[0]-a[0])*(b[0]-a[0])+(rgb[1]-a[1])*(b[1]-a[1])+(rgb[2]-a[2])*(b[2]-a[2]))/distance(a,b));
      if(t<=0) continue;
      const err=(rgb[0]-a[0]-(b[0]-a[0])*t)**2+(rgb[1]-a[1]-(b[1]-a[1])*t)**2+(rgb[2]-a[2]-(b[2]-a[2])*t)**2;
      if(err<residual) { residual=err; first[i]=m; second[i]=k; amount[i]=Math.round(t*255); }
    }
    if(residual>24**2 && pixels[p+3]>127) bad++;
  }
  if(bad>visible*.045) throw Error(complex);
  return {first,second,amount};
}

const round = n => Math.round(n*100)/100;
// Fit only closed, nearly circular boundaries within a subpixel tolerance.
// Keeping their common shape avoids little gaps between two sides of a hairline ring.
function circularPath(points) {
  if (points.length<80) return;
  let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity;
  for (const [x,y] of points) {
    left=Math.min(left,x); right=Math.max(right,x); top=Math.min(top,y); bottom=Math.max(bottom,y);
  }
  const cx=(left+right)/2,cy=(top+bottom)/2;
  if(Math.abs((right-left)-(bottom-top))>.6)return;
  const radii=points.map(([x,y])=>Math.hypot(x-cx,y-cy));
  const r=radii.reduce((s,n)=>s+n,0)/points.length;
  if(r<10 || Math.max(...radii)-Math.min(...radii)>.82 || Math.abs(points.length-8*r)>9)return;
  const segments=12, step=2*Math.PI/segments, t=4/3*Math.tan(step/4)*r;
  const path=[['M',round(cx+r),round(cy)]];
  for(let i=0;i<segments;i++) {
    const a=i*step,b=a+step,x=cx+r*Math.cos(b),y=cy+r*Math.sin(b);
    path.push(['C',round(cx+r*Math.cos(a)-t*Math.sin(a)),round(cy+r*Math.sin(a)+t*Math.cos(a)),
      round(x+t*Math.sin(b)),round(y-t*Math.cos(b)),round(x),round(y)]);
  }
  return [...path,['Z']];
}

function simplify(points, linework) {
  const circle=points.length>600 && circularPath(points);
  if(circle) return circle;
  let far=0, radius=0;
  const [x,y]=points[0];
  for(let i=1;i<points.length;i++) {
    const r=(points[i][0]-x)**2+(points[i][1]-y)**2;
    if(r>radius) {far=i;radius=r;}
  }
  points.push(points[0]);
  const stack=[[0,far],[far,points.length-1]], keep=new Uint8Array(points.length);
  keep[0]=keep[far]=1;
  while(stack.length) {
    const [l,r]=stack.pop(), [ax,ay]=points[l], dx=points[r][0]-ax, dy=points[r][1]-ay;
    let threshold=.24**2, mid;
    for(let i=l+1;i<r;i++) {
      const u=points[i][0]-ax,v=points[i][1]-ay;
      const t=Math.max(0,Math.min(1,(u*dx+v*dy)/(dx*dx+dy*dy||1)));
      const d=(u-t*dx)**2+(v-t*dy)**2;
      if(d>threshold){threshold=d;mid=i;}
    }
    if(mid!==undefined){keep[mid]=1;stack.push([l,mid],[mid,r]);}
  }
  let pts=points.filter((_,i)=>keep[i]);
  if(pts.length<3) pts=points.slice(0,-1);
  // Smooth gentle bends only. At corners and narrow counterforms retain straight segments.
  const unit=(a,b)=>{
    const x=b[0]-a[0],y=b[1]-a[1],len=Math.hypot(x,y)||1;
    return [x/len,y/len];
  };
  const tangents=pts.map((b,i)=>{
    const a=pts[(i+pts.length-1)%pts.length], c=pts[(i+1)%pts.length];
    const u=unit(a,b),v=unit(b,c);
    return u[0]*v[0]+u[1]*v[1]>(linework ? .62 : .87) ? unit([0,0],[u[0]+v[0],u[1]+v[1]]) : null;
  });
  const path=[['M',...pts[0].map(round)]];
  for(let i=0;i<pts.length;i++) {
    const j=(i+1)%pts.length,a=pts[i],b=pts[j],u=tangents[i],v=tangents[j];
    const len=Math.hypot(b[0]-a[0],b[1]-a[1]);
    if(linework && (u || v) && len<9 && len>.8) {
      const chord=unit(a,b);
      const offset=t=>t ? Math.max(-.32,Math.min(.32,(t[1]*chord[0]-t[0]*chord[1])*len/3)) : 0;
      const left=offset(u),right=offset(v);
      path.push(['C',round(a[0]+len*chord[0]/3-left*chord[1]),round(a[1]+len*chord[1]/3+left*chord[0]),
        round(b[0]-len*chord[0]/3+right*chord[1]),round(b[1]-len*chord[1]/3-right*chord[0]),...b.map(round)]);
    } else if(!linework && u && v && len<18 && len>1.2) {
      const t=len/3;
      path.push(['C',round(a[0]+u[0]*t),round(a[1]+u[1]*t),round(b[0]-v[0]*t),round(b[1]-v[1]*t),...b.map(round)]);
    } else if(j) path.push(['L',...b.map(round)]);
  }
  path.push(['Z']);
  return path;
}

// Only straighten long, nearly level runs. Keep the original endpoints at bends.
function alignRuns(points) {
  const n=points.length;
  if(n<24)return;
  for(const axis of [0,1]) {
    const other=1-axis;
    function step(i) {
      const a=points[i%n],b=points[(i+1)%n];
      return Math.abs(b[axis]-a[axis])<.45 ? Math.sign(b[other]-a[other]) : 0;
    }
    let start=0;
    while(start<n && step(start))start++;
    if(start===n)continue;
    for(let i=start+1;i<start+n;) {
      const direction=step(i);
      if(!direction){i++;continue;}
      const begin=i;
      let lo=Infinity,hi=-Infinity,total=0;
      for(;;) {
        const v=points[i%n][axis];
        total+=v;lo=Math.min(lo,v);hi=Math.max(hi,v);
        if(step(i)!==direction)break;
        i++;
      }
      if(hi-lo>.65 || Math.abs(points[i%n][other]-points[begin%n][other])<12) continue;
      const avg=total/(i-begin+1);
      for(let j=begin;j<=i;j++)points[j%n][axis]=avg;
    }
  }
}

class ContourLimit extends Error {}

// March on pixel centres. Edge IDs are shared by adjacent cells; even-odd fill keeps holes open.
function contours(mask,w,h,linework) {
  const links=new Map();
  function connect(a,b) {
    for(const [i,j] of [[a,b],[b,a]]) {
      if(!links.has(i)) links.set(i,[]);
      links.get(i).push(j);
    }
    if(links.size>85000) throw new ContourLimit(complex);
  }
  for(let y=0;y<h-1;y++) for(let x=0;x<w-1;x++){
    const i=y*w+x, a=mask[i]>127,b=mask[i+1]>127,c=mask[i+w+1]>127,d=mask[i+w]>127;
    if(a===b && b===c && c===d) continue;
    const top=i*2,right=top+3,bottom=top+w*2,left=top+1;
    if(a===c && b===d) {
      if(!a) {connect(left,top);connect(right,bottom);}
      else {connect(top,right);connect(bottom,left);}
    } else {
      const edges=[];
      if(a!==b)edges.push(top);
      if(b!==c)edges.push(right);
      if(c!==d)edges.push(bottom);
      if(d!==a)edges.push(left);
      connect(edges[0],edges[1]);
    }
  }
  const commands=[];
  for(const start of links.keys()){
    let key=start,prev=-1;
    const points=[];
    do{
      const i=key>>1,vertical=key&1;
      const t=(127.5-mask[i])/(mask[i+(vertical?w:1)]-mask[i]);
      points.push([i%w-.5+(vertical?0:t),Math.floor(i/w)-.5+(vertical?t:0)]);
      const neighbors=links.get(key);
      links.delete(key);
      [prev,key]=[key,neighbors[0]===prev?neighbors[1]:neighbors[0]];
    }while(key!==start);
    if(points.length>20000) throw Error(complex);
    if(linework)alignRuns(points);
    commands.push(...simplify(points,linework));
  }
  return commands;
}

// Split a pale stroke touching a darker fill only when it has its own interior.
// A narrow fringe with a dark neighbour throughout is just antialiasing.
function splitStrokes(shade,owners,marks,width,queue) {
  const weak=new Uint8Array(shade.length);
  for(let i=0;i<shade.length;i++) {
    if(!owners[i])continue;
    const m=marks[owners[i]-1];
    if(m.n>=100 && shade[i]<m.peak*.74) weak[i]=1;
  }
  const hist=new Uint32Array(256),core=new Uint8Array(shade.length);
  for(let i=0;i<weak.length;i++) {
    if(!weak[i])continue;
    const cut=marks[owners[i]-1].peak*.74;
    let n=1,inside=0;
    hist.fill(0);
    queue[0]=i;weak[i]=0;
    for(let j=0;j<n;j++) {
      const q=queue[j];
      let edge=false;
      for(const k of [q-width,q+width,q%width?q-1:-1,(q+1)%width?q+1:-1]) {
        if(weak[k]){queue[n++]=k;weak[k]=0;}
        if(shade[k]>=cut)edge=true;
      }
      if(!edge && shade[q]>=55){inside++;hist[shade[q]]++;core[q]=1;}
    }
    if(inside<12 || inside<n*.12)continue;
    let level=255, count=0;
    while(level>0 && count<inside*.4)count+=hist[--level];
    if(level<75)continue;
    if(marks.length>=6000)throw Error(complex);
    marks.push({n,strength:level});
    for(let j=0;j<n;j++) {
      const q=queue[j];
      if(core[q] || core[q-width] || core[q+width] || (q%width && core[q-1]) || ((q+1)%width && core[q+1]))
        owners[q]=marks.length;
    }
  }
}

// Each connected stroke votes once for an ink. Flat interiors are measured
// independently so that many thin letters cannot darken a solid fill.
function lineInks(pixels,width,paper,shade,owners,marks) {
  // Histograms keep median sampling bounded even for a large flat patch.
  function median(bins,n) {
    let i=0;
    while(i<255 && n>=bins[i]) n-=bins[i++];
    return i;
  }
  for(const m of marks)Object.assign(m,{sum:[0,0,0],mass:0,left:width,right:0,top:shade.length,bottom:0});
  for(let i=0;i<owners.length;i++) {
    if(!owners[i])continue;
    const m=marks[owners[i]-1],x=i%width,y=Math.floor(i/width);
    m.left=Math.min(m.left,x);m.right=Math.max(m.right,x);
    m.top=Math.min(m.top,y);m.bottom=Math.max(m.bottom,y);
    if(shade[i]<m.strength)continue;
    const u=pixels[i*4]-paper[0],v=pixels[i*4+1]-paper[1],w=pixels[i*4+2]-paper[2];
    const strength=Math.max(u,v,w)-Math.min(u,v,w);
    const weight=1+Math.min(10,(strength/26)**2);
    for(let c=0;c<3;c++)m.sum[c]+=pixels[i*4+c]*weight;
    m.mass+=weight;
    if(m.n<100 || x<2 || x>=width-2)continue;
    let solid=true;
    for(const k of [i-2,i+2,i-width*2,i+width*2,i-2*width-2,i+2*width+2,i-2*width+2,i+2*width-2]) {
      if(owners[k]!==owners[i] || Math.abs(shade[k]-shade[i])>9){solid=false;break;}
    }
    if(solid) {
      m.bins??=Array.from({length:3},()=>new Uint32Array(256));
      for(let c=0;c<3;c++)m.bins[c][pixels[4*i+c]]++;
      m.flat=(m.flat||0)+1;
    }
  }
  const colors=[paper], weights=[0], classes=['paper'],solids=[],broad=[];
  for(const m of [...marks].sort((a,b)=>b.n-a.n)) {
    if(!m.mass)continue;
    m.color=m.sum.map(v=>Math.round(v/m.mass));
    if(m.flat>=m.n*.28) {
      const center=m.bins.map(bins=>median(bins,m.flat>>1));
      m.color=center.map((v,c)=>v<=1 && m.color[c]<=1?0:v);
      m.solid=true;
    }
    const wide=!m.solid && m.flat>=Math.max(64,m.n*.08);
    const type=m.solid?'solid':wide?'broad':'stroke';
    // Letter counters and isolated pieces within a solid mark share its ink.
    const parent=solids.find(s=>m.left>s.left && m.right<s.right && m.top>s.top && m.bottom<s.bottom &&
      distance(s.color,m.color)<40**2);
    if(parent && !m.solid){m.ink=parent.ink;continue;}
    if(!m.solid && !wide) {
      const near=broad.find(s=>distance(m.color,s.color)<13**2 &&
        m.left>=s.left-1 && m.right<=s.right+1 && m.top>=s.top-1 && m.bottom<=s.bottom+1);
      if(near){m.ink=near.ink;continue;}
    }
    let best=0,err=Infinity;
    for(let k=1;k<colors.length;k++) {
      const d=distance(m.color,colors[k]);
      if(d<err && classes[k]===type){best=k;err=d;}
    }
    const tolerance=m.solid?15:m.strength>=165?42:28;
    if(m.n>=100 && err>tolerance**2) {
      if(colors.length>=12)throw Error(complex);
      best=colors.length;
      colors.push(m.color);weights.push(0);classes.push(type);
    }
    if(m.solid)solids.push(m);
    if(wide)broad.push(m);
    if(best && m.n>=100 && !m.solid) {
      m.mass=Math.min(m.n*1.5,m.mass);
      colors[best]=colors[best].map((v,c)=>(v*weights[best]+m.color[c]*m.mass)/(weights[best]+m.mass));
      weights[best]+=m.mass;
    }
    if(m.n<100)for(let k=0;k<colors.length;k++){
      const d=distance(colors[k],m.color);
      if(d<err){best=k;err=d;}
    }
    m.ink=best;
  }
  // Print continuous fills on top of strokes. Keep the existing underlap at joins.
  const order=colors.map((_,i)=>i).sort((a,b)=>(classes[a]==='solid')-(classes[b]==='solid'));
  for(const m of marks)m.ink=order.indexOf(m.ink||0);
  return order.map(i=>colors[i].map(Math.round));
}

// A compressed line drawing on plain paper can have thousands of edge shades.
// Estimate one solid ink per connected mark, keeping the white space between marks.
function lineArt(pixels,width,height,paper) {
  const size=width*height, shade=new Uint8Array(size), owners=new Uint16Array(size);
  const queue=new Uint32Array(size), marks=[];
  let uniform=0;
  for(let i=0;i<size;i++) {
    const p=i*4, d=Math.hypot(pixels[p]-paper[0],pixels[p+1]-paper[1],pixels[p+2]-paper[2]);
    if (d<18)uniform++;
    if (d>50)shade[i]=Math.min(255,Math.round(d/Math.sqrt(3)));
  }
  if(uniform<size*.58)throw Error(complex);
  const hist=new Uint32Array(256);
  for(let i=0;i<size;i++){
    if(!shade[i]||owners[i])continue;
    if(marks.length>=6000) throw Error(complex);
    hist.fill(0);
    let n=1;
    queue[0]=i;owners[i]=marks.length+1;
    for(let j=0;j<n;j++){
      const q=queue[j];
      hist[shade[q]]++;
      for(const k of [q-width,q+width,q%width?q-1:-1,(q+1)%width?q+1:-1]){
        if(shade[k]&&!owners[k]){queue[n++]=k;owners[k]=owners[i];}
      }
    }
    let level=255,mass=hist[255];
    while(mass<n*.2)mass+=hist[--level];
    const peak=level;
    while(mass<n*.44)mass+=hist[--level];
    marks.push({n,peak,strength:peak>195 ? Math.round(peak*.82):level});
  }
  splitStrokes(shade,owners,marks,width,queue);
  const colors=lineInks(pixels,width,paper,shade,owners,marks);
  const second=new Uint8Array(size),amount=new Uint8Array(size);
  let bad=0;
  for(let i=0;i<size;i++){
    if(!owners[i])continue;
    const k=marks[owners[i]-1].ink;
    if(!k) continue;
    const ink=colors[k];
    second[i]=k;
    const den=distance(ink,paper);
    let t=0;
    for(let c=0;c<3;c++)t+=(pixels[4*i+c]-paper[c])*(ink[c]-paper[c]);
    t=Math.min(1,Math.max(0,t/den));
    amount[i]=Math.round(255*t);
    if(ink.some((v,c)=>Math.abs(pixels[4*i+c]-paper[c]-(v-paper[c])*t)>36))bad++;
  }
  if(bad>size*.025)throw Error(complex);
  return {first:new Uint8Array(size),second,amount,colors};
}

// JPEG fringes create spurious ink-to-ink contours even on small crops.
// Use the same stroke reconstruction before hitting the contour budget.
function fragmented(parts,colors,width) {
  if(colors.length<4)return false;
  const {first,second,amount}=parts;
  const labels=first.map((v,i)=>amount[i]>127?second[i]:v);
  let boundaries=0,joins=0,empty=0;
  for(let i=0;i<labels.length;i++) {
    const v=labels[i];
    if(!v)empty++;
    for(const n of [i-width,i%width?i-1:-1]){
      if(n<0 || labels[n]===v)continue;
      if(!v || !labels[n])boundaries++;
      else joins++;
    }
  }
  return empty>labels.length*.55 && joins>Math.max(200,boundaries*.25);
}

function trace(pixels,width,height,{colors,transparent,lossy}) {
  const parts=separate(pixels,colors);
  const normal=()=>traceLayers(pixels,width,height,colors,parts,transparent);
  if(!lossy || transparent)return normal();
  const strokes=()=>{
    const marks=lineArt(pixels,width,height,colors[0]);
    return traceLayers(pixels,width,height,marks.colors,marks,false,true);
  };
  if(fragmented(parts,colors,width)) {
    try {return strokes();}
    catch(error) {if(error.message!==complex)throw error;}
    return normal();
  }
  try {return normal();}
  catch(error) {
    if(!(error instanceof ContourLimit))throw error;
    return strokes();
  }
}

function traceLayers(pixels,width,height,colors,{first,second,amount},transparent,independent=transparent) {
  const mask=new Uint8Array((width+2)*(height+2)),layers=[];
  // Inner edges between adjacent fills can have partial alpha in a rasterized logo.
  // Let the lower ink extend under the next ink, but never into empty background.
  const dominant=first.map((v,i)=>amount[i]>127?second[i]:v);
  let count=0;
  for(let k=0;k<colors.length;k++) {
    let commands;
    if(!k && !transparent) commands=[['M',0,0],['L',width,0],['L',width,height],['L',0,height],['Z']];
    else {
      for(let y=0,i=0;y<height;y++) for(let x=0;x<width;x++,i++) {
        const weight=independent ? (first[i]===k?255-amount[i]:0)+(second[i]===k?amount[i]:0)
          : (first[i]>=k?255-amount[i]:0)+(second[i]>=k?amount[i]:0);
        const p=(y+1)*(width+2)+1+x, alpha=pixels[4*i+3];
        mask[p]=Math.round(alpha*weight/255);
        if(independent && alpha>=160 && dominant[i]>k) {
          for(const j of [x?i-1:-1,x+1<width?i+1:-1,i-width,i+width]) {
            if(dominant[j]===k && pixels[4*j+3]>=160) {mask[p]=255;break;}
          }
        }
      }
      // Reconstruct a narrow ridge split across adjacent pixels.
      const stride=width+2, raw=mask.slice();
      for(let y=1;y<=height;y++)for(let x=1;x<=width;x++) {
        const p=y*stride+x,v=raw[p];
        if(v<65 || v>195) continue;
        for(const d of [1,stride]){
          const n=raw[p+d];
          if(n>=65 && n<=195 && v+n>200 && raw[p-d]<38 && raw[p+2*d]<38) {
            mask[p]=Math.max(mask[p],Math.min(255,Math.round(v*1.2)));
            mask[p+d]=Math.max(mask[p+d],Math.min(255,Math.round(n*1.2)));
          }
        }
      }
      commands=contours(mask,width+2,height+2,independent && !transparent);
    }
    count+=commands.length;
    if(count>24000) throw new ContourLimit(complex);
    if(commands.length)layers.push({ink:hex(colors[k]),commands});
  }
  if(!layers.length || (!transparent && layers.length===1)) throw Error('未分辨出图形和底色，请使用轮廓更清楚的原图。');
  return layers;
}

// Sample interiors, not the hundreds of intermediate colours along JPEG edges.
// Connected colour bins group a smooth ramp without merging separate flat inks.
function families(data,w,h) {
  const bins=new Map(), size=w*h;
  for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){
    const i=4*(y*w+x);
    if(data[i+3]!==255)continue;
    let flat=true;
    for(const d of [-4,4,-4*w,4*w]){
      if(Math.abs(data[i]-data[i+d])>6 || Math.abs(data[i+1]-data[i+d+1])>6 || Math.abs(data[i+2]-data[i+d+2])>6){flat=false;break;}
    }
    if(!flat)continue;
    const key=(data[i]>>3)*1024+(data[i+1]>>3)*32+(data[i+2]>>3);
    const b=bins.get(key)??{n:0,sum:[0,0,0],key};
    b.n++;
    for(let c=0;c<3;c++) b.sum[c]+=data[i+c];
    bins.set(key,b);
  }
  const groups=[];
  for(const [key,b] of bins)if(b.n<Math.max(5,size*.000045))bins.delete(key);
  if(bins.size>256)throw Error(complex);
  for(const [key,first] of bins) {
    const queue=[first], sum=[0,0,0];let n=0;
    bins.delete(key);
    for(const bin of queue) {
      n+=bin.n;
      for(let c=0;c<3;c++)sum[c]+=bin.sum[c];
      for(const [k,b] of bins)if(Math.abs((k>>10)-(bin.key>>10))<=1 && Math.abs((k>>5&31)-(bin.key>>5&31))<=1 && Math.abs((k&31)-(bin.key&31))<=1){
        queue.push(b);bins.delete(k);
      }
    }
    const rgb=sum.map(v=>Math.round(v/n));
    groups.push({n,rgb,queue});
  }
  return groups.sort((a,b)=>b.n-a.n);
}

// Fit only continuous fields with a low reconstruction error. A photograph or
// an ambiguous cluster must not silently turn into a few flat colour bands.
function shade(samples,w,h) {
  const means=[0,1,2].map(c=>samples.reduce((s,p)=>s+p[2+c],0)/samples.length);
  const variance=means.map((m,c)=>samples.reduce((s,p)=>s+(p[2+c]-m)**2,0)/samples.length);
  const channel=variance.indexOf(Math.max(...variance));
  if(variance[channel]<25) return;
  if(samples.length<64) throw Error(complex);
  let best={score:0,x:w/2,y:h/2};
  for(const step of [.125,.025,.005]){
    const cx=best.x,cy=best.y;
    for(let i=-5;i<=5;i++)for(let j=-5;j<=5;j++){
      const x=cx+i*step*w, y=cy+j*step*h;
      let a=0,b=0,c=0;
      for(let t=0;t<samples.length;t++){
        const p=samples[t],r=Math.sqrt((p[0]-x)**2+(p[1]-y)**2);
        a+=r;b+=r*r;c+=r*(p[channel+2]-means[channel]);
      }
      const score=c*c/(b-a*a/samples.length);
      if(score>best.score) best={score,x,y};
    }
  }
  const {x,y}=best;
  let sum=0,sum2=0,near=Infinity,far=0;
  const cov=[0,0,0];
  for(let t=0;t<samples.length;t++){
    const p=samples[t],r=Math.hypot(p[0]-x,p[1]-y);
    sum+=r;sum2+=r*r;near=Math.min(near,r);far=Math.max(far,r);
    for(let c=0;c<3;c++) cov[c]+=(p[c+2]-means[c])*r;
  }
  const rate=cov.map(v=>v/(sum2-sum*sum/samples.length));
  if(variance.some((v,c)=>v-rate[c]*cov[c]/samples.length>16)) throw Error(complex);
  const at=r=>means.map((m,c)=>Math.max(0,Math.min(255,Math.round(m+rate[c]*(r-sum/samples.length)))));
  return {x:round(x),y:round(y),near:round(near),far:round(far),inner:at(near),outer:at(far)};
}

function traceBadge(pixels,w,h){
  const groups=families(pixels,w,h);
  const n=w*h;
  // On small logos the two-pixel fringe takes up more of the image.
  const coverage=.72-Math.min(.09,40/Math.min(w,h));
  if(groups.length<2 || groups.length>12 || groups.reduce((s,g)=>s+g.n,0)<n*coverage)throw Error(complex);
  const owners=new Map();
  for(const g of groups){
    g.sample=[];
    for(const b of g.queue)owners.set(b.key,g);
  }
  for(let i=0;i<n;i+=Math.max(1,Math.floor(n/80000))){
    const p=i*4,key=(pixels[p]>>3)*1024+(pixels[p+1]>>3)*32+(pixels[p+2]>>3);
    const group=owners.get(key);
    if(!group || i%w<2 || i%w>=w-2 || i<2*w || i>=n-2*w)continue;
    // Ignore chroma ringing from a different ink when fitting the ramp.
    if([-8,8,-8*w,8*w].some(d=>[0,1,2].some(c=>Math.abs(pixels[p+c]-pixels[p+d+c])>6)))continue;
    group.sample.push([i%w+.5,Math.floor(i/w)+.5,pixels[p],pixels[p+1],pixels[p+2]]);
  }
  const colors=groups.map(g=>g.rgb),gradients=[];
  for(const g of groups) {
    if(g.sample.length<4)continue;
    const ramp=shade(g.sample,w,h);
    if(ramp)gradients.push({index:groups.indexOf(g),ramp});
  }
  const adjusted=Buffer.from(pixels);
  for(let i=0;i<n;i++){
    const p=i*4;
    if(pixels[p+3]!==255)throw Error(complex);
    const owner=owners.get((pixels[p]>>3)*1024+(pixels[p+1]>>3)*32+(pixels[p+2]>>3));
    if(owner)for(let c=0;c<3;c++)adjusted[p+c]=owner.rgb[c];
  }
  const parts=separate(adjusted,colors);
  const layers=traceLayers(adjusted,w,h,colors,parts,false,true);
  if(layers.length!==colors.length)throw Error(complex);
  for(const {index,ramp} of gradients)layers[index].gradient=ramp;
  return layers;
}

function renderSvg(width,height,layers) {
  const gradients=[];
  const paths=layers.map(({ink,commands,gradient:g},i)=>{
    if(g){
      gradients.push('<radialGradient id="r'+i+'" gradientUnits="userSpaceOnUse" cx="'+g.x+'" cy="'+g.y+'" r="'+g.far+'">'+
        '<stop offset="'+(g.near/g.far).toFixed(6)+'" stop-color="'+hex(g.inner)+'"/><stop offset="1" stop-color="'+hex(g.outer)+'"/></radialGradient>');
      ink='url(#r'+i+')';
    }
    return '<path fill="'+ink+'" fill-rule="evenodd" d="'+commands.map(([op,...xy])=>op+xy.join(' ')).join('')+'"/>';
  });
  if(gradients.length)paths.unshift('<defs>'+gradients.join('')+'</defs>');
  return '<svg xmlns="http://www.w3.org/2000/svg" width="'+width+'" height="'+height+'" viewBox="0 0 '+width+' '+height+'">'+paths.join('')+'</svg>';
}

function printFile(width,height,layers,pdf) {
  const ops=pdf?{M:'m',L:'l',C:'c',Z:'h'}:{M:'moveto',L:'lineto',C:'curveto',Z:'closepath'};
  const lines=[],shades=[];
  for(const {ink,commands,gradient:g} of layers) {
    if(g)lines.push(pdf?'q':'gsave');
    const rgb=ink.slice(1).match(/../g).map(v=>(parseInt(v,16)/255).toFixed(7));
    lines.push(rgb.join(' ')+(pdf?' rg':' setrgbcolor'));
    for(const [op,...args] of commands) {
      const coords=args.map((v,i)=>i%2?round(height-v):v);
      lines.push([...coords,ops[op]].join(' '));
    }
    if(g) {
      const stop=rgb=>rgb.map(v=>(v/255).toFixed(7)).join(' ');
      const center=g.x+' '+round(height-g.y);
      const shading='<< /ShadingType 3 /ColorSpace /DeviceRGB /Coords ['+center+' '+g.near+' '+center+' '+g.far+'] '+
        '/Function << /FunctionType 2 /Domain [0 1] /C0 ['+stop(g.inner)+'] /C1 ['+stop(g.outer)+'] /N 1 >> /Extend [true true] >>';
      if(pdf) {
        const name='/G'+shades.length;
        shades.push(name+' '+shading);
        lines.push('W* n '+name+' sh Q');
      } else lines.push('eoclip newpath '+shading+' shfill grestore');
    } else lines.push(pdf?'f*':'eofill');
  }
  const program=lines.join('\n')+'\n';
  if(!pdf)return '%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 '+width+' '+height+'\n%%EndComments\nsave\n'+program+'restore\nshowpage\n%%EOF\n';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 '+width+' '+height+'] /Resources << '+(shades.length?'/Shading << '+shades.join(' ')+' >>':'')+' >> /Contents 4 0 R >>',
    '<< /Length '+program.length+' >>\nstream\n'+program+'endstream'];
  let file='%PDF-1.4\n';
  const offsets=['0000000000 65535 f '];
  for(const [i,object] of objects.entries()) {
    offsets.push(String(file.length).padStart(10,'0')+' 00000 n ');
    file+=(i+1)+' 0 obj\n'+object+'\nendobj\n';
  }
  return file+'xref\n0 5\n'+offsets.join('\n')+'\ntrailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n'+file.length+'\n%%EOF\n';
}

// Inspect the actual render. An average over blank paper can hide a shifted fill
// or a one-pixel break. Return locations in source coordinates, not screen pixels.
function inspectRender(src,out,delta,w,h,background) {
  const tiles=new Map(), from=new Uint8Array(w*h), to=new Uint8Array(w*h);
  const stride=Math.ceil(w/24);
  function flag(x,y,kind,score) {
    const id=(Math.floor(y/24)*stride+Math.floor(x/24))*2+kind;
    if(score>(tiles.get(id)?.score||0))tiles.set(id,{x,y,kind,score});
  }
  const contrast=(buf,i)=>background ? Math.max(Math.abs(buf[i]-background[0]),
    Math.abs(buf[i+1]-background[1]),Math.abs(buf[i+2]-background[2])) : buf[i+3];
  for(let q=0;q<from.length;q++){
    from[q]=contrast(src,q*4);
    to[q]=contrast(out,q*4);
  }
  for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){
    const i=y*w+x;
    if(from[i]<65 || to[i]>from[i]*.48) continue;
    for(const d of [1,w]){
      const before=Math.min(from[i-d],from[i+d]),after=Math.min(to[i-d],to[i+d]);
      if(before>=65 && after>=65 && from[i]>=before*.8 && to[i]<after*.45) {
        flag(x,y,1,from[i]-to[i]);
        delta.set([33,92,210],i*4);
        break;
      }
    }
  }
  // Sample small uniform interiors. Require a consistent shift across the patch,
  // so an isolated JPEG speck or antialiased contour doesn't trigger a warning.
  for(let y=2;y<h-2;y+=4)for(let x=2;x<w-2;x+=4) {
    const mid=4*(y*w+x);
    if(src[mid+3]<248 || out[mid+3]<248)continue;
    let peak=0;
    for(let c=0;c<3;c++)peak=Math.max(peak,Math.abs(src[mid+c]-out[mid+c]));
    if(peak<12)continue;
    const sum=[0,0,0];
    let count=0;
    for(let v=y-2;v<=y+2;v++)for(let u=x-2;u<=x+2;u++){
      const p=(v*w+u)*4;
      if(src[p+3]<248 || out[p+3]<248)continue;
      if(Math.max(Math.abs(src[p]-src[mid]),Math.abs(src[p+1]-src[mid+1]),Math.abs(src[p+2]-src[mid+2]))>10)continue;
      if(Math.max(Math.abs(out[p]-out[mid]),Math.abs(out[p+1]-out[mid+1]),Math.abs(out[p+2]-out[mid+2]))>3)continue;
      for(let c=0;c<3;c++)sum[c]+=src[p+c]-out[p+c];
      count++;
    }
    const bias=Math.max(...sum.map(Math.abs))/count;
    if(count>=20 && bias>=12){
      flag(x,y,0,Math.round(bias));
      for(let v=y-1;v<=y+1;v++)for(let u=x-1;u<=x+1;u++)delta.set([221,126,11],4*(v*w+u));
    }
  }
  const spots=[];
  for(const point of [...tiles.values()].sort((a,b)=>b.score-a.score)){
    if(!spots.some(s=>s.kind===point.kind && Math.hypot(s.x-point.x,s.y-point.y)<48))spots.push(point);
    if(spots.length===12)break;
  }
  return spots;
}

// Group the original inks only. A suggested printing color must never change
// the masks, the paint order or a user's deliberately two-tone artwork.
function suggestInks(original, background) {
  const rgb=original.map(s=>s.slice(1).match(/../g).map(v=>parseInt(v,16)));
  const groups=[];
  const hue=rgb.map(([r,g,b])=>{
    const hi=Math.max(r,g,b),span=hi-Math.min(r,g,b);
    if(span<=Math.min(20,hi*.26))return null;
    const value=hi===r?(g-b)/span:hi===g?2+(b-r)/span:4+(r-g)/span;
    return (value*60+360)%360;
  });
  function nearby(a,b) {
    if(rgb[a].some((v,c)=>Math.abs(v-rgb[b][c])>44))return false;
    if(hue[a]===null || hue[b]===null)return hue[a]===hue[b];
    const gap=Math.abs(hue[a]-hue[b]);
    return Math.min(gap,360-gap)<=18;
  }
  for(let i=0;i<rgb.length;i++) {
    if((background && i===0) || Math.max(...rgb[i])<20 || Math.min(...rgb[i])>235)continue;
    groups.push([i]);
  }
  // Join the nearest compatible groups. A chain of small steps must not
  // collapse distinct light and dark inks into one suggestion.
  for(;;) {
    let best=Infinity, pair;
    for(let i=0;i<groups.length;i++)for(let j=0;j<i;j++) {
      let cost=0;
      for(const a of groups[i])for(const b of groups[j])
        cost=Math.max(cost,nearby(a,b)?distance(rgb[a],rgb[b]):Infinity);
      if(cost<best){best=cost;pair=[i,j];}
    }
    if(!pair)break;
    const [i,j]=pair;
    groups[j].push(...groups.splice(i,1)[0]);
  }
  const names=['红色','橙色','黄色','绿色','青色','蓝色','紫色','粉色','红色'];
  return groups.filter(g=>g.some(i=>original[i]!==original[g[0]])).map(indices=>{
    indices.sort((a,b)=>a-b);
    // Choose the most central existing ink, without inventing a new swatch.
    const cost=i=>indices.reduce((sum,j)=>sum+distance(rgb[i],rgb[j]),0);
    const target=indices.reduce((a,b)=>cost(b)<cost(a)?b:a);
    const h=hue[target];
    const name=h===null?'灰色':names[[15,45,76,160,196,253,292,344,361].findIndex(end=>h<end)];
    return {indices,target,name};
  });
}

// Saving a preview should not decode and trace a large source again.
// Only the last approved geometry is kept; the digest is still checked at export.
let recent;
async function geometry(source) {
  const input=sharp(source,{limitInputPixels:100_000_000});
  const meta=await input.metadata().catch(()=>{throw Error('无法读取图片，请选择 1 亿像素以内的单张 LOGO。');});
  if(!['png','jpeg','webp'].includes(meta.format) || meta.pages>1) throw Error('请选择单张 PNG、JPEG 或 WebP。');
  const dimensions=meta.autoOrient??meta;
  const scale=Math.min(1,Math.sqrt(limit/(dimensions.width*dimensions.height)),16383/Math.max(dimensions.width,dimensions.height));
  input.autoOrient();
  if(scale<1) input.resize(Math.max(1,Math.floor(dimensions.width*scale)),Math.max(1,Math.floor(dimensions.height*scale)),{fit:'fill'});
  const {data,info:{width,height}}=await input.toColourspace('srgb').ensureAlpha().raw().toBuffer({resolveWithObject:true});
  let layers,lossy=meta.format!=='png',adaptive=false;
  const firstPass=scale<1 && lossy;
  if(firstPass) {
    try {layers=traceBadge(data,width,height);adaptive=true;}
    catch(error) {if(error.message!==complex)throw error;}
  }
  if(!layers)try {
    const info=palette(data,width,lossy);
    lossy=info.lossy;
    layers=trace(data,width,height,info);
  } catch(error) {
    if(firstPass || error.message!==complex)throw error;
    layers=traceBadge(data,width,height);
    adaptive=true;
  }
  return {data,width,height,layers,lossy,adaptive,scale};
}

export async function vectorize(source, inks, format) {
  const key=createHash('sha256').update(source).digest('hex');
  const saved=recent?.key===key?recent:await geometry(source);
  const {data,width,height,lossy,adaptive,scale}=saved;
  const layers=saved.layers.map(l=>({...l}));
  const original=layers.map(l=>l.ink);
  if(inks) {
    if(!Array.isArray(inks) || inks.length!==layers.length || inks.some(v=>typeof v!=='string'||!/^#[0-9a-f]{6}$/i.test(v))) throw Error('请核对颜色数量和色值。');
    layers.forEach((l,i)=>{
      l.ink=inks[i].toUpperCase();
      if(l.ink!==original[i])delete l.gradient;
    });
  }
  const svg=renderSvg(width,height,layers);
  const digest=createHash('sha256').update(svg).digest('hex');
  if(format){
    if(!['svg','eps','pdf'].includes(format))throw Error('请选择 SVG、PDF 或 EPS。');
    return {digest,bytes:Buffer.from(format==='svg'?svg:printFile(width,height,layers,format==='pdf'))};
  }
  const output=await sharp(Buffer.from(svg),{limitInputPixels:limit}).ensureAlpha().raw().toBuffer();
  const delta=Buffer.alloc(data.length), pixels=width*height;
  let changed=0,interiorErrors=0,err=0,transparent=false;
  for(let i=0;i<data.length;i+=4) {
    if(data[i+3]<250)transparent=true;
    let d=Math.abs(data[i+3]-output[i+3]);
    for(let c=i;c<i+3;c++) d=Math.max(d,Math.abs(data[c]*data[i+3]-output[c]*output[i+3])/255);
    err+=d;
    delta[i]=delta[i+1]=delta[i+2]=245;
    if(d>24) {
      changed++;
      // Count every difference in the preview. A JPEG edge should not mask
      // a poor fit on solid ink, or reject an otherwise sound small badge.
      if(adaptive && !inks && ![-4,4,-4*width,4*width].some(offset=>
        [0,1,2].some(c=>Math.abs(data[i+c]-data[i+offset+c])>24)))interiorErrors++;
      delta[i]=201;delta[i+1]=44;delta[i+2]=56;
    }
    delta[i+3]=255;
  }
  const background=transparent?null:original[0].slice(1).match(/../g).map(s=>parseInt(s,16));
  const review=inspectRender(data,output,delta,width,height,background);
  const diff=await sharp(delta,{raw:{width,height,channels:4}}).png().toBuffer();
  if(adaptive && !inks && (err/pixels>7 || changed>pixels*(lossy ? .10 : .07) || interiorErrors>pixels*.02)) throw Error('此图拟合后偏差过大，请提供更清晰的图稿或直接用原图作参考。');
  recent={...saved,key};
  return {svg,digest,width,height,review,original,adaptive,scaled:scale<1,
    gradients:layers.flatMap((l,i)=>l.gradient?[i]:[]),inkGroups:suggestInks(original,background),inks:layers.map(l=>l.ink),changed,pixels,
    mean:round(err/pixels),lossy,diff:diff.toString('base64')};
}
