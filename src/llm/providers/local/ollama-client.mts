import { createLogger } from '../../../helpers/logger.mjs';
import { ChatMessage, ChatToolCall, ILlmClient, LlmChatResult, LlmToolDef, generateToolCallId } from './llm-client.mjs';

/**
 * ILlmClient for a local Ollama instance (desktop app or docker, port 11434).
 *
 * Uses the native /api/chat endpoint with streaming NDJSON and function-call
 * tools. When no model is configured the first locally installed model
 * (GET /api/tags) is used, so "install Ollama, pull one model" just works.
 *
 * Wire mapping (neutral seam -> Ollama): assistant tool calls carry arguments
 * as objects and no ids (ids are generated locally so the provider's history
 * stays keyed); tool results go back as { role:'tool', tool_name, content }.
 */

export interface LocalLlmConfig {
    host: string;
    port: number;
    /** Model name (e.g. 'qwen3:8b'). Empty = auto-pick the first installed model. */
    model: string;
    /** Context window (num_ctx) requested per chat. Unset = DEFAULT_NUM_CTX. */
    numCtx?: number;
}

const CHAT_TIMEOUT_MS = 120_000; // first token can wait on a cold model load
const PROBE_TIMEOUT_MS = 3_000;

// Ollama's own default num_ctx (4096, older versions 2048) is smaller than the
// system prompt + tool definitions with every feature enabled (~5k tokens), and
// Ollama silently truncates the oldest part of an oversized prompt — i.e. the
// instructions. Always ask for a window that fits (docs/cost-of-growth.md).
export const DEFAULT_NUM_CTX = 8192;

/**
 * Hard cap on tokens generated per chat round (num_predict). Ollama's own
 * default is unlimited, and a small model stuck in a repetition loop then
 * writes until CHAT_TIMEOUT_MS — qwen3:4b did exactly that on tool calls
 * (2026-12-05). 400 tokens is far more than any spoken reply or tool call
 * needs (~2 minutes of speech), while a runaway round is cut off in under
 * a minute at local-iGPU speeds.
 */
export const MAX_PREDICT_TOKENS = 400;

export class OllamaClient implements ILlmClient {
    private config: LocalLlmConfig;
    private resolvedModel: string | null = null;
    private logger = createLogger('OLLAMA', true);

    constructor(config: LocalLlmConfig) {
        this.config = { ...config };
    }

    configure(config: LocalLlmConfig): void {
        if (config.host !== this.config.host || config.port !== this.config.port || config.model !== this.config.model) {
            this.resolvedModel = null;
        }
        this.config = { ...config };
    }

    get baseUrl(): string {
        return `http://${this.config.host}:${this.config.port}`;
    }

    describe(): string {
        return `ollama=${this.baseUrl}`;
    }

    isConfigured(): boolean {
        return !!this.config.host && !!this.config.port;
    }

    /** Ollama needs no credentials. */
    hasCredentials(): boolean {
        return true;
    }

    /** Health probe: the server answers /api/version when it's up. */
    async check(): Promise<void> {
        const res = await fetch(`${this.baseUrl}/api/version`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`Ollama /api/version returned HTTP ${res.status}`);
    }

    /** The configured model, or the first installed one (cached once resolved). */
    async resolveModel(): Promise<string> {
        if (this.config.model) return this.config.model;
        if (this.resolvedModel) return this.resolvedModel;

        const res = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`Ollama /api/tags returned HTTP ${res.status}`);
        const data: any = await res.json();
        const name = data?.models?.[0]?.name;
        if (!name) {
            throw new Error('Ollama has no models installed — pull one (e.g. `ollama pull qwen3`) or set a model name in the app settings');
        }
        this.logger.info(`No model configured — using first installed Ollama model '${name}'`);
        this.resolvedModel = name;
        return name;
    }

    /** Neutral seam message -> Ollama /api/chat wire format. */
    private toWire(m: ChatMessage): any {
        switch (m.role) {
            case 'assistant':
                return m.toolCalls?.length
                    ? { role: 'assistant', content: m.content, tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.args } })) }
                    : { role: 'assistant', content: m.content };
            case 'tool':
                return { role: 'tool', tool_name: m.toolName, content: m.content };
            default:
                return { role: m.role, content: m.content };
        }
    }

    async chat(
        messages: ChatMessage[],
        tools: LlmToolDef[],
        onDelta?: (delta: string) => void,
        signal?: AbortSignal,
    ): Promise<LlmChatResult> {
        const model = await this.resolveModel();
        const numCtx = this.config.numCtx && this.config.numCtx > 0 ? this.config.numCtx : DEFAULT_NUM_CTX;
        // think: false — a spoken reply can't afford a reasoning phase first.
        // Thinking models (qwen3, deepseek-r1, ...) otherwise spend seconds on
        // hidden tokens before the first word (ThinkTagFilter would only hide
        // them, not save the time); models without thinking ignore it, and so
        // do Ollama versions that predate the field. Measured 2026-12-05 on
        // qwen3:8b: same speed as qwen2.5:7b with clearly better tool calls.
        const body: any = {
            model, messages: messages.map((m) => this.toWire(m)), stream: true, think: false, options: { num_ctx: numCtx, num_predict: MAX_PREDICT_TOKENS },
        };
        if (tools.length) {
            body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
        }

        const timeout = AbortSignal.timeout(CHAT_TIMEOUT_MS);
        const res = await fetch(`${this.baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (!res.ok || !res.body) {
            const detail = await res.text().catch(() => '');
            throw new Error(`Ollama /api/chat returned HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
        }

        let content = '';
        const toolCalls: ChatToolCall[] = [];
        let lineBuf = '';
        const decoder = new TextDecoder();

        const handleLine = (line: string) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            let msg: any;
            try {
                msg = JSON.parse(trimmed);
            } catch {
                return; // tolerate a torn line at stream end
            }
            if (msg?.error) throw new Error(`Ollama error: ${msg.error}`);
            const delta: string = msg?.message?.content ?? '';
            if (delta) {
                content += delta;
                onDelta?.(delta);
            }
            const calls = msg?.message?.tool_calls;
            if (Array.isArray(calls)) {
                for (const c of calls) {
                    if (c?.function?.name) {
                        toolCalls.push({
                            id: generateToolCallId(), // Ollama sends none
                            name: c.function.name,
                            args: c.function.arguments ?? {},
                        });
                    }
                }
            }
        };

        for await (const chunk of res.body as any) {
            lineBuf += decoder.decode(chunk, { stream: true });
            let nl: number;
            while ((nl = lineBuf.indexOf('\n')) >= 0) {
                handleLine(lineBuf.slice(0, nl));
                lineBuf = lineBuf.slice(nl + 1);
            }
        }
        handleLine(lineBuf);

        return { content, toolCalls };
    }
}
