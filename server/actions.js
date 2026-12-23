'use strict';
// 八個動作＋adminGet/adminSave。行為逐條對照 apps-script/Code.gs；差異見檔尾「與 Code.gs 的差異」註解。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getSetting, setSetting, taipeiStamp, STORE_CODE_RE } = require('./db');
const { AuthError, setStorePass, setAdminPass } = require('./auth');

class ActionError extends Error { constructor(code) { super(code); this.code = code; } }
const E = (code) => new ActionError(code);

const monthOf = (d) => String(d).slice(0, 7);
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const validAmount = (n) => Number.isSafeInteger(n) && n >= 1 && n <= 10000000;
// subject／name：trim 後 1～100 字，否則 BAD_INPUT
function cleanText(v) { const t = String(v === undefined || v === null ? '' : v).trim(); if (t.length < 1 || t.length > 100) throw E('BAD_INPUT'); return t; }
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// 日期必須真的存在（2031-02-31、13 月、0000 年都不收）；年份限 2000～2100，與貨單系統一致
function validDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const y = Number(s.slice(0, 4)), m = Number(s.slice(5, 7)), d = Number(s.slice(8, 10));
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}
// 單號＝YYYY-MM-NNN。序號 1～999 補成三位（既有單號格式不變）；1000 起自然變四位以上（2030-05-1000），不再回 000
const idOf = (month, n) => month + '-' + (n < 1000 ? ('00' + n).slice(-3) : String(n));
const ID_SCAN_LIMIT = 100000;   // 找空號最多試這麼多次，超過就回錯誤，絕不無窮迴圈

// 稅額拆法：與前端 js/calc.js、Code.gs splitTax 完全一致
function splitTax(amount, hasInvoice) {
  const amt = Math.round(Number(amount) || 0);
  if (!hasInvoice) return { net: amt, tax: 0 };
  const net = Math.round(amt / 1.05);
  return { net, tax: amt - net };
}

function toApi(r, withVoid, storeLabel) {
  const o = {
    id: r.id, store: storeLabel === undefined ? r.store : storeLabel, date: r.date, kind: r.kind, subject: r.subject, name: r.name, amount: r.amount,
    hasInvoice: !!r.has_invoice, net: r.net, tax: r.tax, seq: r.seq, photo: r.photo, author: r.author,
    createdAt: r.created_at, status: r.status
  };
  if (withVoid) { o.voidedAt = r.voided_at; o.voidReason = r.void_reason; o.voidedBy = r.voided_by || ''; }   // 同 Code.gs：只有 allRows/findRow 路徑帶這兩欄
  return o;
}

function defaultWritePhoto(dir, token, buf) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, token + '.jpg'), buf, { flag: 'wx' });
}

