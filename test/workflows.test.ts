// Run every shared workflow case against tsonik's workflows module.
//
// The cases live in the definition files, workflows/*.json in the
// iconik-sdk-generator repo, and are the same ones the Python and Go SDKs and
// the CLI must pass. For each case the workflow runs against a fake fetch that
// answers with the case's canned responses, then the calls it made (method,
// service, path, query, JSON body, in order) and its result, error or refusal
// are compared with what the case expects. A few checks at the end cover what
// only the TypeScript library has.
//
// Hand-written; copied to test/ by targets/ts/build.py, which compiles it with
// tsconfig.test.json and runs it with the definitions directory as its argument:
//
//	node .testdist/test/workflows.test.js <generator repo>/workflows

import { client as assetsClient } from '../src/assets/client.gen.js';
import { client as filesClient } from '../src/files/client.gen.js';
import * as root from '../src/index.js';
import { client as metadataClient } from '../src/metadata/client.gen.js';
import * as workflows from '../src/workflows.js';

// the package has no @types/node, so node's own modules are loaded untyped
declare const process: { argv: string[]; exit(code: number): void };
const fs: any = await import('node:fs' as string);

const ASSET_ID = 'aaaaaaaa-0000-0000-0000-000000000001';
const STORAGE_ID = 'dddddddd-0000-0000-0000-000000000001';
const RUN: Record<string, (inputs: any) => Promise<object>> = {
  'create-asset': workflows.createAsset,
  'purge-asset': workflows.purgeAsset,
  'read-asset': workflows.readAsset,
  'find-asset': workflows.findAsset,
  'update-asset': workflows.updateAsset,
  'publish-asset': workflows.publishAsset,
};

/** One canned answer of a case, as the fake fetch gives it. */
const answer = (canned: any): Response => {
  if (canned.no_answer) {
    // what node's fetch throws for a refused connection
    throw Object.assign(new TypeError('fetch failed'), { cause: new Error('connect ECONNREFUSED') });
  }
  if (canned.unreadable) {
    // the status arrives, then the connection drops while the body is read
    const broken = new ReadableStream({ start: (c) => c.error(new Error('connection reset')) });
    return new Response(broken, { status: canned.status });
  }
  if ('text' in canned) {
    return new Response(canned.text, { status: canned.status, headers: { 'content-type': 'text/html' } });
  }
  return canned.body === null
    ? new Response(null, { status: canned.status })
    : new Response(JSON.stringify(canned.body), {
        status: canned.status,
        headers: { 'content-type': 'application/json' },
      });
};

/** Set when a workflow made more calls than its case has canned responses. */
let ranOut = '';

/** Answer every request of the clients the workflows use from `responses`; returns the calls made. */
const fakeIconik = (responses: any[]): any[] => {
  const left = [...responses];
  const calls: any[] = [];
  for (const client of [assetsClient, filesClient, metadataClient]) {
    client.setConfig({
      fetch: async (input) => {
        const request = input as Request;
        // as the real fetch does for a request whose signal is already aborted
        request.signal.throwIfAborted();
        const url = new URL(request.url);
        // the client's base URL is https://app.iconik.io/API/<service>
        const [, service, path] = /^\/API\/([^/]+)(\/.*)$/.exec(url.pathname) ?? [];
        const text = await request.text();
        calls.push({
          method: request.method,
          service,
          path,
          query: Object.fromEntries(url.searchParams),
          body: text ? JSON.parse(text) : null,
        });
        if (!left.length) {
          ranOut = `the canned responses ran out: the workflow made call ${calls.length} (${request.method} ${path}), and there are only ${responses.length}`;
          throw new Error(ranOut);
        }
        return answer(left.shift());
      },
    });
  }
  return calls;
};

/** JSON with sorted keys, so two values compare equal whatever their key order. */
const canon = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );

/** What a workflow did with `inputs`, in the shape a case expects it. */
const outcome = async (definition: any, inputs: unknown, noAnswer = false): Promise<any> => {
  const outputs = (result: any) =>
    Object.fromEntries(Object.keys(definition.outputs).map((k) => [k, result[k]]));
  try {
    return { expect_result: outputs(await RUN[definition.name]!(inputs)) };
  } catch (e) {
    if (e instanceof workflows.InputError) {
      return { expect_refusal: { input: e.input, message: e.message } };
    }
    if (!(e instanceof workflows.WorkflowError)) {
      throw e;
    }
    // the detail of a call that got no answer is the language's own error
    // text, so a case leaves it out: only require that there is one
    if (noAnswer && !(typeof e.detail === 'string' && e.detail)) {
      return { expect_error: 'no answer, and the detail is not a text' };
    }
    return {
      expect_error: {
        step: e.step,
        kind: e.kind,
        status: e.status,
        ...(noAnswer ? {} : { detail: e.detail }),
        file_index: e.fileIndex,
        file_list: e.fileList ?? null,
        file_path: e.filePath,
        asset_ids: e.assetIds,
        cleaned_up: e.cleanedUp,
        clean_up_stopped_at: e.cleanUpStoppedAt,
        safe_to_run_again: e.safeToRunAgain,
        result: outputs(e.result),
      },
    };
  }
};

