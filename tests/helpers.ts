import { IncomingMessage, ServerResponse } from 'node:http';
import { Duplex } from 'node:stream';
import type { Express } from 'express';

// Exercise Express middleware and routes without opening a network port.
export function request(app: Express, method: string, url: string, body?: unknown): Promise<{ status: number; data: any; headers: Record<string, string | number | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = new Duplex({ read() {}, write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); } });
    const req = new IncomingMessage(socket as never);
    req.method = method; req.url = url; req.headers = { host: 'localhost' };
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload) { req.headers['content-type'] = 'application/json'; req.headers['content-length'] = String(Buffer.byteLength(payload)); }
    const res = new ServerResponse(req);
    res.assignSocket(socket as never);
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error('Request timed out')); }, 3000);
    res.on('finish', () => {
      clearTimeout(timeout);
      try {
        const raw = Buffer.concat(chunks).toString();
        const content = raw.slice(raw.indexOf('\r\n\r\n') + 4);
        resolve({ status: res.statusCode, data: res.getHeader('content-type')?.toString().includes('application/json') ? JSON.parse(content) : content, headers: res.getHeaders() });
      } catch (error) { reject(error); } finally { socket.destroy(); }
    });
    req.complete = true;
    app(req, res);
    if (payload) req.push(payload);
    req.push(null);
  });
}
