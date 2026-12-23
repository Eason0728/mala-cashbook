'use strict';
// fx1223-cash：單月 1000 筆單號、日期驗證、跨月修改、已作廢不可改、科目與收支別驗證
const { test } = require('node:test');
const assert = require('node:assert');
const { setup } = require('./helpers');

const mk = (o) => Object.assign({ date: '2030-05-15', kind: '支出', subject: '瓦斯', name: '桶裝瓦斯', amount: 100, hasInvoice: false }, o || {});
const insertRow = (s, id, store, date, kind, seq) => s.db.prepare(
  "INSERT INTO rows (id, store, date, kind, subject, name, amount, seq, created_at) VALUES (?, ?, ?, ?, '瓦斯', 'x', 1, ?, 't')").run(id, store, date, kind || '支出', seq || 1);

// ---------- 1. 單月 1000 筆 ----------
test('單號：第 999、1000、1001、1500 筆；三位數單號不變、四位起自然進位、不重複、不回 000', () => {
  const s = setup();
  try {
    const idStr = (i) => '2030-05-' + (i < 1000 ? String(i).padStart(3, '0') : String(i));
    // 前 997 筆直接寫庫（模擬既有帳，單號為三位數、seq 連號），之後的每一筆都走真的 create
    s.db.prepare('BEGIN').run();
    for (let i = 1; i <= 997; i++) insertRow(s, idStr(i), s.db.legacyStore, '2030-05-02', '支出', i);
    s.db.prepare('COMMIT').run();
    const got = {};
    for (let i = 998; i <= 1003; i++) {
      const r = s.call('create', mk());
      assert.strictEqual(r.ok, true, '第 ' + i + ' 筆：' + JSON.stringify(r));
      got[i] = r.row;
      assert.strictEqual(r.row.seq, i);
    }
    assert.strictEqual(got[998].id, '2030-05-998');
    assert.strictEqual(got[999].id, '2030-05-999');     // 第 999 筆
    assert.strictEqual(got[1000].id, '2030-05-1000');   // 第 1000 筆：先前會變成 -000
    assert.strictEqual(got[1001].id, '2030-05-1001');   // 第 1001 筆：先前整個服務卡死
    // 衝到 1500 筆
    s.db.prepare('BEGIN').run();
    for (let i = 1004; i <= 1499; i++) insertRow(s, idStr(i), s.db.legacyStore, '2030-05-02', '支出', i);
    s.db.prepare('COMMIT').run();
    const r1500 = s.call('create', mk());
    assert.deepStrictEqual([r1500.ok, r1500.row.id, r1500.row.seq], [true, '2030-05-1500', 1500]);
    const ids = s.db.prepare("SELECT id FROM rows ORDER BY rowid").all().map((r) => r.id);
    assert.strictEqual(ids.length, 1500);
    assert.strictEqual(new Set(ids).size, 1500);
    assert.ok(ids.every((x) => !/-000$/.test(x)));
    assert.ok(ids.slice(0, 999).every((x) => /^2030-05-\d{3}$/.test(x)), '1～999 的單號維持三位數');
    // 清單順序（依寫入順序）與收據編號不受影響
    const rows = s.call('list', { month: '2030-05' }).rows;
    assert.deepStrictEqual(rows.map((r) => r.id), ids);
    assert.deepStrictEqual(rows.map((r) => r.seq), ids.map((_, i) => i + 1));
    // 四位數單號的帳照樣能改、能作廢；損益彙總與匯出排序（日期＋收據編號）不受影響
    assert.strictEqual(s.call('update', { id: '2030-05-1000', amount: 5 }).row.amount, 5);
    assert.strictEqual(s.call('void', { id: '2030-05-1001', reason: 'r' }).row.status, '作廢');
    const pnl = s.actions.dispatch({ action: 'pnlSummary', key: require('./helpers').PNL, month: '2030-05' });
    assert.strictEqual(pnl.rows, 1499);
  } finally { s.cleanup(); }
});

test('單號：多店合計超過 999 筆（單號是全域主鍵）也不卡死、不重複', () => {
  const s = setup();
  try {
    // 另一店先佔走 001～1002（含跨過 1000 的範圍），光復店再記帳要跳過這些號碼
    const tx = s.db.prepare('BEGIN'); tx.run();
    for (let i = 1; i <= 1002; i++) insertRow(s, '2030-05-' + (i < 1000 ? String(i).padStart(3, '0') : String(i)), 'ZZZ', '2030-05-02', '支出', i);
    s.db.prepare('COMMIT').run();
    const a = s.call('create', mk()), b = s.call('create', mk());
    assert.deepStrictEqual([a.ok, a.row.id, a.row.seq], [true, '2030-05-1003', 1]);
    assert.deepStrictEqual([b.ok, b.row.id, b.row.seq], [true, '2030-05-1004', 2]);
  } finally { s.cleanup(); }
});

