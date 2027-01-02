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
  /** Fonts a style can choose besides Anime Ace: the server's fonts folder's and those that come with it. */
  installedFonts: InstalledFont[];
  /** Those of them that come with the server (Comic Neue), offered under a heading of their own. */
  builtInFonts: InstalledFont[];
  /** Letters the block in this style (null: none); its look overrides go, where its text sits stays. */
  applyStyle: (blockId: number, styleId: number | null) => void;
  /**
   * Blocks whose style choice is still waiting to be saved. Their look can't be edited meanwhile: the choice replaces
   * the look when it lands, so an edit made while it waits would be lost.
   */
  choosingStyle: ReadonlySet<number>;
  /** Lets a control's waiting edits be sent before an action; returns the way to unregister. */
  registerFlush: (flush: () => void) => () => void;
  /** Sends the edits waiting and waits for every save under way; rejects if one fails. */
  whenSaved: () => Promise<void>;
  /** Named styles being deleted: the look of a block in one can't be edited until that is done. */
  heldStyles: ReadonlySet<number>;
  /** Holds a style's blocks' look while it is deleted; returns the way to let go. */
  holdStyle: (styleId: number) => () => void;
  /** The moment of a lettering edit, in the order edits and shortcut presses were made (see `afterShortcuts`). */
  editStamp: () => number;
  /**
   * Waits for the shortcut presses made before the moment given: an edit made after a press saves after it (it would
   * otherwise overtake the press waiting on an earlier save), and one made before doesn't wait, which keeps the order.
   */
  afterShortcuts: (stamp: number) => Promise<void>;
  /**
   * How many shortcut presses there have been. A form edit made after a press starts a draft and a save of its own
   * (its save group is this count), rather than joining an edit from before the press that the press waits for.
   */
  pressCount: () => number;
}

export const LetteringContext = createContext<LetteringContextValue>({
  styles: [],
  workspaceId: null,
  installedFonts: [],
  builtInFonts: [],
  applyStyle: () => {},
  choosingStyle: new Set(),
  registerFlush: () => () => {},
  whenSaved: async () => {},
  heldStyles: new Set(),
  holdStyle: () => () => {},
  editStamp: () => 0,
  afterShortcuts: async () => {},
  pressCount: () => 0,
});

export const useLettering = (): LetteringContextValue => useContext(LetteringContext);
