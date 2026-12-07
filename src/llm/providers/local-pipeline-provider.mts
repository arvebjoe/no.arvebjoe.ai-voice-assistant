import { EventEmitter } from "events";
import { TypedEmitter } from "tiny-typed-emitter";
import { createLogger, expectedError } from "../../helpers/logger.mjs";
import { ToolManager } from "../tool-manager.mjs";
import { IVoiceProvider, VoiceProviderEvents, VoiceProviderOptions } from "../voice-provider.mjs";
import { InstructionState } from "../instruction-state.mjs";
import { ReconnectPolicy } from "../reconnect-policy.mjs";
import { pcmToFlacBuffer } from "../../helpers/audio-encoders.mjs";
import { resamplePcm16Mono } from "../../helpers/wav.mjs";
import { settingsManager, GlobalSettings } from "../../settings/settings-manager.mjs";
import { isBlankOrHallucinatedTranscript } from "../transcript-hallucinations.mjs";
import { SimpleVad } from "./local/simple-vad.mjs";
import { RepeatFilter } from "./local/repeat-filter.mjs";
import { ISttClient, ISttStream } from "./local/stt-client.mjs";
import { ITtsClient } from "./local/tts-client.mjs";
import { WhisperClient, LocalSttConfig } from "./local/whisper-client.mjs";
import { ChatMessage, ILlmClient } from "./local/llm-client.mjs";
import { OllamaClient, LocalLlmConfig } from "./local/ollama-client.mjs";
import { MistralClient, MistralConfig } from "./local/mistral-client.mjs";
import { ClaudeClient, ClaudeConfig } from "./local/claude-client.mjs";
import { MistralSttClient } from "./local/mistral-stt-client.mjs";
import { MistralRealtimeSttClient } from "./local/mistral-realtime-stt-client.mjs";
import { MistralTtsClient, listMistralTtsVoices, mistralVoiceOptions } from "./local/mistral-tts-client.mjs";
import { PiperClient, LocalTtsConfig, listPiperVoices, PIPER_SERVER_DEFAULT_VOICE } from "./local/piper-client.mjs";
import { OpenAiLlmClient, OpenAiLlmConfig } from "./local/openai-llm-client.mjs";
import { OpenAiSttClient, OpenAiSttConfig } from "./local/openai-stt-client.mjs";
import { OpenAiTtsClient, OpenAiTtsConfig } from "./local/openai-tts-client.mjs";
import { OPENAI_TTS_VOICES } from "./local/openai-compat.mjs";
import { WyomingSttClient, WyomingSttConfig } from "./local/wyoming-stt-client.mjs";
import { WyomingTtsClient, WyomingTtsConfig } from "./local/wyoming-tts-client.mjs";
import { LmStudioClient, LmStudioConfig } from "./local/lmstudio-client.mjs";
import { NoneLlmClient, NoneTtsClient } from "./local/none-clients.mjs";

// The app-wide reply-audio contract: audio.delta emits PCM16 mono 24 kHz
// (see voice-provider.mts). Piper voices speak 16/22.05 kHz — resampled up.
const OUTPUT_SAMPLE_RATE = 24000;
// Quiet gap appended after each synthesized sentence so the device's
// PcmSegmenter (cuts on >=300 ms below -45 dBFS) can emit early segments.
const SENTENCE_PAD_MS = 350;
// A model that keeps calling tools forever gets cut off.
const MAX_TOOL_ROUNDS = 5;
// History kept between turns, in messages (user + assistant text only — tool
// chatter is dropped when a turn completes). 20 = the last ~10 exchanges.
// Keeps a long session from outgrowing a small local model's context window
// (see docs/cost-of-growth.md).
const MAX_HISTORY_MESSAGES = 20;
// Re-probe the three services while idle so availability stays truthful
// (there is no persistent socket whose close would tell us).
const HEALTH_INTERVAL_MS = 60_000;
// Rolling mic buffer kept while waiting for speech, so a streaming STT session
// opened at VAD speech-start also gets the audio from just before it (mirrors
// the VAD's own 300 ms pre-roll, with a little margin).
const STREAM_PREBUFFER_BYTES = Math.round(16000 * 0.4) * 2;

/** Default ports of the supported services. */
export const LOCAL_DEFAULT_PORTS = { stt: 9000, llm: 11434, tts: 5000, wyomingStt: 10300, wyomingTts: 10200, lmstudio: 1234 } as const;

/** Selectable backends per pipeline stage (settings: local_stt/llm/tts_provider). */
export type LocalSttProviderId = 'whisper' | 'wyoming' | 'mistral' | 'mistral-realtime' | 'openai';
export type LocalLlmProviderId = 'ollama' | 'lmstudio' | 'mistral' | 'claude' | 'openai' | 'none';
export type LocalTtsProviderId = 'piper' | 'wyoming' | 'mistral' | 'openai' | 'none';

type LocalConfigs = {
    sttProvider: LocalSttProviderId;
    whisper: LocalSttConfig;
    wyomingStt: WyomingSttConfig;
    llmProvider: LocalLlmProviderId;
    ollama: LocalLlmConfig;
    lmstudio: LmStudioConfig;
    mistral: MistralConfig;
    claude: ClaudeConfig;
    ttsProvider: LocalTtsProviderId;
    piper: LocalTtsConfig;
    wyomingTts: WyomingTtsConfig;
    mistralSttModel: string;
    mistralRealtimeSttModel: string;
    mistralTtsModel: string;
    openaiStt: OpenAiSttConfig;
    openaiLlm: OpenAiLlmConfig;
    openaiTts: Omit<OpenAiTtsConfig, 'voice'>;
};

