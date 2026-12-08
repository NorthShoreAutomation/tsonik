// Workflows: one call for a task that takes several iconik calls.
//
//	import { configure } from 'tsonik';
//	import { createAsset, purgeAsset } from 'tsonik/workflows';
//
//	configure({ appId, authToken });
//	const made = await createAsset({
//	  title: 'Interview',
//	  files: [{ storage_id: storageId, path: 'media/2026/interview.mov' }],
//	});
//	await purgeAsset({ asset_id: made.asset_id });
//
// A workflow first checks its inputs and throws `InputError` for a bad one,
// before any call. Then it runs its steps one after another and stops at the
// first call that iconik does not answer with a 2xx status, throwing
// `WorkflowError`.
//
// Hand-written, not generated. The same workflows exist in the Python and Go
// SDKs and in the iconik CLI, and all of them pass the same shared test cases.

import { client as assetsClient } from './assets/client.gen.js';
import { client as filesClient } from './files/client.gen.js';
import {
  deleteAsset,
  deleteAssetPurge,
  postAssetFileSets,
  postAssetFiles,
  postAssetFormats,
  postAssets,
  putAssetMetadata,
} from './friendly.js';
import { client as metadataClient } from './metadata/client.gen.js';

/**
 * Workflow name -> its steps, in the order they are defined. These names are
 * what `steps_completed` and `WorkflowError.step` report.
 */
export const STEPS = {
  'create-asset': [
    'create-the-asset',
    'create-the-format',
    'create-the-file-set',
    'create-the-file-record',
    'write-the-metadata',
    'delete-the-asset',
    'purge-the-asset',
  ],
  'purge-asset': ['delete-the-asset', 'purge-the-asset'],
} as const;

/** The name of one step of a workflow. */
export type WorkflowStep = (typeof STEPS)[keyof typeof STEPS][number];

const FILE_STATUSES = [
  'OPEN',
  'GROWING',
  'AWAITED',
  'CLOSED',
  'FAILED',
  'ARCHIVED',
  'MISSING',
  'REDISCOVERED',
  'DELETED',
] as const;

/** A file record status. CLOSED: the file is complete on the storage. AWAITED: it will arrive later. */
export type FileStatus = (typeof FILE_STATUSES)[number];

/** One metadata value. A list gives the field several values, an empty list clears it. */
export type MetadataValue = string | number | boolean | Array<string | number | boolean>;

/** One file of the asset to create. */
export interface CreateAssetFile {
  /** The storage the file is on (a UUID). */
  storage_id: string;
  /**
   * Where the file is on that storage: directory plus file name. Leading `/`
   * and `\` are dropped. If what remains has a `/`, it is cut at the last `/`.
   * Otherwise it is cut at the last `\`. The part after the cut is the file
   * name, the part before is the directory, sent exactly as given.
   */
  path: string;
  /** File size in bytes: a whole number from 0 to 9007199254740991. Default 0. */
  size?: number | null;
  /** File record status. Default 'CLOSED', also for an empty string. */
  status?: FileStatus | null;
}

/** The inputs of `createAsset`. Null is the same as leaving an optional input out. */
export interface CreateAssetInputs {
  /** The asset's title, sent exactly as given. Must not be empty or only whitespace. */
  title: string;
  /** An ID from another system, stored on the asset. An empty string is the same as leaving it out. */
  external_id?: string | null;
  /** Put the asset in this collection (a UUID). An empty string is the same as leaving it out. */
  collection_id?: string | null;
  /** The asset's files, in the order their file sets and file records are created. */
  files?: CreateAssetFile[] | null;
  /**
   * Metadata to write to the asset through one view (a UUID). `values` maps a
   * field name to its value or values. Field names are case-sensitive. Nothing
   * is written when `values` is missing or empty.
   */
  metadata?: { view_id: string; values?: Record<string, MetadataValue> | null } | null;
  /** After a failed step, delete and purge the half-made asset. Default false. */
  clean_up_on_failure?: boolean | null;
}

