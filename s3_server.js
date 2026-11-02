/**
 * S3Lite: A Simple S3-Compatible Object Storage Server
 *
 * Author: Winai Reungjam
 * License: MIT
 *
 * IMPORTANT: This server is designed for local development and testing purposes only.
 * It is NOT recommended for use in a production environment due to simplified
 * security, error handling, and lack of advanced features.
 *
 * This server provides a lightweight, file-system-backed object storage solution
 * that mimics the most common Amazon S3 API endpoints. It's designed for local
 * development, testing, and simple use cases where a full S3-compliant service
 * is not required.
 *
 * Core Features:
 * - Bucket Operations: Create, Delete, List, Head
 * - Object Operations: Put, Get, Head, Delete, List
 * - Custom Admin API: A simple web GUI and API for rename/move/copy operations.
 * - Two Storage Modes: 'BASE64_SQLITE' (all in DB) and 'PHYSICAL_FILE' (metadata in DB, content on disk).
 */
const express = require('express');
const dotenv = require('dotenv');
const fs = require('fs/promises'); // Use fs/promises for async operations
const fsSync = require('fs'); // Use fsSync for synchronous operations (required by better-sqlite3)
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3'); // Synchronous DB library
const XML = require('xml'); // Library for generating XML responses

// Load environment variables from .env file
dotenv.config({ quiet: true });

// --- Configuration ---
const PORT = process.env.PORT || 9000;
const DB_ROOT = process.env.DB_ROOT || 'db_data'; // Folder for SQLite metadata files
const VALID_ACCESS_KEY_ID = process.env.ACCESS_KEY_ID || 'test-access-key';
const TEMPLATE_DB_NAME = 'template.db'; // Name of the schema template file

// Limits
const MAX_FILE_SIZE_MB = positiveInteger('MAX_FILE_SIZE_MB', 100);
const MAX_OBJECT_COUNT = positiveInteger('MAX_OBJECT_COUNT', 10000);
const STORAGE_MODE = process.env.STORAGE_MODE || 'BASE64_SQLITE'; // BASE64_SQLITE or PHYSICAL_FILE
const FILE_STORAGE_ROOT = process.env.FILE_STORAGE_ROOT || 'file_storage_data'; // Folder for file content

