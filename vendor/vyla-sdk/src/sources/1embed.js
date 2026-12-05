import { formatStreamResult, USER_AGENT } from '../utils/helpers.js';

const BASE_URL = 'https://1embed.lol';
const SECRET = 'nf_src_2026_v4_9xK7mP2q';

const SERVERS = [
    { key: 's6', label: 'EXPO' },
    { key: 's2', label: 'NEON' },
    { key: 's1', label: 'AZURE 4K' },
    { key: 's4', label: 'MUXE' },
    { key: 's5', label: 'MOB' },
    { key: 's3', label: 'SPIDER' },
];

const SLOT_NUMBERS = {
    s1: 1,
    s2: 2,
    s3: 3,
    s4: 4,
    s5: 5,
    s6: 6,
};

const WASM_BASE64 = 'AGFzbQEAAAABCQFgBH9/f38BfwMCAQAHDAEIbnV0X2hhc2gAAAojASEAIAAgAXNBldPH3gVsIAJBEHRzIANqQQ14QZPrnNwBbAs=';

let wasmExports = null;
let cookieJar = '';
let guardToken = null;
let guardExpiresAt = 0;
let guardPromise = null;

function getWasmExports() {
    if (wasmExports) return wasmExports;
    try {
        const bytes = Uint8Array.from(Buffer.from(WASM_BASE64, 'base64'));
        const mod = new WebAssembly.Module(bytes);
        wasmExports = new WebAssembly.Instance(mod, {}).exports;
    } catch {
        wasmExports = {
            nut_hash: (a, b, c, d) => {
                let l = a ^ b;
                l = Math.imul(l, 0x5bd1e995) ^ (c << 16);
                l = (l + d) | 0;
                l = (l >>> 13) | (l << 19);
                return Math.imul(l, 0x1b873593) | 0;
            },
        };
    }
    return wasmExports;
}

function fnv1a32(input) {
    let h = 0x811c9dc5;
    const str = String(input);
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x1000193);
    }
    return h | 0;
}

function computeWasmToken(subject, slotNum, nowMs = Date.now()) {
    const tsSec = Math.floor(nowMs / 1000);
    const subjHash = fnv1a32(subject);
    const { nut_hash } = getWasmExports();
    const token = (nut_hash(tsSec, subjHash, slotNum, 0x7a3c9e1f) >>> 0)
        .toString(16)
        .padStart(8, '0');
    return { token, ts: tsSec, s: slotNum };
}

function mergeCookies(res) {
    const setCookie = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);

    if (!setCookie.length) return;

    const jar = new Map(
        cookieJar
            .split(';')
            .map(p => p.trim())
            .filter(Boolean)
            .map(p => {
                const eq = p.indexOf('=');
                return eq > -1 ? [p.slice(0, eq), p.slice(eq + 1)] : [p, ''];
            })
    );

    for (const raw of setCookie) {
        const pair = raw.split(';')[0].trim();
        const eq = pair.indexOf('=');
        if (eq > -1) {
            jar.set(pair.slice(0, eq), pair.slice(eq + 1));
        }
    }

    cookieJar = Array.from(jar.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
}

function buildHeaders(extra = {}) {
    const headers = {
        'User-Agent': USER_AGENT,
        ...extra,
    };
    if (cookieJar) headers.Cookie = cookieJar;
    if (guardToken) headers['x-zxc-guard'] = guardToken;
    return headers;
}

async function ensureGuard(forceRefresh = false) {
    if (!forceRefresh && guardToken && Date.now() < guardExpiresAt - 60_000) {
        return guardToken;
    }
    if (forceRefresh) {
        guardToken = null;
        guardExpiresAt = 0;
    }
    if (guardPromise) return guardPromise;

    guardPromise = (async () => {
        try {
            if (!cookieJar) {
                const homeRes = await fetch(`${BASE_URL}/`, {
                    headers: {
                        'User-Agent': USER_AGENT,
                        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                        'Accept-Language': 'en-US,en;q=0.9',
                    },
                    signal: AbortSignal.timeout(10000),
                });
                mergeCookies(homeRes);
            }

            const shieldProof = computeWasmToken('zxc-shield', 7, Date.now());
            const shieldRes = await fetch(`${BASE_URL}/api/shield`, {
                method: 'POST',
                headers: buildHeaders({
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    Origin: BASE_URL,
                    Referer: `${BASE_URL}/`,
                }),
                body: JSON.stringify({
                    t: shieldProof.token,
                    ts: shieldProof.ts,
                    s: shieldProof.s,
                }),
                signal: AbortSignal.timeout(10000),
            });

            mergeCookies(shieldRes);

            if (!shieldRes.ok) return null;

            const data = await shieldRes.json();
            if (data?.ok && typeof data.guardToken === 'string' && data.guardToken) {
                guardToken = data.guardToken;
                guardExpiresAt = Date.now() + 1_680_000;
                return guardToken;
            }
            return null;
        } catch {
            return null;
        } finally {
            guardPromise = null;
        }
    })();

    return guardPromise;
}

function hashPair(input) {
    let t = 0x811c9dc5;
    let r = 0x9e3779b9;
    for (let i = 0; i < input.length; i++) {
        const c = input.charCodeAt(i);
        t ^= c;
        t = Math.imul(t, 0x1000193);
        r ^= c + (255 & i);
        r = Math.imul(r, 0x85ebca6b);
    }
    const n = (t >>> 0).toString(16).padStart(8, '0');
    const l = (r >>> 0).toString(16).padStart(8, '0');
    return `${n}${l}`;
}

