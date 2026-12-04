/**
 * Turning the tokens of a byte-level BPE model back into text.
 *
 * Reading only ever goes one way: a model says token numbers, and they have to become characters. That needs none of
 * the merging a tokenizer does to take text apart, so a whole tokenizer library would be a lot of code for a table and
 * a byte buffer. Each token is a run of bytes, written with one printable character per byte (GPT-2's alphabet); a
 * kanji is often split across two tokens, so it is the bytes that are joined, and only then read as UTF-8.
 */

/** The parts of a Hugging Face `tokenizer.json` that decoding uses. */
export interface TokenizerFile {
  model: { type: string; vocab: Record<string, number> };
  added_tokens?: { id: number; content: string; special: boolean }[];
  decoder: { type: string } | null;
}

/** GPT-2's alphabet: the printable Latin-1 bytes stand for themselves, the rest are moved to U+0100 and up. */
function byteAlphabet(): Map<string, number> {
  const alphabet = new Map<string, number>();
  const printable = (byte: number): boolean => (byte >= 0x21 && byte <= 0x7e) || (byte >= 0xa1 && byte <= 0xac) || byte >= 0xae;
  let moved = 0;
  for (let byte = 0; byte < 256; byte++) alphabet.set(String.fromCodePoint(printable(byte) ? byte : 0x100 + moved++), byte);
  return alphabet;
}

export class ByteLevelDecoder {
  /** What each token adds to the text, by id. A special token adds nothing. */
  private readonly bytes: Uint8Array[] = [];

  constructor(file: TokenizerFile) {
    if (file.model.type !== "BPE" || file.decoder?.type !== "ByteLevel") {
      throw new Error(`Expected a byte-level BPE tokenizer, got ${file.model.type} with ${file.decoder?.type ?? "no"} decoder`);
    }
    const alphabet = byteAlphabet();
    for (const [token, id] of Object.entries(file.model.vocab)) {
      this.bytes[id] = Uint8Array.from([...token].map((ch) => {
        const byte = alphabet.get(ch);
        if (byte === undefined) throw new Error(`Token ${id} has a character outside the byte alphabet`);
        return byte;
      }));
    }
    for (const token of file.added_tokens ?? []) {
      this.bytes[token.id] = token.special ? new Uint8Array() : new TextEncoder().encode(token.content);
    }
  }

  /** The text of the tokens. Bytes that don't make a character, at a cut-off end say, come out as U+FFFD. */
  decode(ids: number[]): string {
    const parts = ids.map((id) => this.bytes[id] ?? new Uint8Array());
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(Buffer.concat(parts));
  }
}