function positiveInteger(name, fallback) {
    const value = Number(process.env[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
    return value;
}

if (!['BASE64_SQLITE', 'PHYSICAL_FILE'].includes(STORAGE_MODE)) {
    throw new Error('STORAGE_MODE must be BASE64_SQLITE or PHYSICAL_FILE');
}

function validBucket(bucket) {
    return typeof bucket === 'string' && /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)
        && !bucket.includes('..') && !bucket.includes('.-') && !bucket.includes('-.')
        && !/^\d+\.\d+\.\d+\.\d+$/.test(bucket);
}

function validKey(key) {
    return typeof key === 'string' && key.length > 0 && !key.includes('\0') && Buffer.byteLength(key) <= 1024;
}

// Object names are opaque S3 keys, never paths on the host filesystem.
function newObjectPath(bucket) {
    return path.join(path.resolve(FILE_STORAGE_ROOT), bucket, '.objects', crypto.randomUUID());
}

// --- Utility Functions (DB/File Setup) ---

/**
 * Creates and initializes the template SQLite database file with the required schema.
 * This runs only once on server startup.
 */
async function initializeTemplateDB() {
    const absoluteDbRoot = path.resolve(DB_ROOT);
    await fs.mkdir(absoluteDbRoot, { recursive: true });
    const templateDbPath = path.join(absoluteDbRoot, TEMPLATE_DB_NAME);

    // Check if the template file already exists
    let templateExists = false;
    try {
        await fs.access(templateDbPath);
        templateExists = true;
    } catch (e) {
        // File doesn't exist, proceed to create
    }

    if (templateExists) {
        console.log(`[DB Template] Template DB file found. Skipping schema creation.`);
        return;
    }

    console.log(`[DB Template] Creating and initializing new Template DB at: ${templateDbPath}`);

    try {
        // Create the template DB file synchronously
        const db = new Database(templateDbPath);

        // Set PRAGMA
        db.pragma('journal_mode = WAL');
        db.pragma('synchronous = NORMAL');

        // Initialize Schema within a transaction
        // NOTE: The 'data_base64' column is now dual-purpose: it stores EITHER Base64 string OR File Path.
        db.transaction(() => {
            db.exec(`
                CREATE TABLE Objects (
                    key TEXT PRIMARY KEY,
                    etag TEXT NOT NULL,
                    size INTEGER NOT NULL,
                    contentType TEXT,
                    lastModified TEXT NOT NULL,
                    data_base64 TEXT NOT NULL
                );
            `);
        })();

        db.close();
        console.log(`[DB Template] Template DB initialized and closed successfully.`);

    } catch (e) {
        console.error(`[DB Template ERROR] Failed to initialize template DB:`, e.message);
        throw e;
    }
}

/**
 * Creates a synchronous DB connection for the specified Bucket using better-sqlite3.
 * This function uses a connection cache for efficiency. `better-sqlite3` is a synchronous
 * library, which is ideal here because SQLite operations are extremely fast and running
 * them synchronously simplifies the application logic significantly without becoming a bottleneck.
 * @param {string} bucket - The name of the bucket.
 * @returns {Database | null} The better-sqlite3 Database instance, or null if the bucket doesn't exist.
 */
const dbConnections = new Map(); // Stores open DB connections

function getDB(bucket) {
    if (!validBucket(bucket)) return null;
    if (!fsSync.existsSync(path.join(path.resolve(DB_ROOT), `${bucket}_metadata.db`))) return null;
    // 1. Check if connection is already open and ready
    if (dbConnections.has(bucket)) {
        return dbConnections.get(bucket);
    }

    try {
        // --- Use Absolute Path for robustness ---
        const absoluteDbRoot = path.resolve(DB_ROOT);

        // Ensure DB root directory exists synchronously
        if (!fsSync.existsSync(absoluteDbRoot)) {
            fsSync.mkdirSync(absoluteDbRoot, { recursive: true });
        }

        const dbPath = path.join(absoluteDbRoot, `${bucket}_metadata.db`);

        // Use better-sqlite3. This is SYNCHRONOUS.
        const db = new Database(dbPath, {
            timeout: 5000 // Timeout in milliseconds for when the database is locked
        });

        // Enable WAL mode for better concurrency and performance
        db.pragma('journal_mode = WAL');
        db.pragma('synchronous = NORMAL');

        // --- Schema Check and Initialization ---
        // Check if the table exists (Handles cases where template copy failed or file existed but was empty)
        const tableExists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='Objects'`).get();

        if (!tableExists) {
            console.log(`[DB] Objects table missing. Creating schema...`);
            // Initialize Schema within a transaction
            db.transaction(() => {
                db.exec(`
                    CREATE TABLE Objects (
                        key TEXT PRIMARY KEY,
                        etag TEXT NOT NULL,
                        size INTEGER NOT NULL,
                        contentType TEXT,
                        lastModified TEXT NOT NULL,
                        data_base64 TEXT NOT NULL
                    );
                `);
            })();
        }

        // --- Performance: Prepare statements once per connection for reuse ---
        if (!db.preparedStatements) {
            db.preparedStatements = {
                // For handlePutObject
                put: db.prepare(`
                    INSERT OR REPLACE INTO Objects (key, etag, size, contentType, lastModified, data_base64)
                    VALUES (?, ?, ?, ?, ?, ?)
                `),
                // For handleGetObject and handleDeleteObject cleanup
                get: db.prepare(`SELECT * FROM Objects WHERE key = ?`),
                // For handleHeadObject
                head: db.prepare(`SELECT etag, size, contentType, lastModified FROM Objects WHERE key = ?`),
                // For handleDeleteObject
                delete: db.prepare(`DELETE FROM Objects WHERE key = ?`)
            };
        }

        dbConnections.set(bucket, db);
        return db;
    } catch (e) {
        console.error(`[DB ERROR] Failed to open database for ${bucket}:`, e.message);
        throw e;
    }
}

/**
 * Closes all open DB connections when the server shuts down.
 */
function closeDBConnections() {
    console.log('[Server] Closing database connections...');
    for (const [bucket, db] of dbConnections.entries()) {
        try {
            db.close();
            console.log(`[DB] Closed connection for bucket: ${bucket}`);
        } catch (err) {
            console.error(`[DB] Error closing connection for bucket ${bucket}:`, err.message);
        }
    }
    dbConnections.clear();
}

// --- UTILITY FUNCTIONS (S3 XML) ---

/**
 * Creates an S3-compliant Error XML Response.
 * @param {string} code - The S3 error code (e.g., 'NoSuchBucket').
 * @param {string} message - A descriptive error message.
 * @param {string} resource - The resource path that caused the error.
 * @returns {string} An XML string representing the error.
 */
function createS3Error(code, message, resource) {
    const error = XML({
        Error: [
            { Code: code },
            { Message: message },
            { Resource: resource },
            { RequestId: crypto.randomUUID() },
        ]
    }, { declaration: true });
    return error;
}

// --- Middleware ---

/**
 * Middleware for a simplified authorization check.
 * It validates the presence and correctness of the Access Key ID.
 */
function authMiddleware(req, res, next) {
    // We only simulate the Key ID check
    const accessKeyId = extractAuthInfo(req);

    if (!accessKeyId) {
        // Send a 400 or 403 based on S3 specifications
        const errorXml = createS3Error('InvalidRequest', 'Authorization header or query parameters missing.', req.path);
        return res.status(400).type('application/xml').send(errorXml);
    }

    if (accessKeyId !== VALID_ACCESS_KEY_ID) {
        const errorXml = createS3Error('AccessDenied', 'The provided access key is not valid.', req.path);
        return res.status(403).type('application/xml').send(errorXml);
    }

    next();
}

/**
 * Extracts the Access Key ID from the Authorization header or query parameters.
 * @param {express.Request} req - The Express request object.
 */
function extractAuthInfo(req) {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('AWS4-HMAC-SHA256 Credential=')) {
        const match = authHeader.match(/Credential=([^/]+)/);
        if (match && match[1]) {
            return match[1];
        }
    }
    if (req.query.AWSAccessKeyId) {
        return req.query.AWSAccessKeyId;
    }
    return null;
}

/**
 * Middleware for extracting the Bucket and Key from the request path.
 * It decodes URI components to handle special characters in names.
 */
function s3PathResolver(req, res, next) {
    try {
        const match = req.path.match(/^\/([^/]+)(?:\/(.*))?$/);
        req.bucket = match ? decodeURIComponent(match[1]) : null;
        req.key = match && match[2] ? decodeURIComponent(match[2]) : null;
        if (req.bucket && !validBucket(req.bucket)) {
            return res.status(400).type('application/xml').send(createS3Error('InvalidBucketName', 'Invalid bucket name.', req.path));
        }
        if (req.key !== null && !validKey(req.key)) {
            return res.status(400).type('application/xml').send(createS3Error('InvalidArgument', 'Invalid object key.', req.path));
        }
        next();
    } catch {
        res.status(400).type('application/xml').send(createS3Error('InvalidURI', 'Malformed URI encoding.', req.path));
    }
}

// --- Handler Functions --- (Async functions using fs/promises)

/**
 * Handler for ListBuckets (GET /).
 * Lists all available buckets by reading the database directory.
 */
async function handleListBuckets(req, res) {
    try {
        const absoluteDbRoot = path.resolve(DB_ROOT);

        const dbFiles = await fs.readdir(absoluteDbRoot).catch(() => []);
        const bucketNames = dbFiles
            .filter(file => file.endsWith('_metadata.db') && file !== TEMPLATE_DB_NAME)
            .map(file => file.replace(/_metadata\.db$/, ''));

        const creationDate = new Date().toISOString();
        const bucketsXml = XML({
            ListAllMyBucketsResult: [
                { Owner: [{ ID: VALID_ACCESS_KEY_ID }, { DisplayName: 'TestUser' }] },
                {
                    Buckets: bucketNames.map(name => ({
                        Bucket: [
                            { Name: name },
                            { CreationDate: creationDate }
                        ]
                    }))
                }
            ]
        }, { declaration: true });

        res.status(200).type('application/xml').send(bucketsXml);

    } catch (error) {
        console.error('[Handler Error] List Buckets:', error);
        res.status(500).type('application/xml').send(createS3Error('InternalError', 'Failed to read database directory.', '/'));
    }
}

/**
 * Handler for HeadBucket (HEAD /:bucket).
 * Checks for the existence of a bucket.
 */
async function handleHeadBucket(req, res) {
    const { bucket } = req;
    try {
        const dbPath = path.join(path.resolve(DB_ROOT), `${bucket}_metadata.db`);
        await fs.access(dbPath);

        res.set('x-amz-id-2', crypto.randomUUID());
        res.set('x-amz-request-id', crypto.randomUUID());
        res.set('Content-Length', 0);
        res.status(200).send();
    } catch (error) {
        if (error.code === 'ENOENT') {
            return res.status(404).type('application/xml').send(createS3Error('NoSuchBucket', 'The specified bucket does not exist.', `/${bucket}`));
        }
        console.error(`[Handler Error] Head Bucket ${bucket}:`, error);
        res.status(500).type('application/xml').send(createS3Error('InternalError', 'Internal server error during head operation.', `/${bucket}`));
    }
}

/**
 * Handler for CreateBucket (PUT /:bucket).
 * Creates a new bucket by copying the template database file.
 */
async function handleCreateBucket(req, res) {
    const { bucket } = req;

    try {
        const absoluteDbRoot = path.resolve(DB_ROOT);
        const dbPath = path.join(absoluteDbRoot, `${bucket}_metadata.db`);
        const templateDbPath = path.join(absoluteDbRoot, TEMPLATE_DB_NAME);

        // Check if file already exists
        let exists = await fs.access(dbPath).then(() => true).catch(() => false);

        if (exists) {
            // 200 OK if the Bucket already exists
            res.set('x-amz-id-2', crypto.randomUUID());
            res.set('x-amz-request-id', crypto.randomUUID());
            res.set('Content-Length', 0);
            return res.status(200).end();
        }

        // Copy the template file
        try {
            await fs.copyFile(templateDbPath, dbPath, fsSync.constants.COPYFILE_EXCL);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }

        // Open the copied DB synchronously (populates the connection cache)
        getDB(bucket);

        res.set('x-amz-id-2', crypto.randomUUID());
        res.set('x-amz-request-id', crypto.randomUUID());
        res.set('Content-Length', 0);
        res.status(200).end();

    } catch (error) {
        console.error(`[Handler Error] Create Bucket ${bucket}:`, error);
        res.status(500).type('application/xml').send(createS3Error('InternalError', 'An internal error occurred during bucket creation.', `/${bucket}`));
    }
}

/**
 * Handler for DeleteBucket (DELETE /:bucket).
 * Deletes a bucket only if it is empty.
 */
async function handleDeleteBucket(req, res) {
    const { bucket } = req;

    try {
        const dbPath = path.join(path.resolve(DB_ROOT), `${bucket}_metadata.db`);

        const exists = await fs.access(dbPath).then(() => true).catch(() => false);
        if (!exists) {
            return res.status(404).type('application/xml').send(createS3Error('NoSuchBucket', 'The specified bucket does not exist.', `/${bucket}`));
        }

        const db = getDB(bucket); // Synchronous
        const objectCount = db.prepare(`SELECT COUNT(*) as count FROM Objects`).get(); // Synchronous execution

        if (objectCount.count > 0) {
            return res.status(409).type('application/xml').send(createS3Error('BucketNotEmpty', 'The bucket you tried to delete is not empty.', `/${bucket}`));
        }

        // --- PHYSICAL_FILE CLEANUP ---
        if (STORAGE_MODE === 'PHYSICAL_FILE') {
            const bucketStoragePath = path.join(path.resolve(FILE_STORAGE_ROOT), bucket);
            await fs.rm(bucketStoragePath, { recursive: true, force: true }).catch(e => { // force: true will not throw if path doesn't exist
                if (e.code !== 'ENOENT') console.warn(`[Storage] Warning: Failed to remove file storage directory for ${bucket}:`, e.message);
            });
        }

        db.close();
        dbConnections.delete(bucket);
        await fs.unlink(dbPath);

        res.set('x-amz-id-2', crypto.randomUUID());
        res.set('x-amz-request-id', crypto.randomUUID());
        res.status(204).end();

    } catch (error) {
        console.error(`[Handler Error] Delete Bucket ${bucket}:`, error);
        res.status(500).type('application/xml').send(createS3Error('InternalError', 'Internal server error during delete bucket operation.', `/${bucket}`));
    }
}

/**
 * Handler for ListObjectsV2 (GET /:bucket).
 * This is a critical S3 operation that simulates a hierarchical file system.
 * - `prefix`: Filters results to keys that start with this string.
 * - `delimiter`: A character (usually '/') used to group keys. Keys containing the
 *   delimiter after the prefix are rolled up into a single `CommonPrefixes` entry,
 *   representing a "subfolder". Keys that do not contain the delimiter are returned
 *   as `Contents`, representing "files" in the current "folder".
 */
async function handleListObjects(req, res) {
    try {
        const { bucket } = req;
        const { prefix = '', delimiter = '', 'start-after': startAfter = '', 'continuation-token': token } = req.query;
        const maxKeys = req.query['max-keys'] === undefined ? 1000 : Number(req.query['max-keys']);
        if (![prefix, delimiter, startAfter].every(value => typeof value === 'string')
            || !Number.isInteger(maxKeys) || maxKeys < 0) {
            return res.status(400).type('application/xml').send(createS3Error('InvalidArgument', 'Invalid listing parameters.', req.path));
        }
        let after = startAfter;
        if (token !== undefined) {
            try {
                const decoded = JSON.parse(Buffer.from(token, 'base64url').toString());
                if (decoded.bucket !== bucket || decoded.prefix !== prefix || decoded.delimiter !== delimiter || typeof decoded.after !== 'string') throw new Error();
                after = decoded.after;
            } catch {
                return res.status(400).type('application/xml').send(createS3Error('InvalidArgument', 'Invalid continuation token.', req.path));
            }
        }
        const db = getDB(bucket);
        if (!db) return res.status(404).type('application/xml').send(createS3Error('NoSuchBucket', 'The specified bucket does not exist.', `/${bucket}`));
        // substr provides literal, case-sensitive prefix matching, including '%' and '_'.
        const objects = db.prepare('SELECT key, etag, size, lastModified FROM Objects WHERE substr(key, 1, length(?)) = ? ORDER BY key').all(prefix, prefix);
        const entries = new Map();
        for (const obj of objects) {
            const index = delimiter ? obj.key.indexOf(delimiter, prefix.length) : -1;
            const key = index < 0 ? obj.key : obj.key.slice(0, index + delimiter.length);
            if (Buffer.compare(Buffer.from(key), Buffer.from(after)) > 0) entries.set(key, index < 0 ? obj : null);
        }
        const limit = Math.min(maxKeys, 1000);
        const page = [...entries].slice(0, limit);
        const truncated = limit > 0 && entries.size > page.length;
        const nextToken = truncated ? Buffer.from(JSON.stringify({ bucket, prefix, delimiter, after: page.at(-1)[0] })).toString('base64url') : null;
        const listObjectsXml = XML({
            ListBucketResult: [
                { _attr: { xmlns: 'http://s3.amazonaws.com/doc/2006-03-01/' } },
                { Name: bucket }, { Prefix: prefix }, { Delimiter: delimiter },
                { KeyCount: page.length }, { MaxKeys: limit }, { IsTruncated: truncated },
                ...(token ? [{ ContinuationToken: token }] : []),
                ...(nextToken ? [{ NextContinuationToken: nextToken }] : []),
                ...page.map(([key, obj]) => obj ? { Contents: [
                    { Key: key }, { LastModified: obj.lastModified }, { ETag: obj.etag }, { Size: obj.size }, { StorageClass: 'STANDARD' }
                ] } : { CommonPrefixes: [{ Prefix: key }] })
            ]
        }, { declaration: true });

        res.set('x-amz-id-2', crypto.randomUUID());
        res.set('x-amz-request-id', crypto.randomUUID());
        res.status(200).type('application/xml').send(listObjectsXml);

    } catch (error) {
        console.error(`[Handler Error] List Objects ${req.bucket}:`, error);
        res.status(500).type('application/xml').send(createS3Error('InternalError', 'Failed to list objects from database.', `/${req.bucket}`));
    }
}

/**
 * Handler for PutObject (PUT /:bucket/:key).
 * Uploads an object to the specified bucket.
 */
async function handlePutObject(req, res) {
    const { bucket, key } = req;

    try {
        const db = getDB(bucket); // Synchronous
        if (!db) return res.status(404).type('application/xml').send(createS3Error('NoSuchBucket', 'The specified bucket does not exist.', `/${bucket}`));
        const bodyBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const bodySize = bodyBuffer ? bodyBuffer.length : 0;

        if (bodySize > MAX_FILE_SIZE_MB * 1024 * 1024) {
             return res.status(400).type('application/xml').send(createS3Error('EntityTooLarge', `Your proposed upload exceeds the maximum allowed object size (${MAX_FILE_SIZE_MB} MB).`, `/${bucket}/${key}`));
        }

        // Check Max Object Count
        const objectCount = db.prepare(`SELECT COUNT(*) as count FROM Objects`).get();
        if (objectCount.count >= MAX_OBJECT_COUNT && !db.preparedStatements.get.get(key)) {
            return res.status(507).type('application/xml').send(createS3Error('LimitExceeded', 'The maximum number of objects allowed has been reached.', `/${bucket}/${key}`));
        }

        const etag = bodySize > 0
            ? crypto.createHash('md5').update(bodyBuffer).digest('hex')
            : 'd41d8cd98f00b204e9800998ecf8427e'; // MD5 for empty content
        const contentType = req.headers['content-type'] || 'binary/octet-stream';
        const lastModified = new Date().toISOString();
        let dataStorageValue;
        const previousObject = db.preparedStatements.get.get(key);

        if (STORAGE_MODE === 'PHYSICAL_FILE') {
            const filePath = newObjectPath(bucket);

            await fs.mkdir(path.dirname(filePath), { recursive: true });
            await fs.writeFile(filePath, bodyBuffer);

            dataStorageValue = filePath;

        } else {
            // BASE64 SQLITE MODE (Default)
            dataStorageValue = bodyBuffer ? bodyBuffer.toString('base64') : '';
        }

        // Update Metadata in DB (Synchronous)
        try {
            db.preparedStatements.put.run(key, `"${etag}"`, bodySize, contentType, lastModified, dataStorageValue);
        } catch (error) {
            if (STORAGE_MODE === 'PHYSICAL_FILE') await fs.unlink(dataStorageValue).catch(() => {});
            throw error;
        }
        if (STORAGE_MODE === 'PHYSICAL_FILE' && previousObject) {
            await fs.unlink(previousObject.data_base64).catch(error => console.warn('File cleanup:', error.message));
        }

        res.set('ETag', `"${etag}"`);
        res.set('x-amz-id-2', crypto.randomUUID());
        res.set('x-amz-request-id', crypto.randomUUID());
        res.status(200).end();

    } catch (error) {
        console.error(`[Handler Error] Put Object ${bucket}/${key}:`, error);
        res.status(500).type('application/xml').send(createS3Error('InternalError', 'Failed to store object data.', `/${bucket}/${key}`));
    }
}

/**
 * Handler for GetObject (GET /:bucket/:key).
 * Retrieves an object's content and metadata.
 */
async function handleGetObject(req, res) {
    const { bucket, key } = req;

    try {
        const db = getDB(bucket); // Synchronous
        if (!db) return res.status(404).type('application/xml').send(createS3Error('NoSuchBucket', 'The specified bucket does not exist.', `/${bucket}`));
        const object = db.preparedStatements.get.get(key);

        if (!object) {
            return res.status(404).type('application/xml').send(createS3Error('NoSuchKey', 'The specified key does not exist.', `/${bucket}/${key}`));
        }

        let objectBuffer;

        if (STORAGE_MODE === 'PHYSICAL_FILE') {
            // PHYSICAL FILE MODE
            const filePath = object.data_base64;
            objectBuffer = await fs.readFile(filePath);
        } else {
            // BASE64 SQLITE MODE (Default)
            objectBuffer = Buffer.from(object.data_base64, 'base64');
        }

        // Send Response with S3 Headers
        res.setHeader('Content-Type', object.contentType);
        res.set('Content-Length', object.size);
        res.set('ETag', object.etag);
        res.set('Last-Modified', new Date(object.lastModified).toUTCString());
        res.set('x-amz-id-2', crypto.randomUUID());
        res.set('x-amz-request-id', crypto.randomUUID());

        res.set('Accept-Ranges', 'bytes');
        if (req.headers?.range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
            let start = match && match[1] ? Number(match[1]) : 0;
            let end = match && match[2] ? Number(match[2]) : object.size - 1;
            if (match && !match[1] && match[2]) {
                start = Math.max(0, object.size - Number(match[2]));
                end = object.size - 1;
            }
            end = Math.min(end, object.size - 1);
            if (!match || (!match[1] && !match[2]) || start > end || start >= object.size) {
                res.set('Content-Range', `bytes */${object.size}`);
                res.removeHeader('Content-Length');
                return res.status(416).type('application/xml').send(createS3Error('InvalidRange', 'The requested range is not satisfiable.', req.path));
            }
            res.set('Content-Range', `bytes ${start}-${end}/${object.size}`);
            res.set('Content-Length', end - start + 1);
            return res.status(206).send(objectBuffer.subarray(start, end + 1));
        }
        res.status(200).send(objectBuffer);

    } catch (error) {
        console.error(`[Handler Error] Get Object ${bucket}/${key}:`, error);
        res.status(500).type('application/xml').send(createS3Error('InternalError', 'Failed to retrieve object data.', `/${bucket}/${key}`));
    }
}

/**
 * Handler for HeadObject (HEAD /:bucket/:key).
 * Retrieves an object's metadata without its content.
 */
async function handleHeadObject(req, res) {
    const { bucket, key } = req;

    try {
        const db = getDB(bucket); // Synchronous
        if (!db) return res.status(404).type('application/xml').send(createS3Error('NoSuchBucket', 'The specified bucket does not exist.', `/${bucket}`));
        const object = db.preparedStatements.head.get(key);

        if (!object) {
            return res.status(404).type('application/xml').send(createS3Error('NoSuchKey', 'The specified key does not exist.', `/${bucket}/${key}`));
        }

        // Send Response with S3 Headers (no Body)
        res.setHeader('Content-Type', object.contentType);
        res.set('Content-Length', object.size);
        res.set('ETag', object.etag);
        res.set('Last-Modified', new Date(object.lastModified).toUTCString());
        res.set('x-amz-id-2', crypto.randomUUID());
        res.set('x-amz-request-id', crypto.randomUUID());

        res.status(200).send();

    } catch (error) {
        console.error(`[Handler Error] Head Object ${bucket}/${key}:`, error);
        res.status(500).type('application/xml').send(createS3Error('InternalError', 'Failed to retrieve object metadata.', `/${bucket}/${key}`));
    }
}

/**
 * Handler for DeleteObject (DELETE /:bucket/:key).
 * Deletes a single object.
 */
async function handleDeleteObject(req, res) {
    const { bucket, key } = req;

    try {
        const dbPath = path.join(path.resolve(DB_ROOT), `${bucket}_metadata.db`);
        if (!await fs.access(dbPath).then(() => true).catch(() => false)) {
            return res.status(404).type('application/xml').send(createS3Error('NoSuchBucket', 'The specified bucket does not exist.', `/${bucket}`));
        }

        const db = getDB(bucket); // Synchronous
        const deletePromises = [];

        // --- PHYSICAL_FILE CLEANUP ---
        if (STORAGE_MODE === 'PHYSICAL_FILE') {
            const object = db.prepare(`SELECT data_base64 FROM Objects WHERE key = ?`).get(key);

            if (object && object.data_base64) {
                const unlinkPromise = fs.unlink(object.data_base64).catch(e => {
                    if (e.code !== 'ENOENT') {
                        console.warn(`[Storage] Warning: Failed to delete physical file for key ${key}:`, e.message);
                    }
                });
                deletePromises.push(unlinkPromise);
            }
        }

        // Delete metadata (Synchronous)
        db.preparedStatements.delete.run(key);
        await Promise.all(deletePromises);
        res.set('x-amz-id-2', crypto.randomUUID());
        res.set('x-amz-request-id', crypto.randomUUID());
        res.status(204).send();

    } catch (error) {
        console.error(`[Handler Error] Delete Object ${bucket}/${key}:`, error);
        res.status(500).type('application/xml').send(createS3Error('InternalError', 'Failed to delete object.', `/${bucket}/${key}`));
    }
}

/**
 * Handler for the web-based Admin GUI.
 * Serves the `s3lite_admin.html` file.
 */
async function handleAdminPage(req, res) {
    const adminFilePath = path.join(__dirname, 's3lite_admin.html');

    try {
        // Serve the HTML file from the disk
        const htmlContent = await fs.readFile(adminFilePath, 'utf8');
        res.set('Content-Type', 'text/html').status(200).send(htmlContent);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return res.status(404).send('S3Lite Admin GUI file (s3lite_admin.html) not found. Please ensure it is in the server directory.');
        }
        console.error('Error serving admin GUI:', error);
        res.status(500).send('Internal Server Error while loading Admin GUI.');
    }
}

// --- S3Lite Custom API Handlers ---

/**
 * Handles renaming an object or a "folder" (prefix).
 * This is a custom, non-S3-standard API endpoint.
 * It simulates a rename by performing a COPY followed by a DELETE.
 */
async function handleRenameObject(req, res) {
    const { bucket, sourceKey, destinationKey } = req.body || {};
    return runBatch(bucket, 'move', [{ sourceKey, destinationKey }], res);
}

async function handleBatchOperation(req, res) {
    const { bucket, action, operations } = req.body || {};
    return runBatch(bucket, action, operations, res);
}

async function runBatch(bucket, action, operations, res) {
    if (!validBucket(bucket) || !['copy', 'move'].includes(action) || !Array.isArray(operations)
        || operations.length === 0 || operations.some(op => !op || !validKey(op.sourceKey) || !validKey(op.destinationKey)
            || op.sourceKey === op.destinationKey
            || (op.sourceKey.endsWith('/') && (!op.destinationKey.endsWith('/') || op.destinationKey.startsWith(op.sourceKey))))) {
        return res.status(400).json({ error: 'Invalid bucket, action, source or destination.' });
    }
    const db = getDB(bucket);
    if (!db) return res.status(404).json({ error: 'The specified bucket does not exist.' });
    const staged = [];
    try {
        // Snapshot all sources before changing any key; validate the whole batch first.
        const plan = [];
        const destinations = new Set();
        const sources = new Set();
        for (const { sourceKey, destinationKey } of operations) {
            const objects = sourceKey.endsWith('/')
                ? db.prepare('SELECT * FROM Objects WHERE substr(key, 1, length(?)) = ?').all(sourceKey, sourceKey)
                : [db.preparedStatements.get.get(sourceKey)].filter(Boolean);
            if (!objects.length) return res.status(404).json({ error: `Source '${sourceKey}' not found.` });
            for (const obj of objects) {
                const key = destinationKey + obj.key.slice(sourceKey.length);
                if (!validKey(key) || destinations.has(key) || sources.has(obj.key)) {
                    return res.status(400).json({ error: 'Overlapping operations or invalid destination.' });
                }
                destinations.add(key);
                sources.add(obj.key);
                plan.push({ obj, key });
            }
        }
        if ([...destinations].some(key => sources.has(key))) {
            return res.status(400).json({ error: 'Destinations must not overlap source keys.' });
        }
        const count = db.prepare('SELECT COUNT(*) as count FROM Objects').get().count;
        const added = plan.filter(item => !db.preparedStatements.get.get(item.key)).length;
        if (count + added - (action === 'move' ? sources.size : 0) > MAX_OBJECT_COUNT) {
            return res.status(409).json({ error: 'Maximum object count exceeded.' });
        }
        for (const item of plan) {
            item.storage = item.obj.data_base64;
            if (STORAGE_MODE === 'PHYSICAL_FILE') {
                item.storage = newObjectPath(bucket);
                await fs.mkdir(path.dirname(item.storage), { recursive: true });
                staged.push(item.storage);
                await fs.copyFile(item.obj.data_base64, item.storage);
            }
        }
        const obsolete = [];
        db.transaction(() => {
            for (const { obj, key, storage } of plan) {
                const previous = db.preparedStatements.get.get(key);
                if (previous) obsolete.push(previous.data_base64);
                db.preparedStatements.put.run(key, obj.etag, obj.size, obj.contentType, new Date().toISOString(), storage);
                if (action === 'move') {
                    db.preparedStatements.delete.run(obj.key);
                    obsolete.push(obj.data_base64);
                }
            }
        })();
        staged.length = 0;
        if (STORAGE_MODE === 'PHYSICAL_FILE') {
            await Promise.all(obsolete.map(file => fs.unlink(file).catch(error => console.warn('File cleanup:', error.message))));
        }
        res.status(200).json({ message: `Successfully performed ${action} on ${plan.length} objects.` });
    } catch (error) {
        await Promise.all(staged.map(file => fs.unlink(file).catch(() => {})));
        console.error('Batch operation:', error);
        res.status(500).json({ error: 'Failed to perform batch operation.' });
    }
}

// --- EXPRESS APPLICATION SETUP ---
const app = express();

app.disable('x-powered-by');
app.get('/_health', (req, res) => res.json({ status: 'ok' }));
app.get('/_admin', handleAdminPage);
app.use(authMiddleware);
app.post('/_rename', express.json({ limit: '1mb' }), handleRenameObject);
app.post('/_batch', express.json({ limit: '1mb' }), handleBatchOperation);
app.use(express.raw({ type: () => true, limit: `${MAX_FILE_SIZE_MB}mb` }));

// 2. Path Resolution Middleware (extracts bucket/key)
app.use(s3PathResolver);

// 3. S3 API Routing

// Root operations
app.get('/', handleListBuckets);

// Bucket operations
app.head('/:bucket', handleHeadBucket);
app.get('/:bucket', handleListObjects);
app.put('/:bucket', handleCreateBucket);
app.delete('/:bucket', handleDeleteBucket);

// Object operations
app.head(/^\/([^/]+)\/(.+)$/, handleHeadObject);
app.get(/^\/([^/]+)\/(.+)$/, handleGetObject);
app.put(/^\/([^/]+)\/(.+)$/, handlePutObject);
app.delete(/^\/([^/]+)\/(.+)$/, handleDeleteObject);


// Error Handling (404 for unmatched routes)
app.use((req, res) => {
    res.status(404).type('application/xml').send(createS3Error('NoSuchKey', 'The specified key/resource does not exist.', req.path));
});

// Return protocol errors as XML, including parser and URI failures.
app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const tooLarge = error.type === 'entity.too.large';
    const status = tooLarge ? 413 : (error.status || 500);
    res.status(status).type('application/xml').send(createS3Error(
        tooLarge ? 'EntityTooLarge' : status === 400 ? 'InvalidRequest' : 'InternalError',
        tooLarge ? 'Object exceeds configured size limit.' : 'Unable to process request.', req.path));
});

async function startServer(port = PORT, host = process.env.HOST || '0.0.0.0') {
    await initializeTemplateDB();
    if (STORAGE_MODE === 'PHYSICAL_FILE') await fs.mkdir(path.resolve(FILE_STORAGE_ROOT), { recursive: true });
    return new Promise((resolve, reject) => {
        const server = app.listen(port, host, error => error ? reject(error) : resolve(server));
        server.once('error', reject);
    });
}

if (require.main === module) {
    startServer().then(server => {
        console.log(`S3Lite listening on port ${server.address().port} (${STORAGE_MODE})`);
        console.log(`Admin: http://localhost:${server.address().port}/_admin`);
        const shutdown = () => {
            server.close(() => { closeDBConnections(); });
        };
        process.once('SIGINT', shutdown);
        process.once('SIGTERM', shutdown);
    }).catch(error => {
        console.error('Failed to start S3Lite:', error.message);
        process.exitCode = 1;
    });
}

module.exports = { app, startServer, closeDBConnections, handleCreateBucket, handlePutObject, handleGetObject, handleDeleteBucket };
