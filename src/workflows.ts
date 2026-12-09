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
// `readAsset` reads all of an asset back and `findAsset` looks up the file
// records at one path on a storage. Those two only read.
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
  deleteAssetVersionsAllFileSets,
  getAsset,
  getAssetFileSets,
  getAssetFiles,
  getAssetFormats,
  getAssetKeyframes,
  getAssetMetadata,
  getAssetProxies,
  getObjectMetadataDirect,
  getStorage,
  getStorageFiles,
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
    'remove-the-file-sets',
    'confirm-the-file-sets-are-gone',
    'delete-the-asset',
    'purge-the-asset',
  ],
  'purge-asset': ['remove-the-file-sets', 'confirm-the-file-sets-are-gone', 'delete-the-asset', 'purge-the-asset'],
  'read-asset': [
    'read-the-asset',
    'read-the-formats',
    'read-the-file-sets',
    'read-the-files',
    'read-the-storages',
    'read-the-metadata',
    'read-the-metadata-by-view',
    'read-the-proxies',
    'read-the-keyframes',
  ],
  'find-asset': ['find-the-file-records'],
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
  /**
   * After a failed step, remove the half-made asset the way `purgeAsset` does
   * by default: its file sets and file records are removed with the media
   * kept, then it is deleted and purged. The clean up never deletes media.
   * Default false.
   */
  clean_up_on_failure?: boolean | null;
}

/** The inputs of `purgeAsset`. */
export interface PurgeAssetInputs {
  /** The asset to remove (a UUID). */
  asset_id: string;
  /**
   * WARNING: true deletes the media. The asset is then deleted and purged at
   * once, and iconik's purge deletes the real media of every file record the
   * asset has. Default false: the media stays on storage.
   */
  delete_source?: boolean | null;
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

const INCLUDES = ['proxies', 'keyframes'] as const;

/** The most objects iconik answers in one page, whatever is asked for. */
const MAX_PAGE_SIZE = 100;

/** An object exactly as iconik answered it, with every field it sent. */
export type IconikObject = Record<string, unknown>;

/** The inputs of `readAsset`. Null is the same as leaving an optional input out. */
export interface ReadAssetInputs {
  /** The asset to read (a UUID). */
  asset_id: string;
  /**
   * Read the metadata through this view (a UUID): the fields of the view. Left
   * out, or an empty string: every value stored on the asset, whatever view
   * wrote it.
   */
  metadata_view_id?: string | null;
  /** Extras to read as well, each at most once. */
  include?: Array<(typeof INCLUDES)[number]> | null;
  /**
   * How many objects to ask iconik for in one call of a list step: 1 to 100.
   * Default 100. A list is read until iconik answers an empty page, so every
   * list costs one call more than it has pages with objects.
   */
  page_size?: number | null;
}

/** A file set as iconik answered it, plus its `files`. */
export type ReadAssetFileSet = IconikObject & { files: IconikObject[] };

/** A format as iconik answered it, plus its `file_sets`. */
export type ReadAssetFormat = IconikObject & { file_sets: ReadAssetFileSet[] };

/** What `readAsset` had read when a step failed: `WorkflowError.result`. */
export interface ReadAssetPartialResult {
  /** The asset. Null only when read-the-asset itself failed. */
  asset: IconikObject | null;
  /**
   * A copy of the asset's `in_collections` when it is a list, else empty. They
   * are collection IDs, but the items are passed through unchecked, so they
   * are typed `unknown`.
   */
  collection_ids: unknown[];
  /** Every format, each with its `file_sets`, each of those with its `files`. All in the order iconik answered. */
  formats: ReadAssetFormat[];
  /** File sets whose `format_id` is not the `id` of a format that was read, each with its `files`. */
  unattached_file_sets: ReadAssetFileSet[];
  /** Files whose `file_set_id` is not the `id` of a file set that was read. */
  unattached_files: IconikObject[];
  /** Storage ID, exactly as the file sets and files gave it, to the storage. Only storages that exist. */
  storages: Record<string, IconikObject>;
  /** Field name to what iconik holds for it. Null only when the failure came before the metadata step. */
  metadata: IconikObject | null;
  /**
   * Every proxy, when `include` has 'proxies'. Otherwise null. Proxies and
   * keyframes carry signed download URLs that work for a limited time: treat
   * them as sensitive and do not log them.
   */
  proxies: IconikObject[] | null;
  /** Every keyframe, when `include` has 'keyframes'. Otherwise null. */
  keyframes: IconikObject[] | null;
  /** Things that did not fail the workflow but that the caller should know. */
  warnings: string[];
  /**
   * The step of every call that succeeded, in order: a list step once per
   * page (the empty page that ends the list included), read-the-storages once
   * per storage that exists.
   */
  steps_completed: WorkflowStep[];
}

/** What `readAsset` read. */
export type ReadAssetResult = ReadAssetPartialResult & { asset: IconikObject; metadata: IconikObject };

/** The inputs of `findAsset`. */
export interface FindAssetInputs {
  /** The storage the file is on (a UUID). */
  storage_id: string;
  /** Where the file is on that storage, split exactly as `CreateAssetFile.path` is. iconik's match is exact. */
  path: string;
  /** How many file records to ask iconik for in one call: 1 to 100. Default 100. */
  page_size?: number | null;
}

/**
 * One file record `findAsset` found. Each field is the record's value when
 * that is a non-empty string, in the letter case iconik gave it, else null.
 */
export interface FindAssetMatch {
  asset_id: string | null;
  /** The file record's `id`. */
  file_id: string | null;
  file_set_id: string | null;
  format_id: string | null;
  /** The file record's own status. It does not say whether the asset is deleted. */
  status: string | null;
}

/** What `findAsset` found. Also `WorkflowError.result`, with `matches` empty. */
export interface FindAssetResult {
  /** One per file record at the path, in the order iconik answered them. Empty when there is none. */
  matches: FindAssetMatch[];
  /** find-the-file-records, once per page that was read. */
  steps_completed: WorkflowStep[];
}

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
export class WorkflowError<R extends { steps_completed: WorkflowStep[] } = WorkflowPartialResult> extends Error {
  /** The name of the failed step. */
  readonly step!: WorkflowStep;
  /** The HTTP status iconik answered, whatever the body. Null only when no answer arrived at all. */
  readonly status!: number | null;
  /**
   * The answer's body as decoded JSON, or as text when it is not JSON, or null
   * when it is empty. When no answer arrived, the error text.
   */
  readonly detail!: unknown;
  /** Position, from 0, of the file being processed when a file step failed. Null for the other steps, and always in a read workflow. */
  readonly fileIndex!: number | null;
  /**
   * Everything made before the failure. In a read workflow: what was read
   * before it. The bare type `WorkflowError` has the shape `createAsset` and
   * `purgeAsset` give. For the others write
   * `WorkflowError<ReadAssetPartialResult>` or `WorkflowError<FindAssetResult>`.
   */
  readonly result!: R;
  /** The underlying error, when no answer arrived. */
  readonly cause?: unknown;
  /** True only when the half-made asset was deleted and purged. Always false in a read workflow. */
  cleanedUp = false;

