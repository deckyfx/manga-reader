/**
 * What every lettering control in the page editor needs besides its block: the named styles the page can use, the
 * installed fonts, and how to put a block in a style. Given once by the editor rather than passed through the block
 * list, the sound-effect rows and the floating panel.
 */
import { createContext, useContext } from "react";
import type { InstalledFont, NamedStyle } from "../../api";

export interface LetteringContextValue {
  /** The page's workspace's styles, and any its blocks use from elsewhere. */
  styles: NamedStyle[];
  /** The page's workspace; null for a loose page, which has no styles of its own. */
  workspaceId: number | null;
  /** Fonts in the server's fonts folder. */
  installedFonts: InstalledFont[];
  /** Letters the block in this style (null: none); its look overrides go, where its text sits stays. */
  applyStyle: (blockId: number, styleId: number | null) => void;
  /**
   * Blocks whose style choice is still waiting to be saved. Their look can't be edited meanwhile: the choice replaces
   * the look when it lands, so an edit made while it waits would be lost.
   */
  choosingStyle: ReadonlySet<number>;
  /** Lets a control's waiting edits be sent before an action; returns the way to unregister. */
  registerFlush: (flush: () => void) => () => void;
}

export const LetteringContext = createContext<LetteringContextValue>({
  styles: [],
  workspaceId: null,
  installedFonts: [],
  applyStyle: () => {},
  choosingStyle: new Set(),
  registerFlush: () => () => {},
});

export const useLettering = (): LetteringContextValue => useContext(LetteringContext);
