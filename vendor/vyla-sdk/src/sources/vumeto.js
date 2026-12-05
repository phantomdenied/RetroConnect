// lol ik ur in fmhy but fuck it why not add this

import { USER_AGENT } from '../utils/helpers.js';

const BASE_URL = 'https://vumeto.xyz';

const PROVIDERS = [
    { id: 'stream-library', label: 'Astra' },
    { id: 'moviebox-0930', label: 'Orion' },
    { id: 'streamm4u', label: 'Flux' },
    { id: 'uwu', label: 'Kumo' },
];

const PLAYBACK_HEADERS = {
    'User-Agent': USER_AGENT,
    Referer: `${BASE_URL}/`,
    Origin: BASE_URL,
};

function extractSession(html) {
    const match =
        html.match(/<meta[^>]+name=["']vumeto-session["'][^>]+content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']vumeto-session["']/i);
    return match?.[1] || null;
}

function formatQuality(src) {
    const raw = src.label && /\d+p|4k/i.test(src.label)
        ? src.label
        : (src.quality || src.label || 'Auto');
    return /^auto$/i.test(String(raw).trim()) ? 'Auto' : String(raw).trim();
}

export async function getStream(args) {
    const { id, s, e } = args || {};
    if (!id) return null;

    const isTv = s != null && e != null;
    const pageUrl = isTv
        ? `${BASE_URL}/embed/tv/${encodeURIComponent(id)}/${encodeURIComponent(s)}/${encodeURIComponent(e)}`
        : `${BASE_URL}/embed/movie/${encodeURIComponent(id)}`;

    try {
        const pageRes = await fetch(pageUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                Referer: `${BASE_URL}/`,
            },
            signal: AbortSignal.timeout(8000),
        });

        if (!pageRes.ok) return null;
        const html = await pageRes.text();
        const session = extractSession(html);
        if (!session) return null;

        const apiHeaders = {
            'User-Agent': USER_AGENT,
            Accept: '*/*',
            Referer: pageUrl,
            'X-Vumeto-Session': session,
        };

        const results = await Promise.allSettled(
            PROVIDERS.map(async (provider) => {
                const params = new URLSearchParams({
                    type: isTv ? 'tv' : 'movie',
                    id: String(id),
                    ...(isTv ? { season: String(s), episode: String(e) } : {}),
                    provider: provider.id,
                });

                const res = await fetch(`${BASE_URL}/_player/resolve?${params}`, {
                    headers: apiHeaders,
                    signal: AbortSignal.timeout(12000),
                });

                if (!res.ok) return [];
                const data = await res.json().catch(() => null);
                const sources = Array.isArray(data?.sources) ? data.sources : [];

                return sources
                    .filter((src) => src?.url)
                    .map((src) => {
                        const url = src.url.startsWith('http')
                            ? src.url
                            : `${BASE_URL}${src.url.startsWith('/') ? '' : '/'}${src.url}`;
                        const type = src.type === 'application/x-mpegurl' || url.includes('.m3u8')
                            ? 'hls'
                            : url.includes('.mpd')
                                ? 'dash'
                                : 'mp4';

                        return {
                            url,
                            server: `Vumeto · ${provider.label}`,
                            quality: formatQuality(src),
                            type,
                            headers: PLAYBACK_HEADERS,
                        };
                    });
            })
        );

        const seen = new Set();
        const allUrls = [];

        for (const r of results) {
            if (r.status !== 'fulfilled') continue;
            for (const item of r.value) {
                if (!item?.url || seen.has(item.url)) continue;
                seen.add(item.url);
                allUrls.push(item);
            }
        }

        if (!allUrls.length) return null;

        return {
            url: allUrls[0].url,
            headers: allUrls[0].headers,
            allUrls,
        };
    } catch {
        return null;
    }
}