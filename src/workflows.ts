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
// records at one path on a storage. Those two only read. `updateAsset` changes
// an existing asset and any of its parts, touching only what is given.
// `publishAsset` makes the asset when its files have none yet and updates it
// when they do, so the same call can be run again.
//
// A workflow first checks its inputs and throws `InputError` for a bad one,
// before any call. Then it runs its steps one after another and stops at the
// first call that iconik does not answer with a 2xx status, throwing
// `WorkflowError`: its `kind` says why, and `safeToRunAgain` whether the same
// call can simply be made again. Every workflow takes `{ signal }` as a second
// argument, to cancel the run.
//
// Hand-written, not generated. The same workflows exist in the Python and Go
// SDKs and in the iconik CLI, and all of them pass the same shared test cases.

import { client as assetsClient } from './assets/client.gen.js';
import { client as filesClient } from './files/client.gen.js';
import {
  deleteAsset,
  deleteAssetFile,
  deleteAssetFileSet,
  deleteAssetFileSetPurge,
  deleteAssetPurge,
  deleteAssetVersionsAllFileSets,
  deleteCollectionContentsObject,
  getAsset,
  getAssetFileSets,
  getAssetFiles,
  getAssetFormats,
  getAssetKeyframes,
  getAssetMetadata,
  getAssetProxies,
  getCollection,
  getObjectMetadataDirect,
  getStorage,
  getStorageFiles,
  getViewMetadata,
  patchAsset,
  patchAssetFile,
  patchAssetFileSet,
  patchAssetFormat,
  postAssetFileSets,
  postAssetFiles,
  postAssetFormats,
  postAssets,
  postCollectionContents,
  putAssetMetadata,
} from './friendly.js';
import { client as metadataClient } from './metadata/client.gen.js';

/**
 * Workflow name -> its steps, in the order they are defined. These names are
 * what `steps_completed` and `WorkflowError.step` report.
 */
