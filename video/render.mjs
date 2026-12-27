// node render.mjs <work dir> stills 1,5,9   ·   node render.mjs <work dir> video 0-42   (seconds; run one process per piece, hidden tabs do not draw)
import http from 'node:http'; import fs from 'node:fs'; import { spawn } from 'node:child_process'; 
import { chrome, page } from './cdp.mjs';
const [,, W, mode, arg, dir = 'st'] = process.argv, here = import.meta.dirname;
const clips = Object.fromEntries(fs.readdirSync(W + '/clips').map((d) => [d, { dir: d, n: fs.readdirSync(`${W}/clips/${d}`).length }])); fs.writeFileSync(W + '/clips.json', JSON.stringify(clips));
const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', jpg: 'image/jpeg' }, root = { '/assets/': here + '/../app/ui/assets/', '/clips/': W + '/clips/', '/data/': W + '/' };
const srv = http.createServer((q, r) => { const u = new URL(q.url, 'http://x').pathname, k = Object.keys(root).find((p) => u.startsWith(p)), f = k ? root[k] + u.slice(k.length) : here + u; fs.readFile(f, (e, b) => { r.writeHead(e ? 404 : 200, { 'content-type': type[u.split('.').pop()] || 'text/plain' }); r.end(b); }); }).listen(0, '127.0.0.1'); await new Promise((r) => srv.on('listening', r));
const base = `http://127.0.0.1:${srv.address().port}/film.html`, port = 9400 + (process.pid % 400), c = await chrome(port, W + '/prof-render-' + process.pid), FPS = 30;
const tab = async () => { const p = await page(port, 1920, 1080, 1); p.on('Runtime.exceptionThrown', (e) => console.log('ERR', e.exceptionDetails.exception?.description)); await p.go(base); p.total = await p.ev('window.ready'); return p; };
const grab = async (p, t) => { await p.ev(`(async()=>{await seek(${t});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))})()`); return p.shot({ quality: 96 }); };
try {
  if (mode === 'stills') { const p = await tab(); fs.mkdirSync(`${W}/${dir}`, { recursive: true }); for (const t of arg.split(',').map(Number)) fs.writeFileSync(`${W}/${dir}/${t.toFixed(1).padStart(5, '0')}.jpg`, await grab(p, t)); fs.writeFileSync(W + '/captions.json', await p.ev('JSON.stringify([CAPTIONS,CLICKS])')); }
  else { const t0 = Date.now();
    await Promise.all(arg.split(',').map(async (r) => { const p = await tab(), [a, b] = r.split('-').map((x) => Math.round(Math.min(p.total, Number(x)) * FPS)), name = String(a).padStart(5, '0');
      const ff = spawn('ffmpeg', ['-y', '-v', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-', '-c:v', 'h264_videotoolbox', '-b:v', '14M', '-profile:v', 'high', '-vf', 'scale=in_range=pc:out_range=tv:out_color_matrix=bt709,format=yuv420p', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', `${W}/part-${name}.mp4`], { stdio: ['pipe', 'inherit', 'inherit'] });
      for (let f = a; f < b; f++) { if (!ff.stdin.write(await grab(p, f / FPS))) await new Promise((k) => ff.stdin.once('drain', k)); if ((f - a) % 400 === 0) console.log(name, f - a, '/', b - a, Math.round((Date.now() - t0) / 1000) + 's'); }
      ff.stdin.end(); await new Promise((k) => ff.on('close', k)); console.log(name, 'done', Math.round((Date.now() - t0) / 1000) + 's'); })); }
} finally { c.kill(); srv.close(); process.exit(); }
