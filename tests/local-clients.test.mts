import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { WhisperClient } from '../src/llm/providers/local/whisper-client.mjs';
import { OllamaClient, DEFAULT_NUM_CTX, MAX_PREDICT_TOKENS } from '../src/llm/providers/local/ollama-client.mjs';
import { MistralClient } from '../src/llm/providers/local/mistral-client.mjs';
import { ClaudeClient, claudeModelOptions, toAnthropicMessages, DEFAULT_CLAUDE_MODEL } from '../src/llm/providers/local/claude-client.mjs';
import { MistralSttClient } from '../src/llm/providers/local/mistral-stt-client.mjs';
import { MistralTtsClient, listMistralTtsVoices, mistralVoiceOptions } from '../src/llm/providers/local/mistral-tts-client.mjs';
import { generateToolCallId, sanitizeToolCallId } from '../src/llm/providers/local/llm-client.mjs';
import { PiperClient } from '../src/llm/providers/local/piper-client.mjs';
import { OpenAiLlmClient } from '../src/llm/providers/local/openai-llm-client.mjs';
import { LmStudioClient } from '../src/llm/providers/local/lmstudio-client.mjs';
import { OpenAiSttClient } from '../src/llm/providers/local/openai-stt-client.mjs';
import { OpenAiTtsClient } from '../src/llm/providers/local/openai-tts-client.mjs';
import { normalizeOpenAiBaseUrl, openAiCompatNeedsKey, OPENAI_COMPAT_PRESETS } from '../src/llm/providers/local/openai-compat.mjs';
import { pcmToWav } from '../src/helpers/wav.mjs';

/** fetch-mock helpers -------------------------------------------------------- */

type FetchCall = { url: string; init?: any };
let fetchCalls: FetchCall[] = [];
let fetchImpl: (url: string, init?: any) => any;

function jsonResponse(body: any, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
        json: async () => body,
        arrayBuffer: async () => new ArrayBuffer(0),
    };
}

function binaryResponse(buf: Buffer, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => '',
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
}

/** NDJSON streaming body: an async-iterable of encoded lines (what undici gives us). */
function streamResponse(lines: any[]) {
    const encoder = new TextEncoder();
    return {
        ok: true,
        status: 200,
        text: async () => '',
        body: (async function* () {
            for (const line of lines) {
                yield encoder.encode(JSON.stringify(line) + '\n');
            }
        })(),
    };
}

beforeEach(() => {
    fetchCalls = [];
    fetchImpl = () => jsonResponse({});
    vi.stubGlobal('fetch', vi.fn((url: any, init?: any) => {
        fetchCalls.push({ url: String(url), init });
        return Promise.resolve(fetchImpl(String(url), init));
    }));
});

afterEach(() => {
    vi.unstubAllGlobals();
});

/** WhisperClient -------------------------------------------------------------- */

describe('WhisperClient', () => {
    const pcm = Buffer.alloc(3200); // 100 ms of silence @16k

    it('transcribes via the /asr flavor and caches the detected style', async () => {
        const client = new WhisperClient({ host: '10.0.0.2', port: 9000 });
        fetchImpl = (url) => {
            expect(url).toContain('http://10.0.0.2:9000/asr?');
            expect(url).toContain('language=no');
            expect(url).toContain('output=json');
            return jsonResponse({ text: ' skru på lyset ' });
        };

        expect(await client.transcribe(pcm, 'no')).toBe('skru på lyset');
        expect(await client.transcribe(pcm, 'no')).toBe('skru på lyset');
        expect(fetchCalls.length).toBe(2); // no re-probing on the second call
        const form = fetchCalls[0].init.body as FormData;
        expect(form.get('audio_file')).toBeTruthy();
    });

    it('falls back to the OpenAI-compatible flavor when /asr is missing', async () => {
        const client = new WhisperClient({ host: 'stt.local', port: 8000 });
        fetchImpl = (url) => {
            if (url.includes('/asr')) return jsonResponse('not found', 404);
            expect(url).toContain('/v1/audio/transcriptions');
            return jsonResponse({ text: 'turn on the light' });
        };

        expect(await client.transcribe(pcm, 'en')).toBe('turn on the light');

        // Style is cached: the next call goes straight to the OpenAI endpoint.
        fetchCalls = [];
        await client.transcribe(pcm, 'en');
        expect(fetchCalls.length).toBe(1);
        expect(fetchCalls[0].url).toContain('/v1/audio/transcriptions');
    });

    it('accepts a plain-text response body', async () => {
        const client = new WhisperClient({ host: 'stt.local', port: 9000 });
        fetchImpl = () => jsonResponse('just plain text\n');
        expect(await client.transcribe(pcm, 'en')).toBe('just plain text');
    });

    it('forgets the detected style when reconfigured to another server', async () => {
        const client = new WhisperClient({ host: 'a', port: 9000 });
        fetchImpl = () => jsonResponse({ text: 'x' });
        await client.transcribe(pcm, 'en');
        client.configure({ host: 'b', port: 9000 });
        fetchCalls = [];
        fetchImpl = (url) => (url.includes('/asr') ? jsonResponse('nope', 404) : jsonResponse({ text: 'y' }));
        expect(await client.transcribe(pcm, 'en')).toBe('y');
        expect(fetchCalls.some((c) => c.url.includes('b:9000'))).toBe(true);
    });
});

/** OllamaClient ---------------------------------------------------------------- */

