import { fetchCloudflare, formatStreamResult, USER_AGENT } from '../utils/helpers.js';

const BASE_URL = 'https://subzero.pw';

function parseJsonResponse(text) {
    if (!text) return null;
    const preMatch = text.match(/<pre[^>]*>([\s\S]*?)<\/pre>/i);
    const raw = preMatch ? preMatch[1] : text;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

export async function getStream(args) {
    const { id, s, e, sdk } = args || {};
    if (!id) return null;

    const isTv = s != null && e != null;
    const url = isTv
        ? `${BASE_URL}/ajax/tvplayer.php?action=sources&provider=febbox&tmdb=${encodeURIComponent(id)}&s=${encodeURIComponent(s)}&e=${encodeURIComponent(e)}`
        : `${BASE_URL}/ajax/movplayer.php?action=sources&provider=febbox&tmdb=${encodeURIComponent(id)}`;
    const referer = isTv
        ? `${BASE_URL}/ajax/tvplayer.php?tmdb=${encodeURIComponent(id)}&s=${encodeURIComponent(s)}&e=${encodeURIComponent(e)}`
        : `${BASE_URL}/ajax/movplayer.php?tmdb=${encodeURIComponent(id)}`;

    const headers = {
        'User-Agent': USER_AGENT,
        Accept: '*/*',
        Referer: referer,
    };

    try {
        let data = null;

        try {
            const res = await fetch(url, {
                headers,
                signal: AbortSignal.timeout(10000),
            });
            if (res.ok) {
                data = parseJsonResponse(await res.text());
            }
        } catch { }

        if (!data && sdk?.flareSolverrUrl) {
            const cf = await fetchCloudflare(sdk, url, { headers });
            if (cf?.response) {
                data = parseJsonResponse(cf.response);
            }
        }

        if (!Array.isArray(data?.sources) || !data.sources.length) return null;

        const allUrls = data.sources
            .filter(src => src && typeof src.file === 'string' && src.file.startsWith('http'))
            .map(src => {
                const mime = String(src.type || '').toLowerCase();
                const type = mime.includes('mpegurl') || src.file.includes('.m3u8')
                    ? 'hls'
                    : (mime.includes('dash') || src.file.includes('.mpd') ? 'dash' : 'mp4');

                return {
                    url: src.file,
                    server: `SubZero - ${src.label || src.provider || 'Server'}`,
                    quality: src.label || 'Auto',
                    type,
                    headers: {
                        'User-Agent': USER_AGENT,
                        Referer: `${BASE_URL}/`,
                        Origin: BASE_URL,
                    },
                };
            });

        return formatStreamResult(allUrls);
    } catch {
        return null;
    }
}