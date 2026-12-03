import { flacToPcmBuffer } from './audio-encoders.mjs';
import { resamplePcm16Mono } from './wav.mjs';
import { createLogger } from './logger.mjs';

const log = createLogger('SOUND_EXAMPLES', true);

/**
 * "What does a cow sound like?" / "Hoe klinkt een cello?" — real recordings of
 * animals and musical instruments the assistant plays after its spoken lead-in.
 *
 * The clips live in the repo's `.sounds/examples/<category>/<key>.flac` and are
 * fetched from GitHub on first use, like the feedback sounds (`sound-urls.mts`),
 * so they cost the app bundle nothing. Every clip is freely licensed and
 * credited in `.sounds/examples/CREDITS.md`. The catalogue below is the only
 * list: the tool's enum is built from it, and every key must have a file.
 *
 * Clips are stored as 24 kHz mono FLAC: exactly what the reply pipeline carries,
 * so they are spliced onto the end of the reply PCM with no conversion and then
 * leave the device the same way the reply does (announce, in-band, or MP3 for a
 * Flow).
 */

const EXAMPLES_BASE = 'https://github.com/arvebjoe/no.arvebjoe.ai-voice-assistant/raw/refs/heads/main/.sounds/examples';

/** Sample rate of the reply pipeline (and of the stored clips). */
export const SOUND_EXAMPLE_SAMPLE_RATE = 24_000;

export type SoundExampleCategory = 'animals' | 'instruments';

export const SOUND_EXAMPLES: Record<SoundExampleCategory, readonly string[]> = {
    animals: [
        'cow', 'pig', 'horse', 'donkey', 'sheep', 'goat', 'chicken', 'rooster', 'duck', 'goose',
        'turkey', 'dog', 'cat', 'guinea_pig', 'lion', 'tiger', 'elephant', 'monkey', 'bear', 'wolf',
        'fox', 'coyote', 'hyena', 'zebra', 'deer', 'frog', 'toad', 'snake', 'bee', 'mosquito',
        'cricket', 'owl', 'crow', 'cuckoo', 'seagull', 'parrot', 'peacock', 'pigeon', 'woodpecker',
        'eagle', 'penguin', 'blackbird', 'nightingale', 'dolphin', 'whale', 'bat',
    ],
    instruments: [
        'accordion', 'acoustic_guitar', 'agogo', 'autoharp', 'balafon', 'banjo',
        'baritone_saxophone', 'bass_guitar', 'bell', 'bike_bell', 'bongo', 'caxixi', 'cello',
        'chime', 'clarinet', 'classical_guitar', 'claves', 'cymbal', 'didgeridoo', 'double_bass',
        'drums', 'electric_guitar', 'electric_piano', 'finger_cymbals', 'flexatone', 'flute',
        'glass_harmonica', 'gong', 'guiro', 'harmonica', 'hi_hat', 'jingle_bells', 'kazoo',
        'kick_drum', 'mandolin', 'marimba', 'mbira', 'melodica', 'piano', 'rainstick', 'recorder',
        'ride_cymbal', 'saxophone', 'shaker', 'snare_drum', 'steel_guitar', 'synthesizer',
        'talking_drum', 'tambourine', 'tenor_saxophone', 'theremin', 'timpani', 'tom_tom',
        'toy_piano', 'trombone', 'trumpet', 'tuba', 'ukulele', 'vibraphone', 'viola', 'violin',
        'vuvuzela', 'wind_chime', 'xylophone',
    ],
};

const CATEGORY_OF = new Map<string, SoundExampleCategory>();
for (const category of Object.keys(SOUND_EXAMPLES) as SoundExampleCategory[]) {
    for (const key of SOUND_EXAMPLES[category]) CATEGORY_OF.set(key, category);
}

/** Every playable key (animals first, then instruments) — the tool's enum. */
export const SOUND_EXAMPLE_KEYS: readonly string[] = [...CATEGORY_OF.keys()];

export function soundExampleCategory(key: string): SoundExampleCategory | undefined {
    return CATEGORY_OF.get(key);
}

export function soundExampleUrl(key: string): string | undefined {
    const category = CATEGORY_OF.get(key);
    return category ? `${EXAMPLES_BASE}/${category}/${key}.flac` : undefined;
}

/**
 * Accept what a model might send instead of the exact key: other casing,
 * spaces/hyphens for underscores, a trailing plural "s".
 */
export function normalizeSoundExampleKey(raw: string): string | undefined {
    const k = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (CATEGORY_OF.has(k)) return k;
    if (k.endsWith('s') && CATEGORY_OF.has(k.slice(0, -1))) return k.slice(0, -1);
    if (CATEGORY_OF.has(`${k}s`)) return `${k}s`;
    return undefined;
}

export interface SoundExampleClip {
    key: string;
    /** PCM16 mono at SOUND_EXAMPLE_SAMPLE_RATE. */
    pcm: Buffer;
    durationMs: number;
}

/**
 * Small in-memory cache of decoded clips. A clip is ~100-300 KB of PCM and
 * people ask the same few things repeatedly ("again!"), so keeping a handful
 * saves the WAN fetch without letting memory grow with the catalogue.
 */
const CACHE_LIMIT = 8;
const cache = new Map<string, Promise<SoundExampleClip>>();

/** Reset the cache. Tests only. */
export function __resetSoundExampleCache(): void {
    cache.clear();
}

export function loadSoundExample(
    key: string,
    fetchImpl: typeof fetch = fetch,
): Promise<SoundExampleClip> {
    const hit = cache.get(key);
    if (hit) {
        // Refresh recency (Map keeps insertion order).
        cache.delete(key);
        cache.set(key, hit);
        return hit;
    }
    const pending = fetchAndDecode(key, fetchImpl).catch((err) => {
        cache.delete(key);
        throw err;
    });
    cache.set(key, pending);
    while (cache.size > CACHE_LIMIT) {
        cache.delete(cache.keys().next().value as string);
    }
    return pending;
}

async function fetchAndDecode(key: string, fetchImpl: typeof fetch): Promise<SoundExampleClip> {
    const url = soundExampleUrl(key);
    if (!url) throw new Error(`Unknown sound example: ${key}`);
    const response = await fetchImpl(url);
    if (!response.ok) throw new Error(`Could not fetch ${url}: HTTP ${response.status}`);
    const flac = Buffer.from(await response.arrayBuffer());
    const { pcm, sampleRate, channels } = await flacToPcmBuffer(flac);
    const mono = channels === 1 ? pcm : downmixToMono(pcm, channels);
    const samples = resamplePcm16Mono(mono, sampleRate, SOUND_EXAMPLE_SAMPLE_RATE);
    const durationMs = Math.round((samples.length / 2 / SOUND_EXAMPLE_SAMPLE_RATE) * 1000);
    log.info(`Loaded sound example ${key} (${durationMs} ms)`);
    return { key, pcm: samples, durationMs };
}

function downmixToMono(pcm: Buffer, channels: number): Buffer {
    const frames = Math.floor(pcm.length / (2 * channels));
    const out = Buffer.alloc(frames * 2);
    for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) sum += pcm.readInt16LE((i * channels + c) * 2);
        out.writeInt16LE(Math.round(sum / channels), i * 2);
    }
    return out;
}
