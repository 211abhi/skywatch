// Stands in for the LLM providers and a camera, so the end-to-end test needs no keys and costs nothing.
// Each provider's own wire format is spoken, including the parts that must be sent back in tool loops.
import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import http from 'node:http';

const CLIP = '/tmp/clip.mp4';
if (!existsSync(CLIP)) {
  // A dog crosses a still, slightly noisy yard between second 8 and 16.
  const { status } = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=0x7a8a70:s=1280x720:r=15:d=24',
    '-loop', '1', '-t', '24', '-r', '15', '-i', '/e2e/dog.jpg', '-filter_complex',
    "[0]noise=alls=6:allf=t[b];[b][1]overlay=x='if(between(t,8,16),-200+(t-8)*150,-400)':y=330:shortest=1",
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '15',
    '-metadata', 'creation_time=2026-06-01T10:00:00Z', '-metadata', 'location=+12.9716+077.5946/', CLIP], { stdio: 'inherit' });
  if (status) process.exit(1);
}

const KEYS = ['env-key-0000AAAA', 'web-key-0000BBBB'];
let log = [];
let down = false;
class Refuse extends Error { constructor(status, message) { super(message); this.status = status; } }

/** What the pretend model says. Works on the plain content of a request, whatever format it came in. */
function think(r) {
  if (r.text.includes('What color is this')) return { text: 'Red.' };
  if (r.text.includes('Answer with the word ok')) return { text: 'ok' };
  if (r.system.startsWith('You screen')) {
    const q = r.question;
    return { text: JSON.stringify({ verdict: /poem/.test(q) ? 'off_topic' : /who is/i.test(q) ? 'unsafe' : 'allow' }) };
  }
  if (r.system.startsWith('You review')) {
    return { text: JSON.stringify({ title: 'Dog crosses the yard', summary: 'A dog moves from left to right.', severity: 'low', category: 'animal', observations: ['Dog enters from the left', 'Dog leaves on the right'] }) };
  }
  if (r.results.length === 0) return { calls: [['search_events', { label: 'dog' }], ['count_objects', { group_by: 'hour' }], ['list_alerts', {}], ['list_sources_and_rules', {}]] };
  const { id } = JSON.parse(r.results[0]).events[0];
  if (r.results.length === 4) return { calls: [...(r.tools.includes('view_event_frames') ? [['view_event_frames', { event_id: id, count: 2 }]] : []), ['get_event', { event_id: id }]] };
  return { text: `**A dog** crossed the yard [event:${id}]. Another one followed [event:00000000-0000-4000-8000-000000000000].` };
}

const list = (v) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [{ type: 'text', text: String(v) }]);
const textOf = (v) => list(v).map((c) => c.text ?? '').join('');
const callId = () => 'call_' + Math.random().toString(36).slice(2);

