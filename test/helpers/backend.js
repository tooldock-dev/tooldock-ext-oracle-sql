'use strict';
/** 用假的 ctx 啟動整個後端，連到真正的 Oracle（環境變數見 oracle.test.js）。物件名稱以 TDX_Z_ 開頭，結束時刪除。 */
const assert = require('node:assert/strict');
const os = require('os');

const { ORACLE_TEST_CONNECT: connectString, ORACLE_TEST_USER: user, ORACLE_TEST_PASSWORD: password } = process.env;
const skip = !(connectString && user && password) && '沒有設定 ORACLE_TEST_CONNECT / ORACLE_TEST_USER / ORACLE_TEST_PASSWORD';
const sleep = (/** @type {number} */ ms) => new Promise((r) => { setTimeout(r, ms); });

function backend() {
  const handlers = new Map();
  const store = new Map();
  const box = { savePath: '' };
  const ctx = {
    paths: { data: os.tmpdir() },
    settings: { get: (_k, d) => d, onDidChange: () => ({ dispose() {} }) },
    storage: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => { store.set(k, v); } },
    log: { info() {}, warn() {}, error() {} },
    ui: { handle: (n, fn) => handlers.set(n, fn), emit() {} },
    commands: { register: () => ({ dispose() {} }) },
    window: { setStatus: async () => {}, showSaveDialog: async () => ({ canceled: false, filePath: box.savePath }) },
    subscriptions: [],
  };
  const mod = require('../../backend/index.js');
  mod.activate(/** @type {any} */ (ctx));
  return { call: async (n, ...a) => handlers.get(n)(...a), box, mod };
}

/** @param {import('node:test').TestContext} t */
async function start(t) {
  const b = backend();
  const T = `TDX_Z_${Date.now().toString(36).toUpperCase()}${process.pid % 1000}`;
  const profile = await b.call('saveProfile', { name: '測試', user, connectString });
  const connect = async () => (await b.call('connect', profile.id, password, { newSession: true })).session.id;
  const exec = async (sid, text, binds = {}) => {
    const r = await b.call('execute', { sid, text, mode: 'all', binds });
    const bad = r.results.find((x) => !x.ok);
    assert.ok(!bad, bad && `${bad.error}\n${bad.sql.slice(0, 2000)}`);
    return r.results;
  };
  t.after(async () => {
    await b.mod.deactivate();
    const sid = await connect();
    await b.call('execute', { sid, mode: 'all', binds: {}, text: `BEGIN
      FOR o IN (SELECT object_name n, object_type t FROM user_objects WHERE object_name LIKE '${T}%' AND object_type IN ('VIEW','PROCEDURE','FUNCTION','PACKAGE')) LOOP EXECUTE IMMEDIATE 'DROP ' || o.t || ' ' || o.n; END LOOP;
      FOR o IN (SELECT table_name n FROM user_tables WHERE table_name LIKE '${T}%') LOOP EXECUTE IMMEDIATE 'DROP TABLE ' || o.n || ' CASCADE CONSTRAINTS PURGE'; END LOOP;
    END;\n/` });
    await b.mod.deactivate();
  });
  return { ...b, T, owner: String(user).toUpperCase(), connect, exec };
}

module.exports = { start, skip, sleep, user, password, connectString };
