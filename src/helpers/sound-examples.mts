import { flacToPcmBuffer } from './audio-encoders.mjs';
import { resamplePcm16Mono } from './wav.mjs';
import { createLogger } from './logger.mjs';
import { seedClipMp3, CLIP_MP3_RATE } from './mp3-clip-cache.mjs';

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

/**
 * Where the clips live on GitHub. The raw URLs (on-demand fallback) and the
 * contents API (the start-up sync in sound-example-store.mts) are both derived
 * from this.
 */
export const SOUND_EXAMPLES_SOURCE = {
    owner: 'arvebjoe',
    repo: 'no.arvebjoe.ai-voice-assistant',
    ref: 'main',
    path: '.sounds/examples',
} as const;

const EXAMPLES_BASE = `https://github.com/${SOUND_EXAMPLES_SOURCE.owner}/${SOUND_EXAMPLES_SOURCE.repo}/raw/refs/heads/${SOUND_EXAMPLES_SOURCE.ref}/${SOUND_EXAMPLES_SOURCE.path}`;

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
 * Generic names a model sends for an entry that has a more specific key
 * (observed: qwen2.5:3b sent "guitar" for acoustic_guitar), plus the young /
 * informal names the tool description maps by hand.
 */
const ALIASES: Record<string, string> = {
    guitar: 'acoustic_guitar', sax: 'saxophone', drum: 'drums', drum_kit: 'drums',
    fiddle: 'violin', grand_piano: 'piano', keyboard: 'piano', bass: 'double_bass',
    calf: 'cow', kitten: 'cat', puppy: 'dog', lamb: 'sheep', hen: 'chicken', foal: 'horse',
};

/**
 * Accept what a model might send instead of the exact key: other casing,
 * spaces/hyphens for underscores, a trailing plural "s", a common alias.
 */
export function normalizeSoundExampleKey(raw: string): string | undefined {
    const k = String(raw ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (CATEGORY_OF.has(k)) return k;
    if (ALIASES[k] && CATEGORY_OF.has(ALIASES[k])) return ALIASES[k];
    if (k.endsWith('s') && ALIASES[k.slice(0, -1)]) return ALIASES[k.slice(0, -1)];
    if (k.endsWith('s') && CATEGORY_OF.has(k.slice(0, -1))) return k.slice(0, -1);
    if (CATEGORY_OF.has(`${k}s`)) return `${k}s`;
    return undefined;
}

/**
 * Does what the user asked for (`asked`, as the model reports it) plausibly
 * name the chosen recording? Guards against stand-ins: qwen3:30b-a3b-instruct
 * played a dolphin for "dinosaur" and a frog for "unicorn" (2026-12-05) however
 * the tool description was worded. Accepts the same normalisation and aliases
 * as the key itself, and word overlap either way ("piglet" -> pig, "church
 * bell" -> bell, "electric guitar" -> electric_guitar). An empty `asked` is
 * not checked (older callers).
 */
export function soundExampleMatchesRequest(key: string, asked: string | undefined): boolean {
    const raw = String(asked ?? '').trim().toLowerCase();
    if (!raw) return true;
    if (normalizeSoundExampleKey(raw) === key) return true;
    const words = raw.replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
    if (words.some((w) => normalizeSoundExampleKey(w) === key)) return true;
    const keyWords = key.split('_');
    // "piglet" contains "pig"; "tenor sax" names tenor_saxophone by its first word.
    if (keyWords.some((k) => k.length >= 3 && words.some((w) => w.startsWith(k) || (w.length >= 4 && k.startsWith(w))))) {
        return true;
    }
    // Spelled nearly the same: the model sometimes reports the user's own word
    // ("gitaar" for guitar, 2026-12-05) despite being asked for English. Only for
    // words of 5+ letters, and a dinosaur/dolphin or unicorn/horse is far apart.
    return keyWords.some((k) => k.length >= 5 && words.some((w) => w.length >= 5 && similarity(w, k) >= 0.6));
}

/** 1 - (Levenshtein distance / longer length). */
function similarity(a: string, b: string): number {
    const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        let diag = prev[0];
        prev[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const tmp = prev[j];
            prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
            diag = tmp;
        }
    }
    return 1 - prev[b.length] / Math.max(a.length, b.length);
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

/** What loadSoundExample needs from the on-Homey copy (sound-example-store.mts). */
export interface LocalClipSource {
    readFlac(key: string): Promise<Buffer | null>;
    readMp3(key: string): Promise<Buffer | null>;
}

let defaultStore: LocalClipSource | null = null;

/** Register the on-Homey copy (done once by the app at start-up). */
export function setSoundExampleStore(store: LocalClipSource | null): void {
    defaultStore = store;
}

export function loadSoundExample(
    key: string,
    fetchImpl: typeof fetch = fetch,
    store: LocalClipSource | null = defaultStore,
): Promise<SoundExampleClip> {
    const hit = cache.get(key);
    if (hit) {
        // Refresh recency (Map keeps insertion order).
        cache.delete(key);
        cache.set(key, hit);
        return hit;
    }
    const pending = fetchAndDecode(key, fetchImpl, store).catch((err) => {
        cache.delete(key);
        throw err;
    });
    cache.set(key, pending);
    while (cache.size > CACHE_LIMIT) {
        cache.delete(cache.keys().next().value as string);
    }
    return pending;
}

async function fetchAndDecode(key: string, fetchImpl: typeof fetch, store: LocalClipSource | null): Promise<SoundExampleClip> {
    const url = soundExampleUrl(key);
    if (!url) throw new Error(`Unknown sound example: ${key}`);
    // The start-up sync keeps a copy on the Homey; GitHub is only the fallback
    // for a clip that has not been synced (yet).
    let flac = await store?.readFlac(key) ?? null;
    if (!flac) {
        const response = await fetchImpl(url);
        if (!response.ok) throw new Error(`Could not fetch ${url}: HTTP ${response.status}`);
        flac = Buffer.from(await response.arrayBuffer());
    }
    const { pcm, sampleRate, channels } = await flacToPcmBuffer(flac);
    const mono = channels === 1 ? pcm : downmixToMono(pcm, channels);
    const samples = resamplePcm16Mono(mono, sampleRate, SOUND_EXAMPLE_SAMPLE_RATE);
    const durationMs = Math.round((samples.length / 2 / SOUND_EXAMPLE_SAMPLE_RATE) * 1000);
    // A synced MP3 seeds the clip-MP3 cache, so a Flow reply never encodes it.
    const mp3 = await store?.readMp3(key) ?? null;
    if (mp3) seedClipMp3(samples, CLIP_MP3_RATE, mp3);
    log.info(`Loaded sound example ${key} (${durationMs} ms${mp3 ? ', MP3 ready' : ''})`);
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
