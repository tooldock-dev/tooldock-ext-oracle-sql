'use strict';
/**
 * PL/SQL 偵錯（DBMS_DEBUG）：使用兩條專用連線，不影響編輯器的連線與交易。
 * - target：執行程式，停在中斷點時會等待偵錯端
 * - dbg：下中斷點、單步、讀寫變數
 *
 * 注意：
 * - 程式結束後 target 不可再以偵錯模式執行 PL/SQL（會一直等偵錯端），所以在同一個區塊結尾就 DEBUG_OFF。
 * - 觸發程序的行號從 DECLARE / BEGIN 起算，與 ALL_SOURCE 不同，需要換算（offset）。
 */
const oracledb = require('oracledb');
const { ident } = require('./ddl');
const { visibleNames } = require('./plsql');
const { destroy } = require('./conn-util');

const REASON = { STARTING: 2, EXCEPTION: 11, FINISHED: 25 };
const RC_TIMEOUT = 15;
/** 等程式停下來：短時限，定期醒來檢查是否已結束。程式已停住時的操作（讀寫變數、中斷點）只等資料庫回應，忙碌時可能要好幾秒 */
const WAIT_RUN = 'DBMS_DEBUG.SET_TIMEOUT(3)';
const WAIT_REPLY = 'DBMS_DEBUG.SET_TIMEOUT(30)';
const NAMESPACE = { TOP: 1, BODY: 2, TRIGGER: 3 };
const OUT_N = { dir: oracledb.BIND_OUT, type: oracledb.NUMBER };
const OUT_S = { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 4000 };
const INFO = 'DBMS_DEBUG.info_getStackDepth + DBMS_DEBUG.info_getLineInfo + DBMS_DEBUG.info_getBreakpoint + DBMS_DEBUG.info_getOerInfo';
const FLAGS = {
  continue: '0',
  into: 'DBMS_DEBUG.break_any_call',
  over: 'DBMS_DEBUG.break_next_line',
  out: 'DBMS_DEBUG.break_any_return',
  abort: 'DBMS_DEBUG.abort_execution',
};
/** GET_VALUE 的回傳碼 → 顯示文字；其餘（找不到、不在範圍）不顯示 */
const VALUE_NOTE = { 4: '（不支援的型別）', 18: '（集合：可監看單一元素，例如 A(1)）', 40: '（集合是 NULL）', [RC_TIMEOUT]: '（資料庫沒有及時回應）' };

/** @typedef {{ owner: string, name: string, type: string }} ObjectRef */

class PlsqlDebugger {
  /**
   * @param {{ open: () => Promise<any>, block: string, binds: Record<string, any>, generated: boolean, compile: ObjectRef[],
   *   breakpoints: { owner: string, name: string, type: string, line: number }[], stopOnException: boolean, commit: boolean, stopAtEntry: boolean,
   *   readOutput: (conn: any) => Promise<string[]>, onFinish?: (outBinds: any) => Promise<any[]> }} opt
   * generated：block 是自動產生的呼叫，不需要停在裡面
   */
  constructor(opt) {
    this.opt = opt;
    /** @type {any} */ this.target = null;
    /** @type {any} */ this.dbg = null;
    /** @type {any} */ this.outcome = null;
    /** @type {any} */ this.pos = null;
    this.busy = false;
    this.closed = false;
    /** @type {Promise<any>} */ this.finished = /** @type {any} */ (null);
    /** @type {Promise<any> | null} */ this.pending = null;
    /** @type {Promise<void> | null} 背景關閉中（擴充停止前要等它完成） */ this.closing = null;
    /** @type {Map<string, { source: string[], offset: number }>} */ this.sources = new Map();
    /** @type {Map<string, number>} 「OWNER.NAME.TYPE:行」→ 中斷點編號 */ this.breakpoints = new Map();
  }

