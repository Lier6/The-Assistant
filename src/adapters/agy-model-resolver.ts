export interface AgyModelCatalogEntry {
  slug: string;
  displayName: string;
}

export type AgyModelResolutionSource =
  | 'none'
  | 'catalog_direct'
  | 'direct_explicit';

export interface AgyModelResolution {
  requestedModel?: string;
  resolvedModel?: string;
  source: AgyModelResolutionSource;
}

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const SPINNER_CHARS_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g;
const MODELS_HEADER_RE = /^(?:fetching available models|available models:)/i;

/**
 * Parses `agy models` stdout formatted as `<slug><TAB><display name>`,
 * stripping ANSI codes/spinners and ignoring header lines.
 */
export function parseAgyModelsOutput(rawStdout: string): AgyModelCatalogEntry[] {
  const cleaned = rawStdout
    .replace(ANSI_ESCAPE_RE, '')
    .replace(SPINNER_CHARS_RE, '')
    .replace(/\r/g, '\n');

  const seenSlugs = new Set<string>();
  const entries: AgyModelCatalogEntry[] = [];

  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.trim();
    if (!line || MODELS_HEADER_RE.test(line)) continue;
    const tabIdx = line.indexOf('\t');
    if (tabIdx === -1) continue;

    const slug = line.slice(0, tabIdx).trim();
    const displayName = line.slice(tabIdx + 1).trim();
    if (!slug || !displayName) continue;

    const slugKey = slug.toLowerCase();
    if (seenSlugs.has(slugKey)) continue;
    seenSlugs.add(slugKey);
    entries.push({ slug, displayName });
  }

  return entries;
}

export function findCatalogModel(
  catalog: readonly AgyModelCatalogEntry[],
  candidate: string,
): AgyModelCatalogEntry | undefined {
  const needle = candidate.trim().toLowerCase();
  if (!needle) return undefined;
  return catalog.find(
    (entry) =>
      entry.slug.toLowerCase() === needle ||
      entry.displayName.toLowerCase() === needle,
  );
}

/**
 * Passes through a concrete model identifier received from the-core or
 * explicit task input. Matches against the `agy models` catalog when available,
 * otherwise forwards the requested model verbatim. Only omits `--model` when empty.
 */
export function resolveAgyModelSelection(input: {
  requestedModel?: string;
  catalog: readonly AgyModelCatalogEntry[] | null;
}): AgyModelResolution {
  const requested = input.requestedModel?.trim();
  if (!requested) {
    return { source: 'none' };
  }

  if (input.catalog !== null) {
    const hit = findCatalogModel(input.catalog, requested);
    if (hit) {
      return {
        requestedModel: requested,
        resolvedModel: hit.displayName,
        source: 'catalog_direct',
      };
    }
  }

  return {
    requestedModel: requested,
    resolvedModel: requested,
    source: 'direct_explicit',
  };
}
