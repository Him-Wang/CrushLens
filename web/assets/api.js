/* ============================================================
 * CrushLens Cloud · 云端接口封装（浏览器侧）
 * ------------------------------------------------------------
 * - 所有请求走 Worker（CORS + 会话 Cookie），不在前端保存任何
 *   GitHub token / gho_ / github_pat_ / Brevo key。
 * - 密码在这里用 crypto.subtle 做 10 万次 PBKDF2 拉伸，Worker
 *   只做一次 HMAC，绕开 Workers Free 10ms CPU 上限。
 * - Worker 地址预置为已部署的官方实例；用户在 localStorage 覆盖后以其为准。
 * ============================================================ */
(function (root) {
  'use strict';

  const BASE_KEY = 'cl_api_base';
  const DEFAULT_BASE = 'https://crushlens-d1gg2dew7bcbd08f3-1548448392.ap-shanghai.app.tcloudbase.com';
  // 主登录态：Bearer Token。跨站 Cookie 在 Safari / 第三方 Cookie 拦截下会被丢弃，
  // 所以 Cookie 只作为旧客户端兼容通道，前端一律优先带 Authorization。
  const TOKEN_KEY = 'cl_session_token';
  const OAUTH_STATE_KEY = 'cl_oauth_state';
  const OAUTH_TO_KEY = 'cl_oauth_to';
  const enc = new TextEncoder();

  function getToken() { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; } }
  function setToken(t) {
    try { if (t) localStorage.setItem(TOKEN_KEY, String(t)); else localStorage.removeItem(TOKEN_KEY); } catch (e) { }
  }

  function base() {
    try { return (localStorage.getItem(BASE_KEY) || DEFAULT_BASE).replace(/\/$/, ''); } catch (e) { return DEFAULT_BASE; }
  }
  function configured() { return !!base(); }
  function setBase(url) {
    const u = String(url || '').trim().replace(/\/$/, '');
    if (u && !/^https:\/\//.test(u)) throw new Error('云端接口地址必须是 https:// 开头');
    try { u ? localStorage.setItem(BASE_KEY, u) : localStorage.removeItem(BASE_KEY); } catch (e) { }
  }

  function bufToHex(buf) {
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  function hexToBuf(hex) {
    const arr = new Uint8Array(hex.length / 2);
    for (let i = 0; i < arr.length; i++) arr[i] = parseInt(hex.substr(i * 2, 2), 16);
    return arr;
  }
  function assertSecure() {
    if (!(root.crypto && crypto.subtle && crypto.subtle.importKey)) {
      throw new Error('当前打开方式不支持安全加密，请用 http://localhost 或 https 地址打开');
    }
  }

  // 浏览器端 10 万次拉伸；返回 64 位 hex（password-equivalent，绝不落盘）
  async function stretch(password, saltHex) {
    assertSecure();
    // GitHub 账号的 salt 是 null：以前会在这里抛 TypeError，
    // 现在先拦成可读的业务错误，避免用户看到 "Cannot read properties of null"。
    const salt = String(saltHex || '');
    if (!/^[0-9a-f]{32}$/i.test(salt)) {
      throw new Error('这个邮箱的账号不能用密码方式操作，请改用 GitHub 登录');
    }
    const key = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: hexToBuf(salt), iterations: 100000, hash: 'SHA-256' }, key, 256
    );
    return bufToHex(bits);
  }

  async function req(path, opts) {
    if (!configured()) throw Object.assign(new Error('还没有配置云端接口地址，请在「设置 → 模型与云端」里填写'), { code: 'NOT_CONFIGURED' });
    const o = opts || {};
    const headers = {};
    if (o.body) headers['Content-Type'] = 'application/json';
    const tk = getToken();
    if (tk) headers['Authorization'] = 'Bearer ' + tk;
    let resp;
    try {
      resp = await fetch(base() + path, {
        method: o.method || 'GET',
        credentials: 'include', // Cookie 仅作兼容；真正的主通道是 Authorization
        cache: 'no-store',
        headers,
        body: o.body ? JSON.stringify(o.body) : undefined,
        signal: o.signal
      });
    } catch (e) {
      throw Object.assign(new Error('连不上云端服务，检查网络或接口地址'), { code: 'NETWORK' });
    }
    let data = null;
    try { data = await resp.json(); } catch (e) { data = null; }
    if (resp.status === 401) setToken('');
    if (!resp.ok) {
      throw Object.assign(new Error((data && data.error) || ('服务返回 ' + resp.status)), { code: data && data.code, status: resp.status });
    }
    // /login、/register、/gh/callback、/session/refresh 会把 token 放在响应体里，
    // 这里统一落盘，调用方无需逐个处理。
    if (data && data.token) setToken(data.token);
    return data;
  }

  /* ---------------- 邮箱登录 ---------------- */
  async function sendCode(email) { return req('/email/code', { method: 'POST', body: { email } }); }

  async function register(email, code, password, name) {
    const s = await req('/salt?email=' + encodeURIComponent(email));
    if (s && s.provider === 'github') throw new Error('这个邮箱是 GitHub 账号，请用 GitHub 按钮登录');
    const stretched = await stretch(password, s.salt);
    const d = await req('/register', { method: 'POST', body: { email, code, salt: s.salt, stretched, name } });
    return d;
  }

  async function login(email, password) {
    const s = await req('/salt?email=' + encodeURIComponent(email));
    if (!s.exists) throw new Error('没有找到这个账号，先注册');
    if (s.provider === 'github') throw new Error('这个账号是用 GitHub 登录的，请用 GitHub 按钮登录');
    const stretched = await stretch(password, s.salt);
    return req('/login', { method: 'POST', body: { email, stretched } });
  }

  async function resetPassword(email, code, password) {
    const s = await req('/salt?email=' + encodeURIComponent(email));
    if (!s || !s.exists) throw new Error('没有找到这个账号，先注册');
    if (s.provider === 'github') throw new Error('GitHub 账号无需重置密码，请用 GitHub 按钮登录');
    const stretched = await stretch(password, s.salt);
    return req('/password/reset', { method: 'POST', body: { email, code, salt: s.salt, stretched } });
  }

  function logout() {
    return req('/logout', { method: 'POST' })
      .catch(() => null)
      .then((r) => { setToken(''); return r; });
  }
  function me() { return req('/me'); }
  // 滑动续期：服务端重新签发 7 天 Cookie，避免「本地还登录着、云端已过期」
  function refreshSession() { return req('/session/refresh', { method: 'POST' }); }
  function adminAccounts() { return req('/admin/accounts'); }
  function syncCounts(partnerCount) { return req('/account/sync-counts', { method: 'POST', body: { partner_count: partnerCount } }); }

  // 匿名使用上报（默认开启，用户可随时关闭）：只发元数据，绝不含聊天内容/邮箱/昵称。
  // 失败完全静默，绝不影响用户正常使用。
  // opt-out 语义：只有用户主动关闭才写 '0'；没设置过一律视为开启。
  const TELEMETRY_KEY = 'cl_telemetry_optout';
  const APP_VERSION = 'v2.1';
  function telemetryEnabled() { try { return localStorage.getItem(TELEMETRY_KEY) !== '0'; } catch (e) { return true; } }
  function setTelemetry(on) { try { on ? localStorage.removeItem(TELEMETRY_KEY) : localStorage.setItem(TELEMETRY_KEY, '0'); } catch (e) { } }
  function reportUsage(kind, extra) {
    if (!telemetryEnabled() || !configured()) return Promise.resolve(false);
    const b = Object.assign({ kind, appVersion: APP_VERSION }, extra || {});
    return req('/usage/report', { method: 'POST', body: b })
      .then(() => true)
      .catch(() => false);
  }
  // 开发端：从服务端读真实统计（白名单账号）。只读，不触发任何写操作。
  function adminStats(days) {
    return req('/admin/stats' + '?days=' + encodeURIComponent(days || 14));
  }
  // 镜像单独走 POST：有副作用，必须能被 CSRF 守卫（Origin 校验）覆盖。
  function mirrorStats(days) {
    return req('/admin/mirror?days=' + encodeURIComponent(days || 30), { method: 'POST' });
  }

  // GitHub 登录：整页跳转到 Worker；授权后 GitHub 带 code/state 回到站点 /?gh=1，
  // 前端 boot() 再调用 githubCallback 把 code/state 转交服务端换取会话 Cookie。
  // 前端全程不接触 access_token / client_secret。
  // state 由浏览器生成并存 sessionStorage，回调后本地比对；不依赖跨站 Cookie。
  // to='admin' 只存在 sessionStorage，登录完成后前端自己决定送去开发端。
  function githubLogin(to) {
    if (!configured()) throw new Error('还没有配置云端接口地址');
    const a = new Uint8Array(16);
    crypto.getRandomValues(a);
    const state = bufToHex(a);
    try {
      sessionStorage.setItem(OAUTH_STATE_KEY, state);
      sessionStorage.setItem(OAUTH_TO_KEY, to || '');
    } catch (e) {
      throw new Error('当前浏览器不允许保存登录状态，请检查隐私设置');
    }
    location.href = base() + '/gh/login?state=' + encodeURIComponent(state) + (to ? '&to=' + encodeURIComponent(to) : '');
  }

  // 把 GitHub 回调的 code/state 转交 Worker。服务端用它换 token（client_secret
  // 只在 Worker secret）、校验 state、写入 cl_session Cookie；浏览器靠
  // credentials:'include' 接收跨站 Cookie。返回后前端再调用 me() 感知登录态。
  function githubCallback(code, state) {
    return req('/gh/callback?code=' + encodeURIComponent(code) + '&state=' + encodeURIComponent(state));
  }

  root.CLApi = {
    BASE_KEY, DEFAULT_BASE, base, configured, setBase, stretch, req,
    TOKEN_KEY, OAUTH_STATE_KEY, OAUTH_TO_KEY, getToken, setToken,
    sendCode, register, login, resetPassword, logout, me, refreshSession, adminAccounts, syncCounts, githubLogin, githubCallback,
    TELEMETRY_KEY, telemetryEnabled, setTelemetry, reportUsage, adminStats, mirrorStats
  };
})(window);
