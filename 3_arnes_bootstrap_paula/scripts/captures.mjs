import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const PORT = 9333;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAMP = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const PAGE_URL = 'file://' + path.join(ROOT, 'index.html');
const OUT_DIR = path.resolve(ROOT, process.argv[2] ?? `screenshots/${STAMP}`);
const PROFILE_DIR = path.join(ROOT, 'screenshots/.chrome-profile');
const LATEST_REPORT = path.join(ROOT, 'screenshots/latest-report.txt');
const LATEST_JSON = path.join(ROOT, 'screenshots/latest-report.json');

const VIEWPORTS = [
  { name: 'mobile-320', width: 320, height: 800, mobile: true },
  { name: 'mobile-375', width: 375, height: 800, mobile: true },
  { name: 'mobile-414', width: 414, height: 800, mobile: true },
  { name: 'tablet-576', width: 576, height: 900, mobile: true },
  { name: 'tablet-768', width: 768, height: 900, mobile: true },
  { name: 'desktop-992', width: 992, height: 900, mobile: false },
  { name: 'desktop-1280', width: 1280, height: 900, mobile: false },
  { name: 'desktop-1440', width: 1440, height: 900, mobile: false },
];

const OVERFLOW_EXPR = `(() => {
  const de = document.documentElement;
  const overflowing = [...document.querySelectorAll('body *')]
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.right > de.clientWidth + 1 || r.left < -1;
    })
    .map((el) => el.tagName.toLowerCase() + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/).join('.') : ''));
  return {
    clientWidth: de.clientWidth,
    scrollWidth: de.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    hasHorizontalScroll: de.scrollWidth > de.clientWidth,
    overflowing: [...new Set(overflowing)].slice(0, 15),
  };
})()`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await fs.mkdir(OUT_DIR, { recursive: true });
await fs.rm(PROFILE_DIR, { recursive: true, force: true });

const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    'about:blank',
  ],
  { stdio: 'ignore' }
);

async function waitForDevtools() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (res.ok) return;
    } catch {
      // encara arrencant
    }
    await sleep(100);
  }
  throw new Error('Chrome DevTools no ha arrencat');
}

try {
  await waitForDevtools();
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('No hi ha cap pestanya disponible');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }
    if (msg.method && listeners.has(msg.method)) {
      const callbacks = listeners.get(msg.method);
      listeners.delete(msg.method);
      callbacks.forEach((cb) => cb(msg.params));
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const waitForEvent = (method, timeout = 15000) =>
    new Promise((resolve, reject) => {
      const callbacks = listeners.get(method) ?? [];
      callbacks.push(resolve);
      listeners.set(method, callbacks);
      setTimeout(() => reject(new Error(`Timeout esperant ${method}`)), timeout);
    });

  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text ?? 'Error a Runtime.evaluate');
    }
    return res.result.value;
  };

  const capturePage = async (fileName) => {
    const metrics = await send('Page.getLayoutMetrics');
    const { width, height } = metrics.cssContentSize;
    const shot = await send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height, scale: 1 },
    });
    const file = path.join(OUT_DIR, fileName);
    await fs.writeFile(file, Buffer.from(shot.data, 'base64'));
    return { file, width, height };
  };

  const loadPage = async () => {
    const loaded = waitForEvent('Page.loadEventFired');
    await send('Page.navigate', { url: PAGE_URL });
    await loaded;
    await sleep(500);
  };

  await send('Page.enable');
  await send('Runtime.enable');

  const results = [];

  for (const vp of VIEWPORTS) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: 1,
      mobile: vp.mobile,
    });
    await loadPage();

    const info = await evaluate(OVERFLOW_EXPR);
    const shot = await capturePage(`${vp.name}.png`);

    results.push({
      viewport: vp.name,
      width: vp.width,
      height: vp.height,
      ...info,
      screenshot: path.relative(ROOT, shot.file),
      fullPageHeight: shot.height,
      pass: !info.hasHorizontalScroll && info.overflowing.length === 0,
    });
    console.log(
      `${vp.name.padEnd(14)} ${vp.width}x${vp.height}  scrollWidth=${info.scrollWidth}  ` +
        `overflow=${info.overflowing.length}  ${results.at(-1).pass ? 'OK' : 'FAIL'}`
    );
  }

  // Comprovació extra: el menú hamburguesa s'obre amb el JS de Bootstrap.
  await send('Emulation.setDeviceMetricsOverride', {
    width: 375,
    height: 800,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await loadPage();
  const menuCheck = await evaluate(`(() => {
    const toggler = document.querySelector('.navbar-toggler');
    const collapse = document.querySelector('#navPrincipal');
    if (!toggler || !collapse) return { ok: false, reason: 'no trobat' };
    const before = collapse.classList.contains('show');
    toggler.click();
    return { ok: true, before, bootstrapLoaded: typeof window.bootstrap !== 'undefined' };
  })()`);
  await sleep(700);
  const menuOpen = await evaluate(
    `document.querySelector('#navPrincipal').classList.contains('show') && document.querySelector('.navbar-toggler').getAttribute('aria-expanded') === 'true'`
  );
  menuCheck.after = menuOpen;
  menuCheck.pass = menuCheck.ok && menuOpen;
  const menuShot = await capturePage('mobile-375-menu-obert.png');
  console.log(`Hamburguesa 375px: ${menuCheck.pass ? 'OK (obre)' : 'FAIL'}`);
  results.push({
    viewport: 'mobile-375-menu-obert',
    width: 375,
    height: 800,
    hamburger: menuCheck,
    screenshot: path.relative(ROOT, menuShot.file),
    fullPageHeight: menuShot.height,
    pass: menuCheck.pass,
  });

  const summary = {
    generatedAt: new Date().toISOString(),
    page: PAGE_URL,
    allPass: results.every((r) => r.pass),
    results,
  };

  const lines = [
    `Data: ${summary.generatedAt}`,
    `Pàgina: ${summary.page}`,
    `Resultat global: ${summary.allPass ? 'OK' : 'FAIL'}`,
    '',
    ...results.map(
      (r) =>
        `${r.viewport.padEnd(24)} ${String(r.width).padStart(4)}px  ` +
        (r.viewport.includes('menu') ? `menú=${r.hamburger?.pass ? 'obre' : 'no obre'}` : `scrollWidth=${r.scrollWidth} overflow=${r.overflowing.length}`) +
        `  ${r.pass ? 'OK' : 'FAIL'}  ${r.screenshot}`
    ),
  ];
  const reportText = lines.join('\n') + '\n';

  await fs.writeFile(path.join(OUT_DIR, 'report.json'), JSON.stringify(summary, null, 2));
  await fs.writeFile(path.join(OUT_DIR, 'report.txt'), reportText);

  // Rutes estables perquè l'agent no hagi de buscar la carpeta més recent.
  await fs.writeFile(LATEST_REPORT, reportText);
  await fs.writeFile(LATEST_JSON, JSON.stringify(summary, null, 2));

  console.log(`\nCARPETA: ${path.relative(ROOT, OUT_DIR)}/`);
  console.log(`RESULTAT: ${summary.allPass ? 'OK' : 'FAIL'}`);
  console.log(`REPORT: ${path.relative(ROOT, LATEST_REPORT)}`);
} finally {
  chrome.kill('SIGTERM');
  await sleep(500);
  await fs.rm(PROFILE_DIR, { recursive: true, force: true }).catch(() => {});
}
