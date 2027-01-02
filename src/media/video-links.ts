/** Finds YouTube, Facebook and TikTok video links in a message and resolves their short forms. */

export const MAX_VIDEO_LINKS_PER_MESSAGE = 2;

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
/** Facebook only serves the page with the video to requests that look like a page visit. */
const PAGE_HEADERS: Readonly<Record<string, string>> = {
  'User-Agent': BROWSER_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.5',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
};
const MAX_REDIRECTS = 4;
const REDIRECT_TIMEOUT_MS = 15_000;

export type VideoSite = 'youtube' | 'facebook' | 'tiktok';

const SITE_DOMAINS: ReadonlyArray<readonly [string, VideoSite]> = [
  ['youtube.com', 'youtube'],
  ['youtu.be', 'youtube'],
  ['facebook.com', 'facebook'],
  ['fb.watch', 'facebook'],
  ['tiktok.com', 'tiktok'],
];

/** The site of an https URL on the default port, or null when it is not one of the supported sites. */
export function videoSite(url: URL): VideoSite | null {
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  return SITE_DOMAINS.find(([domain]) => host === domain || host.endsWith(`.${domain}`))?.[1] ?? null;
}

function isVideoPage(url: URL, site: VideoSite): boolean {
  const host = url.hostname.toLowerCase();
  const p = url.pathname;
  if (site === 'youtube') {
    return host === 'youtu.be' ? p.length > 1 : (p === '/watch' && url.searchParams.has('v')) || /^\/(shorts|live)\/[^/]+/.test(p);
  }
  if (site === 'facebook') {
    return host === 'fb.watch'
      ? p.length > 1
      : (/^\/watch\/?$/.test(p) && url.searchParams.has('v'))
        || /^\/(?:reel|share\/[vr])\/[^/]+/.test(p)
        || /^\/[^/]+\/videos\/[^/]+/.test(p);
  }
  return /^v[mt]\.tiktok\.com$/.test(host) ? p.length > 1 : /^\/@[^/]+\/video\/\d+|^\/t\/[^/]+/.test(p);
}

/** Video links of a message in order. Links inside code are left alone: those are about code, not to be watched. */
export function findVideoLinks(text: string): string[] {
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ');
  const found = new Set<string>();
  for (const [raw] of prose.matchAll(/https?:\/\/[^\s<>"'|\\^{}]+/gi)) {
    let url: URL;
    try {
      url = new URL(raw.replace(/[)\].,;:!?*_~]+$/, '').replace(/^http:/i, 'https:'));
    } catch {
      continue;
    }
    const site = videoSite(url);
    if (site && isVideoPage(url, site)) found.add(url.toString());
  }
  return [...found];
}

function isFacebookGroupPost(url: URL, site: VideoSite): boolean {
  if (site !== 'facebook') return false;
  const host = url.hostname.toLowerCase();
  if (host !== 'facebook.com' && !host.endsWith('.facebook.com')) return false;
  return /^\/groups\/[^/]+\/(?:permalink|posts)\/[^/]+\/?$/.test(url.pathname);
}

/** The page a redirect leads to, or null when the response is not one. Every hop must stay on a video page. */
function nextVideoPage(res: Response, from: URL): URL | null {
  const location = res.headers.get('location');
  if (res.status < 300 || res.status > 399 || !location) return null;
  const next = new URL(location, from);
  const site = videoSite(next);
  // A dead or private link is sent to the login or home page.
  if (
    !site
    || (next.hostname.toLowerCase() === 'fb.watch' && /^\/groups(?:\/|$)/i.test(next.pathname))
    || (!isVideoPage(next, site) && !isFacebookGroupPost(next, site))
  ) {
    throw new Error('the link does not lead to a public video');
  }
  return next;
}

/** Opens a video page. Redirects are followed by hand so that they cannot leave the supported sites. */
export async function openVideoPage(link: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<Response> {
  let url = new URL(link);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetchImpl(url, { headers: PAGE_HEADERS, redirect: 'manual', signal });
    const next = nextVideoPage(res, url);
    if (!next) return res;
    await res.body?.cancel().catch(() => {});
    url = next;
  }
  throw new Error('too many redirects');
}

/** The full address behind a short or share link; other links are returned as they are. */
export async function resolveVideoLink(link: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  let url = new URL(link);
  for (let hop = 0; hop < MAX_REDIRECTS; hop += 1) {
    const short = /^(?:fb\.watch|v[mt]\.tiktok\.com)$/i.test(url.hostname) || /^\/(?:share|t)\//.test(url.pathname);
    if (!short) break;
    const res = await fetchImpl(url, {
      headers: PAGE_HEADERS,
      redirect: 'manual',
      signal: AbortSignal.timeout(REDIRECT_TIMEOUT_MS),
    });
    const next = nextVideoPage(res, url);
    await res.body?.cancel().catch(() => {});
    if (!next) break;
    url = next;
  }
  return url.toString();
}

/** Direct MP4 address in a Facebook page, or null. Used when yt-dlp cannot read the page. */
export function findFacebookVideoUrl(html: string): string | null {
  for (const quality of ['sd', 'hd']) {
    const raw = new RegExp(`"browser_native_${quality}_url":("(?:[^"\\\\]|\\\\.)*")`).exec(html)?.[1];
    if (!raw) continue;
    try {
      const url = new URL(JSON.parse(raw) as string);
      if (url.protocol === 'https:' && !url.port && url.hostname.endsWith('.fbcdn.net')) return url.toString();
    } catch {
      // Not a URL: try the other quality.
    }
  }
  return null;
}
