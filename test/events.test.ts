import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, startHarness } from './harness.js';

let h: Harness;
afterEach(async () => h?.close());

/** Open the SSE stream and collect events until `count` have arrived. */
function readEvents(port: number, token: string, count: number): Promise<Array<{ event: string; data: any }>> {
  return new Promise((resolve, reject) => {
    const events: Array<{ event: string; data: any }> = [];
    const req = httpRequest(
      { host: '127.0.0.1', port, path: '/api/v1/projects/P-24117/events', headers: { authorization: `Bearer ${token}` } },
      (res) => {
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let split: number;
          while ((split = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, split);
            buffer = buffer.slice(split + 2);
            const event = /^event: (.+)$/m.exec(block)?.[1];
            const data = /^data: (.+)$/m.exec(block)?.[1];
            if (event && data) events.push({ event, data: JSON.parse(data) });
            if (events.length >= count) {
              req.destroy();
              resolve(events);
            }
          }
        });
      },
    );
    req.on('error', (error) => (events.length >= count ? undefined : reject(error)));
    req.end();
  });
}

describe('server push', () => {
  it('streams a slow sizing result to the open panel when it completes', async () => {
    h = await startHarness((_config, controls) => {
      controls.sizing.minLatencyMs = 1_300;
      controls.sizing.maxLatencyMs = 1_300;
    });
    const server = h.app.listen(0);
    try {
      const port = (server.address() as AddressInfo).port;
      const token = await h.token('sales_engineer');
      const stream = readEvents(port, token, 1);
      await new Promise((resolve) => setTimeout(resolve, 50));

      const sidebar = await fetch(`http://127.0.0.1:${port}/api/v1/projects/P-24117/items/DRV-04/sidebar`, {
        headers: { authorization: `Bearer ${token}` },
      }).then((res) => res.json() as Promise<any>);
      expect(sidebar.sections.sizing.meta.pending).toBe(true);

      const [event] = await stream;
      expect(event).toMatchObject({
        event: 'sizing.completed',
        data: { itemId: 'DRV-04', result: { recommendedVariant: 'CWX-D400-R6-055' } },
      });
      expect(JSON.stringify(event)).not.toContain('price');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
