# tsonik

A complete, generated TypeScript SDK for the [iconik](https://app.iconik.io) media management API.

- **15 services**, one subpath each: `tsonik/acls`, `tsonik/assets`, `tsonik/auth`, `tsonik/automations`, `tsonik/files`, `tsonik/jobs`, `tsonik/metadata`, `tsonik/ml`, `tsonik/notifications`, `tsonik/search`, `tsonik/settings`, `tsonik/stats`, `tsonik/transcode`, `tsonik/users`, `tsonik/users-notifications`
- **Every operation in every service** (1062 endpoints) — generated from iconik's published OpenAPI specs with [@hey-api/openapi-ts](https://github.com/hey-api/openapi-ts). One fully typed function per operation, request and response types included, fetch-based client, ESM.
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

A workflow is one call for a task that takes several iconik calls. There are four: `createAsset` and `purgeAsset` make and remove an asset, `readAsset` and `findAsset` only read. Call `configure()` first, as for every other call. A workflow called before `configure()` throws a plain `Error` (not an `InputError` or a `WorkflowError`) whose message says to call `configure()`. No call is made.

Everything is exported from `tsonik/workflows`. The root module `tsonik` exports only part of it.

| Exported from | Names |
|---|---|
| `tsonik` and `tsonik/workflows` | `createAsset`, `purgeAsset`, `readAsset`, `findAsset`, `InputError`, `WorkflowError`, and the types `CreateAssetInputs`, `CreateAssetResult`, `PurgeAssetInputs`, `PurgeAssetResult`, `ReadAssetInputs`, `ReadAssetResult`, `ReadAssetPartialResult`, `FindAssetInputs`, `FindAssetResult`, `WorkflowPartialResult`, `WorkflowStep` |
| `tsonik/workflows` only | `STEPS`, `confirmation` (how long a purge waits between two looks at the file records), and the types `CreateAssetFile`, `FileStatus`, `MetadataValue`, `IconikObject`, `ReadAssetFormat`, `ReadAssetFileSet`, `FindAssetMatch` |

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

It makes the asset. Then, when files are given, it makes one format named ORIGINAL, and one file set and one file record per file, in the order given. Then, when metadata values are given, it writes them. The calls run one after another.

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

The directory is sent exactly as given: no slash conversion, no case change, no tidying of `//` or `..`.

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
| `steps_completed` | The steps that succeeded, in the order they ran. The two file steps appear once per file. |

The steps are `create-the-asset`, `create-the-format`, `create-the-file-set`, `create-the-file-record`, `write-the-metadata` and, for a clean up, `remove-the-file-sets`, `confirm-the-file-sets-are-gone` (once per call), `delete-the-asset` and `purge-the-asset`.

#### purgeAsset

`purgeAsset({ asset_id })` removes an asset and its records from iconik and **keeps its media on storage**.

Why it is more than a delete and a purge: iconik's purge deletes the real media of every file record the asset has, within about 30 seconds. That includes media a file record was only registered against (tested live 2026-12-09). So the workflow takes four steps:

1. `remove-the-file-sets`: remove the asset's file sets and file records with the bytes kept.
2. `confirm-the-file-sets-are-gone`: ask iconik until it lists no file set and no file. It asks at most 30 times, `confirmation.waitMs` (2000 ms, exported from `tsonik/workflows`) apart, so for about one minute.
3. `delete-the-asset`.
4. `purge-the-asset`. iconik removes the asset's parts over the few seconds after this.

If step 1 or 2 fails, the asset is neither deleted nor purged, so the media is not at risk. File records that are still listed after the last time throw a `WorkflowError` with `step` `confirm-the-file-sets-are-gone` with the detail `the file records are still listed, so the asset was not purged and its media is untouched`. The media is then untouched, but the file records were already removed for good, so the asset stays in iconik with no file records. Calling `purgeAsset` again finishes the purge.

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

#### Errors

A workflow throws, unlike the single operations, so that a failure cannot be missed. There are two kinds.

**`InputError`: a bad input.** The inputs are checked before any call, at run time, so plain JavaScript callers are covered too. Nothing was created. `input` names the input, for example `files[1].path` or `metadata.values.Reporter`, and `message` says what is wrong with it, for example `files[1].path "dir/" has no file name` or `collection_id "my-collection" is not a UUID`. Only the first problem is reported. A name that is not an input, such as a misspelled `sise`, is refused too.

**`WorkflowError`: a step failed.** The workflow stops at the first call that iconik does not answer with a 2xx status. Nothing is retried. A create step also fails when iconik answers 2xx without a usable `id` (missing, empty, or not a string): `status` is then the 2xx status and `detail` is the text `the answer has no id`.

| Field | What it holds |
|---|---|
| `step` | The name of the failed step, for example `create-the-file-record`. |
| `status` | The HTTP status iconik answered. `null` only when no answer arrived at all (network error, timeout). When the status arrived but the body could not be read, `status` is that status and `detail` is the error text. |
| `detail` | iconik's error body: decoded JSON, or text when it is not JSON (a gateway's 502 page), or `null` when it is empty. With no answer, the error text. |
| `fileIndex` | The position, from 0, of the file being processed when a file step failed. `null` for the other steps, and always for `readAsset` and `findAsset`. |
| `result` | Everything made before the failure, with the same fields as a normal result. `asset_id` is `null` only when `create-the-asset` failed. For `readAsset`: what was read before the failure. For `findAsset`: `matches` is empty, also when earlier pages were read. |
| `cleanedUp` | `true` only when the half-made asset was deleted and purged. Always `false` for `readAsset` and `findAsset`. |
| `cause` | The underlying error, when no answer arrived. |
| `message` | All of the above in one line, for logs: `create-the-file-set failed for files[1] "media/b.wav": status 400, {"errors":["..."]}; asset 1b2c... was left in place`. The end says what became of the asset: `was left in place`, `was cleaned up (deleted and purged)`, `was deleted but not purged`, `no asset was made`, or `the asset may exist in iconik, but its ID is not known`. |