/** Problems with one case (empty when it passes). */
const runCase = async (definition: any, c: any): Promise<string[]> => {
  const calls = fakeIconik(c.responses);
  const noAnswer = Boolean(c.expect_error && !('detail' in c.expect_error));
  const got = await outcome(definition, c.inputs, noAnswer);
  const out: string[] = [];
  // a refusal case expects no calls, so this also proves a refusal calls nothing
  if (canon(calls) !== canon(c.expect_calls)) {
    out.push(`calls differ\n  got  ${canon(calls)}\n  want ${canon(c.expect_calls)}`);
  }
  const want = Object.fromEntries(
    ['expect_result', 'expect_error', 'expect_refusal'].filter((k) => k in c).map((k) => [k, c[k]]),
  );
  if (canon(got) !== canon(want)) {
    out.push(`outcome differs\n  got  ${canon(got)}\n  want ${canon(want)}`);
  }
  return out;
};

// ------------------------------------------------- TypeScript-only checks --

const caught = async (run: () => Promise<unknown>): Promise<any> => {
  try {
    await run();
  } catch (e) {
    return e;
  }
  return undefined;
};

const want = (problems: string[], ok: boolean, what: string): void => {
  if (!ok) {
    problems.push(what);
  }
};

// a purge waits between two looks at an asset's file records; no test should
workflows.confirmation.waitMs = 0;

const FILE = { storage_id: STORAGE_ID, path: 'media/2026/interview.mov' };
const GONE = { status: 204, body: null };
// the answer of a check that the view, collection or storage named exists
const EXISTS = { status: 200, body: {} };
// the answers of a purge or a clean up before its delete: the file sets are
// removed with the media kept, then no file set and no file is listed
const KEPT = [GONE, { status: 200, body: { objects: [] } }, { status: 200, body: { objects: [] } }];
const CREATED = [
  { status: 201, body: { id: ASSET_ID } },
  { status: 201, body: { id: 'ffffffff-0000-0000-0000-000000000001' } },
];

