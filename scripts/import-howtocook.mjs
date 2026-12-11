// 从开源菜谱库 HowToCook（https://github.com/Anduin2017/HowToCook，Unlicense）导入菜谱。
// 做法：固定到某个 commit，逐个下载 dishes/**/*.md，解析成结构化 JSON。
// 原文不改写：标题、描述、用量、步骤都取自原文，只做结构拆分；每道菜都带来源链接和 commit。
// 用法：node scripts/import-howtocook.mjs [commitSha]
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'Anduin2017/HowToCook';
const UA = { 'User-Agent': 'lazymenu-importer' };

const CATEGORY = {
  meat_dish: '荤菜', aquatic: '水产', vegetable_dish: '素菜', soup: '汤粥', staple: '主食',
  breakfast: '早餐', dessert: '甜品', drink: '饮品', condiment: '酱料', 'semi-finished': '半成品',
};

async function getJson(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}
async function getText(url, tries = 6) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: UA });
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
  return s.replace(/`/g, '').replace(/[（(][^）)]*[）)]/g, '').replace(/[:：].*$/, '').replace(/[（(]\s*$/, '').trim();
}

// 解析“计算”一节里的一行用量，如：
//   西红柿 = 1 个（约 180g） * 份数      鸡蛋 = 1.5 个 * 份数，向上取整
//   猪五花肉：约 3~4 斤                  盐 = 1.5-2g * 份数
const CN_NUM = { 半: '0.5', 一: '1', 两: '2', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9', 十: '10' };
function parseAmount(raw) {
  const text = raw.replace(/`/g, '').replace(/[。；;]\s*$/, '');
  // 1) 有分隔符：“名称 = 用量” / “名称：用量”
  // 2) 没有分隔符：“鳝丝 400 g” / “姜，13g” / “肉蟹 1 只 * 份数”，以第一个数字为界
  let m = /^(.+?)\s*[=：:]\s*(.+)$/.exec(text);
  if (!m) {
    const k = text.search(/\d|(?:^|[\s，,])[半一两二三四五六七八九十][个片根颗瓣只块条把段棵勺张朵碗杯]/);
    if (k > 0) m = [text, text.slice(0, k).replace(/[\s，,]+$/, ''), text.slice(k)];
  }
  if (!m) return { raw, name: cleanName(text.split(/[，,]/)[0]), qty: null, qtyMax: null, unit: null, perServing: false, optional: /可选/.test(text) };
  const name = cleanName(m[1].split(/[，,]/)[0]);
  const expr = m[2].replace(/(^|[\s，,])([半一两二三四五六七八九十])(?=[个片根颗瓣只块条把段棵勺张朵碗杯])/g, (_, p, c) => p + CN_NUM[c]);
  const optional = /可选/.test(m[1]) || /可选/.test(expr);
  const q = /(\d+(?:\.\d+)?)(?:\s*[-~～]\s*(\d+(?:\.\d+)?))?\s*(kg|g|克|千克|公斤|ml|毫升|L|升|斤|两|个|片|根|颗|瓣|只|块|条|把|段|棵|勺|汤匙|茶匙|小勺|大勺|张|朵|袋|包|盒|罐|碗|杯|粒|头|尾|羽|串)?/i.exec(expr);
  let qty = null, qtyMax = null, unit = null;
  if (q) {
    qty = Number(q[1]); qtyMax = q[2] ? Number(q[2]) : qty; unit = q[3] || null;
    // “4ml * 鸡蛋/个”这类依赖其它原料的写法不做自动换算
    if (/\*\s*[^\s份\d]/.test(expr) && !/份数/.test(expr)) { qty = null; qtyMax = null; unit = null; }
  }
  if (!name) return { raw, name: cleanName(text), qty: null, qtyMax: null, unit: null, perServing: false, optional };
  return { raw, name, qty, qtyMax, unit, perServing: /份数/.test(expr), optional };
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
    amounts: listItems(calcLines).map(parseAmount),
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

const sha = process.argv[2] || (await getJson(`https://api.github.com/repos/${REPO}/commits/master`)).sha;
console.log('HowToCook commit', sha);
const tree = await getJson(`https://api.github.com/repos/${REPO}/git/trees/${sha}?recursive=1`);
const paths = tree.tree.map((t) => t.path)
  .filter((p) => p.startsWith('dishes/') && p.endsWith('.md') && !p.startsWith('dishes/template/'));
console.log('菜谱文件', paths.length);
let done = 0; const failed = [];
const dishes = (await pool(paths, 4, async (p) => {
  try {
    const md = await getText(rawUrl(sha, p));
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
const total = dishes.reduce((a, d) => a + d.amounts.length, 0);
console.log(`完成：${dishes.length} 道菜，失败 ${failed.length}；用量行可自动换算 ${parsed}/${total}`);
if (failed.length) { console.log(failed.join('\n')); process.exitCode = 1; }
