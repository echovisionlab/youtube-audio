import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  platform: { shim: { eval: vi.fn() } },
}));

vi.mock('youtubei.js', () => ({
  Innertube: class Innertube {
    static create = mocks.create;
  },
  Platform: mocks.platform,
}));

import { YoutubeAudioError } from './errors.js';
import { createYoutubeJsAudioProvider } from './youtube-js.js';

const VIDEO = Object.freeze({
  canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  videoId: 'dQw4w9WgXcQ',
});

const fetcher = vi.fn<typeof fetch>();

beforeEach(() => {
  mocks.create.mockReset();
  mocks.platform.shim.eval = vi.fn();
  fetcher.mockReset();
  fetcher.mockImplementation(async (_input, init) => {
    const requested = new Headers(init?.headers).get('range');
    const match = /^bytes=(\d+)-(\d+)$/.exec(requested ?? '');
    if (match === null) {
      return new Response(null, { status: 400 });
    }
    return new Response(new Uint8Array([1]), {
      headers: { 'Content-Range': `bytes ${match[1]}-${match[2]}/4` },
      status: 206,
    });
  });
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('YouTube.js provider', () => {
  it('lazily creates one client and resolves a finite audio-only source', async () => {
    const client = fakeClient();
    mocks.create.mockResolvedValue(client);
    const provider = createYoutubeJsAudioProvider({
      client: 'ANDROID',
      format: 'm4a',
      innertubeConfig: { lang: 'ko' },
    });

    const first = await provider.resolve(VIDEO);
    const second = await provider.resolve(VIDEO);

    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.create).toHaveBeenCalledWith({ lang: 'ko' });
    expect(client.getBasicInfo).toHaveBeenCalledWith(VIDEO.videoId, {
      client: 'ANDROID',
    });
    expect(client.chooseFormat).toHaveBeenCalledWith({
      client: 'ANDROID',
      format: 'm4a',
      quality: 'best',
      type: 'audio',
    });
    expect(client.decipher).toHaveBeenCalledWith(client.session.player);
    expect(fetcher).toHaveBeenCalledTimes(6);
    expect(first).toEqual({
      contentType: 'audio/mp4',
      expiresAt: 2_000_000_000_000,
      fileName: 'A _ title.m4a',
      size: 4,
      title: 'A / title',
      url: 'https://rr1.googlevideo.com/videoplayback?expire=2000000000',
      videoId: VIDEO.videoId,
    });
    expect(Object.isFrozen(first)).toBe(true);
    expect(second).toEqual(first);
  });

  it('retries client initialization after a transient failure', async () => {
    const client = fakeClient();
    mocks.create
      .mockRejectedValueOnce(new Error('temporary session failure'))
      .mockResolvedValueOnce(client);
    const provider = createYoutubeJsAudioProvider({ client: 'VISIONOS' });
    const signal = new AbortController().signal;

    await expect(provider.resolve(VIDEO, signal)).rejects.toMatchObject({
      code: 'UPSTREAM_FAILURE',
    });
    await expect(provider.resolve(VIDEO, signal)).resolves.toMatchObject({ size: 4 });
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });

  it('falls back to YTKIDS and accepts it only after head, middle, and tail ranges succeed', async () => {
    const client = fakeClient();
    client.getBasicInfo.mockImplementation(async (_videoId: string, options: { client: string }) => {
      if (options.client === 'VISIONOS') {
        throw new Error('Streaming data not available');
      }
      return {
        basic_info: { is_live: false, is_upcoming: false, title: 'A / title' },
        chooseFormat: client.chooseFormat,
      };
    });
    mocks.create.mockResolvedValue(client);

    await expect(createYoutubeJsAudioProvider().resolve(VIDEO)).resolves.toMatchObject({
      size: 4,
      title: 'A / title',
    });

    expect(client.getBasicInfo.mock.calls.map(([, options]) => options)).toEqual([
      { client: 'VISIONOS' },
      { client: 'YTKIDS' },
    ]);
    expect(fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get('range'))).toEqual([
      'bytes=0-0',
      'bytes=1-1',
      'bytes=3-3',
    ]);
  });

  it('falls back when a resolved source cannot serve a non-zero range', async () => {
    const client = fakeClient();
    mocks.create.mockResolvedValue(client);
    let visionProbe = true;
    fetcher.mockImplementation(async (_input, init) => {
      const requested = new Headers(init?.headers).get('range')!;
      if (visionProbe && requested === 'bytes=1-1') {
        visionProbe = false;
        return new Response(null, { status: 403 });
      }
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(requested)!;
      return new Response(new Uint8Array([1]), {
        headers: { 'Content-Range': `bytes ${start}-${end}/4` },
        status: 206,
      });
    });

    await expect(createYoutubeJsAudioProvider().resolve(VIDEO)).resolves.toMatchObject({ size: 4 });
    expect(client.getBasicInfo).toHaveBeenCalledTimes(2);
  });

  it('installs the YouTube.js evaluator only when deciphering requires it', async () => {
    const client = fakeClient();
    client.decipher
      .mockRejectedValueOnce(new Error('you must provide your own JavaScript evaluator'))
      .mockResolvedValueOnce('https://rr1.googlevideo.com/videoplayback?expire=2000000000');

    await createYoutubeJsAudioProvider({ client: 'YTKIDS', innertube: client as never }).resolve(VIDEO);

    expect(mocks.platform.shim.eval).toBeTypeOf('function');
    expect(client.decipher).toHaveBeenCalledTimes(2);
    await expect(
      mocks.platform.shim.eval({ output: 'return 42;' }),
    ).resolves.toBe(42);
  });

  it('does not replace an unrelated decipher failure', async () => {
    const client = fakeClient();
    client.decipher.mockRejectedValue(new Error('player unavailable'));

    await expect(
      createYoutubeJsAudioProvider({ client: 'VISIONOS', innertube: client as never }).resolve(VIDEO),
    ).rejects.toMatchObject({ code: 'UPSTREAM_FAILURE' });
    expect(mocks.platform.shim.eval).not.toHaveBeenCalled();
  });

  it('retries a range probe whose fetch throws once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fetcher.mockRejectedValueOnce(new TypeError('fetch failed'));

    const pending = createYoutubeJsAudioProvider({
      client: 'VISIONOS',
      innertube: fakeClient() as never,
    }).resolve(VIDEO);
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toMatchObject({ size: 4 });
    expect(fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get('range'))).toEqual([
      'bytes=0-0',
      'bytes=0-0',
      'bytes=1-1',
      'bytes=3-3',
    ]);
  });

  it('passes cancellation to range probes and tolerates body cancellation failure', async () => {
    const controller = new AbortController();
    const cancel = vi.fn().mockRejectedValue(new Error('body already closed'));
    fetcher.mockResolvedValue({
      body: { cancel },
      headers: new Headers({ 'Content-Range': 'bytes 0-0/1' }),
      status: 206,
    } as unknown as Response);

    await createYoutubeJsAudioProvider({
      client: 'VISIONOS',
      innertube: fakeClient({ content_length: 1 }) as never,
    }).resolve(VIDEO, controller.signal);

    expect(fetcher).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ signal: controller.signal }),
    );
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('uses an application-owned client and default format options', async () => {
    const client = fakeClient();
    const provider = createYoutubeJsAudioProvider({ innertube: client as never });

    await provider.resolve(VIDEO);

    expect(mocks.create).not.toHaveBeenCalled();
    expect(client.getBasicInfo).toHaveBeenCalledWith(VIDEO.videoId, {
      client: 'VISIONOS',
    });
    expect(client.chooseFormat).toHaveBeenCalledWith({
      client: 'VISIONOS',
      format: 'any',
      quality: 'best',
      type: 'audio',
    });
  });

  it.each([
    ['audio/webm', 'webm'],
    ['audio/ogg', 'ogg'],
    ['audio/x-custom', 'audio'],
  ])('maps %s to the %s extension', async (mimeType, extension) => {
    const provider = createYoutubeJsAudioProvider({
      innertube: fakeClient({ mime_type: `${mimeType}; codecs="opus"` }) as never,
    });

    await expect(provider.resolve(VIDEO)).resolves.toMatchObject({
      contentType: mimeType,
      fileName: `A _ title.${extension}`,
    });
  });

  it.each([
    ['missing expiry', 'https://rr1.googlevideo.com/source'],
    ['fractional expiry', 'https://rr1.googlevideo.com/source?expire=1.5'],
  ])('uses a null expiry for %s', async (_label, url) => {
    const provider = createYoutubeJsAudioProvider({
      innertube: fakeClient({ url }) as never,
    });

    await expect(provider.resolve(VIDEO)).resolves.toMatchObject({
      expiresAt: null,
    });
  });

  it('sanitizes Windows separators, trailing dots, long names, and empty names', async () => {
    const longTitle = `${'가'.repeat(130)}... `;
    const longProvider = createYoutubeJsAudioProvider({
      innertube: fakeClient({}, { title: longTitle }) as never,
    });
    const emptyProvider = createYoutubeJsAudioProvider({
      innertube: fakeClient({}, { title: '... ' }) as never,
    });

    const long = await longProvider.resolve(VIDEO);
    const empty = await emptyProvider.resolve(VIDEO);
    expect(long.fileName).toBe(`${'가'.repeat(120)}.m4a`);
    expect(empty.fileName).toBe('youtube-audio.m4a');
  });

  it.each([
    ['live', {}, { is_live: true }],
    ['upcoming', {}, { is_upcoming: true }],
    ['missing title', {}, { title: undefined }],
    ['empty title', {}, { title: ' ' }],
    ['missing URL', { url: undefined }, {}],
    ['empty URL', { url: '' }, {}],
    ['missing size', { content_length: undefined }, {}],
    ['fractional size', { content_length: 1.5 }, {}],
    ['empty size', { content_length: 0 }, {}],
    ['no audio', { has_audio: false }, {}],
    ['has video', { has_video: true }, {}],
    ['missing MIME', { mime_type: '' }, {}],
    ['non-audio MIME', { mime_type: 'video/mp4' }, {}],
  ] as const)(
    'rejects unsupported %s metadata',
    async (_label, formatOverrides, infoOverrides) => {
      const provider = createYoutubeJsAudioProvider({
        innertube: fakeClient(formatOverrides, infoOverrides) as never,
      });

      await expect(provider.resolve(VIDEO)).rejects.toMatchObject({
        code: 'UNSUPPORTED_VIDEO',
      });
    },
  );

  it('preserves package errors and normalizes unknown YouTube.js failures', async () => {
    const classified = new YoutubeAudioError('UNSUPPORTED_VIDEO', 'classified');
    const classifiedProvider = createYoutubeJsAudioProvider({
      innertube: fakeClient({}, {}, classified) as never,
    });
    const unknownProvider = createYoutubeJsAudioProvider({
      innertube: fakeClient({}, {}, new Error('secret')) as never,
    });

    await expect(classifiedProvider.resolve(VIDEO)).rejects.toBe(classified);
    await expect(unknownProvider.resolve(VIDEO)).rejects.toMatchObject({
      code: 'UPSTREAM_FAILURE',
      message: 'YouTube.js could not resolve the audio source.',
    });
  });

  it('keeps every client error, in order, when all clients fail', async () => {
    const visionError = new Error('Request failed');
    const kidsError = new Error('This video is unavailable');
    const client = fakeClient();
    client.getBasicInfo.mockImplementation(async (_videoId: string, options: { client: string }) => {
      throw options.client === 'VISIONOS' ? visionError : kidsError;
    });

    const error = await createYoutubeJsAudioProvider({ innertube: client as never })
      .resolve(VIDEO)
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: 'UPSTREAM_FAILURE' });
    const cause = (error as Error).cause;
    expect(cause).toBeInstanceOf(AggregateError);
    expect((cause as AggregateError).errors).toEqual([
      expect.objectContaining({ cause: visionError, client: 'VISIONOS' }),
      expect.objectContaining({ cause: kidsError, client: 'YTKIDS' }),
    ]);
  });

  it('honors cancellation before creation, after creation, and during resolution', async () => {
    const before = new AbortController();
    before.abort();
    const beforeProvider = createYoutubeJsAudioProvider();
    await expect(beforeProvider.resolve(VIDEO, before.signal)).rejects.toMatchObject({
      code: 'REQUEST_ABORTED',
    });
    expect(mocks.create).not.toHaveBeenCalled();

    const afterCreate = new AbortController();
    mocks.create.mockImplementationOnce(async () => {
      afterCreate.abort();
      return fakeClient();
    });
    await expect(
      createYoutubeJsAudioProvider().resolve(VIDEO, afterCreate.signal),
    ).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });

    const during = new AbortController();
    const client = fakeClient();
    client.getBasicInfo.mockImplementationOnce(async () => {
      during.abort();
      return {
        basic_info: {
          is_live: false,
          is_upcoming: false,
          title: 'Title',
        },
        chooseFormat: client.chooseFormat,
      };
    });
    await expect(
      createYoutubeJsAudioProvider({ innertube: client as never }).resolve(
        VIDEO,
        during.signal,
      ),
    ).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
  });

  it('lets one caller abort its wait without cancelling shared client creation', async () => {
    const creation = deferred<ReturnType<typeof fakeClient>>();
    const client = fakeClient();
    mocks.create.mockReturnValue(creation.promise);
    const provider = createYoutubeJsAudioProvider({ client: 'VISIONOS' });
    const cancelled = new AbortController();
    const cancelledRequest = provider.resolve(VIDEO, cancelled.signal);
    const activeRequest = provider.resolve(VIDEO);

    expect(mocks.create).toHaveBeenCalledOnce();
    cancelled.abort();
    await expect(cancelledRequest).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });

    creation.resolve(client);
    await expect(activeRequest).resolves.toMatchObject({ size: 4 });
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(client.getBasicInfo).toHaveBeenCalledOnce();
  });

  it('settles a cancelled metadata wait while another caller completes', async () => {
    const client = fakeClient();
    const firstInfo = deferred<Awaited<ReturnType<typeof client.getBasicInfo>>>();
    client.getBasicInfo
      .mockImplementationOnce(() => firstInfo.promise)
      .mockImplementationOnce(async () => ({
        basic_info: { is_live: false, is_upcoming: false, title: 'A / title' },
        chooseFormat: client.chooseFormat,
      }));
    const provider = createYoutubeJsAudioProvider({
      client: 'VISIONOS',
      innertube: client as never,
    });
    const cancelled = new AbortController();
    const cancelledRequest = provider.resolve(VIDEO, cancelled.signal);
    await vi.waitFor(() => expect(client.getBasicInfo).toHaveBeenCalledOnce());
    const activeRequest = provider.resolve(VIDEO);

    await vi.waitFor(() => expect(client.getBasicInfo).toHaveBeenCalledTimes(2));
    cancelled.abort();
    await expect(cancelledRequest).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    firstInfo.resolve({
      basic_info: { is_live: false, is_upcoming: false, title: 'A / title' },
      chooseFormat: client.chooseFormat,
    });
    await expect(activeRequest).resolves.toMatchObject({ size: 4 });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('settles a cancelled asynchronous decipher wait', async () => {
    const client = fakeClient();
    const decipher = deferred<string>();
    client.decipher.mockReturnValueOnce(decipher.promise);
    const provider = createYoutubeJsAudioProvider({
      client: 'VISIONOS',
      innertube: client as never,
    });
    const controller = new AbortController();
    const pending = provider.resolve(VIDEO, controller.signal);
    await vi.waitFor(() => expect(client.decipher).toHaveBeenCalledOnce());

    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    decipher.resolve('https://rr1.googlevideo.com/videoplayback?expire=2000000000');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('handles a late metadata rejection when the call aborts before race setup', async () => {
    const client = fakeClient();
    const metadata = deferred<Awaited<ReturnType<typeof client.getBasicInfo>>>();
    const controller = new AbortController();
    const unhandledRejection = vi.fn();
    client.getBasicInfo.mockImplementationOnce(() => {
      controller.abort();
      return metadata.promise;
    });
    process.on('unhandledRejection', unhandledRejection);

    try {
      const pending = createYoutubeJsAudioProvider({
        client: 'VISIONOS',
        innertube: client as never,
      }).resolve(VIDEO, controller.signal);
      await expect(pending).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
      metadata.reject(new Error('late metadata failure'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandledRejection).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandledRejection);
    }
  });
});

function fakeClient(
  formatOverrides: Record<string, unknown> = {},
  infoOverrides: Record<string, unknown> = {},
  failure?: unknown,
) {
  const format = {
    content_length: 4,
    has_audio: true,
    has_video: false,
    mime_type: 'audio/mp4; codecs="mp4a.40.2"',
    url: 'https://rr1.googlevideo.com/videoplayback?expire=2000000000',
    ...formatOverrides,
  };
  const decipher = vi.fn(async () => format.url ?? '');
  const chooseFormat = vi.fn(() => ({ ...format, decipher }));
  return {
    getBasicInfo: vi.fn(async (_videoId: string, _options: { client: string }) => {
      if (failure !== undefined) throw failure;
      return {
        basic_info: {
          is_live: false,
          is_upcoming: false,
          title: 'A / title',
          ...infoOverrides,
        },
        chooseFormat,
      };
    }),
    chooseFormat,
    decipher,
    session: { player: { id: 'player' } },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}
