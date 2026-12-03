/* ============================================================
 * CrushLens CloudBase · D1 兼容层（PostgreSQL 实现）
 * ------------------------------------------------------------
 * worker/index.mjs 里全部 SQL 都是 Cloudflare D1 的写法：
 *   env.DB.prepare(sql).bind(...).first() / .all() / .run()
 * 这里用 pg 实现同样的接口，把 `?` 占位符换成 `$n`，
 * 这样 worker 业务代码一行都不用改。
 *
 * 连接信息由 CloudBase 云函数自动注入：
 *   PGHOST / PGPORT / PGDATABASE / PGUSER / PGPASSWORD
 * ============================================================ */
'use strict';

const { Pool, types } = require('pg');

// BIGINT(int8) 与 NUMERIC 默认返回字符串；本项目里它们只表示时间戳/计数，
// 全部安全落在 Number 精度内，直接转数字，避免 worker 里出现字符串比较。
types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));

const DDL = [
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE,
    name TEXT,
    password_hash TEXT,
    salt TEXT,
    provider TEXT NOT NULL DEFAULT 'password',
    github_id TEXT,
    avatar TEXT,
    created_at BIGINT NOT NULL,
    last_login BIGINT,
    login_count BIGINT NOT NULL DEFAULT 0,
    partner_count BIGINT NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_accounts_github ON accounts(github_id)`,
  `CREATE TABLE IF NOT EXISTS codes (
    email TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    tries BIGINT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id)`,
  `CREATE TABLE IF NOT EXISTS rate (
    bucket TEXT PRIMARY KEY,
    count BIGINT NOT NULL DEFAULT 0,
    window_start BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS usage_events (
    id BIGSERIAL PRIMARY KEY,
    kind TEXT NOT NULL,
    platform TEXT,
    msg_bucket BIGINT,
    app_version TEXT,
    created_at BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_kind_time ON usage_events(kind, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_time ON usage_events(created_at)`
];

// 冷启动只建一次表；用 advisory lock 防止多个实例同时建表互相报错。
let schemaReady = null;
function ensureSchema(pool) {
  if (schemaReady) return schemaReady;
  schemaReady = (async () => {
    const client = await pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock(74821231)');
      for (const sql of DDL) await client.query(sql);
    } finally {
      try { await client.query('SELECT pg_advisory_unlock(74821231)'); } catch (e) { /* ignore */ }
      client.release();
    }
  })().catch((err) => {
    schemaReady = null; // 失败后下一次请求重试
    throw err;
  });
  return schemaReady;
}

function toPg(sql) {
  let i = 0;
  // 项目里的 SQL 没有字符串字面量包含 '?'，直接顺序替换即可。
  return sql.replace(/\?/g, () => '$' + (++i));
}

class Statement {
  constructor(pool, sql, params) {
    this.pool = pool;
    this.sql = sql;
    this.params = params || [];
  }
  bind(...params) {
    return new Statement(this.pool, this.sql, params);
  }
  async first() {
    const r = await this.pool.query(toPg(this.sql), this.params);
    return r.rows[0] || null;
  }
  async all() {
    const r = await this.pool.query(toPg(this.sql), this.params);
    return { results: r.rows, success: true };
  }
  async run() {
    const r = await this.pool.query(toPg(this.sql), this.params);
    return { success: true, changes: r.rowCount || 0, lastRowId: null };
  }
}

class DB {
  constructor(pool) { this.pool = pool; }
  prepare(sql) { return new Statement(this.pool, sql, []); }
  async batch(statements) {
    const out = [];
    for (const st of statements) out.push(await st.all());
    return out;
  }
}

let cachedDB = null;
function createDB() {
  if (cachedDB) return cachedDB;
  const host = process.env.PGHOST || process.env.PG_HOST;
  const database = process.env.PGDATABASE || process.env.PG_DATABASE;
  const user = process.env.PGUSER || process.env.PG_USER;
  const password = process.env.PGPASSWORD || process.env.PG_PASSWORD;
  const port = Number(process.env.PGPORT || process.env.PG_PORT || 5432);
  if (!host || !database || !user) {
    throw new Error('PostgreSQL 连接信息缺失：云函数未注入 PGHOST/PGDATABASE/PGUSER');
  }
  const useSsl = String(process.env.PGSSL || 'true') !== 'false';
  const pool = new Pool({
    host,
    port,
    database,
    user,
    password,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
    max: 4,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 8000
  });
  pool.on('error', (err) => console.error('pg pool error:', err && err.message));
  const db = new DB(pool);
  db.ready = () => ensureSchema(pool);
  cachedDB = db;
  return db;
}

module.exports = { createDB, DDL };