describe('OllamaClient', () => {
    it('streams content deltas and returns the full text', async () => {
        const client = new OllamaClient({ host: 'llm.local', port: 11434, model: 'qwen3' });
        fetchImpl = (url, init) => {
            expect(url).toBe('http://llm.local:11434/api/chat');
            const body = JSON.parse(init.body);
            expect(body.model).toBe('qwen3');
            expect(body.stream).toBe(true);
            expect(body.tools.length).toBe(1);
            return streamResponse([
                { message: { role: 'assistant', content: 'Hel' }, done: false },
                { message: { role: 'assistant', content: 'lo!' }, done: false },
                { message: { role: 'assistant', content: '' }, done: true },
            ]);
        };

        const deltas: string[] = [];
        const result = await client.chat(
            [{ role: 'user', content: 'hi' }],
            [{ name: 't', description: '', parameters: {} }],
            (d) => deltas.push(d),
        );
        expect(result.content).toBe('Hello!');
        expect(result.toolCalls).toEqual([]);
        expect(deltas).toEqual(['Hel', 'lo!']);
    });

    it('collects tool calls from the stream (normalized, with generated ids)', async () => {
        const client = new OllamaClient({ host: 'llm.local', port: 11434, model: 'qwen3' });
        fetchImpl = () => streamResponse([
            { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'get_time', arguments: { zone: 'Office' } } }] }, done: false },
            { message: { role: 'assistant', content: '' }, done: true },
        ]);

        const result = await client.chat([{ role: 'user', content: 'time?' }], []);
        expect(result.toolCalls.length).toBe(1);
        expect(result.toolCalls[0].name).toBe('get_time');
        expect(result.toolCalls[0].args).toEqual({ zone: 'Office' });
        // Ollama sends no ids — a Mistral-safe 9-char id is generated locally.
        expect(result.toolCalls[0].id).toMatch(/^[a-zA-Z0-9]{9}$/);
    });

    it('serializes neutral tool history to the Ollama wire format', async () => {
        const client = new OllamaClient({ host: 'llm.local', port: 11434, model: 'qwen3' });
        fetchImpl = () => streamResponse([{ message: { role: 'assistant', content: 'ok' }, done: true }]);

        await client.chat([
            { role: 'user', content: 'time?' },
            { role: 'assistant', content: '', toolCalls: [{ id: 'abc123XYZ', name: 'get_time', args: { zone: 'Office' } }] },
            { role: 'tool', toolCallId: 'abc123XYZ', toolName: 'get_time', content: '{"now":"12:00"}' },
        ], []);

        const body = JSON.parse(fetchCalls[0].init.body);
        expect(body.messages[1].tool_calls).toEqual([{ function: { name: 'get_time', arguments: { zone: 'Office' } } }]);
        expect(body.messages[2]).toEqual({ role: 'tool', tool_name: 'get_time', content: '{"now":"12:00"}' });
    });

    it('auto-picks the first installed model when none is configured', async () => {
        const client = new OllamaClient({ host: 'llm.local', port: 11434, model: '' });
        fetchImpl = (url) => {
            if (url.endsWith('/api/tags')) return jsonResponse({ models: [{ name: 'llama3.1:8b' }, { name: 'qwen3' }] });
            return streamResponse([{ message: { role: 'assistant', content: 'ok' }, done: true }]);
        };

        await client.chat([{ role: 'user', content: 'hi' }], []);
        const chatCall = fetchCalls.find((c) => c.url.endsWith('/api/chat'))!;
        expect(JSON.parse(chatCall.init.body).model).toBe('llama3.1:8b');
    });

    it('throws a useful error when no models are installed', async () => {
        const client = new OllamaClient({ host: 'llm.local', port: 11434, model: '' });
        fetchImpl = () => jsonResponse({ models: [] });
        await expect(client.chat([], [])).rejects.toThrow(/no models installed/);
    });

    it('surfaces an in-stream error object', async () => {
        const client = new OllamaClient({ host: 'llm.local', port: 11434, model: 'qwen3' });
        fetchImpl = () => streamResponse([{ error: 'model requires more system memory' }]);
        await expect(client.chat([{ role: 'user', content: 'hi' }], [])).rejects.toThrow(/more system memory/);
    });

    it('always requests a context window: default num_ctx when none is configured', async () => {
        const client = new OllamaClient({ host: 'llm.local', port: 11434, model: 'qwen3' });
        fetchImpl = () => streamResponse([{ message: { role: 'assistant', content: 'ok' }, done: true }]);
        await client.chat([{ role: 'user', content: 'hi' }], []);
        expect(JSON.parse(fetchCalls[0].init.body).options).toEqual({ num_ctx: DEFAULT_NUM_CTX, num_predict: MAX_PREDICT_TOKENS });
    });

    it('honors a configured num_ctx', async () => {
        const client = new OllamaClient({ host: 'llm.local', port: 11434, model: 'qwen3', numCtx: 16384 });
        fetchImpl = () => streamResponse([{ message: { role: 'assistant', content: 'ok' }, done: true }]);
        await client.chat([{ role: 'user', content: 'hi' }], []);
        expect(JSON.parse(fetchCalls[0].init.body).options.num_ctx).toBe(16384);
    });

    it('turns thinking off: a spoken reply cannot wait for a reasoning phase', async () => {
        const client = new OllamaClient({ host: 'llm.local', port: 11434, model: 'qwen3:8b' });
        fetchImpl = () => streamResponse([{ message: { role: 'assistant', content: 'ok' }, done: true }]);
        await client.chat([{ role: 'user', content: 'hi' }], []);
        expect(JSON.parse(fetchCalls[0].init.body).think).toBe(false);
    });
});

/** MistralClient ---------------------------------------------------------------- */

/** SSE body: `data: {...}` events terminated by `data: [DONE]`. */
function sseResponse(events: any[]) {
    const encoder = new TextEncoder();
    return {
        ok: true,
        status: 200,
        text: async () => '',
        body: (async function* () {
            for (const e of events) {
                yield encoder.encode(`data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`);
            }
            yield encoder.encode('data: [DONE]\n\n');
        })(),
    };
}

