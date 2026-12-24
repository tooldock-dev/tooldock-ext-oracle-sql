'use strict';
/** PL/SQL 執行與偵錯（需要資料庫，偵錯另需 DEBUG CONNECT SESSION 權限） */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, skip, sleep, user } = require('./helpers/backend');

test('PL/SQL（Oracle）', { skip }, async (t) => {
  const b = await start(t);
  const { T, owner, connect, exec, call } = b;
  await t.test('執行與偵錯 PL/SQL：參數、中斷點、單步、變數、觸發程序、例外、停止', async () => {
      const sid = await connect();
      await exec(sid, `CREATE TABLE ${T}_L (n NUMBER, m NUMBER);
CREATE OR REPLACE TRIGGER ${T}_LT BEFORE INSERT ON ${T}_L FOR EACH ROW
BEGIN
  :NEW.m := :NEW.n * 10;
END;
/
CREATE OR REPLACE PACKAGE ${T}_PK IS
  FUNCTION calc(p_n IN NUMBER, p_tag IN VARCHAR2 DEFAULT 'std', p_msg OUT VARCHAR2, p_flag IN OUT BOOLEAN, p_cur OUT SYS_REFCURSOR) RETURN DATE;
  PROCEDURE boom;
END;
/
CREATE OR REPLACE PACKAGE BODY ${T}_PK IS
  FUNCTION twice(p_x NUMBER) RETURN NUMBER IS
  BEGIN
    RETURN p_x * 2;
  END;
  FUNCTION calc(p_n IN NUMBER, p_tag IN VARCHAR2 DEFAULT 'std', p_msg OUT VARCHAR2, p_flag IN OUT BOOLEAN, p_cur OUT SYS_REFCURSOR) RETURN DATE IS
    v_total NUMBER := 0;
  BEGIN
    v_total := twice(p_n);
    INSERT INTO ${T}_L (n) VALUES (v_total);
    p_msg := p_tag || v_total;
    p_flag := NOT p_flag;
    OPEN p_cur FOR SELECT n, m FROM ${T}_L;
    DBMS_OUTPUT.PUT_LINE('done');
    RETURN DATE '2026-01-02';
  END;
  PROCEDURE boom IS
    v NUMBER := 0;
  BEGIN
    v := 1 / v;
  END;
END;
/`);
      const src = await b.call('tools.source', { sid, owner, name: `${T}_PK`, type: 'PACKAGE' });
      assert.equal(src.parts.length, 2);
      const calc = src.programs.find((p) => p.name === 'CALC');
      assert.deepEqual(calc.args.map((a) => [a.name, a.dir, a.kind, a.defaulted]), [['P_N', 'IN', 'number', false], ['P_TAG', 'IN', 'string', true], ['P_MSG', 'OUT', 'string', false], ['P_FLAG', 'IN/OUT', 'boolean', false], ['P_CUR', 'OUT', 'cursor', false]]);
      const values = { P_N: { mode: 'value', value: '4' }, P_TAG: { mode: 'default' }, P_FLAG: { mode: 'value', value: 'true' } };
      const run = (await b.call('tools.runProgram', { sid, program: calc, values })).results;
      assert.ok(run[0].ok, run[0].error);
      assert.deepEqual(run[0].bound, [{ name: 'RETURN', value: '2026-01-02 00:00:00' }, { name: 'P_MSG', value: 'std8' }, { name: 'P_FLAG', value: 'FALSE' }]);
      assert.deepEqual([run[1].rows, run[0].output], [[[8, 80]], ['done']]);
      await b.call('rollback', sid);
      await assert.rejects(exec(sid, await call('tools.callTemplate', { program: src.programs.find((p) => p.name === 'BOOM') })), /ORA-01476/);

      const at = { owner, name: `${T}_PK`, type: 'PACKAGE BODY' };
      assert.equal((await b.call('debug.check', { sid, owner, name: `${T}_PK` })).needCompile, true);
      const v = (s, n) => (s.variables.find((x) => x.name === n) || {}).value;
      let s = await b.call('debug.start', { sid, program: calc, values, compile: true, breakpoints: [{ ...at, line: 9 }, { owner, name: `${T}_LT`, type: 'TRIGGER', line: 3 }], stopAtEntry: false });
      assert.deepEqual([s.finished, s.name, s.type, s.line, s.failedBreakpoints], [false, `${T}_PK`, 'PACKAGE BODY', 9, []]);
      assert.deepEqual([v(s, 'P_N'), v(s, 'V_TOTAL')], ['4', '0']);
      s = await b.call('debug.step', 'into');
      assert.ok(s.line >= 2 && s.line <= 4 && s.stack.length === 2, JSON.stringify([s.line, s.stack]));
      s = await b.call('debug.step', 'out');
      assert.equal(s.stack.length, 1);
      while (s.line < 10) s = await b.call('debug.step', 'over');
      assert.equal(v(s, 'V_TOTAL'), '8');
      assert.equal((await b.call('debug.setValue', 'V_TOTAL', '50')).value, '50');
      s = await b.call('debug.step', 'continue');
      assert.deepEqual([s.name, s.type, s.line], [`${T}_LT`, 'TRIGGER', 3]);
      while (!s.finished) s = await b.call('debug.step', 'continue');
      assert.ok(s.ok, s.error);
      assert.deepEqual([s.results[0].bound[1].value, s.results[1].rows, s.output, s.ended], ['std50', [[50, 500]], ['done'], 'rollback']);
      assert.equal((await exec(sid, `SELECT COUNT(*) FROM ${T}_L;`))[0].rows[0][0], 0);

      s = await b.call('debug.start', { sid, program: src.programs.find((p) => p.name === 'BOOM'), values: {}, stopAtEntry: false });
      assert.deepEqual([s.reason, s.line, s.oer], ['exception', 20, 1476]);
      s = await b.call('debug.step', 'continue');
      while (!s.finished) s = await b.call('debug.step', 'continue');
      assert.ok(!s.ok && s.code === 'ORA-01476', JSON.stringify(s));

      s = await b.call('debug.start', { sid, text: `DECLARE\n  z NUMBER := 7;\nBEGIN\n  z := z + 1;\n  z := z + 1;\nEND;\n/` });
      assert.ok(!s.finished && s.name === null, JSON.stringify(s));
      while (s.line < 5) s = await b.call('debug.step', 'over');
      assert.equal(v(s, 'Z'), '8');
      const t0 = Date.now();
      await b.call('debug.stop');
      assert.ok(Date.now() - t0 < 5000);

      const hang = b.call('debug.start', { sid, text: 'DECLARE x NUMBER := 0; BEGIN\n LOOP x := x + 1; END LOOP;\nEND;\n/', stopAtEntry: false });
      hang.catch(() => {});
      await sleep(1500);
      await b.call('debug.stop');
      await assert.rejects(hang, /已停止偵錯/);
      await b.call('disconnect', sid);
    });
});
