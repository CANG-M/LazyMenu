// 从开源菜谱库 HowToCook（https://github.com/Anduin2017/HowToCook，Unlicense）导入菜谱。
// 做法：固定到某个 commit，逐个下载 dishes/**/*.md，解析成结构化 JSON。
// 原文不改写：标题、描述、用量、步骤都取自原文，只做结构拆分；每道菜都带来源链接和 commit。
// 用法：node scripts/import-howtocook.mjs [commitSha]
// 下载过的原文缓存在 _tmp/howtocook/<commit>/，同一个 commit 重跑只重新解析，不重新下载。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'Anduin2017/HowToCook';
const UA = { 'User-Agent': 'lazymenu-importer' };

const CATEGORY = {
  meat_dish: '荤菜', aquatic: '水产', vegetable_dish: '素菜', soup: '汤粥', staple: '主食',
  breakfast: '早餐', dessert: '甜品', drink: '饮品', condiment: '酱料', 'semi-finished': '半成品',
};

// 有些网络连不上 raw.githubusercontent.com（DNS 被污染），可以先用 git 拉到本地再导入：
//   git init _tmp/howtocook-git && cd _tmp/howtocook-git
//   git fetch --depth 1 git@github.com:Anduin2017/HowToCook.git <commit> && git checkout FETCH_HEAD
// 本地 checkout 的 commit 和要导入的一致时，优先读本地文件，不联网。
const LOCAL = join(ROOT, '_tmp', 'howtocook-git');
const localSha = () => { try { return execSync('git rev-parse HEAD', { cwd: LOCAL, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };
const TIMEOUT = 20000; // 单个请求超时，避免连接卡住时整个导入无限等待

async function getJson(url) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(TIMEOUT) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}
async function getText(url, tries = 6) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(TIMEOUT) });
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return await r.text();
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((res) => setTimeout(res, 1500 * i));
    }
  }
}

const rawUrl = (sha, path) =>
  `https://raw.githubusercontent.com/${REPO}/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`;
const blobUrl = (sha, path) =>
  `https://github.com/${REPO}/blob/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`;

function splitSections(md) {
  const out = { _head: [] };
  let cur = '_head';
  for (const line of md.replace(/\r/g, '').split('\n')) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m && !line.startsWith('###')) { cur = m[1]; out[cur] = []; continue; }
    out[cur].push(line);
  }
  return out;
}

const listItems = (lines) =>
  lines.map((l) => /^\s*[-*]\s+(.+)$/.exec(l)).filter(Boolean).map((m) => m[1].trim());

