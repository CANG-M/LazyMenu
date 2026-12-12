/* LazyMenu 原型：纯前端，数据存 localStorage。
 * 概念：每个日期每餐有
 *   auto    —— 系统自动排的菜（生成后不再变，永久保留）
 *   manual  —— 手动改过的计划（可撤回到 auto），未来日期修改会联动采购清单
 *   actual  —— 实际吃了什么（今天及过去才能记），不影响采购清单，只用于分析/提醒
 * 所有改动写入 logs（操作记录）。 */
(function () {
  'use strict';
  const DB = window.RECIPE_DB;
  const R = window.LM_RULES;
  const { Solar, HolidayUtil } = window;
  const DISH = new Map(DB.dishes.map((d) => [d.id, d]));
  // 菜品类别：规则里按菜名列，这里转成 id
  const GROUP = {};
  for (const [g, def] of Object.entries(R.dishGroups)) {
    GROUP[g] = new Set();
    for (const n of def.names) { const d = DB.dishes.find((x) => x.name === n); if (d) GROUP[g].add(d.id); else console.warn('dishGroups 里的菜名不存在：', n); }
  }
  const MEALS = [['breakfast', '早餐'], ['lunch', '午餐'], ['dinner', '晚餐']];
  const MEAL_NAME = Object.fromEntries(MEALS);
  const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- 日期 ----------
  const pad = (n) => String(n).padStart(2, '0');
  const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return fmt(d); };
  const weekday = (s) => parse(s).getDay();
  const mondayOf = (s) => addDays(s, -((weekday(s) + 6) % 7));
  const short = (s) => { const d = parse(s); return `${d.getMonth() + 1}月${d.getDate()}日`; };
  const daysBetween = (a, b) => Math.round((parse(b) - parse(a)) / 86400000);
  const qs = new URLSearchParams(location.search);
  const TODAY = /^\d{4}-\d{2}-\d{2}$/.test(qs.get('today') || '') ? qs.get('today') : fmt(new Date());
  const nowIso = () => new Date().toISOString();

  // ---------- 预处理菜谱 ----------
  function detectProtein(d) {
    let t = `${d.name} ${d.ingredients.join(' ')}`;
    for (const w of R.proteinIgnore) t = t.split(w).join(' ');
    for (const [label, kws] of R.proteins) if (kws.some((k) => t.includes(k))) return label;
    if (d.categoryKey === 'meat_dish' && /肉/.test(d.name)) return '猪肉';
    return null;
  }
  function proteinOfText(name) { return name ? detectProtein({ name, ingredients: [], categoryKey: 'meat_dish' }) : null; }
  for (const d of DB.dishes) d.protein = detectProtein(d);

  const POOLS = {
    breakfast: (d) => d.categoryKey === 'breakfast' || (d.categoryKey === 'soup' && /粥/.test(d.name)),
    lunchStaple: (d) => d.categoryKey === 'staple',
    meat: (d) => d.categoryKey === 'meat_dish' || d.categoryKey === 'aquatic',
    veg: (d) => d.categoryKey === 'vegetable_dish',
    soup: (d) => d.categoryKey === 'soup' && !/粥/.test(d.name),
  };
  const roleOf = (d) => Object.keys(POOLS).find((r) => POOLS[r](d)) || 'other';

  // ---------- 状态 ----------
  const KEY = 'lazymenu.v1';
  let S = load();
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY));
      if (s && s.version === 1) {
        // 旧数据：人数是一个数字，展开成早中晚各一个
        if (typeof s.settings.people !== 'object' || !s.settings.people) s.settings.people = { ...R.defaultSettings.people };
        if (!Array.isArray(s.settings.excludeGroups)) s.settings.excludeGroups = R.defaultSettings.excludeGroups.slice();
        if (!Array.isArray(s.needs)) s.needs = [];
        return s;
      }
    } catch (e) { /* 重新初始化 */ }
    return { version: 1, settings: JSON.parse(JSON.stringify(R.defaultSettings)), plans: {}, actuals: {}, purchased: {}, logs: [], dismissed: {}, needs: [], createdAt: nowIso() };
  }
  function save() { localStorage.setItem(KEY, JSON.stringify(S)); }
  function log(entry) { S.logs.unshift({ id: Math.random().toString(36).slice(2, 10), at: nowIso(), ...entry }); }

  // ---------- 日历信息 ----------
  const infoCache = new Map();
  function dayInfo(s) {
    if (infoCache.has(s)) return infoCache.get(s);
    const [y, m, d] = s.split('-').map(Number);
    const solar = Solar.fromYmd(y, m, d);
    const lunar = solar.getLunar();
    const festivals = [...lunar.getFestivals(), ...solar.getFestivals()];
    let season = null;
    try { season = R.seasonOfJieQi[lunar.getPrevJieQi(true).getName()]; } catch (e) { /* 回退按月份 */ }
    if (!season) season = ['冬', '冬', '春', '春', '春', '夏', '夏', '夏', '秋', '秋', '秋', '冬'][m - 1];
    let holiday = null;
    try { holiday = HolidayUtil.getHoliday(y, m, d); } catch (e) { /* 无数据 */ }
    const wk = weekday(s);
    // 法定假日放假算周末，调休上班算工作日（数据来自 lunar-javascript 内置的国务院放假安排）
    const weekend = holiday ? !holiday.isWork() : (wk === 0 || wk === 6);
    const info = { lunarText: `农历${lunar.getMonthInChinese()}月${lunar.getDayInChinese()}`, jieqi: lunar.getJieQi(), festivals, season, weekend, holiday: holiday ? holiday.getName() + (holiday.isWork() ? '调休上班' : '') : null };
    infoCache.set(s, info);
    return info;
  }

  // ---------- 计划读取 ----------
  const planOf = (s, meal) => S.plans[s] && S.plans[s][meal];
  const effective = (s, meal) => { const p = planOf(s, meal); return p ? (p.manual ? p.manual.dishes : p.auto) : []; };
  const actualOf = (s, meal) => S.actuals[s] && S.actuals[s][meal];
  // 这一餐几个人吃：单独改过就用单独的，否则用设置里这一餐的默认人数
  const defaultPeople = (meal) => S.settings.people[meal] || 2;
  const peopleOf = (s, meal) => { const p = planOf(s, meal); return (p && p.people) || defaultPeople(meal); };
  // 某餐“实际吃了”：记过实际就用实际，否则视为按计划吃了
  function eatenItems(s, meal) {
    const a = actualOf(s, meal);
    if (a) return a.dishes;
    return effective(s, meal).map((id) => ({ id }));
  }
  function itemInfo(it) {
    const d = it.id ? DISH.get(it.id) : null;
    return d ? { id: d.id, name: d.name, family: d.family, protein: d.protein } : { id: null, name: it.custom, family: it.custom, protein: proteinOfText(it.custom) };
  }
  const itemName = (it) => itemInfo(it).name;
  // date 之前 days 天内吃过的
  function recentEaten(date, days) {
    const out = [];
    for (let i = 1; i <= days; i++) {
      const s = addDays(date, -i);
      for (const [meal] of MEALS) for (const it of eatenItems(s, meal)) out.push({ date: s, meal, ...itemInfo(it) });
    }
    return out;
  }

  // ---------- 自动排菜 ----------
  function hash(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967296; }
  const avoided = (d) => S.settings.avoid.some((k) => k && (d.name.includes(k) || d.ingredients.some((x) => x.includes(k))));
  const excludedGroupOf = (d) => S.settings.excludeGroups.find((g) => GROUP[g] && GROUP[g].has(d.id));
  const blocked = (d) => avoided(d) || !!excludedGroupOf(d);
  function candidates(role) {
    return DB.dishes.filter((d) => POOLS[role] && POOLS[role](d) && d.steps.length && !R.excludeIds.includes(d.id) && !blocked(d));
  }
  function scoreDish(d, ctx) {
    const why = [];
    let sc = hash(`${ctx.date}|${ctx.meal}|${ctx.role}|${d.id}|${ctx.salt || ''}`);
    const lastSame = ctx.recent.find((r) => r.id === d.id);
    const lastFam = ctx.recent.find((r) => r.family === d.family);
    if (lastSame) sc -= 100; else if (lastFam) sc -= 50;
    if (ctx.exclude && ctx.exclude.some((x) => x.id === d.id || x.family === d.family)) sc -= 200;
    if (ctx.used.some((u) => u.id === d.id)) sc -= 300;
    if (d.protein && ctx.used.some((u) => u.protein === d.protein)) sc -= 20;
    if (d.protein && ctx.yesterdayProteins.has(d.protein)) sc -= 3;
    if (!ctx.info.weekend && (d.difficulty || 0) > S.settings.maxWeekdayDifficulty) sc -= 30;
    const sb = R.seasonBonus(ctx.info.season, d);
    sc += sb;
    if (sb > 0) why.push(`${ctx.info.season}季适合`);
    if (!lastSame && !lastFam) why.push(`近${S.settings.cooldownDays}天没吃过`);
    if (!ctx.info.weekend && d.difficulty <= 2) why.push('工作日做法简单');
    if (ctx.info.weekend && d.difficulty >= 4) why.push('周末有时间做费工的菜');
    return { sc, why };
  }
  function pick(role, ctx) {
    let best = null;
    for (const d of candidates(role)) {
      const r = scoreDish(d, { ...ctx, role });
      if (!best || r.sc > best.sc) best = { d, ...r };
    }
    return best;
  }
  function generateDay(s) {
    if (S.plans[s]) return;
    const info = dayInfo(s);
    const plan = {};
    const used = [];
    const recent = recentEaten(s, S.settings.cooldownDays);
    const yesterdayProteins = new Set(recentEaten(s, 1).map((r) => r.protein).filter(Boolean));
    const fixed = R.festivalRules.filter((r) =>
      (!r.region || r.region === S.settings.region) &&
      ((r.when.jieqi && r.when.jieqi === info.jieqi) || (r.when.festival && info.festivals.includes(r.when.festival))));
    for (const [meal] of MEALS) {
      if (!S.settings.meals[meal]) continue;
      const roles = R.mealTemplate(meal, info.weekend, weekday(s));
      const ids = []; const why = {};
      const fx = fixed.filter((f) => f.meal === meal);
      for (const f of fx) {
        const id = !info.weekend && f.weekdayDish ? f.weekdayDish : f.dish;
        if (!DISH.has(id)) continue;
        ids.push(id); used.push(itemInfo({ id }));
        why[id] = [`${f.label}：${f.reason}`].concat(id === f.weekdayDish ? ['工作日改用省事做法'] : []);
      }
      const rest = fx.some((f) => f.replace) ? roles.slice(1) : roles;
      for (const role of rest) {
        const b = pick(role, { date: s, meal, info, recent, used, yesterdayProteins });
        if (!b) continue;
        ids.push(b.d.id); used.push(itemInfo({ id: b.d.id })); why[b.d.id] = b.why;
      }
      plan[meal] = { auto: ids, why, manual: null, generatedAt: nowIso() };
    }
    S.plans[s] = plan;
  }
  function ensurePlans() {
    // 原型：回填过去 7 天（方便演示“补录实际”），向后排到下周日
    const end = addDays(mondayOf(TODAY), 13);
    for (let s = addDays(TODAY, -7); s <= end; s = addDays(s, 1)) generateDay(s);
    applyExclusions();
    save();
  }
  // 已排好的自动菜里如果有现在不吃的（忌口/排除类别），从今天起换掉。手动改过的、已记实际的餐不动。
  function applyExclusions() {
    let n = 0;
    for (let s = TODAY; S.plans[s]; s = addDays(s, 1)) {
      for (const [meal] of MEALS) {
        const p = planOf(s, meal);
        // 人手动改过的不动；之前“按设置换”的可以再换
        if (!p || (p.manual && p.manual.source !== 'settings') || actualOf(s, meal)) continue;
        const curIds = effective(s, meal);
        const bad = curIds.filter((id) => DISH.has(id) && blocked(DISH.get(id)));
        if (!bad.length) continue;
        const ctx = { date: s, meal, info: dayInfo(s), recent: recentEaten(s, S.settings.cooldownDays), yesterdayProteins: new Set(recentEaten(s, 1).map((r) => r.protein).filter(Boolean)) };
        let ids = curIds.slice();
        for (const id of bad) {
          const role = roleOf(DISH.get(id));
          const b = pick(role === 'other' ? 'meat' : role, { ...ctx, used: ids.filter((x) => x !== id).map((x) => itemInfo({ id: x })), exclude: [itemInfo({ id })] });
          ids = b ? ids.map((x) => (x === id ? b.d.id : x)) : ids.filter((x) => x !== id);
        }
        const note = `按设置不吃：${bad.map((id) => DISH.get(id).name).join('、')}`;
        p.manual = { dishes: ids, note: p.manual ? `${p.manual.note}；${note}` : note, at: nowIso(), source: 'settings' };
        log({ type: 'plan.change', date: s, meal, before: curIds.map((id) => ({ id })), after: ids.map((id) => ({ id })), note, source: 'settings' });
        n++;
      }
    }
    return n;
  }

  // ---------- 采购清单 ----------
  const UNIT = { g: ['g', 1], 克: ['g', 1], kg: ['g', 1000], 千克: ['g', 1000], 公斤: ['g', 1000], 斤: ['g', 500], 两: ['g', 50], ml: ['ml', 1], 毫升: ['ml', 1], l: ['ml', 1000], 升: ['ml', 1000], 颗: ['个', 1], 只: ['个', 1], 枚: ['个', 1] };
  const normName = (n) => { const x = (n || '').trim(); return R.synonyms[x] || x; };
  const isStaple = (n) => R.staples.includes(n);
  const category = (n) => isStaple(n) ? '常备调料' : (R.categories.find(([, kws]) => kws.some((k) => n.includes(k))) || ['蔬菜水果'])[0];
  const perishable = (n) => R.perishable.some((k) => n.includes(k));
  function scaleFactor(d, a, people) {
    if (a.perServing) return people;
    // 原文写了份量就按原文，没写就按 defaultPortionPeople 估算
    const base = d.portionPeople ? (d.portionPeople[0] + d.portionPeople[1]) / 2 : R.defaultPortionPeople;
    return people / base;
  }
  function buildList(mon) {
    const map = new Map();
    for (let i = 0; i < 7; i++) {
      const s = addDays(mon, i);
      if (s < TODAY) continue; // 已过去的日子不再采购
      for (const [meal] of MEALS) for (const id of effective(s, meal)) {
        const d = DISH.get(id); if (!d) continue;
        const amts = d.amounts.length ? d.amounts : d.ingredients.map((n) => ({ name: n, qty: null }));
        const seen = new Set();
        for (const a of amts) {
          const name = normName(a.name);
          if (!name || R.ignoreIngredients.includes(name) || name.length > 12) continue;
          let unit = null; let q = null;
          if (a.qty != null) {
            const u = a.unit ? (UNIT[a.unit.toLowerCase()] || [a.unit, 1]) : ['份', 1];
            unit = u[0]; q = (a.qtyMax ?? a.qty) * u[1] * scaleFactor(d, a, peopleOf(s, meal));
          }
          // 同一种食材只占一行；不同菜谱单位不同（个 / g / 份）时在这一行里分开累加
          const key = name;
          const once = `${name}|${unit || '?'}`;
          if (seen.has(once)) continue; seen.add(once);
          let it = map.get(key);
          if (!it) { it = { key, name, parts: {}, unknown: false, optional: true, uses: [], firstDate: s, cat: category(name) }; map.set(key, it); }
          if (q == null) it.unknown = true; else it.parts[unit] = (it.parts[unit] || 0) + q;
          if (!a.optional) it.optional = false;
          if (s < it.firstDate) it.firstDate = s;
          it.uses.push({ date: s, meal, people: peopleOf(s, meal), dish: d.name, raw: a.raw || a.name });
        }
      }
    }
    const list = [...map.values()];
    for (const it of list) {
      const wk = weekday(it.firstDate);
      it.batch = it.cat !== '常备调料' && perishable(it.name) && (wk === 0 || wk >= 4) ? 'mid' : 'main';
    }
    return list.sort((a, b) => a.cat.localeCompare(b.cat, 'zh') || a.name.localeCompare(b.name, 'zh'));
  }
  function showPart(q, u) {
    if (u === 'g') { if (q >= 1000) { q = Math.round(q / 100) / 10; u = 'kg'; } else q = q >= 100 ? Math.round(q / 10) * 10 : Math.ceil(q); }
    else if (u === 'ml') { if (q >= 1000) { q = Math.round(q / 100) / 10; u = 'L'; } else q = Math.ceil(q); }
    else q = Math.ceil(q - 1e-9);
    return `${q}${u === '份' ? ' 份' : u}`;
  }
  function showQty(it) {
    const parts = Object.entries(it.parts || {}).filter(([, q]) => q > 0);
    if (!parts.length) return '适量（见菜谱）';
    // 常用单位放前面：重量/容量/个数，“份”（原文没写单位）放最后
    const rank = (u) => (u === '份' ? 9 : u === 'g' || u === 'ml' ? 0 : 1);
    parts.sort((a, b) => rank(a[0]) - rank(b[0]));
    return `约 ${parts.map(([u, q]) => showPart(q, u)).join(' + ')}${it.unknown ? ' + 适量' : ''}`;
  }
  function diffLists(a, b) {
    const A = new Map(a.map((x) => [x.key, x])); const B = new Map(b.map((x) => [x.key, x]));
    const out = [];
    for (const [k, x] of B) {
      if (x.cat === '常备调料') continue;
      const o = A.get(k);
      if (!o) out.push(`+ ${x.name} ${showQty(x)}`);
      else if (showQty(o) !== showQty(x)) out.push(`~ ${x.name} ${showQty(o)} → ${showQty(x)}`);
    }
    for (const [k, o] of A) if (!B.has(k) && o.cat !== '常备调料') out.push(`- ${o.name} ${showQty(o)}`);
    return out;
  }

  // ---------- 修改操作 ----------
  const sameIds = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  function setManual(s, meal, ids, note, source) {
    const p = planOf(s, meal); if (!p) return;
    const before = effective(s, meal).slice();
    const mon = mondayOf(s);
    const listBefore = buildList(mon);
    p.manual = sameIds(ids, p.auto) ? null : { dishes: ids, note, at: nowIso(), source };
    const listDiff = s >= TODAY ? diffLists(listBefore, buildList(mon)) : [];
    log({ type: p.manual ? 'plan.change' : 'plan.revert', date: s, meal, before: before.map((id) => ({ id })), after: ids.map((id) => ({ id })), note, source, listDiff, listWeek: mon });
    save();
    toast(listDiff.length ? `已修改，采购清单变化：\n${listDiff.slice(0, 6).join('\n')}${listDiff.length > 6 ? '\n…' : ''}` : '已修改');
  }
  function setActual(s, meal, items, note) {
    S.actuals[s] = S.actuals[s] || {};
    const prev = actualOf(s, meal);
    const before = prev ? prev.dishes : effective(s, meal).map((id) => ({ id }));
    S.actuals[s][meal] = { dishes: items, note, at: nowIso() };
    log({ type: 'actual', date: s, meal, before, after: items, note, beforeIsActual: !!prev });
    save();
    const n = repeatAlerts().length;
    toast(n ? `已记录。发现 ${n} 处接下来几天的菜和刚吃的重复，看首页提醒` : '已记录实际吃了什么（不影响采购清单）');
  }

  // ---------- 缺货提醒 ----------
  // 家里缺了/没了的东西：标记后一直提醒（首页横幅、采购页角标、网页标题、系统通知），点“已购买”才停。
  const openNeeds = () => S.needs.filter((n) => !n.boughtAt);
  const isOpenNeed = (name) => openNeeds().some((n) => n.name === name);
  const needAge = (n) => { const d = daysBetween(n.addedAt.slice(0, 10), TODAY); return d <= 0 ? '今天标记' : `已提醒 ${d} 天`; };
  function addNeed(raw) {
    const name = normName(String(raw || '').trim());
    if (!name) return;
    if (isOpenNeed(name)) return toast(`「${name}」已经在必买清单里`);
    S.needs.unshift({ id: Math.random().toString(36).slice(2, 10), name, addedAt: fmtLocal(), boughtAt: null });
    log({ type: 'need', summary: `标记家里缺：${name}` });
    save(); toast(`已加入必买：${name}。买到前会一直提醒`);
  }
  function setNeedBought(id, bought) {
    const n = S.needs.find((x) => x.id === id); if (!n) return;
    n.boughtAt = bought ? fmtLocal() : null;
    if (!bought) n.addedAt = fmtLocal();
    log({ type: 'need', summary: bought ? `已购买：${n.name}（停止提醒）` : `继续提醒：${n.name}` });
    save(); toast(bought ? `「${n.name}」已购买，不再提醒。买错了可在采购页“最近买到的”里恢复` : `「${n.name}」会继续提醒`);
  }
  function removeNeed(id) {
    const i = S.needs.findIndex((x) => x.id === id); if (i < 0) return;
    const [n] = S.needs.splice(i, 1);
    log({ type: 'need', summary: `删除必买（标错了）：${n.name}` });
    save();
  }
  function fmtLocal() { const d = new Date(); return `${TODAY}T${pad(d.getHours())}:${pad(d.getMinutes())}`; }
  // 系统通知：页面开着（包括在后台标签页）时，有未买的就每 needRemindHours 小时发一次。
  // 原型是纯网页，关掉页面就收不到；正式版要用 App 推送或服务端 Web Push。
  const canNotify = () => 'Notification' in window;
  function checkNeedNotify(force) {
    const list = openNeeds();
    if (!list.length || !canNotify() || Notification.permission !== 'granted') return;
    const last = S.lastNeedNotifyAt ? Date.parse(S.lastNeedNotifyAt) : 0;
    if (!force && Date.now() - last < R.needRemindHours * 3600e3) return;
    const wk = weekday(TODAY);
    const body = `${list.map((n) => n.name).join('、')}${wk === 0 || wk === 6 ? '\n今天去采购别忘了买' : '\n这周采购时记得买'}`;
    try {
      const nt = new Notification(`家里缺 ${list.length} 样东西还没买`, { body, tag: 'lazymenu-needs', renotify: true, requireInteraction: true });
      nt.onclick = () => { window.focus(); tab = 'list'; render(); nt.close(); };
      S.lastNeedNotifyAt = new Date().toISOString(); save();
    } catch (e) { /* 部分浏览器只允许在 Service Worker 里发通知 */ }
  }
  function needsBanner() {
    const list = openNeeds();
    if (!list.length) return '';
    const wk = weekday(TODAY);
    const head = wk === 0 || wk === 6 ? '今天去采购别忘了，家里缺这些：' : '家里缺这些，这周采购必须买：';
    return `<div class="banner need"><b>${head}</b>
      ${list.map((n) => `<div class="need-row"><span>${esc(n.name)} <small>${needAge(n)}</small></span><button class="btn sm" data-act="needBought" data-id="${n.id}">已购买</button></div>`).join('')}
      <button class="link" data-act="goNeeds">去采购清单 ›</button></div>`;
  }
  function needsCard() {
    const list = openNeeds();
    const recent = S.needs.filter((n) => n.boughtAt && daysBetween(n.boughtAt.slice(0, 10), TODAY) <= 7);
    const quick = R.needQuick.filter((x) => !isOpenNeed(normName(x)));
    return `<section class="card need-card"><h3>必买：家里缺的 <small>买到前一直提醒</small></h3>
      ${list.map((n) => `<div class="need-row"><span><b>${esc(n.name)}</b> <small>${needAge(n)}</small></span><span><button class="btn sm" data-act="needBought" data-id="${n.id}">已购买</button> <button class="link" data-act="needDel" data-id="${n.id}">删除</button></span></div>`).join('') || '<div class="empty">现在没有缺的东西</div>'}
      <div class="custom"><input id="need-input" placeholder="家里缺什么？如：生抽、洗洁精"><button class="btn sm" data-act="needAddInput">标记缺了</button></div>
      <div class="row wrap">${quick.map((x) => `<button class="mini" data-act="needAdd" data-name="${esc(x)}">+ ${esc(x)}</button>`).join('')}</div>
      ${recent.length ? `<div class="grp">最近买到的</div>${recent.map((n) => `<div class="need-row done"><span>${esc(n.name)} <small>${short(n.boughtAt.slice(0, 10))}买到</small></span>${isOpenNeed(n.name) ? '' : `<button class="link" data-act="needAgain" data-id="${n.id}">没买到/还要提醒</button>`}</div>`).join('')}` : ''}
    </section>`;
  }
  const needBtn = (name) => (isOpenNeed(name) ? '<span class="chip warn">已标缺</span>' : `<button class="mini" data-act="needAdd" data-name="${esc(name)}">缺了</button>`);

  // ---------- 重复提醒 ----------
  function repeatAlerts() {
    const out = [];
    const mi = (m) => MEALS.findIndex((x) => x[0] === m);
    for (let i = 0; i <= 2; i++) {
      const d = addDays(TODAY, -i);
      for (const [meal] of MEALS) {
        const a = actualOf(d, meal); if (!a) continue;
        for (const it of a.dishes) {
          const ate = itemInfo(it);
          for (let j = 0; j <= 3; j++) {
            const f = addDays(TODAY, j);
            for (const [m2] of MEALS) {
              if (f < d || (f === d && mi(m2) <= mi(meal))) continue;
              for (const id of effective(f, m2)) {
                const dd = DISH.get(id); if (!dd) continue;
                const same = ate.id === id;
                const fam = !same && ate.name && (ate.family === dd.family || dd.name.includes(ate.name) || ate.name.includes(dd.family));
                if (!same && !fam) continue;
                const key = `${d}|${meal}|${ate.name}|${f}|${m2}|${id}`;
                if (S.dismissed[key]) continue;
                out.push({ key, ateDate: d, ateMeal: meal, ateName: ate.name, date: f, meal: m2, id, same });
              }
            }
          }
        }
      }
    }
    return out;
  }
  function autoReplace(s, meal, id, reason) {
    const d = DISH.get(id);
    const role = roleOf(d);
    const cur = effective(s, meal);
    const recent = recentEaten(s, S.settings.cooldownDays).concat(MEALS.flatMap(([m]) => eatenItems(s, m).map(itemInfo)));
    const b = pick(role === 'other' ? 'meat' : role, {
      date: s, meal, info: dayInfo(s), recent, used: cur.filter((x) => x !== id).map((x) => itemInfo({ id: x })),
      yesterdayProteins: new Set(recentEaten(s, 1).map((r) => r.protein).filter(Boolean)), exclude: [itemInfo({ id })], salt: nowIso(),
    });
    if (!b) return toast('没有合适的替换菜');
    setManual(s, meal, cur.map((x) => (x === id ? b.d.id : x)), reason, 'suggestion');
  }

  // ---------- 渲染 ----------
  let tab = 'today';
  let weekStart = mondayOf(TODAY);
  let listWeek = addDays(mondayOf(TODAY), 7);
  let logFilter = 'all';
  const stars = (n) => (n ? '★'.repeat(n) : '');
  const chip = (t, cls = '') => `<span class="chip ${cls}">${esc(t)}</span>`;

  function dayChips(s) {
    const i = dayInfo(s);
    return [chip(i.lunarText, 'muted'), i.jieqi ? chip(i.jieqi, 'jq') : '', ...i.festivals.map((f) => chip(f, 'fest')), i.holiday ? chip(i.holiday, 'hol') : ''].join('');
  }
  function dishRow(id, s, meal, opts = {}) {
    const d = DISH.get(id); if (!d) return '';
    const p = planOf(s, meal);
    const why = p && !p.manual && p.why && p.why[id] ? p.why[id].join(' · ') : '';
    return `<div class="dish">
      <button class="dish-main" data-act="open" data-id="${esc(id)}" data-date="${s}" data-meal="${meal}">
        <span class="dish-name">${esc(d.name)}</span>
        <span class="dish-meta">${esc(d.category)} ${stars(d.difficulty)}${why ? ` · <i>${esc(why)}</i>` : ''}</span>
      </button>
      ${opts.canSwap ? `<button class="mini" data-act="swap" data-id="${esc(id)}" data-date="${s}" data-meal="${meal}">换</button>` : ''}
    </div>`;
  }
  function mealBlock(s, meal, big) {
    const p = planOf(s, meal);
    if (!p) return '';
    const future = s >= TODAY;
    const a = actualOf(s, meal);
    const ids = effective(s, meal);
    const badge = p.manual ? chip({ suggestion: '已按建议换', settings: '按设置换' }[p.manual.source] || '已手动改', 'warn') : chip('自动', 'ok');
    const n = peopleOf(s, meal);
    const pTxt = `${n} 人${p.people ? '（单独改）' : ''}`;
    const pBtn = future && ids.length ? `<button class="mini${p.people ? ' on' : ''}" data-act="people" data-date="${s}" data-meal="${meal}" title="改这一餐的人数">${pTxt}</button>` : (ids.length ? chip(pTxt, 'muted') : '');
    let html = `<div class="meal ${big ? 'big' : ''}"><div class="meal-h"><b>${MEAL_NAME[meal]}</b>${badge}${pBtn}
      <span class="sp"></span>
      ${future ? `<button class="link" data-act="edit" data-date="${s}" data-meal="${meal}">改计划</button>` : ''}
      ${s <= TODAY ? `<button class="link" data-act="actual" data-date="${s}" data-meal="${meal}">${a ? '改实际' : '记实际'}</button>` : ''}
    </div>`;
    html += `<div class="${a ? 'struck' : ''}">${ids.map((id) => dishRow(id, s, meal, { canSwap: future && big && !a })).join('') || '<div class="empty">（不在家吃）</div>'}</div>`;
    if (p.manual) html += `<div class="orig">原自动安排：${p.auto.map((id) => esc(DISH.get(id)?.name)).join('、')}${p.manual.note ? `；备注：${esc(p.manual.note)}` : ''}${future ? ` <button class="link" data-act="revert" data-date="${s}" data-meal="${meal}">恢复自动安排</button>` : ''}</div>`;
    if (a) html += `<div class="actual"><b>实际吃了：</b>${a.dishes.map((it) => it.id ? `<a data-act="open" data-id="${esc(it.id)}">${esc(itemName(it))}</a>` : esc(it.custom) + '<small>（自填）</small>').join('、')}${a.note ? `<div class="note">备注：${esc(a.note)}</div>` : ''}</div>`;
    return html + '</div>';
  }
  function dayCard(s, big) {
    const isToday = s === TODAY;
    return `<section class="card ${isToday ? 'today' : ''} ${s < TODAY ? 'past' : ''}">
      <div class="day-h"><b>${short(s)} ${WEEK[weekday(s)]}</b>${isToday ? chip('今天', 'now') : ''}<span class="sp"></span>${dayChips(s)}</div>
      ${MEALS.map(([m]) => mealBlock(s, m, big)).join('')}
    </section>`;
  }

  function viewToday() {
    const alerts = repeatAlerts();
    const nextMon = addDays(mondayOf(TODAY), 7);
    const wk = weekday(TODAY);
    let h = needsBanner();
    if (wk === 6 || wk === 0) h += `<div class="banner info">周末啦，下周（${short(nextMon)} 起）的采购清单已经排好。<button class="link" data-act="goList">去看清单</button></div>`;
    for (const al of alerts) {
      const d = DISH.get(al.id);
      h += `<div class="banner warn">你 ${short(al.ateDate)}${MEAL_NAME[al.ateMeal]}实际吃了「${esc(al.ateName)}」，${al.date === TODAY ? '今天' : short(al.date)}${MEAL_NAME[al.meal]}又安排了「${esc(d.name)}」${al.same ? '' : '（同一类菜）'}。连着吃容易腻，要换一道吗？
        <div class="row"><button class="btn sm" data-act="alertSwap" data-key="${esc(al.key)}">帮我换一道</button><button class="btn sm ghost" data-act="alertKeep" data-key="${esc(al.key)}">不换</button></div></div>`;
    }
    h += dayCard(TODAY, true);
    h += `<h3 class="sec">明天</h3>${dayCard(addDays(TODAY, 1), false)}`;
    return h;
  }
  function viewWeek() {
    let h = `<div class="nav"><button class="btn sm ghost" data-act="wk" data-d="-7">‹ 上一周</button><b>${short(weekStart)} – ${short(addDays(weekStart, 6))}</b><button class="btn sm ghost" data-act="wk" data-d="7">下一周 ›</button></div>`;
    for (let i = 0; i < 7; i++) {
      const s = addDays(weekStart, i);
      if (!S.plans[s]) { h += `<section class="card past"><div class="day-h"><b>${short(s)} ${WEEK[weekday(s)]}</b></div><div class="empty">${s > TODAY ? '还没排（滚动生成：每次只排到下周日）' : '没有记录'}</div></section>`; continue; }
      h += dayCard(s, false);
    }
    return h;
  }
  function viewList() {
    const thisMon = mondayOf(TODAY);
    const nextMon = addDays(thisMon, 7);
    const items = buildList(listWeek);
    const bought = S.purchased[listWeek] || {};
    const fresh = items.filter((x) => x.cat !== '常备调料');
    const staples = items.filter((x) => x.cat === '常备调料');
    const done = fresh.filter((x) => bought[x.key]).length;
    const row = (it, staple) => `<div class="li ${bought[it.key] ? 'done' : ''}"><label><input type="checkbox" data-act="buy" data-key="${esc(it.key)}" ${bought[it.key] ? 'checked' : ''}>
      <span class="li-name">${esc(it.name)}${it.optional ? '<small>（可选）</small>' : ''}</span><span class="li-q">${esc(showQty(it))}</span>${staple === true ? needBtn(it.name) : ''}</label>
      <details><summary>${it.uses.length} 处用到</summary>${it.uses.map((u) => `<div>${short(u.date)}${MEAL_NAME[u.meal]}（${u.people} 人）· ${esc(u.dish)} <small>${esc(u.raw)}</small></div>`).join('')}</details></div>`;
    const group = (arr) => {
      const cats = [...new Set(arr.map((x) => x.cat))];
      return cats.map((c) => `<div class="grp">${esc(c)}</div>${arr.filter((x) => x.cat === c).map(row).join('')}`).join('');
    };
    const main = fresh.filter((x) => x.batch === 'main');
    const mid = fresh.filter((x) => x.batch === 'mid');
    return `<div class="seg"><button class="${listWeek === thisMon ? 'on' : ''}" data-act="lw" data-d="${thisMon}">本周剩余</button><button class="${listWeek === nextMon ? 'on' : ''}" data-act="lw" data-d="${nextMon}">下周</button></div>
      <p class="hint">${short(listWeek)} – ${short(addDays(listWeek, 6))} · 按每餐人数折算 · 已买 ${done}/${fresh.length}。数量按菜谱原文折算，向上取整，“约”表示估算。</p>
      ${needsCard()}
      <section class="card"><h3>周末大采购</h3>${group(main) || '<div class="empty">无</div>'}</section>
      <section class="card"><h3>周三补鲜 <small>易坏的菜，周四以后才用，建议周三再买</small></h3>${group(mid) || '<div class="empty">无</div>'}</section>
      <section class="card"><h3>常备调料 <small>检查家里够不够</small></h3>${staples.map((it) => row(it, true)).join('') || '<div class="empty">无</div>'}</section>`;
  }
  function viewLogs() {
    const types = { all: '全部', 'plan.change': '改计划', 'plan.revert': '撤回', people: '改人数', actual: '补录实际', need: '缺货提醒', settings: '设置' };
    const logs = S.logs.filter((l) => logFilter === 'all' || l.type === logFilter);
    const names = (arr) => (arr || []).map((it) => esc(itemName(it))).join('、') || '（空）';
    return `<div class="seg wrap">${Object.entries(types).map(([k, v]) => `<button class="${logFilter === k ? 'on' : ''}" data-act="lf" data-d="${k}">${v}</button>`).join('')}</div>
      ${logs.length ? logs.map((l) => `<section class="card log">
        <div class="day-h"><b>${esc(types[l.type] || l.type)}</b>${l.source === 'suggestion' ? chip('重复提醒触发', 'warn') : ''}${l.source === 'settings' ? chip('按设置自动换', 'warn') : ''}<span class="sp"></span><small>${new Date(l.at).toLocaleString('zh-CN')}</small></div>
        ${l.type === 'settings' || l.type === 'need' ? `<div>${esc(l.summary)}</div>` : l.type === 'people' ? `<div>${short(l.date)} ${WEEK[weekday(l.date)]} ${MEAL_NAME[l.meal]}</div><div class="diff"><span class="old">改前：${l.before} 人</span><span class="new">改后：${l.after} 人${l.toDefault ? '（恢复默认）' : ''}</span></div>` : `<div>${short(l.date)} ${WEEK[weekday(l.date)]} ${MEAL_NAME[l.meal] || ''}</div>
        <div class="diff"><span class="old">${l.type === 'actual' ? (l.beforeIsActual ? '原记录' : '原计划') : '改前'}：${names(l.before)}</span><span class="new">${l.type === 'actual' ? '实际' : '改后'}：${names(l.after)}</span></div>`}
        ${l.note ? `<div class="note">备注：${esc(l.note)}</div>` : ''}
        ${l.listDiff && l.listDiff.length ? `<details><summary>采购清单变化（${l.listDiff.length}）</summary><pre>${esc(l.listDiff.join('\n'))}</pre></details>` : ''}
        ${l.type === 'actual' ? '<div class="hint">过去的记录只用于分析和提醒，不改采购清单</div>' : ''}
      </section>`).join('') : '<div class="empty card">还没有操作记录</div>'}`;
  }
  function viewMe() {
    const st = S.settings;
    // 分析：近 30 天（到昨天为止）
    const eaten = recentEaten(TODAY, 30);
    const cnt = {}; const prot = {};
    for (const e of eaten) { cnt[e.name] = (cnt[e.name] || 0) + 1; if (e.protein) prot[e.protein] = (prot[e.protein] || 0) + 1; }
    const top = Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 5);
    const ing = new Set();
    for (const e of recentEaten(TODAY, 7)) { const d = e.id && DISH.get(e.id); if (d) d.ingredients.map(normName).filter((n) => n && !isStaple(n) && !R.ignoreIngredients.includes(n)).forEach((n) => ing.add(n)); }
    const offPlan = Object.values(S.actuals).reduce((a, m) => a + Object.keys(m).length, 0);
    const days = new Set(eaten.map((e) => e.date)).size;
    return `<section class="card"><h3>近 30 天分析 <small>（有 ${days} 天的数据）</small></h3>
        <div class="kv"><span>近 7 天食材种类</span><b class="${ing.size >= R.weeklyVarietyTarget ? 'good' : 'bad'}">${ing.size} 种</b><small>膳食指南建议每周 25 种以上（不含油盐调料）</small></div>
        <div class="kv"><span>没按计划吃（补录）</span><b>${offPlan} 餐</b></div>
        <div class="grp">吃得最多</div>${top.map(([n, c]) => `<div class="kv"><span>${esc(n)}</span><b>${c} 次</b></div>`).join('') || '<div class="empty">暂无</div>'}
        <div class="grp">主要蛋白质来源</div><div class="bars">${Object.entries(prot).sort((a, b) => b[1] - a[1]).map(([n, c]) => `<div><span>${esc(n)}</span><i style="width:${Math.min(100, c * 8)}%"></i><b>${c}</b></div>`).join('')}</div>
      </section>
      <section class="card"><h3>缺货提醒通知</h3>
        <p class="hint">在采购页标记“缺了”的东西，买到前：首页一直有提醒横幅、“采购”上有数字角标；开启通知后，页面开着时每 ${R.needRemindHours} 小时弹一次系统通知。<br>原型限制：关掉页面就收不到通知，正式版用 App 推送。</p>
        <div class="row">${!canNotify() ? '<span class="chip">这个浏览器不支持通知</span>' : Notification.permission === 'granted' ? `<span class="chip ok">已开启</span><button class="btn sm ghost" data-act="needTestNotify">发一条试试</button>` : Notification.permission === 'denied' ? '<span class="chip warn">通知被浏览器拦截了：到地址栏左侧的网站设置里允许通知</span>' : '<button class="btn sm" data-act="needEnableNotify">开启系统通知</button>'}</div>
      </section>
      <section class="card"><h3>设置</h3>
        <div class="f">每餐默认人数 <small>（某一天某一餐人数不同时，点菜单上那一餐的“N 人”单独改）</small>
          <div class="row">${MEALS.map(([m, n]) => `<label class="ck">${n} <input type="number" min="1" max="20" id="s-people-${m}" value="${st.people[m]}" style="width:60px"></label>`).join('')}</div></div>
        <label class="f">口味地区 <select id="s-region"><option value="north" ${st.region === 'north' ? 'selected' : ''}>北方</option><option value="south" ${st.region === 'south' ? 'selected' : ''}>南方</option></select></label>
        <div class="f">在家吃 ${MEALS.map(([m, n]) => `<label class="ck"><input type="checkbox" id="s-meal-${m}" ${st.meals[m] ? 'checked' : ''}>${n}</label>`).join('')}</div>
        <div class="f">不吃的类别 <small>（自动排菜不排；自己改菜时仍可以选）</small>
          ${Object.entries(R.dishGroups).map(([g, def]) => `<div><label class="ck"><input type="checkbox" id="s-grp-${g}" ${st.excludeGroups.includes(g) ? 'checked' : ''}>${esc(def.label)}</label><details style="display:inline"><summary class="hint">${GROUP[g].size} 道</summary><small>${[...GROUP[g]].map((id) => esc(DISH.get(id).name)).join('、')}</small></details></div>`).join('')}</div>
        <label class="f">忌口（逗号分隔）<input id="s-avoid" value="${esc(st.avoid.join('，'))}" placeholder="如：香菜，羊肉"></label>
        <label class="f">同一道菜间隔（天）<input type="number" min="3" max="30" id="s-cool" value="${st.cooldownDays}"></label>
        <label class="f">工作日菜的最高难度（1-5 星）<input type="number" min="1" max="5" id="s-diff" value="${st.maxWeekdayDifficulty}"><small>难度就是菜名旁的★，来自 HowToCook 原文。工作日（含调休上班）尽量不排超过这个星级的菜，周末和放假不受限制。</small></label>
        <div class="row"><button class="btn" data-act="saveSettings">保存设置</button><button class="btn ghost" data-act="regen">按新设置重排明天起没手动改过的餐</button></div>
      </section>
      <section class="card"><h3>演示</h3>
        <p class="hint">模拟“今晚临时参加家庭聚会，吃了明天晚餐里的那道荤菜”，看重复提醒。</p>
        <div class="row"><button class="btn ghost" data-act="demoRepeat">制造一个重复场景</button><button class="btn ghost danger" data-act="reset">清空原型数据</button></div>
      </section>
      <section class="card"><h3>数据来源</h3>
        <div class="src">菜谱：<a href="${esc(DB.meta.source)}" target="_blank" rel="noopener">HowToCook</a>（${esc(DB.meta.license)}，${DB.meta.count} 道，固定 commit <code>${esc(DB.meta.commit.slice(0, 7))}</code>，导入于 ${esc(DB.meta.importedAt.slice(0, 10))}）。每道菜的做法都是原文，详情页可跳到原文。</div>
        <div class="src">节气、农历节日、法定假日：<a href="https://github.com/6tail/lunar-javascript" target="_blank" rel="noopener">lunar-javascript</a>（MIT）。</div>
        <div class="src">每周食材种类目标：《中国居民膳食指南（2022）》“食物多样”核心推荐。</div>
        <div class="src">季节偏好、节日习俗、采购归类为原型规则（<code>prototype/rules.js</code>），正式版补充出处。</div>
      </section>`;
  }

  function render() {
    const views = { today: viewToday, week: viewWeek, list: viewList, logs: viewLogs, me: viewMe };
    const titles = { today: `${short(TODAY)} ${WEEK[weekday(TODAY)]}`, week: '一周菜单', list: '采购清单', logs: '操作记录', me: '我的' };
    $('#title').textContent = titles[tab];
    $('#main').innerHTML = views[tab]();
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    // 未买的缺货：采购标签角标 + 网页标题前缀（标签页在后台也看得到）
    const n = openNeeds().length;
    $('#tabs [data-tab="list"]').innerHTML = `采购${n ? `<i class="badge">${n}</i>` : ''}`;
    document.title = `${n ? `(${n}) 缺货未买 · ` : ''}LazyMenu 懒人食谱 · 原型`;
  }

  // ---------- 详情 / 做菜模式 ----------
  const inline = (t) => esc(t).replace(/`([^`]+)`/g, '<b class="hl">$1</b>');
  function openDetail(id, s, meal) {
    const d = DISH.get(id); if (!d) return;
    const people = s && meal && planOf(s, meal) ? peopleOf(s, meal) : defaultPeople('dinner');
    const p = s && meal ? planOf(s, meal) : null;
    const why = p && p.why && p.why[id] && !p.manual ? p.why[id] : null;
    const scaled = d.amounts.map((a) => {
      if (a.qty == null) return `<li>${inline(a.raw)}</li>`;
      const f = scaleFactor(d, a, people);
      const q = (v) => Math.round(v * f * 10) / 10;
      const qtxt = a.qtyMax !== a.qty ? `${q(a.qty)}-${q(a.qtyMax)}` : `${q(a.qty)}`;
      return `<li><b>${esc(a.name)}</b> ${f !== 1 ? `${qtxt}${esc(a.unit || '')} <small>（${people} 人份折算）</small>` : ''}<div class="raw">原文：${inline(a.raw)}</div></li>`;
    }).join('');
    let group = null;
    const steps = d.steps.map((st, i) => {
      let g = '';
      if (st.group && st.group !== group) { group = st.group; g = `<li class="sg">${esc(group)}</li>`; }
      return `${g}<li><span class="n">${i + 1}</span><div>${inline(st.text)}${st.tips.length ? `<ul class="tips">${st.tips.map((t) => `<li>${inline(t)}</li>`).join('')}</ul>` : ''}</div></li>`;
    }).join('');
    $('#sheet').innerHTML = `<div class="sheet-h"><button class="link" data-act="close">‹ 返回</button><b>${esc(d.name)}</b><span class="sp"></span><button class="btn sm" data-act="cook" data-id="${esc(id)}">开始做菜</button></div>
      <div class="sheet-b">
        ${d.images.length ? `<div class="imgs">${d.images.slice(0, 3).map((u) => `<img loading="lazy" src="${esc(u)}" alt="">`).join('')}</div>` : ''}
        <div class="row">${chip(d.category)}${d.difficulty ? chip('难度 ' + stars(d.difficulty)) : ''}${d.kcal ? chip(`约 ${d.kcal} 大卡`) : ''}${d.protein ? chip(d.protein) : ''}</div>
        ${why ? `<div class="banner info">为什么排这道：${esc(why.join('；'))}</div>` : ''}
        <p>${inline(d.description)}</p>
        <h3>原料</h3><div class="row wrap">${d.ingredients.map((n) => chip(n, 'muted')).join('')}</div>
        <h3>用量 <small>${d.portionPeople ? `原文一份够 ${d.portionPeople.join('-')} 人` : `原文没写份量，按 ${R.defaultPortionPeople} 人份估算`}</small></h3><ul class="amts">${scaled || `<li>${inline(d.calcText) || '见原文'}</li>`}</ul>
        <h3>步骤</h3><ol class="steps">${steps}</ol>
        ${d.extra ? `<h3>附加</h3><div class="extra">${inline(d.extra).replace(/\n/g, '<br>')}</div>` : ''}
        <div class="src">来源：HowToCook 原文 · <a href="${esc(d.source.url)}" target="_blank" rel="noopener">查看原文</a> · ${esc(d.source.license)} · commit ${esc(d.source.commit.slice(0, 7))}</div>
      </div>`;
    $('#sheet').classList.add('open');
  }
  let cook = null;
  function renderCook() {
    const d = DISH.get(cook.id); const st = d.steps[cook.i];
    $('#cook').innerHTML = `<div class="cook-h"><button class="link" data-act="cookClose">✕ 退出</button><b>${esc(d.name)}</b><span class="sp"></span><span>${cook.i + 1} / ${d.steps.length}</span></div>
      <div class="cook-b">${st.group ? `<div class="sg">${esc(st.group)}</div>` : ''}<div class="cook-t">${inline(st.text)}</div>${st.tips.length ? `<ul class="tips">${st.tips.map((t) => `<li>${inline(t)}</li>`).join('')}</ul>` : ''}</div>
      <div class="cook-f"><button class="btn ghost" data-act="cookPrev" ${cook.i === 0 ? 'disabled' : ''}>上一步</button><button class="btn" data-act="cookNext">${cook.i === d.steps.length - 1 ? '完成' : '下一步'}</button></div>`;
  }

  // ---------- 选菜面板 ----------
  let picker = null;
  function openPicker(opts) {
    const recent = new Map();
    for (const r of recentEaten(addDays(TODAY, 1), 30)) if (r.id && !recent.has(r.id)) recent.set(r.id, r.date);
    picker = { q: '', cat: opts.cat || '全部', sel: opts.preselect ? opts.preselect.slice() : [], custom: [], recent, ...opts };
    renderPicker();
    $('#picker').classList.add('open');
  }
  function renderPicker() {
    const cats = ['全部', '荤菜', '水产', '素菜', '汤粥', '主食', '早餐', '半成品', '甜品', '饮品'];
    const q = picker.q.trim();
    const list = DB.dishes.filter((d) => (picker.cat === '全部' || d.category === picker.cat) && (!q || d.name.includes(q) || d.ingredients.some((x) => x.includes(q)))).slice(0, 80);
    const selNames = picker.sel.map((id) => DISH.get(id)?.name).concat(picker.custom.map((c) => c + '（自填）'));
    $('#picker').innerHTML = `<div class="sheet-h"><button class="link" data-act="pkClose">取消</button><b>${esc(picker.title)}</b><span class="sp"></span><button class="btn sm" data-act="pkOk" ${selNames.length || picker.allowEmpty ? '' : 'disabled'}>确定</button></div>
      <div class="sheet-b">
        <input class="search" id="pk-q" placeholder="搜菜名或食材，如：土豆" value="${esc(picker.q)}">
        <div class="seg wrap">${cats.map((c) => `<button class="${picker.cat === c ? 'on' : ''}" data-act="pkCat" data-d="${c}">${c}</button>`).join('')}</div>
        <div class="picked">已选：${selNames.length ? selNames.map((n) => chip(n, 'ok')).join('') : '<small>点下面的菜选择，可多选</small>'}</div>
        <div class="pk-list">${list.map((d) => {
          const r = picker.recent.get(d.id);
          const ago = r ? daysBetween(r, TODAY) : null;
          return `<button class="pk ${picker.sel.includes(d.id) ? 'on' : ''}" data-act="pkSel" data-id="${esc(d.id)}"><span>${esc(d.name)}</span><small>${esc(d.category)} ${stars(d.difficulty)}</small>${r ? `<em>${ago <= 0 ? (r === TODAY ? '今天吃过' : '已排在明天') : ago + '天前吃过'}</em>` : ''}${excludedGroupOf(d) ? `<em>不吃的类别</em>` : ''}</button>`;
        }).join('') || '<div class="empty">没找到</div>'}</div>
        ${picker.allowCustom ? `<div class="custom"><input id="pk-custom" placeholder="菜谱里没有？自己填菜名（如：外面吃的火锅）"><button class="btn sm ghost" data-act="pkAddCustom">添加</button></div>` : ''}
        <label class="f">备注 <textarea id="pk-note" rows="2" placeholder="${esc(picker.notePh || '可选')}">${esc(picker.note || '')}</textarea></label>
      </div>`;
    const inp = $('#pk-q');
    inp.oninput = () => { picker.q = inp.value; const pos = inp.selectionStart; renderPicker(); const n = $('#pk-q'); n.focus(); n.setSelectionRange(pos, pos); };
    const note = $('#pk-note'); note.oninput = () => { picker.note = note.value; };
  }

  // ---------- 提示 ----------
  let toastTimer;
  function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 3500); }

  // ---------- 事件 ----------
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act], [data-tab]');
    if (!b) return;
    if (b.dataset.tab) { tab = b.dataset.tab; render(); window.scrollTo(0, 0); return; }
    const { act, id, date, meal, key, d, name } = b.dataset;
    switch (act) {
      case 'open': openDetail(id, date, meal); break;
      case 'close': $('#sheet').classList.remove('open'); break;
      case 'cook': cook = { id, i: 0 }; renderCook(); $('#cook').classList.add('open'); break;
      case 'cookPrev': cook.i = Math.max(0, cook.i - 1); renderCook(); break;
      case 'cookNext': { const n = DISH.get(cook.id).steps.length; if (cook.i >= n - 1) { $('#cook').classList.remove('open'); toast('做完啦'); } else { cook.i++; renderCook(); } break; }
      case 'cookClose': $('#cook').classList.remove('open'); break;
      case 'swap': {
        const cur = effective(date, meal); const dd = DISH.get(id);
        openPicker({ title: `换掉「${dd.name}」`, cat: dd.category, notePh: '为什么换（可选）', onOk: (sel, custom, note) => {
          if (!sel.length) return;
          const next = cur.flatMap((x) => (x === id ? sel : [x]));
          setManual(date, meal, [...new Set(next)], note, 'manual');
        } });
        break;
      }
      case 'edit': {
        const p = planOf(date, meal);
        if (!p) break;
        openPicker({ title: `改 ${short(date)}${MEAL_NAME[meal]} 的计划`, preselect: effective(date, meal), allowEmpty: true, notePh: '为什么改（可选）', onOk: (sel, custom, note) => setManual(date, meal, sel, note, 'manual') });
        break;
      }
      case 'actual': {
        const a = actualOf(date, meal);
        openPicker({ title: `${short(date)}${MEAL_NAME[meal]}实际吃了什么`, allowCustom: true, preselect: a ? a.dishes.filter((x) => x.id).map((x) => x.id) : [], note: a ? a.note : '', notePh: '如：临时参加家庭聚会', onOk: (sel, custom, note) => setActual(date, meal, sel.map((x) => ({ id: x })).concat(custom.map((c) => ({ custom: c }))), note) });
        if (a) picker.custom = a.dishes.filter((x) => x.custom).map((x) => x.custom), renderPicker();
        break;
      }
      case 'people': {
        const p = planOf(date, meal); if (!p) break;
        const cur = peopleOf(date, meal);
        const v = prompt(`${short(date)}${MEAL_NAME[meal]}几个人吃？（默认 ${defaultPeople(meal)} 人；清空恢复默认）`, String(cur));
        if (v === null) break;
        const n = v.trim() === '' ? defaultPeople(meal) : Math.round(Number(v));
        if (!(n >= 1 && n <= 20)) { toast('人数要在 1-20 之间'); break; }
        if (n === cur) break;
        const mon = mondayOf(date);
        const listBefore = buildList(mon);
        p.people = n === defaultPeople(meal) ? null : n;
        const listDiff = diffLists(listBefore, buildList(mon));
        log({ type: 'people', date, meal, before: cur, after: n, toDefault: !p.people, listDiff, listWeek: mon });
        save();
        toast(listDiff.length ? `已改为 ${n} 人，采购清单变化：\n${listDiff.slice(0, 6).join('\n')}${listDiff.length > 6 ? '\n…' : ''}` : `已改为 ${n} 人`);
        render(); break;
      }
      case 'revert': setManual(date, meal, planOf(date, meal).auto.slice(), '恢复自动安排', 'manual'); render(); break;
      case 'needAdd': addNeed(name); render(); break;
      case 'needAddInput': { const inp = $('#need-input'); const v = inp.value.trim(); if (v) { v.split(/[,，、\s]+/).filter(Boolean).forEach(addNeed); render(); } break; }
      case 'needBought': setNeedBought(id, true); render(); break;
      case 'needAgain': setNeedBought(id, false); render(); break;
      case 'needDel': if (confirm('删除这条？（标错了才删；买到了请点“已购买”）')) { removeNeed(id); render(); } break;
      case 'goNeeds': tab = 'list'; render(); window.scrollTo(0, 0); break;
      case 'needEnableNotify': Notification.requestPermission().then((p) => { if (p === 'granted') checkNeedNotify(true); render(); }); break;
      case 'needTestNotify': if (openNeeds().length) checkNeedNotify(true); else new Notification('LazyMenu 通知测试', { body: '通知已开启，有缺货没买时会这样提醒' }); break;
      case 'pkClose': $('#picker').classList.remove('open'); break;
      case 'pkCat': picker.cat = d; renderPicker(); break;
      case 'pkSel': { const i = picker.sel.indexOf(id); if (i >= 0) picker.sel.splice(i, 1); else picker.sel.push(id); renderPicker(); break; }
      case 'pkAddCustom': { const v = $('#pk-custom').value.trim(); if (v) { picker.custom.push(v); renderPicker(); } break; }
      case 'pkOk': { const pk = picker; $('#picker').classList.remove('open'); pk.onOk(pk.sel, pk.custom, (pk.note || '').trim()); render(); break; }
      case 'alertSwap': { const al = repeatAlerts().find((x) => x.key === key); if (al) autoReplace(al.date, al.meal, al.id, `与 ${short(al.ateDate)}${MEAL_NAME[al.ateMeal]}实际吃的「${al.ateName}」重复，按提醒更换`); render(); break; }
      case 'alertKeep': S.dismissed[key] = nowIso(); save(); render(); break;
      case 'goList': tab = 'list'; listWeek = addDays(mondayOf(TODAY), 7); render(); break;
      case 'wk': weekStart = addDays(weekStart, Number(d)); render(); break;
      case 'lw': listWeek = d; render(); break;
      case 'lf': logFilter = d; render(); break;
      case 'buy': { const w = (S.purchased[listWeek] = S.purchased[listWeek] || {}); if (b.checked) w[key] = true; else delete w[key]; save(); render(); break; }
      case 'saveSettings': {
        const before = JSON.stringify(S.settings);
        const st = S.settings;
        st.people = Object.fromEntries(MEALS.map(([m]) => [m, Math.min(20, Math.max(1, Math.round(Number($(`#s-people-${m}`).value)) || 1))]));
        st.region = $('#s-region').value;
        st.excludeGroups = Object.keys(R.dishGroups).filter((g) => $(`#s-grp-${g}`).checked);
        for (const [m] of MEALS) st.meals[m] = $(`#s-meal-${m}`).checked;
        st.avoid = $('#s-avoid').value.split(/[,，、\s]+/).map((x) => x.trim()).filter(Boolean);
        st.cooldownDays = Math.min(30, Math.max(3, Number($('#s-cool').value) || 10));
        st.maxWeekdayDifficulty = Math.min(5, Math.max(1, Number($('#s-diff').value) || 3));
        if (before !== JSON.stringify(st)) { log({ type: 'settings', summary: `人数 早${st.people.breakfast}/中${st.people.lunch}/晚${st.people.dinner}，${st.region === 'north' ? '北方' : '南方'}，餐次 ${MEALS.filter(([m]) => st.meals[m]).map(([, n]) => n).join('/')}，不吃 ${st.excludeGroups.map((g) => R.dishGroups[g].label).join('、') || '无'}，忌口 ${st.avoid.join('、') || '无'}，间隔 ${st.cooldownDays} 天，工作日难度≤${st.maxWeekdayDifficulty}` }); const n = applyExclusions(); save(); toast(n ? `已保存。${n} 餐里有现在不吃的菜，已自动换掉（见记录）` : '已保存。已排好的菜不变，新生成的日子按新设置'); }
        render(); break;
      }
      case 'regen': {
        let n = 0;
        for (let s = addDays(TODAY, 1); S.plans[s]; s = addDays(s, 1)) {
          if (MEALS.some(([m]) => planOf(s, m) && planOf(s, m).manual)) continue;
          const old = S.plans[s]; delete S.plans[s]; generateDay(s);
          log({ type: 'plan.change', date: s, meal: '', before: MEALS.flatMap(([m]) => (old[m] ? old[m].auto : [])).map((id) => ({ id })), after: MEALS.flatMap(([m]) => effective(s, m)).map((id) => ({ id })), note: '按新设置重排（整天）', source: 'regen' });
          n++;
        }
        save(); toast(`重排了 ${n} 天`); render(); break;
      }
      case 'demoRepeat': {
        const tmr = addDays(TODAY, 1);
        const target = effective(tmr, 'dinner').find((x) => roleOf(DISH.get(x)) === 'meat') || effective(tmr, 'dinner')[0];
        if (!target) { toast('明天晚餐没有菜'); break; }
        setActual(TODAY, 'dinner', [{ id: target }], '演示：临时参加家庭聚会');
        tab = 'today'; render(); break;
      }
      case 'reset': if (confirm('清空原型里所有计划、记录和设置？')) { localStorage.removeItem(KEY); location.reload(); } break;
      default:
    }
  });

  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'need-input') $('[data-act="needAddInput"]').click(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { render(); checkNeedNotify(); } });
  setInterval(() => checkNeedNotify(), 10 * 60e3);

  ensurePlans();
  render();
  checkNeedNotify();
})();
