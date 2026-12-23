#!/usr/bin/env node
'use strict';
/* 現金收支登記 — 整月資料帶入測試＋對抗性探測（fv1223，API 層，不開瀏覽器）
 *
 *   node e2e/fv1223/dd_cashbook.js            # 隨機種子
 *   DD_SEED=12345 node e2e/fv1223/dd_cashbook.js
 *
 * 做法：在暫存資料夾起真的 HTTP 伺服器（server/index.js 的 makeApp，埠由系統挑），
 * 三家店（光復走通行碼、另外兩家走門市服務金鑰）各帶進跨兩個月的隨機帳，
 * 中間穿插修改／跨月改日期／作廢／同一 clientToken 重送／鎖月後各種動作。
 * 預期值由本檔的獨立模型計算（稅額用整數算術，不 import 系統的 splitTax），
 * 逐筆比對 list／adminList／pnlSummary／匯出矩陣／實際 xlsx 檔內容。
 * 「探測」區只記錄觀察到的行為（列為發現），不算失敗。
 * 絕不碰 ~/mala-cashbook-data、不讀 .env、不連外。人名店名一律代號。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const { makeApp } = require(path.join(ROOT, 'server', 'index.js'));
const { loadConfig } = require(path.join(ROOT, 'server', 'config.js'));
const { setStorePass } = require(path.join(ROOT, 'server', 'auth.js'));

const SEED = Number(process.env.DD_SEED) || Math.floor(Math.random() * 1e9) + 1;
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const rnd = mulberry32(SEED);
const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const chance = (p) => rnd() < p;
const pad = (n, w) => String(n).padStart(w || 2, '0');

let total = 0, failed = 0; const fails = []; const findings = [];
function check(name, ok, detail) { total++; if (!ok) { failed++; fails.push(name + (detail ? '　' + detail : '')); console.log('❌ ' + name + (detail ? '　' + String(detail).slice(0, 400) : '')); } }
function eq(name, got, want) { const a = JSON.stringify(got), b = JSON.stringify(want); check(name, a === b, a === b ? '' : '實際 ' + a.slice(0, 300) + '　預期 ' + b.slice(0, 300)); }
function finding(id, text) { findings.push(id + '｜' + text); console.log('🔎 發現 ' + id + '｜' + text); }

// ---------- 獨立算式（照規格：有發票 未稅＝金額÷1.05 四捨五入、稅額＝金額−未稅；無發票 未稅＝金額） ----------
function oracleTax(amount, inv) {
  if (!inv) return { net: amount, tax: 0 };
  // 金額/1.05 ＝ 20×金額/21；四捨五入（.5 進位）＝ floor((40×金額＋21)/42)，全整數
  const net = Math.floor((40 * amount + 21) / 42);
  return { net, tax: amount - net };
}
const monthOf = (d) => d.slice(0, 7);
function daysIn(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }

// ---------- 隨機資料 ----------
const year = ri(2025, 2028), mon = ri(1, 12);
const M1 = year + '-' + pad(mon);
const y2 = mon === 12 ? year + 1 : year, m2 = mon === 12 ? 1 : mon + 1;
const M2 = y2 + '-' + pad(m2);
const LEGACY = 'T' + ri(10, 99) + pick(['GF', 'AB', 'QK']);
const OTHERS = ['S' + ri(100, 499), 'S' + ri(500, 999)];
const STORES = [LEGACY].concat(OTHERS);
const STORE_PASS = 'sp' + ri(100000, 999999), ADMIN_PASS = 'ap' + ri(100000, 999999);
const SVC_KEY = 'svc-' + ri(1e8, 9e8), ADMIN_KEY = 'adm-' + ri(1e8, 9e8), PNL_KEY = 'pnl-' + ri(1e8, 9e8);
const EXP_SUBJ = [], INC_SUBJ = [];
for (let i = 0, n = ri(6, 14); i < n; i++) EXP_SUBJ.push('支科' + pad(i) + pick(['甲', '乙', '丙', '丁']));
for (let i = 0, n = ri(2, 5); i < n; i++) INC_SUBJ.push('收科' + pad(i) + pick(['子', '丑', '寅']));
const NAMES = []; for (let i = 0, n = ri(15, 40); i < n; i++) NAMES.push('項目' + pad(i) + pick(['行', '號', '店', '社']));
function amountTier() {
  const t = ri(0, 9);
  if (t === 0) return ri(1, 20);
  if (t === 1) return 21 * ri(1, 4000) + pick([-1, 0, 1]);          // 21 的倍數附近（÷1.05 的整數點）
  if (t === 2) return pick([1, 10, 11, 20, 21, 22, 31, 32, 105, 210, 1050, 9999, 10000, 10000000, 9999999]);
  if (t <= 6) return ri(30, 5000);
  if (t <= 8) return ri(5000, 300000);
  return ri(1000000, 10000000);
}
function dateIn(month) {
  const [y, m] = month.split('-').map(Number), last = daysIn(y, m);
  const t = ri(0, 5);
  const d = t === 0 ? 1 : t === 1 ? last : ri(1, last);          // 月初、月底、其他
  return month + '-' + pad(d);
}

// ---------- 模型 ----------
const model = { rows: [], locks: {}, freq: {}, tokens: {} };   // rows: 全部店（依建立順序）
const rowsOf = (store, month) => model.rows.filter((r) => r.store === store && monthOf(r.date) === month);
function modelCreate(store, p) {
  const month = monthOf(p.date);
  const mr = rowsOf(store, month);
  let seq = 0; mr.forEach((r) => { if (r.kind === p.kind && r.seq > seq) seq = r.seq; });
  let n = mr.length + 1;
  const idOf = (k) => month + '-' + pad(k, 3);
  while (model.rows.some((r) => r.id === idOf(n))) n++;
  const t = oracleTax(p.amount, p.hasInvoice);
  const row = { id: idOf(n), store, date: p.date, kind: p.kind, subject: p.subject, name: p.name, amount: p.amount, hasInvoice: !!p.hasInvoice, net: t.net, tax: t.tax, seq: seq + 1, status: '正常', voidReason: '', hasPhoto: !!p.photoBase64 };
  model.rows.push(row);
  const fk = store + '|' + p.subject + '|' + p.name; model.freq[fk] = (model.freq[fk] || 0) + 1;
  return row;
}

// ---------- 啟動伺服器 ----------
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'fv1223-cashbook-'));
const cfg = loadConfig({ DATA_DIR: DATA, HOME: DATA, ADMIN_INIT: ADMIN_PASS, PNL_KEY, PUBLIC_BASE: 'http://127.0.0.1/cashbook', STORE_SVC_KEY: SVC_KEY, ADMIN_SVC_KEY: ADMIN_KEY, LEGACY_STORE_CODE: LEGACY, PORT: '0' });
const app = makeApp(cfg, { log: () => {} });
setStorePass(app.db, STORE_PASS);
let BASE = '';
async function post(body, headers) {
  const res = await fetch(BASE + '/cashbook/api', { method: 'POST', headers: Object.assign({ 'Content-Type': 'text/plain' }, headers || {}), body: JSON.stringify(body) });
  return res.json();
}
// 以某家店的身分呼叫：光復用通行碼，其他用服務金鑰＋店別標頭
function asStore(store, body) {
  if (store === LEGACY) return post(Object.assign({ pass: STORE_PASS }, body));
  return post(body, { 'X-Store-Key': SVC_KEY, 'X-Store-Code': store });
}
const chan = (body) => post(Object.assign({ adminKey: ADMIN_KEY, operator: '測試會計甲' }, body));
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]).toString('base64');

const FIELDS = ['id', 'date', 'kind', 'subject', 'name', 'amount', 'hasInvoice', 'net', 'tax', 'seq', 'status'];
const proj = (r) => FIELDS.map((f) => r[f]);
const label = (store) => (store === LEGACY ? '新竹光復' : store);

async function compareAll(tag) {
  for (const store of STORES) for (const month of [M1, M2]) {
    const want = rowsOf(store, month);
    const got = (await asStore(store, { action: 'list', month })).rows || [];
    const key = (r) => r.id;
    eq(`${tag} list ${store} ${month}：筆數`, got.length, want.length);
    eq(`${tag} list ${store} ${month}：逐筆內容`, got.map(proj).sort((a, b) => (a[0] < b[0] ? -1 : 1)), want.map(proj).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
    check(`${tag} list ${store} ${month}：店別標籤`, got.every((r) => r.store === label(store)));
    check(`${tag} list ${store} ${month}：作廢原因`, want.every((w) => { const g = got.find((x) => key(x) === w.id); return g && (g.voidReason || '') === w.voidReason; }));
    check(`${tag} list ${store} ${month}：未稅＋稅額＝金額`, got.every((r) => r.net + r.tax === r.amount));
    check(`${tag} list ${store} ${month}：照片網址有無`, want.every((w) => { const g = got.find((x) => key(x) === w.id); return g && (!!g.photo) === w.hasPhoto; }));
    // 會計跨店查帳（管理通行碼）與管理系統通道（金鑰）看到的要一樣
    const a1 = await post({ action: 'adminList', adminPass: ADMIN_PASS, store, month });
    const a2 = await chan({ action: 'adminList', store, month });
    eq(`${tag} adminList(通行碼) ${store} ${month}`, (a1.rows || []).map(proj), got.map(proj));
    eq(`${tag} adminList(通道) ${store} ${month}`, (a2.rows || []).map(proj), got.map(proj));
    eq(`${tag} adminList locked ${store} ${month}`, [a1.locked, a2.locked], [!!model.locks[store + '|' + month], !!model.locks[store + '|' + month]]);
    // 損益端點：作廢不算、依收支別＋科目加總
    const live = want.filter((r) => r.status !== '作廢');
    const exp = {}, inc = {};
    live.forEach((r) => { const b = r.kind === '收入' ? inc : exp; b[r.subject] = (b[r.subject] || 0) + r.amount; });
    const p = await post({ action: 'pnlSummary', key: PNL_KEY, month, store });
    const sortObj = (o) => Object.keys(o || {}).sort().map((k) => [k, o[k]]);
    eq(`${tag} pnlSummary 支出 ${store} ${month}`, sortObj(p.expense), sortObj(exp));
    eq(`${tag} pnlSummary 收入 ${store} ${month}`, sortObj(p.income), sortObj(inc));
    eq(`${tag} pnlSummary 筆數與鎖定 ${store} ${month}`, [p.rows, p.locked, p.skipped], [live.length, !!model.locks[store + '|' + month], 0]);
    // 匯出：前端 Calc＋Exporter（受測程式）對獨立算的矩陣
    const matrix = FRONT.Exporter.buildMatrix(got);
    const wantSorted = want.map((r, i) => ({ r, i: got.findIndex((g) => g.id === r.id) })).filter((x) => x.r.status !== '作廢')
      .sort((a, b) => (a.r.date !== b.r.date ? (a.r.date < b.r.date ? -1 : 1) : a.r.kind !== b.r.kind ? (a.r.kind === '支出' ? -1 : 1) : a.r.seq !== b.r.seq ? a.r.seq - b.r.seq : a.i - b.i)).map((x) => x.r);
    const wantBody = wantSorted.map((r) => [label(store), r.date, r.kind, r.subject, r.name, r.net, r.tax, r.amount, r.hasInvoice ? '有' : '無', r.seq]);
    eq(`${tag} 匯出 ${store} ${month}：表頭`, matrix[0], ['店別', '日期', '收支別', '科目', '項目名稱', '未稅價', '稅額', '金額', '發票', '收據編號', '收據照片', '填表人', '登記時間']);
    eq(`${tag} 匯出 ${store} ${month}：逐列前 10 欄`, matrix.slice(1, 1 + wantBody.length).map((x) => x.slice(0, 10)), wantBody);
    const sE = live.filter((r) => r.kind === '支出').reduce((s, r) => s + r.amount, 0), sI = live.filter((r) => r.kind === '收入').reduce((s, r) => s + r.amount, 0);
    eq(`${tag} 匯出 ${store} ${month}：合計三列`, matrix.slice(1 + wantBody.length), [[], ['支出合計', '', '', '', '', '', '', sE], ['收入合計', '', '', '', '', '', '', sI], ['淨額', '', '', '', '', '', '', sI - sE]]);
    check(`${tag} 匯出 ${store} ${month}：作廢不出現`, matrix.slice(1, 1 + wantBody.length).length === live.length);
    if (tag === '最終') await checkXlsx(store, month, got, wantBody, [sE, sI, sI - sE]);
  }
}

// ---------- 前端模組（受測）：在 vm 裡載 calc.js／export.js／vendor xlsx ----------
const FRONT = (() => {
  const captured = [];
  const sandbox = { console, setTimeout, Uint8Array, ArrayBuffer, Promise };
  sandbox.window = sandbox; sandbox.self = sandbox;
  sandbox.Config = { STORE: '新竹光復', MODE: 'cloud' };
  sandbox.Blob = function (parts, o) { this.parts = parts; this.type = o && o.type; };
  sandbox.URL = { createObjectURL: (b) => { captured.push(b); return 'blob:x'; }, revokeObjectURL() {} };
  sandbox.document = { createElement: () => ({ click() { captured[captured.length - 1].filename = this.download; } }), body: { appendChild() {}, removeChild() {} } };
  vm.createContext(sandbox);
  for (const f of ['js/vendor/xlsx.mini.min.js', 'js/calc.js', 'js/export.js']) vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, { filename: f });
  return { Exporter: sandbox.Exporter, Calc: sandbox.Calc, captured };
})();

// 真的產 xlsx → 解壓縮讀 XML（不用同一套函式庫讀回）→ 逐格比對
async function checkXlsx(store, month, rows, wantBody, sums) {
  FRONT.captured.length = 0;
  await FRONT.Exporter.run('', month, rows, store === LEGACY ? undefined : store);
  const blob = FRONT.captured[0];
  eq(`xlsx ${store} ${month}：檔名`, blob.filename, '現金收支_' + label(store) + '_' + month + '.xlsx');
  const file = path.join(DATA, 'x-' + store + '-' + month + '.xlsx');
  fs.writeFileSync(file, Buffer.from(blob.parts[0]));
  const unz = (p) => { try { return execFileSync('/usr/bin/unzip', ['-p', file, p], { maxBuffer: 64 << 20 }).toString('utf8'); } catch (e) { return ''; } };
  const sheet = unz('xl/worksheets/sheet1.xml');
  const ss = [...unz('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]).join('')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&'));
  const cells = {};
  for (const m of sheet.matchAll(/<c r="([A-Z]+)(\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const v = /<v>([\s\S]*?)<\/v>/.exec(m[4] || ''); if (!v) continue;
    const un = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    // 這個函式庫把文字寫成 t="str"（值直接在 <v> 裡）；t="s" 才是共用字串表
    cells[m[1] + m[2]] = /t="s"/.test(m[3]) ? ss[Number(v[1])] : /t="str"/.test(m[3]) ? un(v[1]) : Number(v[1]);
  }
  const col = 'ABCDEFGHIJ';
  let bad = '';
  wantBody.forEach((w, i) => { for (let c = 0; c < 10 && !bad; c++) { const g = cells[col[c] + (i + 2)]; if (g !== w[c]) bad = `列${i + 2}欄${col[c]} 實際 ${JSON.stringify(g)} 預期 ${JSON.stringify(w[c])}`; } });
  check(`xlsx ${store} ${month}：${wantBody.length} 列逐格（前 10 欄）`, !bad, bad);
  const base = wantBody.length + 3;
  eq(`xlsx ${store} ${month}：合計三格`, [cells['H' + base], cells['H' + (base + 1)], cells['H' + (base + 2)]], sums);
  check(`xlsx ${store} ${month}：金額欄是數字型別`, wantBody.every((w, i) => typeof cells['H' + (i + 2)] === 'number' && typeof cells['F' + (i + 2)] === 'number'));
  check(`xlsx ${store} ${month}：合計列之後沒有多餘資料`, !Object.keys(cells).some((k) => Number(k.replace(/[A-Z]+/, '')) > base + 2));
}

async function main() {
  const addr = await app.listen(0, '127.0.0.1');
  BASE = 'http://127.0.0.1:' + addr.port;
  console.log(`種子 DD_SEED=${SEED}　月份 ${M1}／${M2}　店 ${STORES.join('、')}　埠 ${addr.port}　資料夾 ${DATA}`);

  // --- 稅額全域掃描：系統後端與前端兩份 splitTax 對獨立整數算式（1～10,000,000 每一個金額） ---
  {
    const sysBack = require(path.join(ROOT, 'server', 'actions.js')).splitTax, sysFront = FRONT.Calc.splitTax;
    let badB = 0, badF = 0, first = '';
    for (let a = 1; a <= 10000000; a++) {
      const o = oracleTax(a, true), b = sysBack(a, true);
      if (b.net !== o.net || b.tax !== o.tax) { badB++; if (!first) first = '後端 ' + a; }
      if (a % 7 === 0 || a < 200000) { const f = sysFront(a, true); if (f.net !== o.net || f.tax !== o.tax) { badF++; if (!first) first = '前端 ' + a; } }
    }
    check('稅額拆分：後端 1～10,000,000 全部金額與整數算式一致', badB === 0, first);
    check('稅額拆分：前端（1～200,000 全部＋之後每 7 取 1）與整數算式一致', badF === 0, first);
    // ÷1.05 不存在剛好 .5 的整數金額（40×金額＋21 永遠是奇數）→ 沒有 .5 邊界歧義；這裡把最接近 .5 的幾個點名
    eq('稅額拆分：最接近 .5 的金額（11、32、53；10、31、52）', [11, 32, 53, 10, 31, 52].map((a) => sysBack(a, true).net), [10, 30, 50, 10, 30, 50]);
  }

  // --- 設定：會計改科目（通行碼路徑） ---
  let r = await post({ action: 'adminSave', adminPass: ADMIN_PASS, expenseSubjects: EXP_SUBJ, incomeSubjects: INC_SUBJ });
  eq('adminSave 科目', [r.ok, r.expenseSubjects, r.incomeSubjects], [true, EXP_SUBJ, INC_SUBJ]);
  r = await asStore(LEGACY, { action: 'bootstrap', month: M1 });
  eq('bootstrap 帶回科目與空月', [r.settings.expenseSubjects, r.settings.incomeSubjects, r.rows.length, r.lockedMonths], [EXP_SUBJ, INC_SUBJ, 0, []]);

  // --- 帶入整月資料（三家店、兩個月），穿插修改／作廢／重送 ---
  const plan = [];
  STORES.forEach((s, si) => { const n1 = si === 0 ? ri(150, 230) : ri(30, 70), n2 = si === 0 ? ri(30, 60) : ri(8, 25); for (let i = 0; i < n1; i++) plan.push([s, M1]); for (let i = 0; i < n2; i++) plan.push([s, M2]); });
  for (let i = plan.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [plan[i], plan[j]] = [plan[j], plan[i]]; }
  let dupSent = 0, upd = 0, voided = 0, moved = 0, tok = 0;
  for (const [store, month] of plan) {
    const kind = chance(0.8) ? '支出' : '收入';
    const p = { date: dateIn(month), kind, subject: pick(kind === '支出' ? EXP_SUBJ : INC_SUBJ), name: pick(NAMES), amount: amountTier(), hasInvoice: chance(0.5) };
    if (chance(0.15)) p.photoBase64 = JPG;
    const token = chance(0.5) ? 'tk' + (++tok) + '-' + ri(1, 1e9) : '';
    const body = Object.assign({ action: 'create' }, p, token ? { clientToken: token } : {});
    const res = await asStore(store, body);
    const want = modelCreate(store, p);
    if (!res.ok) { check('create 成功 ' + want.id, false, JSON.stringify(res)); continue; }
    eq('create 回傳 ' + want.id, proj(res.row), proj(want));
    if (token && chance(0.4)) {          // 連按／逾時重送：同一 token 再送 1～2 次
      for (let k = 0, n = ri(1, 2); k < n; k++) {
        const again = await asStore(store, body); dupSent++;
        eq('重送同一 clientToken 回原帳 ' + want.id, [again.ok, again.duplicate, again.row && again.row.id], [true, true, want.id]);
      }
    }
    // 隨機對「這家店既有的某一筆」做修改或作廢
    const mine = model.rows.filter((x) => x.store === store && x.status === '正常');
    if (chance(0.22) && mine.length) {
      const t = pick(mine), patch = {};
      const what = ri(0, 4);
      if (what === 0 || what === 4) patch.amount = amountTier();
      if (what === 1 || what === 4) patch.hasInvoice = !t.hasInvoice;
      if (what === 2) { patch.name = pick(NAMES); patch.subject = pick(t.kind === '支出' ? EXP_SUBJ : INC_SUBJ); }
      if (what === 3) patch.date = dateIn(monthOf(t.date));                       // 同月改日期
      const u = await asStore(store, Object.assign({ action: 'update', id: t.id }, patch)); upd++;
      Object.assign(t, patch); const tx = oracleTax(t.amount, t.hasInvoice); t.net = tx.net; t.tax = tx.tax;
      eq('update 回傳 ' + t.id, u.ok ? proj(u.row) : u, proj(t));
    }
    if (chance(0.1) && mine.length) {
      const t = pick(mine), reason = chance(0.5) ? '原因' + ri(1, 99) : '';
      const viaChan = chance(0.3);
      const v = viaChan ? await chan({ action: 'adminVoid', store, id: t.id, reason: reason || '會計作廢' }) : await asStore(store, { action: 'void', id: t.id, reason });
      t.status = '作廢'; t.voidReason = viaChan ? (reason || '會計作廢') : reason; voided++;
      check('作廢成功 ' + t.id, v.ok === true, JSON.stringify(v));
    }
  }
  console.log(`帶入 ${model.rows.length} 筆（重送 ${dupSent} 次、修改 ${upd} 次、作廢 ${voided} 筆）`);
  await compareAll('帶入後');

  // --- 常用項目：次數＝實際建立次數（重送不灌水、修改不加） ---
  for (const store of STORES) {
    const b = await asStore(store, { action: 'bootstrap' });
    const got = {}; b.frequent.forEach((f) => { got[store + '|' + f.subject + '|' + f.name] = f.count; });
    const want = {}; Object.keys(model.freq).filter((k) => k.startsWith(store + '|')).forEach((k) => { want[k] = model.freq[k]; });
    eq('常用項目次數 ' + store, Object.keys(got).sort().map((k) => [k, got[k]]), Object.keys(want).sort().map((k) => [k, want[k]]));
  }

  // --- 權限分隔 ---
  {
    const a = model.rows.find((x) => x.store === OTHERS[0] && x.status === '正常'), before = JSON.stringify(a);
    eq('別家店改不到這家的帳（update）', (await asStore(OTHERS[1], { action: 'update', id: a.id, amount: 1 })).error, 'NOT_FOUND');
    eq('別家店作廢不到這家的帳（void）', (await asStore(OTHERS[1], { action: 'void', id: a.id })).error, 'NOT_FOUND');
    eq('光復通行碼改不到別家店的帳', (await asStore(LEGACY, { action: 'update', id: a.id, amount: 1 })).error, 'NOT_FOUND');
    eq('門市金鑰不能呼叫會計動作', (await post({ action: 'adminList', store: LEGACY, month: M1 }, { 'X-Store-Key': SVC_KEY, 'X-Store-Code': OTHERS[0] })).error, 'FORBIDDEN');
    eq('門市金鑰不能呼叫損益端點', (await post({ action: 'pnlSummary', key: PNL_KEY, month: M1 }, { 'X-Store-Key': SVC_KEY, 'X-Store-Code': OTHERS[0] })).error, 'FORBIDDEN');
    eq('沒帶通行碼', (await post({ action: 'list', month: M1 })).error, 'AUTH_FAIL');
    eq('損益金鑰錯', (await post({ action: 'pnlSummary', key: PNL_KEY + 'x', month: M1 })).error, 'AUTH');
    eq('通道不准改通行碼', (await chan({ action: 'adminSave', newStorePass: '12345678' })).error, 'BAD_INPUT');
    eq('通道沒帶操作者', (await post({ adminKey: ADMIN_KEY, action: 'adminList', store: LEGACY, month: M1 })).error, 'BAD_INPUT');
    eq('店別代號格式不對（小寫）', (await post({ action: 'list', month: M1 }, { 'X-Store-Key': SVC_KEY, 'X-Store-Code': 'abc' })).error, 'BAD_INPUT');
    check('權限測試後資料不變', JSON.stringify(a) === before);
  }

  // --- 輸入邊界（都不該寫進去） ---
  {
    const base = { action: 'create', date: M2 + '-05', kind: '支出', subject: EXP_SUBJ[0], name: '邊界', amount: 100, hasInvoice: false };
    const bad = [['金額 0', { amount: 0 }], ['金額負數', { amount: -5 }], ['金額 0.4（四捨五入後 0）', { amount: 0.4 }], ['金額超過一千萬', { amount: 10000001 }], ['金額非數字', { amount: 'abc' }],
      ['收支別亂填', { kind: '轉帳' }], ['日期格式錯', { date: '2026/1/5' }], ['名稱全空白', { name: '   ' }], ['名稱 101 字', { name: 'x'.repeat(101) }], ['科目空', { subject: '' }], ['日期空', { date: '' }]];
    for (const [n, o] of bad) eq('create 擋：' + n, (await asStore(LEGACY, Object.assign({}, base, o))).error, 'BAD_INPUT');
    const t = model.rows.find((x) => x.store === LEGACY && x.status === '正常');
    for (const [n, o] of [['金額 0', { amount: 0 }], ['金額負', { amount: -1 }], ['金額過大', { amount: 1e9 }], ['日期格式錯', { date: '20260105' }], ['收支別亂填', { kind: 'x' }], ['名稱全空白', { name: '  ' }]])
      eq('update 擋：' + n, (await asStore(LEGACY, Object.assign({ action: 'update', id: t.id }, o))).error, 'BAD_INPUT');
    eq('作廢原因 201 字', (await asStore(LEGACY, { action: 'void', id: t.id, reason: 'r'.repeat(201) })).error, 'BAD_INPUT');
    eq('鎖月格式錯', (await asStore(LEGACY, { action: 'lock', month: '2026-13' })).error, 'BAD_INPUT');
    // 極大值與小數：10,000,000 可記；10,000,000.4 四捨五入後仍可記（模型同步）
    for (const amt of [10000000, 1.5, 9999999.5]) {
      const p = { date: M2 + '-0' + ri(1, 9), kind: '支出', subject: EXP_SUBJ[0], name: '極值', amount: amt, hasInvoice: true };
      const res = await asStore(LEGACY, Object.assign({ action: 'create' }, p));
      const want = modelCreate(LEGACY, Object.assign({}, p, { amount: Math.floor(amt + 0.5) }));
      eq('極值金額 ' + amt, res.ok ? proj(res.row) : res, proj(want));
    }
    await compareAll('邊界後');
  }

  // --- 月結鎖定 ---
  {
    const S = LEGACY, lockKey = S + '|' + M1;
    eq('店長鎖 ' + M1, (await asStore(S, { action: 'lock', month: M1 })).lockedMonths, [M1]); model.locks[lockKey] = true;
    eq('重複鎖不會變兩筆', (await asStore(S, { action: 'lock', month: M1 })).lockedMonths, [M1]);
    const t1 = model.rows.find((x) => x.store === S && monthOf(x.date) === M1 && x.status === '正常');
    const t2 = model.rows.find((x) => x.store === S && monthOf(x.date) === M2 && x.status === '正常');
    eq('鎖月後新增', (await asStore(S, { action: 'create', date: M1 + '-10', kind: '支出', subject: EXP_SUBJ[0], name: '鎖後', amount: 50 })).error, 'LOCKED');
    eq('鎖月後修改', (await asStore(S, { action: 'update', id: t1.id, amount: 1 })).error, 'LOCKED');
    eq('鎖月後作廢', (await asStore(S, { action: 'void', id: t1.id })).error, 'LOCKED');
    eq('鎖月後會計作廢', (await chan({ action: 'adminVoid', store: S, id: t1.id, reason: '測' })).error, 'LOCKED');
    eq('把開著的月的帳改日期搬進鎖住的月', (await asStore(S, { action: 'update', id: t2.id, date: M1 + '-15' })).error, 'LOCKED');
    eq('別家店不受這家鎖月影響', (await asStore(OTHERS[0], { action: 'bootstrap' })).lockedMonths, []);
    await compareAll('鎖月後');
    eq('店長解鎖', (await asStore(S, { action: 'unlock', month: M1 })).lockedMonths, []); delete model.locks[lockKey];
    eq('會計鎖（通道）', (await chan({ action: 'adminLock', store: S, month: M1 })).ok, true); model.locks[lockKey] = true;
    eq('會計鎖的月店長解不開', (await asStore(S, { action: 'unlock', month: M1 })).error, 'LOCKED_BY_ACCT');
    eq('會計鎖的月店長再鎖一次不會變成店長鎖', ((await chan({ action: 'adminLocks', store: S })).locks.find((l) => l.month === M1) || {}).lockedVia, ((await asStore(S, { action: 'lock', month: M1 })) && 'acct'));
    eq('會計鎖的月店長仍解不開', (await asStore(S, { action: 'unlock', month: M1 })).error, 'LOCKED_BY_ACCT');
    eq('會計解鎖', (await chan({ action: 'adminUnlock', store: S, month: M1 })).ok, true); delete model.locks[lockKey];
    await asStore(S, { action: 'lock', month: M1 });
    eq('會計接手店長鎖的月', [(await chan({ action: 'adminLock', store: S, month: M1 })).ok, (await asStore(S, { action: 'unlock', month: M1 })).error], [true, 'LOCKED_BY_ACCT']);
    model.locks[lockKey] = true;
    // 鎖月後補單：同一 clientToken 重送仍回原帳、不多記
    const p = { date: M2 + '-03', kind: '收入', subject: INC_SUBJ[0], name: '鎖前先記', amount: 777, hasInvoice: true };
    const first = await asStore(S, Object.assign({ action: 'create', clientToken: 'lock-tok-' + SEED }, p)); modelCreate(S, p);
    await chan({ action: 'adminLock', store: S, month: M2 }); model.locks[S + '|' + M2] = true;
    const again = await asStore(S, Object.assign({ action: 'create', clientToken: 'lock-tok-' + SEED }, p));
    eq('鎖月後同 token 重送回原帳', [again.ok, again.duplicate, again.row && again.row.id], [true, true, first.row.id]);
    eq('鎖月後新 token 補單被擋', (await asStore(S, Object.assign({ action: 'create', clientToken: 'lock-tok2-' + SEED }, p))).error, 'LOCKED');
    await compareAll('最終');
  }

  // --- 連按存檔（並發）：同一 token 同時送 8 次只記一筆；不同 token 同時送 8 筆單號與收據編號不重複 ---
  {
    const S = OTHERS[1], month = M2;
    const p = { date: month + '-11', kind: '支出', subject: EXP_SUBJ[1], name: '連按', amount: 321, hasInvoice: true };
    const rs = await Promise.all(Array.from({ length: 8 }, () => asStore(S, Object.assign({ action: 'create', clientToken: 'burst-' + SEED }, p))));
    eq('同 token 並發 8 次：只有一個單號', [...new Set(rs.map((x) => x.row && x.row.id))].length, 1);
    eq('同 token 並發 8 次：1 次新建＋7 次 duplicate', rs.filter((x) => x.duplicate).length, 7);
    modelCreate(S, p);
    const rs2 = await Promise.all(Array.from({ length: 8 }, (_, i) => asStore(S, Object.assign({ action: 'create', clientToken: 'burst2-' + SEED + '-' + i }, p))));
    for (let i = 0; i < 8; i++) modelCreate(S, p);
    eq('不同 token 並發 8 筆：單號不重複', new Set(rs2.map((x) => x.row.id)).size, 8);
    eq('不同 token 並發 8 筆：收據編號不重複', new Set(rs2.map((x) => x.row.seq)).size, 8);
    const got = (await asStore(S, { action: 'list', month })).rows;
    eq('並發後清單筆數', got.length, rowsOf(S, month).length);
    eq('並發後單號集合', got.map((x) => x.id).sort(), rowsOf(S, month).map((x) => x.id).sort());
  }

  // --- 照片：存檔、讀得回來、亂猜網址 404 ---
  {
    const withPhoto = (await asStore(LEGACY, { action: 'list', month: M2 })).rows.find((x) => x.photo);
    if (withPhoto) {
      const u = BASE + withPhoto.photo.replace('http://127.0.0.1', '');
      const res = await fetch(u); const buf = Buffer.from(await res.arrayBuffer());
      eq('照片讀得回來且內容相同', [res.status, res.headers.get('content-type'), buf.toString('base64')], [200, 'image/jpeg', JPG]);
    }
    eq('照片網址亂猜 404', (await fetch(BASE + '/cashbook/photo/' + '0'.repeat(32) + '.jpg')).status, 404);
    eq('路徑穿越 404', (await fetch(BASE + '/cashbook/photo/..%2f..%2fcashbook.db')).status, 404);
    const bad = await asStore(OTHERS[0], { action: 'create', date: M2 + '-02', kind: '支出', subject: EXP_SUBJ[0], name: '壞照片', amount: 10, photoBase64: '***不是base64***' });
    eq('照片壞掉：帳照記、回警告', [bad.ok, bad.warning, bad.row.photo], [true, 'PHOTO_FAIL', '']);
  }

  // =============== 探測區（原為「只記錄」的發現；fx1223-cash 修正後改成斷言＝修好之後的行為） ===============
  {
    const S = OTHERS[0];
    const mA = '2031-03', mB = '2031-04';
    const mk = async (date, kind, extra) => (await asStore(S, Object.assign({ action: 'create', date, kind: kind || '支出', subject: EXP_SUBJ[0], name: '探測', amount: 100 }, extra || {}))).row;
    const listOf = async (m) => (await asStore(S, { action: 'list', month: m })).rows;
    // C1／C1b：跨月改日期一律擋下（BAD_INPUT）；單號、收據編號、日期都不動；原月份不留跳號；鎖月優先回 LOCKED
    const a1 = await mk(mA + '-05'), a2 = await mk(mA + '-06'); await mk(mB + '-01'); await mk(mB + '-02');
    const mv = await asStore(S, { action: 'update', id: a1.id, date: mB + '-20' });
    eq('C1 跨月改日期被擋', [mv.ok, mv.error], [false, 'BAD_INPUT']);
    const listB = (await listOf(mB)).filter((x) => x.kind === '支出' && x.status === '正常');
    eq('C1 新月份收據編號沒有重複', listB.map((x) => x.seq), [1, 2]);
    const a1now = (await listOf(mA)).find((x) => x.id === a1.id);
    eq('C1 被擋的那筆單號／日期／收據編號都沒變', [a1now.id, a1now.date, a1now.seq], [a1.id, a1.date, a1.seq]);
    const a3 = await mk(mA + '-07');
    eq('C1b 原月份沒有跳號（下一筆接 #3）', [a3.seq, a3.id.slice(0, 7)], [a2.seq + 1, mA]);
    const lockedTarget = await asStore(S, { action: 'lock', month: mB });
    eq('C1c 目標月份已鎖：跨月改日期回 LOCKED', (await asStore(S, { action: 'update', id: a3.id, date: mB + '-09' })).error, 'LOCKED');
    await asStore(S, { action: 'unlock', month: mB }); void lockedTarget;
    eq('C1d 同月內改日期照常可以', (await asStore(S, { action: 'update', id: a3.id, date: mA + '-28' })).row.date, mA + '-28');
    // C2：不存在或離譜的日期一律擋
    const bads = [];
    for (const d of ['2031-02-31', '2031-13-01', '2031-00-00', '0000-01-01', '9999-12-31', '2031-04-31']) { const x = await asStore(S, { action: 'create', date: d, kind: '支出', subject: EXP_SUBJ[0], name: '怪日期', amount: 1 }); if (x.ok) bads.push(d + '→' + x.row.id); }
    eq('C2 不存在的日期（create）全擋', bads, []);
    eq('C2 update 2/30 擋', (await asStore(S, { action: 'update', id: a3.id, date: '2031-02-30' })).error, 'BAD_INPUT');
    eq('C2 閏日 2032-02-29 可記、2031-02-29 不可', [(await asStore(S, { action: 'create', date: '2032-02-29', kind: '支出', subject: EXP_SUBJ[0], name: '閏日', amount: 1 })).ok, (await asStore(S, { action: 'create', date: '2031-02-29', kind: '支出', subject: EXP_SUBJ[0], name: '非閏日', amount: 1 })).ok], [true, false]);
    // C3／C4：已作廢不可改、不可再作廢（原因與時間不被蓋掉）
    const v = await mk(mA + '-09'); await asStore(S, { action: 'void', id: v.id, reason: '第一次原因' });
    eq('C3 已作廢不可改金額', (await asStore(S, { action: 'update', id: v.id, amount: 99999 })).error, 'BAD_INPUT');
    const before = (await listOf(mA)).find((x) => x.id === v.id);
    eq('C4 已作廢不可再作廢', (await asStore(S, { action: 'void', id: v.id, reason: '' })).error, 'BAD_INPUT');
    const after = (await listOf(mA)).find((x) => x.id === v.id);
    eq('C3／C4 作廢原因、時間、金額都沒被蓋掉', [after.voidReason, after.voidedAt, after.amount, after.status], [before.voidReason, before.voidedAt, 100, '作廢']);
    // C5：hasInvoice 傳字串 "false"（本輪未修，範圍外）→ 仍只記錄
    const hs = await asStore(S, { action: 'create', date: mA + '-10', kind: '支出', subject: EXP_SUBJ[0], name: '字串發票', amount: 105, hasInvoice: 'false' });
    if (hs.ok && hs.row.tax !== 0) finding('C5', `hasInvoice 傳字串 "false" 被當成有發票（105 拆成未稅 ${hs.row.net}／稅 ${hs.row.tax}）；自家前端傳布林值，不會碰到。（本輪未修）`);
    // C6：不可改收支別；C7：改成清單外的科目擋，沿用舊科目可
    const k = await mk(mA + '-11');
    eq('C6 不可改收支別', (await asStore(S, { action: 'update', id: k.id, kind: '收入' })).error, 'BAD_INPUT');
    eq('C6 帶同樣的收支別沒事', (await asStore(S, { action: 'update', id: k.id, kind: '支出', amount: 120 })).row.amount, 120);
    eq('C7 改成清單外的科目擋', (await asStore(S, { action: 'update', id: k.id, subject: '不存在的科目X' })).error, 'BAD_INPUT');
    eq('C7 收入科目不能掛在支出帳', (await asStore(S, { action: 'update', id: k.id, subject: INC_SUBJ[0] })).error, 'BAD_INPUT');
    eq('C7 改成清單內的科目可', (await asStore(S, { action: 'update', id: k.id, subject: EXP_SUBJ[1] })).row.subject, EXP_SUBJ[1]);
    // C9：會計刪掉該帳的科目後，舊帳仍可改金額，科目保留
    const keepSubj = EXP_SUBJ[1];
    await post({ action: 'adminSave', adminPass: ADMIN_PASS, expenseSubjects: EXP_SUBJ.filter((x) => x !== keepSubj) });
    const kept = await asStore(S, { action: 'update', id: k.id, subject: keepSubj, amount: 130 });
    eq('C9 科目被會計刪掉後，舊帳沿用原科目仍可改金額且科目不變', [kept.ok, kept.row && kept.row.subject, kept.row && kept.row.amount], [true, keepSubj, 130]);
    await post({ action: 'adminSave', adminPass: ADMIN_PASS, expenseSubjects: EXP_SUBJ });
    // C7b：建立時不驗科目（範圍外，維持原樣，避免離線舊清單的手機記不進帳）→ 仍只記錄
    const ns = await asStore(S, { action: 'create', date: mA + '-12', kind: '支出', subject: '不存在的科目X', name: '亂科目', amount: 5 });
    if (ns.ok) finding('C7b', '新增（create）不檢查科目是否在設定清單內（本輪只驗修改；新增維持原樣以免舊清單的手機記不進帳）。');
  }

  // C8：單月超過 999 筆（單號是全域主鍵，所有門市共用）→ 在子行程裡跑、設時限，避免卡住本測試
  {
    const script = `
      const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
      const ROOT=${JSON.stringify(ROOT)};
      const {loadConfig}=require(path.join(ROOT,'server/config.js'));const {openDb}=require(path.join(ROOT,'server/db.js'));
      const {createAuth,setStorePass}=require(path.join(ROOT,'server/auth.js'));const {createActions}=require(path.join(ROOT,'server/actions.js'));
      const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fv1223-cb1000-'));
      const cfg=loadConfig({DATA_DIR:dir,HOME:dir,PUBLIC_BASE:'http://x/cashbook'});const db=openDb(dir);setStorePass(db,'pw123456');
      const A=createActions({db,cfg,auth:createAuth(db)});
      const ids=(n)=>'2030-05-'+(n<1000?String(n).padStart(3,'0'):String(n));
      const fill=(from,to)=>{db.exec('BEGIN');const ins=db.prepare("INSERT INTO rows (id,store,date,kind,subject,name,amount,seq,created_at) VALUES (?,?,?,?,?,?,?,?,?)");for(let i=from;i<=to;i++)ins.run(ids(i),db.legacyStore,'2030-05-02','支出','s','n',1,i,'t');db.exec('COMMIT');};
      const mk=(i)=>{const r=A.dispatch({action:'create',pass:'pw123456',date:'2030-05-15',kind:'支出',subject:'s',name:'n',amount:1},'9.9.9.9');process.stdout.write('GOT '+i+' '+JSON.stringify(r.ok?r.row.id+'/'+r.row.seq:r)+'\\n');};
      fill(1,997);
      for(let i=998;i<=1003;i++)mk(i);
      fill(1004,1499);
      mk(1500);
      const all=db.prepare('SELECT id FROM rows').all().map(r=>r.id);
      process.stdout.write('UNIQ '+(new Set(all).size===all.length)+' '+all.length+' ZERO '+all.some(x=>/-000$/.test(x))+'\\n');
      fs.rmSync(dir,{recursive:true,force:true});process.stdout.write('DONE\\n');`;
    const out = spawnSync(process.execPath, ['-e', script], { timeout: 60000, encoding: 'utf8' });
    const txt = String(out.stdout || '');
    const got = {}; for (const m of txt.matchAll(/GOT (\d+) "([^"]+)"/g)) got[m[1]] = m[2];
    check('C8 單月 1000 筆以上不卡死（子行程在時限內結束）', /DONE/.test(txt), 'signal=' + out.signal + ' ' + String(out.stderr || '').slice(0, 200));
    eq('C8 第 998～1003、1500 筆的單號與收據編號', [got[998], got[999], got[1000], got[1001], got[1002], got[1003], got[1500]],
      ['2030-05-998/998', '2030-05-999/999', '2030-05-1000/1000', '2030-05-1001/1001', '2030-05-1002/1002', '2030-05-1003/1003', '2030-05-1500/1500']);
    check('C8 單號不重複、沒有 -000', /UNIQ true 1500 ZERO false/.test(txt), txt.slice(-120));
  }

  await app.close();
  fs.rmSync(DATA, { recursive: true, force: true });
  console.log('\n發現（探測區）' + findings.length + ' 項');
  if (failed) { console.log('\n失敗項目：'); fails.forEach((f) => console.log('  - ' + f)); }
  console.log(`\n共 ${total} 項檢查，通過 ${total - failed}，失敗 ${failed}｜引擎 node ${process.version}＋真 HTTP 伺服器（暫存庫）｜種子 ${SEED}` + (failed ? `（重現：DD_SEED=${SEED} node e2e/fv1223/dd_cashbook.js）` : ''));
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('測試本身出錯（種子 ' + SEED + '）', e); try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e2) { /* */ } process.exit(2); });
