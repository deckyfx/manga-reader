/**
 * Licences that have to travel with what they cover. They are part of the code, like the fonts themselves, so every way
 * the server is handed on — the bare executable, its archive, the Docker image — carries them without being told to.
 */
import ofl from "../../assets/fonts/dela-gothic-one/OFL.txt" with { type: "text" };

/** The symbol font's copyright notice and licence. The OFL asks for both in every copy of the font. */
export const SYMBOL_FONT_LICENCE: string = ofl;

/** What `--licenses` prints. */
export const printLicences = (): void => console.log(
  `Dela Gothic One, cut down to the symbols lettering needs, is included in this program under the licence below.\n\n${SYMBOL_FONT_LICENCE.trim()}`,
);