/** The inputs of `purgeAsset`. */
export interface PurgeAssetInputs {
  /** The asset to remove (a UUID). */
  asset_id: string;
}

/** What a workflow had made when a step failed: `WorkflowError.result`. */
export interface WorkflowPartialResult {
  /** The asset. Null only when create-the-asset itself failed. */
  asset_id: string | null;
  /** The ORIGINAL format. Null when no files were given, or when the failure came before it. */
  format_id: string | null;
  /** The asset version the files belong to. Null when `format_id` is. */
  version_id: string | null;
  /** One file set per file made so far, in input order. */
  file_set_ids: string[];
  /** One file record per file made so far, in input order. */
  file_ids: string[];
  /** Things that did not fail the workflow but that the caller should know. */
  warnings: string[];
  /** The steps that succeeded, in the order they ran. The two file steps appear once per file. */
  steps_completed: WorkflowStep[];
}

/** What `createAsset` made. */
export type CreateAssetResult = WorkflowPartialResult & { asset_id: string };

/** What `purgeAsset` did. */
export type PurgeAssetResult = Pick<CreateAssetResult, 'asset_id' | 'steps_completed'>;

/** An input was refused before any call was made. Nothing was created. */
export class InputError extends Error {
  constructor(
    /** Which input, as the caller wrote it: `title`, `files[1].path`, `metadata.values.Reporter`. */
    readonly input: string,
    message: string,
  ) {
    super(message);
    this.name = 'InputError';
  }
}

/** A step failed and the workflow stopped there. */
export class WorkflowError extends Error {
  /** The name of the failed step. */
  readonly step!: WorkflowStep;
  /** The HTTP status iconik answered, whatever the body. Null only when no answer arrived at all. */
  readonly status!: number | null;
  /**
   * The answer's body as decoded JSON, or as text when it is not JSON, or null
   * when it is empty. When no answer arrived, the error text.
   */
  readonly detail!: unknown;
  /** Position, from 0, of the file being processed when a file step failed. Null for the other steps. */
  readonly fileIndex!: number | null;
  /** Everything made before the failure. */
  readonly result!: WorkflowPartialResult;
  /** The underlying error, when no answer arrived. */
  readonly cause?: unknown;
  /** True only when the half-made asset was deleted and purged. */
  cleanedUp = false;

  constructor(message: string, fields: Pick<WorkflowError, 'step' | 'status' | 'detail' | 'fileIndex' | 'result' | 'cause'>) {
    super(message);
    this.name = 'WorkflowError';
    Object.assign(this, fields);
  }
}

// ------------------------------------------------------------ input checks --
// These run at run time because a JavaScript caller, or JSON read from a file,
// never meets the types above. The message texts and the order of the checks
// are part of the contract shared with the other SDKs.

const UUID = /^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;
const BLANK = /^[ \t\n\r]*$/;

const refuse = (input: string, problem: string): never => {
  throw new InputError(input, `${input} ${problem}`);
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// String.prototype.sort orders by UTF-16 unit, which differs from code point
// order for characters outside the basic plane
const byCodePoint = (a: string, b: string): number => {
  const x = Array.from(a, (c) => c.codePointAt(0)!);
  const y = Array.from(b, (c) => c.codePointAt(0)!);
  const at = x.findIndex((c, i) => c !== y[i]);
  return at < 0 ? x.length - y.length : y[at] === undefined ? 1 : x[at]! - y[at]!;
};

/** The object itself, after refusing every key that is not in `allowed`. */
function fields(value: unknown, input: string, allowed: readonly string[]): Record<string, unknown> {
  if (!isObject(value)) {
    return refuse(input || 'inputs', 'must be an object');
  }
  for (const key of Object.keys(value).sort(byCodePoint)) {
    if (!allowed.includes(key)) {
      refuse(input ? `${input}.${key}` : key, `is not an input (allowed: ${allowed.join(', ')})`);
    }
  }
  return value;
}

/** A string input (a UUID in lower case); undefined when it is optional and left out (null, or empty). */
function text(value: unknown, input: string, kind: 'required' | 'optional', uuid = false): string | undefined {
  if (value == null) {
    return kind === 'required' ? refuse(input, 'is required') : undefined;
  }
  if (typeof value !== 'string') {
    return refuse(input, 'must be a string');
  }
  if (value === '' && kind === 'optional') {
    return undefined;
  }
  if (uuid && !UUID.test(value)) {
    refuse(input, `"${value}" is not a UUID`);
  }
  // every ID is sent to iconik in lower case, whatever case the caller used
  return uuid ? value.toLowerCase() : value;
}

/** [directory, file name] of a storage path. The directory is kept exactly as given. */
function split(path: string): [string, string] {
  // iconik refuses a directory that starts with /, so a leading separator is never meant
  const rest = path.replace(/^[/\\]+/, '');
  // a backslash only separates when there is no slash: on a slash path it is a name character
  const cut = rest.lastIndexOf(rest.includes('/') ? '/' : '\\');
  return [rest.slice(0, Math.max(cut, 0)), rest.slice(cut + 1)];
}

const isScalar = (value: unknown): boolean =>
  typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));

