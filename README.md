# tsonik

A complete, generated TypeScript SDK for the [iconik](https://app.iconik.io) media management API.

- **15 services**, one subpath each: `tsonik/acls`, `tsonik/assets`, `tsonik/auth`, `tsonik/automations`, `tsonik/files`, `tsonik/jobs`, `tsonik/metadata`, `tsonik/ml`, `tsonik/notifications`, `tsonik/search`, `tsonik/settings`, `tsonik/stats`, `tsonik/transcode`, `tsonik/users`, `tsonik/users-notifications`
- **Every operation in every service** (1109 endpoints) — generated from iconik's published OpenAPI specs with [@hey-api/openapi-ts](https://github.com/hey-api/openapi-ts). One fully typed function per operation, request and response types included, fetch-based client, ESM.
- Runs in Node ≥ 18 and modern browsers (anything with global `fetch`).

## Install

```sh
npm install tsonik
```

## Usage

Set your `App-ID` / `Auth-Token` credentials **once**; every call is then authenticated (operations that iconik's specs mark as unauthenticated — login/SAML flows — send no auth headers):

```ts
import { configure } from 'tsonik';
import { getAssets, getAssetsByAssetId } from 'tsonik/assets';

configure({
  appId: process.env.ICONIK_APP_ID!,
  authToken: process.env.ICONIK_AUTH_TOKEN!,
});

const { data, error } = await getAssets({ query: { per_page: 10 } });
const asset = await getAssetsByAssetId({ path: { asset_id: 'some-asset-uuid' } });
```

Every operation returns `{ data, error, request, response }`; pass `throwOnError: true` to get `data` directly and have non-2xx responses throw instead.

`configure()` talks to `https://app.iconik.io` unless you pass `baseUrl`. Pass it when your iconik domain is on another host, whether that is another hosted region or your own installation:

```ts
configure({ appId, authToken, baseUrl: 'https://iconik.example.com' });
```

`baseUrl` is the origin only, without `/API`: tsonik adds `/API/<service>` itself. A trailing `/`, `/API` or `/API/` is dropped for you. If every call answers a bare 404, the host or the path in `baseUrl` is the first thing to check.

tsonik is an ES module package with no CommonJS build. Use `import`, or `await import('tsonik')` from CommonJS. For TypeScript to find the types of the subpaths (`tsonik/assets`, `tsonik/workflows`), set `moduleResolution` to `node16`, `nodenext` or `bundler`. The older `node` (`node10`) setting does not read the package's `exports` and cannot resolve them.

### Friendly client

The root module also exports a human-named alias for every operation — the same names the `iconik` CLI uses (`tsonik/friendly` if you'd rather import them on their own). Path parameters are positional; anything an alias pins (e.g. `object_type` on the shared metadata endpoints) is baked in:

```ts
import { configure, putAssetMetadata, getAssetFiles } from 'tsonik';

configure({ appId, authToken });

await putAssetMetadata(assetId, viewId, { body: { metadata_values: { title: { field_values: [{ value: 'New title' }] } } } });
const { data } = await getAssetFiles(assetId, { query: { per_page: 10 } });
```

### Workflows

A workflow is one call for a task that takes several iconik calls. There are six: `createAsset`, `updateAsset` and `purgeAsset` make, change and remove an asset, `publishAsset` makes the asset or updates it, and `readAsset` and `findAsset` only read. Call `configure()` first, as for every other call. A workflow called before `configure()` throws a plain `Error` (not an `InputError` or a `WorkflowError`) whose message says to call `configure()`. No call is made.

Everything is exported from `tsonik/workflows`. The root module `tsonik` exports only part of it.

| Exported from | Names |
|---|---|
| `tsonik` and `tsonik/workflows` | `createAsset`, `purgeAsset`, `readAsset`, `findAsset`, `updateAsset`, `publishAsset`, `InputError`, `WorkflowError`, and the types `CreateAssetInputs`, `CreateAssetResult`, `PurgeAssetInputs`, `PurgeAssetResult`, `ReadAssetInputs`, `ReadAssetResult`, `ReadAssetPartialResult`, `FindAssetInputs`, `FindAssetResult`, `UpdateAssetInputs`, `UpdateAssetResult`, `PublishAssetInputs`, `PublishAssetResult`, `PublishAssetPartialResult`, `WorkflowPartialResult`, `WorkflowStep`, `WorkflowKind`, `WorkflowOptions` |
| `tsonik/workflows` only | `STEPS`, `confirmation` (how long a purge waits between two looks at the file records), and the types `CreateAssetFile`, `FileStatus`, `MetadataValue`, `IconikObject`, `ReadAssetFormat`, `ReadAssetFileSet`, `FindAssetMatch`, `UpdateAssetFormatChange`, `UpdateAssetFileSetChange`, `UpdateAssetFileChange` |

A workflow sets `throwOnError` and `responseStyle` itself on each of its requests, so it behaves the same whatever those are set to on the service clients.

```ts
import { configure } from 'tsonik';
import { createAsset, purgeAsset, InputError, WorkflowError } from 'tsonik/workflows';

configure({ appId, authToken });

const made = await createAsset({
  title: 'Interview',
  collection_id: collectionId,
  files: [{ storage_id: storageId, path: 'media/2026/interview.mov', size: 1048576 }],
  metadata: { view_id: viewId, values: { Reporter: 'Ada', Keywords: ['news', 'sport'] } },
});
console.log(made.asset_id, made.file_ids, made.warnings);

await purgeAsset({ asset_id: made.asset_id });
```

Input and result names are snake_case, the way iconik spells them. IDs are UUID strings in upper or lower case. They are sent to iconik in lower case, and the result and the warnings give them in lower case too.

#### createAsset

First it reads what you named by ID, so that a wrong ID fails before anything is made (see the checks below). Then it makes the asset. Then, when files are given, it makes one format named ORIGINAL, and one file set and one file record per file, in the order given. Then, when metadata values are given, it writes them. The calls run one after another.

| Input | Type | What it is |
|---|---|---|
| `title` | string, required | The asset's title, sent exactly as given. Must not be empty or only whitespace. |
| `external_id` | string | An ID from another system, stored on the asset. |
| `collection_id` | UUID string | Put the asset in this collection. |
| `files` | list | The asset's files. See below. |
| `metadata` | object | `view_id` (UUID string, required) and `values`. See below. |
| `clean_up_on_failure` | boolean, default `false` | After a failed step, remove the half-made asset the way `purgeAsset` does by default, so no media is deleted. |

For an optional input, `null` or `undefined` is the same as leaving it out. So is an empty string for `external_id` and `collection_id`, and an empty list for `files`.

Each file has:

| Field | Type | What it is |
|---|---|---|
| `storage_id` | UUID string, required | The storage the file is on. |
| `path` | string, required | Directory plus file name on that storage. See the path rule. |
| `size` | whole number, default `0` | File size in bytes, from 0 to 9007199254740991 (`Number.MAX_SAFE_INTEGER`). A larger one is refused: `files[0].size must not be more than 9007199254740991`. |
| `status` | default `'CLOSED'` | One of `OPEN`, `GROWING`, `AWAITED`, `CLOSED`, `FAILED`, `ARCHIVED`, `MISSING`, `REDISCOVERED`, `DELETED`, in upper case. An empty string is the same as leaving it out. `CLOSED` means the file is complete on the storage. `AWAITED` means it will arrive later. |

**The path rule.** iconik stores a file as a directory and a file name, and matches both exactly. The path is split like this:

1. Every leading `/` and `\` is dropped. iconik refuses a directory that starts with `/`.
2. If what remains has a `/`, it is cut at the last `/`. A `\` is then an ordinary character.
3. Otherwise, if it has a `\`, it is cut at the last `\`. This is for Windows gateway storages, which store backslash paths.
4. Otherwise the whole thing is the file name and the file is at the storage root.

The directory is sent as given: no slash conversion, no case change, no tidying of `//` or `..`. Only the `/` and `\` the directory ends in are dropped, every one and of either kind (`D//two//f.mov` gives `D//two`, `D/odd\/f.mov` gives `D/odd`), because iconik drops them when it stores the directory and then does not find it with them.

| `path` | Directory | File name |
|---|---|---|
| `media/2026/interview.mov` | `media/2026` | `interview.mov` |
| `/media/2026/interview.mov` | `media/2026` | `interview.mov` |
| `interview.mov` | (storage root) | `interview.mov` |
| `D:\Media\Raw Footage\Interview 01.MOV` | `D:\Media\Raw Footage` | `Interview 01.MOV` |
| `\\server\share\x.mov` | `server\share` | `x.mov` |
| `media/take\1.mov` | `media` | `take\1.mov` |

A path with a control character, or with no file name (for example one that ends in a separator), is refused.

**Metadata values.** `values` maps a field name to one value or a list of values. A value is a string, a finite number or a boolean (`Infinity` and `NaN` are refused). An empty list clears the field. Field names are case-sensitive. When `values` is missing or empty, nothing is written. iconik does not save a field that the view does not have, and does not say so: the workflow notices and lists each such field in `warnings`.

The result:

| Field | What it holds |
|---|---|
| `asset_id` | The new asset. |
| `format_id` | The ORIGINAL format. `null` when no files were given. |
| `version_id` | The asset version the files belong to. `null` when no files were given. |
| `file_set_ids` | One file set per file, in input order. Empty when no files were given. |
| `file_ids` | One file record per file, in input order. Empty when no files were given. |
| `warnings` | Metadata fields that were not saved, sorted by field name. Empty when all went well. |
| `metadata_not_saved` | The names of the metadata fields iconik did not save, sorted. Empty when all were saved. Each also has a line in `warnings`. |
| `steps_completed` | The steps that succeeded, in the order they ran. The two file steps appear once per file. |

**The checks.** Before the asset is made, three reads check what you named by ID:

| Step | Runs | Cost |
|---|---|---|
| `check-the-view-exists` | when `metadata` has values | one GET |
| `check-the-collection-exists` | when `collection_id` is given | one GET |
| `check-the-storage-exists` | once per distinct storage the files name, in order of first appearance | one GET per storage |

- One that does not exist fails its check with `status` 404 before anything is made. Tested 2026-12-10 in the NSA DEMO domain: each of the three reads answers 200 for an ID that exists and 404 for a well-formed one that does not.
- Nothing was made when a check fails, whatever its `kind`: no clean up is started, also with `clean_up_on_failure: true`, `cleanedUp` is `false`, `safeToRunAgain` is `true`, and the `message` ends with `nothing was made or changed`.
- For a storage, `fileIndex` is the first file that names it, `fileList` is `'files'` and `filePath` is that file's path. For the view and the collection they are unset.
- You need permission to read views, collections and storages, which version 2.6.0 did not need: without it the check is answered 403 and nothing is made.
- Not detected: a check only proves that iconik answers 2xx for the ID, and the body is not read. So a collection whose status is `DELETED`, a storage that is not active and a view that does not have the fields given all pass. A thing deleted between its check and its use still fails the later step.

The steps are `check-the-view-exists`, `check-the-collection-exists`, `check-the-storage-exists`, `create-the-asset`, `create-the-format`, `create-the-file-set`, `create-the-file-record`, `write-the-metadata` and, for a clean up, `remove-the-file-sets`, `confirm-the-file-sets-are-gone` (once per call), `delete-the-asset` and `purge-the-asset`.

#### purgeAsset

`purgeAsset({ asset_id })` removes an asset and its records from iconik and **keeps its media on storage**.

Why it is more than a delete and a purge: iconik's purge deletes the real media of every file record the asset has, within about 30 seconds. That includes media a file record was only registered against (tested live 2026-12-09). So the workflow takes four steps:

1. `remove-the-file-sets`: remove the asset's file sets and file records with the bytes kept.
2. `confirm-the-file-sets-are-gone`: ask iconik until it lists no file set and no file. It asks at most 30 times, `confirmation.waitMs` (2000 ms, exported from `tsonik/workflows`) apart, so for about one minute.
3. `delete-the-asset`.
4. `purge-the-asset`. iconik removes the asset's parts over the few seconds after this.

If step 1 or 2 fails, the asset is neither deleted nor purged, so the media is not at risk. File records that are still listed after the last time throw a `WorkflowError` with `step` `confirm-the-file-sets-are-gone`, `kind` `'file-records-still-listed'`, no `status` (changed since 2.6.0, which reported 200) and the detail `the file records are still listed, so the asset was not purged and its media is untouched`. The media is then untouched, but the file records were already removed for good, so the asset stays in iconik with no file records. Calling `purgeAsset` again finishes the purge.

Known limits: a file record added to the asset between the last empty listing and the purge (for example by a storage scan) would have its media deleted. Whether iconik's file listing covers older versions of the asset was not verified.

**WARNING: `delete_source: true` deletes the media.** Steps 1 and 2 are skipped, and iconik's purge deletes the real media of every file record the asset has from storage.

Anything but a boolean for `delete_source` is refused with `delete_source must be a boolean`.

- An asset that is **already deleted** is still purged. iconik answers 400 to the second delete, and the workflow carries on to the purge. `delete-the-asset` is then not in `steps_completed`.
- With `delete_source: true`, an asset that **does not exist**, or is already purged, throws a `WorkflowError` with `step` `delete-the-asset` and `status` 404. Tested live 2026-12-09: for an asset that has no file sets, for one that is already deleted and for one that does not exist, `remove-the-file-sets` answers 2xx and iconik lists no file set and no file. So an asset with no file sets is purged like any other, a purge that was interrupted is finished by running it again, and an asset that does not exist throws a `WorkflowError` with `step` `delete-the-asset` and `status` 404 by default too, with steps 1 and 2 in `steps_completed`.

The result has `asset_id` and `steps_completed`.

#### readAsset

`readAsset({ asset_id, metadata_view_id?, include?, page_size? })` reads all of an asset back in one call: the asset, its formats with their file sets and files, the storages those are on, and its metadata. Every call is a GET, so nothing in iconik is changed.

```ts
import { readAsset } from 'tsonik/workflows';

const read = await readAsset({ asset_id: assetId, include: ['proxies'] });
console.log(read.asset.title, read.collection_ids);
for (const format of read.formats) {
  for (const fileSet of format.file_sets) {
    for (const file of fileSet.files) {
      console.log(format.name, file.directory_path, file.name, read.storages[file.storage_id as string]?.name);
    }
  }
}
```

| Input | What it does |
|---|---|
| `asset_id` | The asset to read (a UUID). |
| `metadata_view_id` | Read the metadata through this view: the fields of the view, each as `{ date_created, field_values }`. Left out: every value stored on the asset, each as `{ name, type, values }`. |
| `include` | Extras to read as well: `'proxies'`, `'keyframes'`, each at most once. |
| `page_size` | How many objects to ask iconik for in one call, 1 to 100. Default 100. Every list is read to its end whatever the size. A list ends only when iconik answers an empty page, so each list costs one call more than it has pages with objects: an empty list takes 1 call, a list of 3 objects takes 2. |

| Result field | What it holds |
|---|---|
| `asset` | The asset, as iconik answered it. |
| `collection_ids` | A copy of the asset's `in_collections`: the IDs of its collections. The items are passed through unchecked, so they are typed `unknown`. |
| `formats` | Every format. Each has a `file_sets` list, and each file set a `files` list. |
| `unattached_file_sets`, `unattached_files` | File sets whose format, and files whose file set, was not among what was read. Each adds a warning. |
| `storages` | Storage ID to the storage, for every storage that a file set or file names and that exists. |
| `metadata` | Field name to what iconik holds for it. `{}` when the asset has no metadata. |
| `proxies`, `keyframes` | The lists asked for with `include`, otherwise `null`. They carry signed download URLs: do not log them. |
| `warnings` | Things that did not fail the read: unattached objects, `storage <id> does not exist`, and a view read that was answered 404. |
| `steps_completed` | The step of every call that succeeded, in order: a list step once per page (the empty last page included), `read-the-storages` once per storage that exists. |

Every object is what iconik answered, with every field it sent, also fields the generated types do not know. That is why they are typed as plain objects (`IconikObject`). The only fields added are `file_sets` and `files`. Lists are in the order iconik answered, with nothing removed. IDs are compared exactly, letter case included.

The steps are `read-the-asset`, `read-the-formats`, `read-the-file-sets`, `read-the-files`, `read-the-storages`, `read-the-metadata` or `read-the-metadata-by-view`, `read-the-proxies` and `read-the-keyframes`.

- A **deleted asset** is returned like any other, with `asset.status` `'DELETED'`. Its parts are still listed until it is purged.
- An asset that **does not exist** throws a `WorkflowError` with `step` `read-the-asset` and `status` 404. A well-shaped ID that is not a version 1 UUID gets 400 from iconik instead.
- With `metadata_view_id`, iconik answers the same 404 for an asset with no metadata and for a view that does not exist. `metadata` is then `{}` and a warning says so.

#### findAsset

`findAsset({ storage_id, path, page_size? })` finds the file records at one path on a storage, which answers "does this file already have an asset". This is the check to make before `createAsset`, which never looks.

```ts
import { createAsset, findAsset } from 'tsonik/workflows';

const file = { storage_id: storageId, path: 'media/2026/interview.mov' };
const found = await findAsset(file);
if (found.matches.length === 0) {
  await createAsset({ title: 'Interview', files: [file] });
} else {
  console.log('already has an asset:', found.matches.map((match) => match.asset_id));
}
```

The path is split into a directory and a file name exactly as `createAsset` splits a file's path, and the same paths are refused. `page_size` is 1 to 100, default 100. The result has `matches` and `steps_completed`. Each match has `asset_id`, `file_id`, `file_set_id`, `format_id` and `status`: the file record's value when that is a non-empty string, in the letter case iconik gave it, otherwise `null`. No file record at the path is not an error: `matches` is then empty. A storage that does not exist throws a `WorkflowError` with `status` 404.

#### updateAsset

`updateAsset({ asset_id, title?, external_id?, metadata?, collections?, formats?, file_sets?, files?, delete_source? })` changes an existing asset and any of its parts. Only what you give is touched: each change is a partial PATCH holding only the fields you gave. Only `asset_id` is required, and at least one thing to change must be given. Every ID you give is sent in lower case; an ID iconik answers is used exactly as answered.

What is the same as leaving something out:

- `null` or `undefined`, for every input but `asset_id`, and for every field of an entry but its `id`. A key set to `undefined` and a missing key are the same.
- `''` for `title` and `external_id`, and for the `name`, `base_dir`, `status` and `path` of an entry.
- `{}` for `collections`, `formats`, `file_sets` and `files`.
- `[]` for an `add`, `change` or `remove` list.
- `metadata` whose `values` is missing, `null` or `{}`: nothing is written, and it does not count as something to change.

Nothing else is. `metadata` must always have a valid `view_id`, so `metadata: {}` throws an `InputError` (`metadata.view_id is required`). A `size` of `0` is a value and is sent. `delete_source` must be a boolean, `null` or `undefined`. A string made only of spaces is a value too: it is sent as given, except for `title`, which is refused.

```ts
import { updateAsset } from 'tsonik/workflows';

const done = await updateAsset({
  asset_id: assetId,
  title: 'Interview, final cut',
  metadata: { view_id: viewId, values: { Reporter: 'Ada', Notes: [] } }, // [] clears Notes
  collections: { add: [newCollectionId], remove: [oldCollectionId] },
  formats: { change: [{ id: formatId, name: 'MASTER' }] },
  file_sets: { change: [{ id: fileSetId, base_dir: 'media/2027' }], remove: [oldFileSetId] },
  files: {
    add: [{ storage_id: storageId, path: 'media/2027/b-roll.mov', size: 2048 }],
    change: [{ id: fileId, status: 'CLOSED', path: 'media/2027/interview.mov' }],
    remove: [staleFileId],
  },
});
console.log(done.file_ids, done.warnings, done.steps_completed);
```

| Input | What it is |
|---|---|
| `asset_id` | The asset to change (a UUID). |
| `title` | A new title. Not only whitespace. `''` is the same as leaving it out. |
| `external_id` | A new ID from another system, sent as given. `''` is the same as leaving it out, so it cannot be emptied here. |
| `metadata` | `{ view_id, values }`, as `createAsset` takes it. `view_id` is required, also when there are no values. iconik merges by field: a field you give is replaced, the others keep their values. A field given as `[]` is cleared. A field the view does not have is not saved and gets a line in `warnings`. |
| `collections` | `{ add: [collection IDs], remove: [collection IDs] }`. Adding to a collection the asset is already in is harmless. Removing from one it is not in is a warning, not a failure, and so is a collection ID that does not exist: it only gives that warning. |
| `formats` | `{ change: [{ id, name }] }`. Only the name can be changed. Formats cannot be removed here. |
| `file_sets` | `{ change: [{ id, name, base_dir }], remove: [file set IDs] }`. A removed file set goes with its file records, and its media is kept. One that is not on the asset is a warning, not a failure. |
| `files` | `{ add: [...], change: [...], remove: [file record IDs] }`. See below. |
| `delete_source` | **WARNING: `delete_source: true` deletes the media** of every file set in `file_sets.remove`: each is deleted and then purged, and iconik deletes its media within about 10 seconds. A file set that is not on the asset is not purged. Default `false`: the media is kept. It affects nothing else. Anything but a boolean is refused with `delete_source must be a boolean`. |

**`files`.**

- `add`: the objects `createAsset` takes in `files`, checked the same way and named `files.add[i]` in a refusal. Each gets one new file set and one new file record, made as `createAsset` makes them, under the asset's format named `ORIGINAL`. That format is looked for first (the first one named exactly `ORIGINAL` that is not deleted) and made when there is none. Nothing else is looked up: a file that is already registered is registered again.
- `change`: `{ id, status, size, path }`. A `path` is split as `createAsset` splits it and sent as `directory_path`, `name` and `original_name`. Only the file record changes: its file set keeps its name and `base_dir` (use `file_sets.change`), and no bytes are moved.
- `remove`: removes the file record only. It never deletes the media, and the file set stays, also when it is left empty. To remove a file together with its file set, use `file_sets.remove`. A file record that is not on the asset is a warning, not a failure.

An entry of a `change` list needs its `id` and at least one other field. An ID may be in a list once, and not in both `change` and `remove` of the same part, or in both `add` and `remove` of `collections`. Two IDs that differ only in letter case are the same ID.

**The order is fixed**, whatever order you write the inputs in: `read-the-asset`, `check-the-view-exists` (when `metadata` has values), `check-the-collection-exists` (per entry of `collections.add`), `check-the-storage-exists` (once per distinct storage of `files.add`), `change-the-asset`, `change-the-format`, `change-the-file-set`, `change-the-file-record`, `read-the-formats` (and `create-the-format` when needed), `create-the-file-set` and `create-the-file-record` for each added file, `remove-the-file-record`, `remove-the-file-set` (each followed by `purge-the-file-set` with `delete_source: true`), `write-the-metadata`, `add-to-collection`, `remove-from-collection`. A step runs once per entry, and only when it has something to do.

**The result** (`UpdateAssetResult`) has the fields of a `createAsset` result. `asset_id` is the asset. `format_id` and `version_id` are those of the `ORIGINAL` format the added files were put under, found or made, and `null` when no files were added. `file_set_ids` and `file_ids` hold what was made for `files.add`, in order. `metadata_not_saved` names the metadata fields iconik did not save. `warnings` holds, in this order: `file record <id> is not on the asset, so there was nothing to remove`, `file set <id> is not on the asset, so there was nothing to remove`, metadata fields that were not saved, and `the asset is not in collection <id>, so there was nothing to remove`. `steps_completed` has one entry per call that succeeded; a removal that only gave a warning is not in it.

**When it fails.** It stops at the first step that fails and throws a `WorkflowError`. **Nothing is undone**, and `cleanedUp` is always `false`: `e.result.steps_completed` lists every call that was made. `e.fileList` names the list the failed step was working through, such as `'file_sets.remove'`, and `e.fileIndex` the position in it. Both are unset (`undefined` and `null`) for `read-the-asset`, `check-the-view-exists`, `change-the-asset`, `read-the-formats`, `create-the-format` and `write-the-metadata`.

- An asset that does not exist fails `read-the-asset` with status 404.
- A deleted asset fails `read-the-asset` with `kind` `'asset-is-deleted'`, no `status` and the detail `the asset is deleted`, and nothing is changed. iconik itself would have accepted the changes, which is why the asset is read first.
- A metadata view, a collection in `collections.add` or a storage in `files.add` that does not exist fails its check with status 404, right after the asset is read and before anything is changed. `e.fileList` and `e.fileIndex` name the entry: the position in `collections.add`, or in `files.add` the first file that names the storage (with `e.filePath`). `e.safeToRunAgain` is `true`. The checks cost one GET each and need permission to read views, collections and storages (403 without it). Only the status of the answer counts: a deleted collection or an inactive storage passes. The collections of `collections.remove` are not checked.
- A failed update can be run again, with one caveat. Entries of `files.add` that already succeeded would be added a second time: take out the first `e.result.file_ids.length` entries first. Everything else can be sent again: a removal that was already made gives a warning, and changes, metadata and collection adds are harmless to repeat. `e.safeToRunAgain` is `false` exactly when that caveat applies.

#### publishAsset

`publishAsset({ asset_id?, title?, external_id?, collection_id?, files?, metadata?, clean_up_on_failure? })` creates the asset when it does not exist yet and updates it when it does, so the same call can be run again. It takes what `createAsset` takes, plus `asset_id`.

```ts
import { publishAsset } from 'tsonik/workflows';

const done = await publishAsset({
  title: 'Interview',
  files: [{ storage_id: storageId, path: 'media/2026/interview.mov' }],
  metadata: { view_id: viewId, values: { Reporter: 'Ada' } },
});
console.log(done.action, done.asset_id); // 'created' the first time, 'updated' after that
```

Which asset is updated:

1. `asset_id` is given: that asset. The files are still looked up first. A file that has a file record on another asset and none on this one: `WorkflowError` at `find-the-file-records` with `kind` `'files-on-another-asset'`, no `status`, the other asset IDs in `assetIds` and the detail `the files are already on another asset: <those IDs, sorted>`, before anything is changed.
2. Otherwise each file is looked up by storage and path, exactly as `findAsset` does. No file record anywhere: a new asset is made, as `createAsset` makes it. File records on one asset: that asset is updated. File records on more than one asset: `WorkflowError` at `find-the-file-records` with `kind` `'files-on-several-assets'`, no `status`, the asset IDs in `assetIds` and the detail `the files are on more than one asset: <those IDs, sorted>`, before anything is changed.
3. No `asset_id` and no files: a new asset is made.

On an update, `title` and `external_id` replace the asset's, metadata is merged by field, the asset is added to `collection_id`, and only the files that have no file record on the asset yet are added. When there is nothing to change, the asset is only read, and that is a success. `title` is required unless `asset_id` is given; with `asset_id`, `''` is the same as leaving it out. An `asset_id` that is `null`, `undefined` or `''` is not given. The inputs are checked as `createAsset` checks them, `asset_id` first, and all of them before the first lookup.

The steps: `find-the-file-records` for each file, then those of `createAsset` (its checks first), or those of an update: `read-the-asset`, the checks (`check-the-view-exists`, `check-the-collection-exists`, `check-the-storage-exists` for the storages of the files that will be added), `change-the-asset`, `read-the-formats` (and `create-the-format` when needed), `create-the-file-set` and `create-the-file-record` for each missing file, `write-the-metadata`, `add-to-collection`. The checks are made once, by whichever of the two runs, and always after the lookups.

It returns a `PublishAssetResult`: the fields of a `createAsset` result and one more, `action`, which is `'created'` or `'updated'`. `steps_completed` starts with one `find-the-file-records` per lookup call.

**The IDs line up with `files`.** `file_set_ids` and `file_ids` have one entry per file, in the order of `files`, also after an update: the new ID of a file that was added, and for a file that was already on the asset the IDs of its first file record there, in the order the lookup read them. A record that carries no such ID gives an empty string, so the lists keep their length. `format_id` is then the format of the added files, or of the first file found on the asset when none was added. In a failed update the lists stop at the file that failed: `file_ids` stops before the first file that has no file record yet, and `file_set_ids` has one more entry when that file's file set was made.

**When it fails.** A failure is that of `createAsset` or `updateAsset`, with these differences. `fileIndex` is always a position in `files` and `fileList` is `'files'`, never `'files.add'`: at a failed lookup, at `check-the-storage-exists` (the first of the files to add that names the storage), and at `create-the-file-set` and `create-the-file-record`, also when the step was adding a file to an existing asset. They are unset for `check-the-collection-exists` and `add-to-collection`, because `collection_id` is not a list. `result.action` is `null` when the failure came while the files were looked up; name the type to read it: `(e as WorkflowError<PublishAssetPartialResult>).result.action`. `cleanedUp` can be `true` only when a new asset was being made. A failure at `find-the-file-records` or at a check ends its `message` with `nothing was made or changed`.

- A failed publish can be run again when `e.safeToRunAgain` is `true`. On an update that is always, also after files were added (the next run finds them and does not add them again), with one exception: a file set that was left, or may have been left, without its file record.
- When `e.result.file_set_ids` is longer than `file_ids`, the last file set has no file record. The lookup searches file records, so the next run makes a file set for that file again. `e.safeToRunAgain` is then `false`. Remove the empty one with `updateAsset` and `file_sets.remove` (the media is kept), or leave it.

#### Errors

A workflow throws, unlike the single operations, so that a failure cannot be missed. There are two kinds.

**`InputError`: a bad input.** The inputs are checked before any call, at run time, so plain JavaScript callers are covered too. Nothing was created. `input` names the input, for example `files[1].path`, `metadata.values.Reporter` or `files.change[0].size`, and `message` says what is wrong with it, for example `files[1].path "dir/" has no file name` or `collection_id "my-collection" is not a UUID`. Only the first problem is reported. A name that is not an input, such as a misspelled `sise`, is refused too. `updateAsset` called with nothing to change throws it with the message `nothing to update: give at least one of title, external_id, metadata, collections, formats, file_sets, files` and `asset_id` as its `input`.

**`WorkflowError`: a step failed.** The workflow stops at the first call that iconik does not answer with a 2xx status. Nothing is retried. A create step also fails when iconik answers 2xx without a usable `id` (missing, empty, or not a string): `kind` is then `'bad-answer'`, `status` the 2xx status and `detail` the text `the answer has no id`. A workflow is several calls, so the error says more than one status can: which step, why, what was made before it, and whether the same call can be made again.

| Field | What it holds |
|---|---|
| `step` | The name of the failed step, for example `create-the-file-record`. |
| `kind` | Why it failed, one of the eight values of the type `WorkflowKind`. `'iconik-refused'`: iconik answered with a status that is not a 2xx. `'no-answer'`: no answer arrived (network error, timeout); a create step may still have made its object. `'bad-answer'`: iconik answered 2xx with something that cannot be used. `'asset-is-deleted'`, `'files-on-several-assets'`, `'files-on-another-asset'`, `'file-records-still-listed'`: the workflow itself decided to stop. `'cancelled'`: you aborted the `signal`. |
| `status` | The HTTP status iconik answered, also when the answer was not JSON, such as a 502 page. `null` for `'no-answer'`, for the workflow's own stops and for `'cancelled'`. When the status arrived but the body could not be read, `status` is that status and `detail` is the error text. |
| `detail` | iconik's error body: decoded JSON, or text when it is not JSON (a gateway's 502 page), or `null` when it is empty. With no answer, or when cancelled, the error text. For `'bad-answer'` and a stop of the workflow's own, a fixed text. |
| `fileIndex` | The position, from 0, of the entry being processed in the list named by `fileList`. At `check-the-storage-exists`: the first file that names the storage. `null` when the failed step does not work through a list, and always for `purgeAsset`, `readAsset` and `findAsset`. |
| `fileList` | The list `fileIndex` counts in: `'files'` for `createAsset` and `publishAsset`, and for `updateAsset` one of `'formats.change'`, `'file_sets.change'`, `'files.change'`, `'files.add'`, `'files.remove'`, `'file_sets.remove'`, `'collections.add'`, `'collections.remove'`. `undefined` when `fileIndex` is `null`. |
| `filePath` | The `path` of that file, as you gave it, when `fileList` is `'files'` or `'files.add'`. Otherwise `null`. |
| `assetIds` | The asset IDs the detail names, in lower case and sorted, for `'files-on-several-assets'` and `'files-on-another-asset'`. Otherwise `[]`. |
| `result` | Everything made before the failure, with the same fields as a normal result. `asset_id` is `null` only when `create-the-asset` failed. For `readAsset`: what was read before the failure. For `findAsset`: `matches` is empty, also when earlier pages were read. |
| `cleanedUp` | `true` only when the half-made asset was deleted and purged. Always `false` for `purgeAsset`, `readAsset`, `findAsset` and `updateAsset`, and for `publishAsset` unless it was making a new asset. |
| `cleanUpStoppedAt` | The clean up step that failed, when a clean up started and did not finish. `purgeAsset` on `e.result.asset_id` finishes it, and keeps the media. Otherwise `null`. |
| `safeToRunAgain` | `true` when the same call can be made again without making anything twice. Always `true` for `purgeAsset`, `readAsset` and `findAsset`. `createAsset`: only when nothing was made (a check failed, or iconik refused `create-the-asset`), or it was cleaned up. `updateAsset`: `false` once a file set was made for `files.add`, or may have been (`create-the-file-set` failed with a kind other than `'iconik-refused'`). `publishAsset`: `true` while it was looking the files up; then as `createAsset` when it was making a new asset; on an update `false` only when a file set was left, or may have been left, without its file record (`result.file_set_ids` longer than `result.file_ids`, or `create-the-file-set` or `create-the-file-record` failed with a kind other than `'iconik-refused'`). |
| `cause` | The underlying error, when no answer arrived. When cancelled, the signal's `reason`. |
| `message` | All of the above in one line, for logs: `create-the-file-set failed for files[1] "media/b.wav": status 400, {"errors":["..."]}; asset 1b2c... was left in place`. A failure with no status leaves it out: `read-the-asset failed: the asset is deleted; ...`, and a cancelled step reads `<step> was cancelled: <the reason>`. The end says what became of the asset: `was left in place`, `was cleaned up (deleted and purged)`, `was deleted but not purged`, `no asset was made`, or `the asset may exist in iconik, but its ID is not known`. A failed check or lookup ends with `nothing was made or changed`. Any other failed step of an update ends with `the update of asset <id> stopped there and nothing was undone`. |

The field names are camelCase here; the contract and the other libraries spell them `file_index`, `file_list`, `file_path`, `asset_ids`, `cleaned_up`, `clean_up_stopped_at` and `safe_to_run_again`.

Whether running again can help: maybe after `'no-answer'` and after `'iconik-refused'` with 429 or a 5xx; not after any other `'iconik-refused'`, a `'bad-answer'` or one of the workflow's own stops, until the inputs, the permissions or the asset change.

**Cancelling.** Every workflow takes a second argument, `{ signal }` (the type `WorkflowOptions`), with an `AbortSignal`. It is not an input: it is not checked and not sent.

```ts
const stopper = new AbortController();
const running = createAsset({ title: 'Interview', files, clean_up_on_failure: true }, { signal: stopper.signal });
stopper.abort();
await running; // throws a WorkflowError whose kind is 'cancelled'
```

Aborting the signal fails the step that is running or waiting (a call, or the wait of a purge between two looks) with `kind` `'cancelled'`, `status` `null` and the signal's reason as text in `detail`; a signal that is already aborted fails the first step before it is sent. The partial result is kept, as for any failed step. With `clean_up_on_failure: true` the clean up still runs after the abort, without the signal, so it cannot be cancelled and has no time limit of its own; `cleanedUp`, `cleanUpStoppedAt` and `safeToRunAgain` say how it went. An abort that lands after the last answer arrived changes nothing: the workflow succeeded. A signal aborted by a time limit, which is one whose `reason` is a `TimeoutError` as `AbortSignal.timeout(ms)` gives, is a timeout and not a cancel: the step fails with `kind` `'no-answer'`, as a context deadline does in the Go library, and `cause` is that reason.

A read step also fails on a 2xx answer that is broken. `kind` is then `'bad-answer'`, `status` the 2xx status and `detail` one of these texts: `the answer is not an object`, `the answer has no list of objects`, `the answer's last object has no id`, `the answer repeats the page that ends with <id>`, `the answer has no pages count`. After a failed `readAsset`, the list that was being read is not in `result`, even if some of its pages were read: a list goes in only when its empty last page was read. So in a partial result an empty `formats`, `file_sets` or `files` does not mean there are none. `steps_completed` counts calls and does not say which lists are whole; `step` names the list that failed.

The type `WorkflowError` on its own has the `result` of `createAsset`, `purgeAsset` and `updateAsset` (`WorkflowPartialResult`), as in version 1. For a failed read, find or publish, name the result: `WorkflowError<ReadAssetPartialResult>`, `WorkflowError<FindAssetResult>` or `WorkflowError<PublishAssetPartialResult>`, for example `(e as WorkflowError<ReadAssetPartialResult>).result.formats`.

By default everything made before the failure is left in place, so you can inspect it or finish the job by hand. With `clean_up_on_failure: true` the workflow removes the half-made asset itself, with the four steps of `purgeAsset`, so the clean up never deletes media. When it fails at `remove-the-file-sets` or `confirm-the-file-sets-are-gone`, the asset is left in place, neither deleted nor purged. If that clean up fails too, the first failure is still the one thrown, `cleanedUp` is `false`, `cleanUpStoppedAt` names the step it stopped at, and `result.warnings` ends with one of three lines: `clean up failed at <step> with status <n>` when iconik answered, `clean up failed at <step> with no answer from iconik`, or `clean up failed at <step>: <kind>` for a failure of another kind with no status, such as `clean up failed at confirm-the-file-sets-are-gone: file-records-still-listed` (changed since 2.6.0, which wrote `with status 200` there). Wherever it stopped, the media is untouched and `purgeAsset` on `result.asset_id` finishes the job.

```ts
try {
  await createAsset({ title: 'Interview', files });
} catch (e) {
  if (e instanceof InputError) {
    // nothing was made: fix the input named in e.input
    console.error(e.message);
  } else if (e instanceof WorkflowError) {
    console.error(e.message);
    if (e.filePath !== null) {
      console.error('the file that failed:', e.filePath);
    }
    // nothing was made twice by trying again, and the next try may go through
    const worthAnotherTry = e.safeToRunAgain && (e.kind === 'no-answer' || (e.status ?? 0) >= 500);
    console.error(e.kind, worthAnotherTry);
    // clean up by hand what was left in place
    if (e.result.asset_id && !e.cleanedUp) {
      await purgeAsset({ asset_id: e.result.asset_id });
    }
  } else {
    throw e;
  }
}
```

#### What the workflows do not do

- Whether the asset or a file already exists is not looked up. Calling `createAsset` twice makes two assets, even with the same `external_id` and the same paths. The same file listed twice makes two file sets and two file records. There is no "already exists" check. The only things read first are the view, the collection and the storages you named.
- No bytes are uploaded. The workflow only records where the files are. They must already be on the storage, or arrive there later (status `AWAITED`).
- `format_id` and `version_id` are `null` when no files are given. The asset does have a version, but the workflow does not read it.
- A failed `createAsset` leaves what it made in place, unless `clean_up_on_failure` is true.
- A view, a collection or a storage that does not exist fails its check (`check-the-view-exists`, `check-the-collection-exists`, `check-the-storage-exists`) before anything is made. Changed since 2.6.0, where an unknown view failed the last step, after the asset and its files existed, and a storage was never checked.
- The checks cost read calls before the asset is made: one for the view when metadata has values, one for the collection, and one for each distinct storage among the files. You need permission to read views, collections and storages, which 2.6.0 did not need: without it the check is answered 403 and nothing is made.
- A check only proves that iconik answers 2xx for the ID. The body is not read, so a collection whose status is `DELETED`, a storage that is not active and a view that does not have the fields given all pass. A thing deleted between its check and its use still fails the later step, as before.
- Metadata field names are case-sensitive. An unknown one is a warning, not an error.
- Nothing is retried. No answer, and no dropped or timed-out connection, is ever resent, because iconik may already have made the object.
- When a create step gets no answer at all (`kind` `'no-answer'`), or a 2xx answer with no usable `id` (`'bad-answer'`), what it was making may still exist in iconik without its ID being known: the asset, the format, the file set or the file record. This holds in `createAsset`, `updateAsset` and `publishAsset` alike, and the thing is then not in the result. After `create-the-asset`, `result.asset_id` is `null` and nothing can be cleaned up; the error message says so. After the other three the asset is known: a clean up, or `purgeAsset`, removes the lost part with the asset.
- The UUID version is not checked, so a well-shaped but invalid ID passes the local check and iconik refuses it.
- Whitespace means only space, tab, line feed and carriage return, so a title made only of other Unicode spaces is accepted.
- A purge repeated within a few seconds of the first can fail at `purge-the-asset` with 404 while iconik is still removing the parts.

#### Limits of readAsset and findAsset

- They only read. Every call is a GET, so nothing is made, changed or cleaned up, and there is no `clean_up_on_failure`.
- `page_size` may not be more than 100, because more gains nothing: iconik answers at most 100 objects a page whatever is asked for, and does not say that it cut the page.
- That cap of 100 was measured on files, file sets and storage files. It is untested for formats, proxies and keyframes. A list is read until iconik answers an empty page, so a lower cap on any list cannot cut the result short. The price is one extra call for every list read.
- A well-shaped ID that is not a version 1 UUID passes the local check and gets 400 from iconik, not 404. Such an asset ID fails `read-the-asset`. Such a view ID fails `read-the-metadata-by-view`, after everything else was read.
- After a failure, the list that was being read is not in the result, even if some of its pages were read.
- The `proxies` and `keyframes` objects carry signed download URLs that work for a limited time. Treat that output as sensitive and do not log it.
- `readAsset` reads the asset's current version only. iconik leaves the formats, file sets and files of older versions out.
- The storages of proxies and keyframes are not read. Only those of file sets and files are.
- A storage that a file set or file points at can be gone. Its 404 is a warning, not a failure. Any other answer from a storage, 403 included, fails the read.
- The two metadata reads have different shapes, and `metadata` keeps iconik's own: `{ name, type, values }` per field without a view, `{ date_created, field_values }` per field with one. Without a view it holds every field ever written, system fields included (names that start with `_`).
- A whole number above 9007199254740991 (2^53-1) in an answer loses precision, because the answer is read with `JSON.parse`. The spelling of numbers (`1.0` or `1`) and the order of keys are not kept either.
- `findAsset` matches the path exactly: letter case, slash style and every character. Upper case finds nothing, and forward slashes do not find a record stored with backslashes. The workflow drops leading slashes, as `createAsset` does, and sends the directory as it is.
- iconik reads `*` and `?` in a file name as wildcards and `\` as an escape. `findAsset` puts a backslash before each `\`, `*` and `?` of the file name it sends, so the match stays exact: `pla*.mov` finds only the file with that very name.
- Two things about the match are iconik's doing. A doubled slash in the path still matches a record stored with a single one. And names must be in the same Unicode form: a decomposed accent (`e` followed by a combining mark) does not match a composed one.
- `findAsset` cannot tell a deleted asset. It returns what iconik has: a file record with status `DELETED` is a match, and so is the file record of a deleted asset until the asset is purged, with its own status (`CLOSED`, for example). Use `readAsset` to see whether the asset is deleted. The record of a purged asset can still be found for a while: in one test the records were gone within 15 seconds, in others they were found for up to a few minutes.
- A path registered twice gives two matches. The order is iconik's.
- A file record made a moment ago may not be found for a second or so. One was found 3 seconds after it was made.
- Nothing is retried.

#### Limits of updateAsset

Lines marked tested were tested against a live domain on 2026-12-09; the others were not tested live.

- Only what you give is touched: a PATCH with one field leaves the others as they are (tested on the asset, a format, a file set and a file record).
- iconik silently ignores a field it does not know in a PATCH of an asset (tested). `updateAsset` only sends `title` and `external_id`, so a change it reports as done was a field iconik has.
- iconik's spec marks every field of these PATCH bodies as required, though iconik accepts a partial body (tested), so the bodies are sent as raw JSON, not through the generated body types.
- A deleted asset is not changed. iconik answers 200 to a PATCH of a deleted asset (tested), so the asset is read first and the update stops at `read-the-asset` with `kind` `'asset-is-deleted'` and the detail `the asset is deleted`. That costs one GET on every update.
- The asset is checked once. One that is deleted after that read, while the update runs, is still changed.
- Nothing is undone and there is no clean up. A failed update leaves every completed call in place; `steps_completed` and the IDs in the partial result say what was done.
- A failed update can be run again, with one caveat: each `files.add` entry that was completed would be added a second time, so take those out first (`file_ids` has one ID per completed entry). Everything else can be sent again. The error's `safeToRunAgain` is `false` exactly when the caveat applies.
- When `file_set_ids` is longer than `file_ids` after a failure, the last file set has no file record: its `create-the-file-record` failed. Running the update again makes a file set for that file again, and the first one stays on the asset, empty. Remove it with `file_sets.remove` (the media is kept), or leave it.
- A file record or file set to remove that is not on the asset is a warning, not a failure. iconik answers 404 both for one that is already gone and for one that belongs to another asset, and the two cannot be told apart. So a wrong ID in `files.remove` or `file_sets.remove` only gives a warning, and the warning cannot say which of the two it was. Tested: removing the same file set, or the same file record, twice answers 204, then 404.
- An ID that belongs to another asset never changes that asset: iconik answers 404 to changing a format, file set or file record, to removing a file record or file set (with and without `delete_source`), and to the file set purge, and the other asset is untouched (tested). In a `change` list that 404 fails the step; in a `remove` list it gives the warning above.
- With `delete_source: true`, a file set whose delete is answered 404 is not purged. When a file set's delete succeeded and its purge failed, running the update again finishes the job: iconik answers 200 to the second delete, and the purge then goes through (tested).
- A 404 from `purge-the-file-set` is a failure.
- Whether a file is already registered is not looked up before `files.add`: one that is, is registered again. Only its storage and the `ORIGINAL` format are read first: the first format named exactly `ORIGINAL` whose status is not `DELETED`. Every page of formats is read, so adding files costs at least two GETs for the formats, besides the storage check.
- `files.change` with a `path` changes the file record only. Its file set keeps its `name` and `base_dir` (use `file_sets.change`), and no bytes are moved.
- `files.remove` removes the file record only: never the media, and the file set stays, also when it is left empty (tested 2026-12-10 in the NSA DEMO domain: the bytes of a real file were still downloadable 95 seconds after its file record was deleted, and the file set stayed listed). To remove a file with its file set, use `file_sets.remove`.
- `file_sets.remove` keeps the media by default: the file set and its file records are gone for good within seconds, and the media stays (tested).
- **WARNING: `delete_source: true` deletes the media of every file set in `file_sets.remove`.** The delete marks the file set `DELETED`, with the media still there, and the file set purge deletes the media within about 10 seconds (tested).
- Formats cannot be removed: deleting a format leaves its file sets active (tested), so that needs its own rules. Only a format's `name` can be changed.
- Metadata is merged by field: a field you give is replaced, the others keep their values, and a field given as `[]` is cleared (tested). A field the view does not have is dropped by iconik, which is a warning, as in `createAsset`.
- An `external_id` and a `title` cannot be emptied, because `''` is the same as leaving it out. Only `title` is refused when blank: an `external_id`, a format `name`, and a file set `name` or `base_dir` made only of spaces are sent as given.
- iconik answers 201 to a collection add. Adding the asset to a collection it is already in is answered 2xx and is harmless (tested: two adds in a row both succeeded).
- Taking the asset out of a collection it is not in is a warning: iconik answers 204 to a removal and 404 to the second one (tested). A collection ID in `collections.remove` that does not exist gives that warning too: iconik answers 404, `Collection <id> doesn't exist` (tested).
- A view, a collection of `collections.add` or a storage of `files.add` that does not exist fails its check right after `read-the-asset`, before the first change. Before the checks existed, a wrong collection failed `add-to-collection` after every other change was made, and a wrong storage failed `create-the-file-set` (iconik answers that with 404, tested 2026-12-09).
- The checks cost read calls on every update that names such a thing: one for the view when metadata has values, one for each collection in `collections.add`, and one for each distinct storage in `files.add`. You need permission to read views, collections and storages; without it the check is answered 403 and nothing is changed.
- A check only proves that iconik answers 2xx for the ID: a collection whose status is `DELETED` and a storage that is not active pass. The collections of `collections.remove` are not checked, because one that does not exist is already a warning.
- No bytes are moved or uploaded, and nothing is retried.

#### Limits of publishAsset

It is built from `findAsset`, `createAsset` and `updateAsset` and makes no call they do not make, so their limits hold too. None of this was tested against a live domain as a publish, except the one line marked tested.

- Without files and without an `asset_id` it cannot recognise an existing asset: calling it twice that way makes two assets. An `external_id` or a title is never used to find an asset.
- Looking first and creating after cannot fully prevent duplicates: two publishes of the same new file running at the same time can both find nothing and both make an asset, and a file record made a moment ago may not be found for a second or so, so a publish repeated straight after the first can miss it.
- The path match is exact: letter case, slash style and every character, as in `findAsset`. The same file written as `Media/a.mov` and as `media/a.mov` is two files to publish.
- An asset is found through its file records only. A file record with status `DELETED` is a match like any other. A file record that was removed is not: a file record removed with `updateAsset`'s `files.remove` stops appearing in the path lookup within 3 seconds (tested 2026-12-10 in the NSA DEMO domain). Only a record whose status was set to `DELETED` by hand still matches.
- An asset that is deleted but not purged still owns its file records, so its files find it. The publish then fails at `read-the-asset` with `the asset is deleted` and changes nothing. It does not make a new asset beside the deleted one: both would point at the same media, and iconik's own purge of the deleted asset deletes that media. Purge it with `purgeAsset` (which keeps the media) or restore it, then publish again.
- Files on more than one asset fail before anything is changed, and the error's `detail` lists the assets.
- A file is never put on a second asset. With `asset_id` given, a file that has a file record on another asset and none on the asset given fails the publish before anything is changed, and the error's `detail` lists the other assets. Two assets pointing at the same media is unsafe: iconik's own purge of one deletes the media under the other. Free the file from the other asset first (`updateAsset` with `file_sets.remove` removes its file set and file records there and keeps the media by default), or leave the file out. A file that is on the asset given and on another asset is left exactly as it is.
- Giving an `asset_id` does not get past files that are on more than one asset, unless every one of those files is on that asset already.
- A file that already has a file record on the asset is left exactly as it is: its `size` and `status` are not sent. Use `updateAsset` with `files.change` for that.
- On an update, a `title` or `external_id` you give is sent every time, without comparing it with what the asset has, and metadata is merged by field. A `collection_id` adds the asset to that collection and never takes it out of another.
- Nothing is ever removed: no file record, file set, collection membership or media, and `delete_source` is never set. A file left out of `files` stays on the asset.
- `clean_up_on_failure` works only while a new asset is being made. A failed update is never cleaned up or undone.
- A new asset that failed without clean up before any of its files was registered, or that has no files, is not found by the next run, which makes another.
- `title` is required unless `asset_id` is given, so a publish that may have to make the asset always has one.
- The lookups cost one call per file, and one more per further page, before anything else. The same file listed twice is looked up twice and, when it is missing, added twice.
- The checks of `createAsset` and `updateAsset` are made, once, by whichever of the two runs: after the lookups, and on an update after `read-the-asset`. They cost the same read calls and need the same permission to read views, collections and storages. On an update only the storages of the files that will be added are checked. A storage check is always one call more than strictly needed, because the lookup of a file is already answered 404 when its storage does not exist.
- A check only proves that iconik answers 2xx for the ID: a collection whose status is `DELETED` and a storage that is not active pass.
- When `file_set_ids` is longer than `file_ids` after a failure, the last file set has no file record. The lookup searches file records, so the next run does not find that file and makes its file set again; the first one stays on the asset, empty. Remove it with `updateAsset` and `file_sets.remove` (the media is kept), or leave it.
- After an update, a file that matched more than one file record on the asset is reported by the first of them, in the order the lookup read them.
- Nothing is retried.

### Per-service clients

Each service subpath also exports its own `client` (a [hey-api fetch client](https://heyapi.dev/openapi-ts/clients/fetch)) if you need per-service interceptors, a custom fetch, or separate credentials:

```ts
import { client } from 'tsonik/assets';

client.interceptors.request.use((request) => {
  console.log(request.method, request.url);
  return request;
});

client.setConfig({ fetch: myFetch });
```

These are the same clients `configure()` writes to, and `setConfig` merges — so interceptors and your own config keys survive it in either order; only `auth` and `baseUrl` are the ones `configure()` sets.

## Regeneration

This repo's entire tree (minus README, `.github/`, `.gitignore`) is emitted by
[iconik-sdk-generator](https://github.com/NorthShoreAutomation/iconik-sdk-generator) — **do not edit it by hand**; changes belong in the generator.