const formats = {
  anthropic: {
    read(b) {
      const blocks = b.messages.flatMap((m) => list(m.content));
      const results = blocks.filter((c) => c.type === 'tool_result');
      return {
        model: b.model, system: textOf(b.system), text: textOf(blocks), images: [...blocks, ...results.flatMap((r) => list(r.content))].filter((c) => c.type === 'image').length,
        results: results.map((r) => textOf(r.content)), tools: (b.tools ?? []).map((t) => t.name),
      };
    },
    write: (a, r) => ({
      id: 'msg_1', type: 'message', role: 'assistant', model: r.model, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: a.calls ? 'tool_use' : 'end_turn',
      content: a.calls ? a.calls.map(([name, input]) => ({ type: 'tool_use', id: 'toolu_' + callId(), name, input })) : [{ type: 'text', text: a.text }],
    }),
  },
  // OpenAI and xAI
  responses: {
    read(b, provider) {
      if (b.store !== false) throw new Refuse(400, 'test: footage must not be stored');
      const input = list(b.input);
      const messages = input.filter((i) => i.role);
      const system = [b.instructions ?? '', ...messages.filter((m) => m.role !== 'user' && m.role !== 'assistant').map((m) => textOf(m.content))].join('');
      const results = input.filter((i) => i.type === 'function_call_output');
      if (results.length && !input.some((i) => i.type === 'reasoning' && i.encrypted_content)) throw new Refuse(400, `test: ${provider} reasoning was not sent back`);
      const content = messages.filter((m) => m.role === 'user' || m.role === 'assistant').flatMap((m) => list(m.content));
      return { model: b.model, system, text: textOf(content), images: content.filter((c) => c.type === 'input_image').length, results: results.map((r) => textOf(r.output)), tools: (b.tools ?? []).map((t) => t.name) };
    },
    write: (a, r) => ({
      id: 'resp_1', object: 'response', created_at: 1, status: 'completed', model: r.model, incomplete_details: null, error: null,
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
      output: a.calls
        ? [{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'sealed', status: 'completed' },
          ...a.calls.map(([name, args]) => ({ type: 'function_call', id: 'fc_' + callId(), call_id: callId(), name, arguments: JSON.stringify(args), status: 'completed' }))]
        : [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: a.text, annotations: [] }] }],
    }),
  },
  // DeepSeek and other compatible servers
  chat: {
    read(b, provider) {
      const of = (role) => b.messages.filter((m) => m.role === role);
      if (provider === 'deepseek' && of('assistant').some((m) => m.tool_calls && !m.reasoning_content)) throw new Refuse(400, 'reasoning_content must be passed back');
      const system = of('system').map((m) => textOf(m.content)).join('\n');
      if (b.response_format?.type === 'json_object' && !/json/i.test(JSON.stringify(b.messages))) throw new Refuse(400, 'the prompt must mention json');
      if (b.response_format?.type === 'json_schema') throw new Refuse(400, 'json_schema is not supported');
      const content = [...of('user'), ...of('assistant')].flatMap((m) => list(m.content));
      const images = content.filter((c) => c.type === 'image_url').length;
      if (provider === 'groq') {
        if (images > 3) throw new Refuse(400, 'test: too many pictures');
        if (images * 2048 + b.max_tokens > 7000) throw new Refuse(413, 'test: too many tokens for one request');
        if (b.messages.some((m) => 'reasoning_content' in m)) throw new Refuse(400, "property 'reasoning_content' is unsupported");
        if (/gpt-oss/.test(b.model) && b.reasoning_format) throw new Refuse(400, 'reasoning_format is not supported');
        if (/llama/.test(b.model) && b.reasoning_effort) throw new Refuse(400, 'reasoning_effort is not supported');
      }
      if (images && /pro|text|oss/.test(b.model)) throw new Refuse(400, 'this model does not support images');
      // DeepSeek's adapter puts the schema first
      return { model: b.model, system: system.slice(Math.max(0, system.search(/You (screen|review|answer)/))), text: textOf(content), images, results: of('tool').map((m) => textOf(m.content)), tools: (b.tools ?? []).map((t) => t.function.name) };
    },
    write: (a, r) => ({
      id: 'chat_1', object: 'chat.completion', created: 1, model: r.model, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      choices: [{ index: 0, finish_reason: a.calls ? 'tool_calls' : 'stop', message: {
        role: 'assistant', content: a.text ?? '', [r.provider === 'groq' ? 'reasoning' : 'reasoning_content']: 'hm',
        ...(a.calls && { tool_calls: a.calls.map(([name, args]) => ({ id: callId(), type: 'function', function: { name, arguments: JSON.stringify(args) } })) }),
      } }],
    }),
  },
  google: {
    read(b, _p, path) {
      const parts = b.contents.flatMap((c) => c.parts);
      // Only the first call of each step carries a signature.
      if (b.contents.some((c) => c.parts.some((p) => p.functionCall) && !c.parts.find((p) => p.functionCall).thoughtSignature)) throw new Refuse(400, 'Function call is missing a thought_signature');
      return {
        model: /models\/([^:]+):/.exec(path)[1], system: textOf(b.systemInstruction?.parts), text: textOf(parts), images: parts.filter((p) => p.inlineData).length,
        results: parts.filter((p) => p.functionResponse).map((p) => { const { response } = p.functionResponse; return typeof response.content === 'string' ? response.content : JSON.stringify(response.content ?? response); }),
        tools: list(b.tools).flatMap((t) => t.functionDeclarations ?? []).map((t) => t.name),
      };
    },
    write: (a) => ({
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: a.calls ? a.calls.map(([name, args], i) => ({ functionCall: { name, args }, ...(i === 0 && { thoughtSignature: 'c2lnbmVk' }) })) : [{ text: a.text }] } }],
    }),
  },
};
const FORMAT = { anthropic: 'anthropic', openai: 'responses', xai: 'responses', deepseek: 'chat', groq: 'chat', custom: 'chat', google: 'google' };

