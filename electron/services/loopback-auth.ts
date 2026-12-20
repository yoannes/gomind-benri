import { createServer, type Server } from 'node:http';
import { hasControlCharacters } from '../../src/shared/control-characters';

function bind(server: Server, port: number) {
  return new Promise<boolean>((resolve) => {
    function failed() {
      server.off('listening', ready);
      resolve(false);
    }
    function ready() {
      server.off('error', failed);
      resolve(true);
    }
    server.once('error', failed).once('listening', ready);
    server.listen({ port, host: '127.0.0.1', exclusive: true });
  });
}

// One loopback listener per attempt. No authorization URL, code or state
// ever crosses the renderer bridge.
export class LoopbackCallback {
  private readonly hostname: '127.0.0.1' | 'localhost';
  private readonly ports: number[];
  private readonly callback: string;

  constructor(hostname: '127.0.0.1' | 'localhost', ports: number[], callback: string) {
    this.hostname = hostname;
    this.ports = ports;
    this.callback = callback;
  }

  private state = '';
  private canceled = false;

  wasCanceled() {
    return this.canceled;
  }
  private address = '';
  private server?: Server;
  private settle?: (result: { state: string; code: string } | null) => void;
  private readonly response = new Promise<{ state: string; code: string } | null>((resolve) => {
    this.settle = resolve;
  });
  private timer?: ReturnType<typeof setTimeout>;

  active() {
    return !!this.settle;
  }

  async listen() {
    for (const port of this.ports) {
      const server = createServer(
        { maxHeaderSize: 4096, requestTimeout: 5000, headersTimeout: 5000 },
        (req, res) => {
          const result = this.parse(req.method, req.headers.host, req.url);
          res.writeHead(result ? 200 : 400, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            connection: 'close',
          });
          res.end(
            result
              ? 'Return to Benri to check the connection.'
              : 'Invalid or expired sign-in callback.'
          );
          if (result) {
            this.finish(result.code ? result : null);
          }
        }
      );
      server.maxConnections = 8;
      server.setTimeout(5000);
      if (!(await bind(server, port))) continue;
      server.on('error', () => this.close());
      this.server = server;
      if (!this.settle) {
        server.close();
        return null;
      }
      this.address = `${this.hostname}:${port}`;
      this.timer = setTimeout(() => this.close(), 10 * 60_000);
      return `http://${this.address}${this.callback}`;
    }
    return null;
  }

  private parse(method?: string, host?: string, path?: string) {
    if (
      method !== 'GET' ||
      host !== this.address ||
      !this.state ||
      !path?.startsWith(`${this.callback}?`) ||
      path.length > 2048
    )
      return null;
    const params = new URLSearchParams(path.slice(this.callback.length + 1));
    if (params.getAll('state').length !== 1 || params.get('state') !== this.state) return null;
    if (params.has('redirect_uri')) return null;
    if (params.has('error')) return { state: this.state, code: '' };
    const code = params.get('code');
    if (
      params.getAll('code').length !== 1 ||
      !code ||
      code.length > 512 ||
      hasControlCharacters(code)
    )
      return null;
    return { state: this.state, code };
  }

  wait(state: string) {
    if (this.settle) this.state = state;
    return this.response;
  }

  private finish(result: { state: string; code: string } | null) {
    this.state = '';
    clearTimeout(this.timer);
    this.server?.close();
    this.settle?.(result);
    this.settle = undefined;
  }
  close() {
    this.canceled = true;
    this.finish(null);
    this.server?.closeAllConnections();
  }
}
