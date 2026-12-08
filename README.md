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

A workflow is one call for a task that takes several iconik calls. There are two: `createAsset` and `purgeAsset`. Call `configure()` first, as for every other call. A workflow called before `configure()` throws a plain `Error` (not an `InputError` or a `WorkflowError`) whose message says to call `configure()`. No call is made.

Everything is exported from `tsonik/workflows`. The root module `tsonik` exports only `createAsset`, `purgeAsset`, `InputError`, `WorkflowError` and the types `CreateAssetInputs`, `CreateAssetResult`, `PurgeAssetInputs`, `PurgeAssetResult`, `WorkflowPartialResult` and `WorkflowStep`. `STEPS` and the types `CreateAssetFile`, `FileStatus` and `MetadataValue` are in `tsonik/workflows` only.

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
| `clean_up_on_failure` | boolean, default `false` | After a failed step, delete and purge the half-made asset. |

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

The steps are `create-the-asset`, `create-the-format`, `create-the-file-set`, `create-the-file-record`, `write-the-metadata` and, for a clean up, `delete-the-asset` and `purge-the-asset`.

#### purgeAsset

`purgeAsset({ asset_id })` removes an asset and everything that belongs to it. It deletes the asset, then purges it. Deleting alone only marks the asset as deleted and leaves its formats, file sets and file records. The purge removes them, but iconik does that over a few seconds, so they disappear shortly after the call returns. The workflow does not wait for that.

- An asset that is **already deleted** is still purged. iconik answers 400 to the second delete, and the workflow carries on to the purge. `steps_completed` is then `['purge-the-asset']`. This also means a purge that was interrupted half way can be run again.
- An asset that **does not exist**, or is already purged, throws a `WorkflowError` with `step` `delete-the-asset` and `status` 404.

The result has `asset_id` and `steps_completed`.

#### Errors

A workflow throws, unlike the single operations, so that a failure cannot be missed. There are two kinds.

**`InputError`: a bad input.** The inputs are checked before any call, at run time, so plain JavaScript callers are covered too. Nothing was created. `input` names the input, for example `files[1].path` or `metadata.values.Reporter`, and `message` says what is wrong with it, for example `files[1].path "dir/" has no file name` or `collection_id "my-collection" is not a UUID`. Only the first problem is reported. A name that is not an input, such as a misspelled `sise`, is refused too.

**`WorkflowError`: a step failed.** The workflow stops at the first call that iconik does not answer with a 2xx status. Nothing is retried. A create step also fails when iconik answers 2xx without a usable `id` (missing, empty, or not a string): `status` is then the 2xx status and `detail` is the text `the answer has no id`.

| Field | What it holds |
|---|---|
| `step` | The name of the failed step, for example `create-the-file-record`. |
| `status` | The HTTP status iconik answered. `null` only when no answer arrived at all (network error, timeout). When the status arrived but the body could not be read, `status` is that status and `detail` is the error text. |
| `detail` | iconik's error body: decoded JSON, or text when it is not JSON (a gateway's 502 page), or `null` when it is empty. With no answer, the error text. |
| `fileIndex` | The position, from 0, of the file being processed when a file step failed. `null` for the other steps. |
| `result` | Everything made before the failure, with the same fields as a normal result. `asset_id` is `null` only when `create-the-asset` failed. |
| `cleanedUp` | `true` only when the half-made asset was deleted and purged. |
| `cause` | The underlying error, when no answer arrived. |
| `message` | All of the above in one line, for logs: `create-the-file-set failed for files[1] "media/b.wav": status 400, {"errors":["..."]}; asset 1b2c... was left in place`. The end says what became of the asset: `was left in place`, `was cleaned up (deleted and purged)`, `was deleted but not purged`, `no asset was made`, or `the asset may exist in iconik, but its ID is not known`. |

By default everything made before the failure is left in place, so you can inspect it or finish the job by hand. With `clean_up_on_failure: true` the workflow deletes and purges the half-made asset itself. If that clean up fails too, the first failure is still the one thrown, `cleanedUp` is `false`, and `result.warnings` ends with `clean up failed at <step> with status <n>` or `clean up failed at <step> with no answer from iconik`.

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
