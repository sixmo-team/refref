import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export async function formReceiver() {
  const saved: Record<string, unknown>[] = [];
  const requests: string[] = [];
  const config = { origin: '', fault: '' };
  const server = createServer(async (req, res) => {
    requests.push(req.method + ' ' + req.url);
    if (!config.origin || req.headers.origin !== config.origin || req.headers.cookie || req.headers.referer) {
      res.writeHead(403).end(); return;
    }
    if (config.fault !== 'cors') {
      res.setHeader('Access-Control-Allow-Origin', config.origin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'POST');
      res.setHeader('Access-Control-Max-Age', '0');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    if (req.method !== 'POST' || !['/contact', '/subscribe'].includes(req.url ?? '') || req.headers['content-type'] !== 'application/json') {
      res.writeHead(400).end(); return;
    }
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 30000) { res.writeHead(413).end(); return; }
    }
    let data;
    try { data = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
    const contact = req.url === '/contact';
    const limits = { email: 254, ...(contact ? { firstname: 80, lastname: 80, message: 4000 } : {}) };
    const names = contact ? ['contact_form'] : ['blog_subscription', 'footer_subscription', 'changelog_subscription'];
    if (!data || !names.includes(data.form_name) || data.terms !== true ||
      Object.keys(data).length !== Object.keys(limits).length + 2 ||
      Object.entries(limits).some(([key, max]) => typeof data[key] !== 'string' || !data[key].trim() || data[key].length > max) ||
      !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(data.email)) { res.writeHead(400).end(); return; }
    switch (config.fault) {
      case 'cors': case '400': res.writeHead(400).end(); return;
      case '503': res.writeHead(503).end(); return;
      case 'redirect': res.writeHead(307, { location: '/leak' }).end(); return;
      case 'timeout': return; // Hold until the sending browser aborts.
      case 'invalid': res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}'); return;
    }
    saved.push(data);
    res.writeHead(202, { 'Content-Type': 'application/json' }).end('{"accepted":true}');
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, config, saved, requests,
    close() { server.close(); server.closeAllConnections(); },
  };
}
