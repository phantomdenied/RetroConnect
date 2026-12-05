import { resolveImdbId, resolveTmdbKey, USER_AGENT } from '../utils/helpers.js';

const BASE_URL = 'https://fli.cx';
const HEADERS = {
    Origin: 'https://fli.cx',
    Referer: 'https://fli.cx/',
    'User-Agent': USER_AGENT,
};

export async function getStream(args) {
    const { id, s, e, sdk } = args || {};
    const isTv = s != null && e != null;

    try {
        const imdbId = await resolveImdbId(id, isTv, resolveTmdbKey(args, sdk));
        if (!imdbId) return null;

        const sourcesUrl = isTv
            ? `${BASE_URL}/api/sources/${imdbId}?s=${s}&e=${e}`
            : `${BASE_URL}/api/sources/${imdbId}`;

        const res = await fetch(sourcesUrl, {
            headers: HEADERS,
            signal: AbortSignal.timeout(8000),
        });

        if (!res.ok) return null;

        const data = await res.json().catch(() => null);
        const sourcesList = Array.isArray(data?.sources) ? data.sources : [];
        if (!sourcesList.length) return null;

        const allUrls = [];
        const seen = new Set();

        for (const item of sourcesList) {
            if (!item?.src || item.has === false) continue;
            let streamUrl = item.src.trim();
            if (streamUrl.startsWith('/')) {
                streamUrl = `${BASE_URL}${streamUrl}`;
            }

            if (seen.has(streamUrl)) continue;
            seen.add(streamUrl);

            allUrls.push({
                url: streamUrl,
                server: `Fli - ${item.name || 'Direct'}`,
                quality: item.quality || 'Auto',
                type: streamUrl.includes('.m3u8') ? 'hls' : 'mp4',
                headers: HEADERS,
            });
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