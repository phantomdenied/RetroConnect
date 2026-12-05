import { decodeHtml, formatStreamResult, USER_AGENT } from '../utils/helpers.js';

function extractJsonVar(html, varName) {
    const idx = html.search(new RegExp(`window\\.${varName}\\s*=\\s*\\{`));
    if (idx !== -1) {
        const start = html.indexOf('{', idx);
        let depth = 0;
        let inStr = false;
        let escape = false;
        for (let i = start; i < html.length; i++) {
            const ch = html[i];
            if (escape) {
                escape = false;
                continue;
            }
            if (ch === '\\' && inStr) {
                escape = true;
                continue;
            }
            if (ch === '"') {
                inStr = !inStr;
                continue;
            }
            if (!inStr) {
                if (ch === '{') depth++;
                else if (ch === '}') {
                    depth--;
                    if (depth === 0) {
                        try {
                            return JSON.parse(html.slice(start, i + 1));
                        } catch { }
                        break;
                    }
                }
            }
        }
    }
    return null;
}

function parseToken(text) {
    if (!text) return '';
    const t = String(text).trim();
    if (t.startsWith('{') || t.startsWith('[')) {
        try {
            const j = JSON.parse(t);
            if (typeof j === 'string') return j;
            if (j && typeof j === 'object') return j.token || j.data || j.string || j.result || '';
        } catch { }
    }
    return t;
}

