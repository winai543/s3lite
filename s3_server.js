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
const bodyParser = require('body-parser');
const dotenv = require('dotenv');
const fs = require('fs/promises'); // Use fs/promises for async operations
const fsSync = require('fs'); // Use fsSync for synchronous operations (required by better-sqlite3)
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3'); // Synchronous DB library
const XML = require('xml'); // Library for generating XML responses

// Load environment variables from .env file
dotenv.config();

// --- Configuration ---
const PORT = process.env.PORT || 9000;
const DB_ROOT = process.env.DB_ROOT || 'db_data'; // Folder for SQLite metadata files
const VALID_ACCESS_KEY_ID = process.env.ACCESS_KEY_ID || 'test-access-key';
const VALID_SECRET_ACCESS_KEY = process.env.SECRET_ACCESS_KEY || 'test-secret-key'; 
const TEMPLATE_DB_NAME = 'template.db'; // Name of the schema template file

// Limits
const MAX_FILE_SIZE_MB = parseInt(process.env.MAX_FILE_SIZE_MB) || 100;
const MAX_OBJECT_COUNT = parseInt(process.env.MAX_OBJECT_COUNT) || 10000;
const STORAGE_MODE = process.env.STORAGE_MODE || 'BASE64_SQLITE'; // BASE64_SQLITE or PHYSICAL_FILE
const FILE_STORAGE_ROOT = process.env.FILE_STORAGE_ROOT || 'file_storage_data'; // Folder for file content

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
        
        // Check if file exists (for logging purposes)
        let isNew = false;
        if (!fsSync.existsSync(dbPath)) {
            isNew = true;
        }
        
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
    const segments = req.path.split('/').filter(s => s.length > 0);
    
    if (segments.length === 0) {
        req.bucket = null; // Root
        req.key = null;
        return next();
    }

    req.bucket = decodeURIComponent(segments[0]);
    req.key = segments.length > 1 ? decodeURIComponent(segments.slice(1).join('/')) : null;
    
    next();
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

        // Check Max Bucket Count (simple file count of DBs)
        const currentBuckets = (await fs.readdir(absoluteDbRoot).catch(() => [])).filter(f => f.endsWith('_metadata.db')).length;
        if (currentBuckets >= MAX_OBJECT_COUNT) {
             return res.status(507).type('application/xml').send(createS3Error('StorageLimitExceeded', 'Maximum bucket count reached', `/${bucket}`));
        }
        
        // Copy the template file
        await fs.copyFile(templateDbPath, dbPath);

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
            return res.status(204).end(); // S3 returns 204 even if the bucket doesn't exist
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
        
        // Close and delete DB file
        try {
            db.close(); 
            dbConnections.delete(bucket);
            await fs.unlink(dbPath); // Async file deletion
        } catch (e) {
            console.error(`[DB] Warning: Could not close/delete DB file for ${bucket}:`, e.message);
        }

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
        const { prefix = '', delimiter = '' } = req.query;

        const db = getDB(bucket); // getDB handles existence checks
        if (!db) return res.status(404).type('application/xml').send(createS3Error('NoSuchBucket', 'The specified bucket does not exist.', `/${bucket}`));

        const objects = db.prepare(`SELECT key, etag, size, lastModified FROM Objects WHERE key LIKE ? ORDER BY key ASC`).all(`${prefix}%`);

        const contents = [];
        const commonPrefixes = new Set();

        if (delimiter) {
            for (const obj of objects) {
                const keySuffix = obj.key.substring(prefix.length);
                const delimiterIndex = keySuffix.indexOf(delimiter);

                if (delimiterIndex !== -1) {
                    // This is a "subfolder"
                    const commonPrefix = prefix + keySuffix.substring(0, delimiterIndex + 1);
                    commonPrefixes.add(commonPrefix);
                } else if (keySuffix.length > 0) {
                    // This is a file in the current "folder"
                    contents.push(obj);
                }
            }
        } else {
            // No delimiter, just list all matching objects
            contents.push(...objects);
        }

        const listObjectsXml = XML({
            ListBucketResult: [
                { Name: bucket },
                { Prefix: prefix },
                { Delimiter: delimiter },
                { KeyCount: contents.length + commonPrefixes.size },
                { MaxKeys: 1000 },
                { IsTruncated: false },
                ...Array.from(commonPrefixes).map(p => ({
                    CommonPrefixes: [
                        { Prefix: p }
                    ]
                })),
                ...contents.map(obj => ({
                    Contents: [
                        { Key: obj.key },
                        { LastModified: obj.lastModified },
                        { ETag: `"${obj.etag}"` },
                        { Size: obj.size },
                        { Owner: [{ ID: VALID_ACCESS_KEY_ID }, { DisplayName: 'TestUser' }] },
                    ]
                }))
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
        const bodyBuffer = req.body;
        const bodySize = bodyBuffer ? bodyBuffer.length : 0;
        
        if (bodySize > MAX_FILE_SIZE_MB * 1024 * 1024) {
             return res.status(400).type('application/xml').send(createS3Error('EntityTooLarge', `Your proposed upload exceeds the maximum allowed object size (${MAX_FILE_SIZE_MB} MB).`, `/${bucket}/${key}`));
        }

        // Check Max Object Count
        const objectCount = db.prepare(`SELECT COUNT(*) as count FROM Objects`).get();
        if (objectCount.count >= MAX_OBJECT_COUNT) {
            return res.status(507).type('application/xml').send(createS3Error('LimitExceeded', 'The maximum number of objects allowed has been reached.', `/${bucket}/${key}`));
        }

        // TODO: Implement multipart uploads for files larger than MAX_FILE_SIZE_MB.
        const etag = bodySize > 0 
            ? crypto.createHash('md5').update(bodyBuffer).digest('hex') 
            : 'd41d8cd98f00b204e9800998ecf8427e'; // MD5 for empty content
        const contentType = req.headers['content-type'] || 'binary/octet-stream';
        const lastModified = new Date().toISOString();
        let dataStorageValue; 

        if (STORAGE_MODE === 'PHYSICAL_FILE') {
            const absoluteStorageRoot = path.resolve(FILE_STORAGE_ROOT);
            const bucketStoragePath = path.join(absoluteStorageRoot, bucket);
            const filePath = path.join(bucketStoragePath, key);
            
            await fs.mkdir(path.dirname(filePath), { recursive: true });
            await fs.writeFile(filePath, bodyBuffer);

            dataStorageValue = filePath; 

        } else {
            // BASE64 SQLITE MODE (Default)
            dataStorageValue = bodyBuffer ? bodyBuffer.toString('base64') : '';
        }
        
        // Update Metadata in DB (Synchronous)
        db.preparedStatements.put.run(key, `"${etag}"`, bodySize, contentType, lastModified, dataStorageValue);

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

        // TODO: Support `Range` header for partial content downloads.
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
        res.set('Content-Type', object.contentType);
        res.set('Content-Length', object.size);
        res.set('ETag', object.etag);
        res.set('Last-Modified', new Date(object.lastModified).toUTCString());
        res.set('x-amz-id-2', crypto.randomUUID());
        res.set('x-amz-request-id', crypto.randomUUID());
        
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
        res.set('Content-Type', object.contentType);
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
            return res.status(204).end(); // S3 returns 204 even if the bucket doesn't exist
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
    const { bucket, sourceKey, destinationKey } = req.body;

    if (!bucket || !sourceKey || !destinationKey) {
        return res.status(400).json({ error: 'Missing bucket, sourceKey, or destinationKey in request body.' });
    }

    try {
        const db = getDB(bucket);
        if (!db) {
            return res.status(404).json({ error: 'The specified bucket does not exist.' });
        }

        // Prevent renaming to the same key
        if (sourceKey === destinationKey) {
            return res.status(400).json({ error: 'Source and destination keys cannot be the same.' });
        }

        const isFolderRename = sourceKey.endsWith('/');

        if (isFolderRename) {
            // TODO: Add transactional integrity for folder renames. If one file fails, the whole operation should roll back.
            // --- FOLDER RENAME LOGIC ---
            if (!destinationKey.endsWith('/')) {
                return res.status(400).json({ error: 'Destination key for a folder must end with /' });
            }

            const listObjectsStatement = db.prepare(`SELECT * FROM Objects WHERE key LIKE ?`);
            const objectsToMove = listObjectsStatement.all(`${sourceKey}%`);

            if (objectsToMove.length === 0) {
                // If the folder "object" itself exists (e.g. an empty folder placeholder), move it.
                const folderObject = db.preparedStatements.get.get(sourceKey);
                if (folderObject) objectsToMove.push(folderObject);
            }

            const movePromises = objectsToMove.map(async (obj) => {
                const newKey = obj.key.replace(sourceKey, destinationKey);
                await performCopyAndDelete(db, bucket, obj.key, newKey);
            });

            await Promise.all(movePromises);

        } else {
            // --- SINGLE FILE RENAME LOGIC ---
            await performCopyAndDelete(db, bucket, sourceKey, destinationKey);
        }

        res.status(200).json({ message: `Successfully renamed '${sourceKey}' to '${destinationKey}'.` });

    } catch (error) {
        console.error(`[Handler Error] Rename Object ${bucket}/${sourceKey}:`, error);
        res.status(500).json({ error: 'Internal server error during rename operation.', details: error.message });
    }
}

/**
 * Handles batch operations like copy and move.
 * This is a custom, non-S3-standard API endpoint used by the admin GUI
 * for "cut/paste" and "copy/paste" functionality.
 */
async function handleBatchOperation(req, res) {
    const { bucket, action, operations } = req.body;

    if (!bucket || !action || !Array.isArray(operations)) {
        return res.status(400).json({ error: 'Missing bucket, action, or operations in request body.' });
    }

    try {
        const db = getDB(bucket);
        if (!db) {
            return res.status(404).json({ error: 'The specified bucket does not exist.' });
        }

        const allPromises = [];

        // TODO: Add transactional integrity. If one operation fails, others should be rolled back.
        for (const op of operations) {
            const { sourceKey, destinationKey } = op;
            if (!sourceKey || !destinationKey) continue;

            const isFolder = sourceKey.endsWith('/');

            if (isFolder) {
                // Find all objects under the source prefix
                const objectsToProcess = db.prepare(`SELECT * FROM Objects WHERE key LIKE ?`).all(`${sourceKey}%`);
                if (objectsToProcess.length === 0) {
                    const folderObject = db.preparedStatements.get.get(sourceKey);
                    if (folderObject) objectsToProcess.push(folderObject);
                }

                for (const obj of objectsToProcess) {
                    const newKey = obj.key.replace(sourceKey, destinationKey);
                    if (action === 'move') {
                        allPromises.push(performCopyAndDelete(db, bucket, obj.key, newKey));
                    } else { // copy
                        allPromises.push(performCopy(db, bucket, obj.key, newKey));
                    }
                }
            } else {
                // Single file operation
                if (action === 'move') {
                    allPromises.push(performCopyAndDelete(db, bucket, sourceKey, destinationKey));
                } else { // copy
                    allPromises.push(performCopy(db, sourceKey, destinationKey));
                }
            }
        }

        await Promise.all(allPromises);

        res.status(200).json({ message: `Successfully performed ${action} on ${operations.length} items.` });

    } catch (error) {
        console.error(`[Handler Error] Batch Operation (${action}) on bucket ${bucket}:`, error);
        res.status(500).json({ error: 'Internal server error during batch operation.', details: error.message });
    }
}

/**
 * Helper to perform the actual copy and delete operations for a single object (a "move").
 * This is the atomic unit for rename and move batch operations.
 */
async function performCopyAndDelete(db, bucket, sourceKey, destinationKey) {
    const sourceObject = db.preparedStatements.get.get(sourceKey);
    if (!sourceObject) {
        throw new Error(`Source key '${sourceKey}' not found.`);
    }

    let newStorageValue = sourceObject.data_base64;
    if (STORAGE_MODE === 'PHYSICAL_FILE') {
        const newFilePath = path.join(path.resolve(FILE_STORAGE_ROOT), bucket, destinationKey);
        await fs.mkdir(path.dirname(newFilePath), { recursive: true });
        await fs.copyFile(sourceObject.data_base64, newFilePath);
        newStorageValue = newFilePath;
    }

    db.transaction(() => {
        db.preparedStatements.put.run(destinationKey, sourceObject.etag, sourceObject.size, sourceObject.contentType, new Date().toISOString(), newStorageValue);
        db.preparedStatements.delete.run(sourceKey);
    })();

    if (STORAGE_MODE === 'PHYSICAL_FILE') {
        await fs.unlink(sourceObject.data_base64).catch(e => {
            if (e.code !== 'ENOENT') console.warn(`[Storage] Warning: Failed to delete old physical file for key ${sourceKey}:`, e.message);
        });
    }
}

/**
 * Helper to perform a copy operation for a single object (without deleting the source).
 * This is the atomic unit for copy batch operations.
 */
async function performCopy(db, bucket, sourceKey, destinationKey) {
    const sourceObject = db.preparedStatements.get.get(sourceKey);
    if (!sourceObject) {
        throw new Error(`Source key '${sourceKey}' not found.`);
    }

    let newStorageValue = sourceObject.data_base64;
    if (STORAGE_MODE === 'PHYSICAL_FILE') {
        const newFilePath = path.join(path.resolve(FILE_STORAGE_ROOT), bucket, destinationKey);
        await fs.mkdir(path.dirname(newFilePath), { recursive: true });
        await fs.copyFile(sourceObject.data_base64, newFilePath);
        newStorageValue = newFilePath;
    }

    // Only insert, don't delete source
    db.preparedStatements.put.run(destinationKey, sourceObject.etag, sourceObject.size, sourceObject.contentType, new Date().toISOString(), newStorageValue);
}


// --- EXPRESS APPLICATION SETUP ---
const app = express();

// Body Parser for S3 PUT (must be before the path resolver to get raw buffer)
// Enforce configured Max File Size
app.use(express.raw({ 
    type: '*/*',
    limit: `${MAX_FILE_SIZE_MB}mb` 
})); 

// JSON Body Parser for custom admin routes
app.use(express.json({ limit: '1mb' }));

// --- Management GUI & Custom API Routes ---
app.get('/_admin', handleAdminPage);
app.post('/_rename', handleRenameObject); // Custom endpoint for renaming
app.post('/_batch', handleBatchOperation); // Custom endpoint for copy/move

// TODO: Add a logging middleware (like morgan) to log all incoming S3 API requests.
// --- S3 API Middleware & Routing ---
app.use(authMiddleware);

// 2. Path Resolution Middleware (extracts bucket/key)
app.use(s3PathResolver);

// 3. S3 API Routing

// Root operations
app.get('/', handleListBuckets);

// Bucket operations
app.get('/:bucket', handleListObjects);
app.put('/:bucket', handleCreateBucket);
app.delete('/:bucket', handleDeleteBucket);
app.head('/:bucket', handleHeadBucket);

// Object operations
app.get('/:bucket/:key(*)', handleGetObject);
app.put('/:bucket/:key(*)', handlePutObject);
app.head('/:bucket/:key(*)', handleHeadObject);
app.delete('/:bucket/:key(*)', handleDeleteObject);


// Error Handling (404 for unmatched routes)
app.use((req, res) => {
    res.status(404).type('application/xml').send(createS3Error('NoSuchKey', 'The specified key/resource does not exist.', req.path));
});

// Start Server
const server = app.listen(PORT, async () => {
    // Initialize Template DB before logging server info
    await initializeTemplateDB();
    if (STORAGE_MODE === 'PHYSICAL_FILE') {
        await fs.mkdir(path.resolve(FILE_STORAGE_ROOT), { recursive: true });
    }

    // --- Stylish Server Startup Log ---
    const boxWidth = 65;
    const hline = '─'.repeat(boxWidth);
    const bold = (text) => `\x1b[1m${text}\x1b[0m`;
    const green = (text) => `\x1b[32m${text}\x1b[0m`;
    const cyan = (text) => `\x1b[36m${text}\x1b[0m`;
    const yellow = (text) => `\x1b[33m${text}\x1b[0m`;
    const grey = (text) => `\x1b[90m${text}\x1b[0m`;

    const printLine = (text = '') => {
        const padding = boxWidth - text.replace(/\x1b\[[0-9;]*m/g, '').length - 1;
        console.log(`│ ${text}${' '.repeat(padding > 0 ? padding : 0)}│`);
    };

    console.log(grey(`\n┌${hline}┐`));
    printLine();
    printLine(`  ${bold(green('🚀 S3Lite Server is running!'))}`);
    printLine();
    printLine(`  - ${bold('Listening on:')}   ${cyan(`http://localhost:${PORT}`)}`);
    printLine(`  - ${bold('Admin GUI:')}      ${cyan(`http://localhost:${PORT}/_admin`)}`);
    printLine();
    console.log(grey(`├${hline}┤`));
    printLine(`  ${bold('Configuration:')}`);
    printLine(`  - Storage Mode:      ${yellow(STORAGE_MODE)}`);
    printLine(`  - DB Root:           ${yellow(DB_ROOT)}`);
    if (STORAGE_MODE === 'PHYSICAL_FILE') {
        printLine(`  - File Storage Root: ${yellow(FILE_STORAGE_ROOT)}`);
    }
    printLine(`  - Max File Size:     ${yellow(`${MAX_FILE_SIZE_MB} MB`)}`);
    printLine(`  - Max Objects:       ${yellow(MAX_OBJECT_COUNT)}`);
    printLine();
    console.log(grey(`└${hline}┘\n`));
    // TODO: Implement bucket policies for more granular access control.
});

// Graceful Shutdown
process.on('SIGINT', () => {
    console.log('\n[Server] Received SIGINT signal. Shutting down gracefully...');
    server.close(() => {
        closeDBConnections();
        console.log('[Server] Server shut down.');
        process.exit(0);
    });
});
