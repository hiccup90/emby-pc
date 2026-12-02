import type { EmbyItem, EmbyPerson } from "./contract";

type ArtworkKind = "Primary" | "Thumb" | "Backdrop" | "Logo";

type ArtworkSource = Pick<EmbyItem, "posterUrl" | "thumbUrl" | "backdropUrl">;

/**
 * The URL the backend already resolved for this item.
 *
 * Emby only reports image *tags*; the Rust layer turns them into absolute URLs
 * (with the session's api_key) once per response, so the UI never has to ask
 * for them one at a time.
 */
export function artworkUrl(item: ArtworkSource, imageType: ArtworkKind): string | null {
  const url =
    imageType === "Primary"
      ? item.posterUrl
      : imageType === "Thumb"
        ? item.thumbUrl
        : imageType === "Backdrop"
          ? item.backdropUrl
          : null;
  return url && url.trim() ? url : null;
}

/**
 * The artwork for a card/hero, in the order the product fixed: a wide still
 * first, then the 16:9 thumbnail, then the poster.
 *
 * `landscape` is the deliberate exception used by 16:9 cards, which prefer the
 * Thumb (already cropped 16:9) over a Backdrop.
 */
export function artworkFor(
  item: Pick<DecoratedItem, "posterUrl" | "thumbUrl" | "backdropUrl">,
  shape: "wide" | "landscape" = "wide",
): string | null {
  if (shape === "landscape") return item.thumbUrl ?? item.backdropUrl ?? item.posterUrl ?? null;
  return item.backdropUrl ?? item.thumbUrl ?? item.posterUrl ?? null;
}

export type DecoratedItem<T extends EmbyItem = EmbyItem> = T & {
  posterUrl: string | null;
  thumbUrl: string | null;
  backdropUrl: string | null;
  /** Episode-only: the series/season backdrop Emby inherits for it. */
  parentBackdropUrl: string | null;
};

/** Copy the backend's URLs onto the item in the shape the cards expect. */
export function decorateItem<T extends EmbyItem>(item: T): DecoratedItem<T> {
  return {
    ...item,
    posterUrl: artworkUrl(item, "Primary"),
    thumbUrl: artworkUrl(item, "Thumb"),
    backdropUrl: artworkUrl(item, "Backdrop"),
    parentBackdropUrl: item.parentBackdropUrl ?? null,
  };
}

/** Decorate a list of raw items (search results, actor works, home rows). */
export function decorateItems<T extends EmbyItem>(items: T[]): DecoratedItem<T>[] {
  return items.map(decorateItem);
}

/** Photo URLs by person id, straight from the item response. */
export function personPhotoUrls(people: EmbyPerson[]): Record<string, string> {
  const entries = people
    .filter((person): person is EmbyPerson & { id: string; imageUrl: string } =>
      Boolean(person.id && person.imageUrl),
    )
    .map((person) => [person.id, person.imageUrl] as [string, string]);
  return Object.fromEntries(entries);
}
