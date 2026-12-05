import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { LocalPipelineProvider, ThinkTagFilter } from '../src/llm/providers/local-pipeline-provider.mjs';
import { MistralClient } from '../src/llm/providers/local/mistral-client.mjs';
import { OllamaClient } from '../src/llm/providers/local/ollama-client.mjs';
import { MistralSttClient } from '../src/llm/providers/local/mistral-stt-client.mjs';
import { MistralTtsClient } from '../src/llm/providers/local/mistral-tts-client.mjs';
import { WhisperClient } from '../src/llm/providers/local/whisper-client.mjs';
import { PiperClient } from '../src/llm/providers/local/piper-client.mjs';
import { OpenAiLlmClient } from '../src/llm/providers/local/openai-llm-client.mjs';
import { OpenAiSttClient } from '../src/llm/providers/local/openai-stt-client.mjs';
import { OpenAiTtsClient } from '../src/llm/providers/local/openai-tts-client.mjs';
import { WyomingSttClient } from '../src/llm/providers/local/wyoming-stt-client.mjs';
import { WyomingTtsClient } from '../src/llm/providers/local/wyoming-tts-client.mjs';
import { LmStudioClient } from '../src/llm/providers/local/lmstudio-client.mjs';
import { settingsManager } from '../src/settings/settings-manager.mjs';
import { isExpectedError } from '../src/helpers/logger.mjs';
import { MockHomey } from './mocks/mock-homey.mjs';
import { fakeToolManager } from './mocks/mock-tool-manager.mjs';

const RATE = 16000;

function silence(ms: number): Buffer {
    return Buffer.alloc(Math.round(RATE * ms / 1000) * 2);
}

function speech(ms: number, amplitude = 8000): Buffer {
    const samples = Math.round(RATE * ms / 1000);
    const buf = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) {
        buf.writeInt16LE(Math.round(amplitude * Math.sin(2 * Math.PI * 300 * i / RATE)), i * 2);
    }
    return buf;
}

function feedAll(provider: LocalPipelineProvider, pcm: Buffer) {
    const chunk = 1024;
    for (let off = 0; off < pcm.length; off += chunk) {
        provider.sendAudioChunk(pcm.subarray(off, Math.min(off + chunk, pcm.length)));
    }
}

function once(provider: LocalPipelineProvider, event: string, timeoutMs = 3000): Promise<any> {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
        (provider as any).once(event, (...args: any[]) => {
            clearTimeout(t);
            resolve(args);
        });
    });
}

const baseOpts = {
    apiKey: '',
    voice: 'server-default',
    languageCode: 'en',
    languageName: 'English',
    additionalInstructions: '',
    deviceZone: 'Office',
    supportsTimers: false,
};

let provider: LocalPipelineProvider;
let homey: MockHomey;
let llmChat: ReturnType<typeof vi.fn>;
let sttTranscribe: ReturnType<typeof vi.fn>;
let ttsSynthesize: ReturnType<typeof vi.fn>;

const toolManager = fakeToolManager(
    { get_time: (_args: any) => ({ ok: true, now: '12:00' }) },
    [{ name: 'get_time', description: 'time', parameters: { type: 'object', properties: {} } }],
);

/**
 * Subscriber emits are debounced in SettingsManager (code_review_2 H1), so a
 * setMockSetting burst only reaches the provider after a flush.
 */
const applySettings = () => settingsManager.flushGlobalsEmit();

/** Build a provider whose three HTTP clients are stubbed out. */
async function makeProvider(): Promise<LocalPipelineProvider> {
    settingsManager.reset();
    homey = new MockHomey();
    homey.setMockSetting('local_stt_host', '10.0.0.2');
    homey.setMockSetting('local_llm_host', '10.0.0.2');
    homey.setMockSetting('local_llm_model', 'qwen3');
    homey.setMockSetting('local_tts_host', '10.0.0.2');
    settingsManager.init(homey as any);

    provider = new LocalPipelineProvider(homey as any, toolManager as any, { ...baseOpts });

    sttTranscribe = vi.fn(async () => 'turn on the light');
    llmChat = vi.fn(async (_msgs: any[], _tools: any[], onDelta?: (d: string) => void) => {
        onDelta?.('Sure. ');
        onDelta?.('Light is on.');
        return { content: 'Sure. Light is on.', toolCalls: [] };
    });
    // 100 ms of quiet PCM at Piper's typical 22.05 kHz
    ttsSynthesize = vi.fn(async () => ({ pcm: Buffer.alloc(2205 * 2), sampleRate: 22050 }));

    const stub = { configure: () => { }, isConfigured: () => true, hasCredentials: () => true, describe: () => 'stub', check: async () => { } };
    (provider as any).stt = { ...stub, transcribe: sttTranscribe };
    (provider as any).llm = { ...stub, resolveModel: async () => 'qwen3', chat: llmChat };
    (provider as any).tts = { ...stub, synthesize: ttsSynthesize };
    // A settings-driven config change would rebuild this.llm and wipe the stubs;
    // pin the stubbed clients for the duration of the test.
    (provider as any).onGlobalSettings = () => { };

    await provider.start();
    return provider;
}

