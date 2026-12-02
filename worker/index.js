/* ============================================================
 * CrushLens Cloud · Cloudflare Worker (ES module)
 * ------------------------------------------------------------
 * Only ACCOUNT METADATA is stored in D1. Chat content never
 * leaves the browser. All crypto here stays within Workers Free
 * 10ms CPU budget: exactly one HMAC-SHA256 per password op; the
 * expensive PBKDF2 (100k) runs in the browser via crypto.subtle.
 * ============================================================ */

const SESSION_TTL = 7 * 24 * 3600 * 1000;
const CODE_TTL = 10 * 60 * 1000;
const COOKIE = 'cl_session';

/* ---------------- CORS / origin allowlist ---------------- */
// Hard fact: GitHub device/oauth endpoints are 404 cross-origin, so this
// relay is mandatory. We accept only the site and localhost dev origins.
// 自托管时放行 SITE_ORIGIN 配置的来源（取「协议+主机」部分，去掉路径）。
// 每个请求按 env 重算，避免多租户/测试间串味。
let EXTRA_ORIGIN = '';
function allowedOrigin(origin) {
  if (!origin) return false;
  if (origin === 'https://him-wang.github.io') return true;
  if (EXTRA_ORIGIN && origin === EXTRA_ORIGIN) return true;
  // http://localhost:* and http://127.0.0.1:* on any port
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}
function cors(origin) {
  // 只允许白名单来源；对非法/缺失来源完全不返回 CORS 头，
  // 浏览器会自行阻止跨源读取。绝不 reflect 'null' 同时带 Allow-Credentials。
  if (!allowedOrigin(origin)) return { 'Vary': 'Origin' };
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    // Authorization 是主通道：Bearer Token 不依赖第三方 Cookie，
    // Safari / 开启 Cookie 拦截的浏览器也能登录。
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '600'
  };
}
function json(body, status, origin, extraHeaders) {
  const h = new Headers();
  Object.entries(cors(origin)).forEach(([k, v]) => h.set(k, v));
  h.set('Content-Type', 'application/json; charset=utf-8');
  Object.entries(extraHeaders || {}).forEach(([k, v]) => {
    if (Array.isArray(v)) v.forEach((one) => h.append(k, one));
    else h.set(k, v);
  });
  return new Response(JSON.stringify(body), { status: status || 200, headers: h });
}
function fail(status, msg, origin) { return json({ error: msg }, status, origin); }

/* ---------------- crypto helpers ---------------- */
function bufToHex(buf) { return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join(''); }
function randHex(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return bufToHex(a); }
async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return bufToHex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
}
async function sha256Hex(data) {
  return bufToHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data)));
}
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function validEmail(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || '').trim().toLowerCase()); }

// Cryptographically secure 6-digit code. Rejection sampling avoids modulo bias
// (never derive auth codes from Math.random()).
function random6Digit() {
  const a = new Uint32Array(1);
  const span = 900000;
  const limit = Math.floor(4294967296 / span) * span;
  do { crypto.getRandomValues(a); } while (a[0] >= limit);
  return String(100000 + (a[0] % span));
}