/** Read the local-pipeline endpoint settings from the global settings store. */
function readLocalConfigs(): LocalConfigs {
    const g = <T,>(key: string, fallback: T): T => settingsManager.getGlobal<T>(key, fallback);
    const s = (key: string): string => String(g(key, '') ?? '').trim();
    // Backend selector: anything not in the stage's valid list (including
    // empty) falls back to the stage's LAN default.
    const stage = (key: string, valid: string[], fallback: string): string => {
        const v = s(key);
        return valid.includes(v) ? v : fallback;
    };
    return {
        sttProvider: stage('local_stt_provider', ['whisper', 'wyoming', 'mistral', 'mistral-realtime', 'openai'], 'whisper') as LocalSttProviderId,
        whisper: {
            host: s('local_stt_host'),
            port: Number(g('local_stt_port', LOCAL_DEFAULT_PORTS.stt)) || LOCAL_DEFAULT_PORTS.stt,
        },
        wyomingStt: {
            host: s('wyoming_stt_host'),
            port: Number(g('wyoming_stt_port', LOCAL_DEFAULT_PORTS.wyomingStt)) || LOCAL_DEFAULT_PORTS.wyomingStt,
        },
        llmProvider: stage('local_llm_provider', ['ollama', 'lmstudio', 'mistral', 'claude', 'openai', 'none'], 'ollama') as LocalLlmProviderId,
        ollama: {
            host: s('local_llm_host'),
            port: Number(g('local_llm_port', LOCAL_DEFAULT_PORTS.llm)) || LOCAL_DEFAULT_PORTS.llm,
            model: s('local_llm_model'),
            numCtx: Number(g('local_llm_num_ctx', 0)) || undefined, // unset -> client default
        },
        lmstudio: {
            host: s('lmstudio_host'),
            port: Number(g('lmstudio_port', LOCAL_DEFAULT_PORTS.lmstudio)) || LOCAL_DEFAULT_PORTS.lmstudio,
            model: s('lmstudio_model'),
        },
        mistral: {
            apiKey: s('mistral_api_key'),
            model: s('mistral_model'),
        },
        claude: {
            apiKey: s('claude_api_key'),
            model: s('claude_model'),
        },
        ttsProvider: stage('local_tts_provider', ['piper', 'wyoming', 'mistral', 'openai', 'none'], 'piper') as LocalTtsProviderId,
        piper: {
            host: s('local_tts_host'),
            port: Number(g('local_tts_port', LOCAL_DEFAULT_PORTS.tts)) || LOCAL_DEFAULT_PORTS.tts,
        },
        wyomingTts: {
            host: s('wyoming_tts_host'),
            port: Number(g('wyoming_tts_port', LOCAL_DEFAULT_PORTS.wyomingTts)) || LOCAL_DEFAULT_PORTS.wyomingTts,
        },
        mistralSttModel: s('mistral_stt_model'),
        mistralRealtimeSttModel: s('mistral_stt_realtime_model'),
        mistralTtsModel: s('mistral_tts_model'),
        // Generic OpenAI-compatible backends: each stage may point at a
        // different server (Groq STT + LM Studio LLM + OpenAI TTS, etc.).
        openaiStt: {
            baseUrl: s('openai_stt_url'), apiKey: s('openai_stt_key'), model: s('openai_stt_model'),
            prompt: s('openai_stt_prompt'), keywords: s('openai_stt_keywords'),
        },
        openaiLlm: { baseUrl: s('openai_llm_url'), apiKey: s('openai_llm_key'), model: s('openai_llm_model') },
        openaiTts: { baseUrl: s('openai_tts_url'), apiKey: s('openai_tts_key'), model: s('openai_tts_model'), voiceOverride: s('openai_tts_voice') },
    };
}

/** Build the STT stage for the selected backend. */
function buildSttClient(configs: LocalConfigs): ISttClient {
    switch (configs.sttProvider) {
        case 'wyoming': return new WyomingSttClient(configs.wyomingStt);
        case 'mistral': return new MistralSttClient({ apiKey: configs.mistral.apiKey, model: configs.mistralSttModel });
        case 'mistral-realtime': return new MistralRealtimeSttClient({ apiKey: configs.mistral.apiKey, model: configs.mistralRealtimeSttModel });
        case 'openai': return new OpenAiSttClient(configs.openaiStt);
        default: return new WhisperClient(configs.whisper);
    }
}

/** Build the LLM stage for the selected backend. */
function buildLlmClient(configs: LocalConfigs): ILlmClient {
    switch (configs.llmProvider) {
        case 'lmstudio': return new LmStudioClient(configs.lmstudio);
        case 'mistral': return new MistralClient(configs.mistral);
        case 'claude': return new ClaudeClient(configs.claude);
        case 'openai': return new OpenAiLlmClient(configs.openaiLlm);
        case 'none': return new NoneLlmClient();
        default: return new OllamaClient(configs.ollama);
    }
}

/** Build the TTS stage for the selected backend. */
function buildTtsClient(configs: LocalConfigs, voice: string): ITtsClient {
    switch (configs.ttsProvider) {
        case 'wyoming': return new WyomingTtsClient(configs.wyomingTts);
        case 'mistral': return new MistralTtsClient({ apiKey: configs.mistral.apiKey, model: configs.mistralTtsModel, voice });
        case 'openai': return new OpenAiTtsClient({ ...configs.openaiTts, voice });
        case 'none': return new NoneTtsClient();
        default: return new PiperClient({ ...configs.piper, voice });
    }
}

