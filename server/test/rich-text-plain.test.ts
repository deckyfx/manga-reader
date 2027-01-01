/**
 * The lettering's markup (`[b]`, `[i]`, `[size=NN%]`) is for the lettering alone: what readers get as a page's
 * bubbles, what the translator is told of the page and of the pages before it, and what the checks read are the words.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import type { PageBlock } from "@/services/page-pipeline";
import { chapterLines, findIssues } from "@/services/page-checks";
import { bubblesToPublish } from "@/services/published-bubbles";
import { pageLines, transcriptOf } from "@/services/translation-context";
import { getTypesetter } from "@/services/typeset-service";
import type { Typesetter } from "@/shared/typeset";

let typesetter: Typesetter;
beforeAll(async () => {
  typesetter = await getTypesetter();
});

const MARKED = "[b][size=150%]WHAT![/size][/b]\n[i]You[/i] think so?";

const block = (id: number, translated_text: string | null, rest: Partial<PageBlock> = {}): PageBlock => ({
  id, kind: "text", x: (id - 1) * 310, y: 0, w: 300, h: 200, include: true, source_text: `テスト${id}番目の文章`, translated_text, ...rest,
});

describe("without the markup", () => {
  test("a published page's bubbles", () => {
    const bubbles = bubblesToPublish([block(1, MARKED), block(2, "[b]Unclosed")]).sort((a, b) => a.blockIdx - b.blockIdx);
    expect(bubbles.map((bubble) => bubble.translatedText))
      .toEqual(["WHAT!\nYou think so?", "[b]Unclosed"]);
    // Nothing but markup is no translation
    expect(bubblesToPublish([block(1, "[b][/b]")])[0].translatedText).toBeNull();
  });

  test("a page's lines for the translator, and a finalized page's transcript", () => {
    expect(pageLines([block(1, MARKED)]).map((line) => line.en)).toEqual(["WHAT!\nYou think so?"]);
    expect(transcriptOf([block(1, MARKED)]).map((line) => line.en)).toEqual(["WHAT!\nYou think so?"]);
  });

  test("the checks: the same words are the same line, and a doubled word is found across a tag", () => {
    const lines = chapterLines([{ id: "p", blocks: [block(1, "[b]Yes.[/b]", { source_text: "本当にそうなのか" }), block(2, "Yes.", { source_text: "本当にそうなのか" })] }]);
    expect(new Set(lines.get([...lines.keys()][0])?.map((use) => use.key)).size).toBe(1);
    const page = { id: "p", width: 1200, height: 1600, status: "done", errorMessage: null };
    const issues = (blocks: PageBlock[]) => findIssues({ page, blocks, stages: [] }, typesetter).map((issue) => `${issue.block_id}:${issue.check}`);
    expect(issues([block(1, "[b]Yes.[/b]", { source_text: "本当にそうなのか" }), block(2, "Yes.", { source_text: "本当にそうなのか" })])).not.toContain("1:inconsistent");
    expect(issues([block(1, "Give me [b]the[/b] the key")])).toContain("1:doubled_word");
    expect(issues([block(1, "Give me [i]the[/i] key")])).not.toContain("1:doubled_word");
  });
});