  /** @param {(s: string) => void} [onStep] */
  async start(onStep = () => {}) {
    try {
      const opened = await Promise.allSettled([this.opt.open(), this.opt.open()]);
      [this.target, this.dbg] = opened.map((r) => (r.status === 'fulfilled' ? r.value : null));
      for (const r of opened) if (r.status === 'rejected') throw r.reason;
      if (this.closed) throw new Error('已停止偵錯');
      this.target.callTimeout = 0; // 停在中斷點的時間不計逾時
      this.dbg.callTimeout = 0;
      for (const o of this.opt.compile) {
        onStep(`以 DEBUG 模式編譯 ${o.name}`);
        const kind = o.type === 'PACKAGE BODY' ? 'PACKAGE' : o.type;
        await this.target.execute(`ALTER ${kind} ${ident(o.owner)}.${ident(o.name)} COMPILE DEBUG`);
      }
      await this.target.execute('BEGIN DBMS_OUTPUT.ENABLE(NULL); END;');
      // 匿名區塊要在編譯時就有偵錯資訊，才停得下來
      if (!this.opt.generated) await this.target.execute('ALTER SESSION SET PLSQL_DEBUG = TRUE');
      const init = await this.target.execute('BEGIN :id := DBMS_DEBUG.INITIALIZE(); DBMS_DEBUG.DEBUG_ON; END;', { id: OUT_S });
      const wrapper = `BEGIN\n${this.opt.block}\nDBMS_DEBUG.DEBUG_OFF;\nEXCEPTION WHEN OTHERS THEN DBMS_DEBUG.DEBUG_OFF; RAISE;\nEND;`;
      this.finished = this.target.execute(wrapper, this.opt.binds).then(
        (/** @type {any} */ r) => { this.outcome = { ok: true, outBinds: r.outBinds || {} }; },
        (/** @type {any} */ e) => { this.outcome = { ok: false, error: e.message, code: e.errorNum ? `ORA-${String(e.errorNum).padStart(5, '0')}` : e.code || null }; },
      );
      await this.dbg.execute('BEGIN DBMS_DEBUG.ATTACH_SESSION(:id); END;', { id: init.outBinds.id });
      const sync = await this.#runtime(`DBMS_DEBUG.SYNCHRONIZE(r, ${INFO})`);
      if (sync.rc !== 0) throw new Error(`無法開始偵錯（DBMS_DEBUG 回傳 ${sync.rc}）`);
      const failed = [];
      for (const b of this.opt.breakpoints) { const r = await this.setBreakpoint(b, true); if (!r.ok) failed.push(b); }
      const state = await this.step(this.opt.stopAtEntry ? 'into' : 'continue');
      return { ...state, failedBreakpoints: failed };
    } catch (err) {
      await this.dispose();
      throw friendly(err);
    }
  }