describe('MistralClient', () => {
    it('streams SSE content deltas with the Bearer key and OpenAI-style tools', async () => {
        const client = new MistralClient({ apiKey: 'sk-test', model: 'mistral-small-latest' });
        fetchImpl = (url, init) => {
            expect(url).toBe('https://api.mistral.ai/v1/chat/completions');
            expect(init.headers.Authorization).toBe('Bearer sk-test');
            const body = JSON.parse(init.body);
            expect(body.model).toBe('mistral-small-latest');
            expect(body.stream).toBe(true);
            expect(body.tools[0]).toEqual({ type: 'function', function: { name: 't', description: 'd', parameters: {} } });
            return sseResponse([
                { choices: [{ delta: { role: 'assistant', content: 'Bon' } }] },
                { choices: [{ delta: { content: 'jour!' } }] },
            ]);
        };

        const deltas: string[] = [];
        const result = await client.chat(
            [{ role: 'user', content: 'salut' }],
            [{ name: 't', description: 'd', parameters: {} }],
            (d) => deltas.push(d),
        );
        expect(result.content).toBe('Bonjour!');
        expect(deltas).toEqual(['Bon', 'jour!']);
        expect(result.toolCalls).toEqual([]);
    });

    it('accumulates a tool call fragmented across SSE chunks', async () => {
        const client = new MistralClient({ apiKey: 'sk-test', model: '' });
        fetchImpl = () => sseResponse([
            { choices: [{ delta: { tool_calls: [{ index: 0, id: 'D681PevKs', function: { name: 'get_time', arguments: '{"zo' } }] } }] },
            { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ne":"Office"}' } }] } }] },
        ]);

        const result = await client.chat([{ role: 'user', content: 'time?' }], []);
        expect(result.toolCalls).toEqual([{ id: 'D681PevKs', name: 'get_time', args: { zone: 'Office' } }]);
    });

    it('serializes neutral tool history to the Mistral wire format (sanitized ids)', async () => {
        const client = new MistralClient({ apiKey: 'sk-test', model: '' });
        fetchImpl = () => sseResponse([{ choices: [{ delta: { content: 'ok' } }] }]);

        await client.chat([
            { role: 'assistant', content: '', toolCalls: [{ id: 'not!a-valid-id', name: 'get_time', args: { zone: 'Office' } }] },
            { role: 'tool', toolCallId: 'not!a-valid-id', toolName: 'get_time', content: '{"now":"12:00"}' },
        ], []);

        const body = JSON.parse(fetchCalls[0].init.body);
        const wireCall = body.messages[0].tool_calls[0];
        expect(wireCall.type).toBe('function');
        expect(wireCall.function.name).toBe('get_time');
        expect(wireCall.function.arguments).toBe('{"zone":"Office"}'); // string-encoded
        expect(wireCall.id).toMatch(/^[a-zA-Z0-9]{9}$/);
        // The tool result echoes the SAME sanitized id, keeping the pair linked.
        expect(body.messages[1]).toMatchObject({ role: 'tool', name: 'get_time', tool_call_id: wireCall.id });
    });

    it('defaults the model and reports missing credentials without a key', async () => {
        const noKey = new MistralClient({ apiKey: '', model: '' });
        expect(noKey.isConfigured()).toBe(false);
        expect(noKey.hasCredentials()).toBe(false);

        const client = new MistralClient({ apiKey: 'sk', model: '' });
        fetchImpl = () => sseResponse([{ choices: [{ delta: { content: 'x' } }] }]);
        await client.chat([{ role: 'user', content: 'hi' }], []);
        expect(JSON.parse(fetchCalls[0].init.body).model).toBe('mistral-small-latest');
    });

    it('rejects with a clear message on a 401 health check', async () => {
        const client = new MistralClient({ apiKey: 'bad', model: '' });
        fetchImpl = () => jsonResponse({ message: 'Unauthorized' }, 401);
        await expect(client.check()).rejects.toThrow(/API key was rejected/);
    });
});

/** Anthropic Claude ------------------------------------------------------------- */

/**
 * Anthropic SSE body. Unlike the OpenAI helpers above this returns a REAL
 * Response: the Anthropic SDK reads response.headers / response.body itself,
 * so a hand-rolled stub object is not enough.
 */
function anthropicStream(events: any[]) {
    const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** message_start … message_stop around the given content blocks. */
function claudeReply(blocks: any[], stopReason = 'end_turn', stopDetails: any = null) {
    const events: any[] = [{
        type: 'message_start',
        message: {
            id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5',
            content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 0 },
        },
    }];
    blocks.forEach((block, index) => {
        if (block.type === 'text') {
            events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
            for (const piece of block.pieces as string[]) {
                events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: piece } });
            }
        } else {
            events.push({
                type: 'content_block_start', index,
                content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
            });
            for (const piece of block.pieces as string[]) {
                events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: piece } });
            }
        }
        events.push({ type: 'content_block_stop', index });
    });
    events.push({
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null, ...(stopDetails ? { stop_details: stopDetails } : {}) },
        usage: { output_tokens: 20 },
    });
    events.push({ type: 'message_stop' });
    return anthropicStream(events);
}

describe('toAnthropicMessages', () => {
    it('hoists system messages out of the conversation', () => {
        const { system, messages } = toAnthropicMessages([
            { role: 'system', content: 'You are helpful' },
            { role: 'user', content: 'hi' },
        ]);
        expect(system).toBe('You are helpful');
        expect(messages).toEqual([{ role: 'user', content: 'hi' }]);
    });

    it('merges one round of tool results into a single user message', () => {
        const { messages } = toAnthropicMessages([
            { role: 'user', content: 'lights?' },
            {
                role: 'assistant', content: '', toolCalls: [
                    { id: 'toolu_1', name: 'get_devices', args: { zone: 'Kitchen' } },
                    { id: 'toolu_2', name: 'get_time', args: {} },
                ],
            },
            { role: 'tool', toolCallId: 'toolu_1', toolName: 'get_devices', content: '[]' },
            { role: 'tool', toolCallId: 'toolu_2', toolName: 'get_time', content: '12:00' },
        ]);

        // The tool-call turn carries no empty text block (the API rejects those).
        expect(messages[1]).toEqual({
            role: 'assistant',
            content: [
                { type: 'tool_use', id: 'toolu_1', name: 'get_devices', input: { zone: 'Kitchen' } },
                { type: 'tool_use', id: 'toolu_2', name: 'get_time', input: {} },
            ],
        });
        // Both results ride in ONE user message, as parallel tool use requires.
        expect(messages.length).toBe(3);
        expect(messages[2]).toEqual({
            role: 'user',
            content: [
                { type: 'tool_result', tool_use_id: 'toolu_1', content: '[]' },
                { type: 'tool_result', tool_use_id: 'toolu_2', content: '12:00' },
            ],
        });
    });

    it('drops leading assistant turns so the conversation starts on user', () => {
        // Trimming history to a fixed message count can cut mid-exchange.
        const { messages } = toAnthropicMessages([
            { role: 'system', content: 'sys' },
            { role: 'assistant', content: 'earlier reply' },
            { role: 'user', content: 'and now?' },
        ]);
        expect(messages).toEqual([{ role: 'user', content: 'and now?' }]);
    });
});