A read step also fails on a 2xx answer that is broken. `status` is then the 2xx status and `detail` is one of these texts: `the answer is not an object`, `the answer has no list of objects`, `the answer's last object has no id`, `the answer repeats the page that ends with <id>`, `the answer has no pages count`. After a failed `readAsset`, the list that was being read is not in `result`, even if some of its pages were read: a list goes in only when its empty last page was read. So in a partial result an empty `formats`, `file_sets` or `files` does not mean there are none. `steps_completed` counts calls and does not say which lists are whole; `step` names the list that failed.

The type `WorkflowError` on its own has the `result` of `createAsset` and `purgeAsset` (`WorkflowPartialResult`), as in version 1. For a failed read or find, name the result: `WorkflowError<ReadAssetPartialResult>` or `WorkflowError<FindAssetResult>`, for example `(e as WorkflowError<ReadAssetPartialResult>).result.formats`.

By default everything made before the failure is left in place, so you can inspect it or finish the job by hand. With `clean_up_on_failure: true` the workflow removes the half-made asset itself, with the four steps of `purgeAsset`, so the clean up never deletes media. When it fails at `remove-the-file-sets` or `confirm-the-file-sets-are-gone`, the asset is left in place, neither deleted nor purged. If that clean up fails too, the first failure is still the one thrown, `cleanedUp` is `false`, and `result.warnings` ends with `clean up failed at <step> with status <n>` or `clean up failed at <step> with no answer from iconik`.

```ts
try {
  await createAsset({ title: 'Interview', files });
} catch (e) {
  if (e instanceof InputError) {
    // nothing was made: fix the input named in e.input
    console.error(e.message);
  } else if (e instanceof WorkflowError) {
    console.error(e.message);
    if (e.fileIndex !== null) {
      console.error('the file that failed:', files[e.fileIndex]?.path);
    }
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

- Nothing is looked up first. Calling `createAsset` twice makes two assets, even with the same `external_id` and the same paths. The same file listed twice makes two file sets and two file records. There is no "already exists" check.
- No bytes are uploaded. The workflow only records where the files are. They must already be on the storage, or arrive there later (status `AWAITED`).
- `format_id` and `version_id` are `null` when no files are given. The asset does have a version, but the workflow does not read it.
- A failed `createAsset` leaves what it made in place, unless `clean_up_on_failure` is true.
- A `collection_id` that is a UUID but not a collection you have fails the first step, so nothing is made. An unknown `view_id` fails the last step, after the asset and its files exist.
- Metadata field names are case-sensitive. An unknown one is a warning, not an error.
- Nothing is retried. No answer, and no dropped or timed-out connection, is ever resent, because iconik may already have made the object.
- When `create-the-asset` gets no answer at all, or a 2xx answer with no usable `id`, the asset may exist in iconik without its ID being known. `result.asset_id` is then `null` and nothing can be cleaned up. The error message says so.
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
