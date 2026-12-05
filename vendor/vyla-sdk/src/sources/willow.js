const BASE_URL = 'https://willowmovies.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

const HEADERS = {
    'User-Agent': UA,
    Referer: `${BASE_URL}/`,
    Origin: BASE_URL,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
};

const PLAYBACK_HEADERS = {
    'User-Agent': UA,
    Referer: `${BASE_URL}/`,
    Origin: BASE_URL,
};

function extractStreams(data, fallbackName) {
    const list = [];
    if (!data) return list;

    const serverName = data.source?.name || data.source?.id || fallbackName || 'Default';

    if (Array.isArray(data.qualities) && data.qualities.length > 0) {
        for (const item of data.qualities) {
            if (!item?.url) continue;

            let quality = item.quality ? String(item.quality).trim() : 'Auto';
            if (quality === '0p') quality = 'Auto';
            else if (/^\d+$/i.test(quality)) quality = `${quality}p`;

            const type = item.type || (item.url.includes('.m3u8')
                ? 'hls'
                : item.url.includes('.mpd')
                    ? 'dash'
                    : item.url.includes('.mkv')
                        ? 'mkv'
                        : 'mp4');

            list.push({
                url: item.url,
                server: `Willow - ${serverName}`,
                quality,
                type,
                headers: PLAYBACK_HEADERS,
            });
        }
    }

    if (data.src) {
        const type = data.type || (data.src.includes('.m3u8')
            ? 'hls'
            : data.src.includes('.mpd')
                ? 'dash'
                : data.src.includes('.mkv')
                    ? 'mkv'
                    : 'mp4');

        list.push({
            url: data.src,
            server: `Willow - ${serverName}`,
            quality: 'Auto',
            type,
            headers: PLAYBACK_HEADERS,
        });
    }

    return list;
}

export async function getStream(args) {
    const { id, s, e } = args || {};
    if (!id) return null;

    const isTv = s != null && e != null;
    const baseQuery = isTv
        ? `id=${encodeURIComponent(id)}&type=tv&s=${encodeURIComponent(s)}&e=${encodeURIComponent(e)}`
        : `id=${encodeURIComponent(id)}&type=movie`;

    try {
        const initialRes = await fetch(`${BASE_URL}/api/stream?${baseQuery}`, {
            headers: HEADERS,
            signal: AbortSignal.timeout(10000),
        });

        if (!initialRes.ok) return null;
        const initialData = await initialRes.json().catch(() => null);
        if (!initialData) return null;

        const allUrls = [];
        const seen = new Set();

        const initialStreams = extractStreams(initialData);
        for (const item of initialStreams) {
            if (!item?.url || seen.has(item.url)) continue;
            seen.add(item.url);
            allUrls.push(item);
        }

        const currentSourceId = initialData.source?.id;
        const extraSources = Array.isArray(initialData.sources)
            ? initialData.sources.filter(src => src?.id && src.id !== currentSourceId)
            : [];

        if (extraSources.length > 0) {
            const extraResults = await Promise.allSettled(
                extraSources.map(async src => {
                    const res = await fetch(`${BASE_URL}/api/stream?${baseQuery}&source=${encodeURIComponent(src.id)}`, {
                        headers: HEADERS,
                        signal: AbortSignal.timeout(8000),
                    });
                    if (!res.ok) return null;
                    const data = await res.json().catch(() => null);
                    return { src, data };
                })
            );

            for (const r of extraResults) {
                if (r.status !== 'fulfilled' || !r.value?.data) continue;
                const streams = extractStreams(r.value.data, r.value.src.name || r.value.src.id);
                for (const item of streams) {
                    if (!item?.url || seen.has(item.url)) continue;
                    seen.add(item.url);
                    allUrls.push(item);
                }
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