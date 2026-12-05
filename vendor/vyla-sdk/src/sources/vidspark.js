import { USER_AGENT, fetchJson, fetchText } from '../utils/helpers.js';

const BASE_URL = 'https://vidspark.to';
const PLAYER_KEY = '3a67e8866ae1d2bb9e81fe7f73315a56eb3bdf5e3e755c7554c8be6910aa6b13';

const PLAYBACK_HEADERS = {
    'User-Agent': USER_AGENT,
    Referer: `${BASE_URL}/`,
    Origin: BASE_URL,
};

async function resolveHlsVariants(masterUrl, headers) {
    try {
        const text = await fetchText(masterUrl, {
            headers,
            signal: AbortSignal.timeout(5000),
        });
        if (!text || !text.includes('#EXTM3U') || !text.includes('#EXT-X-STREAM-INF')) {
            return null;
        }

        const baseUrl = masterUrl.substring(0, masterUrl.lastIndexOf('/') + 1);
        const lines = text.split('\n').map(l => l.trim());
        const variants = [];

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.startsWith('#EXT-X-STREAM-INF:')) {
                let quality = 'Auto';
                const resMatch = line.match(/RESOLUTION=\d+x(\d+)/i);
                if (resMatch) quality = `${resMatch[1]}p`;

                const nextLine = lines[i + 1];
                if (nextLine && !nextLine.startsWith('#')) {
                    const fullUrl = nextLine.startsWith('http') ? nextLine : `${baseUrl}${nextLine}`;
                    variants.push({ url: fullUrl, quality });
                }
            }
        }

        return variants.length ? variants : null;
    } catch {
        return null;
    }
}

function parseQualityNumber(q) {
    const m = String(q).match(/\d+/);
    return m ? parseInt(m[0], 10) : 0;
}

export async function getStream(args) {
    const { id, s, e } = args || {};
    if (!id) return null;

    const isTv = s != null && e != null;
    const targetUrl = isTv
        ? `${BASE_URL}/api/vidora/v1/tv/${id}/${s}/${e}`
        : `${BASE_URL}/api/vidora/v1/movie/${id}`;

    const referer = isTv
        ? `${BASE_URL}/tv/${id}/${s}/${e}`
        : `${BASE_URL}/movie/${id}`;

    const headers = {
        'User-Agent': USER_AGENT,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: referer,
        Origin: BASE_URL,
        'x-player-key': PLAYER_KEY,
    };

    try {
        const data = await fetchJson(targetUrl, {
            headers,
            signal: AbortSignal.timeout(args?.config?.timeout || 25000),
        });

        if (!data?.result || !Array.isArray(data.sources) || !data.sources.length) {
            return null;
        }

        const allUrls = [];
        const seen = new Set();

        for (const sourceItem of data.sources) {
            const streamUrl = sourceItem?.url;
            if (!streamUrl || typeof streamUrl !== 'string' || !streamUrl.startsWith('http')) {
                continue;
            }

            const serverLabel = sourceItem.source
                ? sourceItem.source.charAt(0).toUpperCase() + sourceItem.source.slice(1)
                : 'Direct';

            if (streamUrl.includes('.m3u8')) {
                const variants = await resolveHlsVariants(streamUrl, PLAYBACK_HEADERS);
                if (variants && variants.length) {
                    for (const v of variants) {
                        if (seen.has(v.url)) continue;
                        seen.add(v.url);

                        allUrls.push({
                            url: v.url,
                            server: `VidSpark - ${serverLabel} (${v.quality})`,
                            quality: v.quality,
                            type: 'hls',
                            headers: PLAYBACK_HEADERS,
                        });
                    }
                }
            }

            if (!seen.has(streamUrl)) {
                seen.add(streamUrl);
                allUrls.push({
                    url: streamUrl,
                    server: `VidSpark - ${serverLabel}`,
                    quality: 'Auto',
                    type: streamUrl.includes('.m3u8') ? 'hls' : (streamUrl.includes('.mpd') ? 'dash' : 'mp4'),
                    headers: PLAYBACK_HEADERS,
                });
            }
        }

        if (!allUrls.length) return null;

        allUrls.sort((a, b) => parseQualityNumber(b.quality) - parseQualityNumber(a.quality));

        return {
            url: allUrls[0].url,
            headers: allUrls[0].headers,
            allUrls,
        };
    } catch {
        return null;
    }
}