test('單號：找空號有上限，空號找不到時回 SERVER_ERROR 而不是無窮迴圈', () => {
  const s = setup();
  try {
    s.db.prepare('BEGIN').run();
    const ins = s.db.prepare("INSERT INTO rows (id, store, date, kind, subject, name, amount, seq, created_at) VALUES (?, 'ZZZ', '2030-05-02', '支出', 's', 'x', 1, 1, 't')");
    for (let i = 1; i <= 100002; i++) ins.run('2030-05-' + (i < 1000 ? String(i).padStart(3, '0') : String(i)));
    s.db.prepare('COMMIT').run();
    const t0 = Date.now();
    const r = s.call('create', mk());
    assert.deepStrictEqual(r, { ok: false, error: 'SERVER_ERROR' });
    assert.ok(Date.now() - t0 < 20000, '必須在時限內回來');
    assert.strictEqual(s.db.prepare("SELECT COUNT(*) c FROM rows WHERE store <> 'ZZZ'").get().c, 0);   // 沒有寫入半筆
    // 別的月份不受影響
    assert.strictEqual(s.call('create', mk({ date: '2030-06-01' })).row.id, '2030-06-001');
  } finally { s.cleanup(); }
});

// ---------- 3. 日期驗證 ----------
test('日期必須真的存在：2/31、13 月、0 月、0000 年、2101 年、非字串都 BAD_INPUT（create 與 update）；閏日與月底可', () => {
  const s = setup();
  try {
    const r = s.call('create', mk()).row;
    for (const d of ['2031-02-31', '2031-02-29', '2031-13-01', '2031-00-10', '2031-04-31', '2031-05-00', '0000-01-01', '1999-12-31', '2101-01-01', '9999-12-31', '2031-5-1', '', null, 20310101]) {
      assert.deepStrictEqual(s.call('create', mk({ date: d })), { ok: false, error: 'BAD_INPUT' }, 'create ' + d);
    }
    for (const d of ['2030-05-32', '2030-05-00', '2030-13-15', 20300515, {}]) {
      assert.strictEqual(s.call('update', { id: r.id, date: d }).error, 'BAD_INPUT', 'update ' + JSON.stringify(d));
    }
    assert.strictEqual(s.call('create', mk({ date: '2032-02-29' })).ok, true);   // 閏年
    assert.strictEqual(s.call('create', mk({ date: '2030-05-31' })).ok, true);
    assert.strictEqual(s.call('create', mk({ date: '2000-01-01' })).ok, true);
    assert.strictEqual(s.call('create', mk({ date: '2100-12-31' })).ok, true);
    assert.strictEqual(s.call('update', { id: r.id, date: '2030-05-31' }).row.date, '2030-05-31');
    assert.strictEqual(s.db.prepare("SELECT COUNT(*) c FROM rows WHERE date LIKE '2031%' OR date LIKE '0000%' OR date LIKE '9999%'").get().c, 0);
  } finally { s.cleanup(); }
});

// ---------- 2. 跨月修改 ----------
test('跨月修改：擋下，單號、收據編號、日期、原月份帳都不動；同月內改日期仍可', () => {
  const s = setup();
  try {
    const a1 = s.call('create', mk({ date: '2030-05-05' })).row, a2 = s.call('create', mk({ date: '2030-05-06' })).row;
    const b1 = s.call('create', mk({ date: '2030-06-01' })).row, b2 = s.call('create', mk({ date: '2030-06-02' })).row;
    const u = s.call('update', { id: a1.id, date: '2030-06-20' });
    assert.deepStrictEqual(u, { ok: false, error: 'BAD_INPUT' });
    const rowsA = s.call('list', { month: '2030-05' }).rows, rowsB = s.call('list', { month: '2030-06' }).rows;
    assert.deepStrictEqual(rowsA.map((r) => [r.id, r.seq, r.date]), [[a1.id, 1, '2030-05-05'], [a2.id, 2, '2030-05-06']]);
    assert.deepStrictEqual(rowsB.map((r) => [r.id, r.seq]), [[b1.id, 1], [b2.id, 2]]);
    // 往前跨年也一樣
    assert.strictEqual(s.call('update', { id: a1.id, date: '2029-12-31' }).error, 'BAD_INPUT');
    // 同月內改日期正常，單號與收據編號不動
    const ok = s.call('update', { id: a1.id, date: '2030-05-28' }).row;
    assert.deepStrictEqual([ok.id, ok.seq, ok.date], [a1.id, 1, '2030-05-28']);
    // 作廢後到正確月份重記：新月份取新編號（#3），原月份留有作廢痕跡
    s.call('void', { id: a1.id, reason: '日期記錯月份' });
    const re = s.call('create', mk({ date: '2030-06-20' })).row;
    assert.deepStrictEqual([re.id, re.seq], ['2030-06-003', 3]);
    assert.strictEqual(s.call('list', { month: '2030-05' }).rows[0].status, '作廢');
  } finally { s.cleanup(); }
});