function createActions({ db, cfg, now, auth, writePhoto, log }) {
  const clock = now || (() => new Date());
  const stamp = () => taipeiStamp(clock());
  const photoDir = path.join(cfg.DATA_DIR, 'photos');
  const putPhoto = writePhoto || defaultWritePhoto;
  const readonlyFile = path.join(cfg.DATA_DIR, 'READONLY');

  const LEGACY = cfg.LEGACY_STORE || db.legacyStore || 'MDGF';
  // ---------- 共用（所有店長動作都帶 store＝門市代號；舊通行碼路徑固定 LEGACY）----------
  const lockedMonths = (store) => db.prepare('SELECT month FROM locks WHERE store = ? AND status = ? ORDER BY locked_at, rowid').all(store, '鎖定').map((r) => r.month);
  function assertOpen(store, month) { if (db.prepare("SELECT 1 FROM locks WHERE store = ? AND month = ? AND status = '鎖定'").get(store, month)) throw E('LOCKED'); }
  function frequentList(store) {
    return db.prepare("SELECT subject, name, count, last_used FROM frequent WHERE store = ? AND subject <> '' AND name <> '' ORDER BY last_used DESC, count DESC, rowid")
      .all(store).map((f) => ({ subject: String(f.subject), name: String(f.name), count: Number(f.count) || 0, lastUsed: String(f.last_used || '') }));
  }
  function bumpFrequent(store, subject, name) {
    db.prepare(`INSERT INTO frequent (store, subject, name, count, last_used) VALUES (?, ?, ?, 1, ?)
      ON CONFLICT(store, subject, name) DO UPDATE SET count = count + 1, last_used = excluded.last_used`).run(store, subject, name, stamp());
  }
  const rowsOfMonth = (store, month) => db.prepare('SELECT * FROM rows WHERE store = ? AND substr(date, 1, 7) = ? ORDER BY rowid').all(store, month);
  function findRow(store, id) {
    const r = typeof id === 'string' ? db.prepare('SELECT * FROM rows WHERE id = ? AND store = ?').get(id, store) : null;
    if (!r) throw E('NOT_FOUND');
    return r;
  }
  const subjects = (key) => { try { const a = JSON.parse(getSetting(db, key) || '[]'); return Array.isArray(a) ? a.map(String) : []; } catch (e) { return []; } };
  const storeName = () => getSetting(db, 'store') || '新竹光復';
  // 對外顯示的店別：legacy 維持原本的店名（行為不變），其他店直接用門市代號
  const label = (store) => (store === LEGACY ? storeName() : store);
  const api = (r, withVoid) => toApi(r, withVoid, label(r.store));

  // ---------- 八個動作 ----------
  function bootstrap(req, store) {
    const out = {
      settings: { store: label(store), expenseSubjects: subjects('expense_subjects'), incomeSubjects: subjects('income_subjects') },
      frequent: frequentList(store), lockedMonths: lockedMonths(store)
    };
    if (req && req.month) { out.rows = rowsOfMonth(store, String(req.month)).map((r) => api(r, true)); out.month = req.month; }
    return out;
  }
  function list(req, store) { return { rows: rowsOfMonth(store, String(req.month)).map((r) => api(r, true)) }; }

  function create(req, store) {
    // 冪等：同一個 clientToken 永遠只會有一筆帳（永久保存，不是 6 小時快取）
    let tokenKey = '';
    if (req.clientToken) {
      tokenKey = String(req.clientToken).slice(0, 120);
      const seen = db.prepare('SELECT row_id FROM create_tokens WHERE store = ? AND token = ?').get(store, tokenKey);
      const hit = seen && db.prepare('SELECT * FROM rows WHERE id = ?').get(seen.row_id);
      if (hit) return { row: api(hit, false), frequent: frequentList(store), duplicate: true };   // 不再寫入、不再 bumpFrequent
    }
    if (!validDate(req.date)) throw E('BAD_INPUT');
    const month = monthOf(req.date);
    assertOpen(store, month);
    if (!req.date || !req.subject || !req.name || !(Number(req.amount) > 0)) throw E('BAD_INPUT');
    if (req.kind !== '支出' && req.kind !== '收入') throw E('BAD_INPUT');
    const amountInt = Math.round(Number(req.amount));
    if (!validAmount(amountInt)) throw E('BAD_INPUT');
    const subject = cleanText(req.subject), name = cleanText(req.name);

    const monthRows = rowsOfMonth(store, month);
    let seq = 0;
    monthRows.forEach((r) => { if (r.kind === req.kind && r.seq > seq) seq = r.seq; });
    const t = splitTax(amountInt, req.hasInvoice);
    // 單號是全域主鍵（所有門市共用同一個月份前綴），往後找空號；第 1000 筆起單號變四位數，迴圈有上限
    let n = monthRows.length + 1, tries = 0;
    while (db.prepare('SELECT 1 FROM rows WHERE id = ?').get(idOf(month, n))) {
      n++;
      if (++tries > ID_SCAN_LIMIT) throw E('SERVER_ERROR');
    }
    const id = idOf(month, n);

    let photoUrl = '', photoFile = '', warning = null;
    if (req.photoBase64) {
      const token = crypto.randomBytes(16).toString('hex');
      try {
        const b64 = String(req.photoBase64).replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new Error('bad base64');
        const buf = Buffer.from(b64, 'base64');
        if (!buf.length) throw new Error('empty');
        putPhoto(photoDir, token, buf);
        photoFile = token;
        photoUrl = cfg.PUBLIC_BASE + '/photo/' + token + '.jpg';
      } catch (e) { warning = 'PHOTO_FAIL'; }   // 照片失敗不能害這筆帳記不成
    }
    const row = {
      id, store, date: req.date, kind: req.kind, subject, name,
      amount: amountInt, has_invoice: req.hasInvoice ? 1 : 0, net: t.net, tax: t.tax, seq: seq + 1,
      photo: photoUrl, author: '店長', created_at: stamp(), status: '正常'
    };
    try {
      db.prepare(`INSERT INTO rows (id, store, date, kind, subject, name, amount, has_invoice, net, tax, seq, photo, author, created_at, status, photo_file)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.id, row.store, row.date, row.kind, row.subject, row.name, row.amount, row.has_invoice,
        row.net, row.tax, row.seq, row.photo, row.author, row.created_at, row.status, photoFile);
      bumpFrequent(store, row.subject, row.name);
      if (tokenKey) db.prepare('INSERT INTO create_tokens (store, token, row_id, created_at) VALUES (?,?,?,?)').run(store, tokenKey, id, row.created_at);
    } catch (e) {
      if (photoFile) { try { fs.unlinkSync(path.join(photoDir, photoFile + '.jpg')); } catch (e2) { /* 沒檔案 */ } }
      throw e;
    }
    const out = { row: api(row, false), frequent: frequentList(store) };
    if (warning) out.warning = warning;
    return out;
  }

  function update(req, store) {
    const target = findRow(store, req.id);
    if (target.status === '作廢') throw E('BAD_INPUT');   // 已作廢的帳不可再改（作廢是留痕，不是草稿）
    assertOpen(store, monthOf(target.date));
    const date = req.date || target.date;
    if (!validDate(date)) throw E('BAD_INPUT');
    assertOpen(store, monthOf(date));   // 目標月份已鎖：先擋（LOCKED）
    // 跨月修改一律擋：收據編號（#N）與單號前綴都跟月份綁在一起，悄悄搬家會讓新月份編號重複、原月份留下無痕跡的跳號。
    // 要換月份請作廢這筆、到正確月份重記（作廢有留痕、新月份取新編號）。
    if (monthOf(date) !== monthOf(target.date)) throw E('BAD_INPUT');
    const amount = req.amount !== undefined ? Math.round(Number(req.amount)) : target.amount;
    const hasInvoice = req.hasInvoice !== undefined ? !!req.hasInvoice : !!target.has_invoice;
    const kind = req.kind || target.kind;
    if (!validAmount(amount) || (kind !== '支出' && kind !== '收入')) throw E('BAD_INPUT');
    if (kind !== target.kind) throw E('BAD_INPUT');   // 收支別不可改：科目與收據編號都跟收支別走
    const subject = req.subject ? cleanText(req.subject) : target.subject;
    // 科目要在目前設定的清單內；沒改科目（沿用原帳的科目）不查——會計刪掉或改名某科目後，舊帳仍可改其他欄位
    if (subject !== target.subject && subjects(kind === '收入' ? 'income_subjects' : 'expense_subjects').indexOf(subject) < 0) throw E('BAD_INPUT');
    const t = splitTax(amount, hasInvoice);
    db.prepare('UPDATE rows SET date = ?, kind = ?, subject = ?, name = ?, amount = ?, has_invoice = ?, net = ?, tax = ? WHERE id = ?')
      .run(date, kind, subject, req.name ? cleanText(req.name) : target.name, amount, hasInvoice ? 1 : 0, t.net, t.tax, target.id);
    return { row: api(findRow(store, req.id), true) };
  }

  // 作廢：只改狀態，資料列永遠留著
  function voidRow(req, store) {
    const target = findRow(store, req.id);
    assertOpen(store, monthOf(target.date));
    if (target.status === '作廢') throw E('BAD_INPUT');   // 已作廢不可再作廢：不蓋掉原本的原因與時間（與會計通道 adminVoid 一致）
    const reason = req.reason ? String(req.reason) : '';
    if (reason.length > 200) throw E('BAD_INPUT');
    db.prepare("UPDATE rows SET status = '作廢', voided_at = ?, void_reason = ? WHERE id = ?").run(stamp(), reason, target.id);
    return { row: api(findRow(store, req.id), true) };
  }

  function lock(req, store) {
    if (typeof req.month !== 'string' || !MONTH_RE.test(req.month)) throw E('BAD_INPUT');
    db.prepare("INSERT OR IGNORE INTO locks (store, month, status, locked_at, locked_by, locked_via) VALUES (?, ?, '鎖定', ?, '店長', 'store')").run(store, req.month, stamp());
    return { lockedMonths: lockedMonths(store) };
  }
  function unlock(req, store) {
    const cur = db.prepare('SELECT locked_via FROM locks WHERE store = ? AND month = ?').get(store, String(req.month));
    if (cur && cur.locked_via === 'acct') throw E('LOCKED_BY_ACCT');   // 會計鎖的月份，店長通道不能解
    db.prepare('DELETE FROM locks WHERE store = ? AND month = ?').run(store, String(req.month));
    return { lockedMonths: lockedMonths(store) };
  }

  // 損益系統唯讀端點：獨立金鑰 PNL_KEY，不走通行碼。長度不同或型別錯一律 AUTH；長度相同才逐位元常數時間比對
  function assertPnlKey(key) {
    const real = cfg.PNL_KEY;
    if (!real || typeof key !== 'string') throw E('AUTH');
    const a = Buffer.from(key), b = Buffer.from(real);
    if (a.byteLength !== b.byteLength || !crypto.timingSafeEqual(a, b)) throw E('AUTH');   // 先比位元組長度，多位元組字元不會丟 RangeError
  }
  function pnlSummary(req) {
    assertPnlKey(req.key);
    const month = req.month;
    if (typeof month !== 'string' || !MONTH_RE.test(month)) throw E('BAD_INPUT');
    let store = LEGACY;   // 不帶 store＝光復（舊行為，損益系統不用同時改）
    if (req.store !== undefined && req.store !== null && req.store !== '') {
      if (typeof req.store !== 'string' || !STORE_CODE_RE.test(req.store)) throw E('BAD_INPUT');
      store = req.store;
    }
    const rows = rowsOfMonth(store, month).filter((r) => r.status !== '作廢');
    const expense = {}, income = {};
    let skipped = 0;
    rows.forEach((r) => {
      if (typeof r.amount !== 'number' || !isFinite(r.amount)) { skipped++; return; }
      const bucket = r.kind === '收入' ? income : expense;
      bucket[r.subject] = (bucket[r.subject] || 0) + r.amount;
    });
    return { month, store: label(store), expense, income, rows: rows.length, skipped, locked: lockedMonths(store).indexOf(month) >= 0 };
  }

  // ---------- 設定頁（會計）----------
  const adminView = () => ({ store: storeName(), expenseSubjects: subjects('expense_subjects'), incomeSubjects: subjects('income_subjects') });
  function adminGet() { return adminView(); }   // 永不回任何通行碼或雜湊
  // 會計跨店查帳：只用管理通行碼。店別清單＝有帳或有月結的店＋光復
  function adminStores() {
    const codes = new Set([LEGACY]);
    db.prepare('SELECT DISTINCT store FROM rows').all().forEach((r) => codes.add(r.store));
    db.prepare('SELECT DISTINCT store FROM locks').all().forEach((r) => codes.add(r.store));
    return { stores: [...codes].filter((c) => STORE_CODE_RE.test(c)).sort((a, b) => (a === LEGACY ? -1 : b === LEGACY ? 1 : a < b ? -1 : 1)).map((c) => ({ code: c, name: label(c) })) };
  }
  function adminList(req) {
    if (typeof req.store !== 'string' || !STORE_CODE_RE.test(req.store) || typeof req.month !== 'string' || !MONTH_RE.test(req.month)) throw E('BAD_INPUT');
    const lk = db.prepare("SELECT locked_by, locked_via FROM locks WHERE store = ? AND month = ? AND status = '鎖定'").get(req.store, req.month);
    return { store: req.store, name: label(req.store), month: req.month, rows: rowsOfMonth(req.store, req.month).map((r) => api(r, true)), locked: !!lk,
      lockedBy: lk ? lk.locked_by || '' : '', lockedVia: lk ? lk.locked_via || '' : '' };
  }   // 永不回任何通行碼或雜湊
  function cleanSubjects(v) {
    if (!Array.isArray(v) || v.length === 0 || v.length > 100) throw E('BAD_INPUT');
    const out = [];
    v.forEach((s) => {
      if (typeof s !== 'string') throw E('BAD_INPUT');
      const t = s.trim();
      if (!t || t.length > 30) throw E('BAD_INPUT');
      if (out.indexOf(t) < 0) out.push(t);
    });
    return out;
  }
  const cleanPass = (p) => { if (typeof p !== 'string' || p.length < 4 || p.length > 200) throw E('BAD_INPUT'); return p; };
  function adminSave(req) {
    const exp = req.expenseSubjects !== undefined ? cleanSubjects(req.expenseSubjects) : null;
    const inc = req.incomeSubjects !== undefined ? cleanSubjects(req.incomeSubjects) : null;
    const sp = req.newStorePass !== undefined && req.newStorePass !== null && req.newStorePass !== '' ? cleanPass(req.newStorePass) : null;
    const ap = req.newAdminPass !== undefined && req.newAdminPass !== null && req.newAdminPass !== '' ? cleanPass(req.newAdminPass) : null;
    if (exp) setSetting(db, 'expense_subjects', JSON.stringify(exp));
    if (inc) setSetting(db, 'income_subjects', JSON.stringify(inc));
    if (sp) setStorePass(db, sp);
    if (ap) setAdminPass(db, ap);
    return adminView();
  }

  // ---------- 管理系統（會計）通道專用：只能走 adminKey ----------
  function adminLog(req, action, store, month, rowId, detail) {
    db.prepare('INSERT INTO admin_log (at, operator, action, store, month, row_id, detail) VALUES (?,?,?,?,?,?,?)')
      .run(stamp(), req.operator, action, store || '', month || '', rowId || '', detail || '');
  }
  const needStore = (req) => { if (typeof req.store !== 'string' || !STORE_CODE_RE.test(req.store)) throw E('BAD_INPUT'); return req.store; };
  const needMonth = (req) => { if (typeof req.month !== 'string' || !MONTH_RE.test(req.month)) throw E('BAD_INPUT'); return req.month; };
  function adminLocks(req) {
    const store = needStore(req);
    const locks = db.prepare('SELECT month, status, locked_at, locked_by, locked_via FROM locks WHERE store = ? ORDER BY month DESC').all(store)
      .map((l) => ({ month: l.month, status: l.status, lockedAt: l.locked_at, lockedBy: l.locked_by || '', lockedVia: l.locked_via || '' }));
    return { store, locks };
  }
  function adminVoid(req) {
    const store = needStore(req);
    const reason = typeof req.reason === 'string' ? req.reason.trim() : '';
    if (reason.length < 1 || reason.length > 200) throw E('BAD_INPUT');
    const target = findRow(store, req.id);
    if (target.status === '作廢') throw E('BAD_INPUT');
    assertOpen(store, monthOf(target.date));
    db.prepare("UPDATE rows SET status = '作廢', voided_at = ?, void_reason = ?, voided_by = ? WHERE id = ?").run(stamp(), reason, req.operator, target.id);
    adminLog(req, 'adminVoid', store, monthOf(target.date), target.id, reason);
    return { ok: true };
  }
  function adminLock(req) {
    const store = needStore(req), month = needMonth(req);
    const cur = db.prepare('SELECT locked_via FROM locks WHERE store = ? AND month = ?').get(store, month);
    let detail = '';
    if (!cur) db.prepare("INSERT INTO locks (store, month, status, locked_at, locked_by, locked_via) VALUES (?, ?, '鎖定', ?, ?, 'acct')").run(store, month, stamp(), req.operator);
    else if (cur.locked_via !== 'acct') {   // 接手：店長（或舊資料）鎖的月份改成會計鎖，之後只有會計能解
      db.prepare("UPDATE locks SET status = '鎖定', locked_at = ?, locked_by = ?, locked_via = 'acct' WHERE store = ? AND month = ?").run(stamp(), req.operator, store, month);
      detail = '由店長鎖定改為會計鎖定';
    }
    adminLog(req, 'adminLock', store, month, '', detail);
    return { ok: true };
  }
  function adminUnlock(req) {
    const store = needStore(req), month = needMonth(req);
    const cur = db.prepare('SELECT locked_by, locked_via FROM locks WHERE store = ? AND month = ?').get(store, month);
    db.prepare('DELETE FROM locks WHERE store = ? AND month = ?').run(store, month);
    adminLog(req, 'adminUnlock', store, month, '', cur ? (cur.locked_via || 'legacy') + ':' + (cur.locked_by || '') : 'not-locked');
    return { ok: true };
  }
  const CHANNEL_ACTIONS = { adminStores, adminList, adminLocks, adminGet, adminSave: null, adminVoid, adminLock, adminUnlock };
  function channelSave(req) {
    const out = adminSave(req);
    adminLog(req, 'adminSave', '', '', '', JSON.stringify({ expense: req.expenseSubjects !== undefined ? out.expenseSubjects.length : null, income: req.incomeSubjects !== undefined ? out.incomeSubjects.length : null }));
    return { ok: true };
  }
  CHANNEL_ACTIONS.adminSave = channelSave;

  const STORE_ACTIONS = { bootstrap, list, create, update, void: voidRow, lock, unlock };
  const ADMIN_ACTIONS = { adminGet, adminSave, adminStores, adminList };
  const WRITES = new Set(['create', 'update', 'void', 'lock', 'unlock', 'adminSave', 'adminVoid', 'adminLock', 'adminUnlock']);
  const readonly = () => fs.existsSync(readonlyFile);

  // 入口：回傳 {ok:true,...} 或 {ok:false,error}；HTTP 層永遠 200。寫入包 transaction（單一行程依序執行）。
  // svc＝{ key, code }：HTTP 標頭 X-Store-Key／X-Store-Code。STORE_SVC_KEY 未設時整個忽略（行為與舊版完全相同）。
  function dispatch(req, ip, svc) {
    try {
      if (!req || typeof req !== 'object' || Array.isArray(req)) throw E('BAD_INPUT');
      const action = req.action;
      const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
      const viaKey = !!cfg.STORE_SVC_KEY && !!svc && typeof svc.key === 'string' && svc.key !== '';
      let fn, store = LEGACY;
      if (has(req, 'adminKey')) {
        // 管理系統（會計）通道：金鑰錯＝AUTH_FAIL（計入失敗鎖）；未設 ADMIN_SVC_KEY＝通道關，一律失敗
        auth.checkKey(req.adminKey, cfg.ADMIN_SVC_KEY, ip);
        if (typeof action !== 'string' || !has(CHANNEL_ACTIONS, action)) throw E('FORBIDDEN');
        const op = typeof req.operator === 'string' ? req.operator.trim() : '';
        if (op.length < 1 || op.length > 60) throw E('BAD_INPUT');
        if (req.newStorePass !== undefined || req.newAdminPass !== undefined) throw E('BAD_INPUT');   // 通道不准改通行碼
        req = Object.assign({}, req, { operator: op });
        fn = CHANNEL_ACTIONS[action];
      } else if (viaKey) {
        auth.checkKey(svc.key, cfg.STORE_SVC_KEY, ip);   // 金鑰錯：AUTH_FAIL（計入失敗鎖）
        // 只放行門市端動作；會計／損益動作用金鑰一律拒絕
        if (action === 'pnlSummary' || has(ADMIN_ACTIONS, action) || has(CHANNEL_ACTIONS, action)) throw E('FORBIDDEN');
        fn = has(STORE_ACTIONS, action) ? STORE_ACTIONS[action] : null;
        if (!fn) throw E('BAD_INPUT');
        if (typeof svc.code !== 'string' || !STORE_CODE_RE.test(svc.code)) throw E('BAD_INPUT');
        store = svc.code;
      } else if (action === 'pnlSummary') fn = pnlSummary;
      else if (has(ADMIN_ACTIONS, action)) {
        if (cfg.ADMIN_LOGIN_OFF) throw E('MOVED_TO_DZY');   // 管理通行碼退場：不論碼對不對
        auth.checkAdmin(req.adminPass, ip);
        fn = ADMIN_ACTIONS[action];
      } else {
        if (cfg.STORE_LOGIN_OFF && has(STORE_ACTIONS, action)) throw E('MOVED_TO_STORE_OPS');   // 店長通行碼登入關閉：不論碼對不對
        auth.checkStore(req.pass, ip);
        fn = has(STORE_ACTIONS, action) ? STORE_ACTIONS[action] : null;
        if (!fn) throw E('BAD_INPUT');
      }
      if (WRITES.has(action)) {
        if (readonly()) throw E('READONLY');
        const out = db.tx(() => fn(req, store));
        out.ok = true;
        return out;
      }
      const out = fn(req, store);
      out.ok = true;
      return out;
    } catch (err) {
      if (err instanceof ActionError || err instanceof AuthError) return { ok: false, error: err.code };
      if (log) log('internal-error ' + String(err && err.code || err && err.name || 'unknown'));   // 不記 message，免得夾帶資料
      return { ok: false, error: 'SERVER_ERROR' };
    }
  }

  return { dispatch, splitTax };
}

/* 與 Code.gs 的差異（刻意）：
 * 1. clientToken 存 create_tokens 永久保存（舊版快取 6 小時）。
 * 2. frequent 依 last_used 由新到舊、再依 count 排序（舊版為試算表列序）。
 * 3. create/update 多檢查：date 必須 YYYY-MM-DD、kind 必須 支出／收入、update 的 amount 必須 >0，否則 BAD_INPUT（舊版會寫入髒資料）。
 * 4. lock 的 month 必須 YYYY-MM，否則 BAD_INPUT。
 * 5. 單號撞號時往後找空號（id 是主鍵不能重複）；序號到 1000 起單號自然變四位數（舊版／先前版本會變 000 並無窮迴圈），找空號有上限。
 *    update 不再允許跨月改日期、改收支別、改已作廢的帳；void 不可重複作廢；日期必須真的存在（2000～2100 年）；改成別的科目時要在設定清單內。
 * 6. 照片存本機 photos/<token>.jpg，網址由 PUBLIC_BASE 組成。
 * 7. 新增錯誤碼 AUTH_LOCKED／READONLY／SERVER_ERROR；舊版 BUSY_TRY_AGAIN 不再出現（單一行程依序處理）。
 */
module.exports = { createActions, splitTax, ActionError, toApi };
