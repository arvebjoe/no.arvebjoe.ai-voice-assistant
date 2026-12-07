import { describe, it, expect } from 'vitest';
import { RepeatFilter } from '../src/llm/providers/local/repeat-filter.mjs';

/** Run rounds of deltas through a filter, return what came out. */
function run(rounds: string[][]): string {
    const f = new RepeatFilter();
    let out = '';
    for (const deltas of rounds) {
        f.beginRound();
        for (const d of deltas) out += f.feed(d);
        f.endRound();
    }
    return out;
}

describe('RepeatFilter', () => {
    it('drops a later round that repeats the lead-in verbatim (the guitar case)', () => {
        expect(run([['Dit is ', 'een gitaar:'], ['Dit is', ' een gi', 'taar:']])).toBe('Dit is een gitaar:');
    });

    it('ignores case and whitespace when deciding it is a repeat', () => {
        expect(run([['Dit is een gitaar:'], ['dit is  een Gitaar: ']])).toBe('Dit is een gitaar:');
    });

    it('lets a different follow-up through untouched', () => {
        expect(run([['Even kijken.'], ['Het is 12 graden.']])).toBe('Even kijken.Het is 12 graden.');
    });

    it('releases held text that only started like the first round', () => {
        expect(run([['Dit is een gitaar:'], ['Dit is ', 'een koe.']])).toBe('Dit is een gitaar:Dit is een koe.');
    });

    it('keeps what follows a full repeat, minus the repeat', () => {
        expect(run([['Dit is een gitaar:'], ['Dit is een gitaar: ', 'een akoestische.']]))
            .toBe('Dit is een gitaar:een akoestische.');
    });

    it('passes everything through when the first round said nothing (plain tool call)', () => {
        expect(run([[], ['De lampen zijn uit.']])).toBe('De lampen zijn uit.');
    });

    it('single-round replies stream straight through', () => {
        const f = new RepeatFilter();
        f.beginRound();
        expect(f.feed('Hallo')).toBe('Hallo');
        expect(f.feed(' daar')).toBe(' daar');
    });
});
