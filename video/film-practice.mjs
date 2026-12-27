import { chrome, page, sleep } from './cdp.mjs'; import fs from 'node:fs';
const d = process.argv[2], out = d + '/clips'; fs.mkdirSync(out, { recursive: true });
const c = await chrome(9341, d + '/prof-practice'); const p = await page(9341, 1440, 900, 2); const meta = {};
const save = () => fs.writeFileSync(d + '/practice.json', JSON.stringify(meta));
async function clip(name, until, { max = 60000, tail = 1200, gap = 70, click } = {}) {
  const dir = `${out}/${name}`; fs.mkdirSync(dir, { recursive: true }); const m = meta[name] = { t: [], click: null, scroll: await p.ev('scrollY') };
  if (click) m.click = await p.ev(`(()=>{const r=document.querySelector(${JSON.stringify(click)}).getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2,r.width,r.height]})()`);
  const t0 = Date.now(); let clicked = !click, doneAt = 0;
  while (Date.now() - t0 < max) {
    const t = Date.now() - t0;
    if (!clicked && t > 500) { clicked = true; await p.ev(`document.querySelector(${JSON.stringify(click)}).click()`); m.clickAt = t; }
    const b = await p.shot({ quality: 90 }); fs.writeFileSync(`${dir}/${String(m.t.length).padStart(4, '0')}.jpg`, b); m.t.push(t);
    if (clicked && !doneAt && t > (m.clickAt || 0) + 300 && await p.ev(until)) { doneAt = t; m.doneAt = t; }
    if (doneAt && t > doneAt + tail) break; await sleep(gap);
  }
  m.err = await p.ev('L.err && L.err.text'); save(); console.log(name, m.t.length, 'frames', m.t.at(-1), 'ms', m.err || '');
  if (!doneAt) throw new Error('timeout ' + name);
}
const focus = async () => { await p.ev(`(()=>{const e=document.querySelector('.pr-step.now');const r=e.getBoundingClientRect();document.documentElement.style.scrollBehavior='auto';scrollTo(0,Math.max(0,scrollY+r.top+r.height/2-470))})()`); await sleep(500); };
try {
  await p.go('https://standby-phi.vercel.app/#/app/practice'); await sleep(7000);
  await clip('p-open', '!L.busy&&P.step===1', { click: '[data-pr=open]', gap: 150 });
  await clip('p-refuse', '!L.busy&&P.step===2', { click: '[data-pr=refuse]' }); await focus();
  await clip('p-approve', '!L.busy&&P.step===3', { click: '[data-pr=approve]' }); await focus();
  await clip('p-commit', '!L.busy&&P.step===4&&!!L.live?.mine', { click: '[data-pr=commit]' }); await focus();
  await clip('p-crash', '!L.busy&&P.step===5&&L.live?.settleAt>0', { click: '[data-pr=crash]' }); await focus();
  await clip('p-freeze', '!L.busy&&L.live?.frozen', { click: '[data-pr=freeze]', tail: 2500 });
  await clip('p-unfreeze', '!L.busy&&!L.live?.frozen', { click: '[data-pr=unfreeze]', tail: 2000 });
  const dir = out + '/p-wait'; fs.mkdirSync(dir, { recursive: true }); const m = meta['p-wait'] = { t: [], off: [] }; const t0 = Date.now(); let ready = 0;
  while (Date.now() - t0 < 26 * 60e3) {
    fs.writeFileSync(`${dir}/${String(m.t.length).padStart(4, '0')}.jpg`, await p.shot({ quality: 90 })); m.t.push(Date.now() - t0); m.off.push(await p.ev('L.live?.offset')); save();
    if (await p.ev('L.live?.code===0&&!!document.querySelector("[data-pr=settle]")')) { ready = 1; break; }
    if (await p.ev('P.step===6')) { console.log('settled by someone else'); break; } await sleep(9000);
  }
  console.log('ready', ready, m.off.at(-1));
  if (ready) { await clip('p-settle', '!L.busy&&P.step===6', { click: '[data-pr=settle]', tail: 1500 }); await focus(); await clip('p-result', 'true', { tail: 2500 }); }
  meta.tx = await p.ev('({pool:P.pool,tx:P.tx,settledAt:P.settledAt})'); save(); console.log(JSON.stringify(meta.tx));
} catch (e) { console.log('FAILED', e.message); fs.writeFileSync(d + '/fail.jpg', await p.shot()); } finally { c.kill(); }
