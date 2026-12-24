// @ts-check
'use strict';
/** 精靈、PL/SQL 執行與偵錯、DBML、傾印：畫面方法（tools.*、debug.*） */
const fs = require('fs');
const oracledb = require('oracledb');
const ddl = require('./ddl');
const meta = require('./schema-meta');
const plsql = require('./plsql');
const { toDbml } = require('./dbml');
const { dump } = require('./dump');
const { PlsqlDebugger } = require('./plsql-debug');
const { closeOrDestroy, destroy } = require('./conn-util');
const { statementAt, bindNames } = require('./sql-split');

/**
 * @param {import('tooldock-types').ExtensionContext} ctx
 * @param {{ session: (sid: any) => any, openExtra: (s: any) => Promise<any>, readDbmsOutput: (c: any) => Promise<string[]>, cell: (v: any) => any,
 *   emit: () => void, drop: (s: any) => void }} host
 */
function setup(ctx, { session, openExtra, readDbmsOutput, cell, emit, drop }) {
  const maxRows = () => Math.max(1, Number(ctx.settings.get('oracleSql.maxRows', 500)));
  /** 讀取資料字典：與編輯器共用連線，所以指令執行中時不可用 @param {any} sid */
  function idle(sid) {
    const s = session(sid);
    if (s.running) throw new Error('這條連線正在執行指令，請稍後再試');
    return s;
  }
  /** 執行期間標示為執行中，讓「停止」與「強制中斷」可用 @template T @param {any} s @param {() => Promise<T>} fn */
  async function busy(s, fn) {
    Object.assign(s, { running: true, stopping: false, stopRequested: false, forced: false });
    emit();
    try { return await fn(); } finally { Object.assign(s, { running: false, stopping: false }); emit(); }
  }

  /** 查詢結果 → 畫面的結果格式 @param {any} columns @param {any[][]} rows @param {string} sql @param {number} ms */
  function queryResult(columns, rows, sql, ms) {
    const { columnType } = require('./exchange-exec');
    const max = maxRows();
    const raw = rows.slice(0, max);
    return {
      ok: true, kind: 'query', sql, ms, truncated: rows.length > max, output: [], bound: [], rows: raw.map((r) => r.map(cell)),
      columns: columns.map((/** @type {any} */ m, /** @type {number} */ i) => ({ name: m.name, type: m.dbTypeName || '', xtype: columnType(m, raw, i) })),
    };
  }

  /* ───────── 結構與精靈 ───────── */

  ctx.ui.handle('tools.table', async ({ sid, owner, name }) => {
    const { conn } = idle(sid);
    const cols = (await meta.columns(conn, owner, [name])).get(name) || [];
    if (!cols.length) throw new Error(`找不到 ${name}`);
    const c = await meta.rows(conn, 'SELECT comments AS c FROM all_tab_comments WHERE owner = :owner AND table_name = :name', { owner, name });
    return { comment: (c[0] && c[0].C) || '', columns: cols };
  });

  ctx.ui.handle('tools.build', ({ kind, spec }) => ddl.build(kind, spec));

  ctx.ui.handle('tools.viewText', async ({ sid, owner, name }) => {
    const { conn } = idle(sid);
    const r = await meta.rows(conn, 'SELECT v.text AS t, v.read_only AS ro, c.comments AS c FROM all_views v LEFT JOIN all_tab_comments c ON c.owner = v.owner AND c.table_name = v.view_name WHERE v.owner = :owner AND v.view_name = :name', { owner, name });
    if (!r.length) throw new Error(`找不到檢視表 ${name}`);
    const readonly = r[0].RO === 'Y';
    const check = /\s+WITH\s+CHECK\s+OPTION\s*$/i;
    let text = String(r[0].T || '').trim();
    const option = readonly ? 'readonly' : check.test(text) ? 'check' : '';
    text = text.replace(/\s+WITH\s+READ\s+ONLY\s*$/i, '').replace(check, '');
    return { query: text, option, comment: r[0].C || '' };
  });

  /** 試跑檢視表的查詢：只取前 20 列 */
  ctx.ui.handle('tools.testQuery', async ({ sid, query }) => {
    const s = idle(sid);
    const sql = ddl.viewQuery(query);
    if (bindNames(sql).length) throw new Error('檢視表的查詢不可使用 :參數');
    return busy(s, async () => {
      const t0 = Date.now();
      const r = await s.conn.execute(`SELECT * FROM (\n${sql}\n) WHERE ROWNUM <= 20`, [], { outFormat: oracledb.OUT_FORMAT_ARRAY });
      return queryResult(r.metaData, r.rows, sql, Date.now() - t0);
    });
  });

  /* ───────── PL/SQL ───────── */

  ctx.ui.handle('tools.source', async ({ sid, owner, name, type }) => {
    const { conn } = idle(sid);
    const types = type === 'PACKAGE' ? ['PACKAGE', 'PACKAGE BODY'] : [type];
    const out = [];
    for (const t of types) {
      const rows = await meta.rows(conn, 'SELECT text AS t FROM all_source WHERE owner = :owner AND name = :name AND type = :t ORDER BY line', { owner, name, t });
      if (!rows.length) continue;
      const errors = await meta.rows(conn, "SELECT line AS l, position AS p, text AS t FROM all_errors WHERE owner = :owner AND name = :name AND type = :t AND attribute = 'ERROR' ORDER BY sequence", { owner, name, t });
      out.push({ type: t, lines: rows.map((r) => String(r.T || '').replace(/\r?\n$/, '')), errors: errors.map((e) => ({ line: e.L, pos: e.P, text: e.T })) });
    }
    if (!out.length) throw new Error('沒有原始碼，或沒有權限讀取');
    return { parts: out, programs: type === 'TRIGGER' ? [] : await plsql.programs(conn, owner, name, type) };
  });

  ctx.ui.handle('tools.callTemplate', ({ program }) => plsql.callTemplate(program));

  /** 以參數執行程序 / 函式：OUT 參數、回傳值、REF CURSOR 與 DBMS_OUTPUT 都會顯示 */
  ctx.ui.handle('tools.runProgram', async ({ sid, program, values }) => {
    const s = idle(sid);
    const call = plsql.buildCall(program, values || {});
    const autoCommit = !!ctx.settings.get('oracleSql.autoCommit', false);
    const t0 = Date.now();
    return busy(s, async () => {
      try {
        const r = await s.conn.execute(call.block, call.binds, { autoCommit });
        if (!autoCommit) s.pending = true;
        const ms = Date.now() - t0;
        const { bound, cursors } = await readOuts(call.outs, r.outBinds || {});
        return { results: [{ ok: true, kind: 'plsql', sql: call.block, ms, output: await readDbmsOutput(s.conn), bound }, ...cursors] };
      } catch (e) {
        const err = /** @type {any} */ (e);
        if (!s.conn.isHealthy() && !s.forced) { drop(s); throw new Error(`連線已中斷，請重新連線\n${err.message}`); }
        if (!autoCommit && !s.forced) s.pending = true; // 失敗前可能已在自己的例外處理中寫入
        return { results: [{ ok: false, sql: call.block, ms: Date.now() - t0, error: s.forced ? '已強制中斷連線' : err.message, code: err.errorNum ? `ORA-${String(err.errorNum).padStart(5, '0')}` : err.code || null }] };
      }
    });
  });

  /** 讀取 OUT 參數 @param {{ bind: string, name: string, kind: string }[]} outs @param {any} values */
  async function readOuts(outs, values) {
    const bound = []; const cursors = [];
    for (const o of outs) {
      const v = values[o.bind];
      if (o.kind === 'cursor') {
        if (!v) { bound.push({ name: o.name, value: null }); continue; }
        const t0 = Date.now();
        try { cursors.push(queryResult(v.metaData, await v.getRows(maxRows() + 1), `-- ${o.name}（REF CURSOR）`, Date.now() - t0)); } finally { await v.close().catch(() => {}); }
      } else if (o.kind === 'clob' && v) bound.push({ name: o.name, value: await v.getData() });
      else bound.push({ name: o.name, value: typeof v === 'boolean' ? String(v).toUpperCase() : cell(v) });
    }
    return { bound, cursors };
  }

  /* ───────── 偵錯 ───────── */

  /** @type {PlsqlDebugger | null} 同時只有一個偵錯 */
  let dbg = null;
  /** @type {PlsqlDebugger | null} 最近一次偵錯：擴充停止前要等它在資料庫端收尾 */
  let lastDbg = null;
  const need = () => { if (!dbg) throw new Error('沒有進行中的偵錯'); return dbg; };
  /** @param {any} r */
  const done = (r) => { if (r.finished) dbg = null; return r; };

  /** 需要以 DEBUG 模式重新編譯的物件 */
  ctx.ui.handle('debug.check', async ({ sid, owner, name }) => {
    const { conn } = idle(sid);
    const rows = await meta.rows(conn, "SELECT type AS t, plsql_debug AS d FROM all_plsql_object_settings WHERE owner = :owner AND name = :name", { owner, name });
    return { needCompile: rows.some((r) => r.D !== 'TRUE') };
  });

  /**
   * source：{ program, values }（程序 / 函式）或 { text, cursor }（編輯器中游標所在的 PL/SQL 區塊）
   */
  ctx.ui.handle('debug.start', async ({ sid, program, values, text, cursor, compile, breakpoints, stopAtEntry, stopOnException, commit }) => {
    if (dbg) throw new Error('已有進行中的偵錯，請先停止');
    const s = session(sid);
    let call;
    if (program) call = plsql.buildCall(program, values || {});
    else {
      const hit = statementAt(String(text || ''), Number(cursor) || 0);
      if (!hit || !/^\s*(BEGIN|DECLARE)\b/i.test(hit.sql)) throw new Error('請把游標放在一個 PL/SQL 區塊內（BEGIN 或 DECLARE 開頭，以單獨一行的 / 結束）');
      if (bindNames(hit.sql).length) throw new Error('偵錯編輯器的區塊時不支援 :參數，請改成 DECLARE 變數');
      call = { block: hit.sql, binds: {}, outs: [] };
    }
    const type = program && (program.pkg ? 'PACKAGE' : program.returns ? 'FUNCTION' : 'PROCEDURE');
    // 沒有以 DEBUG 編譯的物件不會停在中斷點，所以有中斷點的物件也一起編譯
    const targets = new Map();
    if (program) targets.set(`${program.owner}.${program.pkg || program.name}`, { owner: program.owner, name: program.pkg || program.name, type });
    for (const x of breakpoints || []) targets.set(`${x.owner}.${x.name}`, { owner: x.owner, name: x.name, type: x.type.replace(' BODY', '') });
    const d = new PlsqlDebugger({
      open: () => openExtra(s),
      block: call.block, binds: call.binds, generated: !!program,
      compile: compile ? [...targets.values()] : [],
      breakpoints: breakpoints || [], stopOnException: stopOnException !== false, commit: !!commit, stopAtEntry: stopAtEntry !== false,
      readOutput: readDbmsOutput,
      onFinish: async (/** @type {any} */ out) => { const { bound, cursors } = await readOuts(call.outs, out); return [{ bound }, ...cursors]; },
    });
    dbg = d;
    lastDbg = d;
    try {
      return done(await d.start((msg) => ctx.ui.emit('debug.progress', msg)));
    } catch (err) { if (dbg === d) dbg = null; throw err; }
  });
  ctx.ui.handle('debug.step', async (cmd) => {
    if (!['continue', 'into', 'over', 'out'].includes(cmd)) throw new Error('不支援的操作');
    const d = need();
    try { return done(await d.step(cmd)); } catch (err) { await d.dispose(); if (dbg === d) dbg = null; throw err; }
  });
  ctx.ui.handle('debug.stop', async () => { const d = dbg; dbg = null; if (d) await d.stop(); return true; });
  ctx.ui.handle('debug.values', (names, frame) => need().values(names, frame || 0, true));
  ctx.ui.handle('debug.setValue', (name, expr) => need().setValue(name, expr));
  ctx.ui.handle('debug.breakpoint', (b, on) => (on ? need().setBreakpoint(b) : need().removeBreakpoint(b)));

  /* ───────── DBML 與傾印 ───────── */

  ctx.ui.handle('tools.dbml', async ({ sid, owner, tables, schemaPrefix }) => {
    const { conn } = idle(sid);
    if (!tables || !tables.length) throw new Error('請至少選擇一個資料表');
    return toDbml({ title: owner, schemaPrefix, tables: await meta.tableModel(conn, owner, tables) });
  });

  ctx.ui.handle('tools.saveText', async ({ text, name, ext, label }) => {
    const r = await ctx.window.showSaveDialog({ defaultPath: `${String(name).replace(/[\\/:*?"<>|]/g, '_')}.${ext}`, filters: [{ name: label, extensions: [ext] }] });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, String(text), 'utf8');
    return r.filePath;
  });

  /** @type {{ cancelled: boolean, conn: any } | null} */
  let dumping = null;
  ctx.ui.handle('tools.dump', async ({ sid, owner, tables, structure, data, schemaPrefix }) => {
    const s = session(sid);
    if (dumping) throw new Error('已有進行中的匯出');
    if (!tables || !tables.length) throw new Error('請至少選擇一個資料表');
    if (!structure && !data) throw new Error('請選擇要匯出結構或資料');
    /** @type {{ cancelled: boolean, conn: any }} */
    const job = { cancelled: false, conn: null };
    dumping = job;
    try {
      const day = new Date().toISOString().slice(0, 10);
      const pick = await ctx.window.showSaveDialog({ defaultPath: `${tables.length === 1 ? tables[0] : owner}-${day}.sql`.replace(/[\\/:*?"<>|]/g, '_'), filters: [{ name: 'SQL', extensions: ['sql'] }] });
      if (pick.canceled || !pick.filePath) return null;
      job.conn = await openExtra(s);
      let last = 0;
      return await dump(job.conn, pick.filePath, { owner, tables, structure: !!structure, data: !!data, schemaPrefix: !!schemaPrefix }, {
        cancelled: () => job.cancelled,
        progress: (p) => { if (p.stage === 'structure' || Date.now() - last > 200) { last = Date.now(); ctx.ui.emit('dump.progress', p); } },
      });
    } catch (err) {
      if (job.cancelled) return { cancelled: true };
      throw err;
    } finally {
      dumping = null;
      if (job.conn) { if (job.cancelled) destroy(job.conn); else await closeOrDestroy(job.conn); }
    }
  });
  ctx.ui.handle('tools.dumpCancel', () => {
    if (dumping) { dumping.cancelled = true; if (dumping.conn) destroy(dumping.conn); }
    return true;
  });

  return {
    async dispose() {
      if (dumping) { dumping.cancelled = true; if (dumping.conn) destroy(dumping.conn); }
      const d = dbg;
      dbg = null;
      if (d) await d.stop();
      if (lastDbg && lastDbg.closing) await Promise.race([lastDbg.closing, new Promise((r) => { setTimeout(r, 5000); })]);
    },
  };
}

module.exports = { setup };
