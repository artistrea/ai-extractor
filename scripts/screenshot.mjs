// Dev helper: check the viewer in headless Chrome over CDP (no dependencies).
//   node scripts/screenshot.mjs <url> <out.png> [script.js] [waitMs]
// Prints console messages/exceptions; optional script is evaluated in the page (may return
// { mouse: [x, y] } to hover there). Start the viewer first: node bin/ai-extractor.js serve --no-open
// Window size: SCREENSHOT_SIZE=2560x1440 (default 1600x1000).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [url, out, scriptFile, waitArg] = process.argv.slice(2);
const wait = Number(waitArg ?? 4000);
const [W, H] = (process.env.SCREENSHOT_SIZE ?? '1600x1000').split('x').map(Number);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-extractor-chrome-'));
const port = 9333;
const chrome = spawn('google-chrome', ['--headless=new', '--disable-gpu', '--no-sandbox', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, `--window-size=${W},${H}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let targets;
for (let i = 0; i < 50; i++) {
  try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); break; } catch { await sleep(200); }
}
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
  if (msg.method === 'Runtime.consoleAPICalled') console.log(`[console.${msg.params.type}]`, msg.params.args.map((a) => a.value ?? a.description).join(' '));
  if (msg.method === 'Runtime.exceptionThrown') console.log('[exception]', msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
  if (msg.method === 'Log.entryAdded') console.log(`[log.${msg.params.entry.level}]`, msg.params.entry.text, msg.params.entry.url ?? '');
});
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url });
await sleep(wait);
if (scriptFile) {
  const code = fs.readFileSync(scriptFile, 'utf8');
  const r = await send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true });
  const val = r.result?.result?.value;
  console.log('[eval]', JSON.stringify(val ?? r.result?.exceptionDetails?.exception?.description ?? r.result));
  if (val?.mouse) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: val.mouse[0] - 5, y: val.mouse[1] - 5 });
    await sleep(100);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: val.mouse[0], y: val.mouse[1] });
  }
  await sleep(800);
}
const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
ws.close();
chrome.kill();
setTimeout(() => { fs.rmSync(profile, { recursive: true, force: true }); process.exit(0); }, 300);