export const STEPS = {
  'create-asset': [
    'check-the-view-exists',
    'check-the-collection-exists',
    'check-the-storage-exists',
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
  'update-asset': [
    'read-the-asset',
    'check-the-view-exists',
    'check-the-collection-exists',
    'check-the-storage-exists',
    'change-the-asset',
    'change-the-format',
    'change-the-file-set',
    'change-the-file-record',
    'read-the-formats',
    'create-the-format',
    'create-the-file-set',
    'create-the-file-record',
    'remove-the-file-record',
    'remove-the-file-set',
    'purge-the-file-set',
    'write-the-metadata',
    'add-to-collection',
    'remove-from-collection',
  ],
  'publish-asset': [
    'find-the-file-records',
    'read-the-asset',
    'check-the-view-exists',
    'check-the-collection-exists',
    'check-the-storage-exists',
    'create-the-asset',
    'change-the-asset',
    'read-the-formats',
    'create-the-format',
    'create-the-file-set',
    'create-the-file-record',
    'write-the-metadata',
    'add-to-collection',
    'remove-the-file-sets',
    'confirm-the-file-sets-are-gone',
    'delete-the-asset',
    'purge-the-asset',
  ],
} as const;

/** The name of one step of a workflow. */
export type WorkflowStep = (typeof STEPS)[keyof typeof STEPS][number];

/**
 * Why a step failed: `WorkflowError.kind`.
 *
 * - 'iconik-refused': iconik answered with a status that is not a 2xx.
 * - 'no-answer': no answer arrived (network error, timeout). A create step may still have made its object.
 * - 'bad-answer': iconik answered 2xx, but not with something usable (no id, the wrong shape, an unreadable body).
 * - 'asset-is-deleted', 'files-on-several-assets', 'files-on-another-asset',
 *   'file-records-still-listed': the workflow itself decided to stop. No status.
 * - 'cancelled': the caller's `signal` was aborted. One aborted by a time
 *   limit (`AbortSignal.timeout()`, reason `TimeoutError`) is 'no-answer'.
 */
export type WorkflowKind =
  | 'iconik-refused'
  | 'no-answer'
  | 'bad-answer'
  | 'asset-is-deleted'
  | 'files-on-several-assets'
  | 'files-on-another-asset'
  | 'file-records-still-listed'
  | 'cancelled';

/** The second argument of every workflow. It is not an input: it is never checked or sent. */
export interface WorkflowOptions {
  /**
   * Abort it to cancel the run. The step that is running or waiting then
   * fails with a `WorkflowError` whose `kind` is 'cancelled', and the partial
   * result is kept. A clean up that was asked for still runs, without the
   * signal.
   */
  signal?: AbortSignal | null;
}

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
   * name, the part before is the directory, sent as given. Only the `/` and
   * `\` it ends in are dropped, because iconik drops them when it stores it.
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
  /** Names of the metadata fields iconik did not save, sorted. Each also has a line in `warnings`. */
  metadata_not_saved: string[];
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

/** One format to change. It needs its `id` and a `name`. */
export interface UpdateAssetFormatChange {
  /** The format to change (a UUID). */
  id: string;
  /** The new name, sent exactly as given. An empty string is the same as leaving it out. */
  name?: string | null;
}

/** One file set to change. It needs its `id` and at least one other field. */
export interface UpdateAssetFileSetChange {
  /** The file set to change (a UUID). */
  id: string;
  /** The new name, sent exactly as given. An empty string is the same as leaving it out. */
  name?: string | null;
  /** The new base directory, sent exactly as given. An empty string is the same as leaving it out. */
  base_dir?: string | null;
}

/** One file record to change. It needs its `id` and at least one other field. */
export interface UpdateAssetFileChange {
  /** The file record to change (a UUID). */
  id: string;
  /** The new status. There is no default. An empty string is the same as leaving it out. */
  status?: FileStatus | null;
  /** The new size in bytes: a whole number from 0 to 9007199254740991. 0 is a value and is sent. */
  size?: number | null;
  /**
   * The file's new place on its storage, split exactly as `CreateAssetFile.path`
   * is and sent as `directory_path`, `name` and `original_name`. Only the file
   * record changes: its file set keeps its name and `base_dir`, and no bytes
   * are moved. An empty string is the same as leaving it out.
   */
  path?: string | null;
}

/**
 * The inputs of `updateAsset`. Only `asset_id` is required, and at least one
 * thing to change must be given. The same as leaving something out: null or
 * undefined for anything but `asset_id` and an entry's `id`; an empty string
 * for a string; an empty object for `collections`, `formats`, `file_sets` and
 * `files`; an empty `add`, `change` or `remove` list; and `metadata` without
 * values. Nothing else is: a `size` of 0 is sent.
 */
export interface UpdateAssetInputs {
  /** The asset to change (a UUID). */
  asset_id: string;
  /** A new title, sent exactly as given. Must not be only whitespace. */
  title?: string | null;
  /** A new ID from another system, sent as given. It cannot be emptied here. */
  external_id?: string | null;
  /**
   * Metadata to write through one view, as `createAsset` takes it. `view_id`
   * is required, also when there are no values. iconik merges by field: a
   * field that is given is replaced, the others keep their values, and a
   * field given as an empty list is cleared.
   */
  metadata?: CreateAssetInputs['metadata'];
  /**
   * Collections (UUIDs) to put the asset in and to take it out of. Taking it
   * out of one it is not in, or of one that does not exist, is a warning.
   */
  collections?: { add?: string[] | null; remove?: string[] | null } | null;
  /** Formats to rename. Formats cannot be removed here. */
  formats?: { change?: UpdateAssetFormatChange[] | null } | null;
  /**
   * File sets to change, and file sets (UUIDs) to remove, each with its file
   * records. The media is kept unless `delete_source` is true. A file set
   * that is not on the asset is a warning, not a failure.
   */
  file_sets?: { change?: UpdateAssetFileSetChange[] | null; remove?: string[] | null } | null;
  /**
   * `add`: files to register, as `createAsset` takes them, each with a new
   * file set and file record under the asset's format named ORIGINAL (made
   * when there is none that is not deleted). Nothing else is looked up: a
   * file that is already registered is registered again. `change`: file
   * records to change. `remove`: file records (UUIDs) to remove. That removes
   * the record only: never the media, and the file set stays (tested live
   * 2026-12-10).
   */
  files?: { add?: CreateAssetFile[] | null; change?: UpdateAssetFileChange[] | null; remove?: string[] | null } | null;
  /**
   * WARNING: true deletes the media of every file set in `file_sets.remove`:
   * each is deleted and then purged, and iconik's file set purge deletes the
   * media within about 10 seconds. Default false: the media stays on storage.
   * It changes nothing else.
   */
  delete_source?: boolean | null;
}

/**
 * What `updateAsset` did. `format_id` and `version_id` are those of the
 * ORIGINAL format the added files were put under, null when no files were
 * added. `file_set_ids` and `file_ids` hold what was made for `files.add`.
 */
export type UpdateAssetResult = WorkflowPartialResult & { asset_id: string };

/**
 * The inputs of `publishAsset`: those of `createAsset`, plus `asset_id`.
 * `title` is required unless `asset_id` is given.
 */
export interface PublishAssetInputs extends Omit<CreateAssetInputs, 'title'> {
  /** The asset to update (a UUID). Null, undefined or an empty string: it is found by its files. */
  asset_id?: string | null;
  /**
   * The asset's title. Required unless `asset_id` is given, and then an empty
   * string is the same as leaving it out. On an update it replaces the asset's.
   */
  title?: string | null;
}

/**
 * What `publishAsset` had done when a step failed: name it as
 * `WorkflowError<PublishAssetPartialResult>` to read `result.action`, which is
 * null when the failure came while the files were looked up.
 */
export type PublishAssetPartialResult = WorkflowPartialResult & { action: 'created' | 'updated' | null };

/**
 * What `publishAsset` did: `action`, then the fields of a `createAsset` or
 * `updateAsset` result. Either way `file_set_ids` and `file_ids` have one
 * entry per file, in the order of `files`: after an update, the IDs already on
 * the asset for a file that was found there (its first file record, in
 * iconik's order; an empty string when that record carries none) and the new
 * IDs for a file that was added. `format_id` is then the format of the added
 * files, or of the first file found when none was added. In a failure the
 * lists stop at the file that was not added.
 */
export type PublishAssetResult = WorkflowPartialResult & { asset_id: string; action: 'created' | 'updated' };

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
  /** Why it failed. */
  readonly kind!: WorkflowKind;
  /**
   * The HTTP status iconik answered, whatever the body. Null when no answer
   * arrived ('no-answer'), for a stop of the workflow's own and for 'cancelled'.
   */
  readonly status!: number | null;
  /**
   * The answer's body as decoded JSON, or as text when it is not JSON, or null
   * when it is empty. When no answer arrived or the run was cancelled, the
   * error text. For 'bad-answer' and a stop of the workflow's own, a fixed text.
   */
  readonly detail!: unknown;
  /**
   * Position, from 0, of the entry being processed in the list `fileList`
   * names. Null when the failed step does not work through a list, and always
   * in `purgeAsset`, `readAsset` and `findAsset`. At check-the-storage-exists:
   * the first file that names the storage. In `publishAsset`: always a
   * position in `files`.
   */
  readonly fileIndex!: number | null;
  /** The list `fileIndex` counts in: 'files', or in `updateAsset` for example 'file_sets.remove'. Set when `fileIndex` is. */
  readonly fileList?: string;
  /** The path of that file as the caller gave it, when `fileList` is 'files' or 'files.add'. Otherwise null. */
  readonly filePath: string | null = null;
  /** The asset IDs the detail names, lower case and sorted, for 'files-on-several-assets' and 'files-on-another-asset'. Otherwise empty. */
  readonly assetIds: string[] = [];
  /**
   * Everything made before the failure. In a read workflow: what was read
   * before it. The bare type `WorkflowError` has the shape `createAsset` and
   * `purgeAsset` and `updateAsset` give. For the others write
   * `WorkflowError<ReadAssetPartialResult>` or `WorkflowError<FindAssetResult>`.
   */
  readonly result!: R;
  /** The underlying error, when no answer arrived. */
  readonly cause?: unknown;
  /** True only when the half-made asset was deleted and purged. Always false in a read workflow, in `updateAsset`, and in `publishAsset` unless it was making a new asset. */
  cleanedUp = false;
  /**
   * The clean up step that failed, when a clean up was started and did not
   * finish: `purgeAsset` on `result.asset_id` finishes it. Otherwise null.
   */
  cleanUpStoppedAt: WorkflowStep | null = null;
  /**
   * True when the same call can be made again without making anything twice.
   * False from `createAsset` when the asset was made (or may have been) and was
   * not cleaned up, and from `updateAsset` when it made a file set (or may
   * have). From an update by `publishAsset` it is false only when a file set
   * was left (or may have been) without its file record.
   */
  safeToRunAgain = true;

  constructor(
    message: string,
    fields: Pick<WorkflowError<R>, 'step' | 'status' | 'detail' | 'fileIndex' | 'fileList' | 'result' | 'cause'> &
      Partial<Pick<WorkflowError<R>, 'kind' | 'filePath' | 'assetIds'>>,
  ) {
    super(message);
    this.name = 'WorkflowError';
    const { status } = fields;
    Object.assign(this, fields, {
      kind: fields.kind ?? (status === null ? 'no-answer' : status >= 200 && status < 300 ? 'bad-answer' : 'iconik-refused'),
    });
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

/** [directory, file name] of a storage path. The directory is kept as given, without the `/` and `\\` it ends in. */
function split(path: string): [string, string] {
  // iconik refuses a directory that starts with /, so a leading separator is never meant
  const rest = path.replace(/^[/\\]+/, '');
  // a backslash only separates when there is no slash: on a slash path it is a name character
  const separator = rest.includes('/') ? '/' : '\\';
  const cut = rest.lastIndexOf(separator);
  // iconik stores a directory without the / and \ it ends in, of either kind,
  // but does not find it with them (tested live 2026-12-10: "D\\dbl\" and
  // "D/odd\" both found nothing), so they are never sent
  return [rest.slice(0, Math.max(cut, 0)).replace(/[/\\]+$/, ''), rest.slice(cut + 1)];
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

/** The list itself; an empty one when it is left out. */
const list = (value: unknown, input: string): unknown[] =>
  value == null ? [] : Array.isArray(value) ? value : refuse(input, 'must be a list');

function fileSize(size: unknown, input: string): number {
  if (typeof size !== 'number' || !Number.isInteger(size)) {
    return refuse(input, 'must be an integer');
  }
  if (size < 0) {
    refuse(input, 'must not be negative');
  }
  // 2^53 - 1: the largest whole number JSON keeps exact in every language
  if (size > Number.MAX_SAFE_INTEGER) {
    refuse(input, `must not be more than ${Number.MAX_SAFE_INTEGER}`);
  }
  return size;
}

function fileStatus(status: unknown, input: string): FileStatus {
  if (!FILE_STATUSES.includes(status as FileStatus)) {
    refuse(input, `must be one of ${FILE_STATUSES.join(', ')}`);
  }
  return status as FileStatus;
}

/** The files to register: `files` of `createAsset`, `files.add` of `updateAsset`. */
function checkFiles(value: unknown, where: string) {
  return list(value, where).map((item, index) => {
    const at = `${where}[${index}]`;
    const file = fields(item, at, ['storage_id', 'path', 'size', 'status']);
    const storage_id = text(file.storage_id, `${at}.storage_id`, 'required', true)!;
    const { path, directory, name } = storagePath(file.path, `${at}.path`);
    const size = fileSize(file.size ?? 0, `${at}.size`);
    const status = fileStatus(file.status == null || file.status === '' ? 'CLOSED' : file.status, `${at}.status`);
    return { storage_id, path, directory, name, size, status };
  });
}

/** The view and the values to write, field names sorted; undefined when `metadata` is left out. */
function checkMetadata(value: unknown): { view_id: string; values: Array<[string, unknown[]]> } | undefined {
  if (value == null) {
    return undefined;
  }
  const given = fields(value, 'metadata', ['view_id', 'values']);
  const view_id = text(given.view_id, 'metadata.view_id', 'required', true)!;
  if (given.values != null && !isObject(given.values)) {
    refuse('metadata.values', 'must be an object');
  }
  const values = Object.entries((given.values ?? {}) as Record<string, unknown>)
    .sort(([a], [b]) => byCodePoint(a, b))
    .map(([name, value]): [string, unknown[]] => {
      const items = Array.isArray(value) ? value : [value];
      if (!items.every(isScalar)) {
        refuse(`metadata.values.${name}`, 'must be a string, a number or a boolean, or a list of those');
      }
      return [name, items];
    });
  return { view_id, values };
}

/** The inputs of `createAsset`, or of `publishAsset`: the same, after an `asset_id` that decides whether `title` is required. */
function checkCreateAsset(given: unknown, publishing = false) {
  const allowed = ['title', 'external_id', 'collection_id', 'files', 'metadata', 'clean_up_on_failure'];
  const inputs = fields(given ?? {}, '', publishing ? ['asset_id', ...allowed] : allowed);

  const asset_id = publishing ? text(inputs.asset_id, 'asset_id', 'optional', true) : undefined;
  // with an asset to update, the title follows updateAsset: an empty one is left out
  const title = text(inputs.title, 'title', asset_id ? 'optional' : 'required');
  if (title !== undefined && BLANK.test(title)) {
    refuse('title', 'must not be empty');
  }
  const external_id = text(inputs.external_id, 'external_id', 'optional');
  const collection_id = text(inputs.collection_id, 'collection_id', 'optional', true);
  const files = checkFiles(inputs.files, 'files');
  const metadata = checkMetadata(inputs.metadata);

  const clean_up_on_failure = inputs.clean_up_on_failure ?? false;
  if (typeof clean_up_on_failure !== 'boolean') {
    return refuse('clean_up_on_failure', 'must be a boolean');
  }
  return { asset_id, title, external_id, collection_id, files, metadata, clean_up_on_failure };
}

/** A list of IDs in lower case, none of them twice and none in `taken`. */
function checkIds(value: unknown, where: string, taken: string[] = [], takenBy = ''): string[] {
  const out: string[] = [];
  list(value, where).forEach((item, index) => {
    const at = `${where}[${index}]`;
    const id = text(item, at, 'required', true)!;
    if (out.includes(id)) {
      refuse(at, `"${item}" is listed twice`);
    }
    if (taken.includes(id)) {
      refuse(at, `"${item}" is also in ${takenBy}`);
    }
    out.push(id);
  });
  return out;
}

/** One entry of a `change` list: the ID in lower case and the PATCH body, which holds only what was given. */
type Change = { id: string; body: Record<string, unknown> };

/** A `change` list. `bodyOf` checks an entry's fields, in definition order, and builds its body. */
function checkChanges(
  value: unknown,
  where: string,
  allowed: string[],
  bodyOf: (entry: Record<string, unknown>, at: string) => Record<string, unknown> = (entry, at) =>
    Object.fromEntries(allowed.map((f) => [f, text(entry[f], `${at}.${f}`, 'optional')]).filter(([, v]) => v !== undefined)),
): Change[] {
  const out: Change[] = [];
  list(value, where).forEach((item, index) => {
    const at = `${where}[${index}]`;
    const entry = fields(item, at, ['id', ...allowed]);
    const id = text(entry.id, `${at}.id`, 'required', true)!;
    if (out.some((earlier) => earlier.id === id)) {
      refuse(`${at}.id`, `"${entry.id}" is listed twice`);
    }
    const body = bodyOf(entry, at);
    if (!Object.keys(body).length) {
      refuse(at, 'has nothing to change');
    }
    out.push({ id, body });
  });
  return out;
}

function checkUpdateAsset(given: unknown) {
  const inputs = fields(given ?? {}, '', [
    'asset_id',
    'title',
    'external_id',
    'metadata',
    'collections',
    'formats',
    'file_sets',
    'files',
    'delete_source',
  ]);
  /** A part that is null or left out is an empty one. */
  const part = (name: string, allowed: string[]): Record<string, unknown> =>
    inputs[name] == null ? {} : fields(inputs[name], name, allowed);

  const asset_id = text(inputs.asset_id, 'asset_id', 'required', true)!;
  const title = text(inputs.title, 'title', 'optional');
  if (title !== undefined && BLANK.test(title)) {
    refuse('title', 'must not be empty');
  }
  const external_id = text(inputs.external_id, 'external_id', 'optional');
  const metadata = checkMetadata(inputs.metadata);

  const collections = part('collections', ['add', 'remove']);
  const joined = checkIds(collections.add, 'collections.add');
  const left = checkIds(collections.remove, 'collections.remove', joined, 'collections.add');

  const formats = checkChanges(part('formats', ['change']).change, 'formats.change', ['name']);

  const fileSetsPart = part('file_sets', ['change', 'remove']);
  const fileSets = checkChanges(fileSetsPart.change, 'file_sets.change', ['name', 'base_dir']);
  const fileSetsRemoved = checkIds(fileSetsPart.remove, 'file_sets.remove', fileSets.map((c) => c.id), 'file_sets.change');

  const filesPart = part('files', ['add', 'change', 'remove']);
  const added = checkFiles(filesPart.add, 'files.add');
  const files = checkChanges(filesPart.change, 'files.change', ['status', 'size', 'path'], (entry, at) => {
    const body: Record<string, unknown> = {};
    if (entry.status != null && entry.status !== '') {
      body.status = fileStatus(entry.status, `${at}.status`);
    }
    // 0 is a size: only null and undefined are "not given"
    if (entry.size != null) {
      body.size = fileSize(entry.size, `${at}.size`);
    }
    if (entry.path != null && entry.path !== '') {
      const { directory, name } = storagePath(entry.path, `${at}.path`);
      Object.assign(body, { directory_path: directory, name, original_name: name });
    }
    return body;
  });
  const filesRemoved = checkIds(filesPart.remove, 'files.remove', files.map((c) => c.id), 'files.change');

  const delete_source = inputs.delete_source ?? false;
  // 'no' is truthy: a string here would delete the media the caller meant to keep
  if (typeof delete_source !== 'boolean') {
    return refuse('delete_source', 'must be a boolean');
  }
  const asset: Record<string, unknown> = { ...(title ? { title } : {}), ...(external_id ? { external_id } : {}) };
  if (
    !Object.keys(asset).length &&
    !metadata?.values.length &&
    ![joined, left, formats, fileSets, fileSetsRemoved, added, files, filesRemoved].some((given) => given.length)
  ) {
    // the one refusal that is about no single input; it is filed under the only input that must be there
    throw new InputError(
      'asset_id',
      'nothing to update: give at least one of title, external_id, metadata, collections, formats, file_sets, files',
    );
  }
  return { asset_id, asset, metadata, joined, left, formats, fileSets, fileSetsRemoved, added, files, filesRemoved, delete_source };
}

// ------------------------------------------------------------------- steps --

const newResult = (asset_id: string | null = null): WorkflowPartialResult => ({
  asset_id,
  format_id: null,
  version_id: null,
  file_set_ids: [],
  file_ids: [],
  warnings: [],
  metadata_not_saved: [],
  steps_completed: [],
});

// The caller's signal for the run that fills a result. Kept beside the result
// rather than passed down every helper; a clean up drops it, so that its calls
// still go out after an abort.
const signals = new WeakMap<object, AbortSignal>();

/** `result`, cancelled when `options.signal` is aborted. */
const watched = <R extends object>(result: R, options: WorkflowOptions | undefined): R => {
  if (options?.signal) {
    signals.set(result, options.signal);
  }
  return result;
};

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
type Forced = { fetch: typeof fetch; throwOnError: false; responseStyle: 'fields'; signal?: AbortSignal };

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
  /** The entry being processed: its position in `list` ('files' when left out), and its path when it is a file. */
  file?: { index: number; list?: string; path?: string },
  /** For a read: what is broken about a 2xx answer, one of the contract's fixed texts. */
  problem?: (body: unknown) => string | undefined,
): Promise<any> {
  const fetchOf = client.getConfig().fetch ?? fetch;
  const signal = signals.get(result);
  const got: { response?: Response; raw?: string; unread?: unknown } = {};
  let error: unknown;
  try {
    // an abort between two calls: the next one is not sent
    signal?.throwIfAborted();
    const sent = (await send({
      ...(signal ? { signal } : {}),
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

  const fail = (status: number | null, detail: unknown, how: string, cause?: unknown, kind?: WorkflowKind): never => {
    const where = file
      ? ` for ${file.list ?? 'files'}[${file.index}]` + (file.path === undefined ? '' : ` "${file.path}"`)
      : '';
    throw new WorkflowError<typeof result>(`${step} ${kind === 'cancelled' ? 'was cancelled' : 'failed'}${where}: ${how}`, {
      step,
      status,
      detail,
      fileIndex: file ? file.index : null,
      ...(file ? { fileList: file.list ?? 'files' } : {}),
      filePath: file?.path ?? null,
      result,
      cause,
      ...(kind ? { kind } : {}),
    });
  };

  // the caller's abort, not iconik's doing: also when it cut the answer short
  if (signal?.aborted && (!got.response || 'unread' in got)) {
    const why = String(signal.reason);
    // a time limit that ran out (AbortSignal.timeout) is no answer, as a
    // deadline is in Go; any other abort is the caller cancelling
    if ((signal.reason as { name?: unknown } | null)?.name === 'TimeoutError') {
      fail(null, why, `no answer from iconik (${why})`, signal.reason);
    }
    fail(null, why, why, signal.reason, 'cancelled');
  }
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
    // a stop of the workflow's own is not about the answer's status
    const verdict = VERDICTS[broken];
    fail(verdict ? null : status, broken, verdict ? broken : `status ${status}, ${broken}`, undefined, verdict);
  }
  result.steps_completed.push(step);
  return isObject(body) ? body : {};
}

/**
 * Read the view, the collections and the storages the caller named, so that a
 * wrong ID fails here, before the first call that changes anything. Only the
 * status is looked at: any 2xx passes. `collectionList` and `fileList` name
 * the input lists a failure points into (undefined: no list), and `positions`
 * gives each file's position in `fileList` when that is not its own.
 */
async function checkExist(
  result: WorkflowPartialResult,
  metadata: ReturnType<typeof checkMetadata>,
  collections: string[],
  collectionList: string | undefined,
  files: ReturnType<typeof checkFiles>,
  fileList: string,
  positions?: number[],
): Promise<void> {
  if (metadata?.values.length) {
    await call(result, 'check-the-view-exists', metadataClient, (forced) => getViewMetadata(metadata.view_id, forced));
  }
  for (const [index, id] of collections.entries()) {
    await call(
      result,
      'check-the-collection-exists',
      assetsClient,
      (forced) => getCollection(id, forced),
      collectionList ? { index, list: collectionList } : undefined,
    );
  }
  const asked = new Set<string>(); // each storage once, at the first file that names it
  for (const [at, file] of files.entries()) {
    if (asked.has(file.storage_id)) {
      continue;
    }
    asked.add(file.storage_id);
    await call(result, 'check-the-storage-exists', filesClient, (forced) => getStorage(file.storage_id, forced), {
      index: positions?.[at] ?? at,
      list: fileList,
      path: file.path,
    });
  }
}

async function createFormat(assetId: string, result: WorkflowPartialResult): Promise<void> {
  const made = await call(result, 'create-the-format', filesClient, (forced) =>
    postAssetFormats(assetId, { body: { name: 'ORIGINAL', status: 'ACTIVE' }, ...forced }),
  );
  result.format_id = made.id;
  // some domains answer without a version_id, or an empty one; the format id stands in
  result.version_id = made.version_id || made.id;
}

/**
 * One file set and one file record per file, under the format in `result`.
 * `list` names the input the files came from, and `positions` gives each
 * file's position in it when that is not its position in `files`.
 */
async function addFiles(
  assetId: string,
  result: WorkflowPartialResult,
  files: ReturnType<typeof checkFiles>,
  list: string,
  positions?: number[],
): Promise<void> {
  for (const [at, file] of files.entries()) {
    const index = positions?.[at] ?? at;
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
      { index, list, path: file.path },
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
      { index, list, path: file.path },
    );
    result.file_ids.push(record.id);
  }
}

/** Does nothing when there is no value to write. */
async function writeMetadata(
  assetId: string,
  result: WorkflowPartialResult,
  metadata: ReturnType<typeof checkMetadata>,
): Promise<void> {
  if (!metadata?.values.length) {
    return;
  }
  const saved = await call(result, 'write-the-metadata', metadataClient, (forced) =>
    putAssetMetadata(assetId, metadata.view_id, {
      body: exact({
        metadata_values: Object.fromEntries(
          metadata.values.map(([name, items]) => [name, { field_values: items.map((value) => ({ value })) }]),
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
      result.metadata_not_saved.push(name);
      result.warnings.push(`metadata field "${name}" is not in view ${metadata.view_id} and was not saved`);
    }
  }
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
    await createFormat(assetId, result);
  }
  await addFiles(assetId, result, inputs.files, 'files');
  await writeMetadata(assetId, result, inputs.metadata);
}

/**
 * How long, in milliseconds, a purge waits between two looks at an asset's
 * file records, when iconik still lists some. It looks at most 30 times.
 */
export const confirmation = { waitMs: 2000 };
const CONFIRM_ROUNDS = 30;
const STILL_LISTED = 'the file records are still listed, so the asset was not purged and its media is untouched';
const DELETED = 'the asset is deleted';
/** A stop the workflow decides on from a good answer: its fixed detail -> its kind. */
const VERDICTS: Record<string, WorkflowKind | undefined> = {
  [STILL_LISTED]: 'file-records-still-listed',
  [DELETED]: 'asset-is-deleted',
};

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
      // an abort ends the wait, and the next look then fails as cancelled
      const signal = signals.get(result);
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, confirmation.waitMs);
        signal?.addEventListener('abort', done);
      });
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
 * Before anything is made, three reads check what was named by ID:
 * check-the-view-exists (when metadata has values),
 * check-the-collection-exists (when `collection_id` is given) and
 * check-the-storage-exists (once per storage the files name). One that does
 * not exist fails its check with status 404: nothing was made, nothing is
 * cleaned up, and the error's `safeToRunAgain` is true. For a storage,
 * `fileIndex` is the first file that names it. Only the status of the answer
 * counts: a deleted collection or an inactive storage passes. The checks need
 * permission to read views, collections and storages.
 *
 * No bytes are uploaded: the files must already be on the storage, or arrive
 * there later (status 'AWAITED'). Whether the asset or a file already exists
 * is not looked up, so calling this twice makes two assets, and nothing is
 * retried.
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
export async function createAsset(inputs: CreateAssetInputs, options?: WorkflowOptions): Promise<CreateAssetResult> {
  const checked = checkCreateAsset(inputs);
  mustBeConfigured();
  const result = watched(newResult(), options);
  await runCreate(checked, result);
  return result as CreateAssetResult;
}

/** A failed check or lookup comes before the first change, whatever its kind. */
const NOTHING_DONE = '; nothing was made or changed';

/** The checks, then `create`, with the clean up and the end of the message of a failure. */
async function runCreate(checked: ReturnType<typeof checkCreateAsset>, result: WorkflowPartialResult): Promise<void> {
  try {
    // outside the try below: nothing is made yet, so a failed check has
    // nothing to clean up and the same call is safe to make again
    await checkExist(result, checked.metadata, checked.collection_id ? [checked.collection_id] : [], undefined, checked.files, 'files');
  } catch (error) {
    if (error instanceof WorkflowError) {
      error.message += NOTHING_DONE;
    }
    throw error;
  }
  try {
    await create(checked, result);
  } catch (error) {
    if (!(error instanceof WorkflowError)) {
      throw error;
    }
    // only a refusal says that nothing was made: with no answer, or a 2xx
    // answer with no id, iconik may have made the asset
    let fate =
      error.kind === 'iconik-refused' ? 'no asset was made' : 'the asset may exist in iconik, but its ID is not known';
    if (result.asset_id) {
      fate = `asset ${result.asset_id} was left in place`;
      if (checked.clean_up_on_failure) {
        // the clean up must still go out after an abort
        signals.delete(result);
        try {
          await remove(result.asset_id, result, true);
          error.cleanedUp = true;
          fate = `asset ${result.asset_id} was cleaned up (deleted and purged)`;
        } catch (thrown) {
          // the caller needs the original failure; this one is a footnote.
          // In a clean up remove() throws nothing but a WorkflowError
          const cleanup = thrown as WorkflowError;
          error.cleanUpStoppedAt = cleanup.step;
          const warning =
            `clean up failed at ${cleanup.step}` +
            (cleanup.status !== null
              ? ` with status ${cleanup.status}`
              : cleanup.kind === 'no-answer'
                ? ' with no answer from iconik'
                : `: ${cleanup.kind}`);
          result.warnings.push(warning);
          if (cleanup.step === 'purge-the-asset') {
            fate = `asset ${result.asset_id} was deleted but not purged`;
          }
          fate += `, ${warning}`;
        }
      }
    }
    // the same call makes a second asset, unless this one is gone or iconik
    // said that it never made it
    error.safeToRunAgain = error.cleanedUp || (!result.asset_id && error.kind === 'iconik-refused');
    error.message += `; ${fate}`;
    throw error;
  }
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
 * with the kind 'file-records-still-listed', no status and the detail `the
 * file records are still listed, so the asset was not purged and its media is
 * untouched`.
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
export async function purgeAsset(inputs: PurgeAssetInputs, options?: WorkflowOptions): Promise<PurgeAssetResult> {
  const given = fields(inputs ?? {}, '', ['asset_id', 'delete_source']);
  const assetId = text(given.asset_id, 'asset_id', 'required', true)!;
  const deleteSource = given.delete_source ?? false;
  // 'no' is truthy: a string here would delete the media the caller meant to keep
  if (typeof deleteSource !== 'boolean') {
    return refuse('delete_source', 'must be a boolean');
  }
  mustBeConfigured();
  const result = watched(newResult(assetId), options);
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
  result: { steps_completed: WorkflowStep[] },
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
export async function readAsset(inputs: ReadAssetInputs, options?: WorkflowOptions): Promise<ReadAssetResult> {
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

  const result: ReadAssetPartialResult = watched({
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
  }, options);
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
export async function findAsset(inputs: FindAssetInputs, options?: WorkflowOptions): Promise<FindAssetResult> {
  const given = fields(inputs ?? {}, '', ['storage_id', 'path', 'page_size']);
  const storageId = text(given.storage_id, 'storage_id', 'required', true)!;
  const { directory, name } = storagePath(given.path, 'path');
  const perPage = pageSize(given.page_size);
  mustBeConfigured();

  const result: FindAssetResult = watched({ matches: [], steps_completed: [] }, options);
  // matches stay empty in a failure: half a list would read as a full answer
  result.matches = await findRecords(result, storageId, directory, name, perPage);
  return result;
}

/** The file records at one path of a storage, every page of them. `file` is the file looked up, in `publishAsset`. */
async function findRecords(
  result: { steps_completed: WorkflowStep[] },
  storageId: string,
  directory: string,
  name: string,
  perPage: number,
  file?: { index: number; path: string },
): Promise<FindAssetMatch[]> {
  // iconik's name filter reads * and ? as wildcards and \ as an escape; its
  // directory_path filter is exact as it is
  const wanted = name.replace(/[\\*?]/g, '\\$&');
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
      file,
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
  const string = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
  return records.map((record) => ({
    asset_id: string(record.asset_id),
    file_id: string(record.id),
    file_set_id: string(record.file_set_id),
    format_id: string(record.format_id),
    status: string(record.status),
  }));
}

// ------------------------------------------------------------------ update --

/**
 * The checked inputs of an update. `publishing` is set by `publishAsset`: the
 * position in its `files` of each file added, which a failure then reports,
 * and a failed add-to-collection reports no position, as `collection_id` is
 * not a list.
 */
type Update = ReturnType<typeof checkUpdateAsset> & { publishing?: number[] };

async function update(inputs: Update, result: WorkflowPartialResult): Promise<void> {
  const assetId = inputs.asset_id;
  type At = { index: number; list: string };

  /**
   * Whether the removal was made. A 404 is a warning: the thing is already
   * gone, which is what was asked for, so a half-finished update can be run
   * again. iconik answers the same 404 for an ID that belongs to another
   * asset, and leaves that asset alone (tested live 2026-12-09).
   */
  const removed = async (
    warning: string,
    step: WorkflowStep,
    client: Client,
    send: (forced: Forced) => Promise<unknown>,
    at: At,
  ): Promise<boolean> => {
    try {
      await call(result, step, client, send, at);
      return true;
    } catch (error) {
      if (!is404(error)) {
        throw error;
      }
      result.warnings.push(`${warning}, so there was nothing to remove`);
      return false;
    }
  };
  // iconik's spec marks every field of these bodies as required, but iconik
  // takes a partial one (tested live 2026-12-09): the body is sent as built
  const change = async (
    list: string,
    step: WorkflowStep,
    changes: Change[],
    patch: (id: string, options: Forced & { body: never }) => Promise<unknown>,
  ): Promise<void> => {
    for (const [index, { id, body }] of changes.entries()) {
      await call(result, step, filesClient, (forced) => patch(id, { body: exact(body), ...forced }), { index, list });
    }
  };

  await call(
    result,
    'read-the-asset',
    assetsClient,
    (forced) => getAsset(assetId, forced),
    undefined,
    // iconik answers 200 to changes of a deleted asset (tested live 2026-12-09)
    (body) => notAnObject(body) ?? ((body as IconikObject).status === 'DELETED' ? DELETED : undefined),
  );
  // only reads: everything before the first change leaves the asset as it was
  await checkExist(
    result,
    inputs.metadata,
    inputs.joined,
    inputs.publishing ? undefined : 'collections.add',
    inputs.added,
    inputs.publishing ? 'files' : 'files.add',
    inputs.publishing,
  );
  if (Object.keys(inputs.asset).length) {
    await call(result, 'change-the-asset', assetsClient, (forced) =>
      patchAsset(assetId, { body: exact(inputs.asset), ...forced }),
    );
  }
  await change('formats.change', 'change-the-format', inputs.formats, (id, o) => patchAssetFormat(assetId, id, o));
  await change('file_sets.change', 'change-the-file-set', inputs.fileSets, (id, o) => patchAssetFileSet(assetId, id, o));
  await change('files.change', 'change-the-file-record', inputs.files, (id, o) => patchAssetFile(assetId, id, o));

  if (inputs.added.length) {
    // every page is read, also after a match was seen
    const formats = await readList(result, 'read-the-formats', (o) => getAssetFormats(assetId, o), MAX_PAGE_SIZE);
    const original = formats.find(
      (format) => format.name === 'ORIGINAL' && format.status !== 'DELETED' && typeof format.id === 'string' && format.id,
    );
    if (original) {
      // an ID iconik answered is used exactly as answered, and only a string can be a version_id
      const id = (result.format_id = original.id as string);
      result.version_id = typeof original.version_id === 'string' && original.version_id ? original.version_id : id;
    } else {
      await createFormat(assetId, result);
    }
    await addFiles(assetId, result, inputs.added, inputs.publishing ? 'files' : 'files.add', inputs.publishing);
  }

  for (const [index, id] of inputs.filesRemoved.entries()) {
    await removed(
      `file record ${id} is not on the asset`,
      'remove-the-file-record',
      filesClient,
      (forced) => deleteAssetFile(assetId, id, forced),
      { index, list: 'files.remove' },
    );
  }
  for (const [index, id] of inputs.fileSetsRemoved.entries()) {
    const at = { index, list: 'file_sets.remove' };
    const gone = await removed(
      `file set ${id} is not on the asset`,
      'remove-the-file-set',
      filesClient,
      (forced) =>
        deleteAssetFileSet(assetId, id, {
          // without flags iconik only marks the file set DELETED, and the purge below deletes its media
          ...(inputs.delete_source ? {} : { query: exact({ keep_source: true, immediately: true }) }),
          ...forced,
        }),
      at,
    );
    // nothing was deleted on a 404, so there is nothing to purge
    if (gone && inputs.delete_source) {
      await call(result, 'purge-the-file-set', filesClient, (forced) => deleteAssetFileSetPurge(assetId, id, forced), at);
    }
  }

  await writeMetadata(assetId, result, inputs.metadata);

  for (const [index, id] of inputs.joined.entries()) {
    await call(
      result,
      'add-to-collection',
      assetsClient,
      (forced) => postCollectionContents(id, { body: exact({ object_id: assetId, object_type: 'assets' }), ...forced }),
      inputs.publishing ? undefined : { index, list: 'collections.add' },
    );
  }
  for (const [index, id] of inputs.left.entries()) {
    await removed(
      `the asset is not in collection ${id}`,
      'remove-from-collection',
      assetsClient,
      (forced) => deleteCollectionContentsObject(id, 'assets', assetId, forced),
      { index, list: 'collections.remove' },
    );
  }
}

/**
 * Change an existing asset and any of its parts in one call: its title and
 * external ID, its metadata, the collections it is in, its formats, its file
 * sets and its file records.
 *
 * Only what is given is touched: every change is a partial PATCH holding only
 * the fields given. Every ID given is sent in lower case; an ID iconik answers
 * is used exactly as answered. A call that gives nothing to change is refused.
 *
 * The steps run in this order, whatever order the inputs are written in, each
 * once per entry and only when it has something to do: read-the-asset,
 * check-the-view-exists (when metadata has values),
 * check-the-collection-exists (per `collections.add` entry),
 * check-the-storage-exists (once per storage of `files.add`),
 * change-the-asset, change-the-format, change-the-file-set,
 * change-the-file-record, read-the-formats (and create-the-format when the
 * asset has no ORIGINAL format that is not deleted), create-the-file-set and
 * create-the-file-record for each added file, remove-the-file-record,
 * remove-the-file-set, write-the-metadata, add-to-collection,
 * remove-from-collection.
 *
 * WARNING: `delete_source: true` deletes the media of every file set in
 * `file_sets.remove`: each is deleted and then purged (purge-the-file-set).
 * By default the media is kept. `files.remove` never deletes media.
 *
 * Not a failure, but a line in `warnings`: a file record, a file set or a
 * collection to remove that iconik answers 404 for. That call is not in
 * `steps_completed`, and with `delete_source: true` that file set is not
 * purged. iconik answers the same 404 for one that is already gone and for
 * one that belongs to another asset, which it leaves untouched.
 *
 * Throws `InputError` for a bad input, before any call, and `WorkflowError`
 * at the first step that fails. Nothing is undone and nothing is retried:
 * the error's `result.steps_completed` lists every call that succeeded,
 * `fileList` names the list the failed step was working through and
 * `fileIndex` the position in it. An asset that does not exist fails
 * read-the-asset with status 404. A deleted asset fails it with the kind
 * 'asset-is-deleted', no status and the detail `the asset is deleted`, and
 * nothing is changed: iconik itself would accept the changes. The asset is
 * checked once. A view, a collection to add or a storage of an added file
 * that does not exist fails its check, right after read-the-asset and before
 * the first change. Only the status of the answer counts: a deleted
 * collection or an inactive storage passes, and `collections.remove` is not
 * checked.
 *
 * A failed update can be run again, with one caveat: entries of `files.add`
 * that were completed would be added a second time, so take those out first
 * (`result.file_ids` has one ID per completed entry). The error's
 * `safeToRunAgain` is false exactly when that caveat applies.
 */
export async function updateAsset(inputs: UpdateAssetInputs, options?: WorkflowOptions): Promise<UpdateAssetResult> {
  const checked = checkUpdateAsset(inputs);
  mustBeConfigured();
  const result = watched(newResult(checked.asset_id), options);
  await runUpdate(checked, result);
  return result as UpdateAssetResult;
}

/** `update`, with whether a failure is safe to run again and the end of its message. */
async function runUpdate(checked: Update, result: WorkflowPartialResult): Promise<void> {
  try {
    await update(checked, result);
  } catch (error) {
    if (error instanceof WorkflowError) {
      // the same call would make again every file set made for files.add, and
      // one whose create was not plainly refused may have been made. A format
      // is no such thing: the next run finds it
      error.safeToRunAgain = !(
        result.file_set_ids.length ||
        (error.step === 'create-the-file-set' && error.kind !== 'iconik-refused')
      );
      error.message += error.step.startsWith('check-the-')
        ? NOTHING_DONE
        : `; the update of asset ${checked.asset_id} stopped there and nothing was undone`;
    }
    throw error;
  }
}

// ----------------------------------------------------------------- publish --

/**
 * Create the asset when it does not exist yet, update it when it does. It
 * takes what `createAsset` takes, plus `asset_id`, and can be run again with
 * the same inputs without making a second asset or registering a file twice.
 *
 * Which asset, if any, is updated:
 *
 * 1. `asset_id` is given: that asset. The files are still looked up first. A
 *    file that has a file record on another asset and none on this one fails
 *    find-the-file-records with the kind 'files-on-another-asset', the other
 *    asset IDs in `assetIds` and the detail `the files are already on another
 *    asset: <those IDs, sorted>`, and nothing is changed. Two assets must not point at the same media: iconik's purge of
 *    one deletes the media under the other.
 * 2. Otherwise each file is looked up by storage and path, exactly as
 *    `findAsset` does it. No file record anywhere: a new asset is made, as
 *    `createAsset` makes it. File records on one asset: that asset is updated.
 *    File records on more than one asset: find-the-file-records fails with
 *    the kind 'files-on-several-assets', the asset IDs in `assetIds` and the
 *    detail `the files are on more than one asset: <those IDs, sorted>`, and
 *    nothing is changed.
 * 3. No `asset_id` and no files: a new asset is made. An asset cannot be
 *    recognised without files or an `asset_id`, so calling this twice that
 *    way makes two assets.
 *
 * On an update, `title` and `external_id` replace the asset's, metadata is
 * merged by field, the asset is added to `collection_id` (and never taken out
 * of another), and only the files that have no file record on the asset yet
 * are added; the others are left exactly as they are, size and status
 * included. When there is nothing to change, only read-the-asset runs, and
 * that is a success. The checks of `createAsset` or `updateAsset` are made by
 * whichever of the two runs, after the lookups; on an update only the storages
 * of the files that will be added are checked.
 *
 * Either way the result's `file_set_ids` and `file_ids` have one entry per
 * file, in the order of `files` (see `PublishAssetResult`). `clean_up_on_failure` works only while a new asset is
 * being made: an update never cleans up or deletes anything.
 *
 * Throws `InputError` for a bad input, before any call, with the messages of
 * `createAsset`. Throws `WorkflowError` at the first step that fails; name it
 * `WorkflowError<PublishAssetPartialResult>` to read `result.action`.
 * `fileIndex` is always a position in `files` and `fileList` is 'files', also
 * when the step was adding a file to an existing asset. A failed publish can
 * be run again when `safeToRunAgain` is true. On an update that is always,
 * except when a file set was left without its file record: the next run
 * cannot find that file and makes its file set again. An asset that is deleted but not purged still
 * owns its file records, so its files find it, and the update fails at
 * read-the-asset with `the asset is deleted`: purge it or restore it, then
 * publish again.
 *
 * Not done: nothing is ever removed, and no media is touched. The path match
 * is exact (letter case and slash style), as in `findAsset`. Two publishes of
 * a new file running at the same time can both find nothing and both make an
 * asset.
 */
export async function publishAsset(inputs: PublishAssetInputs, options?: WorkflowOptions): Promise<PublishAssetResult> {
  const checked = checkCreateAsset(inputs, true);
  mustBeConfigured();
  const given = checked.asset_id;
  const result: PublishAssetPartialResult = watched({ ...newResult(given ?? null), action: null }, options);

  // per file: the file records at its path that name an asset
  const matches: FindAssetMatch[][] = [];
  for (const [index, file] of checked.files.entries()) {
    try {
      const found = await findRecords(result, file.storage_id, file.directory, file.name, MAX_PAGE_SIZE, { index, path: file.path });
      // only an ID an update can take counts
      matches.push(found.filter(({ asset_id }) => asset_id && UUID.test(asset_id)));
    } catch (error) {
      if (error instanceof WorkflowError) {
        error.message += NOTHING_DONE;
      }
      throw error;
    }
  }
  // an update sends IDs in lower case
  const owners = matches.map((records) => new Set(records.map(({ asset_id }) => asset_id!.toLowerCase())));
  const all = (sets: Array<Set<string>>): string[] => [...new Set(sets.flatMap((set) => [...set]))].sort(byCodePoint);
  const stop = (kind: WorkflowKind, text: string, assetIds: string[]): never => {
    const detail = text + assetIds.join(', ');
    throw new WorkflowError(`find-the-file-records failed: ${detail}${NOTHING_DONE}`, {
      step: 'find-the-file-records',
      kind,
      status: null,
      detail,
      fileIndex: null,
      assetIds,
      result,
    });
  };
  // a file must not be registered on a second asset: iconik's purge of one
  // asset deletes the media under the other. A file that is on the asset
  // given as well is already there, and is left alone
  const found = given ? all(owners.filter((on) => on.size && !on.has(given))) : all(owners);
  if (given && found.length) {
    stop('files-on-another-asset', 'the files are already on another asset: ', found);
  }
  if (found.length > 1) {
    stop('files-on-several-assets', 'the files are on more than one asset: ', found);
  }
  const target = given ?? found[0];

  if (!target) {
    result.action = 'created';
    await runCreate(checked, result);
    return result as PublishAssetResult;
  }
  result.action = 'updated';
  result.asset_id = target;
  // per file: its first file record on the asset, in iconik's order
  const mine = matches.map((records) => records.find(({ asset_id }) => asset_id!.toLowerCase() === target));
  const missing = mine.flatMap((on, index) => (on ? [] : [index]));
  /**
   * One ID per file, in the order of `files`: the one already on the asset
   * (an empty string when iconik answered the record without it), or the next
   * new one. Stops at the first file that has neither.
   */
  const linedUp = (key: 'file_id' | 'file_set_id', made: string[]): string[] => {
    const fresh = [...made];
    const out: string[] = [];
    for (const on of mine) {
      if (!on && !fresh.length) {
        break;
      }
      out.push(on ? (on[key] ?? '') : fresh.shift()!);
    }
    return out;
  };
  const { title, external_id, collection_id } = checked;
  try {
    // with nothing to change this only reads the asset, so one that is missing or deleted still fails
    await runUpdate(
      {
        asset_id: target,
        asset: { ...(title ? { title } : {}), ...(external_id ? { external_id } : {}) },
        metadata: checked.metadata,
        joined: collection_id ? [collection_id] : [],
        left: [],
        formats: [],
        fileSets: [],
        fileSetsRemoved: [],
        added: missing.map((index) => checked.files[index]!),
        files: [],
        filesRemoved: [],
        delete_source: false,
        publishing: missing,
      },
      result,
    );
  } catch (error) {
    if (error instanceof WorkflowError) {
      // unlike updateAsset, the next run finds every file whose file record
      // was made and does not add it again. Only a file set without its file
      // record is made a second time: the lookup searches file records
      error.safeToRunAgain = !(
        result.file_set_ids.length > result.file_ids.length ||
        ((error.step === 'create-the-file-set' || error.step === 'create-the-file-record') && error.kind !== 'iconik-refused')
      );
    }
    throw error;
  } finally {
    // both lists stop at the file that failed; only its own file set, when
    // that was made, comes after the last file record
    const half = result.file_set_ids.length > result.file_ids.length ? 1 : 0;
    result.file_ids = linedUp('file_id', result.file_ids);
    result.file_set_ids = linedUp('file_set_id', result.file_set_ids).slice(0, result.file_ids.length + half);
    // no file was added: the format of the first file found on the asset
    result.format_id ??= mine.find((on) => on)?.format_id ?? null;
  }
  return result as PublishAssetResult;
}
