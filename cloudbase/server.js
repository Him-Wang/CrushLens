/* ============================================================
 * CrushLens CloudBase · Web 函数 HTTP 服务器
 * ------------------------------------------------------------
 * 腾讯云 SCF「Web 函数」要求进程自己监听 9000 端口，
 * 由 SCF 把原始 HTTP 请求转发进来。这里把 Node 的
 * IncomingMessage 转成事件对象，复用 index.js 的 main()。
 * ============================================================ */
'use strict';

const http = require('node:http');
const { main } = require('./index.js');

const PORT = Number(process.env.PORT || 9000);

const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url || '/', 'http://localhost');

    const query = {};
    url.searchParams.forEach((value, key) => {
      if (!(key in query)) query[key] = value;
    });

    const result = await main({
      httpMethod: req.method,
      path: url.pathname,
      queryStringParameters: query,
      headers: req.headers,
      body: raw.length ? raw.toString('utf8') : null,
      isBase64Encoded: false
    });

    res.writeHead(result.statusCode || 200, result.headers || {});
    res.end(result.body || '');
  } catch (err) {
    console.error('server error:', err && err.stack ? err.stack : err);
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '服务暂时不可用，请稍后再试' }));
  }
});

server.listen(PORT, () => console.log('CrushLens listening on port ' + PORT));