describe('ClaudeClient', () => {
    it('streams text deltas and sends system, tools and the effort hint', async () => {
        const client = new ClaudeClient({ apiKey: 'sk-ant-test', model: '' });
        fetchImpl = () => claudeReply([{ type: 'text', pieces: ['God ', 'dag!'] }]);

        const deltas: string[] = [];
        const result = await client.chat(
            [{ role: 'system', content: 'Be brief' }, { role: 'user', content: 'hei' }],
            [{ name: 'get_time', description: 'the time', parameters: { type: 'object', properties: {} } }],
            (d) => deltas.push(d),
        );

        expect(result.content).toBe('God dag!');
        expect(deltas).toEqual(['God ', 'dag!']);
        expect(result.toolCalls).toEqual([]);

        const call = fetchCalls[0];
        expect(call.url).toBe('https://api.anthropic.com/v1/messages');
        expect(new Headers(call.init.headers).get('x-api-key')).toBe('sk-ant-test');
        const body = JSON.parse(call.init.body);
        expect(body.model).toBe(DEFAULT_CLAUDE_MODEL);
        expect(body.stream).toBe(true);
        expect(body.system).toBe('Be brief');
        expect(body.messages).toEqual([{ role: 'user', content: 'hei' }]);
        // Anthropic tools use input_schema, not OpenAI's function/parameters.
        expect(body.tools).toEqual([{ name: 'get_time', description: 'the time', input_schema: { type: 'object', properties: {} } }]);
        expect(body.output_config).toEqual({ effort: 'low' });
    });

    it('returns tool_use blocks with parsed arguments', async () => {
        const client = new ClaudeClient({ apiKey: 'sk-ant-test', model: 'claude-opus-5' });
        fetchImpl = () => claudeReply([
            { type: 'text', pieces: ['One moment'] },
            { type: 'tool_use', id: 'toolu_01ABC', name: 'set_device', pieces: ['{"id":"a', '","on":true}'] },
        ], 'tool_use');

        const result = await client.chat([{ role: 'user', content: 'lights on' }], []);
        expect(result.content).toBe('One moment');
        expect(result.toolCalls).toEqual([{ id: 'toolu_01ABC', name: 'set_device', args: { id: 'a', on: true } }]);
    });

    it('omits output_config on models that reject it', async () => {
        const client = new ClaudeClient({ apiKey: 'sk-ant-test', model: 'claude-haiku-4-5' });
        fetchImpl = () => claudeReply([{ type: 'text', pieces: ['ok'] }]);

        await client.chat([{ role: 'user', content: 'hi' }], []);
        const body = JSON.parse(fetchCalls[0].init.body);
        expect(body.model).toBe('claude-haiku-4-5');
        expect(body.output_config).toBeUndefined();
    });

    it('surfaces a refusal instead of returning silence', async () => {
        const client = new ClaudeClient({ apiKey: 'sk-ant-test', model: '' });
        fetchImpl = () => claudeReply([], 'refusal', { type: 'refusal', category: 'cyber', explanation: 'no' });

        await expect(client.chat([{ role: 'user', content: 'hi' }], [])).rejects.toThrow(/declined/);
    });

    it('reports missing credentials and a rejected key clearly', async () => {
        const noKey = new ClaudeClient({ apiKey: '', model: '' });
        expect(noKey.isConfigured()).toBe(false);
        expect(noKey.hasCredentials()).toBe(false);

        const client = new ClaudeClient({ apiKey: 'bad', model: '' });
        fetchImpl = () => new Response(JSON.stringify({ error: { message: 'invalid x-api-key' } }), {
            status: 401, headers: { 'content-type': 'application/json' },
        });
        await expect(client.check()).rejects.toThrow(/API key was rejected/);
    });
});

