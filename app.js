'use strict';
const APP_VERSION = '5';

/* ---------- 작은 도구들 ---------- */
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const round = (n, d = 0) => { const m = 10 ** d; return Math.round((+n || 0) * m) / m; };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2));

function toast(msg, ms = 2400) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}

/* ---------- 설정 ---------- */
const SKEY = 'calorie-note-settings';
const DEFAULTS = { apiKey: '', model: 'gemini-flash-latest', target: 1800, protein: 120 };
let settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SKEY) || '{}') };
const saveSettings = () => localStorage.setItem(SKEY, JSON.stringify(settings));

/* ---------- 날짜 ---------- */
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseYmd = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseYmd(s); d.setDate(d.getDate() + n); return ymd(d); };
const WD = '일월화수목금토';
const fmtDate = (s) => { const d = parseYmd(s); return `${d.getMonth() + 1}월 ${d.getDate()}일 (${WD[d.getDay()]})`; };
const today = () => ymd(new Date());
const MEALS = ['아침', '점심', '저녁', '간식'];
function mealByTime() {
  const h = new Date().getHours();
  if (h >= 5 && h < 10) return '아침';
  if (h >= 11 && h < 14) return '점심';
  if (h >= 17 && h < 21) return '저녁';
  return '간식';
}

/* ---------- 저장소 (IndexedDB) ---------- */
let _db;
function db() {
  if (!_db) {
    _db = new Promise((res, rej) => {
      const r = indexedDB.open('calorie-note', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('entries', { keyPath: 'id' }).createIndex('date', 'date');
        d.createObjectStore('favs', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return _db;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => res(out instanceof IDBRequest ? out.result : out);
    t.onerror = () => rej(t.error);
  });
}
const dbAll = (st) => tx(st, 'readonly', (s) => s.getAll());
const dbByDate = (date) => tx('entries', 'readonly', (s) => s.index('date').getAll(date));
const dbRange = (a, b) => tx('entries', 'readonly', (s) => s.index('date').getAll(IDBKeyRange.bound(a, b)));
const dbPut = (st, o) => tx(st, 'readwrite', (s) => s.put(o));
const dbDel = (st, id) => tx(st, 'readwrite', (s) => s.delete(id));
const dbClear = (st) => tx(st, 'readwrite', (s) => s.clear());

/* ---------- 음식 항목 ---------- */
function mkItem(name, g, kcal, c, p, f, note) {
  g = +g || 0;
  const v = { kcal: +kcal || 0, c: +c || 0, p: +p || 0, f: +f || 0 };
  return { name: name || '', g, ...v, note: note || '', base: { g, ...v } };
}
function scaleItem(it, g) {
  it.g = g;
  const b = it.base;
  if (b && b.g > 0) {
    const k = g / b.g;
    it.kcal = b.kcal * k; it.c = b.c * k; it.p = b.p * k; it.f = b.f * k;
  }
}
function setItemKcal(it, kcal) {
  const old = it.kcal || 0;
  const k = old > 0 ? kcal / old : 1;
  it.kcal = kcal;
  if (old > 0) { it.c *= k; it.p *= k; it.f *= k; }
  it.base = { g: it.g, kcal: it.kcal, c: it.c, p: it.p, f: it.f };
}
function fromFood(row, g) {
  const [name, kcal, c, p, f, serving] = row;
  g = g ?? serving;
  const k = g / 100;
  return mkItem(name, g, kcal * k, c * k, p * k, f * k);
}
const totals = (items) => items.reduce((t, it) => ({ kcal: t.kcal + (+it.kcal || 0), c: t.c + (+it.c || 0), p: t.p + (+it.p || 0), f: t.f + (+it.f || 0) }), { kcal: 0, c: 0, p: 0, f: 0 });

/* ---------- 상태 ---------- */
let viewDate = today();
let draft = null;        // 편집 중인 식사
let photoForAI = null;   // AI로 보낼 base64 (jpeg)
let addMode = 'photo';

function newDraft() {
  return { id: null, date: viewDate, meal: mealByTime(), title: '', items: [], thumb: null, ai: null, source: null, time: null };
}

/* ---------- 화면 전환 ---------- */
function show(view) {
  document.querySelectorAll('.view').forEach((v) => (v.hidden = v.id !== 'view-' + view));
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
  window.scrollTo(0, 0);
  if (view === 'today') renderToday();
  if (view === 'add') renderAdd();
  if (view === 'settings') renderSettings();
}

/* ---------- 오늘 화면 ---------- */
async function renderToday() {
  const entries = (await dbByDate(viewDate)).sort((a, b) => (a.time || 0) - (b.time || 0));
  const all = entries.flatMap((e) => e.items);
  const t = totals(all);
  const target = +settings.target || 0;
  const left = target - t.kcal;
  const ratio = target ? Math.min(t.kcal / target, 1) : 0;
  const over = target && t.kcal > target;
  const R = 54, C = 2 * Math.PI * R;

  $('#date-label').textContent = viewDate === today() ? `오늘 · ${fmtDate(viewDate)}` : fmtDate(viewDate);
  $('#next-day').disabled = viewDate >= today();

  const macroKcal = t.c * 4 + t.p * 4 + t.f * 9 || 1;
  const macro = (label, g, cls, goal) => `
    <div class="macro ${cls}">
      <div class="macro-top"><span>${label}</span><b>${round(g)}g${goal ? `<small> / ${goal}g</small>` : ''}</b></div>
      <div class="bar"><i style="width:${goal ? Math.min(g / goal * 100, 100) : Math.round((cls === 'fat' ? g * 9 : g * 4) / macroKcal * 100)}%"></i></div>
    </div>`;

  $('#summary').innerHTML = `
    <div class="ring-wrap">
      <svg viewBox="0 0 128 128" class="ring ${over ? 'over' : ''}">
        <circle cx="64" cy="64" r="${R}" class="ring-bg"/>
        <circle cx="64" cy="64" r="${R}" class="ring-fg" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - ratio)}"/>
      </svg>
      <div class="ring-text">
        <b>${round(t.kcal).toLocaleString()}</b>
        <span>/ ${target.toLocaleString()} kcal</span>
      </div>
    </div>
    <div class="left ${over ? 'over' : ''}">${over ? `목표보다 <b>${round(-left).toLocaleString()} kcal</b> 더 먹었어요` : `<b>${round(left).toLocaleString()} kcal</b> 더 먹을 수 있어요`}</div>
    <div class="macros">
      ${macro('탄수화물', t.c, 'carb')}
      ${macro('단백질', t.p, 'protein', +settings.protein || 0)}
      ${macro('지방', t.f, 'fat')}
    </div>`;

  const list = $('#meals');
  if (!entries.length) {
    list.innerHTML = `<div class="empty"><p>아직 기록이 없어요.</p><button class="primary" data-go="add">+ 첫 식사 기록하기</button></div>`;
  } else {
    list.innerHTML = MEALS.map((m) => {
      const es = entries.filter((e) => e.meal === m);
      if (!es.length) return '';
      const mk = totals(es.flatMap((e) => e.items)).kcal;
      return `<section class="meal"><h3>${m}<span>${round(mk).toLocaleString()} kcal</span></h3>
        ${es.map((e) => {
          const et = totals(e.items);
          return `<button class="entry" data-id="${e.id}">
            ${e.thumb ? `<img src="${e.thumb}" alt="">` : `<div class="noimg">🍽</div>`}
            <div class="entry-body"><b>${esc(e.title || '식사')}</b><small>${esc(e.items.map((i) => i.name).join(', '))}</small></div>
            <div class="entry-kcal">${round(et.kcal).toLocaleString()}<small>kcal</small></div>
          </button>`;
        }).join('')}</section>`;
    }).join('');
  }
  renderReco(entries, t);
  renderWeek();
}

/* ---------- 저녁 추천 ---------- */
let recoCache = {};   // 날짜별 추천 결과
let recoPref = '';    // 먹고 싶은 것 / 있는 재료

// 저녁에 먹으면 좋은 칼로리 범위
function dinnerPlan(t) {
  const target = +settings.target || DEFAULTS.target;
  const left = target - t.kcal;
  const proteinLeft = Math.max((+settings.protein || 0) - t.p, 0);
  let aim, state;
  if (left <= 0) { aim = 300; state = 'over'; }
  else if (left < 300) { aim = Math.max(left, 200); state = 'tight'; }
  else if (left > 900) { aim = 800; state = 'plenty'; }
  else { aim = left; state = 'ok'; }
  return { target, left, aim: Math.round(aim), proteinLeft: Math.round(proteinLeft), state };
}

function recoStatusText(plan) {
  const L = round(Math.abs(plan.left)).toLocaleString();
  const P = plan.proteinLeft ? ` 단백질은 <b>${plan.proteinLeft}g</b> 더 필요해요.` : '';
  if (plan.state === 'over') return `목표보다 <b>${L} kcal</b> 넘었어요. 저녁은 굶지 말고 <b>300 kcal 안팎</b>으로 가볍게 먹어요.${P}`;
  if (plan.state === 'tight') return `<b>${L} kcal</b>만 남았어요. 가볍고 배부른 메뉴가 좋아요.${P}`;
  if (plan.state === 'plenty') return `아직 <b>${L} kcal</b> 남았어요. 한 번에 몰아 먹지 말고 저녁은 <b>800 kcal 정도</b>로 든든하게 먹어요.${P}`;
  return `저녁으로 <b>${L} kcal</b> 정도 먹을 수 있어요.${P}`;
}

// AI 없이 쓰는 기본 저녁 메뉴 (이름, 종류, 이유, [음식 이름, g]...)
const DINNER_SETS = [
  ['연두부 달걀흰자 샐러드', '집밥', '칼로리가 아주 낮고 단백질은 챙길 수 있어요', [['연두부', 100], ['샐러드 채소', 150], ['달걀흰자', 99]]],
  ['그릭요거트 볼', '편의점', '가볍게 먹고 싶을 때 좋아요', [['그릭요거트(무가당)', 150], ['바나나', 50], ['아몬드', 10]]],
  ['닭가슴살 샐러드', '편의점', '단백질이 많고 지방이 적어요', [['닭가슴살(익힌)', 120], ['샐러드 채소', 150], ['올리브유', 7]]],
  ['두부 달걀 한 끼', '집밥', '포만감이 좋고 탄수화물이 적어요', [['두부', 150], ['달걀(삶은)', 100], ['나물무침', 70]]],
  ['고구마 닭가슴살', '집밥', '다이어트 기본 조합이에요', [['고구마(찐)', 150], ['닭가슴살(익힌)', 100], ['방울토마토', 100]]],
  ['연어 현미밥', '집밥', '좋은 지방과 단백질을 같이 챙겨요', [['연어', 120], ['현미밥', 150], ['브로콜리(데친)', 100]]],
  ['된장찌개 잡곡밥', '외식·배달', '한식으로 든든하게 먹고 싶을 때 좋아요', [['된장찌개', 300], ['잡곡밥', 150], ['배추김치', 50]]],
  ['소고기 현미밥 정식', '집밥', '단백질과 철분을 같이 채워요', [['소고기 우둔(익힌)', 120], ['현미밥', 150], ['나물무침', 70], ['배추김치', 50]]],
];

function offlineReco(plan, t) {
  const sets = DINNER_SETS.map(([name, type, why, list]) => {
    const items = list.map(([n, g]) => fromFood(FOODS.find((r) => r[0] === n), g));
    return { name, type, why, items };
  });
  const k = (o) => totals(o.items).kcal;
  // 목표 칼로리 이하 중 가까운 것, 단백질 많은 것 우선
  let pick = sets.filter((o) => k(o) <= plan.aim + 50)
    .sort((a, b) => (Math.abs(plan.aim - k(a)) - totals(a.items).p * 3) - (Math.abs(plan.aim - k(b)) - totals(b.items).p * 3))
    .slice(0, 3);
  if (!pick.length) pick = sets.sort((a, b) => k(a) - k(b)).slice(0, 2);
  const carbHeavy = t.c * 4 > (t.kcal || 1) * 0.6;
  return {
    summary: `${carbHeavy ? '오늘은 탄수화물 비중이 높은 편이에요. 저녁은 밥 양을 줄이고 단백질 위주로 골랐어요.' : '남은 칼로리에 맞춰 단백질 위주로 골랐어요.'}`,
    options: pick,
    tip: 'AI 추천을 쓰면 먹고 싶은 메뉴나 냉장고 재료에 맞춰 추천받을 수 있어요.',
    offline: true,
  };
}

async function aiReco(plan, entries, t) {
  const eaten = entries.map((e) => `- ${e.meal}: ${e.title} (${round(totals(e.items).kcal)}kcal)`).join('\n');
  const prompt = `너는 다이어트 영양 코치야. 사용자가 오늘 먹은 것과 목표를 보고 저녁 메뉴 3가지를 추천해.
목표: 하루 ${plan.target}kcal, 단백질 ${settings.protein || 0}g
오늘 먹은 것:
${eaten}
지금까지 합계: ${round(t.kcal)}kcal, 탄수화물 ${round(t.c)}g, 단백질 ${round(t.p)}g, 지방 ${round(t.f)}g
남은 칼로리: ${round(plan.left)}kcal (음수면 이미 초과)
저녁 권장 칼로리: ${plan.aim}kcal 정도
${recoPref ? `사용자 요청: ${recoPref}` : ''}
규칙:
- 한국에서 쉽게 구하거나 만드는 메뉴로, 집밥·편의점·외식·배달을 섞어서 추천해.
- 오늘 부족한 영양소(특히 단백질)는 채우고, 많이 먹은 영양소는 줄여.
- 이미 목표를 넘었으면 가볍고 포만감 있는 메뉴로 추천해. 굶으라고 하지 마.
- 각 메뉴의 합계가 저녁 권장 칼로리를 크게 넘지 않게 해.
- 칼로리와 영양값은 식약처 식품영양성분 DB 기준으로 적어.
아래 JSON 형식으로만 답해:
{"summary":"오늘 식단 평가와 저녁 방향 한두 문장","options":[{"name":"메뉴 이름","type":"집밥|편의점|외식·배달","why":"추천 이유 한 문장","items":[{"name":"음식","grams":숫자,"kcal":숫자,"carbs":숫자,"protein":숫자,"fat":숫자}]}],"tip":"한 줄 팁"}`;
  const r = await callGemini([{ text: prompt }]);
  return {
    summary: r.summary || '',
    tip: r.tip || '',
    options: (r.options || []).slice(0, 3).map((o) => ({
      name: o.name, type: o.type, why: o.why,
      items: (o.items || []).map((i) => mkItem(i.name, i.grams, i.kcal, i.carbs, i.protein, i.fat)),
    })),
  };
}

function renderReco(entries, t) {
  const el = $('#reco');
  const show = viewDate === today() && entries.length > 0 && !entries.some((e) => e.meal === '저녁');
  el.hidden = !show;
  if (!show) return;
  const plan = dinnerPlan(t);
  const res = recoCache[viewDate];
  el.innerHTML = `
    <h3>🌙 저녁 메뉴 추천</h3>
    <p class="reco-status ${plan.state === 'over' ? 'over' : ''}">${recoStatusText(plan)}</p>
    <input id="reco-pref" value="${esc(recoPref)}" placeholder="먹고 싶은 것이나 냉장고 재료 (선택)" autocomplete="off">
    <div class="reco-btns">
      <button id="reco-ai" class="primary">${res && !res.offline ? '다시 추천받기' : 'AI로 추천받기'}</button>
      <button id="reco-quick" class="ghost">빠른 추천</button>
    </div>
    ${res ? `
      ${res.summary ? `<div class="reco-summary">${esc(res.summary)}</div>` : ''}
      ${res.options.map((o, i) => {
        const ot = totals(o.items);
        return `<div class="reco-opt">
          <div class="reco-opt-top"><b>${esc(o.name)}</b><span class="k">${round(ot.kcal).toLocaleString()} kcal</span></div>
          <div class="reco-why">${o.type ? `<span class="reco-type">${esc(o.type)}</span>` : ''}${esc(o.why || '')}</div>
          <div class="reco-items">${o.items.map((it) => `${esc(it.name)} ${round(it.g)}g`).join(' · ')}</div>
          <div class="reco-macro">탄 ${round(ot.c)}g · 단 ${round(ot.p)}g · 지 ${round(ot.f)}g</div>
          <button class="ghost" data-reco="${i}">이 메뉴로 저녁 기록하기</button>
        </div>`;
      }).join('') || '<p>추천 메뉴를 만들지 못했어요. 다시 시도해 주세요.</p>'}
      ${res.tip ? `<p class="reco-tip">💡 ${esc(res.tip)}</p>` : ''}` : ''}`;
}

async function runReco(useAI, btn) {
  const entries = await dbByDate(viewDate);
  const t = totals(entries.flatMap((e) => e.items));
  const plan = dinnerPlan(t);
  if (!useAI) { recoCache[viewDate] = offlineReco(plan, t); renderToday(); return; }
  if (!settings.apiKey) { toast('AI 추천은 설정에서 API 키를 넣어야 쓸 수 있어요. 빠른 추천을 보여드릴게요.', 4000); recoCache[viewDate] = offlineReco(plan, t); renderToday(); return; }
  await withBusy(btn, '메뉴 고르는 중…', async () => {
    try {
      recoCache[viewDate] = await aiReco(plan, entries, t);
    } catch (e) {
      recoCache[viewDate] = offlineReco(plan, t);
      throw new Error(`${e.message} 대신 빠른 추천을 보여드려요.`);
    } finally {
      renderToday();
    }
  });
}

async function renderWeek() {
  const from = addDays(viewDate, -6);
  const es = await dbRange(from, viewDate);
  const days = [...Array(7)].map((_, i) => addDays(from, i));
  const sums = days.map((d) => totals(es.filter((e) => e.date === d).flatMap((e) => e.items)).kcal);
  const target = +settings.target || 0;
  const max = Math.max(target * 1.3, ...sums, 1);
  const logged = sums.filter((s) => s > 0);
  const avg = logged.length ? logged.reduce((a, b) => a + b, 0) / logged.length : 0;
  $('#week').innerHTML = `
    <h3>최근 7일 <span>기록한 날 평균 ${round(avg).toLocaleString()} kcal</span></h3>
    <div class="week-bars">
      ${target ? `<div class="goal-line" style="bottom:${target / max * 100}%"></div>` : ''}
      ${days.map((d, i) => `<button class="wb ${d === viewDate ? 'sel' : ''} ${target && sums[i] > target ? 'over' : ''}" data-date="${d}">
          <i style="height:${sums[i] / max * 100}%"></i><span>${WD[parseYmd(d).getDay()]}</span></button>`).join('')}
    </div>`;
}

/* ---------- 추가 화면 ---------- */
function renderAdd() {
  document.querySelectorAll('.seg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === addMode));
  document.querySelectorAll('.mode').forEach((m) => (m.hidden = m.dataset.mode !== addMode));
  $('#no-key').hidden = !!settings.apiKey || addMode === 'search';
  renderFavs();
  renderEditor();
}

// 직접 입력한 것은 자동으로 즐겨찾기에 저장 (같은 입력은 하나로 합침)
const cleanItems = (items) => items.map((i) => ({ ...i, note: '', custom: undefined }));
const favId = (d) => (d.source?.type === 'recipe' ? 'recipe:' + d.source.text : uid());
async function saveFav(d) {
  const items = cleanItems(d.items);
  const fav = { id: favId(d), title: d.title || items.map((i) => i.name).join(', '), items };
  if (d.source?.type === 'recipe') {
    const { text, total, ate } = d.source;
    fav.recipe = { text, total, ate };
  }
  await dbPut('favs', fav);
}
async function autoFav(d) {
  if (d.source?.type === 'recipe' && d.items.length) await saveFav(d);
  for (const it of d.items) {
    if (it.custom && it.name.trim() && it.kcal > 0) {
      await dbPut('favs', { id: 'food:' + it.name.trim(), title: it.name.trim(), items: cleanItems([it]) });
    }
  }
}

// 자동 저장이 생기기 전에 직접 입력했던 기록을 한 번만 즐겨찾기로 옮김 (사진 기록 제외)
async function backfillFavs() {
  const FLAG = 'calorie-note-backfilled';
  if (localStorage.getItem(FLAG)) return;
  const titles = new Set((await dbAll('favs')).map((f) => f.title));
  const entries = (await dbAll('entries')).sort((a, b) => (b.time || 0) - (a.time || 0));
  for (const e of entries) {
    const builtIn = e.items.every((i) => FOODS.some((r) => r[0] === i.name));
    if (e.thumb || builtIn || titles.has(e.title)) continue;
    titles.add(e.title);
    await dbPut('favs', { id: 'entry:' + e.id, title: e.title, items: cleanItems(e.items) });
  }
  localStorage.setItem(FLAG, '1');
}

async function renderFavs() {
  const favs = await dbAll('favs');
  const el = $('#favs');
  if (!favs.length) {
    el.innerHTML = '<h4>⭐ 즐겨찾기</h4><p class="hint">아직 비어 있어요. 재료를 적고 계산하면 여기에 자동으로 저장돼요.</p>';
    return;
  }
  el.innerHTML = `<h4>⭐ 즐겨찾기 <small>눌러서 바로 불러오기</small></h4><div class="chips">${favs.map((f) => `
    <span class="chip"><button data-fav="${esc(f.id)}">${esc(f.title)} <small>${round(totals(f.items).kcal)}</small></button><button class="x" data-unfav="${esc(f.id)}" aria-label="삭제">×</button></span>`).join('')}</div>`;
}

function aiBox(ai) {
  if (!ai) return '';
  const conf = { 높음: 'hi', 중간: 'mid', 낮음: 'lo' }[ai.confidence] || 'mid';
  return `<div class="ai-box">
    <div class="ai-head">🤖 AI 추정 <span class="conf ${conf}">정확도 ${esc(ai.confidence || '중간')}</span>${ai.cooking ? `<span class="cook">${esc(ai.cooking)}</span>` : ''}</div>
    ${ai.assumptions ? `<p>${esc(ai.assumptions)}</p>` : ''}
    ${ai.questions?.length ? `<div class="qs"><b>이걸 알려주면 더 정확해져요</b><ul>${ai.questions.map((q) => `<li>${esc(q)}</li>`).join('')}</ul>
      ${draft.source ? `<textarea id="ed-answer" rows="2" placeholder="예) 기름 1큰술 썼어요, 밥은 반 공기"></textarea><button id="ed-reanalyze" class="ghost small">답변 반영해서 다시 계산</button>` : ''}</div>` : ''}
  </div>`;
}

function renderEditor() {
  const el = $('#editor');
  if (!draft || (!draft.items.length && !draft.id && !draft.ai)) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  el.innerHTML = `
    <div class="ed-head">
      ${draft.thumb ? `<img src="${draft.thumb}" class="ed-thumb" alt="">` : ''}
      <input id="ed-title" value="${esc(draft.title)}" placeholder="음식 이름 (예: 닭가슴살 샐러드)">
    </div>
    <div class="row2">
      <select id="ed-meal">${MEALS.map((m) => `<option ${m === draft.meal ? 'selected' : ''}>${m}</option>`).join('')}</select>
      <input type="date" id="ed-date" value="${draft.date}" max="${today()}">
    </div>
    ${aiBox(draft.ai)}
    <div class="items-head"><span>음식·재료</span><span>양</span><span>칼로리</span><span></span></div>
    <div class="items">${draft.items.map((it, i) => `
      <div class="item" data-i="${i}">
        <input class="it-name" value="${esc(it.name)}" aria-label="이름">
        <label class="num"><input class="it-g" type="number" inputmode="decimal" min="0" value="${round(it.g)}" aria-label="그램"><span>g</span></label>
        <label class="num"><input class="it-k" type="number" inputmode="decimal" min="0" value="${round(it.kcal)}" aria-label="칼로리"><span>kcal</span></label>
        <button class="it-del" aria-label="삭제">×</button>
        ${it.note ? `<div class="it-note">${esc(it.note)}</div>` : ''}
      </div>`).join('') || '<p class="muted center">음식을 추가해 주세요</p>'}
    </div>
    <div class="quick">
      <span>빠른 추가</span>
      <button data-quick="식용유">+ 기름 1큰술</button>
      <button data-quick="흰쌀밥">+ 밥 1공기</button>
      <button data-quick="달걀(삶은)">+ 달걀 1개</button>
      <button data-goto-search>+ 검색해서 추가</button>
    </div>
    <div class="ed-total" id="ed-total"></div>
    <div class="ed-actions">
      ${draft.id ? '<button id="ed-delete" class="danger">삭제</button>' : '<button id="ed-cancel" class="ghost">취소</button>'}
      <button id="ed-fav" class="ghost">☆ 즐겨찾기</button>
      <button id="ed-save" class="primary">${draft.id ? '수정 저장' : '기록 저장'}</button>
    </div>`;
  updateEditorTotal();
}

function updateEditorTotal() {
  const t = totals(draft.items);
  const el = $('#ed-total');
  if (el) el.innerHTML = `<b>${round(t.kcal).toLocaleString()}</b> kcal <span>탄 ${round(t.c)}g · 단 ${round(t.p)}g · 지 ${round(t.f)}g</span>`;
}

/* ---------- 사진 처리 ---------- */
async function loadImage(file) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  try { await img.decode(); } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  return img;
}
function resize(img, max, q) {
  const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * s);
  c.height = Math.round(img.naturalHeight * s);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', q);
}
async function onPhoto(file) {
  if (!file) return;
  try {
    const img = await loadImage(file);
    photoForAI = resize(img, 1024, 0.85);
    const thumb = resize(img, 240, 0.7);
    $('#photo-preview').innerHTML = `<img src="${photoForAI}" alt="촬영한 음식">`;
    $('#photo-preview').hidden = false;
    $('#btn-analyze').disabled = false;
    draft = newDraft();
    draft.thumb = thumb;
    renderEditor();
  } catch (e) {
    toast('사진을 불러오지 못했어요');
  }
}

/* ---------- Gemini AI ---------- */
const PROMPT_BASE = `너는 한국 음식 영양 전문가야. 다이어트 중인 사용자의 칼로리 기록을 돕고 있어.
아래 JSON 형식으로만 답해. 다른 말은 쓰지 마.
{"title":"음식 이름 요약","items":[{"name":"음식 또는 재료","grams":숫자,"kcal":숫자,"carbs":숫자,"protein":숫자,"fat":숫자,"note":"추정 근거 짧게"}],"cooking":"조리법","assumptions":"가정한 내용 한두 문장","confidence":"높음|중간|낮음","questions":["정확도를 높이는 질문, 최대 3개"]}
규칙:
- 칼로리와 탄수화물·단백질·지방(g)은 식약처 식품영양성분 DB 기준 값을 우선 사용해.
- grams는 사용자가 실제로 먹는 양 기준이야.
- 눈에 잘 안 보이는 기름, 소스, 드레싱, 설탕도 따로 항목으로 넣어. 튀김·볶음·부침은 흡수된 기름을 꼭 포함해.
- 사용자가 알려준 정보가 있으면 그것을 가장 우선해서 반영해.
- 이미 충분히 정확하면 questions는 빈 배열로 둬.
- 음식이 아니면 items를 빈 배열로 두고 assumptions에 이유를 적어.`;

function friendlyError(status, msg) {
  const m = String(msg || '');
  if (status === 400 && /api key/i.test(m)) return 'API 키가 올바르지 않아요. 설정에서 키를 확인해 주세요.';
  if (status === 403) return 'API 키 권한이 없어요. 설정에서 키를 확인해 주세요.';
  if (status === 404) return `모델 "${settings.model}"을 찾을 수 없어요. 설정에서 "모델 목록 불러오기"로 다른 모델을 골라 주세요.`;
  if (status === 429) return '무료 사용량을 다 썼어요. 잠시 뒤나 내일 다시 해 보세요. 그동안은 "직접 검색"으로 기록할 수 있어요.';
  if (status >= 500) return 'AI 서버가 바빠요. 잠시 뒤 다시 시도해 주세요.';
  return `AI 오류 (${status}): ${m.slice(0, 120)}`;
}

function parseJSON(text) {
  let t = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) t = t.slice(a, b + 1);
  return JSON.parse(t);
}

const modelName = () => String(settings.model || DEFAULTS.model).trim().replace(/^models\//, '');

async function callGemini(parts) {
  if (!settings.apiKey) throw new Error('먼저 설정에서 Gemini API 키를 넣어 주세요.');
  if (!navigator.onLine) throw new Error('인터넷 연결이 없어요.');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName())}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(friendlyError(res.status, data?.error?.message || res.statusText));
  const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  if (!text) throw new Error('AI가 답을 주지 않았어요. 다시 시도해 주세요.');
  try { return parseJSON(text); } catch { throw new Error('AI 답을 읽지 못했어요. 다시 시도해 주세요.'); }
}