function checkCreateAsset(given: unknown) {
  const inputs = fields(given ?? {}, '', ['title', 'external_id', 'collection_id', 'files', 'metadata', 'clean_up_on_failure']);

  const title = text(inputs.title, 'title', 'required')!;
  if (BLANK.test(title)) {
    refuse('title', 'must not be empty');
  }
  const external_id = text(inputs.external_id, 'external_id', 'optional');
  const collection_id = text(inputs.collection_id, 'collection_id', 'optional', true);

  if (inputs.files != null && !Array.isArray(inputs.files)) {
    refuse('files', 'must be a list');
  }
  const files = ((inputs.files ?? []) as unknown[]).map((item, index) => {
    const at = `files[${index}]`;
    const file = fields(item, at, ['storage_id', 'path', 'size', 'status']);
    const storage_id = text(file.storage_id, `${at}.storage_id`, 'required', true)!;
    if (file.path == null) {
      refuse(`${at}.path`, 'is required');
    }
    const path = file.path;
    if (typeof path !== 'string') {
      return refuse(`${at}.path`, 'must be a string');
    }
    if (/[\x00-\x1f\x7f]/.test(path)) {
      refuse(`${at}.path`, 'contains a control character');
    }
    const [directory, name] = split(path);
    if (BLANK.test(name)) {
      refuse(`${at}.path`, `"${path}" has no file name`);
    }
    const size = file.size ?? 0;
    if (typeof size !== 'number' || !Number.isInteger(size)) {
      return refuse(`${at}.size`, 'must be an integer');
    }
    if (size < 0) {
      refuse(`${at}.size`, 'must not be negative');
    }
    // 2^53 - 1: the largest whole number JSON keeps exact in every language
    if (size > Number.MAX_SAFE_INTEGER) {
      refuse(`${at}.size`, `must not be more than ${Number.MAX_SAFE_INTEGER}`);
    }
    const status = file.status == null || file.status === '' ? 'CLOSED' : file.status;
    if (!FILE_STATUSES.includes(status as FileStatus)) {
      refuse(`${at}.status`, `must be one of ${FILE_STATUSES.join(', ')}`);
    }
    return { storage_id, path, directory, name, size, status };
  });

  let metadata: { view_id: string; values: Array<[string, unknown[]]> } | undefined;
  if (inputs.metadata != null) {
    const given = fields(inputs.metadata, 'metadata', ['view_id', 'values']);
    const view_id = text(given.view_id, 'metadata.view_id', 'required', true)!;
    if (given.values != null && !isObject(given.values)) {
      refuse('metadata.values', 'must be an object');
    }
    const values = Object.entries((given.values ?? {}) as Record<string, unknown>)
      .sort(([a], [b]) => byCodePoint(a, b))
      .map(([name, value]): [string, unknown[]] => {
        const list = Array.isArray(value) ? value : [value];
        if (!list.every(isScalar)) {
          refuse(`metadata.values.${name}`, 'must be a string, a number or a boolean, or a list of those');
        }
        return [name, list];
      });
    metadata = { view_id, values };
  }

  const clean_up_on_failure = inputs.clean_up_on_failure ?? false;
  if (typeof clean_up_on_failure !== 'boolean') {
    return refuse('clean_up_on_failure', 'must be a boolean');
  }
  return { title, external_id, collection_id, files, metadata, clean_up_on_failure };
}

