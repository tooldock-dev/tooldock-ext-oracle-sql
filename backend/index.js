// @ts-check
'use strict';
/**
 * Oracle SQL 工具：後端
 * 使用 node-oracledb 的 Thin 模式（純 JavaScript，不需安裝 Oracle Instant Client）。
 * 記住的密碼透過平台的 ctx.secrets（作業系統鑰匙圈保護的金鑰加密）保存；舊版平台不提供時，密碼只留在記憶體。
 * 可同時開啟多條連線（每組連線設定一條，最多 MAX_SESSIONS 條），各自有獨立的交易狀態，畫面以連線 id（= 連線設定 id）指定要操作哪一條。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const oracledb = require('oracledb');
const { splitSql, statementAt, bindNames } = require('./sql-split');
const { columnType, fetchTypeHandler, normalizeDecimal } = require('./exchange-exec');
const { toTable } = require('./table-share');
const { destroy, closeOrDestroy } = require('./conn-util');
const sqlGen = require('./sql-gen');
const ddlExport = require('./ddl-export');

oracledb.fetchAsString = [oracledb.CLOB, oracledb.NCLOB];

/** @typedef {{ id: string, name: string, host: string, port: number, serviceName: string, user: string, connectString?: string }} Profile */
/** @typedef {{ type: 'string' | 'number' | 'date' | 'null', value: string }} BindValue */
/** @typedef {{ id: string, name: string, sql: string, updatedAt: number }} Snippet */

/**
 * @typedef {{
 *   id: string, seq: number, profile: Profile, conn: import('oracledb').Connection,
 *   pending: boolean, running: boolean, stopping: boolean, stopRequested: boolean, forced: boolean, serverSession: string | null,
 *   dbName: string, schema: string, serverVersion: string, connectedAt: number
 * }} Session
 */

const MAX_SESSIONS = 5;
/** @type {ReturnType<typeof import('./exchange').setup> | null} 資料交換（tooldock.sql 接收端） */
let exchangeApi = null;
/**
 * @type {Map<string, Session>} 連線 id → 連線。
 * 同一組連線設定可以開多條：第一條的 id 等於連線設定 id，之後是「設定 id#2」「#3」…（seq 為編號）。
 */
const sessions = new Map();
/** @type {Set<string>} 正在建立中的連線 id，計入上限，避免同時按多次超過 */
const connecting = new Set();
/** @type {Map<string, Set<() => void>>} 正在建立中的連線：連線設定 id → 取消 */
const connectAborts = new Map();
/** @type {WeakMap<Session, string>} 只留在記憶體，供同一條連線另開專用連線（偵錯、傾印、強制中斷後重連） */
const passwords = new WeakMap();
/** @type {ReturnType<typeof import('./tools').setup> | null} */
let toolsApi = null;

/**
 * 關閉一條連線。commit 時先提交，失敗就丟出錯誤並保留連線；否則回滾。
 * 資料庫沒有回應時，5 秒後直接切斷，不會一直卡住。
 * @param {Session} s @param {boolean} [commit]
 */
async function closeSession(s, commit = false) {
  if (commit && s.pending) { await s.conn.commit(); s.pending = false; }
  sessions.delete(s.id);
  if (s.running) destroy(s.conn); else await closeOrDestroy(s.conn);
}