function cleanName(s) {
  return s.replace(/`/g, '').replace(/[（(][^）)]*[）)]/g, '').replace(/[:：].*$/, '').replace(/[（(].*$/, '').trim();
}

// 解析“计算”一节里的一行用量。原文写法很自由，常见的有：
//   西红柿 = 1 个（约 180g） * 份数      猪五花肉：约 3~4 斤         鳝丝 400 g
//   牛肉用量为 250 g/人                盐量 = 份数 * 3g           20 克白糖 / 1 颗 油麦菜 * 份数
//   草鱼 大约三斤 / 大蒜四五瓣            面粉 125g x 4= 500g       葱 半 根、蒜瓣 2 片、干辣椒 5 根
// 说明性的行（“一般一个人可以食用…”）标为 note，不进采购清单，详情页仍显示原文。
const UNIT = '(?:kg|g|克|千克|公斤|ml|毫升|L|升|斤|两|个|片|根|颗|瓣|只|块|条|把|段|棵|汤匙|茶匙|小勺|大勺|勺|张|朵|袋|包|盒|罐|碗|杯|粒|头|尾|羽|串|枚|份(?!数)|cup)';
const QTY_RE = new RegExp(`(\\d+(?:\\.\\d+)?)(?:\\s*(?:[-~～]|到|至)\\s*(\\d+(?:\\.\\d+)?))?\\s*(${UNIT})?`, 'i');
const LEAD_QTY_RE = new RegExp(`^(\\d+(?:\\.\\d+)?)(?:\\s*[-~～]\\s*(\\d+(?:\\.\\d+)?))?\\s*(${UNIT})\\s*的?\\s*(.+)$`, 'i');
const CN_DIGIT = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_CLS = '(?=[小大]?(?:个(?!人)|片|根|颗|瓣|只|块|条|把|段|棵|勺|汤匙|茶匙|张|朵|碗|杯|头|尾|斤|盒|包|袋|罐|粒|枚|串))';
const NOTE_RE = /^(一般|如果|当|预估|其中|根据|每份|一碗|煮|中断|米粥|冷藏|油的质量|水的体积|调一个|鸡精和|非黑暗|基于|腌制|注|说明|计划|以上|上述|淹过|可选配料|\d+\s*(?:汤匙|茶匙|人\s*1\s*顿)\s*=?)/;

function normalize(raw) {
  return raw.replace(/`|\*\*/g, '').replace(/\\\*/g, '*')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/\d+\s*(?:°C|℃)/g, '').replace(/　/g, ' ')
    .replace(/¼/g, '0.25').replace(/½/g, '0.5').replace(/¾/g, '0.75').replace(/⅛/g, '0.125')
    .replace(/(\d+)\s*\/\s*(\d+)(?!\s*人)/g, (_, a, b) => String(Math.round((a / b) * 1000) / 1000))
    .replace(/二分之一/g, '0.5')
    // “四五瓣”“一两根”“两三个” → 范围；“三斤”“半 颗”“一小把” → 数字
    .replace(new RegExp(`([一二两三四五六七八九])([一二两三四五六七八九])${CN_CLS}`, 'g'), (_, a, b) => `${CN_DIGIT[a]}-${CN_DIGIT[b]}`)
    .replace(new RegExp(`十${CN_CLS}`, 'g'), '10')
    .replace(new RegExp(`半\\s*${CN_CLS}`, 'g'), '0.5')
    .replace(new RegExp(`([一二两三四五六七八九])${CN_CLS}`, 'g'), (_, a) => String(CN_DIGIT[a]))
    .replace(/(\d)\s*[小大](?=[片把块勺根颗])/g, '$1')
    .replace(/[。；;，,、\s]+$/, '').trim();
}
// 去掉括号（含未闭合的），括号里的内容留着找数量用
function splitParens(t) {
  const inner = [];
  let main = t;
  for (let prev = null; prev !== main;) { prev = main; main = main.replace(/[（(\[【]([^（()）\[\]【】]*)[）)\]】]/g, (_, x) => { inner.push(x); return ' '; }); }
  main = main.replace(/[（(\[【](.*)$/, (_, x) => { inner.push(x); return ' '; });
  return { main: main.replace(/\s+/g, ' ').trim(), inner: inner.join('，') };
}
function tidyName(n) {
  let s = n.split(/或者|或|\/| or /i)[0];
  s = s.replace(/[，,].*$/, '');
  for (let prev = null; prev !== s;) {
    prev = s;
    s = s.trim()
      .replace(/(?:按照|根据|建议|品牌不限).*$/, '')
      .replace(/的?(?:家庭)?(?:用量|数量|总量|量)(?:通常来说)?(?:为|是)?$/, '')
      .replace(/(?:大约|大概|差不多|约|共需|共|总共|总量|足量|适量|若干|几滴|少许|可选|\*注|[≥≤<>~～=*])$/, '')
      .replace(/^(?:比.*?的|熟透的|泡发好的|拍碎的|煮熟的|带脚、爪)/, '');
  }
  return s.replace(/\s+/g, '').trim();
}
function readQty(expr) {
  const q = QTY_RE.exec(expr);
  if (!q) return null;
  // “兔肉斤数 * 2 克”“4ml * 鸡蛋/个”这类依赖其它原料的写法不做自动换算
  if ((/[^\s\d份]\s*\*/.test(expr) || /\*\s*[^\s份\d]/.test(expr)) && !/份数/.test(expr) && !/[xX×]\s*\d/.test(expr)) return null;
  return { qty: Number(q[1]), qtyMax: q[2] ? Number(q[2]) : Number(q[1]), unit: q[3] || null };
}
const hasNum = (s) => /\d/.test(s);

function parseAmount(raw) {
  const t = normalize(raw);
  const { main, inner } = splitParens(t);
  const optional = /可选/.test(t);
  const perServing = /份数|\/\s*(?:人|per)\b|\/\s*人|每人/.test(t);
  const note = (name = null) => [{ raw, name, note: true, qty: null, qtyMax: null, unit: null, perServing: false, optional }];
  if (!main || NOTE_RE.test(main)) return note();
  // 一行写了好几样：“葱 半 根、蒜瓣 2 片、干辣椒 5 根”
  const segs = main.split('、');
  if (segs.length > 1 && (segs.filter(hasNum).length >= 2 || (!segs.some(hasNum) && segs.every((s) => s.trim().length <= 4)))) {
    return segs.map((s) => s.trim()).filter(Boolean).map((s) => {
      const one = parseAmount(s)[0];
      return { ...one, raw };
    });
  }
  let name, expr;
  let m = /^(.+?)\s*[=：:]\s*(.+)$/.exec(main);
  if (m && hasNum(m[1]) && hasNum(m[2]) && /^\s*\d/.test(m[2])) {
    // “生抽 75g = 15g * 5”“面粉 125g x 4= 500g”：等号右边是汇总
    const k = m[1].search(/\d/);
    name = m[1].slice(0, k); expr = m[2].replace(/[xX×*].*$/, '');
    if (/^\s*\d/.test(m[1])) { const l = LEAD_QTY_RE.exec(m[1]); name = l ? l[4] : m[1]; }
  } else if (m && !hasNum(m[1])) {
    name = m[1]; expr = m[2];
  } else {
    const l = LEAD_QTY_RE.exec(main);
    if (l) {
      // “20 克白糖”“1 颗 油麦菜 * 份数”：数量在前
      name = l[4].replace(/\s*\*.*$/, ''); expr = main.slice(0, main.length - l[4].length) + (/份数/.test(l[4]) ? ' * 份数' : '');
    } else {
      const k = main.search(/\d/);
      if (k > 0) { name = main.slice(0, k); expr = main.slice(k); } else { name = main; expr = ''; }
    }
  }
  name = tidyName(name || '');
  if (!name) return note();
  // 太长的多半是一句说明
  if (name.length > 10) return note();
  const q = readQty(expr) || (inner && hasNum(inner) ? readQty(inner) : null);
  return [{ raw, name, qty: q ? q.qty : null, qtyMax: q ? q.qtyMax : null, unit: q ? q.unit : null, perServing: !!q && perServing, optional }];
}

function parseSteps(lines) {
  const steps = []; let group = null; let last = null;
  for (const l of lines) {
    if (!l.trim()) continue;
    const h = /^###\s+(.+)$/.exec(l);
    if (h) { group = h[1].trim(); continue; }
    const s = /^\s{0,1}(\d+)[.、]\s*(.+)$/.exec(l);
    if (s) { last = { group, text: s[2].trim(), tips: [] }; steps.push(last); continue; }
    const t = /^\s*[-*]\s+(.+)$/.exec(l);
    if (t && last) { last.tips.push(t[1].trim()); continue; }
    if (last) last.tips.push(l.trim());
  }
  return steps;
}

function parseDish(md, path, sha) {
  const sec = splitSections(md);
  const head = sec._head;
  const title = (head.find((l) => /^#\s+/.test(l)) || '').replace(/^#\s+/, '').replace(/的做法\s*$/, '').trim();
  const dir = path.split('/').slice(0, -1).join('/');
  const images = [];
  const imgRe = /!\[[^\]]*\]\(([^)]+)\)/g;
  for (const l of md.split('\n')) for (const m of l.matchAll(imgRe)) {
    const src = m[1].trim();
    images.push(/^https?:/.test(src) ? src : rawUrl(sha, join(dir, src).replace(/\\/g, '/')));
  }
  const description = head.filter((l) => l.trim() && !/^#|^!\[|预估/.test(l.trim())).join('\n').trim();
  const diff = /预估烹饪难度：\s*(★+)/.exec(md);
  const kcal = /预估卡路里：\s*([\d.]+)/.exec(md);
  const ingKey = Object.keys(sec).find((k) => /原料/.test(k));
  const calcKey = Object.keys(sec).find((k) => /计算/.test(k));
  const opKey = Object.keys(sec).find((k) => /操作/.test(k));
  const extraKey = Object.keys(sec).find((k) => /附加/.test(k));
  const ingredientLines = ingKey ? listItems(sec[ingKey]) : [];
  const ingredients = [];
  for (const line of ingredientLines) {
    const ticks = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    if (ticks.length) ticks.forEach((n) => ingredients.push(cleanName(n)));
    else if (!/^注/.test(line)) ingredients.push(cleanName(line));
  }
  const calcLines = calcKey ? sec[calcKey] : [];
  const portion = /一份.{0,4}够\s*(\d+)(?:\s*[-~～]\s*(\d+))?\s*个?人/.exec(calcLines.join('\n'));
  const parts = path.split('/');
  const file = parts[parts.length - 1].replace(/\.md$/, '');
  const folder = parts.length > 3 ? parts[2] : null;
  return {
    id: parts.slice(1).join('/').replace(/\.md$/, ''),
    name: title || file,
    family: folder && folder !== file ? folder : (title || file), // 同一道菜的不同做法（如 红烧肉/南派、简易）
    category: CATEGORY[parts[1]] || parts[1],
    categoryKey: parts[1],
    difficulty: diff ? diff[1].length : null,
    kcal: kcal ? Number(kcal[1]) : null,
    description,
    images,
    ingredients: [...new Set(ingredients.filter(Boolean))],
    ingredientLines,
    portionPeople: portion ? [Number(portion[1]), Number(portion[2] || portion[1])] : null,
    amounts: listItems(calcLines).flatMap(parseAmount),
    calcText: calcLines.join('\n').trim(),
    steps: opKey ? parseSteps(sec[opKey]) : [],
    extra: extraKey ? sec[extraKey].join('\n').replace(/如果您遵循本指南.*$/m, '').trim() : '',
    source: { repo: REPO, path, commit: sha, url: blobUrl(sha, path), license: 'Unlicense' },
  };
}

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

const sha = process.argv[2] || localSha() || (await getJson(`https://api.github.com/repos/${REPO}/commits/master`)).sha;
const useLocal = localSha() === sha;
console.log('HowToCook commit', sha, useLocal ? '（读本地 _tmp/howtocook-git）' : '（联网下载）');
let allPaths;
if (useLocal) {
  allPaths = execSync('git -c core.quotepath=false ls-files dishes', { cwd: LOCAL, encoding: 'utf8', maxBuffer: 1 << 24 })
    .split('\n').map((s) => s.trim()).filter(Boolean)
    .map((s) => s.replace(/^"|"$/g, ''));
} else {
  const treeCache = join(ROOT, '_tmp', 'howtocook', sha, '_tree.json');
  const tree = existsSync(treeCache) ? JSON.parse(readFileSync(treeCache, 'utf8'))
    : await getJson(`https://api.github.com/repos/${REPO}/git/trees/${sha}?recursive=1`);
  mkdirSync(dirname(treeCache), { recursive: true }); writeFileSync(treeCache, JSON.stringify(tree), 'utf8');
  allPaths = tree.tree.map((t) => t.path);
}
const paths = allPaths
  .filter((p) => p.startsWith('dishes/') && p.endsWith('.md') && !p.startsWith('dishes/template/'));
console.log('菜谱文件', paths.length);
let done = 0; const failed = [];
const dishes = (await pool(paths, 4, async (p) => {
  try {
    const cache = join(ROOT, '_tmp', 'howtocook', sha, p);
    let md;
    if (useLocal) md = readFileSync(join(LOCAL, p), 'utf8');
    else if (existsSync(cache)) md = readFileSync(cache, 'utf8');
    else { md = await getText(rawUrl(sha, p)); mkdirSync(dirname(cache), { recursive: true }); writeFileSync(cache, md, 'utf8'); }
    if (++done % 50 === 0) console.log(`  ${done}/${paths.length}`);
    return parseDish(md, p, sha);
  } catch (e) { failed.push(`${p}: ${e.message}`); return null; }
})).filter(Boolean);

const meta = {
  source: `https://github.com/${REPO}`, commit: sha, license: 'Unlicense',
  importedAt: new Date().toISOString(), count: dishes.length, failed,
};
mkdirSync(join(ROOT, 'data'), { recursive: true });
mkdirSync(join(ROOT, 'prototype', 'data'), { recursive: true });
writeFileSync(join(ROOT, 'data', 'recipes.json'), JSON.stringify({ meta, dishes }, null, 1), 'utf8');
// 原型用 <script> 直接加载，双击 index.html 就能打开
writeFileSync(join(ROOT, 'prototype', 'data', 'recipes.js'),
  `window.RECIPE_DB = ${JSON.stringify({ meta, dishes })};\n`, 'utf8');
const parsed = dishes.reduce((a, d) => a + d.amounts.filter((x) => x.qty != null).length, 0);
const total = dishes.reduce((a, d) => a + d.amounts.filter((x) => !x.note).length, 0);
const notes = dishes.reduce((a, d) => a + d.amounts.filter((x) => x.note).length, 0);
console.log(`完成：${dishes.length} 道菜，失败 ${failed.length}；用量行可自动换算 ${parsed}/${total}，说明行 ${notes}`);
if (failed.length) { console.log(failed.join('\n')); process.exitCode = 1; }
