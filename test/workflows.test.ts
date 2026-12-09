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
        status: e.status,
        ...(noAnswer ? {} : { detail: e.detail }),
        file_index: e.fileIndex,
        cleaned_up: e.cleanedUp,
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
    fakeIconik([...CREATED, { status: 400, body: { errors: ['no such storage'] } }]);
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
    fakeIconik([...CREATED, { status: 400, body: null }, ...KEPT, GONE, { status: 500, body: null }]);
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
    const calls = fakeIconik([...CREATED.slice(0, 1), { status: 500, body: { errors: ['boom'] } }, ...KEPT, GONE, GONE]);
    const clients = [assetsClient, filesClient, metadataClient];
    clients.forEach((client) => client.setConfig({ throwOnError: true }));
    const e = await caught(() => workflows.createAsset({ title: 'Interview', files: [FILE], clean_up_on_failure: true }));
    clients.forEach((client) => client.setConfig({ throwOnError: false }));
    const out: string[] = [];
    want(out, e instanceof workflows.WorkflowError && e.step === 'create-the-format' && e.status === 500, `got ${e}`);
    want(out, e?.result?.asset_id === ASSET_ID && e?.cleanedUp === true && calls.length === 7, `asset ${e?.result?.asset_id}, cleaned up ${e?.cleanedUp}, ${calls.length} calls`);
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
    fakeIconik([...CREATED.slice(0, 1), { status: 500, body: null }]);
    // the clean up is the next thing to read the files client's config
    const filesAny = filesClient as any;
    const getConfig = filesAny.getConfig;
    const files = filesClient.getConfig().fetch!;
    filesClient.setConfig({
      fetch: async (...args) => {
        filesAny.getConfig = () => {
          throw new Error('not an answer from iconik');
        };
        return files(...args);
      },
    });
    const e = await caught(() => workflows.createAsset({ title: 'Interview', files: [FILE], clean_up_on_failure: true }));
    filesAny.getConfig = getConfig;
    const out: string[] = [];
    want(out, e instanceof workflows.WorkflowError && e.step === 'create-the-format' && e.status === 500, `got ${e}`);
    want(out, e?.result?.asset_id === ASSET_ID && e?.cleanedUp === false, `asset ${e?.result?.asset_id}, cleaned up ${e?.cleanedUp}`);
    want(out, canon(e?.result?.warnings) === canon(['clean up failed at remove-the-file-sets with no answer from iconik']), `warnings: ${canon(e?.result?.warnings)}`);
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
    fakeIconik([...CREATED, { status: 502, text: '<html>Bad Gateway</html>' }, ...KEPT, GONE, GONE]);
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
    fakeIconik([...CREATED, { status: 400, body: null }, { status: 500, body: null }]);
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
  'the-package-root-exports-only-the-safe-names': async () => {
    const out: string[] = [];
    for (const name of ['createAsset', 'purgeAsset', 'readAsset', 'findAsset', 'WorkflowError', 'InputError']) {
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
  return out;
};
void typesStillHold;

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
