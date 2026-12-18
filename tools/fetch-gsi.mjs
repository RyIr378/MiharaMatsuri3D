// Download GSI vector tiles (experimental_bvmap z16) and DEM (dem5a_png z15) for a bbox.
import fs from 'node:fs';
const [W,S,E,N] = [133.055, 34.385, 133.105, 34.412];
const tx=(lon,z)=>Math.floor((lon+180)/360*2**z);
const ty=(lat,z)=>{const r=lat*Math.PI/180;return Math.floor((1-Math.log(Math.tan(r)+1/Math.cos(r))/Math.PI)/2*2**z)};
async function get(url,out){ if(fs.existsSync(out)) return 'cached'; for(let i=0;i<3;i++){ try{ const r=await fetch(url); if(r.status===404) return 404; const b=Buffer.from(await r.arrayBuffer()); fs.writeFileSync(out,b); return r.status+':'+b.length;}catch(e){ await new Promise(s=>setTimeout(s,2000*(i+1))); } } return 'fail'; }
fs.mkdirSync('raw/bv',{recursive:true}); fs.mkdirSync('raw/dem',{recursive:true});
let log=[];
for(let x=tx(W,16);x<=tx(E,16);x++) for(let y=ty(N,16);y<=ty(S,16);y++) log.push(await get(`https://cyberjapandata.gsi.go.jp/xyz/experimental_bvmap/16/${x}/${y}.pbf`,`raw/bv/16_${x}_${y}.pbf`));
for(let x=tx(W,15);x<=tx(E,15);x++) for(let y=ty(N,15);y<=ty(S,15);y++) log.push(await get(`https://cyberjapandata.gsi.go.jp/xyz/dem5a_png/15/${x}/${y}.png`,`raw/dem/15_${x}_${y}.png`));
console.log(log.length,'tiles', log.filter(s=>s==='fail').length,'fail', log.filter(s=>s===404).length,'404');