const OWN: Record<string, () => Promise<string[]>> = {
  // must run first: it needs the clients as they are before configure()
  'a-workflow-before-configure-says-to-call-configure': async () => {
    const calls = fakeIconik([]);
    const e = await caught(() => workflows.createAsset({ title: 'Interview' }));
    const out: string[] = [];
    want(out, e instanceof Error && !(e instanceof workflows.InputError) && e.message.includes('configure('), `got ${e}`);
    want(out, calls.length === 0, `${calls.length} calls were made`);
    root.configure({ appId: 'test-app-id', authToken: 'test-auth-token' });
    return out;
  },
  'a-missing-inputs-argument-is-refused': async () => {
    const calls = fakeIconik([]);
    const out: string[] = [];
    for (const [run, input] of [
      [workflows.createAsset, 'title'],
      [workflows.purgeAsset, 'asset_id'],
      [workflows.readAsset, 'asset_id'],
      [workflows.findAsset, 'storage_id'],
      [workflows.updateAsset, 'asset_id'],
      [workflows.publishAsset, 'title'],
    ] as const) {
      const e = await caught(() => (run as any)());
      want(out, e instanceof workflows.InputError && e.message === `${input} is required`, `${input}: got ${e}`);
    }
    const e = await caught(() => (workflows.createAsset as any)('Interview'));
    want(out, e instanceof workflows.InputError && e.input === 'inputs', `a string as inputs: got ${e}`);
    want(out, calls.length === 0, `${calls.length} calls were made`);
    return out;
  },
  'the-message-of-a-failed-file-step-says-what-is-left': async () => {
    fakeIconik([EXISTS, ...CREATED, { status: 400, body: { errors: ['no such storage'] } }]);
    const e = await caught(() => workflows.createAsset({ title: 'Interview', files: [FILE] }));
    const message: string = e?.message ?? '';
    const out: string[] = [];
    for (const part of ['create-the-file-set', 'files[0]', FILE.path, 'status 400', '{"errors":["no such storage"]}', ASSET_ID, 'left in place']) {
      want(out, message.includes(part), `"${part}" is not in the message: ${message}`);
    }
    return out;
  },
  'the-message-says-whether-the-asset-may-exist': async () => {
    const out: string[] = [];
    const unknown = 'the asset may exist in iconik, but its ID is not known';
    for (const [canned, fate] of [
      [{ no_answer: true }, unknown],
      [{ status: 201, body: { title: 'Interview' } }, unknown],
      [{ status: 400, body: { errors: ['no'] } }, 'no asset was made'],
    ] as const) {
      fakeIconik([canned]);
      const e = await caught(() => workflows.createAsset({ title: 'Interview', clean_up_on_failure: true }));
      want(out, String(e?.message).endsWith(`; ${fate}`), `${JSON.stringify(canned)}: ${e?.message}`);
    }
    return out;
  },
  'the-message-of-a-half-done-clean-up-says-deleted-but-not-purged': async () => {
    fakeIconik([EXISTS, ...CREATED, { status: 400, body: null }, ...KEPT, GONE, { status: 500, body: null }]);
    const e = await caught(() => workflows.createAsset({ title: 'Interview', files: [FILE], clean_up_on_failure: true }));
    const message: string = e?.message ?? '';
    const out: string[] = [];
    want(out, message.includes(`asset ${ASSET_ID} was deleted but not purged, clean up failed at purge-the-asset with status 500`), message);
    want(out, !message.includes('left in place') && e?.cleanedUp === false, message);
    return out;
  },
  'a-body-that-breaks-while-it-is-read-keeps-its-status': async () => {
    fakeIconik([{ status: 201, unreadable: true }]);
    const e = await caught(() => workflows.createAsset({ title: 'Interview' }));
    const out: string[] = [];
    want(out, e instanceof workflows.WorkflowError && e.step === 'create-the-asset' && e.status === 201, `got ${e}, status ${e?.status}`);
    want(out, String(e?.detail).includes('connection reset') && String(e?.message).includes('may exist'), `detail: ${e?.detail}, message: ${e?.message}`);
    return out;
  },
  'a-client-set-to-throw-still-cleans-up': async () => {
    const calls = fakeIconik([EXISTS, ...CREATED.slice(0, 1), { status: 500, body: { errors: ['boom'] } }, ...KEPT, GONE, GONE]);
    const clients = [assetsClient, filesClient, metadataClient];
    clients.forEach((client) => client.setConfig({ throwOnError: true }));
    const e = await caught(() => workflows.createAsset({ title: 'Interview', files: [FILE], clean_up_on_failure: true }));
    clients.forEach((client) => client.setConfig({ throwOnError: false }));
    const out: string[] = [];
    want(out, e instanceof workflows.WorkflowError && e.step === 'create-the-format' && e.status === 500, `got ${e}`);
    want(out, e?.result?.asset_id === ASSET_ID && e?.cleanedUp === true && calls.length === 8, `asset ${e?.result?.asset_id}, cleaned up ${e?.cleanedUp}, ${calls.length} calls`);
    return out;
  },
  'a-client-that-answers-with-the-data-alone-still-works': async () => {
    const clients = [assetsClient, filesClient, metadataClient];
    clients.forEach((client) => client.setConfig({ responseStyle: 'data' }));
    const out: string[] = [];
    fakeIconik([...KEPT, GONE, GONE]);
    const done = await caught(async () => {
      const result = await workflows.purgeAsset({ asset_id: ASSET_ID });
      want(out, result.steps_completed.length === 5, `steps: ${result.steps_completed}`);
    });
    want(out, done === undefined, `a purge that iconik accepted threw ${done}`);
    fakeIconik([{ no_answer: true }]);
    const e = await caught(() => workflows.purgeAsset({ asset_id: ASSET_ID }));
    clients.forEach((client) => client.setConfig({ responseStyle: 'fields' }));
    want(out, e instanceof workflows.WorkflowError && e.status === null && e.step === 'remove-the-file-sets', `no answer: got ${e}`);
    return out;
  },
  'a-read-keeps-its-protections-whatever-the-client-is-set-to': async () => {
    const clients = [assetsClient, filesClient, metadataClient];
    clients.forEach((client) => client.setConfig({ throwOnError: true, responseStyle: 'data' }));
    const out: string[] = [];
    const empty = { status: 200, body: { objects: [] } };
    // a client set to throw must not turn the metadata 404 into a failure
    fakeIconik([{ status: 200, body: { id: ASSET_ID, in_collections: ['c'] } }, empty, empty, empty, { status: 404, body: null }]);
    const read: any = await caught(async () => {
      const result = await workflows.readAsset({ asset_id: ASSET_ID });
      want(out, canon(result.metadata) === '{}' && result.steps_completed.length === 4, `read: ${canon(result)}`);
      // a copy: changing one must not change the other
      want(out, canon(result.collection_ids) === '["c"]' && result.collection_ids !== result.asset.in_collections, 'collection_ids is not a copy of in_collections');
    });
    want(out, read === undefined, `a read of an asset with no metadata threw ${read}`);
    // the status arrives, the body does not: the status is kept
    fakeIconik([{ status: 200, body: { id: ASSET_ID } }, { status: 200, unreadable: true }]);
    const e = await caught(() => workflows.readAsset({ asset_id: ASSET_ID }));
    clients.forEach((client) => client.setConfig({ throwOnError: false, responseStyle: 'fields' }));
    want(out, e instanceof workflows.WorkflowError && e.step === 'read-the-formats' && e.status === 200, `got ${e}, status ${e?.status}`);
    want(out, e?.cleanedUp === false && e?.fileIndex === null && e?.result?.asset?.id === ASSET_ID, `cleaned up ${e?.cleanedUp}, file ${e?.fileIndex}, result ${canon(e?.result)}`);
    return out;
  },
  'a-storage-id-that-is-a-javascript-keyword-is-a-key-like-any-other': async () => {
    const empty = { status: 200, body: { objects: [] } };
    fakeIconik([
      { status: 200, body: { id: ASSET_ID } },
      empty,
      { status: 200, body: { objects: [{ id: 'fs', storage_id: '__proto__' }] } },
      empty, // the empty page that ends the file sets
      empty,
      { status: 200, body: { name: 'Media' } },
      { status: 404, body: null },
    ]);
    const result = await workflows.readAsset({ asset_id: ASSET_ID });
    const got = JSON.stringify(result.storages);
    return got === '{"__proto__":{"name":"Media"}}' ? [] : [`storages: ${got}`];
  },
  'a-clean-up-that-throws-keeps-the-original-failure': async () => {
    fakeIconik([EXISTS, ...CREATED.slice(0, 1), { status: 500, body: null }]);
    // after the storage check and the format, the clean up is the next thing
    // to read the files client's config
    const filesAny = filesClient as any;
    const getConfig = filesAny.getConfig;
    const files = filesClient.getConfig().fetch!;
    let sent = 0;
    filesClient.setConfig({
      fetch: async (...args) => {
        if (++sent === 2) {
          filesAny.getConfig = () => {
            throw new Error('not an answer from iconik');
          };
        }
        return files(...args);
      },
    });
    const e = await caught(() => workflows.createAsset({ title: 'Interview', files: [FILE], clean_up_on_failure: true }));
    filesAny.getConfig = getConfig;
    const out: string[] = [];
    want(out, e instanceof workflows.WorkflowError && e.step === 'create-the-format' && e.status === 500, `got ${e}`);
    want(out, e?.result?.asset_id === ASSET_ID && e?.cleanedUp === false, `asset ${e?.result?.asset_id}, cleaned up ${e?.cleanedUp}`);
    want(out, canon(e?.result?.warnings) === canon(['clean up failed at remove-the-file-sets with no answer from iconik']), `warnings: ${canon(e?.result?.warnings)}`);
    want(out, e?.cleanUpStoppedAt === 'remove-the-file-sets' && e?.safeToRunAgain === false, `stopped at ${e?.cleanUpStoppedAt}, safe ${e?.safeToRunAgain}`);
    return out;
  },
  'a-metadata-number-that-is-not-finite-is-refused': async () => {
    const calls = fakeIconik([]);
    const out: string[] = [];
    for (const value of [Infinity, -Infinity, NaN, ['ok', NaN]]) {
      const e = await caught(() =>
        workflows.createAsset({ title: 'Interview', metadata: { view_id: '11111111-0000-0000-0000-000000000001', values: { Length: value } } }),
      );
      want(
        out,
        e instanceof workflows.InputError && e.message === 'metadata.values.Length must be a string, a number or a boolean, or a list of those',
        `${value}: got ${e}`,
      );
    }
    want(out, calls.length === 0, `${calls.length} calls were made`);
    return out;
  },
  'configure-drops-repeated-trailing-slashes': async () => {
    const out: string[] = [];
    for (const given of ['https://iconik.example', 'https://iconik.example//', 'https://iconik.example/API', 'https://iconik.example/API///']) {
      root.configure({ appId: 'test-app-id', authToken: 'test-auth-token', baseUrl: given });
      const got = assetsClient.getConfig().baseUrl;
      want(out, got === 'https://iconik.example/API/assets', `${given} gave ${got}`);
    }
    root.configure({ appId: 'test-app-id', authToken: 'test-auth-token' });
    return out;
  },
  'the-message-of-a-cleaned-up-failure-says-so': async () => {
    fakeIconik([EXISTS, ...CREATED, { status: 502, text: '<html>Bad Gateway</html>' }, ...KEPT, GONE, GONE]);
    const e = await caught(() => workflows.createAsset({ title: 'Interview', files: [FILE], clean_up_on_failure: true }));
    const message: string = e?.message ?? '';
    return ['status 502', 'Bad Gateway', ASSET_ID, 'cleaned up']
      .filter((part) => !message.includes(part))
      .map((part) => `"${part}" is not in the message: ${message}`);
  },
  'a-purge-waits-between-rounds-and-a-clean-up-that-cannot-keep-the-media-leaves-the-asset': async () => {
    const out: string[] = [];
    const listed = { status: 200, body: { objects: [{ id: 'x' }] } };
    workflows.confirmation.waitMs = 30;
    fakeIconik([GONE, listed, ...KEPT.slice(1), GONE, GONE]);
    const started = Date.now();
    const done = await workflows.purgeAsset({ asset_id: ASSET_ID });
    workflows.confirmation.waitMs = 0;
    want(out, Date.now() - started >= 25 && done.steps_completed.length === 6, `${Date.now() - started} ms, steps: ${done.steps_completed}`);
    fakeIconik([EXISTS, ...CREATED, { status: 400, body: null }, { status: 500, body: null }]);
    const e = await caught(() => workflows.createAsset({ title: 'Interview', files: [FILE], clean_up_on_failure: true }));
    const message: string = e?.message ?? '';
    want(out, message.endsWith(`asset ${ASSET_ID} was left in place, clean up failed at remove-the-file-sets with status 500`), message);
    want(out, e?.cleanedUp === false, 'cleanedUp is true');
    return out;
  },
  'no-answer-keeps-the-underlying-error-as-the-cause': async () => {
    fakeIconik([{ no_answer: true }]);
    const e = await caught(() => workflows.purgeAsset({ asset_id: ASSET_ID }));
    const out: string[] = [];
    want(out, e instanceof workflows.WorkflowError && e.cause instanceof TypeError, `cause is ${e?.cause}`);
    want(out, String(e?.message).includes('no answer') && String(e?.detail).includes('ECONNREFUSED'), `message: ${e?.message}, detail: ${e?.detail}`);
    return out;
  },
  'an-update-sends-only-what-is-given-whatever-the-client-is-set-to': async () => {
    const clients = [assetsClient, filesClient, metadataClient];
    clients.forEach((client) => client.setConfig({ throwOnError: true, responseStyle: 'data' }));
    const out: string[] = [];
    const ok = { status: 200, body: { id: ASSET_ID, title: 'kept' } };
    const fileId = 'BBBBBBBB-0000-0000-0000-000000000001';
    const fileSetId = '55555555-0000-0000-0000-000000000001';
    // undefined and null are both "not given"; a size of 0 is given
    const calls = fakeIconik([ok, ok, ok, { status: 404, body: null }]);
    const done: any = await caught(async () => {
      const result = await workflows.updateAsset({
        asset_id: ASSET_ID,
        title: undefined,
        external_id: 'X-1',
        metadata: undefined,
        collections: { add: undefined, remove: null },
        formats: null,
        files: { add: undefined, change: [{ id: fileId, size: 0, status: undefined, path: null }] },
        file_sets: { remove: [fileSetId] },
        delete_source: undefined,
      });
      want(out, canon(calls.map((c) => c.body)) === canon([null, { external_id: 'X-1' }, { size: 0 }, null]), `bodies: ${canon(calls.map((c) => c.body))}`);
      want(out, calls[2]?.path === `/v1/assets/${ASSET_ID}/files/${fileId.toLowerCase()}/`, `path: ${calls[2]?.path}`);
      // a client set to throw must not turn the removal's 404 into a failure
      want(out, canon(result.warnings) === canon([`file set ${fileSetId} is not on the asset, so there was nothing to remove`]), `warnings: ${canon(result.warnings)}`);
      want(out, canon(result.steps_completed) === canon(['read-the-asset', 'change-the-asset', 'change-the-file-record']), `steps: ${result.steps_completed}`);
    });
    want(out, done === undefined, `an update that iconik accepted threw ${done}`);
    fakeIconik([ok, { status: 204, body: null }, { status: 500, body: { errors: ['boom'] } }]);
    const e = await caught(() => workflows.updateAsset({ asset_id: ASSET_ID, file_sets: { remove: [fileId, fileSetId] } }));
    clients.forEach((client) => client.setConfig({ throwOnError: false, responseStyle: 'fields' }));
    want(out, e instanceof workflows.WorkflowError && e.step === 'remove-the-file-set' && e.status === 500, `got ${e}`);
    want(out, e?.fileIndex === 1 && e?.fileList === 'file_sets.remove' && e?.cleanedUp === false, `index ${e?.fileIndex}, list ${e?.fileList}, cleaned up ${e?.cleanedUp}`);
    const wanted = `remove-the-file-set failed for file_sets.remove[1]: status 500, {"errors":["boom"]}; the update of asset ${ASSET_ID} stopped there and nothing was undone`;
    want(out, e?.message === wanted, `message: ${e?.message}`);
    return out;
  },
  'an-update-refuses-a-metadata-number-that-is-not-finite': async () => {
    const calls = fakeIconik([]);
    const e = await caught(() =>
      workflows.updateAsset({ asset_id: ASSET_ID, metadata: { view_id: '11111111-0000-0000-0000-000000000001', values: { Length: NaN } } }),
    );
    const out: string[] = [];
    want(out, e instanceof workflows.InputError && e.message === 'metadata.values.Length must be a string, a number or a boolean, or a list of those', `got ${e}`);
    want(out, calls.length === 0, `${calls.length} calls were made`);
    return out;
  },
  'a-publish-reports-positions-in-files-and-says-what-became-of-the-asset': async () => {
    const out: string[] = [];
    const other = 'aaaaaaaa-0000-0000-0000-000000000002';
    const on = (assetId: string) => ({ status: 200, body: { objects: [{ id: 'f', asset_id: assetId }], pages: 1 } });
    const none = { status: 200, body: { objects: [], pages: 1 } };
    const second = { storage_id: STORAGE_ID, path: 'media/2026/b-roll.mov' };
    const ok = { status: 200, body: { id: ASSET_ID } };
    // the first file is on the asset, the second is not: it is files[1], though it is the only one added
    fakeIconik([on(ASSET_ID.toUpperCase()), none, ok, EXISTS, { status: 200, body: { objects: [] } }, { status: 500, body: null }]);
    let e = await caught(() => workflows.publishAsset({ title: undefined, asset_id: ASSET_ID, files: [FILE, second], clean_up_on_failure: true }));
    want(out, e instanceof workflows.WorkflowError && e.step === 'create-the-format' && e.fileIndex === null, `got ${e}`);
    fakeIconik([on(ASSET_ID), none, ok, EXISTS, ok, { status: 200, body: { objects: [{ id: 'ffffffff-0000-0000-0000-000000000001', name: 'ORIGINAL' }] } }, { status: 200, body: { objects: [] } }, { status: 400, body: null }]);
    e = await caught(() => workflows.publishAsset({ title: 'Interview', files: [FILE, second] }));
    want(out, e?.fileIndex === 1 && e?.fileList === 'files' && e?.cleanedUp === false && e?.result?.action === 'updated', `index ${e?.fileIndex}, list ${e?.fileList}, action ${e?.result?.action}`);
    // the file that is on the asset keeps its place in the lists, and nothing was half-made
    want(out, canon(e?.result?.file_ids) === '["f"]' && canon(e?.result?.file_set_ids) === '[""]' && e?.safeToRunAgain === true, `file_ids ${canon(e?.result?.file_ids)}, file_set_ids ${canon(e?.result?.file_set_ids)}, safe ${e?.safeToRunAgain}`);
    let wanted = `create-the-file-set failed for files[1] "${second.path}": status 400, null; the update of asset ${ASSET_ID} stopped there and nothing was undone`;
    want(out, e?.message === wanted, `message: ${e?.message}`);
    // collection_id is not a list, so a failed add-to-collection names no position
    fakeIconik([ok, EXISTS, { status: 404, body: null }]);
    e = await caught(() => workflows.publishAsset({ asset_id: ASSET_ID, collection_id: other }));
    want(out, e?.step === 'add-to-collection' && e?.fileIndex === null && e?.fileList === undefined, `step ${e?.step}, index ${e?.fileIndex}, list ${e?.fileList}`);
    want(out, String(e?.message).startsWith('add-to-collection failed: status 404'), `message: ${e?.message}`);
    // a failed lookup, and files on two assets: nothing was made or changed
    fakeIconik([none, { status: 500, body: null }]);
    e = await caught(() => workflows.publishAsset({ title: 'Interview', files: [FILE, second] }));
    wanted = `find-the-file-records failed for files[1] "${second.path}": status 500, null; nothing was made or changed`;
    want(out, e?.message === wanted && e?.result?.action === null, `message: ${e?.message}, action ${e?.result?.action}`);
    fakeIconik([on(other), on(ASSET_ID)]);
    e = await caught(() => workflows.publishAsset({ title: 'Interview', files: [FILE, second] }));
    wanted = `find-the-file-records failed: the files are on more than one asset: ${ASSET_ID}, ${other}; nothing was made or changed`;
    want(out, e?.message === wanted && e?.fileIndex === null, `message: ${e?.message}`);
    want(out, e?.kind === 'files-on-several-assets' && e?.status === null && canon(e?.assetIds) === canon([ASSET_ID, other]), `kind ${e?.kind}, status ${e?.status}, assets ${canon(e?.assetIds)}`);
    return out;
  },
  'a-failed-check-says-that-nothing-was-made-or-changed': async () => {
    const out: string[] = [];
    const gone = { status: 404, body: null };
    const view = '11111111-0000-0000-0000-000000000001';
    // create: no clean up is started, though it was asked for
    let calls = fakeIconik([gone]);
    let e = await caught(() => workflows.createAsset({ title: 'Interview', files: [FILE], clean_up_on_failure: true }));
    let wanted = `check-the-storage-exists failed for files[0] "${FILE.path}": status 404, null; nothing was made or changed`;
    want(out, e?.message === wanted && calls.length === 1, `message: ${e?.message}, ${calls.length} calls`);
    want(out, e?.filePath === FILE.path && e?.safeToRunAgain === true && e?.cleanedUp === false && e?.cleanUpStoppedAt === null, `path ${e?.filePath}, safe ${e?.safeToRunAgain}, cleaned up ${e?.cleanedUp}, stopped at ${e?.cleanUpStoppedAt}`);
    // no answer is no reason to think anything was made either
    fakeIconik([{ no_answer: true }]);
    e = await caught(() => workflows.createAsset({ title: 'Interview', metadata: { view_id: view, values: { Reporter: 'Ada' } } }));
    want(out, e?.step === 'check-the-view-exists' && e?.kind === 'no-answer' && e?.safeToRunAgain === true && String(e?.message).endsWith('; nothing was made or changed'), `step ${e?.step}, kind ${e?.kind}, safe ${e?.safeToRunAgain}, message: ${e?.message}`);
    // update: after read-the-asset, before the first change
    calls = fakeIconik([{ status: 200, body: { id: ASSET_ID } }, EXISTS, gone]);
    e = await caught(() => workflows.updateAsset({ asset_id: ASSET_ID, title: 'New', collections: { add: [ASSET_ID, STORAGE_ID] } }));
    wanted = 'check-the-collection-exists failed for collections.add[1]: status 404, null; nothing was made or changed';
    want(out, e?.message === wanted && calls.length === 3 && e?.safeToRunAgain === true && e?.filePath === null, `message: ${e?.message}, ${calls.length} calls`);
    // a stop of the workflow's own has no status to write
    fakeIconik([{ status: 200, body: { id: ASSET_ID, status: 'DELETED' } }]);
    e = await caught(() => workflows.updateAsset({ asset_id: ASSET_ID, title: 'New' }));
    wanted = `read-the-asset failed: the asset is deleted; the update of asset ${ASSET_ID} stopped there and nothing was undone`;
    want(out, e?.message === wanted && e?.kind === 'asset-is-deleted' && e?.status === null, `message: ${e?.message}, kind ${e?.kind}, status ${e?.status}`);
    return out;
  },
  'an-aborted-signal-cancels-the-step-and-the-clean-up-still-runs': async () => {
    const out: string[] = [];
    // aborted before the start: the first step is cancelled and nothing is sent
    let calls = fakeIconik([]);
    let e = await caught(() => workflows.purgeAsset({ asset_id: ASSET_ID }, { signal: AbortSignal.abort() }));
    want(out, e instanceof workflows.WorkflowError && e.step === 'remove-the-file-sets' && e.kind === 'cancelled' && e.status === null, `got ${e}, kind ${e?.kind}`);
    want(out, typeof e?.detail === 'string' && e.detail !== '' && String(e?.message).startsWith('remove-the-file-sets was cancelled: ') && calls.length === 0, `detail: ${e?.detail}, message: ${e?.message}, ${calls.length} calls`);
    // aborted while create-the-format is on its way, so that call gets no
    // answer: the partial result is kept, and the clean up runs without the
    // aborted signal
    const stopper = new AbortController();
    calls = fakeIconik([EXISTS, CREATED[0], ...KEPT, GONE, GONE]);
    const files = filesClient.getConfig().fetch!;
    let sent = 0;
    filesClient.setConfig({
      fetch: async (...args) => {
        if (++sent === 2) {
          stopper.abort();
        }
        return files(...args);
      },
    });
    e = await caught(() => workflows.createAsset({ title: 'Interview', files: [FILE], clean_up_on_failure: true }, { signal: stopper.signal }));
    want(out, e instanceof workflows.WorkflowError && e.step === 'create-the-format' && e.kind === 'cancelled' && e.status === null, `got ${e}, kind ${e?.kind}`);
    want(out, e?.result?.asset_id === ASSET_ID && e?.cleanedUp === true && e?.safeToRunAgain === true && e?.cleanUpStoppedAt === null, `asset ${e?.result?.asset_id}, cleaned up ${e?.cleanedUp}, safe ${e?.safeToRunAgain}`);
    want(out, calls.length === 7 && canon(e?.result?.steps_completed.slice(2)) === canon(workflows.STEPS['purge-asset'].flatMap((step) => (step === 'confirm-the-file-sets-are-gone' ? [step, step] : [step]))), `${calls.length} calls, steps: ${e?.result?.steps_completed}`);
    // an abort after the last answer arrived changes nothing
    fakeIconik([CREATED[0]]);
    const late = new AbortController();
    assetsClient.setConfig({
      fetch: ((inner) => async (...args: Parameters<typeof fetch>) => {
        const response = await inner(...args);
        late.abort(new Error('enough'));
        return response;
      })(assetsClient.getConfig().fetch!),
    });
    e = await caught(() => workflows.createAsset({ title: 'Interview', files: [], metadata: { view_id: ASSET_ID } }, { signal: late.signal }));
    want(out, e === undefined, `an abort after the last call failed the run: ${e}`);
    fakeIconik([GONE, { status: 200, body: { objects: [{ id: 'x' }] } }]);
    workflows.confirmation.waitMs = 60_000;
    const waiting = new AbortController();
    setTimeout(() => waiting.abort(new Error('enough')), 10);
    // an abort ends the wait of a purge
    e = await caught(() => workflows.purgeAsset({ asset_id: ASSET_ID }, { signal: waiting.signal }));
    workflows.confirmation.waitMs = 0;
    want(out, e?.step === 'confirm-the-file-sets-are-gone' && e?.kind === 'cancelled' && e?.detail === 'Error: enough' && e?.safeToRunAgain === true, `step ${e?.step}, kind ${e?.kind}, detail ${e?.detail}`);
    want(out, canon(e?.result?.steps_completed) === canon(['remove-the-file-sets', 'confirm-the-file-sets-are-gone']), `steps: ${e?.result?.steps_completed}`);
    return out;
  },
  'a-signal-that-timed-out-is-no-answer-not-cancelled': async () => {
    const out: string[] = [];
    // what AbortSignal.timeout() aborts with, without waiting for a real one
    const timedOut = AbortSignal.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    let calls = fakeIconik([]);
    let e = await caught(() => workflows.createAsset({ title: 'Interview' }, { signal: timedOut }));
    want(out, e instanceof workflows.WorkflowError && e.step === 'create-the-asset' && e.kind === 'no-answer' && e.status === null && calls.length === 0, `got ${e}, kind ${e?.kind}, ${calls.length} calls`);
    want(out, e?.cause === timedOut.reason && e?.safeToRunAgain === false && String(e?.message).startsWith('create-the-asset failed: no answer from iconik (TimeoutError: '), `safe ${e?.safeToRunAgain}, message: ${e?.message}`);
    // any other reason is still the caller cancelling
    calls = fakeIconik([]);
    e = await caught(() => workflows.createAsset({ title: 'Interview' }, { signal: AbortSignal.abort(new DOMException('stop', 'AbortError')) }));
    want(out, e?.kind === 'cancelled' && e?.status === null && calls.length === 0, `kind ${e?.kind}, ${calls.length} calls`);
    return out;
  },
  'the-package-root-exports-only-the-safe-names': async () => {
    const out: string[] = [];
    for (const name of ['createAsset', 'purgeAsset', 'readAsset', 'findAsset', 'updateAsset', 'publishAsset', 'WorkflowError', 'InputError']) {
      want(out, (root as any)[name] === (workflows as any)[name], `the root does not export ${name}`);
    }
    want(out, !('STEPS' in root), 'the root exports STEPS');
    return out;
  },
};

