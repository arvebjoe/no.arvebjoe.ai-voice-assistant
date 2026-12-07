/**
 * Drops a tool round's text when it merely repeats what the model already said
 * earlier in the same turn.
 *
 * Small local models often speak a lead-in in the same response as their tool
 * call ("Dit is een gitaar:" + play_sound_example), then say it AGAIN in the
 * response that follows the tool result. The pipeline streams every round's
 * text straight into TTS, so the user heard the lead-in twice — and on the
 * Flow-URL path, where the whole reply becomes one file, waited for both.
 *
 * Text is streamed through feed(); at the start of each later round the filter
 * holds the deltas back while they are still a prefix of what was already said:
 *   - the round turns out to say something new  → the held text is released
 *     (minus an exact repeat at its start) and the rest streams through;
 *   - the round ends while still a repeat         → the held text is dropped.
 * Comparison ignores case and whitespace runs, so "Dit is een gitaar:" and
 * "dit is een  gitaar:" count as the same.
 */
export class RepeatFilter {
    /** Everything already emitted this turn (raw). */
    private said = '';
    /** Text of the current round held back while it may still be a repeat. */
    private held = '';
    private holding = false;

    /** A new LLM round starts. Holding only makes sense once something was said. */
    beginRound(): void {
        this.held = '';
        this.holding = norm(this.said).length > 0;
    }

    /** Feed a delta; returns the text to pass on now (may be ''). */
    feed(delta: string): string {
        if (!this.holding) return this.emit(delta);
        this.held += delta;
        const h = norm(this.held);
        const s = norm(this.said);
        if (h.length === 0 || s.startsWith(h)) return ''; // still (possibly) a repeat
        this.holding = false;
        const held = this.held;
        this.held = '';
        // An exact repeat followed by something new: drop the repeated part.
        const cut = repeatedPrefixLength(held, this.said);
        return this.emit(held.slice(cut));
    }

    /** The round ended. Held text at this point is a pure repeat — drop it. */
    endRound(): void {
        this.held = '';
        this.holding = false;
    }

    private emit(text: string): string {
        this.said += text;
        return text;
    }
}

function norm(s: string): string {
    return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Length of the raw prefix of `text` that, normalized, equals `said`
 * normalized — or 0 when `text` does not start with a full repeat of `said`.
 */
function repeatedPrefixLength(text: string, said: string): number {
    const target = norm(said);
    if (!target) return 0;
    for (let i = 1; i <= text.length; i++) {
        const n = norm(text.slice(0, i));
        if (n === target) {
            // Swallow the whitespace that separated the repeat from what follows.
            let j = i;
            while (j < text.length && /\s/.test(text[j])) j++;
            return j;
        }
        if (!target.startsWith(n)) return 0;
    }
    return 0;
}