/* ---------------- request helpers ---------------- */
async function body(req) {
  try { return await req.json(); } catch (e) { return {}; }
}
function clientIp(req) {
  return req.headers.get('CF-Connecting-IP') || req.headers.get('X-Forwarded-For') || 'unknown';
}
function cookieValue(req, name) {
  const raw = req.headers.get('Cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
function sessionCookie(token, maxAge) {
  // SameSite=None is required: the site (github.io) and API (workers.dev)
  // are cross-site. Secure + HttpOnly keep the token off JS + plaintext HTTP.
  return `${COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=None`;
}

/* ---------------- session ---------------- */
// 优先 Authorization: Bearer。Cookie 只作为旧客户端兼容通道，
// 不再承担主登录态——跨站 Cookie 在 Safari / 第三方 Cookie 拦截下不可靠。
function bearerToken(req) {
  const h = req.headers.get('Authorization') || '';
  const m = h.match(/^Bearer\s+([0-9a-f]{64})$/i);
  return m ? m[1].toLowerCase() : null;
}
function requestToken(req) {
  return bearerToken(req) || cookieValue(req, COOKIE);
}
async function readSession(env, req) {
  const token = requestToken(req);
  if (!token) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare('SELECT account_id, expires_at FROM sessions WHERE token_hash=?').bind(hash).first();
  if (!row || row.expires_at < Date.now()) return null;
  return row.account_id;
}
async function issueSession(env, accountId) {
  const token = randHex(32);
  const hash = await sha256Hex(token);
  const now = Date.now();
  await env.DB.prepare('INSERT INTO sessions(token_hash, account_id, created_at, expires_at) VALUES(?,?,?,?)')
    .bind(hash, accountId, now, now + SESSION_TTL).run();
  return token;
}
// Return a JSON response that also carries the session cookie.
async function withSession(env, origin, accountId, payload, status) {
  const token = await issueSession(env, accountId);
  // 同时把 token 放进响应体：前端存 localStorage 并用 Bearer 发请求。
  // Cookie 仍然下发，只是作为旧客户端/兼容通道。
  return json(Object.assign({}, payload, { token }), status || 200, origin, {
    'Set-Cookie': sessionCookie(token, Math.floor(SESSION_TTL / 1000))
  });
}

/* ---------------- rate limiting (D1, never KV) ---------------- */
async function rateHit(env, bucket, limit, windowMs) {
  const now = Date.now();
  const row = await env.DB.prepare('SELECT count, window_start FROM rate WHERE bucket=?').bind(bucket).first();
  if (!row || now - row.window_start >= windowMs) {
    await env.DB.prepare('INSERT INTO rate(bucket,count,window_start) VALUES(?,?,?) ON CONFLICT(bucket) DO UPDATE SET count=excluded.count, window_start=excluded.window_start')
      .bind(bucket, 1, now).run();
    return { ok: true, remaining: limit - 1 };
  }
  if (row.count >= limit) return { ok: false, remaining: 0 };
  await env.DB.prepare('UPDATE rate SET count=count+1 WHERE bucket=?').bind(bucket).run();
  return { ok: true, remaining: limit - row.count - 1 };
}

/* ---------------- 开发端白名单（唯一可信的权限边界） ----------------
   只有这里列出的 GitHub 账号能进开发端。前端那份校验只是体验层，
   真正的门在这——前端改一行绕过它也拿不到 /admin/* 的任何数据。

   用不可变的 GitHub 数字 id，不用 login：login 可以改名，id 不能。
   Him-Wang    -> 106427909
   1102-seven  -> 355639050
   额外可用环境变量 ADMIN_GITHUB_IDS（逗号分隔）追加，不必改代码。 */
const ADMIN_GITHUB_IDS = ['gh_106427909', 'gh_355639050'];

function adminIdSet(env) {
  const set = new Set(ADMIN_GITHUB_IDS);
  String((env && env.ADMIN_GITHUB_IDS) || '')
    .split(',').map((s) => s.trim()).filter(Boolean)
    .forEach((s) => set.add(s.startsWith('gh_') ? s : 'gh_' + s));
  return set;
}

/* 该账号是否允许进开发端。OWNER_EMAIL 仍作为兼容通道，
   让已在用旧配置的部署不至于把自己锁在门外。 */
function isAdminAccount(env, acc) {
  if (!acc) return false;
  if (acc.github_id && adminIdSet(env).has(String(acc.github_id))) return true;
  const owner = String((env && env.OWNER_EMAIL) || '').trim().toLowerCase();
  return !!(owner && acc.email && String(acc.email).trim().toLowerCase() === owner);
}

/* ---------------- anonymous usage telemetry ----------------
   只记录服务端可见的事件（注册/登录/重置）与浏览器 opt-in 上报的
   匿名事件。绝不写 email / name / 账号 id / 聊天内容。 */
const USAGE_KINDS = new Set(['signup', 'login', 'password_reset', 'import', 'app_open']);
function bucketMsgs(n) {
  const x = Math.max(0, Math.floor(Number(n) || 0));
  if (x <= 0) return 0;
  if (x < 10) return 5;
  if (x < 50) return 25;
  if (x < 100) return 75;
  if (x < 500) return 250;
  if (x < 1000) return 750;
  return 1000;
}
async function recordUsage(env, kind, opts) {
  if (!USAGE_KINDS.has(kind)) return;
  try {
    const o = opts || {};
    await env.DB.prepare('INSERT INTO usage_events(kind,platform,msg_bucket,app_version,created_at) VALUES(?,?,?,?,?)')
      .bind(kind, o.platform || null, o.msgBucket == null ? null : bucketMsgs(o.msgBucket), String(o.appVersion || '').slice(0, 32) || null, Date.now()).run();
  } catch (e) { /* 统计失败绝不影响主流程 */ }
}

/* ---------------- GitHub 透明镜像（token 只在服务端） ----------------
   把汇总数据写到一个仓库的 stats.json，让「仓库里能看到真实数据」。
   token 作为 Worker secret（GH_MIRROR_TOKEN）保存，绝不下发浏览器；
   没配 token/repo 时静默跳过，不影响任何主流程。 */
const MIRROR_PATH = 'cl-stats.json';
async function mirrorStats(env, stats) {
  const token = env.GH_MIRROR_TOKEN;
  const repo = String(env.GH_MIRROR_REPO || '').trim();
  if (!token || !/^[^/\s]+\/[^/\s]+$/.test(repo)) return { mirrored: false, reason: 'not_configured' };
  try {
    const api = 'https://api.github.com/repos/' + repo + '/contents/' + MIRROR_PATH;
    const headers = {
      'Authorization': 'Bearer ' + token, 'User-Agent': 'CrushLens', 'Accept': 'application/vnd.github+json'
    };
    // 先读现有 sha（PUT 更新必须有 sha）
    let sha = null;
    const cur = await fetch(api, { headers });
    if (cur.ok) { const j = await cur.json(); sha = j.sha || null; }
    const content = JSON.stringify({ updated_at: new Date().toISOString(), stats }, null, 2);
    // UTF-8 安全的 base64（不依赖已弃用的 unescape）
    const bytes = new TextEncoder().encode(content);
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const body = {
      message: 'chore: update CrushLens anonymous stats',
      content: btoa(binary),
      branch: env.GH_MIRROR_BRANCH || 'main'
    };
    if (sha) body.sha = sha;
    const put = await fetch(api, { method: 'PUT', headers, body: JSON.stringify(body) });
    if (!put.ok) return { mirrored: false, reason: 'github_' + put.status };
    return { mirrored: true };
  } catch (e) { return { mirrored: false, reason: 'error' }; }
}

/* ---------------- account whitelist (NO chat content) ---------------- */
function publicAccount(a) {
  return {
    id: a.id, email: a.email, name: a.name, provider: a.provider,
    github_id: a.github_id || null,
    avatar: a.avatar || null, created_at: a.created_at, last_login: a.last_login,
    login_count: a.login_count, partner_count: a.partner_count
  };
}

/* ---------------- mail ---------------- */
// EmailJS 的 Public Key 是可公开的标识符（不是密钥），内置为常量：
// Cloudflare 环境变量里曾录入过一份错值，保留环境变量只会让发信持续 404。
const EMAILJS_PUBLIC_KEY = 'FqjNlp1dNuir8hiSk';

async function sendCodeMail(env, email, code) {
  const subject = '心动镜验证码';
  const htmlContent = `<div style="font-family:sans-serif;line-height:1.7"><h2>心动镜 · 邮箱验证</h2><p>你的验证码是：</p><div style="font-size:34px;font-weight:700;letter-spacing:8px;color:#e11d48">${code}</div><p style="color:#76706c">10 分钟内有效。如果不是你本人操作，请忽略这封邮件。</p></div>`;

  // Preferred: EmailJS sends through the connected mailbox, so SPF/DKIM stay valid.
  if (env.EMAILJS_SERVICE_ID && env.EMAILJS_TEMPLATE_ID) {
    const payload = {
      service_id: env.EMAILJS_SERVICE_ID,
      template_id: env.EMAILJS_TEMPLATE_ID,
      user_id: EMAILJS_PUBLIC_KEY,
      template_params: {
        to_email: email,
        email,
        to_name: email.split('@')[0],
        subject,
        code,
        passcode: code,
        time: '10 分钟',
        htmlContent
      }
    };
    if (env.EMAILJS_PRIVATE_KEY) payload.accessToken = env.EMAILJS_PRIVATE_KEY;
    const resp = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!resp.ok) {
      let detail = '';
      try { detail = (await resp.text()).slice(0, 120); } catch (e) { }
      return { sent: false, reason: '邮件服务返回 ' + resp.status + (detail ? ' ' + detail : '') };
    }
    return { sent: true };
  }

  // Fallback: Brevo (requires a verified sender whose domain has SPF/DKIM).
  if (!env.BREVO_KEY) return { sent: false, reason: '邮件服务未配置' };
  const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'api-key': env.BREVO_KEY },
    body: JSON.stringify({
      sender: { name: 'CrushLens', email: (env.MAIL_FROM || '').match(/<(.+)>/)?.[1] || 'no-reply@crushlens.workers.dev' },
      to: [{ email, name: email.split('@')[0] }],
      subject,
      htmlContent
    })
  });
  if (!resp.ok) return { sent: false, reason: '邮件服务返回 ' + resp.status };
  return { sent: true };
}