// Never run: compiling it is the check. Version 1 code that names the bare
// type `WorkflowError`, or narrows with `instanceof`, must keep compiling.
const typesStillHold = (bare: workflows.WorkflowError, thrown: unknown): unknown[] => {
  const made: string | null = bare.result.asset_id;
  const out: unknown[] = [made];
  if (thrown instanceof workflows.WorkflowError) {
    const step: workflows.WorkflowStep = thrown.step;
    out.push(step, thrown.result.asset_id);
  }
  const formats: workflows.ReadAssetFormat[] = (thrown as workflows.WorkflowError<workflows.ReadAssetPartialResult>).result.formats;
  const matches: workflows.FindAssetMatch[] = (thrown as workflows.WorkflowError<workflows.FindAssetResult>).result.matches;
  // @ts-expect-error the bare type is the version 1 shape, which has no formats
  out.push(formats, matches, bare.result.formats);
  // the bare type is also what a failed updateAsset throws
  const updated: workflows.UpdateAssetResult | workflows.WorkflowPartialResult = bare.result;
  const list: string | undefined = bare.fileList;
  const kind: workflows.WorkflowKind = bare.kind;
  const fromRootKind: root.WorkflowKind = kind;
  const more: [string | null, string[], workflows.WorkflowStep | null, boolean, string[]] = [
    bare.filePath,
    bare.assetIds,
    bare.cleanUpStoppedAt,
    bare.safeToRunAgain,
    bare.result.metadata_not_saved,
  ];
  const options: root.WorkflowOptions = { signal: new AbortController().signal };
  // @ts-expect-error a kind is one of the eight
  const wrongKind: workflows.WorkflowKind = 'refused';
  out.push(fromRootKind, more, options, wrongKind);
  const inputs: workflows.UpdateAssetInputs = {
    asset_id: ASSET_ID,
    files: { add: [FILE], change: [{ id: ASSET_ID, status: 'CLOSED', size: 0 }], remove: null },
    file_sets: { change: [{ id: ASSET_ID, base_dir: 'media' }] },
  };
  const fromRoot: root.UpdateAssetInputs = inputs;
  const change: workflows.UpdateAssetFileChange = {
    id: ASSET_ID,
    // @ts-expect-error a status is one of iconik's, in upper case
    status: 'closed',
  };
  // @ts-expect-error asset_id is required
  const none: workflows.UpdateAssetInputs = { title: 'Interview' };
  // @ts-expect-error formats cannot be removed
  const formatRemoval: workflows.UpdateAssetInputs = { asset_id: ASSET_ID, formats: { remove: [ASSET_ID] } };
  out.push(updated, list, fromRoot, change, none, formatRemoval);
  return out;
};
void typesStillHold;