// ------------------------------------------------------------------- steps --

const newResult = (asset_id: string | null = null): WorkflowPartialResult => ({
  asset_id,
  format_id: null,
  version_id: null,
  file_set_ids: [],
  file_ids: [],
  warnings: [],
  steps_completed: [],
});

// The typed bodies want enums and non-null IDs that the checked inputs already
// guarantee, so each body is sent exactly as built here.
const exact = (body: object) => body as never;

/** Throws a plain `Error`, not an `InputError`: the inputs are fine, the set-up is not. No call is made. */
function mustBeConfigured(): void {
  const { auth, baseUrl } = assetsClient.getConfig();
  // ponytail: tells "never configured" by the generated defaults (no auth, a
  // relative base URL). Without this the first call dies on an unparsable URL.
  if (!auth && !/^https?:/i.test(baseUrl ?? '')) {
    throw new Error("tsonik is not configured: call configure({ appId, authToken }) from 'tsonik' before running a workflow");
  }
}

type Client = typeof assetsClient;

/**
 * What every workflow request sets itself, over the user's client options. A
 * client set to throw, or to answer with the data alone, would otherwise skip
 * the clean up and lose the asset ID.
 */
type Forced = { fetch: typeof fetch; throwOnError: false; responseStyle: 'fields' };

/**
 * Run one step's iconik call and return its decoded JSON answer, or throw.
 *
 * The answer is read from the raw response, not from the client's decoded
 * result: the client turns an empty error body into `{}`, and an ID must
 * survive an answer the typed client cannot decode.
 */
async function call(
  result: WorkflowPartialResult,
  step: WorkflowStep,
  client: Client,
  send: (forced: Forced) => Promise<unknown>,
  file?: { index: number; path: string },
): Promise<any> {
  const fetchOf = client.getConfig().fetch ?? fetch;
  const got: { response?: Response; raw?: string; unread?: unknown } = {};
  let error: unknown;
  try {
    const sent = (await send({
      fetch: async (...args) => {
        const response = (got.response = await fetchOf(...args));
        try {
          got.raw = await response.clone().text();
        } catch (unread) {
          got.unread = unread;
          throw unread;
        }
        return response;
      },
      throwOnError: false,
      responseStyle: 'fields',
    })) as { error?: unknown } | undefined;
    error = sent?.error;
  } catch (thrown) {
    // an error interceptor that throws: still this step failing, with
    // whatever answer the fetch above saw
    error = thrown;
  }

  const fail = (status: number | null, detail: unknown, how: string, cause?: unknown): never => {
    const where = file ? ` for files[${file.index}] "${file.path}"` : '';
    throw new WorkflowError(`${step} failed${where}: ${how}`, {
      step,
      status,
      detail,
      fileIndex: file ? file.index : null,
      result,
      cause,
    });
  };

  if (!got.response) {
    // node's fetch says only "fetch failed"; the reason is in its cause
    const cause = (error as { cause?: unknown } | null)?.cause;
    const why = cause instanceof Error ? `${error}: ${cause.message}` : String(error);
    return fail(null, why, `no answer from iconik (${why})`, error);
  }
  const status = got.response.status;
  // the answer arrived, its body did not: the status is real, the object may exist
  if ('unread' in got) {
    fail(status, String(got.unread), `status ${status}, the answer could not be read (${got.unread})`, got.unread);
  }
  let body: unknown = null;
  if (got.raw) {
    try {
      body = JSON.parse(got.raw);
    } catch {
      body = got.raw;
    }
  }
  if (!got.response.ok) {
    fail(status, body, `status ${status}, ${JSON.stringify(body)}`);
  }
  // a create step is only done when its answer carries the new ID; a number
  // or an object is not an ID any later step could use
  if (step.startsWith('create-the-') && (!isObject(body) || typeof body.id !== 'string' || !body.id)) {
    fail(status, 'the answer has no id', `status ${status}, the answer has no id`);
  }
  result.steps_completed.push(step);
  return isObject(body) ? body : {};
}