/**
 * The three pipeline stages plus a JSON snapshot of the settings they were
 * built from — `buildPipeline()`'s return, compared across settings changes so
 * only a real endpoint change triggers a rebuild/health re-probe.
 */
export type PipelineBuild = {
    stt: ISttClient;
    llm: ILlmClient;
    tts: ITtsClient;
    configJson: string;
};

/**
 * Streaming filter that removes <think>…</think> spans from LLM output.
 * Reasoning models on Ollama (qwen3, deepseek-r1, …) may emit their chain of
 * thought inline; speaking it aloud would be absurd. Stateful across deltas —
 * a tag can be torn across chunk boundaries, so a suspicious tail is held
 * back until the next delta decides.
 */
export class ThinkTagFilter {
    private inThink = false;
    private carry = '';

    feed(delta: string): string {
        let text = this.carry + delta;
        this.carry = '';
        let out = '';

        for (; ;) {
            if (this.inThink) {
                const end = text.indexOf('</think>');
                if (end < 0) {
                    // Everything is thought; keep a tail in case '</think>' is torn.
                    this.carry = text.slice(Math.max(0, text.length - 8));
                    return out;
                }
                text = text.slice(end + 8);
                this.inThink = false;
            }
            const start = text.indexOf('<think>');
            if (start < 0) {
                // Hold back a potentially-torn '<think>' prefix at the very end.
                const safe = this.safeLength(text);
                out += text.slice(0, safe);
                this.carry = text.slice(safe);
                return out;
            }
            out += text.slice(0, start);
            text = text.slice(start + 7);
            this.inThink = true;
        }
    }

    flush(): string {
        const rest = this.inThink ? '' : this.carry;
        this.carry = '';
        return rest;
    }

    /** Length of the prefix that cannot be the start of a torn '<think>' tag. */
    private safeLength(text: string): number {
        const max = Math.min(7, text.length);
        for (let n = max; n > 0; n--) {
            if (text.endsWith('<think>'.slice(0, n))) return text.length - n;
        }
        return text.length;
    }
}

/**
 * Split streamed LLM text into speakable sentences and synthesize them with
 * Piper one by one, in order, while the LLM is still generating — the poor
 * man's streaming TTS. Each clip is resampled to 24 kHz and followed by a
 * silence pad so the device's segmenter can cut and play it early.
 */
class SentenceSpeaker {
    private buffer = '';
    private chain: Promise<void> = Promise.resolve();
    private failed: Error | null = null;

    constructor(
        private synthesize: (sentence: string) => Promise<{ pcm: Buffer; sampleRate: number }>,
        private emitAudio: (pcm24k: Buffer) => void,
        private minChars = 24,
    ) { }

