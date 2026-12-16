/** A card on the factory's board: a page in the Notion database. */
export type Card = { id: string; shortLink: string; name: string; desc: string; url: string };

/**
 * What the factory needs from a board. Notion implements it today; the
 * pipeline only knows this interface, so tests use an in-memory board and
 * another tracker would be one more adapter.
 */
export interface Board {
  cards(list: string): Promise<Card[]>;
  move(cardId: string, list: string): Promise<void>;
  comment(cardId: string, text: string): Promise<void>;
  /** Keeps the final report in the card itself, so the board doubles as the build log. */
  report?(cardId: string, markdown: string): Promise<void>;
}