test('跨月修改到已鎖月份：回 LOCKED（鎖月優先）；原月份已鎖也 LOCKED', () => {
  const s = setup();
  try {
    const a = s.call('create', mk({ date: '2030-05-05' })).row;
    s.call('create', mk({ date: '2030-06-05' }));
    s.call('lock', { month: '2030-06' });
    assert.strictEqual(s.call('update', { id: a.id, date: '2030-06-10' }).error, 'LOCKED');
    assert.strictEqual(s.call('list', { month: '2030-05' }).rows[0].date, '2030-05-05');
    s.call('unlock', { month: '2030-06' });
    s.call('lock', { month: '2030-05' });
    assert.strictEqual(s.call('update', { id: a.id, date: '2030-05-06' }).error, 'LOCKED');
    assert.strictEqual(s.call('update', { id: a.id, date: '2030-06-06' }).error, 'LOCKED');
  } finally { s.cleanup(); }
});

// ---------- 3. 已作廢、收支別、科目 ----------
test('已作廢的帳：不可改金額／任何欄位，不可再作廢（原因與時間不被蓋掉）；單號不可重用', () => {
  const s = setup();
  try {
    const r = s.call('create', mk()).row;
    s.clock.ms += 60000;
    const v = s.call('void', { id: r.id, reason: '第一次原因' }).row;
    assert.strictEqual(v.status, '作廢');
    s.clock.ms += 60000;
    assert.strictEqual(s.call('update', { id: r.id, amount: 99999 }).error, 'BAD_INPUT');
    assert.strictEqual(s.call('update', { id: r.id, name: '改名' }).error, 'BAD_INPUT');
    assert.strictEqual(s.call('void', { id: r.id, reason: '第二次' }).error, 'BAD_INPUT');
    assert.strictEqual(s.call('void', { id: r.id }).error, 'BAD_INPUT');
    const now = s.call('list', { month: '2030-05' }).rows[0];
    assert.deepStrictEqual([now.amount, now.name, now.voidReason, now.voidedAt, now.status], [100, '桶裝瓦斯', '第一次原因', v.voidedAt, '作廢']);
    assert.strictEqual(s.call('create', mk()).row.id, '2030-05-002');   // 作廢的單號仍占著，不重用
  } finally { s.cleanup(); }
});

test('修改時收支別與科目：不可改收支別；改成清單外的科目擋、清單內可；沿用已被會計刪掉的舊科目照樣可改其他欄位', () => {
  const s = setup();
  try {
    const r = s.call('create', mk()).row;
    assert.strictEqual(s.call('update', { id: r.id, kind: '收入' }).error, 'BAD_INPUT');
    assert.strictEqual(s.call('update', { id: r.id, kind: '收入', subject: '回收收入' }).error, 'BAD_INPUT');
    assert.strictEqual(s.call('update', { id: r.id, kind: '亂寫' }).error, 'BAD_INPUT');
    assert.strictEqual(s.call('update', { id: r.id, kind: '支出', amount: 120 }).row.amount, 120);   // 帶同樣的收支別沒事
    assert.strictEqual(s.call('update', { id: r.id, subject: '不存在的科目X' }).error, 'BAD_INPUT');
    assert.strictEqual(s.call('update', { id: r.id, subject: '回收收入' }).error, 'BAD_INPUT');   // 收入科目不能掛在支出帳
    assert.strictEqual(s.call('update', { id: r.id, subject: '水電' }).row.subject, '水電');
    // 會計把「水電」從支出科目刪掉：帳上留著舊科目，改金額（前端會連科目一起送回原值）仍成功，且科目不變
    s.actions.dispatch({ action: 'adminSave', adminPass: 'admin-pass-1', expenseSubjects: ['瓦斯', '雜支'] }, '2.2.2.2');
    const u = s.call('update', { id: r.id, subject: '水電', amount: 130 });
    assert.deepStrictEqual([u.ok, u.row.subject, u.row.amount], [true, '水電', 130]);
    assert.strictEqual(s.call('update', { id: r.id, subject: '另一個已刪科目' }).error, 'BAD_INPUT');   // 改成別的已刪科目不行
    assert.strictEqual(s.call('update', { id: r.id, subject: '雜支' }).row.subject, '雜支');
    // 沒送收支別／科目＝維持
    const u2 = s.call('update', { id: r.id, name: '新名' }).row;
    assert.deepStrictEqual([u2.kind, u2.subject], ['支出', '雜支']);
  } finally { s.cleanup(); }
});