// Never run either: typed use of publishAsset.
const publishIsTyped = async (thrown: unknown): Promise<unknown[]> => {
  // a title alone, an asset alone, and null for everything that can be left out
  const inputs: workflows.PublishAssetInputs = { title: 'Interview', files: [{ ...FILE, size: 1, status: 'AWAITED' }] };
  const fromRoot: root.PublishAssetInputs = { asset_id: ASSET_ID, title: null, files: null, metadata: null, clean_up_on_failure: null };
  const done: root.PublishAssetResult = await workflows.publishAsset(inputs);
  const action: 'created' | 'updated' = done.action;
  const assetId: string = done.asset_id;
  // a publish result is a create or update result with one more field
  const asCreated: workflows.CreateAssetResult = done;
  const partial = (thrown as workflows.WorkflowError<workflows.PublishAssetPartialResult>).result;
  const looking: 'created' | 'updated' | null = partial.action;
  // @ts-expect-error the action of a failure can be null
  const never: 'created' | 'updated' = partial.action;
  // @ts-expect-error nothing can be removed in a publish
  const removal: workflows.PublishAssetInputs = { asset_id: ASSET_ID, delete_source: true };
  // @ts-expect-error files is a list, not the add/change/remove of updateAsset
  const parts: workflows.PublishAssetInputs = { asset_id: ASSET_ID, files: { add: [FILE] } };
  return [fromRoot, action, assetId, asCreated, looking, never, removal, parts];
};
void publishIsTyped;