async function fetchModels() {
  if (!settings.apiKey) throw new Error('먼저 API 키를 넣어 주세요.');
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': settings.apiKey } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(friendlyError(res.status, data?.error?.message));
  const names = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent') && /gemini/.test(m.name))
    .map((m) => m.name.replace(/^models\//, ''));
  $('#model-list').innerHTML = names.map((n) => `<option value="${esc(n)}">`).join('');
  $('#model-names').innerHTML = names.filter((n) => /flash/.test(n)).slice(0, 12).map((n) => `<button class="chip-s" data-model="${esc(n)}">${esc(n)}</button>`).join('');
  return names;
}

// 사진 분석에 맞는 flash 모델 고르기: 정식 > 미리보기, 일반 > lite, 버전 높은 순
function pickModel(names) {
  const ok = names.filter((n) => /flash/.test(n) && !/(tts|image|live|audio|embed|thinking)/.test(n));
  const score = (n) => (/latest/.test(n) ? 3 : 0) + (/(preview|exp)/.test(n) ? 0 : 2) + (/lite/.test(n) ? 0 : 1);
  return ok.sort((a, b) => score(b) - score(a) || b.localeCompare(a, undefined, { numeric: true }))[0];
}

async function runAnalysis(source, extra = '') {
  let parts;
  if (source.type === 'photo') {
    const memo = [source.memo, extra].filter(Boolean).join('\n');
    parts = [
      { inline_data: { mime_type: 'image/jpeg', data: source.image.split(',')[1] } },
      { text: `${PROMPT_BASE}\n\n사진 속 음식을 분석해. 그릇·수저·손 크기를 기준으로 양을 추정해.${memo ? `\n사용자가 알려준 정보:\n${memo}` : ''}` },
    ];
  } else {
    parts = [{ text: `${PROMPT_BASE}\n\n아래 재료와 조리과정으로 만든 음식의 칼로리를 계산해.
전체 ${source.total}인분 분량이고, 사용자가 먹은 양은 ${source.ate}인분이야. items의 grams와 영양값은 사용자가 먹은 양 기준으로 나눠서 적어.
재료와 조리과정:
${source.text}${extra ? `\n추가 정보:\n${extra}` : ''}` }];
  }
  const r = await callGemini(parts);
  const items = (r.items || []).map((i) => mkItem(i.name, i.grams, i.kcal, i.carbs, i.protein, i.fat, i.note));
  if (!draft) draft = newDraft();
  if (!draft.title || draft.ai || (source.type === 'recipe' && !extra)) draft.title = r.title || draft.title;
  draft.items = items;
  draft.source = source;
  if (extra) source.memo = [source.memo, extra].filter(Boolean).join('\n');
  draft.ai = { assumptions: r.assumptions, confidence: r.confidence, questions: r.questions || [], cooking: r.cooking };
  renderEditor();
  $('#editor').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function withBusy(btn, label, fn) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.innerHTML = `<span class="spin"></span>${label}`;
  try { await fn(); } catch (e) { toast(e.message || String(e), 5000); } finally { btn.disabled = false; btn.textContent = old; }
}

/* ---------- 검색 ---------- */
function renderSearch() {
  const q = $('#food-q').value.trim();
  const el = $('#food-results');
  const rows = q ? FOODS.filter((r) => r[0].includes(q)) : FOODS.slice(0, 12);
  el.innerHTML = rows.map((r) => `
    <button class="food" data-food="${esc(r[0])}">
      <span><b>${esc(r[0])}</b><small>${r[6]} ${r[5]}g</small></span>
      <span class="fk">${round(r[1] * r[5] / 100)} kcal</span>
    </button>`).join('') + (q ? `<button class="food custom" data-custom="${esc(q)}"><span><b>"${esc(q)}" 직접 입력</b><small>칼로리를 직접 적어요</small></span><span class="fk">+</span></button>` : '');
}

/* ---------- 설정 화면 ---------- */
function renderSettings() {
  $('#set-key').value = settings.apiKey;
  $('#set-model').value = settings.model;
  $('#set-target').value = settings.target;
  $('#set-protein').value = settings.protein;
}

async function exportData() {
  const data = { app: 'calorie-note', version: 1, exported: new Date().toISOString(), settings: { ...settings, apiKey: '' }, entries: await dbAll('entries'), favs: await dbAll('favs') };
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `칼로리노트-백업-${today()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
async function importData(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'calorie-note') throw new Error();
    for (const e of data.entries || []) await dbPut('entries', e);
    for (const f of data.favs || []) await dbPut('favs', f);
    toast(`${(data.entries || []).length}개 기록을 불러왔어요`);
  } catch { toast('백업 파일이 올바르지 않아요'); }
}

/* ---------- 이벤트 ---------- */
function bind() {
  document.querySelector('.tabbar').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (!b) return;
    if (b.dataset.view === 'add' && draft?.id) draft = null;
    show(b.dataset.view);
  });
  document.body.addEventListener('click', (e) => {
    const go = e.target.closest('[data-go]');
    if (go) show(go.dataset.go);
  });

  // 오늘
  $('#prev-day').onclick = () => { viewDate = addDays(viewDate, -1); renderToday(); };
  $('#next-day').onclick = () => { if (viewDate < today()) { viewDate = addDays(viewDate, 1); renderToday(); } };
  $('#date-label').onclick = () => { viewDate = today(); renderToday(); };
  $('#meals').addEventListener('click', async (e) => {
    const b = e.target.closest('.entry');
    if (!b) return;
    const all = await dbByDate(viewDate);
    const entry = all.find((x) => x.id === b.dataset.id);
    if (!entry) return;
    draft = JSON.parse(JSON.stringify(entry));
    draft.ai = null; draft.source = null;
    addMode = 'search';
    show('add');
  });
  $('#reco').addEventListener('input', (e) => { if (e.target.id === 'reco-pref') recoPref = e.target.value; });
  $('#reco').addEventListener('click', (e) => {
    const t = e.target;
    if (t.closest('#reco-ai')) return runReco(true, t.closest('#reco-ai'));
    if (t.closest('#reco-quick')) return runReco(false);
    const pick = t.closest('[data-reco]');
    if (!pick) return;
    const opt = recoCache[viewDate]?.options[+pick.dataset.reco];
    if (!opt) return;
    draft = newDraft();
    draft.meal = '저녁';
    draft.title = opt.name;
    draft.items = JSON.parse(JSON.stringify(opt.items));
    addMode = 'search';
    show('add');
    toast('실제로 먹은 양에 맞게 고친 뒤 저장해 주세요');
  });
  $('#week').addEventListener('click', (e) => {
    const b = e.target.closest('.wb');
    if (b) { viewDate = b.dataset.date; renderToday(); }
  });

  // 추가: 모드
  document.querySelector('.seg').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]');
    if (!b) return;
    addMode = b.dataset.mode;
    renderAdd();
    if (addMode === 'search') { renderSearch(); }
  });

  // 사진
  $('#in-camera').onchange = (e) => onPhoto(e.target.files[0]);
  $('#in-gallery').onchange = (e) => onPhoto(e.target.files[0]);
  $('#btn-analyze').onclick = (e) => {
    if (!photoForAI) return toast('먼저 사진을 찍어 주세요');
    withBusy(e.currentTarget, 'AI가 보는 중…', () => runAnalysis({ type: 'photo', image: photoForAI, memo: $('#photo-memo').value.trim() }));
  };

  // 레시피
  $('#btn-recipe').onclick = (e) => {
    const text = $('#recipe-text').value.trim();
    if (!text) return toast('재료와 조리과정을 적어 주세요');
    const total = Math.max(+$('#recipe-total').value || 1, 0.1);
    const ate = Math.max(+$('#recipe-ate').value || 1, 0.1);
    if (!draft || draft.id) draft = newDraft();
    draft.thumb = null;
    withBusy(e.currentTarget, '계산하는 중…', async () => {
      await runAnalysis({ type: 'recipe', text, total, ate });
      if (!draft?.items.length) return;
      await autoFav(draft);
      renderFavs();
      toast('즐겨찾기에도 저장했어요');
    });
  };

  // 검색
  $('#food-q').addEventListener('input', renderSearch);
  $('#food-results').addEventListener('click', (e) => {
    const f = e.target.closest('[data-food]');
    const c = e.target.closest('[data-custom]');
    if (!f && !c) return;
    if (!draft) draft = newDraft();
    if (f) {
      const row = FOODS.find((r) => r[0] === f.dataset.food);
      draft.items.push(fromFood(row));
      if (!draft.title) draft.title = row[0];
      toast(`${row[0]} 추가됨`);
    } else {
      draft.items.push({ ...mkItem(c.dataset.custom, 100, 0), custom: true });
      if (!draft.title) draft.title = c.dataset.custom;
      toast('칼로리를 직접 입력해 주세요');
    }
    renderEditor();
  });

  // 즐겨찾기
  $('#favs').addEventListener('click', async (e) => {
    const un = e.target.closest('[data-unfav]');
    if (un) { await dbDel('favs', un.dataset.unfav); renderFavs(); return; }
    const b = e.target.closest('[data-fav]');
    if (!b) return;
    const fav = (await dbAll('favs')).find((f) => f.id === b.dataset.fav);
    if (!fav) return;
    draft = newDraft();
    draft.title = fav.title;
    draft.items = JSON.parse(JSON.stringify(fav.items));
    if (fav.recipe) {
      $('#recipe-text').value = fav.recipe.text;
      $('#recipe-total').value = fav.recipe.total;
      $('#recipe-ate').value = fav.recipe.ate;
    }
    renderEditor();
    $('#editor').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  // 편집기
  const ed = $('#editor');
  ed.addEventListener('input', (e) => {
    if (!draft) return;
    const row = e.target.closest('.item');
    if (e.target.id === 'ed-title') draft.title = e.target.value;
    if (!row) return;
    const it = draft.items[+row.dataset.i];
    if (e.target.classList.contains('it-name')) it.name = e.target.value;
    if (e.target.classList.contains('it-g')) {
      scaleItem(it, +e.target.value || 0);
      row.querySelector('.it-k').value = round(it.kcal);
    }
    if (e.target.classList.contains('it-k')) setItemKcal(it, +e.target.value || 0);
    updateEditorTotal();
  });
  ed.addEventListener('change', (e) => {
    if (!draft) return;
    if (e.target.id === 'ed-meal') draft.meal = e.target.value;
    if (e.target.id === 'ed-date') draft.date = e.target.value || draft.date;
  });
  ed.addEventListener('click', async (e) => {
    if (!draft) return;
    const t = e.target;
    if (t.closest('.it-del')) {
      draft.items.splice(+t.closest('.item').dataset.i, 1);
      renderEditor();
    } else if (t.closest('[data-quick]')) {
      draft.items.push(fromFood(FOODS.find((r) => r[0] === t.closest('[data-quick]').dataset.quick)));
      renderEditor();
    } else if (t.closest('[data-goto-search]')) {
      addMode = 'search'; renderAdd(); renderSearch();
      $('#food-q').focus();
    } else if (t.id === 'ed-reanalyze') {
      const ans = $('#ed-answer').value.trim();
      if (!ans) return toast('답변을 적어 주세요');
      withBusy(t, '다시 계산 중…', () => runAnalysis(draft.source, ans));
    } else if (t.id === 'ed-cancel') {
      draft = null; photoForAI = null;
      $('#photo-preview').hidden = true;
      renderEditor();
    } else if (t.id === 'ed-delete') {
      if (!confirm('이 기록을 삭제할까요?')) return;
      await dbDel('entries', draft.id);
      viewDate = draft.date; draft = null;
      toast('삭제했어요');
      show('today');
    } else if (t.id === 'ed-fav') {
      if (!draft.items.length) return toast('음식을 먼저 추가해 주세요');
      await saveFav(draft);
      toast('즐겨찾기에 저장했어요');
      renderFavs();
    } else if (t.id === 'ed-save') {
      if (!draft.items.length) return toast('음식을 먼저 추가해 주세요');
      const entry = {
        id: draft.id || uid(),
        date: draft.date,
        meal: draft.meal,
        title: draft.title || draft.items.map((i) => i.name).join(', '),
        items: draft.items.map((i) => ({ name: i.name, g: i.g, kcal: i.kcal, c: i.c, p: i.p, f: i.f, note: i.note || '', base: i.base })),
        thumb: draft.thumb || null,
        time: draft.time || Date.now(),
      };
      await dbPut('entries', entry);
      await autoFav(draft);
      viewDate = entry.date;
      draft = null; photoForAI = null;
      $('#photo-preview').hidden = true;
      $('#photo-memo').value = '';
      $('#in-camera').value = ''; $('#in-gallery').value = '';
      toast(`${round(totals(entry.items).kcal)} kcal 기록했어요`);
      show('today');
    }
  });

  // 설정
  $('#set-key').oninput = (e) => { settings.apiKey = e.target.value.trim(); saveSettings(); };
  $('#set-key').onchange = () => toast('API 키를 저장했어요');
  $('#toggle-key').onclick = () => { const i = $('#set-key'); i.type = i.type === 'password' ? 'text' : 'password'; };
  $('#set-model').onchange = (e) => { settings.model = e.target.value.trim() || DEFAULTS.model; saveSettings(); };
  $('#set-target').onchange = (e) => { settings.target = +e.target.value || DEFAULTS.target; saveSettings(); };
  $('#set-protein').onchange = (e) => { settings.protein = +e.target.value || 0; saveSettings(); };
  $('#btn-models').onclick = (e) => withBusy(e.currentTarget, '불러오는 중…', async () => {
    const names = await fetchModels();
    toast(`${names.length}개 모델을 찾았어요. flash 모델을 추천해요`);
  });
  $('#model-names').addEventListener('click', (e) => {
    const b = e.target.closest('[data-model]');
    if (!b) return;
    settings.model = b.dataset.model; saveSettings();
    $('#set-model').value = settings.model;
    toast(`${settings.model} 선택`);
  });
  $('#btn-test').onclick = async (e) => {
    const btn = e.currentTarget;
    const out = $('#test-result');
    settings.apiKey = $('#set-key').value.trim();
    saveSettings();
    const ping = () => callGemini([{ text: '{"ok":true} 라고만 JSON으로 답해' }]);
    btn.disabled = true;
    out.className = 'test-result';
    out.textContent = '확인 중…';
    try {
      if (!settings.apiKey) throw new Error('API 키 칸이 비어 있어요. 키를 붙여넣어 주세요.');
      try {
        await ping();
      } catch (err) {
        // 모델 이름이 바뀌었으면 쓸 수 있는 flash 모델을 찾아서 한 번 더 시도
        if (!/찾을 수 없어요/.test(err.message)) throw err;
        out.textContent = '모델을 다시 찾는 중…';
        const best = pickModel(await fetchModels());
        if (!best) throw err;
        settings.model = best; saveSettings();
        $('#set-model').value = best;
        await ping();
      }
      out.className = 'test-result ok';
      out.textContent = `✅ 연결 성공! 사진 분석을 쓸 수 있어요 (모델: ${modelName()})`;
    } catch (err) {
      out.className = 'test-result bad';
      out.textContent = `❌ ${err.message || err}`;
    } finally {
      btn.disabled = false;
    }
  };
  $('#btn-export').onclick = exportData;
  $('#in-import').onchange = (e) => { if (e.target.files[0]) importData(e.target.files[0]); e.target.value = ''; };
  $('#btn-wipe').onclick = async () => {
    if (!confirm('모든 식사 기록과 즐겨찾기를 지울까요? 되돌릴 수 없어요.\n(먼저 백업을 권장해요)')) return;
    await dbClear('entries'); await dbClear('favs');
    toast('모두 지웠어요');
  };

  // 앱 설치
  let installEvt = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('#install-box').hidden = false; });
  $('#btn-install').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('#install-box').hidden = true; };
}

/* ---------- 시작 ---------- */
bind();
show('today');
$('#app-version').textContent = '버전 ' + APP_VERSION;
backfillFavs().then(renderFavs).catch(() => {});
if (navigator.storage?.persist) navigator.storage.persist();
if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
  // 새 버전이 준비되면 자동으로 새로고침 (작성 중일 때는 건드리지 않음)
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    const typing = ['#recipe-text', '#photo-memo'].some((s) => $(s).value.trim());
    if (reloaded || draft || typing) return;
    reloaded = true;
    location.reload();
  });
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
