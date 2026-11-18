/**
 * 真路径探针用的**假 OpenAI Responses 网关**：只扮演模型，不扮演 OpenClaw。
 *
 * 为什么不用 pi 的假网关：那一份只会回文本；要判工具、提问、续接这些能力，脚本必须能回
 * `function_call` 项，并在下一轮看到 `function_call_output` 后换成正文。格式对齐 Responses 的
 * 具名 SSE 事件（`response.output_item.added` / `response.function_call_arguments.delta` /
 * `response.output_item.done` / `response.completed`）。
 */
import { createServer, type Server } from 'node:http';

export interface OpenClawGatewayRequest {
  url: string;
  body: Record<string, unknown>;
  headers?: Record<string, string | string[] | undefined>;
}

export type OpenClawTurn =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; arguments: Record<string, unknown>; callId?: string }
  /** 慢速正文：先吐一段增量，停 `delayMs` 再收尾（取消探针用） */
  | { kind: 'slow'; text: string; delayMs: number };

/** 按第几次模型请求（从 1 起）给剧本 */
export type OpenClawResponder = (request: OpenClawGatewayRequest, turn: number) => OpenClawTurn;

function sse(res: import('node:http').ServerResponse, event: string, payload: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function textEvents(text: string): Array<[string, Record<string, unknown>]> {
  const item = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  return [
    ['response.created', { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } }],
    ['response.output_item.added', {
      type: 'response.output_item.added',
      output_index: 0,
      item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
    }],
    ['response.output_text.delta', { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }],
    ['response.completed', {
      type: 'response.completed',
      response: {
        id: 'resp_1',
        status: 'completed',
        output: [item],
        usage: { input_tokens: 5, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2, total_tokens: 7 },
      },
    }],
  ];
}

function toolEvents(call: Extract<OpenClawTurn, { kind: 'tool' }>): Array<[string, Record<string, unknown>]> {
  const callId = call.callId ?? `call_${Date.now()}`;
  const itemId = `fc_${callId}`;
  const args = JSON.stringify(call.arguments);
  const item = {
    id: itemId,
    type: 'function_call',
    call_id: callId,
    name: call.name,
    arguments: args,
    status: 'completed',
  };
  return [
    ['response.created', { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } }],
    ['response.output_item.added', {
      type: 'response.output_item.added',
      output_index: 0,
      item: { id: itemId, type: 'function_call', call_id: callId, name: call.name, arguments: '', status: 'in_progress' },
    }],
    ['response.function_call_arguments.delta', {
      type: 'response.function_call_arguments.delta',
      item_id: itemId,
      output_index: 0,
      delta: args,
    }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }],
    ['response.completed', {
      type: 'response.completed',
      response: {
        id: 'resp_1',
        status: 'completed',
        output: [item],
        usage: { input_tokens: 5, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2, total_tokens: 7 },
      },
    }],
  ];
}

/** 起一台假网关；每个本次运行的请求计数由调用方在开跑前 `reset` */
export function startOpenClawResponsesGateway(respond: OpenClawResponder): Promise<{
  server: Server;
  port: number;
  seen: OpenClawGatewayRequest[];
  reset: () => void;
}> {
  const seen: OpenClawGatewayRequest[] = [];
  let turn = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>);
      seen.push({ url: req.url ?? '', body, headers: req.headers });
      turn += 1;
      const script = respond({ url: req.url ?? '', body }, turn);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      if (script.kind === 'slow') {
        const events = textEvents(script.text);
        // 先发到正文增量，停住；取消/超时由 Gateway 侧中断这条连接
        for (const [name, payload] of events.slice(0, 3)) sse(res, name, payload);
        setTimeout(() => {
          try {
            for (const [name, payload] of events.slice(3)) sse(res, name, payload);
            res.write('data: [DONE]\n\n');
            res.end();
          } catch {
            // 连接已被 Gateway 断开：忽略
          }
        }, script.delayMs).unref?.();
        return;
      }
      const events = script.kind === 'text' ? textEvents(script.text) : toolEvents(script);
      for (const [name, payload] of events) sse(res, name, payload);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  server.unref();
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        port: typeof address === 'object' && address !== null ? address.port : 0,
        seen,
        reset: () => {
          turn = 0;
        },
      });
    });
  });
}
