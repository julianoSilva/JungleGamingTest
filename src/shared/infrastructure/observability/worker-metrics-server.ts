import { createServer, type Server } from 'node:http';
import { MetricsExporter } from './metrics-exporter';
import { withLogContext } from './logger';

export class WorkerMetricsServer {
  private readonly server: Server;
  private closing: Promise<void> | undefined;
  constructor(private readonly exporter: MetricsExporter) {
    this.server = createServer((request, response) => {
      if (request.method !== 'GET' || request.url !== '/metrics') { response.writeHead(404); response.end(); return; }
      void withLogContext({ service: 'worker' }, async () => {
        try { const text = await exporter.scrape(); response.writeHead(200, { 'Content-Type': exporter.contentType }); response.end(text); }
        catch { response.writeHead(503, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ statusCode: 503, code: 'STORAGE_UNAVAILABLE', message: 'Metrics are temporarily unavailable' })); }
      });
    });
    this.server.requestTimeout = 5000; this.server.headersTimeout = 5000; this.server.keepAliveTimeout = 1000;
  }
  async listen(port: number, host = '0.0.0.0') {
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => reject(error);
      this.server.once('error', failed);
      this.server.listen(port, host, () => { this.server.off('error', failed); resolve(); });
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('No worker metrics address');
    return address.port;
  }
  get port() { const address = this.server.address(); return address && typeof address !== 'string' ? address.port : undefined; }
  close() {
    this.closing ??= (async () => {
      const stopped = new Promise<void>(resolve => this.server.close(() => resolve()));
      this.server.closeAllConnections();
      await Promise.all([stopped, this.exporter.close()]);
    })();
    return this.closing;
  }
}
