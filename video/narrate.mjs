// Speaks each line of script.json with a voice built into macOS and writes timing.json: when every line starts and every scene ends.
import { execFileSync as x } from 'node:child_process'; import fs from 'node:fs';
const [,, out, voice = 'Samantha', rate = '168'] = process.argv; fs.mkdirSync(out + '/vo', { recursive: true });
const lines = JSON.parse(fs.readFileSync(import.meta.dirname + '/script.json')), scenes = []; let t = 0;
const TAIL = { hook: 1.1, title: 2.2, stat: 1.5, why: 1.2, how: 1.3, cover: 1.6, try: 2.6, proof: 2.0, trust: 1.4, who: 1.3, stellar: 1.3, close: 5.4 };
const res = lines.map(([scene, gap, text], i) => {
  if (scenes.at(-1)?.id !== scene) { if (scenes.length) { t += TAIL[scenes.at(-1).id]; scenes.at(-1).end = t; } scenes.push({ id: scene, start: t }); }
  const f = `${out}/vo/${String(i).padStart(2, '0')}.aiff`; x('say', ['-v', voice, '-r', rate, '-o', f, text]);
  const d = Number(x('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]));
  t += gap; const r = { scene, text, file: f, at: +t.toFixed(3), dur: +d.toFixed(3) }; t += d; return r; });
t += TAIL.close; scenes.at(-1).end = t;
fs.writeFileSync(out + '/timing.json', JSON.stringify({ total: +t.toFixed(2), scenes, lines: res }, null, 1));
console.log('total', t.toFixed(1)); for (const s of scenes) console.log(s.id, s.start.toFixed(2), (s.end - s.start).toFixed(2), res.filter(r => r.scene === s.id).map(r => (r.at - s.start).toFixed(2) + '+' + r.dur.toFixed(2)).join('  '));