/* ---------------- admin 统计聚合（只读） ----------------
   抽出来给 /admin/stats（GET）和 /admin/mirror（POST）共用，
   确保「读数据」和「写镜像」是两个语义清晰的端点。 */
async function buildStats(env, days) {
  const since = Date.now() - days * 86400_000;
  const [accAgg, evRows, kindRows, platformRows, bucketRows] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS users, SUM(login_count) AS logins, SUM(partner_count) AS partners, MIN(created_at) AS first_at FROM accounts').first(),
    env.DB.prepare('SELECT kind, created_at FROM usage_events WHERE created_at>=? ORDER BY created_at DESC LIMIT 5000').bind(since).all(),
    env.DB.prepare('SELECT kind, COUNT(*) AS n FROM usage_events WHERE created_at>=? GROUP BY kind').bind(since).all(),
    env.DB.prepare('SELECT platform, COUNT(*) AS n FROM usage_events WHERE kind=? AND created_at>=? AND platform IS NOT NULL GROUP BY platform').bind('import', since).all(),
    env.DB.prepare('SELECT msg_bucket, COUNT(*) AS n FROM usage_events WHERE kind=? AND created_at>=? AND msg_bucket IS NOT NULL GROUP BY msg_bucket').bind('import', since).all()
  ]);
  const evList = evRows.results || [];
  // 按天聚合活跃（服务端时区按 UTC 落桶，展示在前端）
  const byDay = {};
  for (const e of evList) {
    const d = new Date(e.created_at).toISOString().slice(0, 10);
    byDay[d] = (byDay[d] || 0) + 1;
  }
  return {
    users: (accAgg && accAgg.users) || 0,
    logins: (accAgg && accAgg.logins) || 0,
    partners: (accAgg && accAgg.partners) || 0,
    firstSignupAt: (accAgg && accAgg.first_at) || null,
    windowDays: days,
    events: evList.length,
    byKind: Object.fromEntries((kindRows.results || []).map((r) => [r.kind, r.n])),
    byPlatform: Object.fromEntries((platformRows.results || []).map((r) => [r.platform || '未知', r.n])),
    msgBuckets: Object.fromEntries((bucketRows.results || []).map((r) => [String(r.msg_bucket), r.n])),
    byDay,
    recent: evList.slice(0, 30).map((e) => ({ kind: e.kind, at: e.created_at }))
  };
}

