/* ============================================================
 * CrushLens CloudBase · 云函数入口
 * ------------------------------------------------------------
 * 把 CloudBase 的 HTTP 事件转换成标准 Request，交给
 * worker/index.mjs（原 Cloudflare Worker 代码，逻辑零改动），
 * 再把 Response 转回 CloudBase 需要的 { statusCode, headers, body }。
 * ============================================================ */
'use strict';

const { createDB } = require('./db');

let workerPromise = null;
function loadWorker() {
  if (!workerPromise) workerPromise = import('./worker/index.mjs').then((m) => m.default);
  return workerPromise;
}

const SKIP_HEADERS = new Set(['host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding']);

function buildHeaders(raw) {
  const out = {};
  Object.keys(raw || {}).forEach((k) => {
    const lk = k.toLowerCase();
    if (SKIP_HEADERS.has(lk)) return;
    const v = raw[k];
    if (v === null || v === undefined) return;
    out[lk] = Array.isArray(v) ? v.join(', ') : String(v);
  });
  return out;
}

function buildRequest(event) {
  if (typeof Request !== 'undefined' && event instanceof Request) return event;

  const method = String(event.httpMethod || event.method || 'GET').toUpperCase();
  const rawPath = String(event.path || event.rawPath || event.requestContext?.path || '/');

  // query：优先 queryStringParameters，其次 rawQueryString
  let qs = '';
  const params = event.queryStringParameters;
  if (params && typeof params === 'object' && Object.keys(params).length) {
    const usp = new URLSearchParams();
    Object.keys(params).forEach((k) => {
      if (params[k] !== null && params[k] !== undefined) usp.append(k, String(params[k]));
    });
    qs = usp.toString();
  }
  if (!qs && event.rawQueryString) qs = String(event.rawQueryString);

  const url = 'https://cloudbase.local' + (rawPath.startsWith('/') ? rawPath : '/' + rawPath) + (qs ? '?' + qs : '');

  let body = event.body;
  if (body && (event.isBase64Encoded || event.base64Encoded)) {
    body = Buffer.from(body, 'base64').toString('utf8');
  }

  const init = { method, headers: buildHeaders(event.headers) };
  if (method !== 'GET' && method !== 'HEAD' && body !== null && body !== undefined) init.body = body;
  return new Request(url, init);
}

async function toResult(resp) {
  const headers = {};
  resp.headers.forEach((value, key) => { headers[key] = value; });
  // Node 18.14+ 支持 getSetCookie()，保证多个 Set-Cookie 不被合并。
  if (typeof resp.headers.getSetCookie === 'function') {
    const cookies = resp.headers.getSetCookie();
    if (cookies && cookies.length) {
      delete headers['set-cookie'];
      headers['set-cookie'] = cookies;
    }
  }
  const body = resp.body ? await resp.text() : '';
  return { statusCode: resp.status, headers, body, isBase64Encoded: false };
}

exports.main = async (event) => {
  try {
    const db = createDB();
    await db.ready();
    const worker = await loadWorker();
    const env = Object.assign({}, process.env, { DB: db });
    const request = buildRequest(event || {});
    const resp = await worker.fetch(request, env);
    return await toResult(resp);
  } catch (err) {
    console.error('cloudbase adapter error:', err && err.stack ? err.stack : err);
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ error: '服务暂时不可用，请稍后再试', code: 'ADAPTER_ERROR' }),
      isBase64Encoded: false
    };
  }
};
