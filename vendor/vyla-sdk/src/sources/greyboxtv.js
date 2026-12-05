import { formatStreamResult, getTmdbMetadata, resolveTmdbKey, USER_AGENT } from '../utils/helpers.js';

const BASE_URL = 'https://greyboxtv.duckdns.org';

export async function getStream(args) {
    const { id, s, e, sdk } = args || {};
    if (!id) return null;

    const isTv = s != null && e != null;

    try {
        const meta = await getTmdbMetadata(id, isTv, resolveTmdbKey(args, sdk));
        const params = new URLSearchParams({
            media: isTv ? 'tv' : 'movie',
            id: String(id),
        });
        if (isTv) {
            params.set('season', String(Number(s) || 1));
            params.set('episode', String(Number(e) || 1));
        }
        if (meta?.title) {
            params.set('title', meta.title);
        }

        const referer = isTv
            ? `${BASE_URL}/tv/watch/${encodeURIComponent(id)}`
            : `${BASE_URL}/movie/watch/${encodeURIComponent(id)}`;

        const res = await fetch(`${BASE_URL}/api/player/sources?${params.toString()}`, {
            headers: {
                'User-Agent': USER_AGENT,
                Accept: 'application/json',
                Referer: referer,
            },
            signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) return null;

        const data = await res.json();
        if (!Array.isArray(data?.sources) || !data.sources.length) return null;

        const sorted = [...data.sources].sort((a, b) => (a?.priority ?? 999) - (b?.priority ?? 999));
        const allUrls = [];

        for (const src of sorted) {
            if (!src?.url || typeof src.url !== 'string') continue;
            const fullUrl = src.url.startsWith('http')
                ? src.url
                : new URL(src.url, BASE_URL).href;

            const type = src.type === 'hls' || src.type === 'dash' || src.type === 'mp4'
                ? src.type
                : (fullUrl.includes('.m3u8') ? 'hls' : (fullUrl.includes('.mpd') ? 'dash' : 'mp4'));

            allUrls.push({
                url: fullUrl,
                server: `GreyboxTV - ${src.label || src.provider || 'Server'}`,
                quality: src.quality || (src.height ? `${src.height}p` : 'Auto'),
                type,
                headers: {
                    'User-Agent': USER_AGENT,
                    Referer: `${BASE_URL}/`,
                    Origin: BASE_URL,
                },
            });
        }

        return formatStreamResult(allUrls);
    } catch {
        return null;
    }
}