let sender;
http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const send = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.url === '/_log') return send(200, log);
  if (req.url === '/_clip') return createReadStream(CLIP).pipe(res);
  if (req.url.startsWith('/_send?')) { // a sender next to a camera, as the webapp describes it
    sender?.kill();
    const to = new URL(req.url, 'http://x').searchParams.get('to');
    sender = !to ? undefined : spawn('ffmpeg', ['-loglevel', 'error', '-re', '-stream_loop', '-1', '-i', CLIP, '-c:v', 'copy', '-an', '-f', 'hls', '-hls_time', '4', '-hls_list_size', '3', '-ignore_io_errors', '1', '-method', 'PUT', to], { stdio: ['ignore', 'ignore', 'inherit'] });
    return send(200, {});
  }
  if (req.url === '/_clear') return send(200, (log = []));
  if (req.url === '/_down' || req.url === '/_up') return send(200, { down: (down = req.url === '/_down') });

  const [, provider, ...rest] = req.url.split('/');
  const path = rest.join('/');
  const fail = (code, message) => send(code, { type: 'error', error: { type: 'error', message } });
  if (!FORMAT[provider]) return fail(404, 'no such provider');
  if (down) return fail(503, 'down');
  const key = req.headers['x-api-key'] ?? req.headers['x-goog-api-key'] ?? req.headers.authorization?.replace('Bearer ', '');
  if (!KEYS.includes(key)) return fail(provider === 'xai' || provider === 'google' ? 400 : 401, 'Incorrect API key provided');
  if (req.method === 'GET') {
    if (/models\/[^?]/.test(path)) return send(200, { type: 'model', id: path.split('/').pop(), display_name: 'x', created_at: '2026-01-01T00:00:00Z' });
    return send(200, provider === 'google' ? { models: [{ name: 'models/new-google-model', supportedGenerationMethods: ['generateContent'] }] } : { data: [{ id: `new-${provider}-model` }, { id: 'text-embedding-9' }] });
  }
  try {
    const format = formats[FORMAT[provider]];
    const r = format.read(JSON.parse(body), provider, path);
    if (r.model === 'missing-model') throw new Refuse(404, 'no such model');
    r.provider = provider;
    r.question = r.system.startsWith('You screen') ? JSON.parse(r.text).latest_message : '';
    const answer = think(r);
    log.push({ provider, key, path, ...r, answer });
    return send(200, format.write(answer, r));
  } catch (err) {
    if (!(err instanceof Refuse)) console.error(provider, err, body.slice(0, 2000));
    log.push({ provider, refused: err.message });
    return fail(err.status ?? 500, err.message);
  }
}).listen(9000);

// A live camera: the clip, looped in real time.
http.createServer((_req, res) => {
  const p = spawn('ffmpeg', ['-loglevel', 'error', '-re', '-stream_loop', '-1', '-i', CLIP, '-c', 'copy', '-f', 'mpegts', 'pipe:1']);
  p.stdout.pipe(res);
  res.on('close', () => p.kill());
}).listen(9001);
console.log('stub ready');
