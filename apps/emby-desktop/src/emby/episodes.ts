import { embyItems, withTimeout } from "./client";
import type { EmbyItem, EmbySession } from "./contract";

const PAGE_SIZE = 500;

// The detail page and player share the same ordered run, including in-flight
// requests. A fresh login has a new session object even for the same user.
const runs = new Map<string, Promise<EmbyItem[]>>();
let owner: EmbySession | null = null;

export function clearEpisodeRunCache(): void {
  owner = null;
  runs.clear();
}

export function fetchEpisodeRun(
  session: EmbySession,
  seriesId: string,
  force = false,
): Promise<EmbyItem[]> {
  if (owner !== session) {
    runs.clear();
    owner = session;
  }
  const cached = runs.get(seriesId);
  if (cached && !force) return cached;

  const pending: Promise<EmbyItem[]> = loadPages(seriesId, () => runs.get(seriesId) === pending);
  runs.set(seriesId, pending);
  void pending.catch(() => {
    if (runs.get(seriesId) === pending) runs.delete(seriesId);
  });
  return pending;
}

async function loadPages(seriesId: string, isCurrent: () => boolean): Promise<EmbyItem[]> {
  const episodes: EmbyItem[] = [];
  const ids = new Set<string>();
  let startIndex = 0;
  while (true) {
    const page = await withTimeout(embyItems({
      parentId: seriesId,
      includeItemTypes: "Episode",
      recursive: true,
      sortBy: "ParentIndexNumber,IndexNumber",
      limit: PAGE_SIZE,
      startIndex,
    }));
    // Never request another page with the credentials of a later login.
    if (!isCurrent()) return [];
    const previous = episodes.length;
    for (const item of page.items) {
      if (ids.has(item.id)) continue;
      ids.add(item.id);
      episodes.push(item);
    }
    // Some servers clamp Limit, omit TotalRecordCount or ignore StartIndex.
    // Advance by rows actually consumed, not by the request size or unique ids.
    if (episodes.length === previous) break;
    startIndex += page.items.length;
    if (page.totalRecordCount > 0 && startIndex >= page.totalRecordCount) break;
  }
  return episodes;
}
