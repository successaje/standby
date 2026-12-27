// node split.mjs <recording> <work dir>: cuts one recording of script.json into lines. Finds the pauses, then picks the ones that best fit the text.
import { spawnSync, execFileSync as x } from 'node:child_process'; import fs from 'node:fs';
const [,, file, W] = process.argv, lines = JSON.parse(fs.readFileSync(import.meta.dirname + '/script.json'));
const log = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-af', 'silencedetect=n=-38dB:d=0.18', '-f', 'null', '-']).stderr.toString(), g = (k) => [...log.matchAll(new RegExp(`silence_${k}: ([\\d.]+)`, 'g'))].map((m) => +m[1]);
const total = +x('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]), a = g('start'), b = g('end');
const sil = a.map((s, i) => [s, b[i] ?? total]).filter(([s]) => s > .3 && s < total - .5), P = [[0, 0], ...sil, [total, total]];
const sent = lines.flatMap(([, , t], i) => t.match(/[^.?!]+[.?!]+/g).map((s, k, all) => ({ line: i, s: s.trim(), last: k === all.length - 1 })));
const syl = (s) => (s.toLowerCase().replace(/[^a-z ]/g, '').replace(/([^l])e\b/g, '$1').match(/[aeiouy]+/g) || []).length + .8 * (s.match(/,/g) || []).length + .6, speech = P.at(-1)[0] - sil.reduce((n, [s, e]) => n + (e - s >= .42 ? e - s : 0), 0), rate = speech / sent.reduce((n, q) => n + syl(q.s), 0);
const M = P.length, N = sent.length, D = Array.from({ length: N + 1 }, () => Array(M).fill(1e9)), B = D.map((r) => [...r]); D[0][0] = 0;
for (let n = 1; n <= N; n++) for (let j = 1; j < M; j++) for (let i = Math.max(0, j - 12); i < j; i++) { if (D[n - 1][i] > 1e8) continue; const d = P[j][0] - P[i][1], w = syl(sent[n - 1].s) * rate, gap = P[j][1] - P[j][0]; const c = D[n - 1][i] + (Math.log(d / w) ** 2) * 8 + (j < M - 1 ? Math.max(0, .55 - gap) * 6 : 0); if (c < D[n][j]) { D[n][j] = c; B[n][j] = i; } }
let j = M - 1; for (let n = N; n; n--) { const i = B[n][j]; Object.assign(sent[n - 1], { from: P[i][1], to: P[j][0], fit: (P[j][0] - P[i][1]) / (syl(sent[n - 1].s) * rate) }); j = i; }
sent.forEach((q) => console.log(q.from.toFixed(2), q.to.toFixed(2), 'x' + q.fit.toFixed(2), q.line + 1, q.s)); fs.mkdirSync(W + '/vo-human', { recursive: true });
const cut = lines.map((_, i) => { const q = sent.filter((s) => s.line === i), from = Math.max(0, q[0].from - .05), to = q.at(-1).to + .12, f = `${W}/vo-human/${String(i).padStart(2, '0')}.wav`; x('ffmpeg', ['-y', '-v', 'error', '-i', file, '-af', `atrim=${from}:${to},asetpts=PTS-STARTPTS,afade=t=in:d=0.02,areverse,afade=t=in:d=0.06,areverse`, '-ar', '44100', f]); return { file: f, dur: to - from, sent: q.map((s) => [s.from - from, s.to - from, s.s]) }; });
fs.writeFileSync(W + '/cuts.json', JSON.stringify(cut, null, 1));
