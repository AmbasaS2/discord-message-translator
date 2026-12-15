import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// A real browser checks normal-flow geometry; DOM-only unit tests cannot measure it.
const browser = [process.env.CHROME_BIN, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
  .filter(Boolean)
  .find(command => spawnSync(command, ['--version'], { encoding: 'utf8' }).status === 0);
if (!browser) throw new Error('Chrome or Chromium is required for the compact layout regression check.');

const css = readFileSync(new URL('../src/entrypoints/content/basa-content.css', import.meta.url), 'utf8');
const directory = mkdtempSync(join(tmpdir(), 'basa-layout-'));
try {
  const path = join(directory, 'fixture.html');
  writeFileSync(path, `<!doctype html><html lang="en"><meta charset="utf-8"><style>
    * { box-sizing: border-box; }
    body { margin: 20px; font: 14px/20px Arial, sans-serif; color: #26272b; }
    .layout { display: flex; gap: 16px; align-items: start; }
    .sidebar { flex: 0 0 190px; }
    .main { min-width: 0; flex: 1; }
    .row, .header { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .row { height: 34px; }
    .label { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .icon { width: 18px; height: 18px; flex: 0 0 auto; background: #555; border-radius: 5px; }
    .cards { display:grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 10px; }
    .card { min-width: 0; min-height: 180px; padding: 8px; border: 1px solid #ccc; border-radius: 8px; }
    .title { margin:0; font-size: 15px; font-weight: 600; white-space: nowrap; overflow: hidden; }
    .body { height: 60px; overflow: hidden; padding: 0 2px; }
    .image { height: 76px; background: #8490a1; border-radius: 5px; }
    .tags { display:flex; align-items: center; gap:5px; min-width: 0; height: 26px; overflow: hidden; }
    .pill { border:1px solid #888; border-radius: 6px; padding: 1px 6px; flex:0 0 auto; max-width: 50%; overflow: hidden; white-space: nowrap; }
    .votes { text-align: right; }
    .search { height: 40px; overflow:hidden; }
    .reply { display:flex; align-items:center; gap:6px; height:24px; }
    .reply-text { min-width:0; flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .chat { margin-top:8px; }
    ${css}
  </style><body>
  <div class="layout" id="layout">
    <nav class="sidebar" id="channels"><div class="row" id="nav-row"><div class="icon" id="nav-icon"></div><span class="label" id="nav">world-info</span><span id="unread">14</span></div></nav>
    <main class="main"><div class="header" id="header-row"><span class="icon"></span><h1 class="label" style="font-size:18px" id="header">characters</h1><button id="header-button">Search</button></div>
    <section class="cards">
      <article class="card" id="first-card"><h3 class="title" id="title">Bar Simulator</h3><div class="body" id="body">All avatars and definitions must be safe for work. Include the embedded character card PNG in the original post. Keep tags relevant to the character.</div><div class="tags" id="tag-row"><button class="pill" id="tag">Simulator</button><button class="pill">Human</button></div><div class="votes" id="votes">13</div></article>
      <article class="card" id="second-card"><h3 class="title">Image preview</h3><div class="image" id="image"></div><div class="tags">Anime</div><div class="votes">12</div></article>
    </section>
    <div class="search" id="search">Long search result with enough text to occupy two full lines of the original preview without expanding the container.</div>
    <div class="reply" id="reply-row"><div class="icon" id="reply-icon"></div><span class="reply-text" id="message-content-1">Original reply preview</span><button id="reply-button">Open</button></div>
    <div class="chat" id="message-content-2">Normal message</div></main>
  </div>
  <pre id="report"></pre>
  <script>
    const failures = [];
    const scopes = {nav:'nav', header:'header', title:'forum-title', body:'forum-body', tag:'tag', search:'search'};
    const translated = '매우 긴 한국어 번역문이 기존 텍스트 영역을 벗어나거나 주변 버튼과 이미지를 밀어내지 않아야 합니다. '.repeat(6);
    const rect = node => {
      const r = node.getBoundingClientRect();
      return [r.x,r.y,r.width,r.height,node.scrollWidth,node.scrollHeight].map(value => Math.round(value*100)/100);
    };
    const stableIds = ['nav-row','nav','nav-icon','unread','header-row','header','header-button','first-card','second-card',
      'title','body','tag-row','tag','votes','image','search','reply-row','reply-icon','reply-button','message-content-1','message-content-2'];
    function measure() { return Object.fromEntries(stableIds.map(id => [id,rect(document.getElementById(id))])); }
    function check(condition, message) { if (!condition) failures.push(message); }

    for (const width of [680, 1120]) {
      for (const dark of [false, true]) {
        const layout = document.getElementById('layout');
        layout.style.width = width + 'px';
        document.body.style.color = dark ? '#efeff0' : '#26272b';
        document.body.style.background = dark ? '#17181c' : '#fff';
        const before = measure();
        for (const [key, scope] of Object.entries(scopes)) {
          const node = document.getElementById(key);
          node.setAttribute('data-basa-surface',scope);
          if (getComputedStyle(node).position === 'static') node.setAttribute('data-basa-anchor','');
          node.setAttribute('data-basa-translation',translated);
        }
        const reply = document.getElementById('message-content-1');
        const span = document.createElement('span');
        span.className = 'discord-translator-translation basa-compact-reply';
        span.setAttribute('data-basa-anchor','');
        span.textContent = translated;
        reply.append(span);
        const after = measure();
        for (const id of stableIds) check(JSON.stringify(before[id])===JSON.stringify(after[id]), width+' '+dark+' '+id+': '+before[id]+' → '+after[id]);
        for (const key of Object.keys(scopes)) {
          const node = document.getElementById(key);
          const original = getComputedStyle(node);
          const overlay = getComputedStyle(node,'::after');
          check(overlay.position==='absolute' && overlay.overflow==='hidden' && overlay.pointerEvents==='none', key+' overlay escaped its box');
          check(original.webkitTextFillColor === 'rgba(0, 0, 0, 0)',key+' original not masked');
          check(overlay.webkitTextFillColor === original.color,key+' translated text not theme-colored');
        }
        check(getComputedStyle(span).position==='absolute','reply preview participates in layout');
        check(getComputedStyle(span).webkitTextFillColor===getComputedStyle(reply).color,'reply overlay invisible');
        check(getComputedStyle(document.getElementById('header-button')).webkitTextFillColor!=='rgba(0, 0, 0, 0)','unrelated control hidden');
        for (const key of Object.keys(scopes)) {
          const node = document.getElementById(key);
          for (const attr of ['data-basa-surface','data-basa-anchor','data-basa-translation']) node.removeAttribute(attr);
        }
        span.remove();
        check(JSON.stringify(before)===JSON.stringify(measure()),'layout not restored');
      }
    }
    const chat = document.getElementById('message-content-2');
    const height = chat.offsetHeight;
    const normal = document.createElement('div');
    normal.className = 'discord-translator-translation basa-bilingual-unit';
    normal.textContent = '정상적인 채팅 병기는 줄을 추가해야 합니다.';
    chat.append(normal);
    check(chat.offsetHeight>height,'normal bilingual chat no longer expands naturally');
    document.documentElement.setAttribute('data-layout-result', failures.length ? 'fail' : 'pass');
    document.getElementById('report').textContent = failures.length ? failures.join('\\n') : 'PASS: 4 viewport/theme combinations, compact surfaces and normal chat.';
  </script></body></html>`);
  const result = spawnSync(browser, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check', '--window-size=1400,1000',
    '--user-data-dir=' + join(directory, 'profile'), '--dump-dom', 'file://' + resolve(path),
  ], { encoding: 'utf8', timeout: 45000, maxBuffer: 4 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr);
  const report = result.stdout.match(/<pre id="report">([\s\S]*?)<\/pre>/)?.[1];
  console.log(report);
  if (!result.stdout.includes('data-layout-result="pass"')) throw new Error('Compact layout regression failed.');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
