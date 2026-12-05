const BASE_URL = 'https://vidbolt.xyz';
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

export async function getStream(args) {
    const { id, s, e } = args || {};
    if (!id) return null;

    const isTv = s != null && e != null;
    const targetUrl = isTv
        ? `${BASE_URL}/api/resolve?type=tv&id=${encodeURIComponent(id)}&season=${encodeURIComponent(s)}&episode=${encodeURIComponent(e)}`
        : `${BASE_URL}/api/resolve?type=movie&id=${encodeURIComponent(id)}`;

    try {
        const res = await fetch(targetUrl, {
            headers: HEADERS,
            signal: AbortSignal.timeout(args?.config?.timeout || 25000),
        });

        if (!res.ok) return null;
        const data = await res.json().catch(() => null);
        if (!data?.stream) return null;

        const serverName = data.stream.server
            ? data.stream.server.charAt(0).toUpperCase() + data.stream.server.slice(1)
            : 'Direct';

        const allUrls = [];
        const seen = new Set();

        if (Array.isArray(data.stream.sources)) {
            for (const item of data.stream.sources) {
                if (!item?.url || seen.has(item.url)) continue;
                seen.add(item.url);

                let quality = item.quality ? String(item.quality).trim() : 'Auto';
                if (/^\d+$/i.test(quality)) quality = `${quality}p`;

                const type = item.kind || (item.url.includes('.m3u8')
                    ? 'hls'
                    : item.url.includes('.mpd')
                        ? 'dash'
                        : 'mp4');

                allUrls.push({
                    url: item.url,
                    server: `VidBolt - ${serverName}`,
                    quality,
                    type,
                    headers: PLAYBACK_HEADERS,
                });
            }
        }

        if (data.stream.url && !seen.has(data.stream.url)) {
            seen.add(data.stream.url);
            const type = data.stream.kind || (data.stream.url.includes('.m3u8')
                ? 'hls'
                : data.stream.url.includes('.mpd')
                    ? 'dash'
                    : 'mp4');

            allUrls.push({
                url: data.stream.url,
                server: `VidBolt - ${serverName}`,
                quality: data.stream.quality || 'Auto',
                type,
                headers: PLAYBACK_HEADERS,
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