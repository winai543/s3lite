# S3Lite

Lightweight S3-compatible object storage for local development and testing, built with Node.js, Express 5 and better-sqlite3.

## Quick start

Requires Node.js 22 or newer. The Docker image uses Node.js 26 LTS.

```sh
cp .env.example .env
npm ci
npm start
```

Open <http://localhost:9000/_admin>. Use **Connection settings** in the sidebar to enter your server's `ACCESS_KEY_ID`; the browser remembers it for the current session. The Admin uses the origin it was opened from, including custom ports and HTTPS proxies.

Alternatively:

```sh
cp .env.example .env
# Edit .env as needed before starting.
docker compose up -d --build
docker compose logs -f
```

Compose binds to localhost and persists data in `db_data/` and `file_storage_data/`. On Linux, bind-mounted directories must be writable by container user UID 1000. The image excludes credentials, local databases and node_modules from its build context. Check readiness with `GET /_health`.

## Configuration

Copy `.env.example` and adjust these variables:

- `HOST`: listen address, default `0.0.0.0`. Use `127.0.0.1` for local access outside Docker.
- `PORT`: listen port, default `9000`.
- `ACCESS_KEY_ID`: accepted development access key, default `test-access-key`.
- `SECRET_ACCESS_KEY`: supplied to S3 clients; the server does **not** verify signatures or this secret.
- `STORAGE_MODE`: `BASE64_SQLITE` (default) or `PHYSICAL_FILE` (used in the example).
- `DB_ROOT`: metadata directory, default `db_data`.
- `FILE_STORAGE_ROOT`: content directory for physical mode, default `file_storage_data`.
- `MAX_FILE_SIZE_MB`: positive integer upload limit, default `100`.
- `MAX_OBJECT_COUNT`: positive integer per-bucket object limit, default `10000`. Overwriting an existing key is allowed at the limit.

Each bucket has a separate SQLite database using WAL mode. Physical mode stores new content under opaque filenames; keys such as `folder`, `folder/`, and `folder/file.txt` can coexist. Existing physical file paths in metadata remain readable. Keep the same storage mode and absolute storage location when reopening existing data; changing modes does not migrate content. Back up both metadata and physical content with the server stopped.

## Admin console

The responsive English console is served from `/_admin` with no external fonts, scripts or CDN dependencies.

- Select or search buckets in the sidebar; create new buckets with inline name validation.
- Navigate folders using breadcrumbs or the parent-folder button. Search applies to the current folder; sort by name, last modified, or size. Summary cards describe the current folder, not recursive bucket totals.
- Upload multiple files with the file picker or drag and drop. Each file has progress and error details; retry failed uploads without re-uploading completed files. Existing filenames require confirmation before overwrite.
- Select rows to copy, move, rename or delete. The clipboard retains its source bucket and only permits paste within that bucket. Copy/move conflicts require confirmation; rename rejects an existing destination name.
- Preview text (up to the first 1 MB), images, audio and video. Media previews are limited to 20 MB; larger files and unsupported formats can be downloaded. File details include size, last modified time, ETag and S3 URI.
- Destructive actions use confirmation dialogs. Bucket deletion requires typing its name and the bucket must be empty. Errors stay visible and settings can be corrected without reloading the page.

## AWS CLI

Configure development credentials:

```sh
aws configure --profile s3lite
# Access key: test-access-key (or your ACCESS_KEY_ID)
# Secret key: test-secret-key
# Region: us-east-1
```

Supply the endpoint explicitly for both `s3` and `s3api` commands:

```sh
aws --profile s3lite --endpoint-url http://localhost:9000 s3 mb s3://my-bucket
aws --profile s3lite --endpoint-url http://localhost:9000 s3 cp ./README.md s3://my-bucket/docs/README.md
aws --profile s3lite --endpoint-url http://localhost:9000 s3 ls s3://my-bucket/ --recursive
aws --profile s3lite --endpoint-url http://localhost:9000 s3 cp s3://my-bucket/docs/README.md ./download.md
aws --profile s3lite --endpoint-url http://localhost:9000 s3 rm s3://my-bucket/docs/README.md
aws --profile s3lite --endpoint-url http://localhost:9000 s3 rb s3://my-bucket
```

For files above the AWS CLI multipart threshold, configure a higher `s3.multipart_threshold` within the server upload limit. Multipart uploads are not implemented.

## JavaScript SDK

```js
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const client = new S3Client({
  region: 'us-east-1',
  endpoint: 'http://localhost:9000',
  forcePathStyle: true,
  credentials: { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' },
});
await client.send(new PutObjectCommand({
  Bucket: 'my-bucket', Key: 'hello.txt', Body: 'Hello', ContentType: 'text/plain',
}));
client.destroy();
```

## Supported operations

- Bucket create, list, HEAD and delete; nonempty buckets return `409`, missing buckets return `404`.
- Object PUT, GET, HEAD and DELETE; binary and empty objects, quoted MD5 ETags, single byte ranges (`206`/`416`).
- List objects with literal, case-sensitive prefixes, delimiters, `max-keys`, `start-after` and continuation tokens. Each page contains at most 1000 entries; the Admin loads all pages.
- Admin upload/download, folder navigation, preview, rename, copy and move. `POST /_rename` and `POST /_batch` require the same development authorization header as S3 operations.
- Batch operations validate all sources, stage physical copies, and commit metadata in one SQLite transaction. Failed batches clean staged copies; operations with overlapping source/destination keys are rejected.

This is a development emulator. Authorization checks the access key ID only, including the legacy `AWSAccessKeyId` query parameter. It does not provide real AWS Signature V4 authentication, IAM policies, multipart uploads, versioning, encryption, checksum validation, conditional requests or complete S3 parity. Uploads/downloads are buffered in memory. Batch metadata transactions do not provide crash-atomic filesystem changes or isolation from concurrent requests. Use on a trusted local network.

## Checks

```sh
npm run check
npm test
npm run test:unit
npm run test:integration
npm audit --omit=dev
```

Tests start their own server on an ephemeral localhost port and use temporary directories for **both storage modes**. They never delete application data or require a running server. Regression tests cover missing buckets, pagination, literal prefixes, ETags, ranges, limits, folder markers and authenticated copy/move. CI runs checks on Node.js 22, 24 and 26.

### Jest dependency advisories

`package.json` overrides `glob` to `^14.0.3` and `minimatch` to `^11.0.4` because Jest 30.5.2 and its coverage tooling still request affected versions. Both normal tests and coverage runs must pass when changing these overrides. Remove the overrides when upstream dependencies adopt patched versions.

One unresolved advisory remains in `deepmerge@4.3.1`, used by Jest configuration merging: [GHSA-gcqx-w48m-w2h4](https://github.com/advisories/GHSA-gcqx-w48m-w2h4). There is no published patched version as of this update. npm reports this single root issue against five packages in the Jest dependency chain, all Low severity. It affects development dependencies only. The advisory remains visible in `npm audit`; no audit exclusions or package downgrades are used.

## License

MIT. Author: Winai Reungjam.
