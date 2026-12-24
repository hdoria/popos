// Built-renderer copy checks. Run npm run build first, with a running Docker engine.
// Optional: TUCANO_BROWSER_CHANNEL=msedge (or chrome). The default uses Playwright Chromium.
// A disposable PostgreSQL with made-up people (docs/postgres-proof.md), loopback ports, and a headless
// browser keep daily work untouched. No AI provider is connected.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
const root = resolve('.');
const output = resolve(process.argv[2] || join(tmpdir(), 'tucano-english-copy-report'));
mkdirSync(output, {
  recursive: true
});
const scratch = mkdtempSync(join(tmpdir(), 'tucano-copy-'));
const data = join(scratch, 'data');
const proofRoot = join(scratch, 'proof');
const revocations = join(scratch, 'revocations');
const proof = command => execFileSync('npx', ['-y', 'tsx@4.23.16', 'scripts/postgres-proof.ts', command], {
  cwd: root,
  env: {
    ...process.env,
    POSTGRES_PROOF_ROOT: proofRoot,
    POSTGRES_PROOF_REVOCATIONS: revocations
  },
  encoding: 'utf-8',
  shell: process.platform === 'win32'
});
// The proof's first installation, whose owner reads the app in English.
/** @type {(name: string) => { id: string, port: number, adminPassword: string, serverKey: string }} */
const alpha = name => JSON.parse(readFileSync(join(proofRoot, 'alpha', name), 'utf-8'));
const serverEnv = port => {
  const installation = alpha('installation.json');
  const secrets = alpha('secrets.json');
  mkdirSync(data);
  writeFileSync(join(data, 'server.key'), secrets.serverKey, {
    mode: 0o600
  });
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^TUCANO_|OPENAI|GEMINI/u.test(name))),
    TUCANO_DATA: data,
    TUCANO_REVOCATIONS: revocations,
    TUCANO_DATABASE_URL: `postgres://postgres:${secrets.adminPassword}@127.0.0.1:${installation.port}/chat`,
    TUCANO_INSTALLATION_ID: installation.id,
    TUCANO_INSTALLATION_NAME: 'alpha',
    TUCANO_LOCALE: 'en-US',
    TUCANO_HOST: '127.0.0.1',
    TUCANO_PORT: String(port)
  };
};
let server;
let log = '';
const report = {
  dirty: !!execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
    cwd: root,
    encoding: 'utf8'
  }).trim(),
  source: execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8'
  }).trim(),
  /** @type {{ surface: string, viewport: number, rows: { text: string, lines: number }[] }[]} */
  measurements: [],
  captures: [],
  errors: []
};
let browser;
try {
  proof('prepare');
  const reservation = createServer();
  await new Promise(y => reservation.listen(0, '127.0.0.1', y));
  const { port } = reservation.address();
  await new Promise(y => reservation.close(y));
  const env = serverEnv(port);
  server = spawn(process.execPath, ['out/main/server.js'], {
    cwd: root,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', b => log += b);
  server.stderr.on('data', b => log += b);
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 300 && !log.includes(`Tucano server: ${url}`); i++) await new Promise(y => setTimeout(y, 100));
  browser = await chromium.launch({
    headless: true,
    ...(process.env.TUCANO_BROWSER_CHANNEL ? {
      channel: process.env.TUCANO_BROWSER_CHANNEL
    } : {})
  });
  const page = await browser.newPage({
    viewport: {
      width: 1280,
      height: 900
    }
  });
  page.on('pageerror', e => report.errors.push(String(e)));
  // The owner's one-time link, as an operator opens it.
  const pair = execFileSync(process.execPath, ['out/main/server.js', 'pair'], {
    cwd: root,
    env,
    encoding: 'utf-8'
  });
  await page.goto(`${url}/?code=${/\?code=(?<code>[\w-]+)/u.exec(pair).groups.code}`);
  await page.locator('form[action="./pair"] button').click();
  await page.locator('.sidebar').waitFor();
  await page.evaluate(() => document.fonts.ready);
  if (await page.locator('.modal').count()) {
    await page.keyboard.press('Escape');
  }
  const inspect = async (surface, width) => {
    await page.evaluate(() => document.fonts.ready);
    // Each card fills in when its own call answers: measure once the text has stopped changing.
    await page.waitForFunction(() => {
      const { copyCheck } = document.body.dataset;
      document.body.dataset.copyCheck = document.body.textContent;
      return document.body.textContent === copyCheck;
    }, undefined, {
      polling: 1000
    });
    const rows = await page.locator('.card__head p, .card .hint, .key-row p.muted.small, .wk-setting small, .wk-settings > section > small').evaluateAll(nodes => nodes.filter(el => el.getBoundingClientRect().height > 0).map(el => {
      const text = el.textContent.trim(),
        css = getComputedStyle(el),
        rect = el.getBoundingClientRect();
      const lines = node => {
        const tops = new Set();
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(walker.currentNode);
          for (const r of range.getClientRects()) if (r.width > 0) tops.add(Math.round(r.top * 10) / 10);
        }
        return tops.size;
      };
      const clone = el.cloneNode(false);
      Object.assign(clone.style, {
        position: 'fixed',
        top: '-10000px',
        left: '0',
        width: `${rect.width}px`,
        height: 'auto',
        minHeight: '0',
        maxHeight: 'none',
        display: 'block',
        font: css.font,
        lineHeight: css.lineHeight,
        letterSpacing: css.letterSpacing
      });
      document.body.append(clone);
      const sample = 'Choose a model for this task. Agents use these settings for new replies. You can change them at any time. '.repeat(8);
      let low = 0,
        high = sample.length;
      while (low < high) {
        const n = Math.ceil((low + high) / 2);
        clone.textContent = sample.slice(0, n);
        if (lines(clone) <= 2) low = n;else high = n - 1;
      }
      const best = low;
      clone.remove();
      return {
        text,
        characters: [...text].length,
        width: Math.round(rect.width * 10) / 10,
        height: Math.round(rect.height * 10) / 10,
        font: css.fontFamily,
        fontSize: css.fontSize,
        lineHeight: css.lineHeight,
        lines: lines(el),
        sampleTwoLineCharacters: best
      };
    }));
    report.measurements.push({
      surface,
      viewport: width,
      rows
    });
    const cards = page.locator('.page .card');
    for (let i = 0; i < (await cards.count()); i++) {
      const card = cards.nth(i);
      if (!(await card.isVisible())) continue;
      const title = (await card.locator('h2').first().textContent().catch(() => String(i))).trim();
      const name = `${width}-${surface}-${String(i).padStart(2, '0')}-${title.replace(/[^a-z0-9]+/gi, '-')}.png`;
      await card.screenshot({
        path: join(output, name)
      });
      report.captures.push(name);
    }
    if (surface === 'wiki') {
      const name = `${width}-wiki-settings.png`;
      await page.locator('.wk-settings').screenshot({
        path: join(output, name)
      });
      report.captures.push(name);
    }
  };
  for (const width of [1280, 900]) {
    await page.setViewportSize({
      width,
      height: 900
    });
    await page.getByRole('button', {
      name: 'People and roles',
      exact: true
    }).click();
    await page.getByRole('heading', {
      name: 'Your access',
      exact: true
    }).waitFor();
    await inspect('settings', width);
    await page.getByRole('button', {
      name: 'Knowledge',
      exact: true
    }).click();
    await page.getByRole('tab', {
      name: 'Wiki',
      exact: true
    }).click();
    await page.getByRole('button', {
      name: 'Wiki settings',
      exact: true
    }).click();
    await page.locator('.wk-settings').waitFor();
    await inspect('wiki', width);
    await page.locator('.wk-settings header button').click();
  }
  if (!process.argv.includes('--baseline')) {
    const long = report.measurements.flatMap(m => m.rows.filter(row => row.lines > 2).map(row => `${m.surface} ${m.viewport}px: ${row.lines} lines: ${row.text}`));
    assert.deepEqual(long, []);
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (e) {
  report.failure = String(e.stack || e);
  report.log = log;
  process.exitCode = 1;
} finally {
  await browser?.close();
  server?.kill('SIGKILL');
  writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    passed: report.passed,
    failure: report.failure,
    captures: report.captures.length,
    rows: report.measurements.reduce((n, m) => n + m.rows.length, 0),
    log: report.failure ? log.slice(-2000) : undefined
  }));
  try {
    if (existsSync(join(proofRoot, 'proof.json'))) proof('clean');
    rmSync(scratch, {
      recursive: true,
      force: true
    });
  } catch {
    process.exitCode = 1;
    console.error(`The disposable database is still there: run "scripts/postgres-proof.ts clean" with POSTGRES_PROOF_ROOT=${proofRoot}, then remove ${scratch}`);
  }
}
