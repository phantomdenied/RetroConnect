import { formatStreamResult, USER_AGENT } from '../utils/helpers.js';

const BASE_URL = 'https://fmov.my';

function isEmbedUrl(url) {
    if (!url || typeof url !== 'string') return true;
    const trimmed = url.trim();
    return !trimmed || trimmed.includes('/embed/') || trimmed.includes('/embed?') || trimmed.includes('cinesrc.st/embed');
}

function unwrapProxyUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    try {
        const full = rawUrl.startsWith('/') ? `${BASE_URL}${rawUrl}` : rawUrl;
        const parsed = new URL(full);
        if (parsed.pathname.includes('/api/proxy') && parsed.searchParams.has('url')) {
            const targetUrl = parsed.searchParams.get('url');
            if (!targetUrl || !targetUrl.startsWith('http')) return null;
            const origin = parsed.searchParams.get('origin');
            const referer = parsed.searchParams.get('referer');
            const headers = { 'User-Agent': USER_AGENT };
            if (origin) headers.Origin = origin;
            if (referer) headers.Referer = referer;
            return { url: targetUrl, headers };
        }
        if (!full.startsWith('http')) return null;
        return {
            url: full,
            headers: {
                'User-Agent': USER_AGENT,
                Referer: `${BASE_URL}/`,
                Origin: BASE_URL,
            },
        };
    } catch {
        return null;
    }
}

function extractQuality(label) {
    const s = String(label || '');
    if (/2160p?|4k/i.test(s)) return '2160p';
    if (/1440p?|2k/i.test(s)) return '1440p';
    if (/1080p?/i.test(s)) return '1080p';
    if (/720p?/i.test(s)) return '720p';
    if (/480p?/i.test(s)) return '480p';
    if (/360p?/i.test(s)) return '360p';
    return 'Auto';
}

async function fetchProviders(type, headers) {
    try {
        const res = await fetch(`${BASE_URL}/api/stream/providers?type=${type}`, {
            headers,
            signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return [];
        const list = await res.json();
        if (!Array.isArray(list)) return [];
        return list
            .filter(p => p && p.enabled !== false && (p.key || p.id))
            .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
    } catch {
        return [];
    }
}

async function probeProvider(provider, type, id, s, e, headers) {
    const key = provider.key || provider.id;
    const label = provider.label || provider.name || key;
    const endpoint = type === 'tv'
        ? `${BASE_URL}/api/stream/tv/${id}/${s}/${e}?source=${encodeURIComponent(key)}`
        : `${BASE_URL}/api/stream/movie/${id}?source=${encodeURIComponent(key)}`;

    try {
        const res = await fetch(endpoint, {
            headers,
            signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) return [];
        const data = await res.json();
        if (!data?.success) return [];

        const rawSources = Array.isArray(data.sources) && data.sources.length > 0
            ? data.sources
            : data.url
                ? [{ name: label, url: data.url, type: data.type }]
                : [];

        const subtitles = Array.isArray(data.subtitles) ? data.subtitles : undefined;
        const out = [];

        for (const src of rawSources) {
            if (!src || src.available === false || isEmbedUrl(src.url)) continue;
            const unwrapped = unwrapProxyUrl(src.url);
            if (!unwrapped) continue;

            const srcName = src.name || src.providerLabel || label;
            const server = srcName.toLowerCase().includes(label.toLowerCase())
                ? `FMOV - ${srcName}`
                : `FMOV - ${label} (${srcName})`;

            out.push({
                url: unwrapped.url,
                server,
                quality: extractQuality(src.quality || srcName),
                type: src.type || (unwrapped.url.includes('.m3u8') ? 'hls' : unwrapped.url.includes('.mpd') ? 'dash' : 'mp4'),
                headers: unwrapped.headers,
                ...(subtitles ? { subtitles } : {}),
            });
        }

        return out;
    } catch {
        return [];
    }
}

export async function getStream(args) {
    const { id, s, e } = args || {};
    if (!id) return null;

    const isTv = s != null && e != null;
    const type = isTv ? 'tv' : 'movie';
    const referer = isTv
        ? `${BASE_URL}/embed/tv/${id}/${s}/${e}`
        : `${BASE_URL}/embed/movie/${id}`;

    const headers = {
        Accept: '*/*',
        'User-Agent': USER_AGENT,
        Referer: referer,
        Origin: BASE_URL,
    };

    const providers = await fetchProviders(type, headers);
    if (!providers.length) return null;

    const results = await Promise.allSettled(
        providers.map(p => probeProvider(p, type, id, s, e, headers))
    );

    const seen = new Set();
    const streams = [];

    for (const res of results) {
        if (res.status !== 'fulfilled' || !Array.isArray(res.value)) continue;
        for (const item of res.value) {
            if (!item?.url || seen.has(item.url)) continue;
            seen.add(item.url);
            streams.push(item);
        }
    }

    if (!streams.length) return null;

    return formatStreamResult(streams);
}