    feed(delta: string): void {
        this.buffer += delta;
        // Cut after sentence punctuation followed by whitespace, or a newline.
        for (; ;) {
            const m = this.buffer.match(/[.!?…]+[)"'»]?\s+|\n+/);
            if (!m || m.index === undefined) return;
            const cut = m.index + m[0].length;
            if (cut < this.minChars && this.buffer.length < 400) return; // avoid choppy "1." fragments
            const sentence = this.buffer.slice(0, cut);
            this.buffer = this.buffer.slice(cut);
            this.enqueue(sentence);
        }
    }

    /** Flush the tail and wait for every queued synthesis to finish. */
    async finish(): Promise<void> {
        this.enqueue(this.buffer);
        this.buffer = '';
        await this.chain;
        if (this.failed) throw this.failed;
    }

    private enqueue(raw: string): void {
        const text = this.cleanForSpeech(raw);
        if (!text) return;
        this.chain = this.chain.then(async () => {
            if (this.failed) return; // one failure poisons the turn; don't hammer the server
            try {
                const { pcm, sampleRate } = await this.synthesize(text);
                if (pcm.length === 0) return;
                const pcm24k = resamplePcm16Mono(pcm, sampleRate, OUTPUT_SAMPLE_RATE);
                const pad = Buffer.alloc(Math.round(OUTPUT_SAMPLE_RATE * SENTENCE_PAD_MS / 1000) * 2);
                this.emitAudio(Buffer.concat([pcm24k, pad]));
            } catch (err: any) {
                this.failed = err instanceof Error ? err : new Error(String(err));
            }
        });
    }

    /** Strip markdown decoration the model may emit despite the instructions. */
    private cleanForSpeech(text: string): string {
        return text
            .replace(/```[\s\S]*?```/g, ' ')
            .replace(/[*_`#]+/g, '')
            .replace(/\s+/g, ' ')
            .trim();
    }
}

/**
 * Local / self-hosted voice pipeline provider:
 *
 *   mic PCM 16 kHz -> SimpleVad -> Whisper (STT) -> Ollama (LLM + tools) -> Piper (TTS) -> 24 kHz PCM
 *
 * Unlike the cloud providers there is no persistent session — every stage is a
 * plain HTTP call to a LAN service, and end-of-speech detection (the cloud
 * providers' server VAD) runs here on-device. Conversation context is a local
 * message list, kept across turns until resetConversation().
 */
export class LocalPipelineProvider extends (EventEmitter as new () => TypedEmitter<VoiceProviderEvents>) implements IVoiceProvider {
    // The PE mic's native rate — no upsampling, and exactly what Whisper wants.
    readonly inputSampleRate = 16000;
    // No API key for the local stages. The setting never exists, so its value
    // is always undefined/'' and the device's key-change check stays inert.
    // (Annotated `string`, not the literal: subclasses override it with their
    // own key setting — see MistralRealtimeProvider.)
    readonly apiKeySettingKey: string = "local_api_key";

    /**
     * Voices depend on the selected TTS backend: Piper's voice is fixed
     * server-side (single placeholder entry), Voxtral's voice library lives on
     * Mistral's platform and is fetched live (needs the saved API key).
     * `ttsBackend` lets the settings page preview an unsaved dropdown choice;
     * omitted, the saved setting decides.
     */
    static async getAvailableVoices(ttsBackend?: string): Promise<{ value: string; name: string }[]> {
        const backend = ttsBackend ?? settingsManager.getGlobal<string>('local_tts_provider', 'piper');
        // TTS switched off: nothing speaks, so there is no voice to pick. The
        // dropdown must never be empty, so it gets one honest entry.
        if (backend === 'none') return [{ value: '', name: 'No voice — speech is turned off' }];
        if (backend === 'mistral') {
            const apiKey = (settingsManager.getGlobal<string>('mistral_api_key', '') || '').trim();
            if (apiKey) {
                try {
                    const options = mistralVoiceOptions(await listMistralTtsVoices(apiKey));
                    if (options.length) return options;
                } catch {
                    // fall through to the placeholder — the dropdown must never be empty
                }
            }
            // No key yet (or the list fetch failed): a single sentinel entry.
            // '' makes the TTS client pick a neutral voice from the live list.
            return [{ value: '', name: apiKey ? 'Default voice (voice list unavailable)' : 'Default voice (save the Mistral API key to list voices)' }];
        }
        // Standard OpenAI voices; custom servers (Kokoro etc.) use the
        // free-text voice override in the TTS section instead.
        if (backend === 'openai') return OPENAI_TTS_VOICES;
        // Piper: list the server's installed voices (piper1-gpl GET /voices).
        // Older servers without the endpoint keep the single default entry —
        // their voice is fixed by how the server was started.
        if (backend === 'piper') {
            const host = (settingsManager.getGlobal<string>('local_tts_host', '') || '').trim();
            const port = Number(settingsManager.getGlobal('local_tts_port', LOCAL_DEFAULT_PORTS.tts)) || LOCAL_DEFAULT_PORTS.tts;
            if (host) {
                try {
                    const voices = await listPiperVoices(host, port);
                    if (voices.length) {
                        return [
                            { value: PIPER_SERVER_DEFAULT_VOICE, name: 'Server default voice' },
                            ...voices.map((v) => ({ value: v, name: v })),
                        ];
                    }
                } catch {
                    // fall through to the placeholder — the dropdown must never be empty
                }
            }
        }
        return [{ value: PIPER_SERVER_DEFAULT_VOICE, name: "Piper server voice" }];
    }

    private homey: any;
    private toolManager: ToolManager;
    protected logger: ReturnType<typeof createLogger>;
    protected options: VoiceProviderOptions;
    private instructionState: InstructionState;
    private reconnect: ReconnectPolicy;

    private stt: ISttClient;
    private llm: ILlmClient;
    private tts: ITtsClient;
    private settingsUnsubscribe?: () => void;

    private connected = false;
    private manuallyClosing = false;
    private healthInterval: any = null;

    // Turn state: 'idle' (nothing happening) -> 'listening' (mic PCM feeding the
    // VAD) -> 'processing' (STT/LLM/TTS running; further mic frames are dropped).
    private phase: 'idle' | 'listening' | 'processing' = 'idle';
    private vad = new SimpleVad();
    // Live streaming-STT session (backends with createStream): opened at VAD
    // speech start, fed every mic chunk, finished at end-of-utterance. The
    // rolling pre-buffer holds the audio from just before speech was detected.
    private sttStream: ISttStream | null = null;
    private preBuffer: Buffer[] = [];
    private preBufferLen = 0;
    // Conversation context (user/assistant/tool messages, no system — that is
    // prepended fresh each round so instruction reloads apply immediately).
    // Backend-neutral (see llm-client.mts), so it survives an LLM backend switch.
    private messages: ChatMessage[] = [];
    private turnAbort: AbortController | null = null;
    // Snapshot of the endpoint settings the clients were last configured with,
    // so a settings save that touches something else doesn't re-probe health.
    private lastConfigJson = '';

    constructor(homey: any, toolManager: ToolManager, opts: VoiceProviderOptions) {
        super();
        this.homey = homey;
        this.toolManager = toolManager;
        this.options = { ...opts };
        this.logger = createLogger(this.loggerName(), true);
        this.instructionState = new InstructionState(this.logger);

        const built = this.buildPipeline();
        this.lastConfigJson = built.configJson;
        this.stt = built.stt;
        this.llm = built.llm;
        this.tts = built.tts;

        this.reconnect = new ReconnectPolicy(homey, {
            connect: () => this.start(),
            onScheduled: (attempt, delay) => this.emit("reconnecting", attempt, delay),
            onAttemptFailed: (attempt, error) => this.emit("reconnectFailed", attempt, error),
        }, this.logger);

        // Endpoint settings can change at any time from the settings page; the
        // clients pick the new targets up immediately and health is re-probed.
        // (Provider/voice/language changes are the device's job, not ours.)
        this.settingsUnsubscribe = settingsManager.onGlobals((globals) => this.onGlobalSettings(globals));

        void this.instructionState.reload(this.instructionParams());
    }

    /** Log-line prefix — subclasses hardwiring other stages use their own. */
    protected loggerName(): string {
        return "LOCAL";
    }

    /**
     * Read the stage settings and construct the three clients. The seam that
     * makes the pipeline's plumbing (VAD, turn loop, sentence TTS, health
     * checks) reusable by providers that hardwire different stages — the
     * Mistral provider overrides this to build its Voxtral/chat clients.
     */
    protected buildPipeline(): PipelineBuild {
        const configs = readLocalConfigs();
        return {
            stt: buildSttClient(configs),
            llm: buildLlmClient(configs),
            tts: buildTtsClient(configs, this.options.voice),
            configJson: JSON.stringify(configs),
        };
    }

    private instructionParams() {
        return {
            languageCode: this.options.languageCode,
            languageName: this.options.languageName,
            additionalInstructions: this.options.additionalInstructions,
            supportsTimers: this.options.supportsTimers,
            supportsShoppingList: this.options.supportsShoppingList,
            supportsMusic: this.options.supportsMusic,
            supportsJev: this.options.supportsJev,
            // Chat-LLM replies go verbatim to TTS/transcripts; markdown leaks
            // without this (observed live with Mistral 2026-07-19).
            plainTextOutput: true,
        };
    }

    private onGlobalSettings(_globals: GlobalSettings): void {
        const built = this.buildPipeline();
        if (built.configJson === this.lastConfigJson) return;
        this.lastConfigJson = built.configJson;
        // All three stages are rebuilt on change (any of them may switch
        // backend entirely); clients are stateless besides caches, so this is
        // cheap and avoids per-backend configure() plumbing.
        this.stt = built.stt;
        this.llm = built.llm;
        this.tts = built.tts;
        if (!this.manuallyClosing) {
            this.logger.info('Pipeline endpoint settings changed — re-checking service health');
            this.start().catch((err) => this.logger.error('Health re-check after settings change failed', err));
        }
    }

    // --- lifecycle -----------------------------------------------------------

    async start(): Promise<void> {
        this.manuallyClosing = false;
        this.reconnect.clearTimer();
        await this.instructionState.ensureLoaded(this.instructionParams());

        if (!this.stt.hasCredentials() || !this.llm.hasCredentials() || !this.tts.hasCredentials()) {
            // Only Mistral-backed stages can land here: key-driven, so the device's
            // "set API key in app settings" notification is the right message.
            this.logger.warn('A pipeline stage needs an API key — set the Mistral key in the app settings');
            this.setConnected(false);
            this.emit("missing_api_key");
            return; // no reconnect campaign: nothing changes until the settings do
        }
        if (!this.stt.isConfigured() || !this.llm.isConfigured() || !this.tts.isConfigured()) {
            this.logger.warn('Pipeline not configured — set the STT/LLM/TTS endpoints in the app settings');
            this.setConnected(false);
            return; // no reconnect campaign: nothing changes until the settings do
        }

        try {
            await Promise.all([
                this.stt.check(),
                // resolveModel is Ollama's auto-pick; other backends don't have it.
                this.llm.check().then(() => (this.llm as any).resolveModel?.()),
                this.tts.check(),
            ]);
            const wasReconnect = this.reconnect.attemptCount > 0;
            this.reconnect.reset();
            this.setConnected(true);
            this.emit("open");
            this.emit("Healthy");
            if (wasReconnect) this.emit("reconnected");
            this.logger.info(`Pipeline healthy (${this.stt.describe()}, ${this.llm.describe()}, ${this.tts.describe()})`);
        } catch (e: any) {
            const err = e instanceof Error ? e : new Error(String(e?.message ?? e));
            // While a LAN box is off, the reconnect campaign re-probes every few
            // seconds and each failure used to be reported TWICE (this error +
            // the device's "Realtime agent error" handler, both captureException).
            // Report the first failure of a campaign loudly; retries are expected
            // and log as warnings without re-emitting "error".
            if (this.reconnect.attemptCount === 0) {
                this.logger.error('Pipeline health check failed', err);
                this.emit("error", err);
            } else {
                this.logger.warn(`Pipeline health check failed (retry ${this.reconnect.attemptCount}): ${err.message}`);
            }
            this.setConnected(false);
            this.emit("Unhealthy");
            if (!this.manuallyClosing) this.reconnect.schedule();
        }
    }

    close(code = 1000, reason = "client-close"): void {
        this.manuallyClosing = true;
        this.reconnect.reset();
        this.turnAbort?.abort();
        this.turnAbort = null;
        this.abortSttStream();
        this.phase = 'idle';
        this.setConnected(false);
        this.emit("close", code, reason);
    }

    /** Full teardown for a runtime provider switch / device deletion. */
    destroy(): void {
        this.close();
        this.settingsUnsubscribe?.();
        this.settingsUnsubscribe = undefined;
    }

    async restart(): Promise<void> {
        this.close();
        await new Promise((resolve) => this.homey.setTimeout(resolve, 100));
        this.manuallyClosing = false;
        await this.start();
    }

    isConnected(): boolean {
        return this.connected;
    }

    /**
     * True unless a selected backend needs an API key and none is set (any
     * Mistral-backed stage). The LAN stages are keyless, so this drives the
     * device's missing-key vs not-connected error sound correctly.
     */
    hasApiKey(): boolean {
        return this.stt.hasCredentials() && this.llm.hasCredentials() && this.tts.hasCredentials();
    }

    private setConnected(value: boolean): void {
        this.connected = value;
        if (value) {
            if (!this.healthInterval) {
                this.healthInterval = this.homey.setInterval(() => void this.idleHealthCheck(), HEALTH_INTERVAL_MS);
            }
        } else if (this.healthInterval) {
            this.homey.clearInterval(this.healthInterval);
            this.healthInterval = null;
        }
    }

    /** Periodic idle probe: a stopped Ollama/Whisper/Piper flips us unavailable. */
    private async idleHealthCheck(): Promise<void> {
        if (!this.connected || this.phase !== 'idle') return;
        try {
            await Promise.all([this.stt.check(), this.llm.check(), this.tts.check()]);
        } catch (e: any) {
            this.logger.error('A pipeline service went away', e);
            this.setConnected(false);
            this.emit("Unhealthy");
            if (!this.manuallyClosing) this.reconnect.schedule();
        }
    }

    // --- audio in / conversation ---------------------------------------------

    sendAudioChunk(pcm16Mono16k: Buffer): void {
        if (!this.connected || pcm16Mono16k.length === 0) return;
        if (this.phase === 'processing') return; // turn already closed; drop stragglers

        if (this.phase === 'idle') {
            this.phase = 'listening';
            this.vad.reset();
            this.abortSttStream(); // paranoia: a stale session must not leak into this turn
            this.preBuffer = [];
            this.preBufferLen = 0;
        }

        try {
            if (this.sttStream) {
                // Streaming session open: the backend transcribes as we speak.
                this.sttStream.append(pcm16Mono16k);
            } else {
                // Waiting for speech: keep a short rolling window so a session
                // opened at speech start doesn't miss the first syllable.
                this.preBuffer.push(pcm16Mono16k);
                this.preBufferLen += pcm16Mono16k.length;
                while (this.preBufferLen > STREAM_PREBUFFER_BYTES && this.preBuffer.length > 1) {
                    this.preBufferLen -= this.preBuffer[0].length;
                    this.preBuffer.shift();
                }
            }

            const result = this.vad.feed(pcm16Mono16k);
            if (result.speechStart) {
                this.emit("speech", "local");
                this.openSttStream();
            }
            if (result.utterance) {
                this.phase = 'processing';
                const st = this.vad.stats();
                const ms = Math.round(result.utterance.length / 2 / 16);
                if (result.reason === 'timeout') {
                    // Quiet speech: it crossed the threshold but never for
                    // minSpeechMs, so the no-speech timer ran out. Transcribe
                    // anyway — STT is the judge, not the energy gate.
                    this.logger.warn(`VAD: no end-of-speech before the ${ms}ms timeout — transcribing what was heard anyway ` +
                        `(threshold=${st.threshold.toFixed(0)}, peak RMS=${st.peakRms.toFixed(0)}, frames above=${st.speechFrames})`);
                } else {
                    this.logger.info(`VAD: utterance closed (${result.reason}, ${ms}ms, threshold=${st.threshold.toFixed(0)}, peak RMS=${st.peakRms.toFixed(0)})`);
                }
                this.emit("silence", "local");
                void this.runAudioTurn(result.utterance, this.takeSttStream());
            } else if (result.timeout) {
                const st = this.vad.stats();
                // Nothing ever crossed the threshold. Say so with the numbers,
                // so a log dump can tell "quiet room" from "mic too quiet".
                this.logger.warn(`VAD: no speech detected before the timeout ` +
                    `(threshold=${st.threshold.toFixed(0)}, noise floor=${st.noiseFloor.toFixed(0)}, peak RMS=${st.peakRms.toFixed(0)})`);
                this.abortSttStream();
                this.phase = 'idle';
                this.emit("silence", "local");
                this.emit("transcript.done", "");
            }
        } catch (e) {
            // Contract: sendAudioChunk must never throw into the ESP chunk handler.
            this.logger.error('sendAudioChunk failed', e);
        }
    }

    resetConversation(): void {
        this.messages = [];
    }

    /**
     * Open a live STT session at VAD speech start when the backend supports it
     * (ISttClient.createStream), seeded with the pre-speech rolling buffer.
     * Batch-only backends leave sttStream null and transcribe after the fact.
     */
    private openSttStream(): void {
        if (this.sttStream || !this.stt.createStream) return;
        try {
            const stream = this.stt.createStream(
                this.options.languageCode,
                (delta) => this.emit("input_transcript.delta", delta),
            );
            for (const pcm of this.preBuffer) stream.append(pcm);
            this.preBuffer = [];
            this.preBufferLen = 0;
            this.sttStream = stream;
        } catch (e) {
            // A failed open is not fatal: the turn falls back to batch STT.
            this.logger.error('Failed to open streaming STT session — falling back to batch', e);
        }
    }

    /** Hand the current streaming session to the turn and detach it. */
    private takeSttStream(): ISttStream | null {
        const stream = this.sttStream;
        this.sttStream = null;
        return stream;
    }

    private abortSttStream(): void {
        try {
            this.sttStream?.abort();
        } catch { /* already dead */ }
        this.sttStream = null;
    }

    /** One spoken turn: STT the utterance, then answer it with audio. */
    private async runAudioTurn(utterance: Buffer, stream: ISttStream | null): Promise<void> {
        try {
            const started = Date.now();
            let raw: string;
            if (stream) {
                try {
                    // The session heard the utterance live — just flush it.
                    raw = await stream.finish();
                } catch (e) {
                    // The VAD kept the full clip, so a dropped socket only
                    // costs one batch round-trip, not the turn.
                    this.logger.error('Streaming STT failed — retrying the utterance as a batch', e);
                    raw = await this.stt.transcribe(utterance, this.options.languageCode);
                }
            } else {
                raw = await this.stt.transcribe(utterance, this.options.languageCode);
            }
            const transcript = isBlankOrHallucinatedTranscript(raw) ? '' : raw.trim();
            this.logger.info(`STT ${(Date.now() - started)}ms: "${transcript}"`);
            // Streaming sessions already emitted their partials via onDelta.
            if (transcript && !stream) this.emit("input_transcript.delta", transcript);
            this.emit("transcript.done", transcript);

            if (!transcript) {
                this.phase = 'idle';
                return; // the device decides: retry, end session, …
            }

            await this.respond(transcript, 'audio');
        } catch (e: any) {
            this.logger.error('Local turn failed', e);
            this.emit("error", e instanceof Error ? e : new Error(String(e?.message ?? e)));
        } finally {
            this.phase = 'idle';
        }
    }

    /**
     * The LLM round-trip shared by every input path: append the user message,
     * loop Ollama tool calls through the ToolManager, stream the reply out as
     * transcript/text deltas — and, in audio mode, speak it sentence-by-sentence
     * through Piper while it streams.
     */
    private async respond(userText: string, mode: 'audio' | 'text'): Promise<void> {
        // LLM stage switched off ("None"): the transcript IS the product. It has
        // already gone out on transcript.done — which is what fires the device's
        // "Heard something" trigger card — so end the turn here without loading
        // instructions, building tool definitions or touching the history. The
        // device closes the run on the empty response; a Flow takes it from here
        // and can speak an answer back through the "Say" card.
        if (this.llm.noOp) {
            this.logger.info(`No LLM backend — transcript handed to Flows: "${userText}"`);
            if (mode === 'audio') {
                this.emit("audio.done");
                this.emit("response.done");
            } else {
                this.emit("text.done", { text: '', type: "local.text.done" });
            }
            return;
        }

        await this.instructionState.ensureLoaded(this.instructionParams());

        const abort = new AbortController();
        this.turnAbort = abort;

        // Neutral tool defs — each ILlmClient wraps them in its own wire format.
        const tools = this.toolManager.getToolDefinitions().map((d: any) => ({
            name: d.name, description: d.description, parameters: d.parameters,
        }));

        const speaker = mode === 'audio'
            ? new SentenceSpeaker(
                (sentence) => this.tts.synthesize(sentence, abort.signal),
                (pcm24k) => this.emit("audio.delta", pcm24k),
            )
            : null;

        const thinkFilter = new ThinkTagFilter();
        // A lead-in spoken alongside a tool call is often repeated verbatim in
        // the round after the tool result; say it once (see RepeatFilter).
        const repeatFilter = new RepeatFilter();
        let fullReply = '';
        const onDelta = (rawDelta: string) => {
            const unthought = thinkFilter.feed(rawDelta);
            if (!unthought) return;
            const delta = repeatFilter.feed(unthought);
            if (!delta) return;
            fullReply += delta;
            this.emit(mode === 'audio' ? "transcript.delta" : "text.delta", delta);
            speaker?.feed(delta);
        };

        // Deliberately no "[Local time: …]" context here: tried and measured
        // 2026-12-05 on qwen3:30b-a3b-instruct — wherever the time went (before or
        // after the question, an extra system message, a synthetic get_local_time
        // result) the model started answering actions without calling their
        // tools ("Timer ingesteld" with no set_timer, a door state with no
        // lookup). The time stays a get_local_time call.
        this.messages.push({ role: 'user', content: userText });

        try {
            for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
                const system: ChatMessage = { role: 'system', content: this.instructionState.text };
                repeatFilter.beginRound();
                const { content, toolCalls } = await this.llm.chat(
                    [system, ...this.messages],
                    tools,
                    onDelta,
                    abort.signal,
                );
                repeatFilter.endRound();

                if (!toolCalls.length || round === MAX_TOOL_ROUNDS) {
                    this.messages.push({ role: 'assistant', content });
                    break;
                }

                this.messages.push({ role: 'assistant', content, toolCalls });
                // When EVERY call in the round settles the turn (finalReply), say
                // that text and stop: no further LLM round just to phrase it.
                const finals: string[] = [];
                for (const call of toolCalls) {
                    this.emit("tool.called", { callId: call.id, name: call.name, args: call.args });
                    const { output, finalReply } = await this.toolManager.execute(call.name, call.args);
                    if (finalReply !== undefined) finals.push(finalReply);
                    this.emit("tool.completed", { callId: call.id, name: call.name, result: output });
                    this.messages.push({
                        role: 'tool',
                        toolCallId: call.id,
                        toolName: call.name,
                        content: typeof output === 'string' ? output : JSON.stringify(output ?? {}),
                    });
                }
                if (finals.length === toolCalls.length) {
                    const text = finals.filter(Boolean).join(' ');
                    // Through the same filters as model text: a lead-in the model
                    // already spoke alongside the call is not said twice.
                    repeatFilter.beginRound();
                    if (text) onDelta(text);
                    repeatFilter.endRound();
                    this.messages.push({ role: 'assistant', content: text });
                    break;
                }
            }

            const tail = thinkFilter.flush();
            if (tail) {
                fullReply += tail;
                this.emit(mode === 'audio' ? "transcript.delta" : "text.delta", tail);
                speaker?.feed(tail);
            }

            if (speaker) {
                await speaker.finish(); // every sentence synthesized and emitted, in order
                this.emit("audio.done");
                this.emit("response.done");
            } else {
                this.emit("text.done", { text: fullReply, type: "local.text.done" });
            }
        } finally {
            if (this.turnAbort === abort) this.turnAbort = null;
            this.compactHistory();
        }
    }

    /**
     * Prune the conversation once a turn is over: tool calls and tool results
     * only matter while the turn that made them is running — afterwards the
     * user/assistant text carries the conversation, and device listings from
     * get_devices etc. are the bulk of history growth. Then cap what remains
     * so an all-day session can't crowd a small model's context window.
     */
    private compactHistory(): void {
        const compacted: ChatMessage[] = [];
        for (const m of this.messages) {
            if (m.role === 'tool') continue;
            if (m.role === 'assistant') {
                if (!m.content) continue; // pure tool-call step, nothing said
                compacted.push({ role: 'assistant', content: m.content });
            } else {
                compacted.push(m);
            }
        }
        this.messages = compacted.slice(-MAX_HISTORY_MESSAGES);
    }

    // --- text in / out ---------------------------------------------------------

    /** Text in -> spoken reply out (flow card "ask with audio reply"). */
    sendTextForAudioResponse(text: string): void {
        if (!this.connected) return;
        this.phase = 'processing';
        void this.respond(text, 'audio')
            .catch((e) => {
                this.logger.error('sendTextForAudioResponse failed', e);
                this.emit("error", e instanceof Error ? e : new Error(String(e)));
            })
            .finally(() => { this.phase = 'idle'; });
    }

    /** Text in -> text out (flow card "ask with text reply", emulator `ask`). */
    sendTextForTextResponse(question: string): void {
        void this.respond(question, 'text')
            .catch((e: any) => {
                this.logger.error('sendTextForTextResponse failed', e);
                // Match the Gemini provider: resolve the waiting device promise
                // with an error text instead of leaving it to time out.
                this.emit("text.done", { text: `Error: ${e?.message ?? e}` });
            });
    }

    /** Direct TTS -> FLAC (the seam's contract for speakText). */
    async textToSpeech(text: string): Promise<Buffer> {
        // Fail loudly rather than serving a silent file: with the TTS stage off
        // there is nothing that can speak, and the "Say" flow card surfaces this
        // message to the user in the Flow editor. expectedError() keeps it out
        // of Sentry — the user chose this setting, it is not an app fault.
        if (this.tts.noOp) {
            throw expectedError("TTS backend is set to 'None' — this device cannot speak. Choose a TTS backend in the app settings.");
        }
        const { pcm, sampleRate } = await this.tts.synthesize(text);
        const pcm24k = resamplePcm16Mono(pcm, sampleRate, OUTPUT_SAMPLE_RATE);
        return pcmToFlacBuffer(pcm24k, { sampleRate: OUTPUT_SAMPLE_RATE, channels: 1, bitsPerSample: 16 });
    }

    // --- on-the-fly settings updates -------------------------------------------

    updateApiKey(_newApiKey: string): void {
        // No API key in the local pipeline.
    }

    updateVoice(newVoice: string): void {
        this.options.voice = newVoice;
        // Every backend with per-request voices (Piper /synthesize, Voxtral,
        // OpenAI-compatible) picks the new voice up here; the others no-op.
        this.tts.setVoice?.(newVoice);
    }

    async updateLanguage(newLanguageCode: string, newLanguageName: string): Promise<void> {
        this.options.languageCode = newLanguageCode;
        this.options.languageName = newLanguageName;
        await this.instructionState.reload(this.instructionParams());
    }

    async updateAdditionalInstructions(newAdditionalInstructions: string | null): Promise<void> {
        this.options.additionalInstructions = newAdditionalInstructions;
        await this.instructionState.reload(this.instructionParams());
    }

    async updateZone(newDeviceZone: string): Promise<void> {
        this.options.deviceZone = newDeviceZone;
        this.toolManager.setStandardZone(newDeviceZone);
        await this.instructionState.reload(this.instructionParams());
    }

    async updateTimerSupport(supportsTimers: boolean): Promise<void> {
        if (this.options.supportsTimers === supportsTimers) return;
        this.options.supportsTimers = supportsTimers;
        await this.instructionState.reload(this.instructionParams());
    }

    async updateShoppingListSupport(supportsShoppingList: boolean): Promise<void> {
        if (this.options.supportsShoppingList === supportsShoppingList) return;
        this.options.supportsShoppingList = supportsShoppingList;
        await this.instructionState.reload(this.instructionParams());
    }

    async updateMusicSupport(supportsMusic: boolean): Promise<void> {
        if (this.options.supportsMusic === supportsMusic) return;
        this.options.supportsMusic = supportsMusic;
        await this.instructionState.reload(this.instructionParams());
    }

    async updateJevSupport(supportsJev: boolean): Promise<void> {
        if (this.options.supportsJev === supportsJev) return;
        this.options.supportsJev = supportsJev;
        await this.instructionState.reload(this.instructionParams());
    }
}