describe('claudeModelOptions', () => {
    // The model list is cached per API key, so every case uses its own key.
    function modelsResponse(models: any[], status = 200) {
        return new Response(JSON.stringify({ data: models, has_more: false, first_id: null, last_id: null }), {
            status, headers: { 'content-type': 'application/json' },
        });
    }

    it('lists the account\'s models behind the default sentinel', async () => {
        fetchImpl = (url) => {
            expect(url).toContain('/v1/models');
            return modelsResponse([
                { id: 'claude-opus-5', display_name: 'Claude Opus 5', type: 'model', created_at: '2026-01-01T00:00:00Z' },
                { id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5', type: 'model', created_at: '2025-10-01T00:00:00Z' },
            ]);
        };

        const { options, message } = await claudeModelOptions('sk-ant-list');
        expect(message).toBe('');
        // "" first: it is what an unset claude_model already means.
        expect(options[0]).toEqual({ value: '', name: `Default (${DEFAULT_CLAUDE_MODEL})` });
        expect(options.slice(1)).toEqual([
            { value: 'claude-opus-5', name: 'Claude Opus 5' },
            { value: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
        ]);
    });

    it('caches per key so keystroke-settled edits do not re-fetch', async () => {
        fetchImpl = () => modelsResponse([{ id: 'claude-opus-5', display_name: 'Claude Opus 5', type: 'model', created_at: '2026-01-01T00:00:00Z' }]);
        await claudeModelOptions('sk-ant-cache');
        const after = fetchCalls.length;
        await claudeModelOptions('sk-ant-cache');
        expect(fetchCalls.length).toBe(after);
    });

    it('asks for the key instead of calling out when none is set', async () => {
        const { options, message } = await claudeModelOptions('  ');
        expect(fetchCalls.length).toBe(0);
        expect(options).toEqual([{ value: '', name: `Default (${DEFAULT_CLAUDE_MODEL})` }]);
        expect(message).toMatch(/API key/i);
    });

    it('still offers the default when the key is rejected', async () => {
        fetchImpl = () => modelsResponse({ error: { message: 'invalid x-api-key' } } as any, 401);
        const { options, message } = await claudeModelOptions('sk-ant-bad');
        expect(options).toEqual([{ value: '', name: `Default (${DEFAULT_CLAUDE_MODEL})` }]);
        expect(message).toMatch(/API key was rejected/);
    });
});

/** Generic OpenAI-compatible clients --------------------------------------------- */

describe('normalizeOpenAiBaseUrl', () => {
    it('appends /v1 to bare hosts and defaults the scheme', () => {
        expect(normalizeOpenAiBaseUrl('192.168.1.50:1234')).toBe('http://192.168.1.50:1234/v1');
        expect(normalizeOpenAiBaseUrl('https://api.openai.com')).toBe('https://api.openai.com/v1');
        expect(normalizeOpenAiBaseUrl('https://api.openai.com/')).toBe('https://api.openai.com/v1');
    });

    it('keeps an explicit path verbatim (Groq style)', () => {
        expect(normalizeOpenAiBaseUrl('https://api.groq.com/openai/v1')).toBe('https://api.groq.com/openai/v1');
        expect(normalizeOpenAiBaseUrl('https://api.groq.com/openai/v1/')).toBe('https://api.groq.com/openai/v1');
    });
});

describe('OPENAI_COMPAT_PRESETS', () => {
    it('offers OpenAI itself plus a custom entry for every stage', () => {
        for (const stage of ['stt', 'llm', 'tts'] as const) {
            const presets = OPENAI_COMPAT_PRESETS[stage];
            const openai = presets.find((p) => p.id === 'openai');
            expect(openai?.baseUrl).toBe('https://api.openai.com/v1');
            expect(openai?.model).toBeTruthy();  // the settings page prefills it
            expect(openai?.requiresKey).toBe(true);
            // The free-text escape hatch is last, and is the only keyless one.
            expect(presets[presets.length - 1].id).toBe('custom');
            expect(presets[presets.length - 1].baseUrl).toBe('');
        }
    });

    // Deliberate, not just "the current model": the gpt-*-transcribe family
    // drifts into neighbouring languages on the 1-2 second clips a satellite
    // records, where whisper-1 honours the `language` hint. Don't "modernize"
    // this to a gpt transcriber without re-testing on hardware.
    it('prefills whisper-1 for OpenAI STT, which honours the language hint', () => {
        const openai = OPENAI_COMPAT_PRESETS.stt.find((p) => p.id === 'openai');
        expect(openai?.model).toBe('whisper-1');
    });
});

describe('openAiCompatNeedsKey', () => {
    it('is true for the cloud hosts, however the URL was written', () => {
        expect(openAiCompatNeedsKey('https://api.openai.com/v1')).toBe(true);
        expect(openAiCompatNeedsKey('api.openai.com')).toBe(true);
        expect(openAiCompatNeedsKey('https://api.groq.com/openai/v1/')).toBe(true);
    });

    it('is false for LAN servers, which are usually keyless', () => {
        expect(openAiCompatNeedsKey('192.168.1.50:1234')).toBe(false);
        expect(openAiCompatNeedsKey('http://localhost:8880/v1')).toBe(false);
        expect(openAiCompatNeedsKey('')).toBe(false);
    });

    it('gates hasCredentials() on every stage, so a keyless cloud stage says so up front', () => {
        const cloud = 'https://api.openai.com/v1';
        expect(new OpenAiLlmClient({ baseUrl: cloud, apiKey: '', model: 'gpt-5-mini' }).hasCredentials()).toBe(false);
        expect(new OpenAiLlmClient({ baseUrl: cloud, apiKey: 'sk-x', model: 'gpt-5-mini' }).hasCredentials()).toBe(true);
        expect(new OpenAiSttClient({ baseUrl: cloud, apiKey: '', model: 'gpt-4o-mini-transcribe' }).hasCredentials()).toBe(false);
        expect(new OpenAiTtsClient({ baseUrl: cloud, apiKey: '', model: 'gpt-4o-mini-tts', voice: '', voiceOverride: '' }).hasCredentials()).toBe(false);
        // A keyless LAN server stays usable.
        expect(new OpenAiSttClient({ baseUrl: '192.168.1.50:8000', apiKey: '', model: '' }).hasCredentials()).toBe(true);
    });
});

describe('OpenAiLlmClient (generic)', () => {
    it('streams from {base}/chat/completions without auth when keyless', async () => {
        const client = new OpenAiLlmClient({ baseUrl: '192.168.1.50:1234', apiKey: '', model: 'qwen2.5-7b-instruct' });
        fetchImpl = (url, init) => {
            expect(url).toBe('http://192.168.1.50:1234/v1/chat/completions');
            expect(init.headers.Authorization).toBeUndefined(); // LM Studio needs no key
            expect(JSON.parse(init.body).model).toBe('qwen2.5-7b-instruct');
            return sseResponse([{ choices: [{ delta: { content: 'hi' } }] }]);
        };
        const result = await client.chat([{ role: 'user', content: 'hei' }], []);
        expect(result.content).toBe('hi');
    });

    it('passes tool-call ids through unmodified and generates missing ones', async () => {
        const client = new OpenAiLlmClient({ baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'gsk_x', model: 'llama-3.3-70b-versatile' });
        fetchImpl = (url, init) => {
            expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
            expect(init.headers.Authorization).toBe('Bearer gsk_x');
            return sseResponse([
                { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_0123456789abcdef', function: { name: 'get_time', arguments: '{}' } }] } }] },
                { choices: [{ delta: { tool_calls: [{ index: 1, function: { name: 'get_weather', arguments: '{}' } }] } }] },
            ]);
        };
        const result = await client.chat([{ role: 'user', content: 'x' }], []);
        // No 9-char coercion here — OpenAI-style ids go through verbatim…
        expect(result.toolCalls[0].id).toBe('call_0123456789abcdef');
        // …and a server that sends no id gets a generated one.
        expect(result.toolCalls[1].id).toMatch(/^[a-zA-Z0-9]{9}$/);
    });

    it('requires base URL and model to be configured', () => {
        expect(new OpenAiLlmClient({ baseUrl: '', apiKey: '', model: 'x' }).isConfigured()).toBe(false);
        expect(new OpenAiLlmClient({ baseUrl: 'h:1', apiKey: '', model: '' }).isConfigured()).toBe(false);
        expect(new OpenAiLlmClient({ baseUrl: 'h:1', apiKey: '', model: 'x' }).isConfigured()).toBe(true);
        expect(new OpenAiLlmClient({ baseUrl: 'h:1', apiKey: '', model: 'x' }).hasCredentials()).toBe(true);
    });

    it('check() flags a rejected key', async () => {
        const client = new OpenAiLlmClient({ baseUrl: 'https://api.openai.com', apiKey: 'bad', model: 'gpt-5-mini' });
        fetchImpl = (url) => {
            expect(url).toBe('https://api.openai.com/v1/models');
            return jsonResponse({ error: 'invalid_api_key' }, 401);
        };
        await expect(client.check()).rejects.toThrow(/rejected the API key/);
    });
});

describe('LmStudioClient', () => {
    it('auto-picks the first available model when none is configured', async () => {
        const client = new LmStudioClient({ host: '10.0.0.5', port: 1234, model: '' });
        fetchImpl = (url) => {
            if (url === 'http://10.0.0.5:1234/v1/models') {
                return jsonResponse({ object: 'list', data: [{ id: 'qwen2.5-7b-instruct' }, { id: 'llama-3.2-3b' }] });
            }
            expect(url).toBe('http://10.0.0.5:1234/v1/chat/completions');
            const body = JSON.parse(fetchCalls[fetchCalls.length - 1].init.body);
            expect(body.model).toBe('qwen2.5-7b-instruct');
            return sseResponse([{ choices: [{ delta: { content: 'OK' } }] }]);
        };

        const result = await client.chat([{ role: 'user', content: 'hi' }], []);
        expect(result.content).toBe('OK');

        // Resolution is cached: a second chat makes no extra /models call.
        fetchCalls = [];
        await client.chat([{ role: 'user', content: 'again' }], []);
        expect(fetchCalls.filter((c) => c.url.endsWith('/models')).length).toBe(0);
    });

    it('uses the configured model verbatim and needs no key', async () => {
        const client = new LmStudioClient({ host: '10.0.0.5', port: 1234, model: 'gpt-oss-20b' });
        expect(client.isConfigured()).toBe(true);
        expect(client.hasCredentials()).toBe(true);
        fetchImpl = (url, init) => {
            expect(url).toBe('http://10.0.0.5:1234/v1/chat/completions');
            expect(init.headers.Authorization).toBeUndefined();
            expect(JSON.parse(init.body).model).toBe('gpt-oss-20b');
            return sseResponse([{ choices: [{ delta: { content: 'hei' } }] }]);
        };
        await client.chat([{ role: 'user', content: 'hei' }], []);
        expect(fetchCalls.some((c) => c.url.endsWith('/models'))).toBe(false); // no auto-pick needed
    });

    it('reports a clear error when LM Studio has no models', async () => {
        const client = new LmStudioClient({ host: '10.0.0.5', port: 1234, model: '' });
        fetchImpl = () => jsonResponse({ object: 'list', data: [] });
        await expect(client.chat([{ role: 'user', content: 'hi' }], [])).rejects.toThrow(/no models available/);
    });
});

describe('OpenAiSttClient (generic)', () => {
    const pcm = Buffer.alloc(3200);

    it('uploads to {base}/audio/transcriptions with model + language', async () => {
        const client = new OpenAiSttClient({ baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'gsk_x', model: 'whisper-large-v3-turbo' });
        fetchImpl = (url, init) => {
            expect(url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
            expect(init.headers.Authorization).toBe('Bearer gsk_x');
            const form = init.body as FormData;
            expect(form.get('model')).toBe('whisper-large-v3-turbo');
            expect(form.get('language')).toBe('no');
            expect(form.get('file')).toBeTruthy();
            return jsonResponse({ text: ' slå av lyset ' });
        };
        expect(await client.transcribe(pcm, 'no')).toBe('slå av lyset');
    });

    it('omits model and auth when not configured (LAN server)', async () => {
        const client = new OpenAiSttClient({ baseUrl: '10.0.0.5:8000', apiKey: '', model: '' });
        fetchImpl = (url, init) => {
            expect(url).toBe('http://10.0.0.5:8000/v1/audio/transcriptions');
            expect(init.headers.Authorization).toBeUndefined();
            expect((init.body as FormData).get('model')).toBeNull();
            return jsonResponse({ text: 'ok' });
        };
        expect(await client.transcribe(pcm, 'en')).toBe('ok');
    });

    // The language hint alone is weak on 1-2 second commands; prompt/keywords
    // are the documented fix. keywords[] exists ONLY on the gpt-transcribe
    // family — sending it to whisper-1 is a 400, so it folds into the prompt.
    it('sends keywords[] as its own field on the gpt-transcribe family', async () => {
        const client = new OpenAiSttClient({
            baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-x', model: 'gpt-4o-mini-transcribe',
            prompt: 'Short Norwegian smart-home commands.', keywords: 'stuen, taklampe , stuen',
        });
        fetchImpl = (_url, init) => {
            const form = init.body as FormData;
            expect(form.get('prompt')).toBe('Short Norwegian smart-home commands.');
            expect(form.getAll('keywords[]')).toEqual(['stuen', 'taklampe']); // de-duplicated
            return jsonResponse({ text: 'slå av lyset' });
        };
        await client.transcribe(pcm, 'no');
    });

    it('folds keywords into the prompt for whisper-1 and other servers', async () => {
        const client = new OpenAiSttClient({
            baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-x', model: 'whisper-1',
            prompt: 'Short Norwegian smart-home commands.', keywords: 'stuen, taklampe',
        });
        fetchImpl = (_url, init) => {
            const form = init.body as FormData;
            expect(form.get('prompt')).toBe('Short Norwegian smart-home commands. stuen, taklampe');
            expect(form.getAll('keywords[]')).toEqual([]);
            return jsonResponse({ text: 'ok' });
        };
        await client.transcribe(pcm, 'no');
    });

    it('sends neither field when both are empty', async () => {
        const client = new OpenAiSttClient({ baseUrl: '10.0.0.5:8000', apiKey: '', model: '' });
        fetchImpl = (_url, init) => {
            const form = init.body as FormData;
            expect(form.get('prompt')).toBeNull();
            expect(form.getAll('keywords[]')).toEqual([]);
            return jsonResponse({ text: 'ok' });
        };
        await client.transcribe(pcm, 'en');
    });

    it('keeps keywords alone as the prompt when no context sentence is given', () => {
        const client = new OpenAiSttClient({
            baseUrl: 'x', apiKey: '', model: 'whisper-1', prompt: '', keywords: 'stuen, Sonos',
        });
        expect(client.buildContextFields()).toEqual({ prompt: 'stuen, Sonos', keywords: [] });
    });

    it('trims an over-long prompt instead of letting the API reject it', () => {
        const client = new OpenAiSttClient({
            baseUrl: 'x', apiKey: '', model: 'whisper-1', prompt: 'a'.repeat(2000), keywords: '',
        });
        expect(client.buildContextFields().prompt).toHaveLength(800);
    });
});

describe('OpenAiTtsClient (generic)', () => {
    const wav = pcmToWav(Buffer.alloc(24000 * 2), 24000, 1);

    it('synthesizes via {base}/audio/speech using the dropdown voice', async () => {
        const client = new OpenAiTtsClient({ baseUrl: 'https://api.openai.com', apiKey: 'sk-x', model: 'gpt-4o-mini-tts', voice: 'nova', voiceOverride: '' });
        fetchImpl = (url, init) => {
            expect(url).toBe('https://api.openai.com/v1/audio/speech');
            const body = JSON.parse(init.body);
            expect(body).toMatchObject({ model: 'gpt-4o-mini-tts', input: 'Hei.', voice: 'nova', response_format: 'wav' });
            return binaryResponse(wav);
        };
        const { sampleRate } = await client.synthesize('Hei.');
        expect(sampleRate).toBe(24000);
    });

    it('voice override wins verbatim (custom servers like Kokoro)', async () => {
        const client = new OpenAiTtsClient({ baseUrl: '10.0.0.5:8880', apiKey: '', model: 'kokoro', voice: 'nova', voiceOverride: 'af_heart' });
        fetchImpl = (url, init) => {
            expect(JSON.parse(init.body).voice).toBe('af_heart');
            expect(init.headers.Authorization).toBeUndefined();
            return binaryResponse(wav);
        };
        await client.synthesize('test');
    });

    it('falls back to alloy for non-OpenAI dropdown voices', async () => {
        const client = new OpenAiTtsClient({ baseUrl: 'api.openai.com', apiKey: 'sk', model: 'tts-1', voice: 'server-default', voiceOverride: '' });
        fetchImpl = (url, init) => {
            expect(JSON.parse(init.body).voice).toBe('alloy');
            return binaryResponse(wav);
        };
        await client.synthesize('test');

        client.setVoice('shimmer'); // a real OpenAI voice from the dropdown
        fetchImpl = (url, init) => {
            expect(JSON.parse(init.body).voice).toBe('shimmer');
            return binaryResponse(wav);
        };
        await client.synthesize('again');
    });
});

describe('tool-call id helpers', () => {
    it('generates Mistral-valid 9-char ids', () => {
        for (let i = 0; i < 20; i++) {
            expect(generateToolCallId()).toMatch(/^[a-zA-Z0-9]{9}$/);
        }
    });

    it('sanitizes deterministically and passes valid ids through', () => {
        expect(sanitizeToolCallId('D681PevKs')).toBe('D681PevKs');
        const a = sanitizeToolCallId('local-call-1');
        expect(a).toMatch(/^[a-zA-Z0-9]{9}$/);
        expect(sanitizeToolCallId('local-call-1')).toBe(a);
        expect(sanitizeToolCallId('local-call-2')).not.toBe(a);
    });
});

/** MistralSttClient (Voxtral transcription) -------------------------------------- */

describe('MistralSttClient', () => {
    const pcm = Buffer.alloc(3200); // 100 ms of silence @16k

    it('uploads a WAV to /v1/audio/transcriptions with model + language', async () => {
        const client = new MistralSttClient({ apiKey: 'sk-test', model: '' });
        fetchImpl = (url, init) => {
            expect(url).toBe('https://api.mistral.ai/v1/audio/transcriptions');
            expect(init.headers.Authorization).toBe('Bearer sk-test');
            expect(init.headers['x-api-key']).toBe('sk-test');
            const form = init.body as FormData;
            expect(form.get('model')).toBe('voxtral-mini-latest'); // default
            expect(form.get('language')).toBe('no');
            expect(form.get('file')).toBeTruthy();
            return jsonResponse({ text: ' skru på lyset ', language: 'no' });
        };

        expect(await client.transcribe(pcm, 'no')).toBe('skru på lyset');
    });

    it('reports missing credentials without a key', () => {
        const client = new MistralSttClient({ apiKey: '', model: '' });
        expect(client.isConfigured()).toBe(false);
        expect(client.hasCredentials()).toBe(false);
    });

    it('surfaces HTTP errors with detail', async () => {
        const client = new MistralSttClient({ apiKey: 'sk', model: 'voxtral-mini-2507' });
        fetchImpl = () => jsonResponse({ message: 'quota exceeded' }, 429);
        await expect(client.transcribe(pcm, 'en')).rejects.toThrow(/HTTP 429/);
    });
});

/** MistralTtsClient (Voxtral TTS) ------------------------------------------------ */

describe('MistralTtsClient', () => {
    const wav24k = pcmToWav(Buffer.alloc(24000 * 2), 24000, 1); // 1 s @24k
    const PAUL_NEUTRAL = 'c69964a6-ab8b-4f8a-9465-ec0925096ec8';
    const PAUL_HAPPY = '1024d823-a11e-43ee-bf3d-d440dccc0577';
    // Shape observed live from GET /v1/audio/voices on 2026-07-06.
    const voicesPage = {
        items: [
            { id: PAUL_HAPPY, name: 'Paul - Happy', slug: 'en_paul_happy', languages: ['en_us'] },
            { id: PAUL_NEUTRAL, name: 'Paul - Neutral', slug: 'en_paul_neutral', languages: ['en_us'] },
        ],
        total: 2, page: 1, page_size: 10, total_pages: 1,
    };

    it('synthesizes via /v1/audio/speech with a UUID voice, no voice-list lookup', async () => {
        const client = new MistralTtsClient({ apiKey: 'sk-test', model: '', voice: PAUL_NEUTRAL });
        fetchImpl = (url, init) => {
            expect(url).toBe('https://api.mistral.ai/v1/audio/speech');
            expect(init.headers.Authorization).toBe('Bearer sk-test');
            const body = JSON.parse(init.body);
            expect(body).toMatchObject({
                input: 'Hei på deg.',
                voice_id: PAUL_NEUTRAL, // API field is voice_id, a UUID from /v1/audio/voices
                response_format: 'wav',
                // the live server 422s without a model — the default is always sent
                model: 'voxtral-mini-tts-2603',
            });
            return binaryResponse(wav24k);
        };

        const { pcm, sampleRate } = await client.synthesize('Hei på deg.');
        expect(sampleRate).toBe(24000);
        expect(pcm.length).toBe(24000 * 2);
        expect(fetchCalls.length).toBe(1); // a UUID voice needs no /v1/audio/voices round-trip
    });

    it('pins the model when one is configured', async () => {
        const client = new MistralTtsClient({ apiKey: 'sk-test', model: 'voxtral-mini-tts-2604', voice: PAUL_NEUTRAL });
        fetchImpl = (url, init) => {
            expect(JSON.parse(init.body).model).toBe('voxtral-mini-tts-2604');
            return binaryResponse(wav24k);
        };
        await client.synthesize('test');
    });

    it('resolves a slug voice against the live voice list', async () => {
        const client = new MistralTtsClient({ apiKey: 'sk-slug-test', model: '', voice: 'en_paul_happy' });
        fetchImpl = (url, init) => {
            if (url.startsWith('https://api.mistral.ai/v1/audio/voices')) return jsonResponse(voicesPage);
            expect(JSON.parse(init.body).voice_id).toBe(PAUL_HAPPY);
            return binaryResponse(wav24k);
        };
        await client.synthesize('test');
        expect(fetchCalls.length).toBe(2);

        // The resolution is cached — the next synthesis skips the list call.
        await client.synthesize('igjen');
        expect(fetchCalls.length).toBe(3);
    });

    it('falls back to a neutral voice for names not in the library', async () => {
        // e.g. a leftover 'alloy'/'Kore' from a previous OpenAI/Gemini configuration
        const client = new MistralTtsClient({ apiKey: 'sk-fallback-test', model: '', voice: 'alloy' });
        fetchImpl = (url, init) => {
            if (url.startsWith('https://api.mistral.ai/v1/audio/voices')) return jsonResponse(voicesPage);
            expect(JSON.parse(init.body).voice_id).toBe(PAUL_NEUTRAL);
            return binaryResponse(wav24k);
        };
        await client.synthesize('test');

        // setVoice to a UUID passes straight through.
        client.setVoice(PAUL_HAPPY);
        fetchImpl = (url, init) => {
            expect(JSON.parse(init.body).voice_id).toBe(PAUL_HAPPY);
            return binaryResponse(wav24k);
        };
        await client.synthesize('encore');
    });

    it('lists voices across pages and maps them to dropdown options', async () => {
        const page = (items: any[], total: number) => ({ items, total, page: 1, page_size: items.length, total_pages: 2 });
        fetchImpl = (url) => {
            expect(url).toContain('https://api.mistral.ai/v1/audio/voices?limit=');
            return url.includes('offset=0')
                ? jsonResponse(page([{ id: PAUL_HAPPY, name: 'Paul - Happy', slug: 'en_paul_happy', languages: ['en_us'] }], 2))
                : jsonResponse(page([{ id: PAUL_NEUTRAL, name: 'Paul - Neutral', slug: 'en_paul_neutral', languages: ['en_us'] }], 2));
        };
        const voices = await listMistralTtsVoices('sk-paging-test');
        expect(voices.map((v) => v.id)).toEqual([PAUL_HAPPY, PAUL_NEUTRAL]);
        expect(mistralVoiceOptions(voices)).toEqual([
            { value: PAUL_HAPPY, name: 'Paul - Happy (EN-US)' },
            { value: PAUL_NEUTRAL, name: 'Paul - Neutral (EN-US)' },
        ]);

        // Cached per key: a second call makes no further requests.
        const calls = fetchCalls.length;
        await listMistralTtsVoices('sk-paging-test');
        expect(fetchCalls.length).toBe(calls);
    });
});

/** PiperClient ------------------------------------------------------------------ */

describe('PiperClient', () => {
    const wav = pcmToWav(Buffer.alloc(22050 * 2), 22050, 1); // 1 s of silence @22.05k

    it('synthesizes via /synthesize and returns PCM + sample rate', async () => {
        const client = new PiperClient({ host: 'tts.local', port: 5000 });
        fetchImpl = (url, init) => {
            expect(url).toBe('http://tts.local:5000/synthesize');
            expect(JSON.parse(init.body)).toEqual({ text: 'Hei på deg.' });
            return binaryResponse(wav);
        };

        const { pcm, sampleRate } = await client.synthesize('Hei på deg.');
        expect(sampleRate).toBe(22050);
        expect(pcm.length).toBe(22050 * 2);
    });

    it('falls back to POST / for older servers and caches the route', async () => {
        const client = new PiperClient({ host: 'tts.local', port: 5000 });
        fetchImpl = (url) => (url.endsWith('/synthesize') ? jsonResponse('nope', 404) : binaryResponse(wav));

        await client.synthesize('test');
        fetchCalls = [];
        await client.synthesize('again');
        expect(fetchCalls.length).toBe(1);
        expect(fetchCalls[0].url).toBe('http://tts.local:5000/');
    });

    it('sends a selected voice only when the server lists it, and caches the list', async () => {
        const client = new PiperClient({ host: 'tts.local', port: 5000, voice: 'no_NO-talesyntese-medium' });
        fetchImpl = (url, init) => {
            if (url.endsWith('/voices')) return jsonResponse({ 'no_NO-talesyntese-medium': {}, 'en_US-lessac-medium': {} });
            expect(JSON.parse(init!.body).voice).toBe('no_NO-talesyntese-medium');
            return binaryResponse(wav);
        };
        await client.synthesize('Hei.');

        // Voice list cached: the second synthesis fetches no /voices again.
        fetchCalls = [];
        await client.synthesize('Igjen.');
        expect(fetchCalls.map((c) => c.url)).toEqual(['http://tts.local:5000/synthesize']);
    });

    it('drops a voice the server does not have (stale cross-backend selected_voice)', async () => {
        const client = new PiperClient({ host: 'tts.local', port: 5000, voice: 'ash' });
        fetchImpl = (url, init) => {
            if (url.endsWith('/voices')) return jsonResponse({ 'en_US-lessac-medium': {} });
            expect(JSON.parse(init!.body)).toEqual({ text: 'hello' });
            return binaryResponse(wav);
        };
        await client.synthesize('hello');
    });

    it('disables voice selection when the server has no /voices endpoint', async () => {
        const client = new PiperClient({ host: 'tts.local', port: 5000 });
        client.setVoice('no_NO-talesyntese-medium');
        fetchImpl = (url, init) => {
            if (url.endsWith('/voices')) return jsonResponse('nope', 404);
            expect(JSON.parse(init!.body)).toEqual({ text: 'hei' });
            return binaryResponse(wav);
        };
        await client.synthesize('hei');
    });

    it('treats the server-default sentinel as no voice', async () => {
        const client = new PiperClient({ host: 'tts.local', port: 5000, voice: 'server-default' });
        fetchImpl = (url, init) => {
            expect(url.endsWith('/voices')).toBe(false);
            expect(JSON.parse(init!.body)).toEqual({ text: 'hi' });
            return binaryResponse(wav);
        };
        await client.synthesize('hi');
    });
});