const main = async (dir: string): Promise<number> => {
  const definitions: any[] = (fs.readdirSync(dir) as string[])
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(`${dir}/${f}`, 'utf8')));
  const fails: string[] = [];
  let failed = 0;
  const count = (name: string, found: string[]): void => {
    if (ranOut) {
      found = [ranOut, ...found];
      ranOut = '';
    }
    failed += found.length ? 1 : 0;
    fails.push(...found.map((p) => `${name}: ${p}`));
  };

  // the code and the definitions must name the same workflows and steps, so an
  // error always names a step a reader can look up
  const wantSteps = Object.fromEntries(
    definitions.map((d) => [d.name, d.steps.map((s: any) => s.name)]),
  );
  if (canon(workflows.STEPS) !== canon(wantSteps)) {
    fails.push(`workflows.STEPS is ${canon(workflows.STEPS)}, the definitions say ${canon(wantSteps)}`);
  }
  for (const [name, check] of Object.entries(OWN)) {
    count(name, await check());
  }
  let shared = 0;
  for (const d of definitions) {
    if (!RUN[d.name]) {
      fails.push(`${d.name}: the definition has no function in workflows.ts`);
      continue;
    }
    for (const c of d.cases) {
      shared++;
      count(`${d.name} / ${c.name}`, await runCase(d, c));
    }
  }

  const own = Object.keys(OWN).length;
  console.log(
    `${shared + own - failed}/${shared + own} workflow cases passed (${shared} shared cases of ` +
      `${definitions.length} workflows: ${definitions.map((d) => d.name).join(', ')}; ` +
      `${own} TypeScript-only checks)` +
      (fails.length ? `; ${fails.length} failure(s)` : ''),
  );
  for (const f of fails.slice(0, 10)) {
    console.log(`FAIL ${f.slice(0, 1500)}`);
  }
  if (fails.length > 10) {
    console.log(`... and ${fails.length - 10} more`);
  }
  return fails.length || !definitions.length ? 1 : 0;
};

process.exit(await main(process.argv[2]!));
