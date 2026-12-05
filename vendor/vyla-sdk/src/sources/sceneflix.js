import { USER_AGENT } from '../utils/helpers.js';

const BASE_URL = 'https://sceneflix.org';
const API_BASE = 'https://api.sceneflix.org';

const SERVERS = ['server-7', 'server-4', 'server-3', 'server-1', 'server-2', 'server-5', 'server-6'];

export async function getStream(args) {
    const { id, s, e } = args || {};
    const isTv = s != null && e != null;

    try {
        const guestId = 'guest_' + crypto.randomUUID();
        const headers = {
            'User-Agent': USER_AGENT,
            'Accept': '*/*',
            'Content-Type': 'application/json',
            'Origin': BASE_URL,
            'Referer': `${BASE_URL}/`,
            'Cookie': `webflix_guest_id=${guestId}`,
        };

        const payload = isTv
            ? { kind: 'tv', id: String(id), season: Number(s), episode: Number(e) }
            : { kind: 'movie', id: String(id) };

        const requestRes = await fetch(`${BASE_URL}/api/backend/playback-requests`, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10000),
        });

        if (!requestRes.ok) return null;

        const requestData = await requestRes.json();
        const requestId = requestData?.requestId;
        if (!requestId) return null;

        const sleep = ms => new Promise(r => setTimeout(r, ms));
        const allUrls = [];
        let remainingServers = [...SERVERS];

        for (let attempt = 0; attempt < 6; attempt++) {
            await sleep(attempt === 0 ? 1500 : 1000);

            const serverChecks = await Promise.allSettled(
                remainingServers.map(async (server) => {
                    const statusRes = await fetch(
                        `${BASE_URL}/api/backend/playback/source~${requestId}~${server}/status`,
                        {
                            headers,
                            signal: AbortSignal.timeout(5000),
                        }
                    );
                    if (!statusRes.ok) return null;
                    const status = await statusRes.json();
                    return { server, status };
                })
            );

            const nextRemaining = [];

            for (const check of serverChecks) {
                if (check.status !== 'fulfilled' || !check.value) continue;
                const { server, status } = check.value;

                if (status.playable && status.state === 'ready') {
                    const uploadParam = status.uploadId ? `?upload=${status.uploadId}` : '';
                    const candidates = [];

                    if (Array.isArray(status.renditions) && status.renditions.length) {
                        for (const r of status.renditions) {
                            const qual = r.height ? `${r.height}p` : 'Auto';
                            candidates.push({
                                url: `${API_BASE}/playback/source~${requestId}~${server}/renditions/${r.id}/manifest.m3u8`,
                                quality: qual,
                            });
                            if (uploadParam) {
                                candidates.push({
                                    url: `${API_BASE}/playback/source~${requestId}~${server}/renditions/${r.id}/manifest.m3u8${uploadParam}`,
                                    quality: qual,
                                });
                            }
                        }
                    }

                    candidates.push({
                        url: `${API_BASE}/playback/source~${requestId}~${server}/manifest.m3u8${uploadParam}`,
                        quality: 'Auto',
                    });
                    candidates.push({
                        url: `${API_BASE}/playback/source~${requestId}~${server}/manifest.m3u8`,
                        quality: 'Auto',
                    });

                    for (const cand of candidates) {
                        try {
                            const probeRes = await fetch(cand.url, {
                                headers: {
                                    'User-Agent': USER_AGENT,
                                    'Referer': `${BASE_URL}/`,
                                    'Origin': BASE_URL,
                                },
                                signal: AbortSignal.timeout(3000),
                            });
                            if (!probeRes.ok) continue;
                            const body = await probeRes.text();
                            if (body.includes('#EXTM3U')) {
                                allUrls.push({
                                    url: cand.url,
                                    server: `Sceneflix - ${server.toUpperCase()}`,
                                    quality: cand.quality,
                                    type: 'hls',
                                    headers: {
                                        'User-Agent': USER_AGENT,
                                        'Referer': `${BASE_URL}/`,
                                        'Origin': BASE_URL,
                                    },
                                });
                                break;
                            }
                        } catch { }
                    }
                } else if (status.state === 'waiting') {
                    nextRemaining.push(server);
                }
            }

            remainingServers = nextRemaining;
            if (allUrls.length > 0 || remainingServers.length === 0) break;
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