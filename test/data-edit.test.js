'use strict';
/**
 * 產生 SQL 與資料編輯：用假的 ctx 啟用 backend/index.js，連到真正的 Oracle 執行。
 * 環境變數與 test/oracle.test.js 相同，沒有設定時略過。會建立 TDX_E_ 開頭的暫時資料表，結束時刪除。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const ext = require('../backend/index.js');

const { ORACLE_TEST_CONNECT: connectString, ORACLE_TEST_USER: user, ORACLE_TEST_PASSWORD: password } = process.env;
const skip = !(connectString && user && password) && '沒有設定 ORACLE_TEST_CONNECT / ORACLE_TEST_USER / ORACLE_TEST_PASSWORD';

function fakeCtx() {
  const store = new Map();
  const handlers = new Map();
  const settings = {};
  const log = () => {};
  return {
    handlers, settings,
    subscriptions: [],
    storage: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => { store.set(k, v); } },
    build() {
      return {
        subscriptions: this.subscriptions, storage: this.storage, log: { info: log, warn: log, error: log },
        settings: { get: (k, d) => settings[k] ?? d, update: async (k, v) => { settings[k] = v; }, onDidChange: () => ({ dispose() {} }) },
        ui: { handle: (n, fn) => handlers.set(n, fn), emit() {} },
        window: { setStatus: async () => {}, openView: async () => {} },
        commands: { register: () => ({ dispose() {} }) },
      };
    },
  };
}

test('產生 SQL 與資料編輯', { skip }, async (t) => {
  const f = fakeCtx();
  ext.activate(/** @type {any} */ (f.build()));
  const call = async (name, ...args) => f.handlers.get(name)(...args);
  const p = await call('saveProfile', { user, connectString });
  const sid = (await call('connect', p.id, password)).session.id;
  const exec = async (text, binds) => {
    const r = (await call('execute', { sid, text, mode: 'all', binds })).results;
    for (const x of r) assert.ok(x.ok, `${x.error}\n${x.sql}`);
    return r;
  };
  const T = `TDX_E_${Date.now().toString(36).toUpperCase()}`;
  const pending = async () => (await call('state')).sessions[0].pending;
  try {
    await exec(`CREATE TABLE ${T} (id NUMBER(10) PRIMARY KEY, name VARCHAR2(4000), "Mixed" NVARCHAR2(50), "DATE" DATE, ts TIMESTAMP, tz TIMESTAMP WITH TIME ZONE, big NUMBER, c CLOB, r RAW(16), bl BLOB, f BINARY_DOUBLE, ch CHAR(5), status VARCHAR2(5) DEFAULT 'NEW' NOT NULL, twice NUMBER GENERATED ALWAYS AS (id * 2) VIRTUAL);
INSERT INTO ${T} (id, name, "Mixed", "DATE", ts, tz, big, c, r, bl, f, ch) VALUES (1, 'O''Neil;' || CHR(10) || CHR(10) || ':x -- &y', N'王', TO_DATE('2026-01-02 03:04:05','YYYY-MM-DD HH24:MI:SS'), TO_TIMESTAMP('2026-01-02 03:04:05.678','YYYY-MM-DD HH24:MI:SS.FF'), TO_TIMESTAMP_TZ('2026-01-02 03:04:05 -05:00','YYYY-MM-DD HH24:MI:SS TZH:TZM'), 12345678901234567890.123456789, RPAD(TO_CLOB('字'), 3000, '字') || RPAD(TO_CLOB('b'), 3000, 'b'), HEXTORAW('0AFF'), HEXTORAW('01'), 1.25, 'ab');
INSERT INTO ${T} (id, big) VALUES (2, .5);
COMMIT;`);
    const query = async () => (await exec(`SELECT * FROM ${T} ORDER BY id`))[0];

    await t.test('INSERT / DELETE / SELECT 指令執行後，資料與原本完全相同', async () => {
      const before = await query();
      assert.equal(before.rows[0][before.columns.findIndex((c) => c.name === 'BIG')], '12345678901234567890.123456789');
      const info = await call('sqlExportInfo', { sid, table: before.tableGuess, columns: before.columns });
      assert.equal(info.keyKind, 'pk');
      const idx = (k) => info.columns.flatMap((c, i) => (c[k] ? [i] : []));
      assert.deepEqual(idx('key'), [0]);
      assert.ok(!idx('use').includes(before.columns.length - 1), '虛擬欄位不寫入');
      const gen = (kind, keys = idx('key')) => call('generateSql', { kind, table: T, columns: before.columns, rows: before.rows, use: idx('use'), keys });
      assert.equal((await exec((await gen('select')).sql))[0].rows.length, 2);
      // 以全部可比較的欄位（含日期、大數、CHAR、NVARCHAR2、RAW）當成條件也比對得到
      const all = info.columns.flatMap((c, i) => (c.comparable ? [i] : []));
      assert.equal((await exec((await gen('select', all)).sql))[0].rows.length, 2);
      const ins = (await gen('insert')).sql;
      assert.deepEqual((await exec((await gen('delete')).sql)).map((r) => r.rowsAffected), [1, 1]);
      assert.equal((await query()).rows.length, 0);
      await exec(ins);
      assert.deepEqual((await query()).rows, before.rows);
      await call('rollback', sid);
    });

    await t.test('編輯：以 ROWID 更新、刪除，新增使用預設值，並可回滾', async () => {
      const single = (await exec(`SELECT id, name FROM ${T} e WHERE e.id <= :n ORDER BY id`, { n: { type: 'number', value: '9' } }))[0].single;
      assert.ok((await call('editLoad', { sid, ...single })).needBinds);
      const e = await call('editLoad', { sid, ...single, binds: { N: { type: 'number', value: '9' } } });
      assert.equal(e.rows.length, 2);
      assert.match(e.rows[0].rowid, /^[\w+/]{18}$/);
      const col = (n) => e.columns.find((c) => c.name === n);
      assert.ok(col('ID').pk && col('Mixed').editable && !col('TWICE').editable && !col('BL').editable);
      /** @type {any} */
      const changes = {
        deletes: [e.rows[1].rowid],
        updates: [{ rowid: e.rows[0].rowid, values: { name: "a'b\nc", Mixed: null, TZ: '2026-05-06 07:08:09' } }],
        inserts: [{ values: { ID: '3', DATE: '2026-07-08' } }],
      };
      await assert.rejects(call('editPreview', { sid, table: single.table, changes }), /沒有欄位 name/);
      changes.updates[0].values = { NAME: "a'b\nc", Mixed: null, TZ: '2026-05-06 07:08:09' };
      assert.deepEqual((await call('editPreview', { sid, table: single.table, changes })).map((x) => x.kind), ['delete', 'update', 'insert']);
      assert.equal((await call('editApply', { sid, table: single.table, changes })).committed, false);
      assert.equal(await pending(), true);
      const after = await query();
      const get = (r, n) => after.rows[r][after.columns.findIndex((c) => c.name === n)];
      assert.deepEqual([get(0, 'NAME'), get(0, 'Mixed'), get(0, 'TZ')], ["a'b\nc", null, '2026-05-06 07:08:09']);
      assert.deepEqual([get(1, 'ID'), get(1, 'DATE'), get(1, 'STATUS'), get(1, 'TWICE')], [3, '2026-07-08 00:00:00', 'NEW', 6]);
      await call('rollback', sid);
      assert.equal((await query()).rows[1][0], 2);
    });

    await t.test('任何一句失敗：這次的變更全部回復，先前未提交的交易保留', async () => {
      const e = await call('editLoad', { sid, table: T });
      await exec(`UPDATE ${T} SET status = 'KEEP' WHERE id = 1`);
      await assert.rejects(call('editApply', { sid, table: T, changes: { deletes: [e.rows[1].rowid], updates: [], inserts: [{ values: { ID: '1' } }] } }), /ORA-00001/);
      const r = await query();
      assert.equal(r.rows.length, 2);
      assert.equal(r.rows[0][r.columns.findIndex((c) => c.name === 'STATUS')], 'KEEP');
      assert.equal(await pending(), true);
      await exec(`DELETE FROM ${T} WHERE id = 2`);
      await assert.rejects(call('editApply', { sid, table: T, changes: { updates: [{ rowid: e.rows[1].rowid, values: { NAME: 'x' } }] } }), /影響 0 列|ORA-08006/);
      await call('rollback', sid);
    });

    await t.test('自動提交；含 FETCH FIRST；沒有 ROWID 的檢視表會說明原因', async () => {
      await call('setAutoCommit', true);
      const e = await call('editLoad', { sid, table: T, tail: 'ORDER BY id FETCH FIRST 1 ROWS ONLY' });
      assert.equal(e.rows.length, 1);
      const r = await call('editApply', { sid, table: T, changes: { updates: [{ rowid: e.rows[0].rowid, values: { NAME: 'auto' } }] } });
      assert.ok(r.committed && !(await pending()));
      await call('rollback', sid);
      assert.equal((await query()).rows[0][1], 'auto');
      await exec(`CREATE VIEW ${T}_V AS SELECT status, COUNT(*) AS n FROM ${T} GROUP BY status`);
      await assert.rejects(call('editLoad', { sid, table: `${T}_V` }), /ROWID/);
    });
  } finally {
    await call('execute', { sid, text: `DROP VIEW ${T}_V;`, mode: 'all' }).catch(() => {});
    await call('execute', { sid, text: `DROP TABLE ${T} PURGE;`, mode: 'all' }).catch(() => {});
    await ext.deactivate();
    for (const s of f.subscriptions) if (s && s.dispose) s.dispose();
  }
});
