import https from 'node:https';
import http from 'node:http';
import { readFileSync } from 'node:fs';

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const target = new URL(config.target);
const listenHost =
  (typeof config.host === 'string' && config.host.trim()) ||
  (typeof process.env.HTTPS_PROXY_HOST === 'string' && process.env.HTTPS_PROXY_HOST.trim()) ||
  '127.0.0.1';
const agent = new http.Agent({ keepAlive: true });
const upstreamOptions = (request) => ({ hostname: target.hostname, port: target.port, path: request.url, method: request.method, headers: request.headers, agent });
const server = https.createServer({ key: readFileSync(config.key), cert: readFileSync(config.cert) }, (request, response) => {
  const upstream = http.request(upstreamOptions(request), (result) => {
    response.writeHead(result.statusCode ?? 502, {
      ...result.headers,
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'credentialless',
    });
    result.pipe(response);
  });
  upstream.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end('FRIDAY backend unavailable'); });
  request.on('aborted', () => upstream.destroy());
  request.pipe(upstream);
});
server.on('upgrade', (request, socket, head) => {
  const upstream = http.request(upstreamOptions(request));
  upstream.on('upgrade', (result, remote, remoteHead) => {
    socket.setNoDelay(true);
    remote.setNoDelay(true);
    socket.write(`HTTP/1.1 ${result.statusCode} ${result.statusMessage}\r\n${Object.entries(result.headers).flatMap(([key, values]) => (Array.isArray(values) ? values : [values]).map(value => `${key}: ${value}`)).join('\r\n')}\r\n\r\n`);
    if (head.length) remote.write(head);
    if (remoteHead.length) socket.write(remoteHead);
    socket.pipe(remote).pipe(socket);
    remote.on('error', () => socket.destroy());
    socket.on('error', () => remote.destroy());
    socket.on('close', () => remote.destroy());
  });
  upstream.on('error', () => socket.destroy());
  upstream.on('response', (result) => { socket.end(`HTTP/1.1 ${result.statusCode} ${result.statusMessage}\r\nConnection: close\r\n\r\n`); result.resume(); });
  socket.on('error', () => upstream.destroy());
  upstream.end();
});
server.listen(config.port, listenHost, () => process.stdout.write(`FRIDAY HTTPS listening on ${listenHost}:${config.port}\n`));
