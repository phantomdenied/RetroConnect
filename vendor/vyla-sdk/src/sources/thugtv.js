import { fetchJson } from '../utils/helpers.js';

const BASE_URL = 'https://thugtv.online';
const API_BASE = 'https://api.thugtv.online/api';

export async function getStream(args) {
    const { id, s, e } = args || {};
    const isTv = s != null && e != null;
    const path = isTv ? `/stream/tv/${id}/${s}/${e}` : `/stream/movie/${id}`;
    const mainUrl = `${API_BASE}${path}`;

    const headers = {
        Accept: 'application/json',
        Referer: `${BASE_URL}/`,
        Origin: BASE_URL,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
    };

    const res = await fetchJson(mainUrl, { headers }).catch(() => null);
    if (!res || !Array.isArray(res.sources) || !res.sources.length) return null;

    const allUrls = [];

    for (const src of res.sources) {
        if (src.type === 'embed') continue;

        if (src.url && src.url.startsWith('http')) {
            allUrls.push({
                url: src.url,
                server: `ThugTV - ${src.name || src.label || 'Direct'} (${src.quality || 'Auto'})`,
                quality: src.quality || 'Auto',
                type: src.url.includes('.m3u8') ? 'hls' : 'mp4',
                headers: {
                    Referer: `${BASE_URL}/`,
                    Origin: BASE_URL,
                },
            });
            continue;
        }

        if (src.resolvePath) {
            const cleanPath = src.resolvePath.startsWith('/') ? src.resolvePath : `/${src.resolvePath}`;
            const resolveUrl = `${BASE_URL}/api${cleanPath}`;

            try {
                const resolved = await fetchJson(resolveUrl, { headers });
                const directUrl = resolved?.source?.url;
                if (directUrl && directUrl.startsWith('http')) {
                    allUrls.push({
                        url: directUrl,
                        server: `ThugTV - ${resolved.source.name || resolved.source.label || src.name || 'Direct'}`,
                        quality: resolved.source.quality || src.quality || 'Auto',
                        type: directUrl.includes('.m3u8') ? 'hls' : 'mp4',
                        headers: {
                            Referer: `${BASE_URL}/`,
                            Origin: BASE_URL,
                        },
                    });
                }
            } catch { }
        }
    }

    if (!allUrls.length) return null;

    return {
        url: allUrls[0].url,
        headers: allUrls[0].headers,
        allUrls,
    };
}