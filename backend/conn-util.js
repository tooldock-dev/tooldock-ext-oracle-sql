'use strict';
/** 立即切斷連線，不等資料庫回應。尚未完成的呼叫會以 NJS-500 結束，未提交的交易由資料庫回滾。 */

/** @param {any} conn */
function destroy(conn) {
  try {
    // node-oracledb 沒有公開「直接切斷」的方法：close({ drop: true }) 會等目前的呼叫結束（例如 SLEEP 會等到睡完）。
    const ns = conn._impl && conn._impl.nscon;
    if (ns && typeof ns.forceDisconnect === 'function') ns.forceDisconnect();
  } catch { /* 改用下面的正常關閉 */ }
  conn.close({ drop: true }).catch(() => {});
}

/** 在時限內關閉（先回滾）；對方沒有回應就切斷 @param {any} conn @param {number} [ms] */
async function closeOrDestroy(conn, ms = 5000) {
  /** @type {any} */ let timer;
  const ok = await Promise.race([
    (async () => { await conn.rollback(); await conn.close(); return true; })().catch(() => false),
    new Promise((r) => { timer = setTimeout(() => r(false), ms); }),
  ]);
  clearTimeout(timer);
  if (!ok) destroy(conn);
}

module.exports = { destroy, closeOrDestroy };