/* ============================================================
 * Router
 * ============================================================ */
export default {
  async fetch(request, env) {
    EXTRA_ORIGIN = '';
    if (env.SITE_ORIGIN) {
      try { EXTRA_ORIGIN = new URL(env.SITE_ORIGIN).origin; } catch (e) { /* 配置非法则忽略 */ }
    }
    const origin = request.headers.get('Origin') || '';
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors(origin) });
    }
    // CSRF guard: 所有会改变状态的 API 请求必须来自白名单 Origin。
    // 同源请求（GET / 或页面本身）没有 Origin；但状态变更请求若缺失 Origin
    // 说明是非浏览器客户端，一律拒绝（浏览器 POST 一定会带 Origin）。
    const isApi = path !== '/gh/login' && path !== '/gh/callback';
    if (isApi && request.method !== 'GET' && !allowedOrigin(origin)) {
      return fail(403, '来源不被允许', origin);
    }

    // 密码相关接口必须有 PEPPER：缺失时不能拿字符串 "undefined" 当密钥静默算哈希。
    const PEPPER_ROUTES = ['/email/code', '/register', '/login', '/password/reset'];
    if (PEPPER_ROUTES.includes(path) && !env.PEPPER) {
      return fail(503, '服务端缺少 PEPPER 配置，密码相关接口暂不可用', origin);
    }

    try {
      /* ---------- GitHub OAuth (server-side relay) ---------- */
      if (path === '/gh/login') {
        if (!env.GH_CLIENT_ID) return new Response('GitHub 登录尚未配置（缺少 GH_CLIENT_ID）', { status: 503 });
        // state 由前端生成并保存在浏览器 sessionStorage，再透传给 GitHub。
        // 不再写 cl_oauth_state Cookie：跨站 Cookie 在 Safari / 第三方 Cookie
        // 拦截下会被丢弃，导致 GitHub 登录必然失败。
        const rawState = String(url.searchParams.get('state') || '');
        const state = /^[0-9a-f]{16,64}$/i.test(rawState) ? rawState : randHex(16);
        const auth = new URL('https://github.com/login/oauth/authorize');
        auth.searchParams.set('client_id', env.GH_CLIENT_ID);
        // 回调仍然回到站点，GitHub OAuth App 的回调地址无需改动。
        auth.searchParams.set('redirect_uri', env.SITE_ORIGIN + '/?gh=1');
        auth.searchParams.set('scope', 'read:user user:email');
        auth.searchParams.set('state', state);
        auth.searchParams.set('allow_signup', 'true');
        // 兼容旧前端：仍然下发 state Cookie，但它是「可选加固」。
        // 新前端 state 存在 sessionStorage，Safari 丢掉 Cookie 也能登录；
        // 旧缓存页面则继续靠这个 Cookie 防登录 CSRF。
        const to = url.searchParams.get('to') === 'admin' ? 'admin' : '';
        const stateVal = to ? state + '.admin' : state;
        return new Response(null, {
          status: 302,
          headers: {
            'Location': auth.toString(),
            'Set-Cookie': `cl_oauth_state=${stateVal}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=None`
          }
        });
      }
      if (path === '/gh/callback') {
        const code = url.searchParams.get('code');
        const state = String(url.searchParams.get('state') || '');
        if (!code) return fail(400, '登录状态校验失败，请重试', origin);
        // state 的合法性由前端拿 sessionStorage 里的值比对；服务端只做格式校验。
        if (state && !/^[0-9a-f]{16,64}$/i.test(state)) return fail(400, '登录状态校验失败，请重试', origin);
        // 旧客户端仍带 state Cookie：有就校验（防登录 CSRF），没有就交给前端本地 state。
        const saved = cookieValue(request, 'cl_oauth_state');
        if (saved) {
          const savedBase = String(saved).split('.')[0];
          if (state !== saved && state !== savedBase) return fail(400, '登录状态校验失败，请重试', origin);
        }
        const wantAdmin = saved ? String(saved).indexOf('.admin') > 0 : false;
        if (!env.GH_CLIENT_ID || !env.GH_CLIENT_SECRET) return fail(503, 'GitHub 登录尚未配置', origin);
        // exchange code -> token (server-side only; never exposed to browser)
        const tr = await fetch('https://github.com/login/oauth/access_token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify({
            client_id: env.GH_CLIENT_ID, client_secret: env.GH_CLIENT_SECRET, code,
            redirect_uri: env.SITE_ORIGIN + '/?gh=1'
          })
        });
        const tok = await tr.json();
        if (!tok.access_token) return fail(401, 'GitHub 授权失败：' + (tok.error_description || tok.error || '未返回 token'), origin);
        const ghRes = await fetch('https://api.github.com/user', {
          headers: { 'Authorization': 'Bearer ' + tok.access_token, 'User-Agent': 'CrushLens', 'Accept': 'application/vnd.github+json' }
        });
        if (!ghRes.ok) return fail(401, '读取 GitHub 用户信息失败（' + ghRes.status + '）', origin);
        const g = await ghRes.json();
        const ghId = 'gh_' + g.id;

        // 取 GitHub 已验证的主邮箱。只有 verified 邮箱才允许和已有邮箱账号自动绑定，
        // 避免别人把公开邮箱改成你的邮箱来撞库。
        let verifiedEmail = '';
        try {
          const emRes = await fetch('https://api.github.com/user/emails', {
            headers: { 'Authorization': 'Bearer ' + tok.access_token, 'User-Agent': 'CrushLens', 'Accept': 'application/vnd.github+json' }
          });
          if (emRes.ok) {
            const list = await emRes.json();
            if (Array.isArray(list)) {
              const pick = list.find((e) => e && e.email && e.verified && e.primary)
                || list.find((e) => e && e.email && e.verified);
              if (pick) verifiedEmail = String(pick.email).trim().toLowerCase();
            }
          }
        } catch (e) { /* 读邮箱失败则退回公开邮箱 */ }
        const email = verifiedEmail || String(g.email || '').trim().toLowerCase()
          || (String(g.login || 'github') + '@users.noreply.github.com');
        const now = Date.now();
        const selById = (id) => env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(id).first();

        // 1) 先按不可变的 GitHub id 复用
        let acc = await env.DB.prepare('SELECT * FROM accounts WHERE github_id=?').bind(ghId).first();
        if (acc) {
          await env.DB.prepare('UPDATE accounts SET last_login=?, login_count=login_count+1, name=?, avatar=? WHERE id=?')
            .bind(now, g.name || g.login, g.avatar_url, acc.id).run();
          acc = (await selById(acc.id)) || acc;
          await recordUsage(env, 'login');
        } else {
          // 2) 同邮箱已有账号：只在 GitHub 邮箱 verified 时自动绑定。
          //    保留原 provider，邮箱密码登录不受影响；GitHub 变成第二种登录方式。
          const byEmail = verifiedEmail
            ? await env.DB.prepare('SELECT * FROM accounts WHERE email=?').bind(verifiedEmail).first()
            : null;
          // 该邮箱已经绑定到另一个 GitHub 身份：拒绝，绝不改写别人的 github_id。
          if (byEmail && byEmail.github_id && byEmail.github_id !== ghId) {
            return fail(409, '这个邮箱已绑定其他 GitHub 账号，请先用邮箱登录', origin);
          }
          if (byEmail) {
            await env.DB.prepare('UPDATE accounts SET github_id=?, avatar=?, last_login=?, login_count=login_count+1 WHERE id=?')
              .bind(ghId, byEmail.avatar || g.avatar_url, now, byEmail.id).run();
            acc = (await selById(byEmail.id)) || byEmail;
            await recordUsage(env, 'login');
          } else {
            // 3) 全新账号
            const id = 'gh_' + randHex(12);
            try {
              await env.DB.prepare('INSERT INTO accounts(id,email,name,provider,github_id,avatar,created_at,last_login,login_count,partner_count) VALUES(?,?,?,?,?,?,?,?,?,0)')
                .bind(id, email, g.name || g.login, 'github', ghId, g.avatar_url, now, now, 1).run();
              acc = await selById(id);
              await recordUsage(env, 'signup');
            } catch (e) {
              // 并发下可能撞唯一约束：再按 github id / verified email 收敛一次
              acc = await env.DB.prepare('SELECT * FROM accounts WHERE github_id=?').bind(ghId).first();
              if (!acc && verifiedEmail) {
                const raced = await env.DB.prepare('SELECT * FROM accounts WHERE email=?').bind(verifiedEmail).first();
                if (raced) {
                  await env.DB.prepare('UPDATE accounts SET github_id=?, avatar=?, last_login=?, login_count=login_count+1 WHERE id=?')
                    .bind(ghId, raced.avatar || g.avatar_url, now, raced.id).run();
                  acc = (await selById(raced.id)) || raced;
                  await recordUsage(env, 'login');
                }
              }
              if (!acc) return fail(409, '这个邮箱已被其他账号占用，请先用该邮箱登录后再绑定 GitHub', origin);
            }
          }
        }
        if (!acc) return fail(401, '账号创建失败，请重试', origin);
        // token 放进响应体：前端用 Bearer，不依赖跨站 Cookie。
        const token = await issueSession(env, acc.id);
        return json({ ok: true, account: publicAccount(acc), admin: isAdminAccount(env, acc), token, to: wantAdmin ? 'admin' : '' }, 200, origin, {
          'Set-Cookie': [
            // 顺手清理旧版本留下的 state Cookie
            `cl_oauth_state=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None`,
            sessionCookie(token, Math.floor(SESSION_TTL / 1000))
          ]
        });
      }

      /* ---------- email code ---------- */
      if (path === '/email/code' && request.method === 'POST') {
        const b = await body(request);
        const email = String(b.email || '').trim().toLowerCase();
        if (!validEmail(email)) return fail(400, '邮箱格式不对', origin);
        const ip = clientIp(request);
        const ipLimit = await rateHit(env, 'ip:' + ip, 30, 3600 * 1000);
        if (!ipLimit.ok) return fail(429, '请求太频繁，稍后再试（IP 限流）', origin);
        const one = await rateHit(env, 'code:1m:' + email, 1, 60 * 1000);
        if (!one.ok) return fail(429, '同一个邮箱每分钟只能发一次验证码', origin);
        const ten = await rateHit(env, 'code:10m:' + email, 5, 10 * 60 * 1000);
        if (!ten.ok) return fail(429, '这个邮箱 10 分钟内请求太多了', origin);
        // Email verification is only available when real mail delivery is
        // configured. Never hand the code back to the browser: the same code
        // authorizes /register AND /password/reset, so returning it would let
        // anyone reset another account's password (account takeover).
        if (!env.BREVO_KEY) {
          return fail(503, '邮件服务未配置，邮箱注册/找回暂不可用；请配置 BREVO_KEY 或改用 GitHub 登录', origin);
        }
        const code = random6Digit();
        // 先发信、成功后才落库：发信失败时不留无效的验证码行，也不让限流额度被白耗。
        // 不回传验证码本身，也不回传邮件服务的内部细节，避免泄露可用于重置密码的凭据。
        const mail = await sendCodeMail(env, email, code);
        if (!mail.sent) return fail(502, '验证码邮件发送失败（' + (mail.reason || '未知') + '），请稍后重试或改用 GitHub 登录', origin);
        const now = Date.now();
        await env.DB.prepare('INSERT INTO codes(email,code_hash,expires_at,tries,created_at) VALUES(?,?,?,?,?) ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash, expires_at=excluded.expires_at, tries=0, created_at=excluded.created_at')
          .bind(email, await hmacHex(env.PEPPER, code + '|' + email), now + CODE_TTL, 0, now).run();
        return json({ ok: true, sent: true }, 200, origin);
      }

      /* ---------- salt (browser stretches password) ---------- */
      if (path === '/salt' && request.method === 'GET') {
        const email = String(url.searchParams.get('email') || '').trim().toLowerCase();
        if (!validEmail(email)) return fail(400, '邮箱格式不对', origin);
        const acc = await env.DB.prepare('SELECT salt, provider FROM accounts WHERE email=?').bind(email).first();
        if (!acc) return json({ salt: randHex(16), exists: false, provider: null }, 200, origin);
        return json({ salt: acc.salt, exists: true, provider: acc.provider }, 200, origin);
      }

      /* ---------- register ---------- */
      if (path === '/register' && request.method === 'POST') {
        const b = await body(request);
        const email = String(b.email || '').trim().toLowerCase();
        const code = String(b.code || '').trim();
        const salt = String(b.salt || '');
        const stretched = String(b.stretched || '');
        // 昵称由用户自填；做长度截断与空白压缩，非法/过长的输入退回邮箱前缀。
        const name = String(b.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        if (!validEmail(email) || !/^[0-9a-f]{64}$/i.test(stretched) || !/^[0-9a-f]{32}$/i.test(salt)) {
          return fail(400, '参数不合法', origin);
        }
        const row = await env.DB.prepare('SELECT * FROM codes WHERE email=?').bind(email).first();
        if (!row || row.expires_at < Date.now()) return fail(400, '验证码已过期，重新发一个', origin);
        if (row.tries >= 5) return fail(429, '验证码错误次数太多，重新发一个', origin);
        if (!timingSafeEqual(row.code_hash, await hmacHex(env.PEPPER, code + '|' + email))) {
          await env.DB.prepare('UPDATE codes SET tries=tries+1 WHERE email=?').bind(email).run();
          return fail(400, '验证码不对', origin);
        }
        const exist = await env.DB.prepare('SELECT id FROM accounts WHERE email=?').bind(email).first();
        if (exist) return fail(409, '这个邮箱已经注册过了', origin);
        const passwordHash = await hmacHex(env.PEPPER, stretched + '|' + salt);
        const id = 'a_' + randHex(12);
        const now = Date.now();
        await env.DB.prepare('INSERT INTO accounts(id,email,name,password_hash,salt,provider,created_at,last_login,login_count,partner_count) VALUES(?,?,?,?,?,?,?,?,?,0)')
          .bind(id, email, name || email.split('@')[0], passwordHash, salt, 'password', now, now, 1).run();
        await env.DB.prepare('DELETE FROM codes WHERE email=?').bind(email).run();
        await recordUsage(env, 'signup');
        const acc = await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(id).first();
        return await withSession(env, origin, id, { ok: true, account: publicAccount(acc) }, 200);
      }

      /* ---------- login ---------- */
      if (path === '/login' && request.method === 'POST') {
        const b = await body(request);
        const email = String(b.email || '').trim().toLowerCase();
        const stretched = String(b.stretched || '');
        if (!validEmail(email) || !/^[0-9a-f]{64}$/i.test(stretched)) return fail(400, '参数不合法', origin);
        // 5 failed logins -> 15-minute lock
        const lockKey = 'fail:' + email;
        const lk = await env.DB.prepare('SELECT count, window_start FROM rate WHERE bucket=?').bind(lockKey).first();
        if (lk && lk.count >= 5 && Date.now() - lk.window_start < 15 * 60 * 1000) {
          return fail(429, '密码错误次数太多，请 15 分钟后再试', origin);
        }
        const acc = await env.DB.prepare('SELECT * FROM accounts WHERE email=?').bind(email).first();
        if (!acc || acc.provider !== 'password') {
          if (acc && acc.provider === 'github') return fail(400, '这个账号是用 GitHub 登录的，请用 GitHub 按钮登录', origin);
          return fail(401, '邮箱或密码不对', origin);
        }
        const hash = await hmacHex(env.PEPPER, stretched + '|' + acc.salt);
        if (!timingSafeEqual(hash, acc.password_hash)) {
          if (!lk || Date.now() - lk.window_start >= 15 * 60 * 1000) {
            await env.DB.prepare('INSERT INTO rate(bucket,count,window_start) VALUES(?,?,?) ON CONFLICT(bucket) DO UPDATE SET count=excluded.count, window_start=excluded.window_start')
              .bind(lockKey, 1, Date.now()).run();
          } else {
            await env.DB.prepare('UPDATE rate SET count=count+1 WHERE bucket=?').bind(lockKey).run();
          }
          return fail(401, '邮箱或密码不对', origin);
        }
        await env.DB.prepare('UPDATE accounts SET last_login=?, login_count=login_count+1 WHERE id=?').bind(Date.now(), acc.id).run();
        await env.DB.prepare('DELETE FROM rate WHERE bucket=?').bind(lockKey).run();
        acc.login_count = (acc.login_count || 0) + 1;
        await recordUsage(env, 'login');
        return await withSession(env, origin, acc.id, { ok: true, account: publicAccount(acc) }, 200);
      }

      /* ---------- password reset ---------- */
      if (path === '/password/reset' && request.method === 'POST') {
        const b = await body(request);
        const email = String(b.email || '').trim().toLowerCase();
        const code = String(b.code || '').trim();
        const salt = String(b.salt || '');
        const stretched = String(b.stretched || '');
        const row = await env.DB.prepare('SELECT * FROM codes WHERE email=?').bind(email).first();
        if (!row || row.expires_at < Date.now() || row.tries >= 5) return fail(400, '验证码无效或已过期', origin);
        if (!timingSafeEqual(row.code_hash, await hmacHex(env.PEPPER, code + '|' + email))) {
          await env.DB.prepare('UPDATE codes SET tries=tries+1 WHERE email=?').bind(email).run();
          return fail(400, '验证码不对', origin);
        }
        const acc = await env.DB.prepare('SELECT id, provider FROM accounts WHERE email=?').bind(email).first();
        if (!acc) return fail(404, '没有这个账号', origin);
        if (acc.provider === 'github') return fail(400, 'GitHub 账号无需重置密码', origin);
        const passwordHash = await hmacHex(env.PEPPER, stretched + '|' + salt);
        await env.DB.prepare('UPDATE accounts SET password_hash=?, salt=? WHERE id=?').bind(passwordHash, salt, acc.id).run();
        await env.DB.prepare('DELETE FROM codes WHERE email=?').bind(email).run();
        // 改密后立刻踢掉所有旧会话：账号被盗时，攻击者手里的 Cookie 不能继续用。
        await env.DB.prepare('DELETE FROM sessions WHERE account_id=?').bind(acc.id).run();
        await recordUsage(env, 'password_reset');
        return json({ ok: true }, 200, origin);
      }

      /* ---------- logout ---------- */
      if (path === '/logout' && request.method === 'POST') {
        const token = requestToken(request);
        if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(await sha256Hex(token)).run();
        const out = json({ ok: true }, 200, origin);
        out.headers.set('Set-Cookie', `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None`);
        return out;
      }

      /* ---------- session refresh（滑动续期，避免本地还登录着云端已过期） ---------- */
      if (path === '/session/refresh' && request.method === 'POST') {
        const token = requestToken(request);
        if (!token) return fail(401, '未登录', origin);
        const hash = await sha256Hex(token);
        const row = await env.DB.prepare('SELECT account_id, expires_at FROM sessions WHERE token_hash=?').bind(hash).first();
        if (!row || row.expires_at < Date.now()) return fail(401, '登录已过期', origin);
        const now = Date.now();
        await env.DB.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?').bind(now + SESSION_TTL, hash).run();
        // 同时返回 token：旧用户只有 Cookie 时，前端借此把 Bearer Token 落到 localStorage。
        return json({ ok: true, token }, 200, origin, { 'Set-Cookie': sessionCookie(token, Math.floor(SESSION_TTL / 1000)) });
      }

      /* ---------- me ---------- */
      if (path === '/me' && request.method === 'GET') {
        const id = await readSession(env, request);
        if (!id) return fail(401, '未登录', origin);
        const acc = await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(id).first();
        if (!acc) return fail(401, '账号不存在', origin);
        // admin 由服务端判定，前端只读结果——前端自己算的不作数
        return json({ account: publicAccount(acc), admin: isAdminAccount(env, acc) }, 200, origin);
      }

      /* ---------- admin: cloud accounts (admin whitelist only) ---------- */
      if (path === '/admin/accounts' && request.method === 'GET') {
        const id = await readSession(env, request);
        if (!id) return fail(401, '未登录', origin);
        const me = await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(id).first();
        if (!isAdminAccount(env, me)) return fail(403, '这个账号没有开发端权限', origin);
        const rows = await env.DB.prepare('SELECT * FROM accounts ORDER BY created_at DESC LIMIT 500').all();
        return json({ accounts: (rows.results || []).map(publicAccount) }, 200, origin);
      }

      /* ---------- 匿名上报（浏览器 opt-in，仅元数据，无聊天内容/身份） ---------- */
      if (path === '/usage/report' && request.method === 'POST') {
        const b = await body(request);
        const kind = String(b.kind || '');
        if (!USAGE_KINDS.has(kind)) return fail(400, '未知事件类型', origin);
        // 只允许浏览器侧 opt-in 的这几类；服务端事件不能由客户端伪造。
        if (!['import', 'app_open'].includes(kind)) return fail(400, '该事件只能由服务端记录', origin);
        // 轻量限流：同一 IP 每 10 分钟最多 30 条，防止统计被脚本灌水。
        const rl = await rateHit(env, 'usage:' + clientIp(request), 30, 10 * 60 * 1000);
        if (!rl.ok) return fail(429, '上报太频繁，稍后再试', origin);
        const platform = kind === 'import' ? String(b.platform || '').slice(0, 24) || null : null;
        await recordUsage(env, kind, {
          platform,
          msgBucket: b.msgBucket,
          appVersion: b.appVersion
        });
        return json({ ok: true }, 200, origin);
      }

      /* ---------- admin: 真实使用统计（从服务端 D1 读，非本机 IndexedDB） ---------- */
      if (path === '/admin/stats' && request.method === 'GET') {
        const id = await readSession(env, request);
        if (!id) return fail(401, '未登录', origin);
        const me = await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(id).first();
        if (!isAdminAccount(env, me)) return fail(403, '这个账号没有开发端权限', origin);
        const days = Math.max(1, Math.min(90, Math.floor(Number(url.searchParams.get('days')) || 14)));
        // GET 只读。镜像这种有副作用的操作必须走 POST /admin/mirror，
        // 否则任意站点的 <img src=".../admin/stats?mirror=1"> 都能借管理员会话触发写操作。
        return json({ stats: await buildStats(env, days) }, 200, origin);
      }

      /* ---------- admin: 把汇总镜像到 GitHub（有副作用，必须 POST） ---------- */
      if (path === '/admin/mirror' && request.method === 'POST') {
        const id = await readSession(env, request);
        if (!id) return fail(401, '未登录', origin);
        const me = await env.DB.prepare('SELECT * FROM accounts WHERE id=?').bind(id).first();
        if (!isAdminAccount(env, me)) return fail(403, '这个账号没有开发端权限', origin);
        const days = Math.max(1, Math.min(90, Math.floor(Number(url.searchParams.get('days')) || 30)));
        const stats = await buildStats(env, days);
        const mirror = await mirrorStats(env, stats);
        return json({ stats, mirror }, 200, origin);
      }

      /* ---------- sync partner count (metadata only) ---------- */
      if (path === '/account/sync-counts' && request.method === 'POST') {
        const id = await readSession(env, request);
        if (!id) return fail(401, '未登录', origin);
        const b = await body(request);
        const n = Math.max(0, Math.min(1000000, Math.floor(Number(b.partner_count) || 0)));
        await env.DB.prepare('UPDATE accounts SET partner_count=? WHERE id=?').bind(n, id).run();
        return json({ ok: true, partner_count: n }, 200, origin);
      }

      return fail(404, 'Not found', origin);
    } catch (err) {
      // Never leak stack / SQL / secrets to the browser. Log server-side, reply generic.
      console.error('CrushLens worker error:', err && err.stack ? err.stack : err);
      return fail(500, '服务暂时不可用，请稍后再试', origin);
    }
  }
};