function xorEncode(text, key) {
    let out = '';
    for (let i = 0; i < text.length; i++) {
        out += String.fromCharCode(text.charCodeAt(i) ^ key.charCodeAt(i % key.length));
    }
    return Buffer.from(out, 'utf8')
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

function buildSourceRequest({ id, type, slot, season, episode }) {
    const ts = Date.now();
    const nonce = Math.random().toString(36).slice(2, 12);
    const slotNum = SLOT_NUMBERS[slot] || 1;
    const wtProof = computeWasmToken(id, slotNum, ts);

    const payload = {
        m: String(id),
        t: type,
        k: slot,
        ...(type === 'tv' ? { s: season || 1, e: episode || 1 } : {}),
        ts,
        n: nonce,
        wt: wtProof.token,
        wts: wtProof.ts,
    };

    const p = xorEncode(JSON.stringify(payload), `${SECRET}:${ts}`);
    const pathHash = hashPair(`${id}:${slot}:${ts}:${nonce}:${wtProof.token}:${SECRET}`);
    const sig = hashPair(`${pathHash}|${p}|${ts}|${SECRET}`);
    const headerToken = hashPair(`hdr|${pathHash}|${sig}|${SECRET}`);

    return {
        url: `${BASE_URL}/api/sources/${pathHash}`,
        headerToken,
        body: { p, ts, sig },
    };
}

function attachStreamToken(rawUrl) {
    if (!guardToken || !rawUrl.includes('/api/v') || rawUrl.includes('st=')) {
        return rawUrl;
    }
    const sep = rawUrl.includes('?') ? '&' : '?';
    return `${rawUrl}${sep}st=${encodeURIComponent(guardToken)}`;
}

async function fetchServerStreams({ id, type, slot, label, season, episode, referer }) {
    const attempt = async () => {
        const req = buildSourceRequest({ id, type, slot, season, episode });
        return fetch(req.url, {
            method: 'POST',
            headers: buildHeaders({
                'Content-Type': 'application/json',
                Accept: 'application/x-ndjson, application/json',
                Origin: BASE_URL,
                Referer: referer,
                'x-zxc-client': req.headerToken,
            }),
            body: JSON.stringify({
                ...req.body,
                stream: true,
            }),
            signal: AbortSignal.timeout(10000),
        });
    };

    let res = await attempt();

    if (res.status === 403) {
        const refreshed = await ensureGuard(true);
        if (refreshed) {
            res = await attempt();
        }
    }

    if (!res.ok) return [];

    const rawText = await res.text();
    const contentType = res.headers.get('content-type') || '';
    const streams = [];

    if (contentType.includes('application/x-ndjson')) {
        for (const line of rawText.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed?.type === 'stream' && parsed.stream) {
                    streams.push(parsed.stream);
                } else if (Array.isArray(parsed?.streams)) {
                    streams.push(...parsed.streams);
                }
            } catch { }
        }
    } else {
        try {
            const parsed = JSON.parse(rawText);
            if (Array.isArray(parsed?.streams)) {
                streams.push(...parsed.streams);
            } else if (parsed?.type === 'stream' && parsed.stream) {
                streams.push(parsed.stream);
            }
        } catch { }
    }

    return streams.map(item => ({ item, slotLabel: label }));
}

export async function getStream(args) {
    const { id, s, e } = args || {};
    if (!id) return null;

    await ensureGuard(false);

    const isTv = s != null && e != null;
    const type = isTv ? 'tv' : 'movie';
    const season = isTv ? Number(s) || 1 : undefined;
    const episode = isTv ? Number(e) || 1 : undefined;
    const referer = isTv
        ? `${BASE_URL}/tv/${id}/${season}/${episode}`
        : `${BASE_URL}/movie/${id}`;

    try {
        const results = await Promise.allSettled(
            SERVERS.map(({ key, label }) =>
                fetchServerStreams({
                    id,
                    type,
                    slot: key,
                    label,
                    season,
                    episode,
                    referer,
                })
            )
        );

        const seen = new Set();
        const allUrls = [];

        for (const res of results) {
            if (res.status !== 'fulfilled' || !Array.isArray(res.value)) continue;
            for (const { item, slotLabel } of res.value) {
                const rawUrl = item?.workerProxyUrl || item?.url;
                if (!rawUrl || typeof rawUrl !== 'string') continue;

                const resolvedUrl = rawUrl.startsWith('http')
                    ? rawUrl
                    : new URL(rawUrl, BASE_URL).href;
                const fullUrl = attachStreamToken(resolvedUrl);

                if (seen.has(fullUrl)) continue;
                seen.add(fullUrl);

                allUrls.push({
                    url: fullUrl,
                    server: `1Embed - ${item.name || slotLabel}`,
                    quality: item.quality || (item.resolution ? `${item.resolution}p` : 'Auto'),
                    type: item.format === 'mp4' ? 'mp4' : 'hls',
                    headers: buildHeaders({
                        Referer: `${BASE_URL}/`,
                        Origin: BASE_URL,
                    }),
                });
            }
        }

        return formatStreamResult(allUrls);
    } catch {
        return null;
    }
}