'use strict';
/**
 * 读缓存：按数据库版本号（meta.data_version，由触发器在任意写入连接上自增）立即失效。
 * 仅用于无用户会话副作用、可重复计算的读接口结果；条目有容量上限，避免低配 NAS 内存被吃满。
 */
const db = require('../db');

const MAX_ENTRIES = 200;
const versionStmt = db.prepare("SELECT v FROM meta WHERE k = 'data_version'");
const map = new Map();

function version() {
  return versionStmt.get()?.v ?? 0;
}

/**
 * @param {string} key 缓存键（必须包含所有影响结果的参数，以及有用户相关结果时的用户 id）
 * @param {number} ttlMs 最长缓存时间（写操作会通过版本号提前失效）
 * @param {() => any} compute 未命中时的计算函数（必须同步且快速）
 */
function get(key, ttlMs, compute) {
  const v = version();
  const now = Date.now();
  const hit = map.get(key);
  if (hit && hit.v === v && hit.exp > now) {
    // 触碰一下保持 LRU 顺序
    map.delete(key);
    map.set(key, hit);
    return hit.data;
  }
  const data = compute();
  if (data !== undefined) {
    map.set(key, { v, exp: now + ttlMs, data });
    while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
  }
  return data;
}

function clear() { map.clear(); }

function size() { return map.size; }

module.exports = { get, clear, size, version };