  /** @param {string} call */
  async #runtime(call) {
    const r = await this.dbg.execute(`DECLARE r DBMS_DEBUG.runtime_info; t BINARY_INTEGER := ${WAIT_RUN}; BEGIN :rc := ${call};
      :line := r.line#; :reason := r.reason; :depth := r.stackdepth; :term := r.terminated; :oer := r.oer;
      :name := r.program.name; :owner := r.program.owner; :ns := r.program.namespace; END;`,
    { rc: OUT_N, line: OUT_N, reason: OUT_N, depth: OUT_N, term: OUT_N, oer: OUT_N, name: OUT_S, owner: OUT_S, ns: OUT_N });
    return r.outBinds;
  }

  /** 讓程式前進；程式先結束時立即返回，不等偵錯端逾時 @param {string} call @returns {Promise<any>} */
  #advance(call) {
    const p = this.#runtime(call);
    this.pending = p.catch(() => {});
    return Promise.race([p, this.finished.then(() => ({}))]);
  }

  /**
   * 繼續執行到下一個停止點；程式結束時回傳 { finished: true, … }
   * @param {'continue' | 'into' | 'over' | 'out'} cmd
   */
  async step(cmd) {
    if (this.busy) throw new Error('程式還在執行中');
    if (this.closed) throw new Error('偵錯已結束');
    this.busy = true;
    try {
      const extra = this.opt.stopOnException ? ' + DBMS_DEBUG.break_exception' : '';
      let flags = FLAGS[cmd];
      let r = await this.#advance(`DBMS_DEBUG.CONTINUE(r, ${flags}${extra}, ${INFO})`);
      while (!this.outcome) {
        if (r.rc === RC_TIMEOUT) { r = await this.#advance(`DBMS_DEBUG.SYNCHRONIZE(r, ${INFO})`); continue; }
        if (r.term === 1 || r.reason === REASON.FINISHED) { await this.finished; break; }
        if (r.rc !== 0) throw new Error(`偵錯失敗（DBMS_DEBUG 回傳 ${r.rc}）`);
        if (r.line && this.#shouldStop(r)) break;
        // 回到自動產生的呼叫區塊：直接執行到結束或下一個中斷點
        if (r.line && cmd !== 'into') flags = FLAGS.continue;
        r = await this.#advance(`DBMS_DEBUG.CONTINUE(r, ${flags}${extra}, ${INFO})`);
      }
      if (this.closed) throw new Error('已停止偵錯');
      if (this.outcome) return await this.#finish();
      this.pos = await this.#position(r);
      return { finished: false, ...this.pos };
    } catch (err) {
      if (this.closed) throw new Error('已停止偵錯');
      throw friendly(err);
    } finally {
      this.busy = false;
    }
  }

  /** @param {any} r */
  #shouldStop(r) {
    if (r.name) return true;
    if (this.opt.generated) return false;
    // 編輯器的區塊：外層包了一行 BEGIN，結尾是收尾用的程式
    return r.line >= 2 && r.line <= this.opt.block.split('\n').length + 1;
  }

  /** @param {any} r */
  async #position(r) {
    const src = await this.#source(r.owner, r.name, r.ns);
    const line = r.line + src.offset;
    const stack = await this.#stack();
    const names = visibleNames(src.source, line);
    return {
      owner: r.owner, name: r.name, type: src.type, line, source: src.source, stack,
      reason: r.reason === REASON.EXCEPTION ? 'exception' : 'line', oer: r.oer || null,
      variables: await this.values(names, 0),
    };
  }

  /** @param {string | null} owner @param {string | null} name @param {number | null} ns */
  async #source(owner, name, ns) {
    if (!name) return { source: this.opt.block.split('\n'), offset: -1, type: '' };
    const types = ns === NAMESPACE.BODY ? ['PACKAGE BODY', 'TYPE BODY'] : ns === NAMESPACE.TRIGGER ? ['TRIGGER'] : ['PROCEDURE', 'FUNCTION', 'PACKAGE', 'TYPE'];
    const key = `${owner}.${name}.${ns}`;
    let hit = /** @type {any} */ (this.sources.get(key));
    if (!hit) {
      const r = await this.dbg.execute(`SELECT type, text FROM all_source WHERE owner = :o AND name = :n AND type IN (${types.map((t) => `'${t}'`).join(',')}) ORDER BY type, line`,
        { o: owner, n: name }, { maxRows: 0 });
      const type = r.rows.length ? r.rows[0][0] : types[0];
      const source = r.rows.filter((/** @type {any[]} */ x) => x[0] === type).map((/** @type {any[]} */ x) => String(x[1] || '').replace(/\r?\n$/, ''));
      hit = { source: source.length ? source : ['-- 沒有權限讀取原始碼'], offset: type === 'TRIGGER' ? triggerOffset(source) : 0, type };
      this.sources.set(key, hit);
    }
    return hit;
  }

  async #stack() {
    const r = await this.dbg.execute(`DECLARE t BINARY_INTEGER := ${WAIT_REPLY}; b DBMS_DEBUG.backtrace_table; i BINARY_INTEGER; s VARCHAR2(4000); BEGIN
      DBMS_DEBUG.PRINT_BACKTRACE(b); i := b.LAST;
      WHILE i IS NOT NULL AND LENGTH(NVL(s, 'x')) < 3500 LOOP s := s || b(i).owner || CHR(9) || b(i).name || CHR(9) || b(i).line# || CHR(9) || b(i).namespace || CHR(10); i := b.PRIOR(i); END LOOP;
      :s := s; END;`, { s: OUT_S });
    const out = [];
    for (const l of String(r.outBinds.s || '').split('\n').filter(Boolean)) {
      const [owner, name, line, ns] = l.split('\t');
      if (!name) { if (!this.opt.generated && Number(line) > 1) out.push({ owner: '', name: '（編輯器的區塊）', line: Number(line) - 1 }); continue; }
      const src = await this.#source(owner, name, Number(ns));
      out.push({ owner, name, line: Number(line) + src.offset });
    }
    return out;
  }

  /** 讀取變數（只回傳讀得到的） @param {string[]} names @param {number} [frame] @param {boolean} [all] 讀不到的也回傳 */
  async values(names, frame = 0, all = false) {
    const list = names.filter((n) => /^[\w$#."(),+\- ]{1,120}$/.test(n));
    const out = [];
    for (let i = 0; i < list.length; i += 20) {
      const part = list.slice(i, i + 20);
      /** @type {Record<string, any>} */ const binds = { f: frame };
      const body = part.map((n, k) => {
        binds[`n${k}`] = n; binds[`r${k}`] = OUT_N; binds[`v${k}`] = { ...OUT_S, maxSize: 32767 };
        return `BEGIN :r${k} := DBMS_DEBUG.GET_VALUE(:n${k}, :f, :v${k}); EXCEPTION WHEN OTHERS THEN :r${k} := -1; END;`;
      }).join('\n');
      const r = (await this.dbg.execute(`DECLARE t BINARY_INTEGER := ${WAIT_REPLY}; BEGIN\n${body}\nEND;`, binds)).outBinds;
      part.forEach((name, k) => {
        const rc = r[`r${k}`];
        const note = VALUE_NOTE[/** @type {keyof typeof VALUE_NOTE} */ (rc)];
        if (rc === 0) out.push({ name, value: r[`v${k}`], ok: true });
        else if (rc === 32) out.push({ name, value: null, ok: true });
        else if (note) out.push({ name, value: null, ok: false, note });
        else if (all) out.push({ name, value: null, ok: false, note: '（目前位置讀不到）' });
      });
    }
    return out;
  }

  /** 修改變數：expr 是 PL/SQL 運算式，例如 100 或 'abc' @param {string} name @param {string} expr */
  async setValue(name, expr) {
    this.#paused();
    if (!/^[A-Za-z][\w$#.]*(\([^;]*\))?$/.test(name)) throw new Error(`變數名稱不正確：${name}`);
    const e = String(expr).trim();
    if (!e || /;/.test(e.replace(/'(?:[^']|'')*'/g, ''))) throw new Error('請輸入一個運算式，不可包含分號');
    const r = await this.dbg.execute(`DECLARE t BINARY_INTEGER := ${WAIT_REPLY}; BEGIN :rc := DBMS_DEBUG.SET_VALUE(0, :s); END;`, { rc: OUT_N, s: `${name} := ${e};` });
    if (r.outBinds.rc === RC_TIMEOUT) throw new Error(`資料庫沒有及時回應，不確定 ${name} 是否已修改`);
    if (r.outBinds.rc !== 0) throw new Error(`無法修改 ${name}（DBMS_DEBUG 回傳 ${r.outBinds.rc}）；文字請加單引號`);
    return (await this.values([name], 0, true))[0];
  }

  #paused() {
    if (this.closed || this.outcome) throw new Error('偵錯已結束');
    if (this.busy) throw new Error('程式執行中，停下來後才能操作');
  }

  /** 設定中斷點；該行沒有可執行的程式時往下找 @param {{ owner: string, name: string, type: string, line: number }} b @param {boolean} [starting] */
  async setBreakpoint(b, starting = false) {
    if (!starting) this.#paused();
    const ns = b.type === 'PACKAGE BODY' || b.type === 'TYPE BODY' ? NAMESPACE.BODY : b.type === 'TRIGGER' ? NAMESPACE.TRIGGER : NAMESPACE.TOP;
    const src = await this.#source(b.owner, b.name, ns);
    const r = await this.dbg.execute(`DECLARE t BINARY_INTEGER := ${WAIT_REPLY}; p DBMS_DEBUG.program_info; n BINARY_INTEGER; l BINARY_INTEGER := :line; rc BINARY_INTEGER; BEGIN
      p.namespace := :ns; p.name := :name; p.owner := :owner; p.dblink := NULL;
      FOR i IN 0..15 LOOP rc := DBMS_DEBUG.SET_BREAKPOINT(p, l + i, n); IF rc = 0 THEN l := l + i; EXIT; END IF; END LOOP;
      :rc := rc; :n := n; :actual := l; END;`, { line: b.line - src.offset, ns, name: b.name, owner: b.owner, rc: OUT_N, n: OUT_N, actual: OUT_N });
    const o = r.outBinds;
    if (o.rc !== 0) return { ok: false, line: b.line };
    const line = o.actual + src.offset;
    this.breakpoints.set(`${b.owner}.${b.name}.${b.type}:${line}`, o.n);
    return { ok: true, line };
  }

  /** @param {{ owner: string, name: string, type: string, line: number }} b */
  async removeBreakpoint(b) {
    this.#paused();
    const key = `${b.owner}.${b.name}.${b.type}:${b.line}`;
    const n = this.breakpoints.get(key);
    if (n === undefined) return;
    await this.dbg.execute(`DECLARE t BINARY_INTEGER := ${WAIT_REPLY}; BEGIN :rc := DBMS_DEBUG.DELETE_BREAKPOINT(:n); END;`, { rc: OUT_N, n });
    this.breakpoints.delete(key);
  }

  async #finish() {
    const { target } = this;
    const o = this.outcome;
    let output = [];
    let ended = o.ok && this.opt.commit ? 'commit' : 'rollback';
    try {
      output = await this.opt.readOutput(target).catch(() => []);
      if (this.opt.onFinish && o.ok) o.results = await this.opt.onFinish(o.outBinds); // 回滾後游標就不能讀了
      if (ended === 'commit') await target.commit(); else await target.rollback();
    } catch (e) {
      o.ok = false;
      o.error = `${ended === 'commit' ? '提交' : '收尾'}時發生錯誤：${/** @type {Error} */ (e).message}`;
      ended = 'rollback';
    }
    await this.dispose();
    return { finished: true, ok: o.ok, error: o.error, code: o.code, results: o.results || [], output, ended };
  }

  /** 停止偵錯：中止程式並回滾 */
  async stop() {
    if (this.closed) return;
    if (!this.busy && !this.outcome && this.finished) {
      // 停在中斷點：請程式中止，再正常關閉
      const abort = this.#runtime(`DBMS_DEBUG.CONTINUE(r, ${FLAGS.abort}, 0)`).catch(() => {});
      await Promise.race([Promise.all([abort, this.finished]), new Promise((r) => { setTimeout(r, 4000); })]);
    }
    await this.dispose();
  }

  /**
   * 目標的連線被切斷後，資料庫端的程式會因例外停下來等偵錯端（最久一小時，期間仍占著鎖）：
   * 持續要求中止，直到它結束或不再回應。
   */
  async #abortTarget() {
    try {
      for (let i = 0, quiet = 0; i < 20 && quiet < 3; i++) {
        const r = await this.#runtime(`DBMS_DEBUG.CONTINUE(r, ${FLAGS.abort}, 0)`);
        if (r.term === 1 || r.reason === REASON.FINISHED) return;
        quiet = r.rc === 0 ? 0 : quiet + 1;
      }
    } catch { /* 連線已中斷 */ }
  }

  async dispose() {
    if (this.closed) return;
    this.closed = true;
    const { target, dbg } = this;
    const close = async (/** @type {any} */ c, /** @type {boolean} */ graceful) => {
      if (!c) return;
      if (graceful) {
        const ok = await Promise.race([
          (async () => { await c.rollback(); await c.close({ drop: true }); return true; })().catch(() => false),
          new Promise((r) => { setTimeout(() => r(false), 3000); }),
        ]);
        if (ok) return;
      }
      destroy(c);
    };
    const ended = !!this.outcome || !this.finished;
    // dbg 可能還在等目標（最多 3 秒就會醒來）：等它回來、請目標中止，再正常關閉。不擋住畫面
    this.closing = (async () => {
      await this.pending;
      if (!ended && dbg) await this.#abortTarget();
      await close(dbg, true);
    })();
    // target 還沒結束（停在中斷點或執行中）時直接切斷，資料庫會回滾
    await close(target, ended);
  }
}

/** 觸發程序：偵錯行號 1 = DECLARE（沒有時為 BEGIN）那一行 @param {string[]} source */
function triggerOffset(source) {
  const i = source.findIndex((l) => /^\s*(DECLARE|BEGIN)\b/i.test(l));
  return i < 0 ? 0 : i;
}

/** @param {any} err */
function friendly(err) {
  const m = String(err && err.message);
  if (err && err.errorNum === 1031) return new Error(`權限不足，無法偵錯。請 DBA 執行：GRANT DEBUG CONNECT SESSION TO 使用者；其他 schema 的程式還需要 GRANT DEBUG ON 程式。\n${m}`);
  if (/DBMS_DEBUG/.test(m) && /PLS-00201|PLS-00904/.test(m)) return new Error(`這個資料庫無法使用 DBMS_DEBUG，不能偵錯。\n${m}`);
  return err;
}

module.exports = { PlsqlDebugger, triggerOffset };
