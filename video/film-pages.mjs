// Deterministic clips: every frame is posed, then photographed, so motion plays back at an even 30 fps.
import { chrome, page, sleep } from './cdp.mjs'; import fs from 'node:fs';
const d = process.argv[2], c = await chrome(9342, d + '/prof2'), p = await page(9342, 1440, 900, 2), meta = {};
const pose = async (name, n, js) => { const dir = `${d}/clips/${name}`; fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i++) { await p.ev(`(async()=>{const i=${i},n=${n},k=n>1?i/(n-1):0,e=k<.5?4*k*k*k:1-(-2*k+2)**3/2;${js};await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))})()`); fs.writeFileSync(`${dir}/${String(i).padStart(4, '0')}.jpg`, await p.shot({ quality: 90 })); } console.log(name, n); };
const at = (sel) => p.ev(`(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2,r.width,r.height]})()`);
const instant = `document.documentElement.style.scrollBehavior='auto'`;
await p.go('https://standby-phi.vercel.app/#/'); await sleep(7000); await p.ev(instant);
await pose('home', 1, ''); meta.explore = await at('.hx-cta .btn');
await p.ev(`location.hash='#/app/overview'`); await sleep(3500); await p.ev('scrollTo(0,0)');
await pose('cov', 1, ''); 
await pose('cov-down', 40, 'scrollTo(0,e*560)'); meta.depth = await at('#ov-depth');
await pose('cov-risk', 45, 'scrollTo(0,560+e*(1433-560))');
meta.presets = await p.ev(`[...document.querySelectorAll('#rk-presets button')].map(b=>{const r=b.getBoundingClientRect();return [b.textContent,r.x+r.width/2,r.y+r.height/2]})`); meta.verdict = await at('#rk-verdict');
for (const [i, n] of [[1, 'risk1'], [3, 'risk2'], [0, 'risk0']]) { await p.ev(`document.querySelectorAll('#rk-presets button')[${i}].click()`); await sleep(700); await pose(n, 1, ''); console.log(n, await p.ev(`document.getElementById('rk-verdict').innerText`)); }
await p.ev(`location.hash='#/app/proof'`); await sleep(2500); await p.ev(`document.querySelector('#proof-duo .duo-panel').scrollIntoView();scrollBy(0,-95)`); await sleep(300);
meta.duo = await at('#proof-duo .duo-panel'); meta.play = await at('#proof-duo [data-duo-play]'); meta.sides = [await at('#proof-duo [data-side=ordinary]'), await at('#proof-duo [data-side=standby]')];
await pose('duo', 150, `const P=S.pair;duo.on=false;duo.t=Math.min(1,i/140)*P.standby.offset;paintDuo(P,duo.t)`);
meta.stamps = [await at('#proof-duo [data-side=ordinary] [data-duo-result]'), await at('#proof-duo [data-side=standby] [data-duo-result]')];
await sleep(600); await pose('duo-end', 1, ''); await pose('duo-down', 24, `window.__y??=scrollY;scrollTo(0,__y+e*260)`); meta.stamps2 = [await at('#proof-duo [data-side=ordinary] [data-duo-result]'), await at('#proof-duo [data-side=standby] [data-duo-result]')];
fs.writeFileSync(d + '/posed.json', JSON.stringify(meta)); console.log(JSON.stringify(meta)); c.kill();
