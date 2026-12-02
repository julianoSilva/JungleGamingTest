// Acceptance-only transport proxy. Financial processing always runs in production entry points.
if (!/^wager-(acceptance|stress)-[a-f0-9]{12}$/.test(process.env.ACCEPTANCE_PROJECT ?? '')) throw new Error('Isolated acceptance/stress project required');
const waiting = new Map<string, { action: string; ip: string; release: () => void }>();
let gateAck = false; let gateSend = false; let gateSendAfter = false; let bypassDedup = false; let unavailable = false;
const counts: Record<string, number> = {};
const inFlight: Record<string, number> = {};
const server = Bun.serve({ hostname: '0.0.0.0', port: 4570, idleTimeout: 60, fetch: async request => {
  const url = new URL(request.url);
  if (url.pathname === '/control') {
    if (request.method === 'POST') {
      const settings = await request.json() as Record<string, unknown>;
      if (typeof settings.gateAck === 'boolean') gateAck = settings.gateAck;
      if (typeof settings.gateSend === 'boolean') gateSend = settings.gateSend;
      if (typeof settings.gateSendAfter === 'boolean') gateSendAfter = settings.gateSendAfter;
      if (typeof settings.bypassDedup === 'boolean') bypassDedup = settings.bypassDedup;
      if (typeof settings.unavailable === 'boolean') unavailable = settings.unavailable;
      for (const [id, item] of waiting) if (item.action === 'DeleteMessage' ? !gateAck : item.action === 'SendMessageAfter' ? !gateSendAfter : !gateSend) { waiting.delete(id); item.release(); }
    }
    return Response.json({ gateAck, gateSend, gateSendAfter, bypassDedup, unavailable, counts, inFlight, waiting: [...waiting.values()].map(({ action, ip }) => ({ action, ip })) });
  }
  const raw = await request.text(); let payload: Record<string, unknown> | undefined;
  try { payload = JSON.parse(raw); } catch { /* Query-protocol compatibility. */ }
  const action = request.headers.get('x-amz-target')?.split('.').at(-1) ?? new URLSearchParams(raw).get('Action') ?? 'unknown';
  if (unavailable) return new Response('isolated broker fault', { status: 503 });
  counts[action] = (counts[action] ?? 0) + 1;
  inFlight[action] = (inFlight[action] ?? 0) + 1;
  try {
  if ((action === 'DeleteMessage' && gateAck) || (action === 'SendMessage' && gateSend)) {
    await hold(action, request);
  }
  if (request.signal.aborted) return new Response('aborted', { status: 499 });
  if (bypassDedup && action === 'SendMessage' && payload) payload.MessageDeduplicationId = crypto.randomUUID();
  const headers = new Headers(request.headers); headers.delete('host'); headers.delete('content-length');
  try {
    const response = await fetch(`http://localstack:4566${url.pathname}${url.search}`, {
      method: request.method, headers, body: payload ? JSON.stringify(payload) : raw, signal: request.signal,
    });
    const body = await response.arrayBuffer();
    const responseHeaders = new Headers(response.headers);
    responseHeaders.delete('content-length'); responseHeaders.delete('content-encoding'); responseHeaders.delete('transfer-encoding');
    if (response.ok && gateSendAfter && action === 'SendMessage') await hold('SendMessageAfter', request);
    return new Response(body, { status: response.status, headers: responseHeaders });
  } catch { return new Response('transport unavailable', { status: 503 }); }
  } finally { inFlight[action] = (inFlight[action] ?? 1) - 1; }
} });
async function hold(action: string, request: Request) {
  const id = crypto.randomUUID();
  await new Promise<void>(resolve => {
    const finish = () => { waiting.delete(id); resolve(); };
    waiting.set(id, { action, ip: server.requestIP(request)?.address ?? '', release: finish });
    request.signal.addEventListener('abort', finish, { once: true });
    if (request.signal.aborted) finish();
  });
}
