'use strict';
/** 停止、強制中斷、取消連線、PL/SQL 區塊的輸出參數與編譯錯誤（需要資料庫） */
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const { start, skip, sleep, user } = require('./helpers/backend');

test('連線與執行（Oracle）', { skip }, async (t) => {
  const b = await start(t);
  const { T, owner, connect, exec, call } = b;
  const main = await connect();

  await t.test('停止：運算中的區塊可以停止，連線與交易保留', async () => {
      const sid = await connect();
      const p = b.call('execute', { sid, mode: 'all', binds: {}, text: 'DECLARE x NUMBER := 0; BEGIN LOOP x := x + 1; END LOOP; END;\n/' });
      await sleep(500);
      assert.equal((await b.call('cancel', sid)).sessions.find((s) => s.id === sid).stopping, true);
      const r = await p;
      assert.ok(r.stopped && /已停止執行/.test(r.results[0].error), r.results[0].error);
      await exec(sid, 'SELECT 1 FROM dual;');
      await b.call('disconnect', sid);
    });

  await t.test('強制中斷：不等資料庫回應，回滾並重新連線', async () => {
      await exec(main, `CREATE TABLE ${T}_F (a NUMBER);`);
      const sid = await connect();
      await exec(sid, `INSERT INTO ${T}_F VALUES (1);`);
      const p = b.call('execute', { sid, mode: 'all', binds: {}, text: 'BEGIN DBMS_SESSION.SLEEP(6); END;\n/' });
      await sleep(500);
      const t0 = Date.now();
      const force = b.call('forceStop', sid, { reconnect: true });
      const r = await p;
      assert.ok(Date.now() - t0 < 1500, `花了 ${Date.now() - t0} ms`);
      assert.equal(r.results[0].code, '已中斷');
      const f = await force;
      assert.ok(f.reconnected, f.error);
      const s = f.state.sessions.find((x) => x.id === sid);
      assert.ok(s && !s.pending && !s.running);
      assert.equal((await exec(sid, `SELECT COUNT(*) FROM ${T}_F;`))[0].rows[0][0], 0);
      await b.call('disconnect', sid);
    });

  await t.test('資料編輯等待鎖定時可以停止或強制中斷，變更不會寫入', async () => {
      await exec(main, `CREATE TABLE ${T}_E (a NUMBER PRIMARY KEY, b NUMBER);\nINSERT INTO ${T}_E VALUES (1, 1);\nINSERT INTO ${T}_E VALUES (2, 2);\nCOMMIT;`);
      const sid = await connect();
      const e = await call('editLoad', { sid, table: `${T}_E`, tail: 'ORDER BY a' });
      const changes = { updates: e.rows.map((x) => ({ rowid: x.rowid, values: { B: '9' } })) };
      const sum = async () => (await exec(sid, `SELECT SUM(b) FROM ${T}_E;`))[0].rows[0][0];
      await exec(main, `UPDATE ${T}_E SET a = a WHERE a = 2;`); // 鎖住第 2 列：第 1 列已更新才開始等待

      let p = assert.rejects(call('editApply', { sid, table: `${T}_E`, changes }), /ORA-01013/);
      await sleep(500);
      await call('cancel', sid);
      await exec(main, 'ROLLBACK;'); // 等待鎖定時，資料庫要到鎖定釋放才會處理停止要求
      await p;
      assert.equal(await sum(), 3);
      await exec(main, `UPDATE ${T}_E SET a = a WHERE a = 2;`);

      p = assert.rejects(call('editApply', { sid, table: `${T}_E`, changes }), /都沒有寫入/);
      await sleep(500);
      const f = await call('forceStop', sid, { reconnect: true });
      await p;
      assert.ok(f.reconnected, f.error);
      const s = (await call('state')).sessions.find((x) => x.id === sid);
      assert.ok(s && !s.running && !s.pending);
      assert.equal(await sum(), 3);
      await exec(main, 'ROLLBACK;');
      assert.equal((await call('editApply', { sid, table: `${T}_E`, changes })).count, 2);
      assert.equal(await sum(), 18);
      await call('disconnect', sid);
    });

  await t.test('產生 DDL 時可以停止或強制中斷，之後可以再產生', async () => {
      const sid = await connect();
      const objects = (await call('ddlObjects', { sid, owner })).filter((o) => o.name.startsWith(T) && o.type === 'TABLE');
      assert.ok(objects.length >= 2);
      const many = Array.from({ length: 200 }, () => objects).flat(); // 重複同樣的物件，讓產生持續夠久
      const gen = (list) => call('generateDdl', { sid, owner, objects: list, options: { related: false } });

      let p = assert.rejects(gen(many), /已停止產生/);
      await sleep(300);
      assert.equal((await call('cancel', sid)).sessions.find((s) => s.id === sid).stopping, true);
      await p;
      await exec(sid, 'SELECT 1 FROM dual;');

      p = assert.rejects(gen(many), /已停止產生/);
      await sleep(300);
      const t0 = Date.now();
      const force = call('forceStop', sid, { reconnect: true });
      await p;
      assert.ok(Date.now() - t0 < 3000, `花了 ${Date.now() - t0} ms`);
      const f = await force;
      assert.ok(f.reconnected, f.error);
      const r = await gen(objects.slice(0, 1));
      assert.deepEqual([r.failed, r.count > 0], [[], true]);
      assert.equal((await call('state')).sessions.find((x) => x.id === sid).running, false);
      await call('disconnect', sid);
    });

  await t.test('取消連線：主機沒有回應時不必等', async () => {
      const sockets = [];
      const server = net.createServer((c) => sockets.push(c)).listen(0, '127.0.0.1');
      await new Promise((r) => { server.once('listening', r); });
      const p2 = await b.call('saveProfile', { name: '沒回應', user, connectString: `127.0.0.1:${/** @type {any} */ (server.address()).port}/svc1` });
      const p = b.call('connect', p2.id, 'x', {});
      await sleep(200);
      await b.call('cancelConnect', p2.id);
      assert.deepEqual(await p, { cancelled: true });
      sockets.forEach((c) => c.destroy());
      server.close();
    });

  await t.test('PL/SQL 區塊的 :參數 可接收輸出；編譯錯誤會列出', async () => {
      const sid = await connect();
      const r = await exec(sid, "BEGIN :a := :a * 2; :b := 'x' || :b; END;\n/", { A: { type: 'number', value: '21' }, B: { type: 'string', value: '中' } });
      assert.deepEqual(r[0].bound, [{ name: 'a', value: 21, out: 42 }, { name: 'b', value: '中', out: 'x中' }]);
      const c = await exec(sid, `CREATE OR REPLACE PROCEDURE ${T}_BAD IS\nBEGIN\n  nope;\nEND;\n/`);
      assert.equal(c[0].compileErrors[0].line, 3);
      await b.call('disconnect', sid);
    });
});
