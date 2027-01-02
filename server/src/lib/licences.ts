/**
 * Licences that have to travel with what they cover. They are part of the code, like the fonts themselves, so every way
 * the server is handed on — the bare executable, its archive, the Docker image — carries them without being told to.
 */
import ofl from "../../assets/fonts/dela-gothic-one/OFL.txt" with { type: "text" };
import comicNeueOfl from "../../assets/fonts/comic-neue/OFL.txt" with { type: "text" };
import notoSansJpOfl from "../../assets/fonts/noto-sans-jp/OFL.txt" with { type: "text" };

/** The symbol font's copyright notice and licence. The OFL asks for both in every copy of the font. */
export const SYMBOL_FONT_LICENCE: string = ofl;

/** Likewise for Comic Neue: a lettering family a style can choose, whose Bold also draws the plain characters a lettering font lacks. */
export const ASCII_FONT_LICENCE: string = comicNeueOfl;

/** Likewise for the font that letters the Japanese a lettering font lacks (Noto Sans JP, cut down). */
export const JAPANESE_FONT_LICENCE: string = notoSansJpOfl;

/** What `--licenses` prints. */
export const printLicences = (): void => console.log(
  `Dela Gothic One, cut down to the symbols lettering needs, is included in this program under the licence below.\n\n${SYMBOL_FONT_LICENCE.trim()}` +
    `\n\n----\n\nComic Neue (Regular, Bold, Italic and Bold Italic), which letters the styles that choose it and draws the braces and the caret Anime Ace lacks, is included in this program under the licence below.\n\n${ASCII_FONT_LICENCE.trim()}` +
    `\n\n----\n\nNoto Sans JP, at Bold and cut down to the kana and kanji lettering needs, is included in this program under the licence below.\n\n${JAPANESE_FONT_LICENCE.trim()}`,
);