async function create(inputs: ReturnType<typeof checkCreateAsset>, result: WorkflowPartialResult): Promise<void> {
  const asset = await call(result, 'create-the-asset', assetsClient, (forced) =>
    postAssets({
      body: exact({
        title: inputs.title,
        type: 'ASSET',
        ...(inputs.external_id ? { external_id: inputs.external_id } : {}),
        ...(inputs.collection_id ? { collection_id: inputs.collection_id } : {}),
      }),
      // without this iconik silently leaves the asset outside the collection
      ...(inputs.collection_id ? { query: { assign_to_collection: true } } : {}),
      ...forced,
    }),
  );
  const assetId: string = (result.asset_id = asset.id);

  if (inputs.files.length) {
    const made = await call(result, 'create-the-format', filesClient, (forced) =>
      postAssetFormats(assetId, { body: { name: 'ORIGINAL', status: 'ACTIVE' }, ...forced }),
    );
    result.format_id = made.id;
    // some domains answer without a version_id, or an empty one; the format id stands in
    result.version_id = made.version_id || made.id;
  }

  for (const [index, file] of inputs.files.entries()) {
    const shared = {
      format_id: result.format_id,
      version_id: result.version_id,
      storage_id: file.storage_id,
    };
    const fileSet = await call(
      result,
      'create-the-file-set',
      filesClient,
      (forced) =>
        postAssetFileSets(assetId, {
          body: exact({
            name: file.name,
            ...shared,
            base_dir: file.directory || '/',
            component_ids: [],
            status: 'ACTIVE',
          }),
          ...forced,
        }),
      { index, path: file.path },
    );
    result.file_set_ids.push(fileSet.id);
    const record = await call(
      result,
      'create-the-file-record',
      filesClient,
      (forced) =>
        postAssetFiles(assetId, {
          body: exact({
            name: file.name,
            original_name: file.name,
            directory_path: file.directory,
            file_set_id: fileSet.id,
            ...shared,
            size: file.size,
            type: 'FILE',
            status: file.status,
          }),
          ...forced,
        }),
      { index, path: file.path },
    );
    result.file_ids.push(record.id);
  }

  const metadata = inputs.metadata;
  if (metadata?.values.length) {
    const saved = await call(result, 'write-the-metadata', metadataClient, (forced) =>
      putAssetMetadata(assetId, metadata.view_id, {
        body: exact({
          metadata_values: Object.fromEntries(
            metadata.values.map(([name, list]) => [name, { field_values: list.map((value) => ({ value })) }]),
          ),
        }),
        ...forced,
      }),
    );
    // iconik answers 200 and drops any field the view does not have, so the
    // only sign of a lost value is its name missing from the echo
    const kept = isObject(saved.metadata_values) ? saved.metadata_values : {};
    for (const [name] of metadata.values) {
      if (!Object.prototype.hasOwnProperty.call(kept, name)) {
        result.warnings.push(`metadata field "${name}" is not in view ${metadata.view_id} and was not saved`);
      }
    }
  }
}