describe('LocalPipelineProvider', () => {
    beforeEach(async () => {
        await makeProvider();
    });

    afterEach(() => {
        try { (provider as any)?.destroy?.(); } catch { /* ignore */ }
    });

    it('reports connected/healthy after start() and needs no API key', () => {
        expect(provider.isConnected()).toBe(true);
        expect(provider.hasApiKey()).toBe(true);
        expect(provider.inputSampleRate).toBe(16000);
    });

    it('runs a full spoken turn: VAD -> STT -> LLM -> TTS with the seam event order', async () => {
        const events: string[] = [];
        for (const e of ['speech', 'silence', 'transcript.done', 'transcript.delta', 'audio.delta', 'audio.done', 'response.done']) {
            (provider as any).on(e, () => events.push(e));
        }
        const transcriptDone = once(provider, 'transcript.done');
        const responseDone = once(provider, 'response.done');

        feedAll(provider, silence(200));
        feedAll(provider, speech(600));
        feedAll(provider, silence(900));

        const [transcript] = await transcriptDone;
        expect(transcript).toBe('turn on the light');
        await responseDone;

        // STT got the utterance, the LLM got the transcript as the user message.
        expect(sttTranscribe).toHaveBeenCalledTimes(1);
        const messages = llmChat.mock.calls[0][0];
        expect(messages[0].role).toBe('system');
        expect(messages[0].content.length).toBeGreaterThan(0);
        expect(messages[messages.length - 1]).toMatchObject({ role: 'user', content: 'turn on the light' });

        // Piper spoke the reply (sentence-split can make 1..2 clips).
        expect(ttsSynthesize).toHaveBeenCalled();

        // Ordering: speech before silence, silence before transcript.done,
        // transcript.done before the reply stream, response.done last.
        expect(events.indexOf('speech')).toBeLessThan(events.indexOf('silence'));
        expect(events.indexOf('silence')).toBeLessThan(events.indexOf('transcript.done'));
        expect(events.indexOf('transcript.done')).toBeLessThan(events.indexOf('transcript.delta'));
        expect(events.indexOf('audio.delta')).toBeGreaterThan(events.indexOf('transcript.done'));
        expect(events[events.length - 1]).toBe('response.done');
    });

    it('emits audio.delta as PCM16 mono 24 kHz (resampled from Piper rate, padded)', async () => {
        const chunks: Buffer[] = [];
        (provider as any).on('audio.delta', (b: Buffer) => chunks.push(b));
        const done = once(provider, 'response.done');
        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        await done;

        // 100 ms @22050 -> ~100 ms @24000 (2400 samples) + 350 ms pad (8400 samples)
        const total = chunks.reduce((n, b) => n + b.length, 0) / 2;
        expect(total).toBeGreaterThanOrEqual(2400 + 8400 - 4);
    });

    it('reports an empty transcript without invoking the LLM (device decides retry/end)', async () => {
        sttTranscribe.mockResolvedValueOnce('   ');
        const transcriptDone = once(provider, 'transcript.done');
        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        const [transcript] = await transcriptDone;
        expect(transcript).toBe('');
        await new Promise((r) => setTimeout(r, 20));
        expect(llmChat).not.toHaveBeenCalled();
    });

    it('filters known Whisper hallucinations to an empty transcript', async () => {
        sttTranscribe.mockResolvedValueOnce('Undertekster av Ai-Media');
        const transcriptDone = once(provider, 'transcript.done');
        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        const [transcript] = await transcriptDone;
        expect(transcript).toBe('');
    });

    it('emits silence + empty transcript when the user never speaks (VAD timeout)', async () => {
        const silenceSpy = vi.fn();
        (provider as any).on('silence', silenceSpy);
        const transcriptDone = once(provider, 'transcript.done', 5000);
        feedAll(provider, silence(9000)); // default noSpeechTimeoutMs = 8000
        const [transcript] = await transcriptDone;
        expect(transcript).toBe('');
        expect(silenceSpy).toHaveBeenCalled();
        expect(sttTranscribe).not.toHaveBeenCalled();
    });

    it('loops tool calls through the ToolManager and feeds results back', async () => {
        llmChat
            .mockImplementationOnce(async () => ({
                content: '',
                toolCalls: [{ id: 'abc123XYZ', name: 'get_time', args: { zone: 'Office' } }],
            }))
            .mockImplementationOnce(async (_msgs: any[], _tools: any[], onDelta?: (d: string) => void) => {
                onDelta?.('It is noon.');
                return { content: 'It is noon.', toolCalls: [] };
            });

        const called = vi.fn();
        const completed = vi.fn();
        (provider as any).on('tool.called', called);
        (provider as any).on('tool.completed', completed);
        const done = once(provider, 'response.done');

        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        await done;

        expect(called).toHaveBeenCalledWith(expect.objectContaining({ callId: 'abc123XYZ', name: 'get_time', args: { zone: 'Office' } }));
        expect(completed).toHaveBeenCalledWith(expect.objectContaining({ name: 'get_time', result: { ok: true, now: '12:00' } }));

        // Round 2 saw the assistant tool-calls message and the keyed tool result.
        const round2: any[] = llmChat.mock.calls[1][0];
        const toolMsg = round2.find((m) => m.role === 'tool');
        expect(toolMsg).toBeTruthy();
        expect(toolMsg.toolName).toBe('get_time');
        expect(toolMsg.toolCallId).toBe('abc123XYZ');
        expect(JSON.parse(toolMsg.content)).toEqual({ ok: true, now: '12:00' });
    });

    it('ends the turn without a second LLM round when the tool settles it (finalReply)', async () => {
        llmChat.mockImplementationOnce(async () => ({
            content: '',
            toolCalls: [{ id: 'snd1', name: 'play_sound_example', args: { sound: 'violin', lead_in: 'Zo klinkt een viool:' } }],
        }));
        const exec = vi.spyOn(toolManager, 'execute').mockResolvedValueOnce(
            { output: { ok: true, sound: 'violin' }, failed: false, finalReply: 'Zo klinkt een viool:' } as any);
        const said: string[] = [];
        (provider as any).on('transcript.delta', (d: string) => said.push(d));
        const done = once(provider, 'response.done');

        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        await done;
        exec.mockRestore();

        expect(llmChat).toHaveBeenCalledTimes(1);
        expect(said.join('')).toBe('Zo klinkt een viool:');
        expect(ttsSynthesize).toHaveBeenCalledWith('Zo klinkt een viool:', expect.anything());
    });

    it('puts the local time in front of the user message, not in the system prompt', async () => {
        (toolManager as any).localTimeContext = () => 'zaterdag 5 december 2026 om 10:07';
        try {
            const done = once(provider, 'response.done');
            feedAll(provider, speech(600));
            feedAll(provider, silence(900));
            await done;
            const msgs: any[] = llmChat.mock.calls[0][0];
            const user = msgs.find((m) => m.role === 'user');
            expect(user.content).toBe('[Local time: zaterdag 5 december 2026 om 10:07]\nturn on the light');
            expect(msgs.find((m) => m.role === 'system').content).not.toContain('10:07');
        } finally {
            delete (toolManager as any).localTimeContext;
        }
    });

    it('does not say a finalReply twice when the model already spoke it with the call', async () => {
        llmChat.mockImplementationOnce(async (_m: any[], _t: any[], onDelta?: (d: string) => void) => {
            onDelta?.('Zo klinkt een viool:');
            return { content: 'Zo klinkt een viool:', toolCalls: [{ id: 'snd1', name: 'play_sound_example', args: { sound: 'violin' } }] };
        });
        const exec = vi.spyOn(toolManager, 'execute').mockResolvedValueOnce(
            { output: { ok: true }, failed: false, finalReply: 'Zo klinkt een viool:' } as any);
        const said: string[] = [];
        (provider as any).on('transcript.delta', (d: string) => said.push(d));
        const done = once(provider, 'response.done');

        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        await done;
        exec.mockRestore();

        expect(llmChat).toHaveBeenCalledTimes(1);
        expect(said.join('')).toBe('Zo klinkt een viool:');
    });

    it('keeps conversation context across turns and clears it on resetConversation()', async () => {
        // response.done is emitted just before the provider returns to 'idle';
        // give the turn's async tail a tick before starting the next one (a real
        // follow-up arrives seconds later, after the device played the reply).
        const settle = () => new Promise((r) => setTimeout(r, 0));

        const done1 = once(provider, 'response.done');
        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        await done1;
        await settle();

        const done2 = once(provider, 'response.done');
        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        await done2;
        await settle();

        // Second round carries turn 1's user+assistant messages.
        const messages2: any[] = llmChat.mock.calls[1][0];
        expect(messages2.filter((m) => m.role === 'user').length).toBe(2);
        expect(messages2.filter((m) => m.role === 'assistant').length).toBe(1);

        provider.resetConversation();
        const done3 = once(provider, 'response.done');
        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        await done3;
        const messages3: any[] = llmChat.mock.calls[2][0];
        expect(messages3.filter((m) => m.role === 'user').length).toBe(1);
    });

    it('drops tool chatter from history once the turn is over (keeps the spoken text)', async () => {
        llmChat
            .mockImplementationOnce(async () => ({
                content: '',
                toolCalls: [{ id: 'abc123XYZ', name: 'get_time', args: { zone: 'Office' } }],
            }))
            .mockImplementationOnce(async () => ({ content: 'It is noon.', toolCalls: [] }));

        const done1 = once(provider, 'response.done');
        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        await done1;
        await new Promise((r) => setTimeout(r, 0));

        const done2 = once(provider, 'response.done');
        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        await done2;

        // Turn 2 (llm call 3) still sees turn 1's question and answer, but the
        // tool-call step and the tool result were pruned when turn 1 ended.
        const messages: any[] = llmChat.mock.calls[2][0];
        expect(messages.some((m) => m.role === 'tool')).toBe(false);
        expect(messages.some((m) => m.toolCalls?.length)).toBe(false);
        expect(messages.filter((m) => m.role === 'assistant')).toEqual([{ role: 'assistant', content: 'It is noon.' }]);
    });

    it('caps history at the last 20 messages so long sessions cannot outgrow a small context window', async () => {
        for (let i = 0; i < 12; i++) {
            const done = once(provider, 'text.done');
            provider.sendTextForTextResponse(`question ${i}`);
            await done;
        }
        const done = once(provider, 'text.done');
        provider.sendTextForTextResponse('final question');
        await done;

        // 12 finished turns = 24 messages, capped to 20 (question 2 onward);
        // turn 13 adds its own user message on top: system + 20 + 1.
        const messages: any[] = llmChat.mock.calls[12][0];
        expect(messages.length).toBe(22);
        expect(messages[0].role).toBe('system');
        expect(messages[1]).toMatchObject({ role: 'user', content: 'question 2' });
        expect(messages[messages.length - 1]).toMatchObject({ role: 'user', content: 'final question' });
    });

    it('answers text questions with text.done and no TTS', async () => {
        const done = once(provider, 'text.done');
        provider.sendTextForTextResponse('what time is it?');
        const [msg] = await done;
        expect(msg.text).toBe('Sure. Light is on.');
        expect(ttsSynthesize).not.toHaveBeenCalled();
    });

    it('speaks text via sendTextForAudioResponse (audio out, response.done)', async () => {
        const done = once(provider, 'response.done');
        provider.sendTextForAudioResponse('say hello');
        await done;
        expect(ttsSynthesize).toHaveBeenCalled();
        const messages = llmChat.mock.calls[0][0];
        expect(messages[messages.length - 1]).toMatchObject({ role: 'user', content: 'say hello' });
    });

    it('streams the utterance through a live STT session when the backend supports one', async () => {
        const append = vi.fn();
        const abort = vi.fn();
        const finish = vi.fn(async () => 'turn on the light');
        const createStream = vi.fn((_lang: string, onDelta?: (t: string) => void) => {
            onDelta?.('turn on ');
            onDelta?.('the light');
            return { append, finish, abort };
        });
        (provider as any).stt.createStream = createStream;

        const deltas: string[] = [];
        (provider as any).on('input_transcript.delta', (d: string) => deltas.push(d));
        const transcriptDone = once(provider, 'transcript.done');
        const responseDone = once(provider, 'response.done');

        feedAll(provider, silence(200));
        feedAll(provider, speech(600));
        feedAll(provider, silence(900));

        const [transcript] = await transcriptDone;
        expect(transcript).toBe('turn on the light');
        await responseDone;

        // Session opened once at speech start, fed live, flushed at the end —
        // the batch transcribe() path was never taken.
        expect(createStream).toHaveBeenCalledTimes(1);
        expect(createStream.mock.calls[0][0]).toBe('en');
        expect(append).toHaveBeenCalled();
        expect(finish).toHaveBeenCalledTimes(1);
        expect(abort).not.toHaveBeenCalled();
        expect(sttTranscribe).not.toHaveBeenCalled();
        // The user transcript streamed in as deltas (no duplicate final delta).
        expect(deltas.join('')).toBe('turn on the light');
    });

    it('falls back to batch STT when the streaming session fails', async () => {
        (provider as any).stt.createStream = vi.fn(() => ({
            append: vi.fn(),
            finish: vi.fn(async () => { throw new Error('socket died mid-stream'); }),
            abort: vi.fn(),
        }));
        const transcriptDone = once(provider, 'transcript.done');
        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        const [transcript] = await transcriptDone;
        // The VAD kept the clip; the batch stub answered.
        expect(transcript).toBe('turn on the light');
        expect(sttTranscribe).toHaveBeenCalledTimes(1);
    });

    it('finishes (not aborts) the STT session when the timeout follows a false start', async () => {
        const abort = vi.fn();
        const finish = vi.fn(async () => '');
        (provider as any).stt.createStream = vi.fn(() => ({ append: vi.fn(), finish, abort }));

        const transcriptDone = once(provider, 'transcript.done', 5000);
        // A burst shorter than minSpeechMs opens the session (speechStart) but
        // folds back into silence. Something DID cross the threshold, so when
        // the no-speech timer runs out the turn is transcribed anyway (quiet
        // speech looks exactly like this — TODO.md 2026-08-27) and STT decides.
        feedAll(provider, speech(100));
        feedAll(provider, silence(9000));
        const [transcript] = await transcriptDone;
        expect(transcript).toBe('');
        expect(finish).toHaveBeenCalledTimes(1);
        expect(abort).not.toHaveBeenCalled();
    });

    it('still ends the turn with an empty transcript and no STT call when nothing ever crossed the threshold', async () => {
        const createStream = vi.fn();
        (provider as any).stt.createStream = createStream;
        const transcriptDone = once(provider, 'transcript.done', 5000);
        feedAll(provider, silence(9000));
        const [transcript] = await transcriptDone;
        expect(transcript).toBe('');
        expect(createStream).not.toHaveBeenCalled();
        expect(sttTranscribe).not.toHaveBeenCalled();
    });

    it('emits error (and no response.done) when a pipeline stage fails', async () => {
        sttTranscribe.mockRejectedValueOnce(new Error('whisper down'));
        const err = once(provider, 'error');
        feedAll(provider, speech(600));
        feedAll(provider, silence(900));
        const [e] = await err;
        expect(String(e.message)).toContain('whisper down');
    });

    it('defaults the LLM backend to Ollama and switches to Mistral on a settings change', async () => {
        // makeProvider pins stubs via onGlobalSettings; build a fresh, unpinned one.
        const p = new LocalPipelineProvider(homey as any, toolManager as any, { ...baseOpts });
        try {
            expect((p as any).llm).toBeInstanceOf(OllamaClient);
            homey.setMockSetting('mistral_api_key', 'sk-test');
            homey.setMockSetting('local_llm_provider', 'mistral');
            applySettings();
            expect((p as any).llm).toBeInstanceOf(MistralClient);
            expect(p.hasApiKey()).toBe(true);

            homey.setMockSetting('local_llm_provider', 'ollama');
            applySettings();
            expect((p as any).llm).toBeInstanceOf(OllamaClient);
        } finally {
            p.destroy();
        }
    });

    it('switches the STT and TTS stages to Voxtral on settings changes', async () => {
        const p = new LocalPipelineProvider(homey as any, toolManager as any, { ...baseOpts });
        try {
            expect((p as any).stt).toBeInstanceOf(WhisperClient);
            expect((p as any).tts).toBeInstanceOf(PiperClient);

            homey.setMockSetting('mistral_api_key', 'sk-test');
            homey.setMockSetting('local_stt_provider', 'mistral');
            homey.setMockSetting('local_tts_provider', 'mistral');
            applySettings();
            expect((p as any).stt).toBeInstanceOf(MistralSttClient);
            expect((p as any).tts).toBeInstanceOf(MistralTtsClient);
            expect(p.hasApiKey()).toBe(true);

            // Without a key, any Mistral-backed stage flips hasApiKey false.
            homey.setMockSetting('mistral_api_key', '');
            applySettings();
            expect(p.hasApiKey()).toBe(false);

            homey.setMockSetting('local_stt_provider', 'whisper');
            homey.setMockSetting('local_tts_provider', 'piper');
            applySettings();
            expect((p as any).stt).toBeInstanceOf(WhisperClient);
            expect((p as any).tts).toBeInstanceOf(PiperClient);
            expect(p.hasApiKey()).toBe(true);
        } finally {
            p.destroy();
        }
    });

    it('switches the STT and TTS stages to the Wyoming backends (keyless LAN)', async () => {
        const p = new LocalPipelineProvider(homey as any, toolManager as any, { ...baseOpts });
        try {
            homey.setMockSetting('wyoming_stt_host', '10.0.0.9');
            homey.setMockSetting('local_stt_provider', 'wyoming');
            homey.setMockSetting('wyoming_tts_host', '10.0.0.9');
            homey.setMockSetting('local_tts_provider', 'wyoming');
            applySettings();
            expect((p as any).stt).toBeInstanceOf(WyomingSttClient);
            expect((p as any).tts).toBeInstanceOf(WyomingTtsClient);
            expect(p.hasApiKey()).toBe(true);
            // Wyoming Piper's voice is server-side, same as HTTP Piper.
            expect((await LocalPipelineProvider.getAvailableVoices('wyoming')).map((v) => v.value)).toEqual(['server-default']);

            homey.setMockSetting('local_stt_provider', 'whisper');
            homey.setMockSetting('local_tts_provider', 'piper');
            applySettings();
            expect((p as any).stt).toBeInstanceOf(WhisperClient);
            expect((p as any).tts).toBeInstanceOf(PiperClient);
        } finally {
            p.destroy();
        }
    });

    it('switches the LLM stage to LM Studio (keyless LAN, model optional)', async () => {
        const p = new LocalPipelineProvider(homey as any, toolManager as any, { ...baseOpts });
        try {
            homey.setMockSetting('lmstudio_host', '10.0.0.9');
            homey.setMockSetting('local_llm_provider', 'lmstudio');
            applySettings();
            expect((p as any).llm).toBeInstanceOf(LmStudioClient);
            expect(p.hasApiKey()).toBe(true);
            expect((p as any).llm.isConfigured()).toBe(true); // host alone suffices

            homey.setMockSetting('local_llm_provider', 'ollama');
            applySettings();
            expect((p as any).llm).toBeInstanceOf(OllamaClient);
        } finally {
            p.destroy();
        }
    });

    it('switches all three stages to the generic OpenAI-compatible backend', async () => {
        const p = new LocalPipelineProvider(homey as any, toolManager as any, { ...baseOpts });
        try {
            homey.setMockSetting('local_stt_provider', 'openai');
            homey.setMockSetting('local_llm_provider', 'openai');
            homey.setMockSetting('local_tts_provider', 'openai');
            applySettings();
            expect((p as any).stt).toBeInstanceOf(OpenAiSttClient);
            expect((p as any).llm).toBeInstanceOf(OpenAiLlmClient);
            expect((p as any).llm).not.toBeInstanceOf(MistralClient); // generic, not the subclass
            expect((p as any).tts).toBeInstanceOf(OpenAiTtsClient);
            // Keyless is a valid configuration for these backends.
            expect(p.hasApiKey()).toBe(true);
        } finally {
            p.destroy();
        }
    });

    it('routes the selected voice to a Voxtral TTS stage via updateVoice', async () => {
        homey.setMockSetting('mistral_api_key', 'sk-test');
        homey.setMockSetting('local_tts_provider', 'mistral');
        const p = new LocalPipelineProvider(homey as any, toolManager as any, { ...baseOpts });
        try {
            p.updateVoice('fr_female');
            expect(((p as any).tts as any).config.voice).toBe('fr_female');
        } finally {
            p.destroy();
        }
    });

    it('offers voices matching the TTS backend', async () => {
        // Piper with no /voices endpoint (older server): the single default entry.
        // Stubbed fetch rejects so the live voice-list probe fails fast.
        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no /voices'); }));
        try {
            // Saved setting decides when no override is passed.
            expect((await LocalPipelineProvider.getAvailableVoices()).map((v) => v.value)).toEqual(['server-default']);

            // Voxtral without a saved key: one sentinel entry ('' = client picks), no network.
            homey.setMockSetting('local_tts_provider', 'mistral');
            homey.setMockSetting('mistral_api_key', '');
            expect((await LocalPipelineProvider.getAvailableVoices()).map((v) => v.value)).toEqual(['']);

            // With a key the list comes live from GET /v1/audio/voices.
            homey.setMockSetting('mistral_api_key', 'sk-provider-voices-test');
            vi.stubGlobal('fetch', vi.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => ({
                    items: [{ id: '530e2e20-58e2-45d8-b0a5-4594f4915944', name: 'Paul - Sad', slug: 'en_paul_sad', languages: ['en_us'] }],
                    total: 1,
                }),
            })));
            expect(await LocalPipelineProvider.getAvailableVoices()).toEqual([
                { value: '530e2e20-58e2-45d8-b0a5-4594f4915944', name: 'Paul - Sad (EN-US)' },
            ]);

            // Piper with a piper1-gpl server: its GET /voices dict becomes the list,
            // behind the server-default entry. Override (settings preview) wins
            // over the saved 'mistral' setting.
            homey.setMockSetting('local_tts_host', 'tts.local');
            vi.stubGlobal('fetch', vi.fn(async () => ({
                ok: true,
                status: 200,
                json: async () => ({ 'no_NO-talesyntese-medium': {}, 'en_US-lessac-medium': {} }),
            })));
            expect((await LocalPipelineProvider.getAvailableVoices('piper')).map((v) => v.value)).toEqual([
                'server-default', 'en_US-lessac-medium', 'no_NO-talesyntese-medium',
            ]);
        } finally {
            vi.unstubAllGlobals();
        }
        // The generic backend offers OpenAI's standard voices.
        expect((await LocalPipelineProvider.getAvailableVoices('openai')).map((v) => v.value)).toContain('alloy');
    });

    it('emits missing_api_key on start when Mistral is selected without a key', async () => {
        homey.setMockSetting('local_llm_provider', 'mistral');
        homey.setMockSetting('mistral_api_key', '');
        const p = new LocalPipelineProvider(homey as any, toolManager as any, { ...baseOpts });
        try {
            expect(p.hasApiKey()).toBe(false);
            const spy = vi.fn();
            (p as any).on('missing_api_key', spy);
            await p.start();
            expect(spy).toHaveBeenCalledTimes(1);
            expect(p.isConnected()).toBe(false);
        } finally {
            p.destroy();
        }
    });

    /**
     * The "None" stages: switching a stage off rather than pointing it at a
     * backend. None-LLM stops the turn after speech-to-text and hands the
     * transcript to Homey Flows; None-TTS removes speech entirely. Both stages
     * are switched off in every case here so nothing reaches the network — the
     * point of the setting is that no endpoint is needed.
     */
    describe('None backends', () => {
        /** A provider with the real (None) LLM/TTS stages and only STT stubbed. */
        async function makeNoneProvider(): Promise<LocalPipelineProvider> {
            homey.setMockSetting('local_llm_provider', 'none');
            homey.setMockSetting('local_tts_provider', 'none');
            const p = new LocalPipelineProvider(homey as any, toolManager as any, { ...baseOpts });
            (p as any).stt = {
                isConfigured: () => true, hasCredentials: () => true,
                describe: () => 'stub', check: async () => { },
                transcribe: sttTranscribe,
            };
            (p as any).onGlobalSettings = () => { };
            await p.start();
            return p;
        }

        it('starts healthy with no LLM or TTS endpoint configured at all', async () => {
            homey.setMockSetting('local_llm_host', '');
            homey.setMockSetting('local_tts_host', '');
            const p = await makeNoneProvider();
            try {
                expect(p.isConnected()).toBe(true);
                expect(p.hasApiKey()).toBe(true);
            } finally {
                p.destroy();
            }
        });

        it('ends a spoken turn after STT without calling the LLM or TTS', async () => {
            const p = await makeNoneProvider();
            try {
                const chat = vi.spyOn((p as any).llm, 'chat');
                const synthesize = vi.spyOn((p as any).tts, 'synthesize');
                const events: string[] = [];
                for (const e of ['transcript.done', 'transcript.delta', 'audio.delta', 'audio.done', 'response.done']) {
                    (p as any).on(e, () => events.push(e));
                }
                const transcriptDone = once(p, 'transcript.done');
                const responseDone = once(p, 'response.done');

                feedAll(p, speech(600));
                feedAll(p, silence(900));

                // The transcript still goes out — it is what fires the device's
                // "Heard something" flow trigger, which is the whole point.
                expect((await transcriptDone)[0]).toBe('turn on the light');
                await responseDone;

                expect(chat).not.toHaveBeenCalled();
                expect(synthesize).not.toHaveBeenCalled();
                // No reply audio and no reply text: the turn ends silently, and
                // the device closes the run on the empty response.
                expect(events).toEqual(['transcript.done', 'audio.done', 'response.done']);
                // Nothing to remember either — the conversation lives in the Flow.
                expect((p as any).messages).toEqual([]);
            } finally {
                p.destroy();
            }
        });

        it('answers the text flow card with an empty string instead of hanging', async () => {
            const p = await makeNoneProvider();
            try {
                const chat = vi.spyOn((p as any).llm, 'chat');
                const done = once(p, 'text.done');
                p.sendTextForTextResponse('what is the weather');
                expect((await done)[0]).toMatchObject({ text: '' });
                expect(chat).not.toHaveBeenCalled();
            } finally {
                p.destroy();
            }
        });

        it('fails the Say card loudly when speech is turned off', async () => {
            const p = await makeNoneProvider();
            try {
                await expect(p.textToSpeech('hei')).rejects.toThrow(/None/);
            } finally {
                p.destroy();
            }
        });

        // The user chose this setting, so the throw above must not reach Sentry
        // as a crash — the driver's catch hands it straight to logger.error(),
        // which reports every unmarked error it is given.
        it('marks the Say-card failure as an expected configuration error', async () => {
            const p = await makeNoneProvider();
            try {
                const err = await p.textToSpeech('hei').catch(e => e);
                expect(isExpectedError(err)).toBe(true);
            } finally {
                p.destroy();
            }
        });

        it('offers a single honest voice entry when speech is turned off', async () => {
            const voices = await LocalPipelineProvider.getAvailableVoices('none');
            expect(voices).toHaveLength(1);
            expect(voices[0].value).toBe('');
        });
    });

    it('marks unconnected and emits Unhealthy when a health probe fails', async () => {
        (provider as any).on('error', () => { }); // 'error' with no listener would throw
        (provider as any).stt.check = async () => { throw new Error('refused'); };
        const unhealthy = once(provider, 'Unhealthy');
        await provider.restart().catch(() => { });
        await unhealthy;
        expect(provider.isConnected()).toBe(false);
    });
});

describe('ThinkTagFilter', () => {
    it('passes plain text through', () => {
        const f = new ThinkTagFilter();
        expect(f.feed('hello world') + f.flush()).toBe('hello world');
    });

    it('strips a think block', () => {
        const f = new ThinkTagFilter();
        expect(f.feed('<think>secret plan</think>Answer.') + f.flush()).toBe('Answer.');
    });

    it('strips think blocks torn across deltas', () => {
        const f = new ThinkTagFilter();
        let out = '';
        out += f.feed('<thi');
        out += f.feed('nk>internal ');
        out += f.feed('monologue</th');
        out += f.feed('ink>The light ');
        out += f.feed('is on.');
        out += f.flush();
        expect(out).toBe('The light is on.');
    });

    it('does not eat text that merely looks like a tag start', () => {
        const f = new ThinkTagFilter();
        let out = '';
        out += f.feed('a < b and <thin');
        out += f.feed('g> is fine');
        out += f.flush();
        expect(out).toBe('a < b and <thing> is fine');
    });
});
