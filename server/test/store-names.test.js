'use strict';
// 會計的門市下拉直接顯示代號（2026-12-30：MZTJS）：adminStores 的 name 帶店名；其他輸出不變
const { test } = require('node:test');
const assert = require('node:assert');
const { setup, ADMIN } = require('./helpers');

test('adminStores：認得的代號顯示店名，不認得的照舊顯示代號，舊資料那家照舊用設定的店名；明細的 store 欄不變', () => {
  const s = setup({});
  try {
    const ins = s.db.prepare("INSERT INTO locks (store, month, status, locked_at) VALUES (?, '2026-11', '鎖定', '')");
    for (const c of ['MZTJS', 'CF', 'BBB', 'CONSTRUCTOR']) ins.run(c);
    s.db.prepare("INSERT INTO rows (id, store, date, kind, subject, name, amount) VALUES ('r1','MZTJS','2026-11-03','支出','瓦斯','桶裝瓦斯',100)").run();
    const st = s.actions.dispatch({ action: 'adminStores', adminPass: ADMIN }, '9.9.9.9');
    assert.deepStrictEqual(st.stores, [
      { code: 'MDGF', name: '新竹光復' }, { code: 'BBB', name: 'BBB' }, { code: 'CF', name: '中央廚房' },
      { code: 'CONSTRUCTOR', name: 'CONSTRUCTOR' }, { code: 'MZTJS', name: '墨竹亭金山' },
    ]);
    const l = s.actions.dispatch({ action: 'adminList', adminPass: ADMIN, store: 'MZTJS', month: '2026-11' }, '9.9.9.9');
    assert.strictEqual(l.ok, true);
    assert.strictEqual(l.name, '墨竹亭金山');
    assert.strictEqual(l.store, 'MZTJS');
    assert.strictEqual(l.rows[0].store, 'MZTJS', '明細的 store 欄照舊');
  } finally { s.cleanup(); }
});
