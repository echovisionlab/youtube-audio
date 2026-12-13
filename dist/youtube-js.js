import { Innertube, Platform } from 'youtubei.js';
import { YoutubeAudioError } from './errors.js';
import { fetchWithRetry } from './fetch-retry.js';
/** Names the YouTube.js client whose resolution failed with `cause`. */
class YoutubeJsClientError extends Error {
    client;
    constructor(client, cause) {
        super(`YouTube.js client ${client} failed.`, { cause });
        this.name = 'YoutubeJsClientError';
        this.client = client;
    }
}
const DEFAULT_CLIENT_TYPES = [
    'VISIONOS',
    'YTKIDS',
];
export function createYoutubeJsAudioProvider(options = {}) {
    let clientPromise;
    const clientTypes = options.client === undefined
        ? DEFAULT_CLIENT_TYPES
        : [options.client];
    const fetcher = options.fetcher ?? fetch;
    return {
        async resolve(video, signal) {
            throwIfAborted(signal);
            let innertube;
            try {
                innertube = await waitForCaller(getInnertube(), signal);
            }
            catch (error) {
                rethrowYoutubeJsError(error, signal);
            }
            throwIfAborted(signal);
            const errors = [];
            let lastError;
            for (const clientType of clientTypes) {
                try {
                    return await resolveWithClient(innertube, video, clientType, signal);
                }
                catch (error) {
                    throwIfAborted(signal);
                    errors.push(new YoutubeJsClientError(clientType, error));
                    lastError = error;
                }
            }
            rethrowYoutubeJsError(lastError instanceof YoutubeAudioError
                ? lastError
                : new AggregateError(errors, 'Every YouTube.js client failed.'), signal);
        },
    };
    function getInnertube() {
        if (clientPromise === undefined) {
            const creating = options.innertube === undefined
                ? Innertube.create(options.innertubeConfig)
                : Promise.resolve(options.innertube);
            clientPromise = creating.catch((error) => {
                // A transient initialization failure must not poison this provider for
                // every later request or retain the rejected promise indefinitely.
                clientPromise = undefined;
                throw error;
            });
        }
        return clientPromise;
    }
    async function resolveWithClient(innertube, video, clientType, signal) {
        const infoOptions = videoInfoOptions(clientType);
        const info = await waitForCaller(innertube.getBasicInfo(video.videoId, infoOptions), signal);
        throwIfAborted(signal);
        if (info.basic_info.is_live || info.basic_info.is_upcoming) {
            throw new YoutubeAudioError('UNSUPPORTED_VIDEO', 'Live and upcoming YouTube videos are not supported.');
        }
        const format = info.chooseFormat({
            ...infoOptions,
            format: options.format ?? 'any',
            quality: 'best',
            type: 'audio',
        });
        format.url = await waitForCaller(decipherFormat(format, innertube, signal), signal);
        throwIfAborted(signal);
        const source = toUpstreamSource(video, info.basic_info.title, format);
        await validateRandomAccessSource(source, fetcher, signal);
        return source;
    }
}
async function decipherFormat(format, innertube, signal) {
    try {
        return await format.decipher(innertube.session.player);
    }
    catch (error) {
        throwIfAborted(signal);
        if (!isMissingJavascriptEvaluator(error)) {
            throw error;
        }
        Platform.shim.eval = async (data) => new Function(data.output)();
        return format.decipher(innertube.session.player);
    }
}
async function validateRandomAccessSource(source, fetcher, signal) {
    const positions = new Set([
        0,
        Math.floor((source.size - 1) / 2),
        source.size - 1,
    ]);
    for (const position of positions) {
        throwIfAborted(signal);
        const response = await fetchWithRetry(fetcher, source.url, {
            headers: { Range: `bytes=${position}-${position}` },
            ...(signal === undefined ? {} : { signal }),
        });
        const expectedRange = `bytes ${position}-${position}/${source.size}`;
        const valid = response.status === 206 &&
            response.headers.get('content-range') === expectedRange;
        // The probe needs headers only; cancelling promptly avoids retaining an
        // upstream response stream when clients return more than the requested byte.
        await response.body?.cancel().catch(() => undefined);
        if (!valid) {
            throw new YoutubeAudioError('UPSTREAM_FAILURE', 'YouTube did not provide a stable random-access audio source.');
        }
    }
}
function isMissingJavascriptEvaluator(error) {
    return error instanceof Error && error.message.includes('provide your own JavaScript evaluator');
}
function toUpstreamSource(video, title, format) {
    if (typeof title !== 'string' ||
        title.trim().length === 0 ||
        typeof format.url !== 'string' ||
        format.url.length === 0 ||
        !Number.isSafeInteger(format.content_length) ||
        (format.content_length ?? 0) < 1 ||
        !format.has_audio ||
        format.has_video) {
        throw new YoutubeAudioError('UNSUPPORTED_VIDEO', 'YouTube did not provide a finite audio-only source.');
    }
    const contentType = format.mime_type.split(';', 1)[0]?.trim();
    if (contentType === undefined || !contentType.startsWith('audio/')) {
        throw new YoutubeAudioError('UNSUPPORTED_VIDEO', 'YouTube did not provide a supported audio content type.');
    }
    const upstreamUrl = new URL(format.url);
    return Object.freeze({
        contentType,
        expiresAt: readExpiry(upstreamUrl),
        fileName: `${sanitizeFileName(title)}.${extensionFor(contentType)}`,
        size: format.content_length,
        title: title.trim(),
        url: upstreamUrl.href,
        videoId: video.videoId,
    });
}
function videoInfoOptions(client) {
    return { client };
}
function readExpiry(url) {
    const seconds = Number(url.searchParams.get('expire'));
    if (!Number.isSafeInteger(seconds) || seconds < 1) {
        return null;
    }
    return seconds * 1_000;
}
function extensionFor(contentType) {
    switch (contentType) {
        case 'audio/mp4':
            return 'm4a';
        case 'audio/ogg':
            return 'ogg';
        case 'audio/webm':
            return 'webm';
        default:
            return 'audio';
    }
}
function sanitizeFileName(title) {
    const sanitized = title
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
        .replace(/[. ]+$/g, '')
        .trim()
        .slice(0, 120);
    return sanitized.length === 0 ? 'youtube-audio' : sanitized;
}
function throwIfAborted(signal) {
    if (signal?.aborted) {
        throw abortedError();
    }
}
function waitForCaller(promise, signal) {
    if (signal === undefined) {
        return promise;
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => signal.removeEventListener('abort', onAbort);
        const onAbort = () => {
            settled = true;
            cleanup();
            reject(abortedError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then((value) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            resolve(value);
        }, (error) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            reject(error);
        });
        // Aborts before listener setup do not replay the event. Check only after
        // attaching both promise handlers so a late rejection remains handled.
        if (signal.aborted) {
            onAbort();
        }
    });
}
function abortedError() {
    return new YoutubeAudioError('REQUEST_ABORTED', 'The audio request was aborted.');
}
function rethrowYoutubeJsError(error, signal) {
    throwIfAborted(signal);
    if (error instanceof YoutubeAudioError) {
        throw error;
    }
    throw new YoutubeAudioError('UPSTREAM_FAILURE', 'YouTube.js could not resolve the audio source.', { cause: error });
}
//# sourceMappingURL=youtube-js.js.map