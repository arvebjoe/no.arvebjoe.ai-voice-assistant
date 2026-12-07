import { describe, it, expect, beforeEach, vi } from 'vitest';
import { existsSync } from 'fs';
import { join } from 'path';
import { pcmToFlacBuffer } from '../src/helpers/audio-encoders.mjs';
import {
    SOUND_EXAMPLES, SOUND_EXAMPLE_KEYS, SOUND_EXAMPLE_SAMPLE_RATE,
    normalizeSoundExampleKey, soundExampleUrl, soundExampleCategory, soundExampleMatchesRequest,
    loadSoundExample, __resetSoundExampleCache,
} from '../src/helpers/sound-examples.mjs';

async function flacClip(sampleRate: number, seconds: number, channels = 1): Promise<Buffer> {
    const frames = Math.round(sampleRate * seconds);
    const pcm = Buffer.alloc(frames * channels * 2);
    for (let i = 0; i < frames; i++) {
        const v = Math.round(6000 * Math.sin((2 * Math.PI * 330 * i) / sampleRate));
        for (let c = 0; c < channels; c++) pcm.writeInt16LE(v, (i * channels + c) * 2);
    }
    return pcmToFlacBuffer(pcm, { sampleRate, channels, bitsPerSample: 16 });
}

function fetchReturning(flac: Buffer) {
    return vi.fn(async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => flac.buffer.slice(flac.byteOffset, flac.byteOffset + flac.byteLength),
    })) as any;
}

describe('sound example catalogue', () => {
    it('has animals and instruments, with unique keys', () => {
        expect(SOUND_EXAMPLES.animals.length).toBeGreaterThan(30);
        expect(SOUND_EXAMPLES.instruments.length).toBeGreaterThan(50);
        expect(new Set(SOUND_EXAMPLE_KEYS).size).toBe(SOUND_EXAMPLE_KEYS.length);
    });

    it('every key has its FLAC in .sounds/examples (the URL would 404 otherwise)', () => {
        for (const key of SOUND_EXAMPLE_KEYS) {
            const file = join(process.cwd(), '.sounds', 'examples', soundExampleCategory(key)!, `${key}.flac`);
            expect(existsSync(file), file).toBe(true);
        }
    });

    it('builds raw GitHub URLs per category', () => {
        expect(soundExampleUrl('cow')).toMatch(/\.sounds\/examples\/animals\/cow\.flac$/);
        expect(soundExampleUrl('violin')).toMatch(/\.sounds\/examples\/instruments\/violin\.flac$/);
        expect(soundExampleUrl('unicorn')).toBeUndefined();
    });

    it('normalizes casing, spaces/hyphens and plurals', () => {
        expect(normalizeSoundExampleKey('Cow')).toBe('cow');
        expect(normalizeSoundExampleKey('cows')).toBe('cow');
        expect(normalizeSoundExampleKey('Electric guitar')).toBe('electric_guitar');
        expect(normalizeSoundExampleKey('hi-hat')).toBe('hi_hat');
        expect(normalizeSoundExampleKey('jingle bell')).toBe('jingle_bells');
        expect(normalizeSoundExampleKey('unicorn')).toBeUndefined();
    });

    it('maps generic and young names onto the catalogue', () => {
        expect(normalizeSoundExampleKey('guitar')).toBe('acoustic_guitar');
        expect(normalizeSoundExampleKey('Guitars')).toBe('acoustic_guitar');
        expect(normalizeSoundExampleKey('puppy')).toBe('dog');
        expect(normalizeSoundExampleKey('grand piano')).toBe('piano');
    });
});

describe('soundExampleMatchesRequest', () => {
    it.each([
        ['cow', 'calf'], ['pig', 'piglet'], ['bell', 'church bell'], ['electric_guitar', 'electric guitar'],
        ['acoustic_guitar', 'guitar'], ['tenor_saxophone', 'tenor sax'], ['violin', 'fiddle'], ['cat', 'kittens'],
        // Near-spellings: the model sometimes reports the user's own (Dutch) word.
        ['acoustic_guitar', 'gitaar'], ['trumpet', 'trompet'], ['xylophone', 'xylofoon'], ['accordion', 'accordeon'],
    ])('accepts %s for "%s"', (key, asked) => {
        expect(soundExampleMatchesRequest(key, asked)).toBe(true);
    });

    it.each([['dolphin', 'dinosaur'], ['dolphin', 'dinosaurus'], ['tiger', 'dinosaur'], ['horse', 'unicorn'], ['horse', 'eenhoorn'], ['frog', 'unicorn'], ['elephant', 'elf']])(
        'refuses %s as a stand-in for "%s"', (key, asked) => {
            expect(soundExampleMatchesRequest(key, asked)).toBe(false);
        });

    it('does not check when asked is missing', () => {
        expect(soundExampleMatchesRequest('cow', undefined)).toBe(true);
    });
});

describe('loadSoundExample', () => {
    beforeEach(() => __resetSoundExampleCache());

    it('decodes to 24 kHz mono PCM and reports the duration', async () => {
        const fetchMock = fetchReturning(await flacClip(24_000, 0.5));
        const clip = await loadSoundExample('cow', fetchMock);
        expect(fetchMock).toHaveBeenCalledWith(soundExampleUrl('cow'));
        expect(clip.pcm.length).toBe(24_000); // 0.5 s * 24 kHz * 2 bytes
        expect(clip.durationMs).toBe(500);
    });

    it('resamples and downmixes a source that is not 24 kHz mono', async () => {
        const clip = await loadSoundExample('dog', fetchReturning(await flacClip(48_000, 0.5, 2)));
        expect(clip.durationMs).toBe(500);
        expect(clip.pcm.length).toBe(0.5 * SOUND_EXAMPLE_SAMPLE_RATE * 2);
    });

    it('caches a loaded clip and retries after a failed fetch', async () => {
        const ok = fetchReturning(await flacClip(24_000, 0.2));
        await loadSoundExample('cat', ok);
        await loadSoundExample('cat', ok);
        expect(ok).toHaveBeenCalledTimes(1);

        const bad = vi.fn(async () => ({ ok: false, status: 503 })) as any;
        await expect(loadSoundExample('sheep', bad)).rejects.toThrow(/503/);
        const good = fetchReturning(await flacClip(24_000, 0.2));
        await expect(loadSoundExample('sheep', good)).resolves.toMatchObject({ key: 'sheep' });
    });
});
