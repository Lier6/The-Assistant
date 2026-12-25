export interface AgyModelCatalogEntry {
  slug: string;
  displayName: string;
}

export type AgyModelResolutionSource =
  | 'none'
  | 'catalog_direct'
  | 'catalog_normalized'
  | 'direct_explicit';

export interface AgyModelResolution {
  requestedModel?: string;
  resolvedModel?: string;
  source: AgyModelResolutionSource;
}

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const SPINNER_CHARS_RE = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g;
const MODELS_HEADER_RE = /^(?:fetching available models|available models:)/i;
const EFFORT_LEVEL_TOKENS = new Set(['xhigh', 'high', 'medium', 'low', 'lite']);
const VERSION_TOKEN_RE = /^v?\d+(?:\.\d+)*$/i;

interface StructuralModelSignature {
  coreKey: string;
  effort?: string;
}

function extractStructuralSignature(raw: string): StructuralModelSignature | null {
  const tokens = raw
    .toLowerCase()
    .replace(/[()[\]/_.:-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const coreTokens: string[] = [];
  let effort: string | undefined;

  for (const tok of tokens) {
    if (VERSION_TOKEN_RE.test(tok)) {
      continue;
    }
    if (!effort && EFFORT_LEVEL_TOKENS.has(tok)) {
      effort = tok;
      continue;
    }
    coreTokens.push(tok);
  }

  if (coreTokens.length === 0) return null;
  return {
    coreKey: coreTokens.join('-'),
    ...(effort ? { effort } : {}),
  };
}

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

export function findNormalizedCatalogModel(
  catalog: readonly AgyModelCatalogEntry[],
  candidate: string,
): AgyModelCatalogEntry | undefined {
  const targetSig = extractStructuralSignature(candidate);
  if (!targetSig) return undefined;

  const matches = catalog.filter((entry) => {
    const slugSig = extractStructuralSignature(entry.slug);
    const dispSig = extractStructuralSignature(entry.displayName);
    const matchSig = (sig: StructuralModelSignature | null): boolean => {
      if (!sig || sig.coreKey !== targetSig.coreKey) return false;
      return (sig.effort ?? '') === (targetSig.effort ?? '');
    };
    return matchSig(slugSig) || matchSig(dispSig);
  });

  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Generation-agnostic model resolver:
 * 1) Exact match against `agy models` slug/displayName (`catalog_direct`),
 * 2) Unambiguous structural version/punctuation-normalized match (`catalog_normalized`),
 * 3) Verbatim pass-through (`direct_explicit`). Only omits `--model` when empty (`none`).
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
    const normalizedHit = findNormalizedCatalogModel(input.catalog, requested);
    if (normalizedHit) {
      return {
        requestedModel: requested,
        resolvedModel: normalizedHit.displayName,
        source: 'catalog_normalized',
      };
    }
  }

  return {
    requestedModel: requested,
    resolvedModel: requested,
    source: 'direct_explicit',
  };
}