async function fetchHostToken(origin, apiToken, headers) {
    try {
        const url = apiToken
            ? `${origin}/generate.php?api_token=${encodeURIComponent(apiToken)}`
            : `${origin}/generate.php`;
        const res = await fetch(url, {
            headers,
            signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return '';
        return parseToken(await res.text());
    } catch {
        return '';
    }
}

async function resolvePlaylistRoute(rawUrl, token, headers) {
    if (/\/plc\/[A-Za-z0-9_-]{40,160}/.test(rawUrl)) {
        const pliBase = rawUrl.replace('/plc/', '/pli/');
        const pliUrl = token
            ? `${pliBase}${pliBase.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
            : pliBase;
        try {
            const res = await fetch(pliUrl, {
                headers,
                signal: AbortSignal.timeout(6000),
            });
            if (res.ok) {
                const text = await res.text();
                if (text.includes('#EXTM3U')) return '/pli/';
            }
        } catch { }
        return '/pl/';
    }
    return null;
}

export async function getStream(args) {
    const { id, s, e } = args || {};
    if (!id) return null;

    const isTv = s != null && e != null;
    const embedUrl = isTv
        ? `https://vidsrc.mov/embed/tv/${id}/${s}/${e}`
        : `https://vidsrc.mov/embed/movie/${id}`;

    try {
        let embedRes = await fetch(embedUrl, {
            headers: { 'User-Agent': USER_AGENT },
            signal: AbortSignal.timeout(10000),
        });
        if (!embedRes.ok) return null;

        let embedOrigin = new URL(embedRes.url || embedUrl).origin;
        let embedHtml = await embedRes.text();

        let apiMatch = embedHtml.match(/data-api=["']([^"']+)["']/i);
        if (!apiMatch) {
            const iframeMatch = embedHtml.match(/<iframe[^>]+src=["'](https?:\/\/[^"']+)["']/i);
            if (!iframeMatch) return null;

            const innerUrl = decodeHtml(iframeMatch[1]);
            embedRes = await fetch(innerUrl, {
                headers: {
                    'User-Agent': USER_AGENT,
                    Referer: `${embedOrigin}/`,
                },
                signal: AbortSignal.timeout(10000),
            });
            if (!embedRes.ok) return null;

            embedOrigin = new URL(embedRes.url || innerUrl).origin;
            embedHtml = await embedRes.text();
            apiMatch = embedHtml.match(/data-api=["']([^"']+)["']/i);
        }

        if (!apiMatch) return null;
        const dataApiPath = decodeHtml(apiMatch[1]);

        const vsSrcUrl = new URL(dataApiPath, embedOrigin).href;
        const vsRes = await fetch(vsSrcUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                Referer: `${embedOrigin}/`,
            },
            signal: AbortSignal.timeout(10000),
        });
        if (!vsRes.ok) return null;

        const vsJson = await vsRes.json();
        const playerUrl = vsJson?.src;
        if (!playerUrl || !playerUrl.startsWith('http')) return null;

        const playerOrigin = new URL(playerUrl).origin;
        const playerRes = await fetch(playerUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                Referer: `${embedOrigin}/`,
            },
            signal: AbortSignal.timeout(10000),
        });
        if (!playerRes.ok) return null;

        const playerHtml = await playerRes.text();
        let config = extractJsonVar(playerHtml, 'CONFIG');
        if (!config) {
            const cfg = extractJsonVar(playerHtml, 'CFG');
            if (cfg?.playerUrl) {
                const innerPlayerUrl = new URL(cfg.playerUrl, playerOrigin).href;
                const innerRes = await fetch(innerPlayerUrl, {
                    headers: {
                        'User-Agent': USER_AGENT,
                        Referer: `${playerOrigin}/`,
                    },
                    signal: AbortSignal.timeout(10000),
                });
                if (!innerRes.ok) return null;
                const innerHtml = await innerRes.text();
                config = extractJsonVar(innerHtml, 'CONFIG');
            }
        }
        if (!config) return null;

        const apiHeaders = {
            Accept: 'application/json',
            'User-Agent': USER_AGENT,
            Origin: playerOrigin,
            Referer: `${playerOrigin}/`,
        };

        let streamApiHost = '';
        if (config.metaApi) {
            try {
                const metaRes = await fetch(config.metaApi, {
                    headers: apiHeaders,
                    signal: AbortSignal.timeout(8000),
                });
                if (metaRes.ok) {
                    const metaJson = await metaRes.json();
                    if (metaJson?.data?.stream_urls_api_host) {
                        streamApiHost = metaJson.data.stream_urls_api_host;
                    }
                }
            } catch { }
        }

        let targetApi = (isTv && config.streamBase)
            ? `${config.streamBase}&season=${encodeURIComponent(s)}&episode=${encodeURIComponent(e)}&stream_urls`
            : config.api;

        if (!targetApi) return null;

        const apiUrl = new URL(targetApi);
        if (streamApiHost) apiUrl.host = streamApiHost;
        if (config.apiToken) apiUrl.searchParams.set('api_token', config.apiToken);

        const streamRes = await fetch(apiUrl.toString(), {
            headers: apiHeaders,
            signal: AbortSignal.timeout(10000),
        });
        if (!streamRes.ok) return null;

        const streamJson = await streamRes.json();
        const castUrls = Array.isArray(streamJson?.data?.cast_urls)
            ? streamJson.data.cast_urls.filter(Boolean)
            : [];
        const plainStreams = Array.isArray(streamJson?.data?.stream_urls)
            ? streamJson.data.stream_urls.filter(Boolean)
            : [];

        const rawUrls = castUrls.length ? castUrls : plainStreams;
        if (!rawUrls.length) return null;

        const tokenHeaders = {
            'User-Agent': USER_AGENT,
            Origin: playerOrigin,
            Referer: `${playerOrigin}/`,
        };

        const uniqueOrigins = [...new Set(rawUrls.map(u => {
            try {
                return new URL(u).origin;
            } catch {
                return '';
            }
        }).filter(Boolean))];

        const tokenMap = {};
        await Promise.all(uniqueOrigins.map(async origin => {
            tokenMap[origin] = await fetchHostToken(origin, config.apiToken, tokenHeaders);
        }));

        const firstOrigin = (() => {
            try {
                return new URL(rawUrls[0]).origin;
            } catch {
                return '';
            }
        })();

        const route = await resolvePlaylistRoute(rawUrls[0], tokenMap[firstOrigin] || '', tokenHeaders);

        const streams = rawUrls.map((rawUrl, i) => {
            let origin = '';
            try {
                origin = new URL(rawUrl).origin;
            } catch { }

            const token = tokenMap[origin] || '';
            const baseUrl = route && /\/plc\/[A-Za-z0-9_-]{40,160}/.test(rawUrl)
                ? rawUrl.replace('/plc/', route)
                : rawUrl;
            const finalUrl = token
                ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
                : baseUrl;

            return {
                url: finalUrl,
                server: `VidSrc - Server ${i + 1}`,
                quality: 'Auto',
                type: 'hls',
                headers: tokenHeaders,
            };
        });

        return formatStreamResult(streams);
    } catch {
        return null;
    }
}