import { spawn } from 'node:child_process';
export async function chrome(port, profile) {
  const p = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--hide-scrollbars', '--mute-audio', '--force-color-profile=srgb', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--enable-gpu', '--use-angle=metal', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); break; } catch { await new Promise(r => setTimeout(r, 200)); } }
  return p;
}
export async function page(port, w, h, dsf = 1) {
  const t = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  let id = 0; const wait = new Map(), on = {};
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { const [a, b] = wait.get(d.id); wait.delete(d.id); d.error ? b(new Error(d.error.message)) : a(d.result); } else (on[d.method] || []).forEach(f => f(d.params)); };
  const send = (method, params = {}) => new Promise((a, b) => { wait.set(++id, [a, b]); ws.send(JSON.stringify({ id, method, params })); });
  await send('Page.enable'); await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dsf, mobile: false });
  const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const shot = async (o = {}) => Buffer.from((await send('Page.captureScreenshot', { format: 'jpeg', quality: 92, optimizeForSpeed: true, ...o })).data, 'base64');
  const go = async (url) => { const l = new Promise(r => (on['Page.loadEventFired'] = [r])); await send('Page.navigate', { url }); await l; };
  return { send, ev, shot, go, on: (m, f) => (on[m] ||= []).push(f), close: () => fetch(`http://127.0.0.1:${port}/json/close/${t.id}`) };
}
export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