async function remove(assetId: string, result: WorkflowPartialResult, cleaningUp = false): Promise<void> {
  const run = async (step: WorkflowStep, send: (forced: Forced) => Promise<unknown>): Promise<void> => {
    try {
      await call(result, step, assetsClient, send);
    } catch (error) {
      if (!cleaningUp || error instanceof WorkflowError) {
        throw error;
      }
      // in a clean up the caller needs the original failure, not this one
      throw new WorkflowError(`${step} failed: ${error}`, { step, status: null, detail: String(error), fileIndex: null, result, cause: error });
    }
  };
  try {
    await run('delete-the-asset', (forced) => deleteAsset(assetId, forced));
  } catch (error) {
    // 400 means the asset is already deleted, for example by a run that was
    // interrupted between its two calls; iconik only purges a deleted asset
    if (!(error instanceof WorkflowError) || error.status !== 400) {
      throw error;
    }
  }
  await run('purge-the-asset', (forced) => deleteAssetPurge(assetId, forced));
}

// --------------------------------------------------------------- workflows --

/**
 * Create an asset with its files and metadata in one call: the asset, then,
 * when files are given, its ORIGINAL format and one file set and one file
 * record per file, then its metadata values.
 *
 * No bytes are uploaded: the files must already be on the storage, or arrive
 * there later (status 'AWAITED'). Nothing is looked up first, so calling this
 * twice makes two assets, and nothing is retried.
 *
 * A metadata field that the view does not have is not saved by iconik. Each one
 * is reported in the result's `warnings`, sorted by field name.
 *
 * Throws `InputError` for a bad input, before any call. Throws `WorkflowError`
 * at the first step iconik refuses. Everything made so far is then left in
 * place and listed in the error's `result`, unless `clean_up_on_failure` is
 * true: then the half-made asset is deleted and purged and the error's
 * `cleanedUp` is true.
 */
export async function createAsset(inputs: CreateAssetInputs): Promise<CreateAssetResult> {
  const checked = checkCreateAsset(inputs);
  mustBeConfigured();
  const result = newResult();
  try {
    await create(checked, result);
  } catch (error) {
    if (!(error instanceof WorkflowError)) {
      throw error;
    }
    // no answer, or a 2xx answer with no id: iconik may have made the asset
    let fate =
      error.status === null || (error.status >= 200 && error.status < 300)
        ? 'the asset may exist in iconik, but its ID is not known'
        : 'no asset was made';
    if (result.asset_id) {
      fate = `asset ${result.asset_id} was left in place`;
      if (checked.clean_up_on_failure) {
        try {
          await remove(result.asset_id, result, true);
          error.cleanedUp = true;
          fate = `asset ${result.asset_id} was cleaned up (deleted and purged)`;
        } catch (thrown) {
          // the caller needs the original failure; this one is a footnote.
          // In a clean up remove() throws nothing but a WorkflowError
          const cleanup = thrown as WorkflowError;
          const warning =
            `clean up failed at ${cleanup.step} ` +
            (cleanup.status === null ? 'with no answer from iconik' : `with status ${cleanup.status}`);
          result.warnings.push(warning);
          if (cleanup.step === 'purge-the-asset') {
            fate = `asset ${result.asset_id} was deleted but not purged`;
          }
          fate += `, ${warning}`;
        }
      }
    }
    error.message += `; ${fate}`;
    throw error;
  }
  return result as CreateAssetResult;
}

/**
 * Remove an asset and everything that belongs to it: delete it, then purge it.
 *
 * Deleting alone only marks the asset DELETED and leaves its formats, file
 * sets and file records active. The purge removes them, but iconik does that
 * over a few seconds, so the parts disappear shortly after this returns.
 *
 * An asset that is already deleted is still purged: iconik answers 400 to the
 * second delete, and the workflow carries on (the delete is then not listed in
 * `steps_completed`). An asset that does not exist, or is already purged, fails
 * `delete-the-asset` with status 404.
 *
 * Throws `InputError` for a bad input, before any call, and `WorkflowError` at
 * the step iconik refuses. Nothing is retried or undone.
 */
export async function purgeAsset(inputs: PurgeAssetInputs): Promise<PurgeAssetResult> {
  const assetId = text(fields(inputs ?? {}, '', ['asset_id']).asset_id, 'asset_id', 'required', true)!;
  mustBeConfigured();
  const result = newResult(assetId);
  await remove(assetId, result);
  return { asset_id: assetId, steps_completed: result.steps_completed };
}