/** @param {import('tooldock-types').ExtensionContext} ctx */
exports.activate = (ctx) => {
  /** @returns {Profile[]} */
  const profiles = () => ctx.storage.get('profiles', []);
  /** @returns {string[]} 有記住密碼的連線 id（只是旗標，密碼本身在 ctx.secrets） */
  const savedPasswordIds = () => ctx.storage.get('savedPasswords', []);
  /** @returns {Snippet[]} */
  const snippets = () => ctx.storage.get('snippets', []);
  /** @param {string} key @param {any} def */
  const setting = (key, def) => ctx.settings.get(`oracleSql.${key}`, def);
  const secretKey = (/** @type {string} */ id) => `password:${id}`;

  async function secretsAvailable() {
    try { return !!(ctx.secrets && await ctx.secrets.available()); } catch { return false; }
  }

  /** @param {Session} s */
  const publicSession = (s) => ({
    id: s.id, seq: s.seq, profile: s.profile, pending: s.pending, running: s.running, stopping: s.stopping,
    dbName: s.dbName, schema: s.schema, serverVersion: s.serverVersion, connectedAt: s.connectedAt,
  });

  const state = () => ({
    sessions: [...sessions.values()].map(publicSession),
    maxSessions: MAX_SESSIONS,
    autoCommit: !!setting('autoCommit', false),
    maxRows: Number(setting('maxRows', 500)),
  });

  /** @param {Profile} p */
  const label = (p) => `${p.user}@${p.serviceName || p.host}`;
  /** 分頁與狀態列顯示的名稱：同一組設定的第二條起加上 #編號 @param {Session} s */
  const sessName = (s) => `${s.profile.name}${s.seq > 1 ? ` #${s.seq}` : ''}`;
  /** @param {string} profileId */
  const sessionsOf = (profileId) => [...sessions.values()].filter((s) => s.profile.id === profileId);

  const emit = () => {
    ctx.ui.emit('state', state());
    const list = [...sessions.values()];
    const pendingAny = list.some((s) => s.pending);
    const status = !list.length
      ? { text: '' }
      : {
        text: `🛢 ${list.length === 1 ? label(list[0].profile) : `${list.length} 條連線`}${pendingAny ? ' ●' : ''}`,
        tooltip: list.map((s) => `${sessName(s)}（${label(s.profile)}）${s.pending ? '：有未提交的交易' : ''}`).join('\n'),
        command: 'oracleSql.open',
      };
    ctx.window.setStatus(status).catch(() => {});
  };

  /** @param {Profile} p */
  const connectString = (p) => (p.connectString && p.connectString.trim()) || `${p.host}:${p.port || 1521}/${p.serviceName}`;

  /** @param {any} sid @returns {Session} */
  function session(sid) {
    const s = sessions.get(String(sid || ''));
    if (!s) throw new Error('這條連線已中斷，請重新連線');
    return s;
  }

  /** @param {string} sid @param {{ commit?: boolean }} [opts] */
  async function disconnect(sid, { commit = false } = {}) {
    const s = sessions.get(sid);
    if (!s) return;
    await closeSession(s, commit);
    ctx.log.info(`已中斷連線 ${sessName(s)}（${label(s.profile)}）`);
    emit();
  }

  async function disconnectAll() {
    await Promise.all([...sessions.keys()].map((id) => disconnect(id)));
  }

  /** @param {Profile} p @param {string} password */
  const openConnection = (p, password) => oracledb.getConnection({ user: p.user, password, connectString: connectString(p) });

  /** 用同一條連線的帳號另開專用連線（同一個 schema），用完由呼叫端關閉 @param {Session} s */
  async function openExtra(s) {
    const pw = passwords.get(s);
    if (pw === undefined) throw new Error('請重新連線後再試');
    const c = await openConnection(s.profile, pw);
    try {
      c.callTimeout = 0;
      if (s.schema && s.schema !== s.profile.user.toUpperCase()) c.currentSchema = s.schema;
      return c;
    } catch (err) { destroy(c); throw err; }
  }

  /** 連線的初始設定；回傳資料庫資訊 @param {import('oracledb').Connection} c */
  async function initConnection(c) {
    c.callTimeout = Math.max(1, Number(setting('callTimeoutSeconds', 60))) * 1000;
    await c.execute('BEGIN DBMS_OUTPUT.ENABLE(NULL); END;');
    const row = /** @type {any} */ (await c.execute("SELECT SYS_CONTEXT('USERENV','DB_NAME'), SYS_CONTEXT('USERENV','CURRENT_SCHEMA'), SYS_CONTEXT('USERENV','SID'), SYS_CONTEXT('USERENV','INSTANCE') FROM DUAL")).rows[0];
    // 強制中斷時用來終止資料庫端的工作階段；序號取自驅動程式，SID 對得上才採用
    const impl = /** @type {any} */ (c)._impl || {};
    const serverSession = String(impl.sessionID) === String(row[2]) && Number.isInteger(impl.serialNum) ? `${row[2]},${impl.serialNum},@${row[3]}` : null;
    return { dbName: row[0], schema: row[1], serverSession };
  }

  /**
   * 強制中斷後，嘗試終止資料庫端仍在執行的工作（需要 ALTER SYSTEM 權限；沒有權限時資料庫會在指令結束後自行回滾）
   * @param {Session} s @param {string | null} target
   */
  async function killServerSession(s, target) {
    if (!target || !/^\d+,\d+,@\d+$/.test(target)) return false;
    let c = null;
    try {
      c = await openExtra(s);
      c.callTimeout = 10000;
      await c.execute(`ALTER SYSTEM KILL SESSION '${target}' IMMEDIATE`);
      return true;
    } catch (err) {
      ctx.log.info(`無法終止資料庫端的工作階段 ${target}：${err instanceof Error ? err.message.split('\n')[0] : err}`);
      return false;
    } finally { if (c) await closeOrDestroy(c); }
  }

  /** @param {any} v */
  function cell(v) {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) {
      /** @param {number} n */
      const p = (n) => String(n).padStart(2, '0');
      const ms = v.getMilliseconds();
      return `${String(v.getFullYear()).padStart(4, '0')}-${p(v.getMonth() + 1)}-${p(v.getDate())} ${p(v.getHours())}:${p(v.getMinutes())}:${p(v.getSeconds())}${ms ? `.${String(ms).padStart(3, '0')}` : ''}`;
    }
    if (Buffer.isBuffer(v)) return v.length <= 32 ? `0x${v.toString('hex').toUpperCase()}` : `<BLOB ${v.length} bytes>`;
    if (typeof v.getData === 'function') return `<${v.type === oracledb.DB_TYPE_BFILE ? 'BFILE' : `BLOB ${v.length} bytes`}>`; // 不為了顯示而讀取整個 LOB
    if (typeof v === 'object') return JSON.stringify(v);
    return v;
  }

  /** NUMBER 以字串取回：JS 數字能完整表示時轉成數字，否則保留字串，不失去精度 @param {any} v */
  function numberCell(v) {
    if (typeof v !== 'string') return cell(v);
    if (/e/i.test(v)) return v;
    const s = normalizeDecimal(v);
    return String(Number(s)) === s ? Number(s) : s;
  }

  /** 讀取 DBMS_OUTPUT 緩衝區 @param {import('oracledb').Connection} conn */
  async function readDbmsOutput(conn) {
    const lines = [];
    for (let i = 0; i < 10000; i++) {
      const r = /** @type {any} */ (await conn.execute(
        'BEGIN DBMS_OUTPUT.GET_LINE(:ln, :st); END;',
        { ln: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 32767 }, st: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER } },
      ));
      if (r.outBinds.st !== 0) break;
      lines.push(r.outBinds.ln ?? '');
    }
    return lines;
  }

  /** CREATE 程序 / 觸發程序 / 檢視表之後讀取編譯錯誤（建立本身會成功，但物件無效） @param {import('oracledb').Connection} conn @param {string} sql */
  async function readCompileErrors(conn, sql) {
    const m = /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:NO\s+)?FORCE\s+)?(?:(?:NON)?EDITIONABLE\s+)?(PACKAGE\s+BODY|TYPE\s+BODY|PACKAGE|TYPE|PROCEDURE|FUNCTION|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:("[^"]+"|[\w$#]+)\s*\.\s*)?("[^"]+"|[\w$#]+)/i.exec(sql);
    if (!m) return [];
    const dict = (/** @type {string} */ x) => (x.startsWith('"') ? x.slice(1, -1) : x.toUpperCase());
    try {
      const r = /** @type {any} */ (await conn.execute(`SELECT line, position, text FROM all_errors
        WHERE owner = NVL(:o, SYS_CONTEXT('USERENV','CURRENT_SCHEMA')) AND name = :n AND type = :t AND attribute = 'ERROR' ORDER BY sequence`,
      { o: m[2] ? dict(m[2]) : null, n: dict(m[3]), t: m[1].toUpperCase().replace(/\s+/g, ' ') }));
      return r.rows.map((/** @type {any[]} */ x) => ({ line: x[0], pos: x[1], text: x[2] }));
    } catch { return []; }
  }

  /* ───────── 綁定變數 ───────── */

  /**
   * 把畫面輸入的值轉成 oracledb 的綁定參數
   * @param {string} name @param {BindValue} b
   */
  function toBind(name, b) {
    const t = b && b.type ? b.type : 'string';
    const raw = b && b.value != null ? String(b.value) : '';
    if (t === 'null') return { val: null, type: oracledb.STRING };
    if (t === 'number') {
      const n = Number(raw.replace(/,/g, '').trim());
      if (raw.trim() === '' || Number.isNaN(n)) throw new Error(`參數 :${name} 不是有效的數字：「${raw}」`);
      return { val: n, type: oracledb.NUMBER };
    }
    if (t === 'date') {
      const m = raw.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
      if (!m) throw new Error(`參數 :${name} 的日期格式應為 YYYY-MM-DD 或 YYYY-MM-DD HH:MM[:SS]：「${raw}」`);
      const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0));
      return { val: d, type: oracledb.DB_TYPE_DATE };
    }
    return { val: raw, type: oracledb.STRING };
  }

  /**
   * @param {string} sql @param {Record<string, BindValue>} values
   * @param {boolean} [inout] PL/SQL 區塊：參數也可以接收輸出（OUT / IN OUT）
   */
  function bindsFor(sql, values, inout = false) {
    /** @type {Record<string, any>} */
    const out = {};
    for (const name of bindNames(sql)) {
      const v = values[name.toUpperCase()];
      if (!v) throw new Error(`缺少參數 :${name}`);
      out[name] = toBind(name, v);
      if (inout) Object.assign(out[name], { dir: oracledb.BIND_INOUT }, out[name].type === oracledb.STRING ? { maxSize: 32767 } : {});
    }
    return out;
  }

  /**
   * @param {Session} s
   * @param {{ sql: string, plsql: boolean }} stmt
   * @param {{ maxRows: number, autoCommit: boolean }} opt
   * @param {Record<string, BindValue>} values
   */
  async function runOne(s, stmt, opt, values) {
    const { conn } = s;
    const t0 = Date.now();
    const keyword = ((stmt.sql.match(/^\s*(\w+)/) || [])[1] || '').toUpperCase();
    try {
      const binds = bindsFor(stmt.sql, values, ['BEGIN', 'DECLARE'].includes(keyword));
      const r = /** @type {any} */ (await conn.execute(stmt.sql, binds, {
        maxRows: opt.maxRows + 1,
        autoCommit: opt.autoCommit,
        outFormat: oracledb.OUT_FORMAT_ARRAY,
        fetchTypeHandler,
      }));
      const ms = Date.now() - t0;
      const output = await readDbmsOutput(conn);
      const bound = Object.keys(binds).map((k) => {
        const value = cell(binds[k].val);
        const after = r.outBinds ? cell(r.outBinds[k]) : value;
        return { name: k, value, ...(after !== value ? { out: after } : {}) };
      });
      const compileErrors = await readCompileErrors(conn, stmt.sql);
      if (r.metaData) {
        const truncated = r.rows.length > opt.maxRows;
        const raw = truncated ? r.rows.slice(0, opt.maxRows) : r.rows;
        const isNumber = r.metaData.map((/** @type {any} */ m) => m.dbType === oracledb.DB_TYPE_NUMBER);
        const rows = raw.map((/** @type {any[]} */ row) => row.map((v, ci) => (isNumber[ci] ? numberCell(v) : cell(v))));
        // type：畫面顯示的 Oracle 型別；xtype：分享成 tooldock.table 時的〈6.4〉型別
        const columns = r.metaData.map((/** @type {any} */ m, /** @type {number} */ ci) => ({ name: m.name, type: m.dbTypeName || '', xtype: columnType(m, raw, ci) }));
        return {
          ok: true, kind: 'query', sql: stmt.sql, ms, columns, rows, truncated, output, bound,
          single: sqlGen.parseSingleTable(stmt.sql), // 只查單一資料表時才有「編輯資料」
          tableGuess: sqlGen.guessTable(stmt.sql),
        };
      }
      const dml = ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(keyword);
      if (dml && !opt.autoCommit) s.pending = true;
      else if (['COMMIT', 'ROLLBACK'].includes(keyword)) s.pending = false;
      else if (['BEGIN', 'DECLARE'].includes(keyword)) { if (!opt.autoCommit) s.pending = true; } // 匿名區塊可能含 DML
      else if (!['SAVEPOINT', 'SET', 'LOCK'].includes(keyword)) s.pending = false; // DDL（含 CREATE PROCEDURE 等）會隱含提交
      return { ok: true, kind: dml ? 'dml' : stmt.plsql ? 'plsql' : 'other', sql: stmt.sql, ms, rowsAffected: r.rowsAffected ?? null, output, bound, compileErrors };
    } catch (e) {
      const err = /** @type {any} */ (e);
      const ms = Date.now() - t0;
      if (s.forced) return { ok: false, sql: stmt.sql, ms, error: '已強制中斷連線，未提交的交易會由資料庫回滾', code: '已中斷' };
      if (!conn.isHealthy()) {
        if (sessions.get(s.id) === s) sessions.delete(s.id); // 連線已斷：不再顯示為已連線
        conn.close({ drop: true }).catch(() => {});
        return { ok: false, sql: stmt.sql, ms, error: `連線已中斷，請重新連線（未提交的交易已回滾）\n${err.message}`, code: '連線中斷' };
      }
      return { ok: false, sql: stmt.sql, ms, error: s.stopRequested && err.errorNum === 1013 ? `已停止執行\n${err.message}` : err.message, code: err.errorNum ? `ORA-${String(err.errorNum).padStart(5, '0')}` : err.code || null };
    }
  }

  /* ───────── 連線設定 ───────── */

  ctx.ui.handle('state', async () => ({
    ...state(),
    profiles: profiles(),
    savedPasswords: savedPasswordIds(),
    secretsAvailable: await secretsAvailable(),
    history: ctx.storage.get('history', []),
    snippets: snippets(),
    exchange: !!(/** @type {any} */ (ctx).exchange),
  }));

  ctx.ui.handle('saveProfile', (/** @type {Profile} */ p) => {
    const clean = {
      id: p.id || crypto.randomUUID(),
      name: String(p.name || '').trim() || `${p.user}@${p.serviceName || p.host}`,
      host: String(p.host || '').trim(),
      port: Number(p.port) || 1521,
      serviceName: String(p.serviceName || '').trim(),
      user: String(p.user || '').trim(),
      connectString: String(p.connectString || '').trim(),
    };
    if (!clean.user) throw new Error('請輸入使用者名稱');
    if (!clean.connectString && (!clean.host || !clean.serviceName)) throw new Error('請輸入主機與服務名稱，或填寫連線字串');
    ctx.storage.set('profiles', [...profiles().filter((x) => x.id !== clean.id), clean]);
    return clean;
  });

  async function forgetPassword(/** @type {string} */ id) {
    if (ctx.secrets) await ctx.secrets.delete(secretKey(id)).catch(() => {});
    ctx.storage.set('savedPasswords', savedPasswordIds().filter((x) => x !== id));
  }

  ctx.ui.handle('removeProfile', async (id) => {
    for (const s of sessionsOf(id)) await disconnect(s.id);
    await forgetPassword(id);
    ctx.storage.set('profiles', profiles().filter((x) => x.id !== id));
    return profiles();
  });

  ctx.ui.handle('forgetPassword', async (id) => { await forgetPassword(id); return savedPasswordIds(); });

  /* ───────── 連線 ───────── */

  /**
   * 以連線設定開啟一條連線。
   * - 一般連線：這組設定已有連線時直接回傳第一條（畫面切換過去即可）。
   * - opts.newSession：即使已有連線，也另外開一條（各自獨立的交易與工作區）。
   * password 為 null 時使用記住的密碼；沒有記住的密碼則回傳 { needPassword: true }。
   * remember：true = 連線成功後記住，false = 清除已記住的，undefined = 不變。
   */
  ctx.ui.handle('connect', async (id, password, opts) => {
    const p = profiles().find((x) => x.id === id);
    if (!p) throw new Error('找不到連線設定');
    const newSession = !!(opts && opts.newSession);
    const existing = sessionsOf(p.id).sort((a, b) => a.seq - b.seq)[0];
    if (existing && !newSession) return { ...state(), session: publicSession(existing), savedPasswords: savedPasswordIds(), already: true };
    if (!newSession && connecting.has(p.id)) throw new Error(`「${p.name}」正在連線中`);
    if (sessions.size + connecting.size >= MAX_SESSIONS) {
      throw new Error(`最多同時開啟 ${MAX_SESSIONS} 條連線，請先中斷其中一條`);
    }
    // 第一條用設定 id（編輯器內容依此保存），之後取最小的空號：設定 id#2、#3…
    let seq = 1;
    const sidOf = (/** @type {number} */ n) => (n === 1 ? p.id : `${p.id}#${n}`);
    while (sessions.has(sidOf(seq)) || connecting.has(sidOf(seq))) seq++;
    const sid = sidOf(seq);
    connecting.add(sid);
    try {
      return await openSession(p, password, opts, sid, seq);
    } finally {
      connecting.delete(sid);
    }
  });

  /** @param {Profile} p @param {any} password @param {any} opts @param {string} sid @param {number} seq */
  async function openSession(p, password, opts, sid, seq) {
    const id = p.id;
    const remember = opts ? opts.remember : undefined;
    let pw = password;
    let fromSaved = false;
    if (pw == null) {
      pw = ctx.secrets && savedPasswordIds().includes(id) ? await ctx.secrets.get(secretKey(id)).catch(() => null) : null;
      if (pw == null) return { needPassword: true };
      fromSaved = true;
    }
    const t0 = Date.now();
    let c;
    let cancelled = false;
    const aborts = connectAborts.get(id) || new Set();
    connectAborts.set(id, aborts);
    /** @type {() => void} */ let abort = () => {};
    try {
      const pending = openConnection(p, String(pw));
      const stop = new Promise((resolve) => { abort = () => { cancelled = true; resolve(null); }; });
      aborts.add(abort);
      c = /** @type {import('oracledb').Connection} */ (await Promise.race([pending, stop]));
      if (cancelled) {
        pending.then((late) => closeOrDestroy(late), () => {}); // 取消後才連上的連線直接關閉
        ctx.log.info(`已取消連線「${p.name}」`);
        return { cancelled: true };
      }
    } catch (e) {
      const err = /** @type {any} */ (e);
      // 記住的密碼已失效（例如已變更），請使用者重新輸入
      if (fromSaved && err.errorNum === 1017) return { needPassword: true, reason: '記住的密碼已無法登入，請重新輸入' };
      throw err;
    } finally {
      aborts.delete(abort);
    }
    let info;
    try {
      info = await initConnection(c);
    } catch (err) {
      await c.close().catch(() => {});
      throw err;
    }
    /** @type {Session} */
    const s = {
      id: sid, seq, profile: p, conn: c, pending: false, running: false, stopping: false, stopRequested: false, forced: false,
      serverSession: info.serverSession, dbName: info.dbName, schema: info.schema, serverVersion: c.oracleServerVersionString, connectedAt: Date.now(),
    };
    sessions.set(sid, s);
    passwords.set(s, String(pw));

    // 連線已建立：記住密碼失敗只提示，不影響連線
    let rememberError = null;
    try {
      if (remember === true && !fromSaved) {
        if (!(await secretsAvailable())) throw new Error('這個平台版本或作業系統不支援安全儲存，無法記住密碼');
        await /** @type {any} */ (ctx.secrets).set(secretKey(id), String(pw));
        ctx.storage.set('savedPasswords', [...new Set([...savedPasswordIds(), id])]);
      } else if (remember === false) {
        await forgetPassword(id);
      }
    } catch (err) {
      rememberError = err instanceof Error ? err.message : String(err);
      ctx.log.warn(`無法記住密碼：${rememberError}`);
    }

    ctx.log.info(`已連線 ${sessName(s)}：${p.user}@${connectString(p)}（${Date.now() - t0}ms${fromSaved ? '，使用記住的密碼' : ''}，目前 ${sessions.size} 條連線）`);
    emit();
    return { ...state(), session: publicSession(s), savedPasswords: savedPasswordIds(), rememberError };
  }

  /** 取消正在建立的連線（主機沒有回應時不必等到逾時） */
  ctx.ui.handle('cancelConnect', (id) => { for (const abort of connectAborts.get(String(id)) || []) abort(); return true; });

  ctx.ui.handle('disconnectAll', async () => { await disconnectAll(); return state(); });
  ctx.ui.handle('disconnect', async (sid, opts) => { await disconnect(String(sid || ''), opts || {}); return state(); });

  /* ───────── 執行 ───────── */

  /**
   * binds 未提供而 SQL 含 :參數 時，回傳 { needBinds: [{ name, last }] } 讓畫面詢問；
   * 提供 binds（以大寫名稱為 key）時直接執行，並記住這次的值。
   */
  ctx.ui.handle('execute', async ({ sid, text, cursor, mode, binds }) => {
    const s = session(sid);
    if (s.running) throw new Error('這條連線上一個指令還在執行中');
    const list = /** @type {any[]} */ (mode === 'all' || mode === 'selection'
      ? splitSql(text)
      : [statementAt(text, Number(cursor) || 0)].filter(Boolean));
    if (!list.length) throw new Error('沒有可執行的 SQL');

    const names = [];
    const seen = new Set();
    for (const s of list) for (const n of bindNames(s.sql)) if (!seen.has(n.toUpperCase())) { seen.add(n.toUpperCase()); names.push(n); }
    /** @type {Record<string, BindValue>} */
    const remembered = ctx.storage.get('bindValues', {});
    if (names.length && !binds) {
      return { needBinds: names.map((n) => ({ name: n, last: remembered[n.toUpperCase()] || null })), range: list.length === 1 ? { start: list[0].start, end: list[0].end } : null };
    }
    /** @type {Record<string, BindValue>} */
    const values = {};
    for (const [k, v] of Object.entries(binds || {})) values[k.toUpperCase()] = /** @type {BindValue} */ (v);
    if (names.length) ctx.storage.set('bindValues', { ...remembered, ...values });

    const opt = { maxRows: Math.max(1, Number(setting('maxRows', 500))), autoCommit: !!setting('autoCommit', false) };
    s.running = true;
    s.stopping = false;
    s.stopRequested = false;
    s.forced = false;
    emit();
    const results = [];
    try {
      for (const stmt of list) {
        const r = await runOne(s, stmt, opt, values);
        results.push(r);
        if (!r.ok) break; // 腳本遇到錯誤即停止
        if (s.stopRequested) break; // 停止要求剛好落在兩句之間
      }
    } finally {
      s.running = false;
      s.stopping = false;
      const entry = list.map((s) => s.sql).join(';\n');
      ctx.storage.set('history', [entry, ...ctx.storage.get('history', []).filter((/** @type {string} */ h) => h !== entry)].slice(0, 50));
      emit();
    }
    return { results, state: state(), executed: results.length, total: list.length, stopped: s.stopRequested, range: list.length === 1 ? { start: list[0].start, end: list[0].end } : null };
  });

  /** 停止：請資料庫中斷目前的指令，連線與交易保留。不等資料庫回應，沒有回應時可改用強制中斷 */
  ctx.ui.handle('cancel', (sid) => {
    const s = sessions.get(String(sid || ''));
    if (s && s.running) {
      s.stopRequested = true;
      s.stopping = true;
      s.conn.break().catch((err) => ctx.log.warn(`停止指令失敗：${err.message}`));
      emit();
    }
    return state();
  });

  /**
   * 強制中斷：直接切斷連線，不等資料庫回應；未提交的交易會回滾。
   * reconnect 時用同一組帳號重新連線，保留分頁與工作區。
   */
  ctx.ui.handle('forceStop', async (sid, opts) => {
    const s = session(sid);
    const { conn, serverSession } = s;
    s.forced = true;
    destroy(conn);
    s.pending = false;
    ctx.log.warn(`已強制中斷 ${sessName(s)}（${label(s.profile)}）`);
    killServerSession(s, serverSession).then((ok) => { if (ok) ctx.log.info(`已終止資料庫端的工作階段 ${serverSession}`); }); // 背景處理，不讓畫面等待
    let reconnected = false;
    /** @type {string | null} */ let error = null;
    if (opts && opts.reconnect) {
      try {
        const c = await openConnection(s.profile, passwords.get(s) || '');
        try { Object.assign(s, await initConnection(c)); } catch (err) { destroy(c); throw err; }
        s.conn = c;
        reconnected = true;
      } catch (err) { error = err instanceof Error ? err.message : String(err); }
    }
    if (!reconnected && sessions.get(s.id) === s) sessions.delete(s.id);
    emit();
    return { state: state(), reconnected, error };
  });

  ctx.ui.handle('commit', async (sid) => { const s = session(sid); await s.conn.commit(); s.pending = false; emit(); return state(); });
  ctx.ui.handle('rollback', async (sid) => { const s = session(sid); await s.conn.rollback(); s.pending = false; emit(); return state(); });
  ctx.ui.handle('setAutoCommit', async (on) => { await ctx.settings.update('oracleSql.autoCommit', !!on); emit(); return state(); });

  /* ───────── 資料表瀏覽 ───────── */

  /** @param {any} sid @param {string} sql @param {Record<string, any>} [binds] */
  async function meta(sid, sql, binds = {}) {
    const s = session(sid);
    if (s.running) throw new Error('指令執行中，請稍後再試');
    const r = /** @type {any} */ (await s.conn.execute(sql, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 5000 }));
    return r.rows;
  }

  ctx.ui.handle('listSchemas', async ({ sid }) => {
    const own = (await meta(sid, "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS S FROM DUAL"))[0].S;
    let rows = [];
    try {
      rows = await meta(sid, "SELECT DISTINCT owner AS S FROM all_objects WHERE object_type IN ('TABLE','VIEW','PROCEDURE','FUNCTION','PACKAGE') AND owner IN (SELECT username FROM all_users WHERE oracle_maintained = 'N') ORDER BY 1");
    } catch {
      rows = []; // 舊版資料庫沒有 oracle_maintained 欄位
    }
    const list = rows.map((/** @type {any} */ r) => r.S);
    return { current: own, schemas: [...new Set([own, ...list].filter(Boolean))] };
  });

  ctx.ui.handle('listObjects', async ({ sid, owner }) => meta(sid, `
    SELECT o.object_name AS name, o.object_type AS type, o.status AS status, t.num_rows AS num_rows, c.comments AS comments
    FROM all_objects o
    LEFT JOIN all_tables t ON o.object_type = 'TABLE' AND t.owner = o.owner AND t.table_name = o.object_name
    LEFT JOIN all_tab_comments c ON o.object_type IN ('TABLE', 'VIEW') AND c.owner = o.owner AND c.table_name = o.object_name
    WHERE o.owner = :owner AND o.object_type IN ('TABLE', 'VIEW', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER') AND o.object_name NOT LIKE 'BIN$%'
    ORDER BY o.object_type, o.object_name`, { owner: String(owner || '').toUpperCase() }));

  ctx.ui.handle('describe', async ({ sid, owner, name }) => {
    const rows = await meta(sid, `
      SELECT c.column_id AS pos, c.column_name AS name, c.data_type AS type, c.data_length AS len, c.char_length AS char_len,
             c.data_precision AS prec, c.data_scale AS scale, c.nullable AS nullable, cc.comments AS comments,
             (SELECT 'Y' FROM all_cons_columns k JOIN all_constraints n ON n.owner = k.owner AND n.constraint_name = k.constraint_name
               WHERE n.constraint_type = 'P' AND k.owner = c.owner AND k.table_name = c.table_name AND k.column_name = c.column_name AND ROWNUM = 1) AS pk
      FROM all_tab_columns c
      LEFT JOIN all_col_comments cc ON cc.owner = c.owner AND cc.table_name = c.table_name AND cc.column_name = c.column_name
      WHERE c.owner = :owner AND c.table_name = :name
      ORDER BY c.column_id`, { owner: String(owner).toUpperCase(), name: String(name) });
    return rows.map((/** @type {any} */ r) => {
      let type = r.TYPE;
      if (/CHAR/.test(type)) type += `(${r.CHAR_LEN || r.LEN})`;
      else if (type === 'NUMBER' && r.PREC != null) type += r.SCALE ? `(${r.PREC},${r.SCALE})` : `(${r.PREC})`;
      else if (type === 'RAW') type += `(${r.LEN})`;
      return { pos: r.POS, name: r.NAME, type, nullable: r.NULLABLE === 'Y', pk: r.PK === 'Y', comments: r.COMMENTS || '' };
    });
  });

  /* ───────── 精靈、PL/SQL、DBML、傾印 ───────── */

  toolsApi = require('./tools').setup(ctx, {
    session, openExtra, readDbmsOutput, cell, emit, drop: (s) => { if (sessions.get(s.id) === s) sessions.delete(s.id); },
  });

  /* ───────── 產生 SQL 與資料編輯 ───────── */

  /**
   * 資料表的欄位資訊；名稱是同義詞時換成實際的資料表。找不到時回傳 null。
   * @param {any} sid @param {string} table SQL 中的資料表名稱
   */
  async function tableInfo(sid, table) {
    const parsed = sqlGen.parseTableName(table);
    const current = (await meta(sid, "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS S FROM DUAL"))[0].S;
    let owner = parsed.owner || current;
    let name = parsed.name;
    const read = () => meta(sid, `
      SELECT c.column_name AS name, c.data_type AS type, c.char_length AS char_len, c.nullable AS nullable, c.virtual_column AS virt,
             (SELECT 'Y' FROM all_cons_columns k JOIN all_constraints n ON n.owner = k.owner AND n.constraint_name = k.constraint_name
               WHERE n.constraint_type = 'P' AND k.owner = c.owner AND k.table_name = c.table_name AND k.column_name = c.column_name AND ROWNUM = 1) AS pk
      FROM all_tab_cols c
      WHERE c.owner = :owner AND c.table_name = :name AND c.hidden_column = 'NO'
      ORDER BY c.column_id`, { owner, name });
    let rows = await read();
    if (!rows.length) {
      const syn = (await meta(sid, `
        SELECT table_owner AS o, table_name AS n FROM all_synonyms
        WHERE synonym_name = :name AND owner IN (:owner, 'PUBLIC') AND db_link IS NULL
        ORDER BY CASE WHEN owner = 'PUBLIC' THEN 1 ELSE 0 END`, { owner, name }))[0];
      if (!syn) return null;
      owner = syn.O;
      name = syn.N;
      rows = await read();
      if (!rows.length) return null;
    }
    // GENERATED ALWAYS AS IDENTITY 不能指定值（12c 以前沒有這個檢視表）
    const identity = new Set(await meta(sid, "SELECT column_name AS n FROM all_tab_identity_cols WHERE owner = :owner AND table_name = :name AND generation_type = 'ALWAYS'", { owner, name })
      .then((list) => list.map((/** @type {any} */ x) => x.N), () => []));
    return rows.map((/** @type {any} */ c) => {
      const generated = c.VIRT === 'YES' || identity.has(c.NAME);
      return { name: c.NAME, type: c.TYPE, nullable: c.NULLABLE === 'Y', pk: c.PK === 'Y', generated, editable: !generated && sqlGen.isEditable(c.TYPE) };
    });
  }

  /** 產生 SQL 的對話框：每個結果欄位能不能用、預設要不要選 */
  ctx.ui.handle('sqlExportInfo', async ({ sid, table, columns }) => {
    /** @type {any[] | null} */
    let info = null;
    try { info = await tableInfo(sid, table); } catch { /* 連線忙碌或名稱不正確：不依資料表判斷 */ }
    const by = new Map((info || []).map((c) => [c.name, c]));
    const hasPk = !!info && info.some((c) => c.pk) && info.filter((c) => c.pk).every((c) => columns.some((/** @type {any} */ x) => x.name === c.name));
    const isRowid = (/** @type {any} */ c) => c.name === 'ROWID' && /ROWID/.test(c.type);
    const hasRowid = columns.some(isRowid);
    return {
      found: !!info,
      keyKind: hasPk ? 'pk' : hasRowid ? 'rowid' : 'all',
      columns: columns.map((/** @type {any} */ c) => {
        const t = by.get(c.name);
        const known = !info || !!t || isRowid(c);
        const comparable = known && sqlGen.isComparable(c.type);
        return {
          pk: !!(t && t.pk),
          insertable: known && !/ROWID/.test(c.type),
          use: known && !/ROWID/.test(c.type) && !(t && t.generated),
          comparable,
          key: comparable && (hasPk ? !!(t && t.pk) : hasRowid ? isRowid(c) : !/^TIMESTAMP|^BINARY_/.test(c.type)),
        };
      }),
    };
  });

  ctx.ui.handle('generateSql', (opt) => sqlGen.generateSql(opt));

  /** 沒有其他指令在執行時才執行 fn @template T @param {Session} s @param {() => Promise<T>} fn @returns {Promise<T>} */
  async function exclusive(s, fn) {
    if (s.running) throw new Error('這條連線上一個指令還在執行中');
    const { conn } = s;
    Object.assign(s, { running: true, stopping: false, stopRequested: false, forced: false });
    emit();
    try { return await fn(); } finally {
      Object.assign(s, { running: false, stopping: false });
      if (!s.forced && !conn.isHealthy() && sessions.get(s.id) === s) sessions.delete(s.id); // 連線已斷：不再顯示為已連線
      emit();
    }
  }

  /**
   * 載入可編輯的資料：查詢單一資料表的所有欄位與 ROWID。
   * 條件含 :參數而沒有提供值時，回傳 { needBinds }，與 execute 相同。
   */
  ctx.ui.handle('editLoad', async ({ sid, table, alias, tail, binds }) => {
    const s = session(sid);
    const sql = sqlGen.buildEditQuery({ table, alias, tail });
    /** @type {Record<string, BindValue>} */
    const remembered = ctx.storage.get('bindValues', {});
    /** @type {Record<string, BindValue>} */
    const values = {};
    for (const [k, v] of Object.entries(binds || {})) values[k.toUpperCase()] = /** @type {BindValue} */ (v);
    const names = bindNames(sql);
    if (names.some((n) => !values[n.toUpperCase()])) {
      return { needBinds: names.map((n) => ({ name: n, last: values[n.toUpperCase()] || remembered[n.toUpperCase()] || null })) };
    }
    if (names.length) ctx.storage.set('bindValues', { ...remembered, ...values });
    const info = await tableInfo(sid, table);
    if (!info) throw new Error(`找不到資料表 ${table}，或沒有權限讀取它的欄位`);
    const r = /** @type {any} */ (await exclusive(s, () => runOne(s, { sql, plsql: false }, { maxRows: Math.max(1, Number(setting('maxRows', 500))), autoCommit: false }, values)));
    if (!r.ok) {
      // ORA-01445 / 01446：檢視表含 JOIN、DISTINCT、GROUP BY 時沒有 ROWID
      throw new Error(/ORA-0144[56]/.test(r.error) ? `這個檢視表沒有可對應的 ROWID，不能編輯（${r.error}）` : r.error);
    }
    const by = new Map(info.map((/** @type {any} */ c) => [c.name, c]));
    const last = r.columns.length - 1;
    return {
      sql, ms: r.ms, truncated: r.truncated, binds: values,
      columns: r.columns.slice(0, last).map((/** @type {any} */ c) => ({ ...c, ...(by.get(c.name) || { editable: false }), type: c.type })),
      rows: r.rows.map((/** @type {any[]} */ row) => ({ rowid: row[last], values: row.slice(0, last) })),
    };
  });

  /** @param {any} sid @param {string} table @param {any} changes */
  async function changeStatements(sid, table, changes) {
    const info = await tableInfo(sid, table);
    if (!info) throw new Error(`找不到資料表 ${table}`);
    return sqlGen.buildChanges(table, info.filter((/** @type {any} */ c) => c.editable), changes);
  }

  /** 預覽：把變更組成完整的 INSERT / UPDATE / DELETE 指令，不執行 */
  ctx.ui.handle('editPreview', ({ sid, table, changes }) => changeStatements(sid, table, changes));

  /**
   * 執行變更。全部成功才算數：任何一句失敗，或更新／刪除不是剛好一列，就回復到執行前（不影響先前未提交的交易）。
   */
  ctx.ui.handle('editApply', async ({ sid, table, changes }) => {
    const s = session(sid);
    const list = await changeStatements(sid, table, changes);
    const autoCommit = !!setting('autoCommit', false);
    await exclusive(s, async () => {
      const { conn } = s; // 強制中斷後重新連線會換掉 s.conn：這批變更不可接著在新連線上執行
      await conn.execute('SAVEPOINT tdx_edit');
      let sql = '';
      try {
        for (const st of list) {
          if (s.stopRequested) throw new Error('已停止執行');
          sql = st.sql;
          const r = await conn.execute(sql, {}, { autoCommit: false });
          if (r.rowsAffected !== 1) throw new Error(`影響 ${r.rowsAffected ?? 0} 列（應為 1 列），這筆資料可能已被刪除或搬移，請重新查詢`);
        }
      } catch (err) {
        await conn.execute('ROLLBACK TO SAVEPOINT tdx_edit').catch(() => {}); // 連線已斷時由資料庫回復，仍回報原本的錯誤
        const short = sql.length > 500 ? `${sql.slice(0, 500)}…` : sql;
        throw new Error(`${err instanceof Error ? err.message : err}\n\n${short}\n\n這次的變更都沒有寫入。`);
      }
      s.pending = true;
      if (autoCommit) { await conn.commit(); s.pending = false; }
    });
    return { count: list.length, committed: autoCommit, state: state() };
  });

  /* ───────── 逆向工程：由現有物件產生 DDL ───────── */

  /** @param {import('oracledb').Connection} conn @returns {import('./ddl-export').Query} */
  const dictQuery = (conn) => async (sql, binds) => /** @type {any} */ (await conn.execute(sql, binds, { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 0 })).rows;

  ctx.ui.handle('ddlObjects', async ({ sid, owner }) => {
    const s = session(sid);
    return exclusive(s, () => ddlExport.listDdlObjects(dictQuery(s.conn), String(owner || '')));
  });

  /** 產生期間以 ddlProgress 事件回報進度；可用 cancel 停止、forceStop 強制中斷 */
  ctx.ui.handle('generateDdl', async ({ sid, owner, objects, options }) => {
    const s = session(sid);
    return exclusive(s, async () => {
      const { conn } = s; // 強制中斷後重新連線會換掉 s.conn：不可接著在新連線上產生
      return ddlExport.generateDdl({
        conn, query: dictQuery(conn), owner: String(owner || ''), objects, options,
        isCancelled: () => s.stopRequested || s.forced,
        onProgress: (done, total) => ctx.ui.emit('ddlProgress', { sid: s.id, done, total }),
      }).catch((err) => { throw s.stopRequested || s.forced ? new Error('已停止產生') : err; }); // 準備階段的查詢被停止時是 ORA-01013
    });
  });

  /* ───────── SQL 保存 ───────── */

  ctx.ui.handle('saveSnippet', ({ id, name, sql }) => {
    const n = String(name || '').trim();
    if (!n) throw new Error('請輸入名稱');
    if (!String(sql || '').trim()) throw new Error('沒有可儲存的 SQL');
    const list = snippets();
    const existing = id ? list.find((x) => x.id === id) : list.find((x) => x.name === n);
    const item = { id: existing ? existing.id : crypto.randomUUID(), name: n, sql: String(sql), updatedAt: Date.now() };
    ctx.storage.set('snippets', [item, ...list.filter((x) => x.id !== item.id)]);
    return snippets();
  });

  ctx.ui.handle('removeSnippet', (id) => {
    ctx.storage.set('snippets', snippets().filter((x) => x.id !== id));
    return snippets();
  });

  ctx.ui.handle('openSqlFile', async () => {
    const r = await ctx.window.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'SQL', extensions: ['sql', 'txt'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const file = r.filePaths[0];
    if (fs.statSync(file).size > 5 * 1024 * 1024) throw new Error('檔案超過 5 MB');
    return { path: file, name: path.basename(file), sql: fs.readFileSync(file, 'utf8').replace(/^﻿/, '') };
  });

  ctx.ui.handle('saveSqlFile', async ({ sql, name }) => {
    const r = await ctx.window.showSaveDialog({ defaultPath: `${String(name || 'query').replace(/[\\/:*?"<>|]/g, '_')}.sql`, filters: [{ name: 'SQL', extensions: ['sql'] }] });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, String(sql), 'utf8');
    return r.filePath;
  });

  /** 編輯器的查詢結果用 tooldock.table 分享給其他工具（例如報表產生器、資料轉換） */
  ctx.ui.handle('shareTable', async ({ columns, rows, sql, truncated, profile }) => {
    const exchange = /** @type {any} */ (ctx).exchange; // tooldock-types 尚未包含 ctx.exchange
    if (!exchange) throw new Error('需要 ToolDock 1.4.0 以上才能分享結果');
    const firstLine = String(sql || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const pkg = exchange.create('tooldock.table', toTable(columns, rows), {
      title: `Oracle 查詢結果：${firstLine}`.slice(0, 200),
      description: `由 Oracle SQL 工具${profile ? `（${profile}）` : ''}執行的查詢，共 ${rows.length} 筆${truncated ? '（已截斷）' : ''}`,
    });
    return exchange.share(pkg);
  });

  ctx.ui.handle('exportCsv', async ({ columns, rows }) => {
    const r = await ctx.window.showSaveDialog({ defaultPath: `query-${Date.now()}.csv`, filters: [{ name: 'CSV', extensions: ['csv'] }] });
    if (r.canceled || !r.filePath) return null;
    /** @param {any} v */
    const esc = (v) => {
      if (v === null || v === undefined) return '';
      const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const body = [columns.map((/** @type {any} */ c) => esc(c.name)).join(','), ...rows.map((/** @type {any[]} */ row) => row.map(esc).join(','))].join('\r\n');
    fs.writeFileSync(r.filePath, `﻿${body}\r\n`, 'utf8'); // BOM 讓 Excel 正確顯示中文
    return r.filePath;
  });

  /* ───────── 資料交換：接收 tooldock.sql（ToolDock 1.4.0 以上） ───────── */

  const exchange = require('./exchange').setup(ctx, {
    profiles,
    connectString,
    savedPasswordIds,
    savedPassword: async (id) => (ctx.secrets && savedPasswordIds().includes(id) ? ctx.secrets.get(secretKey(id)).catch(() => null) : null),
  });
  exchangeApi = exchange;

  ctx.subscriptions.push(
    { dispose: () => { exchange.dispose(); exchangeApi = null; } },
    ctx.commands.register('oracleSql.open', () => ctx.window.openView('oracleSql.main')),
    ctx.commands.register('oracleSql.disconnect', () => disconnectAll()),
    ctx.settings.onDidChange(() => emit()),
  );
};

/**
 * contributes.exchange.imports[].handler：其他工具分享的 tooldock.sql。
 * 平台會先開啟 oracleSql.main 畫面，使用者在畫面上預覽、試跑、確認後才回傳。
 * @param {import('tooldock-types').ExtensionContext} _ctx @param {any} pkg @param {any} info
 */
exports.importSql = (_ctx, pkg, info) => {
  if (!exchangeApi) throw new Error('Oracle SQL 工具尚未啟用完成');
  return exchangeApi.importSql(pkg, info);
};

/**
 * 平台結束前：回滾未提交的交易並關閉連線
 * @param {import('tooldock-types').ExtensionContext} ctx
 */
exports.onBeforeQuit = async (ctx) => {
  if (toolsApi) await toolsApi.dispose();
  for (const s of [...sessions.values()]) {
    if (s.pending) ctx.log.warn(`平台結束：「${s.profile.name}」未提交的交易已回滾`);
    try { await closeSession(s, false); } catch { /* 忽略 */ }
  }
};

exports.deactivate = async () => {
  if (toolsApi) await toolsApi.dispose();
  toolsApi = null;
  await Promise.all([...sessions.values()].map((s) => closeSession(s, false).catch(() => {})));
  sessions.clear();
};
