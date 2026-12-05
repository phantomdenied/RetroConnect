import { fetchJson, getTmdbMetadata, resolveTmdbKey, USER_AGENT } from '../utils/helpers.js';

const BASE_URL = 'https://driftly.live';

function parseQuality(item) {
    if (item?.quality?.height) return `${item.quality.height}p`;
    if (Array.isArray(item?.qualities) && item.qualities[0]?.height) {
        return `${item.qualities[0].height}p`;
    }
    const qMatch = item?.url?.match(/quality=(\d+p|4K)/i);
    if (qMatch) return qMatch[1];
    const resMatch = item?.url?.match(/\/(1080|720|480|360)\//);
    if (resMatch) return `${resMatch[1]}p`;
    return 'Auto';
}

export async function getStream(args) {
    const { id, s, e, sdk } = args || {};
    const isTv = s != null && e != null;

    try {
        const meta = await getTmdbMetadata(id, isTv, resolveTmdbKey(args, sdk));
        const title = meta?.title || '';
        const year = meta?.year || '';
        const imdbId = meta?.imdbId || '';

        const params = new URLSearchParams({
            type: isTv ? 'tv' : 'movie',
            id: String(id),
            ...(isTv ? { season: String(s), episode: String(e) } : {}),
            ...(title ? { title } : {}),
            ...(year ? { year: String(year) } : {}),
            ...(imdbId ? { imdbId } : {}),
        });

        const referer = isTv
            ? `${BASE_URL}/watch/tv/${id}?s=${s}&e=${e}`
            : `${BASE_URL}/watch/movie/${id}`;

        const headers = {
            'User-Agent': USER_AGENT,
            Referer: referer,
            'x-driftly': '1',
            Accept: '*/*',
        };

        const url = `${BASE_URL}/api/stream/resolve?${params.toString()}`;
        const data = await fetchJson(url, { headers });

        if (!Array.isArray(data) || !data.length) return null;

        const allUrls = [];
        const seen = new Set();

        for (const item of data) {
            const streamUrl = item?.url;
            if (!streamUrl || seen.has(streamUrl)) continue;
            seen.add(streamUrl);

            const quality = parseQuality(item);
            const serverName = item?.language ? `Driftly (${item.language})` : 'Driftly';

            allUrls.push({
                url: streamUrl,
                server: serverName,
                quality,
                type: item.type || (streamUrl.includes('.m3u8') ? 'hls' : 'mp4'),
                headers: {
                    'User-Agent': USER_AGENT,
                    Referer: `${BASE_URL}/`,
                },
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