  constructor(message: string, fields: Pick<WorkflowError<R>, 'step' | 'status' | 'detail' | 'fileIndex' | 'result' | 'cause'>) {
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

/** A storage path that has a file name, with the [directory, file name] it splits into. */
function storagePath(value: unknown, input: string): { path: string; directory: string; name: string } {
  if (value == null) {
    refuse(input, 'is required');
  }
  if (typeof value !== 'string') {
    return refuse(input, 'must be a string');
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    refuse(input, 'contains a control character');
  }
  const [directory, name] = split(value);
  if (BLANK.test(name)) {
    refuse(input, `"${value}" has no file name`);
  }
  return { path: value, directory, name };
}

function pageSize(value: unknown): number {
  const size = value ?? MAX_PAGE_SIZE;
  if (typeof size !== 'number' || !Number.isInteger(size)) {
    return refuse('page_size', 'must be an integer');
  }
  if (size < 1) {
    refuse('page_size', 'must not be less than 1');
  }
  if (size > MAX_PAGE_SIZE) {
    refuse('page_size', `must not be more than ${MAX_PAGE_SIZE}`);
  }
  return size;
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
    const { path, directory, name } = storagePath(file.path, `${at}.path`);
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
  result: { steps_completed: WorkflowStep[] },
  step: WorkflowStep,
  client: Client,
  send: (forced: Forced) => Promise<unknown>,
  file?: { index: number; path: string },
  /** For a read: what is broken about a 2xx answer, one of the contract's fixed texts. */
  problem?: (body: unknown) => string | undefined,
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
    throw new WorkflowError<typeof result>(`${step} failed${where}: ${how}`, {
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
  // Response.text() has already dropped a leading byte-order mark, and
  // JSON.parse is strict: a body holding NaN or Infinity stays a text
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
  const broken = problem?.(body);
  if (broken) {
    fail(status, broken, `status ${status}, ${broken}`);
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

/**
 * How long, in milliseconds, a purge waits between two looks at an asset's
 * file records, when iconik still lists some. It looks at most 30 times.
 */
export const confirmation = { waitMs: 2000 };
const CONFIRM_ROUNDS = 30;
const STILL_LISTED = 'the file records are still listed, so the asset was not purged and its media is untouched';

async function remove(assetId: string, result: WorkflowPartialResult, cleaningUp = false, deleteSource = false): Promise<void> {
  const run = async (
    step: WorkflowStep,
    client: Client,
    send: (forced: Forced) => Promise<unknown>,
    problem?: (body: unknown) => string | undefined,
  ): Promise<any> => {
    try {
      return await call(result, step, client, send, undefined, problem);
    } catch (error) {
      if (!cleaningUp || error instanceof WorkflowError) {
        throw error;
      }
      // in a clean up the caller needs the original failure, not this one
      throw new WorkflowError(`${step} failed: ${error}`, { step, status: null, detail: String(error), fileIndex: null, result, cause: error });
    }
  };
  if (!deleteSource) {
    // iconik's purge deletes the real media of every file record the asset
    // still has (tested live 2026-12-09). So the records go first, with the
    // bytes kept, and nothing is purged until iconik lists none of them.
    // Without immediately=true the removal lands seconds later, and a purge
    // sent straight after it still deleted the bytes
    await run('remove-the-file-sets', filesClient, (forced) =>
      deleteAssetVersionsAllFileSets(assetId, { query: exact({ keep_source: true, immediately: true }), ...forced }),
    );
    for (let round = 1; ; round++) {
      const listed = async (list: (options: Forced & { query: never }) => Promise<unknown>): Promise<boolean> =>
        (
          await run(
            'confirm-the-file-sets-are-gone',
            filesClient,
            (forced) => list({ query: exact({ per_page: 1 }), ...forced }),
            (body) =>
              noObjects(body) ??
              (round === CONFIRM_ROUNDS && (body as { objects: unknown[] }).objects.length ? STILL_LISTED : undefined),
          )
        ).objects.length > 0;
      // the files are only asked for once no file set is listed
      if (!(await listed((o) => getAssetFileSets(assetId, o))) && !(await listed((o) => getAssetFiles(assetId, o)))) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, confirmation.waitMs));
    }
  }
  try {
    await run('delete-the-asset', assetsClient, (forced) => deleteAsset(assetId, forced));
  } catch (error) {
    // 400 means the asset is already deleted, for example by a run that was
    // interrupted between its two calls; iconik only purges a deleted asset
    if (!(error instanceof WorkflowError) || error.status !== 400) {
      throw error;
    }
  }
  await run('purge-the-asset', assetsClient, (forced) => deleteAssetPurge(assetId, forced));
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
 * true: then the half-made asset is removed the way `purgeAsset` removes one,
 * with the media kept, and the error's `cleanedUp` is true. When the clean up
 * cannot first remove the file records with the media kept, the asset is left
 * in place, `cleanedUp` is false and a warning says where the clean up stopped.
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
 * Remove an asset and its records from iconik. The media on storage is kept.
 *
 * iconik's purge deletes the real media of every file record the asset has,
 * within about 30 seconds, also media that a file record was only registered
 * against (tested live 2026-12-09). So by default this takes four steps:
 * `remove-the-file-sets` removes the asset's file sets and file records with
 * the bytes kept, `confirm-the-file-sets-are-gone` asks iconik until it lists
 * no file set and no file (at most 30 times, `confirmation.waitMs` apart),
 * and only then come `delete-the-asset` and `purge-the-asset`. When one of
 * the first two fails, the asset is neither deleted nor purged. File records
 * still listed after the last time fail `confirm-the-file-sets-are-gone`
 * with the detail `the file records are still listed, so the asset was not
 * purged and its media is untouched`.
 *
 * WARNING: `delete_source: true` deletes the media. The first two steps are
 * skipped, and iconik's purge deletes the real media of every file record the
 * asset has.
 *
 * iconik removes the asset's parts over a few seconds, so they disappear
 * shortly after this returns. An asset that is already deleted is still
 * purged: iconik answers 400 to the second delete, and the workflow carries on
 * (the delete is then not listed in `steps_completed`). With `delete_source:
 * true`, an asset that does not exist, or is already purged, fails
 * `delete-the-asset` with status 404. By default it fails there too, with the
 * first two steps completed: iconik answers 2xx to `remove-the-file-sets` and
 * lists nothing for an asset that does not exist, is already deleted, or has
 * no file sets (tested live 2026-12-09).
 *
 * Throws `InputError` for a bad input, before any call, and `WorkflowError` at
 * the step iconik refuses. Nothing is retried or undone.
 */
export async function purgeAsset(inputs: PurgeAssetInputs): Promise<PurgeAssetResult> {
  const given = fields(inputs ?? {}, '', ['asset_id', 'delete_source']);
  const assetId = text(given.asset_id, 'asset_id', 'required', true)!;
  const deleteSource = given.delete_source ?? false;
  // 'no' is truthy: a string here would delete the media the caller meant to keep
  if (typeof deleteSource !== 'boolean') {
    return refuse('delete_source', 'must be a boolean');
  }
  mustBeConfigured();
  const result = newResult(assetId);
  await remove(assetId, result, false, deleteSource);
  return { asset_id: assetId, steps_completed: result.steps_completed };
}

// ------------------------------------------------------------------- reads --
// An object read from iconik goes into the result as `call` decoded it from
// the raw answer, so every field iconik sent is there, known to the generated
// types or not.

const notAnObject = (body: unknown): string | undefined =>
  isObject(body) ? undefined : 'the answer is not an object';

const noObjects = (body: unknown): string | undefined =>
  notAnObject(body) ??
  (Array.isArray((body as IconikObject).objects) && ((body as IconikObject).objects as unknown[]).every(isObject)
    ? undefined
    : 'the answer has no list of objects');

/** True for the 404 answers that do not stop `readAsset`. */
const is404 = (error: unknown): boolean => error instanceof WorkflowError && error.status === 404;

/** Every object of one of an asset's lists, following the pages to the end. */
async function readList(
  result: ReadAssetPartialResult,
  step: WorkflowStep,
  list: (options: Forced & { query: never }) => Promise<unknown>,
  perPage: number,
): Promise<IconikObject[]> {
  const out: IconikObject[] = [];
  const ends = new Set<string>();
  let lastId: string | undefined;
  for (;;) {
    const page: IconikObject[] = (
      await call(
        result,
        step,
        filesClient,
        (forced) => list({ query: exact({ per_page: perPage, ...(lastId ? { last_id: lastId } : {}) }), ...forced }),
        undefined,
        (body) => {
          const found = noObjects(body);
          if (found) {
            return found;
          }
          const objects = (body as { objects: IconikObject[] }).objects;
          if (!objects.length) {
            return undefined;
          }
          // the answer says nothing about a next page, so the last id is all
          // there is to go on: without one, or with one that already ended a
          // page, asking again would loop for ever or skip objects
          const last = objects[objects.length - 1]!.id;
          if (typeof last !== 'string' || !last) {
            return "the answer's last object has no id";
          }
          return ends.has(last) ? `the answer repeats the page that ends with ${last}` : undefined;
        },
      )
    ).objects;
    // only an empty page ends a list. A short page does not: iconik cuts
    // pages to its own cap without saying so, and that cap may be below
    // page_size
    if (!page.length) {
      return out;
    }
    out.push(...page);
    lastId = page[page.length - 1]!.id as string;
    ends.add(lastId);
  }
}

const idOf = (thing: IconikObject): string => (typeof thing.id === 'string' ? thing.id : 'unknown');

/**
 * Put each child in the `into` list of the parent its `key` names, or in
 * `spare` with a warning when no parent read has that id. IDs are compared
 * exactly, and of two parents with one id the first is the parent.
 */
function attach(
  children: IconikObject[],
  parents: IconikObject[],
  key: string,
  into: string,
  spare: IconikObject[],
  warn: (id: string) => void,
): void {
  const byId = new Map<string, IconikObject>();
  for (const parent of parents) {
    if (typeof parent.id === 'string' && !byId.has(parent.id)) {
      byId.set(parent.id, parent);
    }
  }
  for (const child of children) {
    const parent = typeof child[key] === 'string' ? byId.get(child[key]) : undefined;
    if (parent) {
      (parent[into] as IconikObject[]).push(child);
    } else {
      spare.push(child);
      warn(idOf(child));
    }
  }
}

/**
 * Read all of an asset in one call, the mirror of `createAsset`: the asset
 * with the IDs of its collections, its formats with their file sets and files,
 * the storages those are on, its metadata and, when `include` asks for them,
 * its proxies and keyframes.
 *
 * Every object is what iconik answered, with every field it sent. Each format
 * gets a `file_sets` list and each file set a `files` list. Every list is read
 * to its end and is in the order iconik answered, with nothing removed. Only
 * the asset's current version is read. Every call is a GET.
 *
 * Not a failure: a deleted asset (it is returned like any other, with `status`
 * 'DELETED'); an asset with no metadata (`metadata` is `{}`, with a warning
 * when a view was asked for, because iconik answers the same 404 for a view
 * that does not exist); a storage that no longer exists (left out of
 * `storages`, with a warning); a file set or file whose parent was not read
 * (in `unattached_file_sets` or `unattached_files`, with a warning).
 *
 * Throws `InputError` for a bad input, before any call, and `WorkflowError` at
 * the first step that fails, with what was read before it in `result`. An
 * asset that does not exist fails read-the-asset with status 404. Nothing is
 * retried.
 */
export async function readAsset(inputs: ReadAssetInputs): Promise<ReadAssetResult> {
  const given = fields(inputs ?? {}, '', ['asset_id', 'metadata_view_id', 'include', 'page_size']);
  const assetId = text(given.asset_id, 'asset_id', 'required', true)!;
  const viewId = text(given.metadata_view_id, 'metadata_view_id', 'optional', true);
  const include = given.include ?? [];
  if (!Array.isArray(include)) {
    return refuse('include', 'must be a list');
  }
  include.forEach((item, index) => {
    if (!INCLUDES.includes(item)) {
      refuse(`include[${index}]`, `must be one of ${INCLUDES.join(', ')}`);
    }
    if (include.indexOf(item) < index) {
      refuse(`include[${index}]`, `"${item}" is listed twice`);
    }
  });
  const perPage = pageSize(given.page_size);
  mustBeConfigured();

  const result: ReadAssetPartialResult = {
    asset: null,
    collection_ids: [],
    formats: [],
    unattached_file_sets: [],
    unattached_files: [],
    storages: {},
    metadata: null,
    proxies: null,
    keyframes: null,
    warnings: [],
    steps_completed: [],
  };
  const one = (step: WorkflowStep, client: Client, send: (forced: Forced) => Promise<unknown>): Promise<IconikObject> =>
    call(result, step, client, send, undefined, notAnObject);

  const asset = (result.asset = await one('read-the-asset', assetsClient, (forced) =>
    // without this the answer has no in_collections
    getAsset(assetId, { query: { include_collections: true }, ...forced }),
  ));
  result.collection_ids = Array.isArray(asset.in_collections) ? [...asset.in_collections] : [];

  // a list is added to the result only when all of its pages were read
  const formats = await readList(result, 'read-the-formats', (o) => getAssetFormats(assetId, o), perPage);
  formats.forEach((format) => (format.file_sets = []));
  result.formats = formats as ReadAssetFormat[];

  const fileSets = await readList(result, 'read-the-file-sets', (o) => getAssetFileSets(assetId, o), perPage);
  fileSets.forEach((fileSet) => (fileSet.files = []));
  attach(fileSets, formats, 'format_id', 'file_sets', result.unattached_file_sets, (id) =>
    result.warnings.push(`file set ${id} is not in any format that was read`),
  );

  const files = await readList(result, 'read-the-files', (o) => getAssetFiles(assetId, o), perPage);
  attach(files, fileSets, 'file_set_id', 'files', result.unattached_files, (id) =>
    result.warnings.push(`file ${id} is not in any file set that was read`),
  );

  const asked = new Set<string>(); // each storage is read once, the missing ones too
  for (const { storage_id: storageId } of [...fileSets, ...files]) {
    if (typeof storageId !== 'string' || !storageId || asked.has(storageId)) {
      continue;
    }
    asked.add(storageId);
    try {
      const storage = await one('read-the-storages', filesClient, (forced) => getStorage(storageId, forced));
      // not an assignment: the key is iconik's, and `__proto__` must be a key like any other
      Object.defineProperty(result.storages, storageId, { value: storage, enumerable: true, writable: true, configurable: true });
    } catch (error) {
      // seen on a real asset: a file set that points at a deleted storage
      if (!is404(error)) {
        throw error;
      }
      result.warnings.push(`storage ${storageId} does not exist`);
    }
  }

  // iconik answers 404 for an asset that has no metadata at all, and the
  // asset is known to exist by now
  try {
    if (viewId) {
      const answer = await one('read-the-metadata-by-view', metadataClient, (forced) =>
        getAssetMetadata(assetId, viewId, forced),
      );
      result.metadata = isObject(answer.metadata_values) ? answer.metadata_values : {};
    } else {
      result.metadata = await one('read-the-metadata', metadataClient, (forced) =>
        getObjectMetadataDirect('assets', assetId, forced),
      );
    }
  } catch (error) {
    if (!is404(error)) {
      throw error;
    }
    result.metadata = {};
    if (viewId) {
      result.warnings.push(`metadata view ${viewId} answered 404: the asset has no metadata, or the view does not exist`);
    }
  }

  if (include.includes('proxies')) {
    result.proxies = await readList(result, 'read-the-proxies', (o) => getAssetProxies(assetId, o), perPage);
  }
  if (include.includes('keyframes')) {
    result.keyframes = await readList(result, 'read-the-keyframes', (o) => getAssetKeyframes(assetId, o), perPage);
  }
  return result as ReadAssetResult;
}

/**
 * Find the file records at one path on a storage, and so the assets that file
 * already has. This is the check to make before `createAsset`, which never
 * looks.
 *
 * The path is split into a directory and a file name exactly as `createAsset`
 * splits a file's path, and the same paths are refused. iconik's match is
 * exact: a different letter case finds nothing, and `media/a.mov` does not
 * find a record stored as `media\a.mov`. Write the path the way that storage
 * stores it. A `*`, `?` or `\` in the file name is escaped for iconik, so it
 * matches only itself.
 *
 * No file record at the path is not an error: `matches` is then empty. What
 * is found is what iconik has, deleted things included: a file record with
 * status 'DELETED' is a match, and so is the file record of a deleted asset
 * until the asset is purged. Its `status` does not say that the asset is
 * deleted; `readAsset` does. A path registered twice gives two matches.
 *
 * Throws `InputError` for a bad input, before any call, and `WorkflowError`
 * when iconik refuses the call or does not answer. A storage that does not
 * exist fails with status 404. Nothing is retried.
 */
export async function findAsset(inputs: FindAssetInputs): Promise<FindAssetResult> {
  const given = fields(inputs ?? {}, '', ['storage_id', 'path', 'page_size']);
  const storageId = text(given.storage_id, 'storage_id', 'required', true)!;
  const { directory, name } = storagePath(given.path, 'path');
  const perPage = pageSize(given.page_size);
  mustBeConfigured();

  // iconik's name filter reads * and ? as wildcards and \ as an escape; its
  // directory_path filter is exact as it is
  const wanted = name.replace(/[\\*?]/g, '\\$&');
  const result: FindAssetResult = { matches: [], steps_completed: [] };
  const records: IconikObject[] = [];
  for (let page = 1; ; page++) {
    const answer = await call(
      result,
      'find-the-file-records',
      filesClient,
      (forced) =>
        getStorageFiles(storageId, {
          // the directory is sent even when empty: without it iconik matches the name anywhere on the storage
          query: exact({ directory_path: directory, name: wanted, per_page: perPage, page }),
          ...forced,
        }),
      undefined,
      (body) =>
        noObjects(body) ??
        // 2.0 is a whole number here: JSON.parse reads it as 2. Nothing above
        // 2^53-1 passes, so the page counter can always reach the count
        (Number.isSafeInteger((body as IconikObject).pages) && ((body as IconikObject).pages as number) >= 0
          ? undefined
          : 'the answer has no pages count'),
    );
    records.push(...answer.objects);
    // an empty page ends it too, whatever the count claims
    if (!answer.objects.length || page >= answer.pages) {
      break;
    }
  }
  // matches stay empty in a failure: half a list would read as a full answer
  const string = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
  result.matches = records.map((record) => ({
    asset_id: string(record.asset_id),
    file_id: string(record.id),
    file_set_id: string(record.file_set_id),
    format_id: string(record.format_id),
    status: string(record.status),
  }));
  return result;
}
