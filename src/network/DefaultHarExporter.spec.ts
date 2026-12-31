import { NetworkRequest } from './NetworkRequest.ts';
import { DefaultHarExporter } from './DefaultHarExporter.ts';
import { HarBuilder } from './HarBuilder.ts';
import { HarTests } from './HarTests.ts';
import type { HarExport } from './HarExporter.ts';
import type { Logger } from '../utils/Logger.ts';
import type { DefaultHarExporterOptions } from './DefaultHarExporterOptions.ts';
import {
  anyFunction,
  anyString,
  anything,
  instance,
  match,
  mock,
  reset,
  spy,
  verify,
  when
} from 'ts-mockito';
import type { Entry } from 'har-format';
import { beforeEach, describe, it, jest, expect } from '@jest/globals';
import type { WriteStream } from 'node:fs';
import { open, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

describe('DefaultHarExporter', () => {
  const fileMock = mock<FileHandle>();
  const streamMock = mock<WriteStream>();
  const loggerMock = mock<Logger>();
  const networkRequest = new NetworkRequest(
    '1',
    'https://example.com',
    'https://example.com',
    '1'
  );
  const predicate = jest.fn<(entry: Entry) => Promise<unknown> | unknown>();
  const transform = jest.fn<(entry: Entry) => Promise<Entry> | Entry>();

  let harExporter!: DefaultHarExporter;
  let options!: DefaultHarExporterOptions;
  let optionsSpy!: DefaultHarExporterOptions;

  beforeEach(() => {
    options = {};
    optionsSpy = spy(options);
    when(fileMock.createWriteStream(anything())).thenReturn(
      instance(streamMock)
    );

    harExporter = new DefaultHarExporter(
      instance(loggerMock),
      instance(fileMock),
      options
    );
  });

  afterEach(() => {
    predicate.mockRestore();
    transform.mockRestore();
    reset<DefaultHarExporterOptions | FileHandle | WriteStream | Logger>(
      fileMock,
      streamMock,
      optionsSpy,
      loggerMock
    );
  });

  describe('read', () => {
    let file!: FileHandle;
    let path!: string;

    beforeEach(async () => {
      path = join(tmpdir(), `har-exporter-${randomUUID()}`);
      file = await open(path, 'w+');
    });

    afterEach(() => rm(path, { force: true }));

    const readAll = async (
      exporter: DefaultHarExporter
    ): Promise<Entry[] | undefined> => {
      const har = await exporter.read();
      if (!har) {
        return undefined;
      }

      const result: Entry[] = [];
      for await (const { json } of har.entries) {
        result.push(JSON.parse(json));
      }

      return result;
    };

    it('should scrub sensitive headers, cookies, query parameters and postData secrets when redact is true while keeping localhost replay URLs intact', async () => {
      const sut = new DefaultHarExporter(instance(loggerMock), file, {
        redact: true,
        stable: true,
        transform: (entry: Entry): Entry => ({
          ...entry,
          request: {
            ...entry.request,
            url: 'http://127.0.0.1:8080/api/login?api_key=super-secret-query-key&page=1',
            queryString: [
              { name: 'api_key', value: 'super-secret-query-key' },
              { name: 'page', value: '1' }
            ],
            headers: [
              {
                name: 'Authorization',
                value: 'Bearer live-jwt-secret-token-123456'
              },
              { name: 'Cookie', value: 'sid=live-cookie-secret; theme=dark' },
              { name: 'Accept', value: 'application/json' }
            ],
            cookies: [{ name: 'sid', value: 'live-cookie-secret' }],
            postData: {
              mimeType: 'application/json',
              text: JSON.stringify({
                username: 'alice',
                password: 'hunter2-secret-password'
              })
            }
          },
          response: {
            ...entry.response,
            headers: [
              {
                name: 'Set-Cookie',
                value: 'sid=rotated-cookie-secret; HttpOnly'
              }
            ],
            cookies: [{ name: 'sid', value: 'rotated-cookie-secret' }]
          }
        })
      });

      const req = new NetworkRequest(
        '1',
        'http://127.0.0.1:8080/api/login?api_key=super-secret-query-key&page=1',
        'http://127.0.0.1:8080',
        '1'
      );
      await sut.write(req);
      const entries = await readAll(sut);
      sut.end();

      expect(entries).toHaveLength(1);
      const [recorded]: Entry[] = entries ?? [];
      expect(recorded.request.url).toContain(
        'http://127.0.0.1:8080/api/login?'
      );
      expect(recorded.request.url).not.toContain('super-secret-query-key');
      expect(recorded.request.url).toContain('page=1');
      expect(recorded.request.headers).toEqual(
        expect.arrayContaining([
          { name: 'Authorization', value: 'Bearer [REDACTED]' },
          { name: 'Accept', value: 'application/json' }
        ])
      );
      expect(JSON.stringify(recorded)).not.toContain(
        'live-jwt-secret-token-123456'
      );
      expect(JSON.stringify(recorded)).not.toContain('live-cookie-secret');
      expect(JSON.stringify(recorded)).not.toContain('rotated-cookie-secret');
      expect(JSON.stringify(recorded)).not.toContain('hunter2-secret-password');
    });

    it('should return nothing when no entries are written', async () => {
      // arrange
      const sut = new DefaultHarExporter(instance(loggerMock), file);
      // act
      const result = await readAll(sut);
      // assert
      expect(result).toBeUndefined();
      sut.end();
    });

    it('should return the written entries sorted by startedDateTime, keeping the order of entries started at the same time', async () => {
      // arrange
      const startedAt: Record<string, string> = {
        'https://example.com/logo.png': '2022-04-18T09:09:35.705Z',
        'https://example.com/style.css': '2022-04-18T09:09:35.704Z',
        'https://example.com/app.js': '2022-04-18T09:09:35.705Z',
        'https://example.com/': '2022-04-18T09:09:35.585Z'
      };
      const sut = new DefaultHarExporter(instance(loggerMock), file, {
        transform: (entry: Entry): Entry => ({
          ...entry,
          startedDateTime: startedAt[entry.request.url]
        })
      });
      for (const url of Object.keys(startedAt)) {
        await sut.write(new NetworkRequest('1', url, url, '1'));
      }
      // act
      const result = await readAll(sut);
      // assert
      expect(result?.map(x => x.request.url)).toEqual([
        'https://example.com/',
        'https://example.com/style.css',
        'https://example.com/logo.png',
        'https://example.com/app.js'
      ]);
      sut.end();
    });

    it('should return entries with multibyte characters as written', async () => {
      // arrange
      const url = 'https://example.com/ŭ/€/😀';
      const sut = new DefaultHarExporter(instance(loggerMock), file);
      await sut.write(new NetworkRequest('1', url, url, '1'));
      await sut.write(new NetworkRequest('2', url, url, '1'));
      // act
      const result = await readAll(sut);
      // assert
      expect(result?.map(x => x.request.url)).toEqual([url, url]);
      sut.end();
    });

    describe('pages', () => {
      const navigation = (
        id: string,
        url: string,
        frameId: string,
        ancestors?: string[]
      ): NetworkRequest => {
        const request = new NetworkRequest(
          id,
          url,
          url,
          id,
          undefined,
          frameId
        );

        request.resourceType = 'Document';
        request.frameAncestors = ancestors
          ? Promise.resolve(ancestors)
          : undefined;

        return request;
      };

      const readHar = async (sut: DefaultHarExporter) => {
        const har = await sut.read();
        const entries: { pageref?: string; url: string }[] = [];

        for await (const { json, pageref } of har?.entries ?? []) {
          const { pageref: own, request } = JSON.parse(json);

          entries.push({ pageref: pageref ?? own, url: request.url });
        }

        return { pages: har?.pages, entries };
      };

      it('should return the pages and the page of each entry, even when the document is written last', async () => {
        // arrange
        const sut = new DefaultHarExporter(instance(loggerMock), file);
        const image = new NetworkRequest(
          '2',
          'https://example.com/a.png',
          'https://example.com/',
          'doc',
          undefined,
          'aut'
        );
        await sut.write(image);
        await sut.write(
          navigation('doc', 'https://example.com/', 'aut', ['runner'])
        );
        // act
        const result = await readHar(sut);
        // assert
        expect(result.pages).toEqual([
          expect.objectContaining({
            id: 'page_1',
            title: 'https://example.com/'
          })
        ]);
        expect(result.entries.map(x => x.pageref)).toEqual([
          'page_1',
          'page_1'
        ]);
        sut.end();
      });

      it('should leave out the page of a request sent by a document that is not recorded', async () => {
        // arrange
        const sut = new DefaultHarExporter(instance(loggerMock), file);
        await sut.write(networkRequest);
        // act
        const result = await readHar(sut);
        // assert
        expect(result.pages).toEqual([]);
        expect(result.entries.map(x => x.pageref)).toEqual([undefined]);
        sut.end();
      });

      it('should keep the page set by the transform', async () => {
        // arrange
        const sut = new DefaultHarExporter(instance(loggerMock), file, {
          transform: (entry: Entry): Entry => ({ ...entry, pageref: 'custom' })
        });
        await sut.write(
          navigation('doc', 'https://example.com/', 'aut', ['runner'])
        );
        // act
        const result = await readHar(sut);
        // assert
        expect(result.entries.map(x => x.pageref)).toEqual(['custom']);
        sut.end();
      });

      it('should start the pages at the epoch when stable is set', async () => {
        // arrange
        const sut = new DefaultHarExporter(instance(loggerMock), file, {
          stable: true
        });
        await sut.write(
          navigation('doc', 'https://example.com/', 'aut', ['runner'])
        );
        // act
        const result = await readHar(sut);
        // assert
        expect(result.pages?.[0].startedDateTime).toBe(
          '1970-01-01T00:00:00.000Z'
        );
        sut.end();
      });
    });

    describe('tests', () => {
      const start = (title: string, startedAt: string): string =>
        JSON.stringify({
          spec: 'cypress/e2e/a.cy.ts',
          titlePath: ['suite', title],
          attempt: 1,
          startedAt: Date.parse(startedAt)
        });

      // the transform starts the request to `/<n>` at the n-th of the times
      const writeAll = async (
        sut: DefaultHarExporter,
        count: number
      ): Promise<void> => {
        for (let index = 0; index < count; index++) {
          const url = `https://example.com/${index}`;

          await sut.write(new NetworkRequest(`${index}`, url, url, '1'));
        }
      };

      const exporterAt = (
        startedAt: string[],
        rest: DefaultHarExporterOptions = {}
      ): DefaultHarExporter =>
        new DefaultHarExporter(instance(loggerMock), file, {
          ...rest,
          transform: (entry: Entry): Entry => ({
            ...entry,
            startedDateTime:
              startedAt[Number(new URL(entry.request.url).pathname.slice(1))]
          })
        });

      it('should list only the tests that sent an entry and give each entry the ID of its test', async () => {
        // arrange
        const times = [
          '2022-04-18T09:09:35.100Z',
          '2022-04-18T09:09:35.300Z',
          '2022-04-18T09:09:35.350Z'
        ];
        const tests = new HarTests();
        tests.start(start('first', '2022-04-18T09:09:35.000Z'));
        tests.start(start('silent', '2022-04-18T09:09:35.200Z'));
        tests.start(start('third', '2022-04-18T09:09:35.250Z'));
        const sut = exporterAt(times);
        await writeAll(sut, times.length);
        // act
        const har = await sut.read(tests.timeline());
        const testrefs: (string | undefined)[] = [];
        for await (const { testref } of har?.entries ?? []) {
          testrefs.push(testref);
        }
        // assert
        expect(har?.tests).toEqual([
          {
            startedDateTime: '2022-04-18T09:09:35.000Z',
            id: 'test_1',
            titlePath: ['suite', 'first'],
            attempt: 1
          },
          {
            startedDateTime: '2022-04-18T09:09:35.250Z',
            id: 'test_2',
            titlePath: ['suite', 'third'],
            attempt: 1
          }
        ]);
        expect(testrefs).toEqual(['test_1', 'test_2', 'test_2']);
        sut.end();
      });

      it('should start the tests at the epoch when stable is set', async () => {
        // arrange
        const times = ['2022-04-18T09:09:35.100Z'];
        const tests = new HarTests();
        tests.start(start('first', '2022-04-18T09:09:35.000Z'));
        const sut = exporterAt(times, { stable: true });
        await writeAll(sut, times.length);
        // act
        const har = await sut.read(tests.timeline());
        // assert
        expect(har?.tests[0].startedDateTime).toBe('1970-01-01T00:00:00.000Z');
        sut.end();
      });

      const testrefsOf = async (har?: HarExport): Promise<unknown[]> => {
        const testrefs: unknown[] = [];

        for await (const { json, testref } of har?.entries ?? []) {
          testrefs.push(testref ?? JSON.parse(json)._testref);
        }

        return testrefs;
      };

      it('should give no test to an entry that started before the first one', async () => {
        // arrange
        const times = ['2022-04-18T09:09:34.900Z', '2022-04-18T09:09:35.100Z'];
        const tests = new HarTests();
        tests.start(start('first', '2022-04-18T09:09:35.000Z'));
        const sut = exporterAt(times);
        await writeAll(sut, times.length);
        // act
        const har = await sut.read(tests.timeline());
        // assert
        expect(await testrefsOf(har)).toEqual([undefined, 'test_1']);
        expect(har?.tests.map(x => x.id)).toEqual(['test_1']);
        sut.end();
      });

      it('should keep the test set by the transform', async () => {
        // arrange
        const tests = new HarTests();
        tests.start(start('first', '2022-04-18T09:09:35.000Z'));
        const sut = new DefaultHarExporter(instance(loggerMock), file, {
          transform: (entry: Entry): Entry => ({
            ...entry,
            startedDateTime: '2022-04-18T09:09:35.100Z',
            _testref: 'custom'
          })
        });
        await sut.write(networkRequest);
        // act
        const har = await sut.read(tests.timeline());
        // assert
        expect(await testrefsOf(har)).toEqual(['custom']);
        sut.end();
      });

      it('should give a deduped entry the test of the request that started first', async () => {
        // arrange
        const times = ['2022-04-18T09:09:35.300Z', '2022-04-18T09:09:35.100Z'];
        let written = 0;
        const tests = new HarTests();
        tests.start(start('first', '2022-04-18T09:09:35.000Z'));
        tests.start(start('second', '2022-04-18T09:09:35.200Z'));
        const sut = new DefaultHarExporter(instance(loggerMock), file, {
          dedupe: true,
          transform: (entry: Entry): Entry => ({
            ...entry,
            startedDateTime: times[written++]
          })
        });
        await sut.write(networkRequest);
        await sut.write(networkRequest);
        // act
        const har = await sut.read(tests.timeline());
        // assert
        expect(await testrefsOf(har)).toEqual(['test_1']);
        expect(har?.tests.map(x => x.titlePath[1])).toEqual(['first']);
        sut.end();
      });

      it('should list no tests when none is given', async () => {
        // arrange
        const sut = new DefaultHarExporter(instance(loggerMock), file);
        await sut.write(networkRequest);
        // act
        const har = await sut.read();
        // assert
        expect(har?.tests).toEqual([]);
        sut.end();
      });

      describe('when only some tests are kept', () => {
        const keepSecond = ({ titlePath }: { titlePath: string[] }): boolean =>
          titlePath[1] === 'second';

        it('should keep only the entries of the kept tests, numbering the tests again', async () => {
          // arrange
          const times = [
            '2022-04-18T09:09:34.900Z',
            '2022-04-18T09:09:35.100Z',
            '2022-04-18T09:09:35.300Z',
            '2022-04-18T09:09:35.500Z'
          ];
          const tests = new HarTests();
          tests.start(start('first', '2022-04-18T09:09:35.000Z'));
          tests.start(start('second', '2022-04-18T09:09:35.200Z'));
          tests.start(start('third', '2022-04-18T09:09:35.400Z'));
          const sut = exporterAt(times);
          await writeAll(sut, times.length);
          // act
          const har = await sut.read(tests.timeline().only(keepSecond));
          const urls: string[] = [];
          for await (const { json } of har?.entries ?? []) {
            urls.push(JSON.parse(json).request.url);
          }
          // assert
          expect(urls).toEqual(['https://example.com/2']);
          expect(har?.tests.map(x => [x.id, x.titlePath[1]])).toEqual([
            ['test_1', 'second']
          ]);
          sut.end();
        });

        it('should return nothing when no kept test sent an entry', async () => {
          // arrange
          const times = ['2022-04-18T09:09:35.100Z'];
          const tests = new HarTests();
          tests.start(start('first', '2022-04-18T09:09:35.000Z'));
          const sut = exporterAt(times);
          await writeAll(sut, times.length);
          // act
          const har = await sut.read(tests.timeline().only(keepSecond));
          // assert
          expect(har).toBeUndefined();
          sut.end();
        });

        it('should keep only the pages of the kept entries, numbering them again', async () => {
          // arrange
          const times = [
            '2022-04-18T09:09:35.100Z',
            '2022-04-18T09:09:35.300Z'
          ];
          const tests = new HarTests();
          tests.start(start('first', '2022-04-18T09:09:35.000Z'));
          tests.start(start('second', '2022-04-18T09:09:35.200Z'));
          const sut = exporterAt(times);
          for (const index of [0, 1]) {
            const url = `https://example.com/${index}`;
            const request = new NetworkRequest(
              `${index}`,
              url,
              url,
              `doc${index}`,
              undefined,
              'aut'
            );
            request.resourceType = 'Document';
            request.frameAncestors = Promise.resolve(['runner']);
            await sut.write(request);
          }
          // act
          const har = await sut.read(tests.timeline().only(keepSecond));
          const pagerefs: (string | undefined)[] = [];
          for await (const { pageref } of har?.entries ?? []) {
            pagerefs.push(pageref);
          }
          // assert
          expect(har?.pages.map(x => [x.id, x.title])).toEqual([
            ['page_1', 'https://example.com/1']
          ]);
          expect(pagerefs).toEqual(['page_1']);
          sut.end();
        });
      });
    });

    describe('stable', () => {
      it('should write the entries without their times, in the order they started', async () => {
        // arrange
        const startedAt: Record<string, string> = {
          'https://example.com/b': '2022-04-18T09:09:35.705Z',
          'https://example.com/a': '2022-04-18T09:09:35.585Z'
        };
        const sut = new DefaultHarExporter(instance(loggerMock), file, {
          stable: true,
          transform: (entry: Entry): Entry => ({
            ...entry,
            startedDateTime: startedAt[entry.request.url],
            connection: '7'
          })
        });
        for (const url of Object.keys(startedAt)) {
          await sut.write(new NetworkRequest('1', url, url, '1'));
        }
        // act
        const result = await readAll(sut);
        // assert
        expect(
          result?.map(({ request, startedDateTime, time, connection }) => ({
            url: request.url,
            startedDateTime,
            time,
            connection
          }))
        ).toEqual(
          ['https://example.com/a', 'https://example.com/b'].map(url => ({
            url,
            startedDateTime: '1970-01-01T00:00:00.000Z',
            time: -1,
            connection: undefined
          }))
        );
        sut.end();
      });

      it('should pass the real times to the transform', async () => {
        // arrange
        transform.mockImplementation((entry: Entry): Entry => entry);
        const sut = new DefaultHarExporter(instance(loggerMock), file, {
          stable: true,
          transform
        });
        // act
        await sut.write(networkRequest);
        // assert
        expect(transform.mock.calls[0][0].time).not.toBe(-1);
        sut.end();
      });
    });

    describe('dedupe', () => {
      const url = 'https://example.com/api';
      const at = (ms: number): string => new Date(1e12 + ms).toISOString();

      // each request gets the given start time, a comment to tell it apart and, optionally, its body
      const createExporter = (
        requests: Record<
          string,
          { startedAt: number; method?: string; body?: string; ws?: boolean }
        >,
        { dedupe }: { dedupe?: boolean } = { dedupe: true }
      ) =>
        new DefaultHarExporter(instance(loggerMock), file, {
          dedupe,
          transform: (entry: Entry): Entry => {
            const id: string = new URL(entry.request.url).pathname.slice(1);
            const { startedAt, method, body, ws } = requests[id];

            return {
              ...entry,
              startedDateTime: at(startedAt),
              comment: id,
              request: {
                ...entry.request,
                url,
                method: method ?? 'GET',
                ...(body
                  ? { postData: { mimeType: 'application/json', text: body } }
                  : {})
              },
              ...(ws
                ? {
                    _webSocketMessages: [
                      { type: 'receive', time: startedAt, opcode: 1, data: id }
                    ]
                  }
                : {})
            };
          }
        });

      const request = (id: string): NetworkRequest =>
        new NetworkRequest(
          id,
          `https://example.com/${id}`,
          'https://example.com/',
          '1'
        );

      const writeAll = async (sut: DefaultHarExporter, ids: string[]) => {
        for (const id of ids) {
          await sut.write(request(id));
        }
      };

      it('should keep the first of the repeated requests', async () => {
        // arrange
        const sut = createExporter({
          first: { startedAt: 0 },
          second: { startedAt: 1 },
          third: { startedAt: 2 }
        });
        await writeAll(sut, ['first', 'second', 'third']);
        // act
        const result = await readAll(sut);
        // assert
        expect(result?.map(x => x.comment)).toEqual(['first']);
        sut.end();
      });

      it('should keep the repeat that started first when it is written last', async () => {
        // arrange
        const sut = createExporter({
          later: { startedAt: 5 },
          earlier: { startedAt: 1 }
        });
        await writeAll(sut, ['later', 'earlier']);
        // act
        const result = await readAll(sut);
        // assert
        expect(result?.map(x => x.comment)).toEqual(['earlier']);
        sut.end();
      });

      it('should keep the repeat that started first when both are written at once', async () => {
        // arrange
        const sut = createExporter({
          later: { startedAt: 5 },
          earlier: { startedAt: 1 }
        });
        await Promise.all(
          ['later', 'earlier'].map(id => sut.write(request(id)))
        );
        // act
        const result = await readAll(sut);
        // assert
        expect(result?.map(x => x.comment)).toEqual(['earlier']);
        sut.end();
      });

      it('should keep the requests that differ in method or body', async () => {
        // arrange
        const sut = createExporter({
          get: { startedAt: 0 },
          post: { startedAt: 1, method: 'POST', body: '{"a":1}' },
          other: { startedAt: 2, method: 'POST', body: '{"a":2}' },
          repeat: { startedAt: 3, method: 'POST', body: '{"a":1}' }
        });
        await writeAll(sut, ['get', 'post', 'other', 'repeat']);
        // act
        const result = await readAll(sut);
        // assert
        expect(result?.map(x => x.comment)).toEqual(['get', 'post', 'other']);
        sut.end();
      });

      it('should keep every WebSocket entry with frames', async () => {
        // arrange
        const sut = createExporter({
          first: { startedAt: 0, ws: true },
          second: { startedAt: 1, ws: true }
        });
        await writeAll(sut, ['first', 'second']);
        // act
        const result = await readAll(sut);
        // assert
        expect(result?.map(x => x.comment)).toEqual(['first', 'second']);
        sut.end();
      });

      it.each([false, undefined])(
        'should keep the repeated requests when dedupe is %p',
        async dedupe => {
          // arrange
          const sut = createExporter(
            { first: { startedAt: 0 }, second: { startedAt: 1 } },
            { dedupe }
          );
          await writeAll(sut, ['first', 'second']);
          // act
          const result = await readAll(sut);
          // assert
          expect(result?.map(x => x.comment)).toEqual(['first', 'second']);
          sut.end();
        }
      );
    });

    it('should wait for the entries being written', async () => {
      // arrange
      let flush: (() => void) | undefined;
      when(streamMock.writable).thenReturn(true);
      when(streamMock.write(anyString(), anyFunction())).thenCall(
        (_, callback) => (flush = callback)
      );
      const write = harExporter.write(networkRequest);
      while (!flush) {
        await new Promise(resolve => setImmediate(resolve));
      }

      // act
      let done = false;
      const read = harExporter.read().then(() => (done = true));
      await new Promise(resolve => setImmediate(resolve));

      // assert
      expect(done).toBe(false);
      flush?.();
      await Promise.all([write, read]);
      expect(done).toBe(true);
    });

    it('should reject when an entry failed to be written', async () => {
      // arrange
      const error = Object.assign(new Error('no space left on device'), {
        code: 'ENOSPC'
      });
      when(streamMock.writable).thenReturn(true);
      when(streamMock.write(anyString(), anyFunction())).thenCall(
        (_, callback) => callback(error)
      );
      await harExporter.write(networkRequest).catch(() => undefined);

      // act
      const result = harExporter.read();

      // assert
      await expect(result).rejects.toThrow(error);
    });
  });

  describe('end', () => {
    it('should close the stream', () => {
      // act
      harExporter.end();

      // assert
      verify(streamMock.end()).once();
    });
  });

  describe('write', () => {
    it('should write the entry to the buffer', async () => {
      // arrange
      when(streamMock.writable).thenReturn(true);
      when(streamMock.write(anyString(), anyFunction())).thenCall(
        (_, callback) => callback()
      );
      when(optionsSpy.filter).thenReturn(predicate);
      predicate.mockReturnValue(false);

      // act
      await harExporter.write(networkRequest);

      // assert
      verify(streamMock.write(anyString(), anyFunction())).once();
    });

    it('should write the entry to the buffer if the predicate returns throws an error', async () => {
      // arrange
      when(streamMock.writable).thenReturn(true);
      when(optionsSpy.filter).thenReturn(predicate);
      when(streamMock.write(anyString(), anyFunction())).thenCall(
        (_, callback) => callback()
      );
      predicate.mockReturnValue(
        Promise.reject(new Error('something went wrong'))
      );

      // act
      await harExporter.write(networkRequest);

      // assert
      verify(streamMock.write(anyString(), anyFunction())).once();
    });

    it('should warn with the error when the predicate throws an error', async () => {
      // arrange
      const error = new Error('something went wrong');
      when(streamMock.writable).thenReturn(true);
      when(optionsSpy.filter).thenReturn(predicate);
      when(streamMock.write(anyString(), anyFunction())).thenCall(
        (_, callback) => callback()
      );
      predicate.mockReturnValue(Promise.reject(error));

      // act
      await harExporter.write(networkRequest);

      // assert
      verify(
        loggerMock.warn(match(/'filter' function threw an error/), error)
      ).once();
    });

    it('should transform the entry before writing to the buffer', async () => {
      // arrange
      const entry = { foo: 'bar' } as unknown as Entry;
      const entryString = HarBuilder.formatEntry(entry);
      when(streamMock.writable).thenReturn(true);
      when(streamMock.write(anyString(), anyFunction())).thenCall(
        (_, callback) => callback()
      );
      when(optionsSpy.transform).thenReturn(transform);
      transform.mockReturnValue(Promise.resolve(entry));

      // act
      await harExporter.write(networkRequest);

      // assert
      verify(streamMock.write(entryString, anyFunction())).once();
    });

    it('should skip the entry when the transformation is failed with an error', async () => {
      // arrange
      when(streamMock.writable).thenReturn(true);
      when(streamMock.write(anyString(), anyFunction())).thenCall(
        (_, callback) => callback()
      );
      when(optionsSpy.transform).thenReturn(transform);
      transform.mockReturnValue(
        Promise.reject(new Error('Something went wrong.'))
      );

      // act
      await harExporter.write(networkRequest);

      // assert
      verify(streamMock.write(anyString(), anyFunction())).never();
    });

    it('should log the error when the transformation is failed with an error', async () => {
      // arrange
      const error = new Error('Something went wrong.');
      when(streamMock.writable).thenReturn(true);
      when(optionsSpy.transform).thenReturn(transform);
      when(optionsSpy.transformPath).thenReturn('transform.js');
      transform.mockReturnValue(Promise.reject(error));

      // act
      await harExporter.write(networkRequest);

      // assert
      verify(
        loggerMock.err(
          match(/'transform' function in 'transform.js' threw an error/),
          error
        )
      ).once();
    });

    it('should warn once and skip the entries when the transformation returns no entry', async () => {
      // arrange
      when(streamMock.writable).thenReturn(true);
      when(streamMock.write(anyString(), anyFunction())).thenCall(
        (_, callback) => callback()
      );
      when(optionsSpy.transform).thenReturn(transform);
      when(optionsSpy.transformPath).thenReturn('transform.js');
      transform.mockReturnValue(undefined as unknown as Entry);

      // act
      await harExporter.write(networkRequest);
      await harExporter.write(networkRequest);

      // assert
      verify(streamMock.write(anyString(), anyFunction())).never();
      verify(
        loggerMock.warn(
          match(/'transform.js' returned undefined.*return entry/)
        )
      ).once();
    });

    it('should not write the entry to the buffer if the predicate returns true', async () => {
      // arrange
      when(streamMock.writable).thenReturn(true);
      when(streamMock.write(anyString(), anyFunction())).thenCall(
        (_, callback) => callback()
      );
      when(optionsSpy.filter).thenReturn(predicate);
      predicate.mockReturnValue(true);

      // act
      await harExporter.write(networkRequest);

      // assert
      verify(streamMock.write(anyString(), anyFunction())).never();
    });

    it('should not write the entry to the buffer if the buffer is not writable', async () => {
      // arrange
      when(streamMock.writable).thenReturn(false);
      when(streamMock.write(anyString(), anyFunction())).thenCall(
        (_, callback) => callback()
      );
      when(optionsSpy.filter).thenReturn(predicate);
      predicate.mockReturnValue(false);

      // act
      await harExporter.write(networkRequest);

      // assert
      verify(streamMock.write(anyString(), anyFunction())).never();
    });

    it('should not write the entry to the buffer if the buffer is ended while the entry is being processed', async () => {
      // arrange
      let ended = false;
      when(streamMock.closed).thenReturn(false);
      when(streamMock.writable).thenCall(() => !ended);
      when(streamMock.end()).thenCall(() => (ended = true));
      when(streamMock.write(anyString(), anyFunction())).thenCall(
        (_, callback) =>
          callback(ended ? new Error('write after end') : undefined)
      );
      when(optionsSpy.transform).thenReturn(transform);
      transform.mockImplementation(entry => {
        harExporter.end();

        return entry;
      });

      // act
      await harExporter.write(networkRequest);

      // assert
      verify(streamMock.write(anyString(), anyFunction())).never();
    });
  });
});
