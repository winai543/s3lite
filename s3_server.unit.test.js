// s3_server.unit.test.js
// Unit tests for individual handler functions in s3_server.js

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

// Mock dependencies before importing the module under test
jest.mock('fs/promises');
jest.mock('better-sqlite3');

process.env.STORAGE_MODE = 'BASE64_SQLITE';
const Database = require('better-sqlite3');
const {
    closeDBConnections,
    handleCreateBucket,
    handlePutObject,
    handleGetObject,
    handleDeleteBucket
} = require('./s3_server.js');

// --- Mock Setup ---

// Mock Express request and response objects
const getMockRes = () => {
    const res = {};
    res.status = jest.fn().mockReturnValue(res);
    res.send = jest.fn().mockReturnValue(res);
    res.type = jest.fn().mockReturnValue(res);
    res.set = jest.fn().mockReturnValue(res);
    res.setHeader = jest.fn().mockReturnValue(res);
    res.end = jest.fn().mockReturnValue(res);
    return res;
};

const mockDbInstances = new Map();

// Mock the Database constructor and its methods
const getMockDb = (bucket) => {
    if (mockDbInstances.has(bucket)) {
        return mockDbInstances.get(bucket);
    }

    const mockDb = {
        prepare: jest.fn().mockReturnThis(),
        get: jest.fn(),
        run: jest.fn(),
        all: jest.fn(),
        pragma: jest.fn(),
        transaction: jest.fn(fn => fn),
        exec: jest.fn(),
        close: jest.fn(),
        preparedStatements: {
            put: { run: jest.fn() },
            get: { get: jest.fn() },
            head: { get: jest.fn() },
            delete: { run: jest.fn() },
        }
    };
    // Make `prepare` chainable and return specific mocks for different queries
    mockDb.prepare.mockImplementation((sql) => {
        if (sql.includes('COUNT(*)')) {
            return { get: mockDb.get };
        }
        if (sql.includes('SELECT * FROM Objects')) {
            return { all: mockDb.all };
        }
        return mockDb;
    });

    mockDbInstances.set(bucket, mockDb);
    return mockDb;
};

Database.mockImplementation((dbPath) => {
    // Extract bucket name from path for simplicity in tests
    const bucketMatch = path.basename(dbPath).match(/^(.*?)_metadata\.db$/);
    const bucket = bucketMatch ? bucketMatch[1] : 'default';
    return getMockDb(bucket);
});


describe('S3 Server Unit Tests', () => {

    beforeEach(() => {
        // Clear all mocks before each test
        closeDBConnections();
        jest.clearAllMocks();
        jest.spyOn(require('fs'), 'existsSync').mockReturnValue(true);
        mockDbInstances.clear();
        // Set default mock for fs.access to resolve (file exists)
        fs.access.mockResolvedValue(undefined);
    });

    // --- Bucket Operations ---

    describe('handleCreateBucket', () => {
        it('should create a new bucket by copying the template', async () => {
            const req = { bucket: 'new-bucket' };
            const res = getMockRes();

            // Simulate bucket does not exist
            fs.access.mockRejectedValueOnce({ code: 'ENOENT' });
            fs.readdir.mockResolvedValue([]); // No other buckets

            await handleCreateBucket(req, res);

            expect(fs.copyFile).toHaveBeenCalledWith(
                expect.stringContaining('template.db'),
                expect.stringContaining('new-bucket_metadata.db'),
                require('fs').constants.COPYFILE_EXCL
            );
            expect(res.status).toHaveBeenCalledWith(200);
            expect(res.end).toHaveBeenCalled();
        });

        it('should return 200 if the bucket already exists', async () => {
            const req = { bucket: 'existing-bucket' };
            const res = getMockRes();

            // Simulate bucket exists
            fs.access.mockResolvedValue(undefined);

            await handleCreateBucket(req, res);

            expect(fs.copyFile).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(200);
            expect(res.end).toHaveBeenCalled();
        });
    });

    describe('handleDeleteBucket', () => {
        it('should fail to delete a non-empty bucket', async () => {
            const req = { bucket: 'non-empty-bucket' };
            const res = getMockRes();
            const mockDb = getMockDb('non-empty-bucket');

            // Simulate bucket is not empty
            mockDb.get.mockReturnValue({ count: 1 });

            await handleDeleteBucket(req, res);

            expect(mockDb.prepare).toHaveBeenCalledWith('SELECT COUNT(*) as count FROM Objects');
            expect(res.status).toHaveBeenCalledWith(409);
            expect(res.send).toHaveBeenCalledWith(expect.stringContaining('BucketNotEmpty'));
        });

        it('should successfully delete an empty bucket', async () => {
            const req = { bucket: 'empty-bucket' };
            const res = getMockRes();
            const mockDb = getMockDb('empty-bucket');

            // Simulate bucket is empty
            mockDb.get.mockReturnValue({ count: 0 });

            await handleDeleteBucket(req, res);

            expect(mockDb.close).toHaveBeenCalled();
            expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining('empty-bucket_metadata.db'));
            expect(res.status).toHaveBeenCalledWith(204);
            expect(res.end).toHaveBeenCalled();
        });
    });

    // --- Object Operations ---

    describe('handlePutObject', () => {
        it('should put an object and update metadata', async () => {
            const bucket = 'test-bucket';
            const key = 'test.txt';
            const content = 'hello world';
            const req = {
                bucket,
                key,
                body: Buffer.from(content),
                headers: { 'content-type': 'text/plain' }
            };
            const res = getMockRes();
            const mockDb = getMockDb(bucket);

            // Simulate object count is not exceeded
            mockDb.get.mockReturnValue({ count: 0 });

            await handlePutObject(req, res);

            expect(mockDb.preparedStatements.put.run).toHaveBeenCalledWith(
                key,
                expect.any(String), // etag
                content.length,
                'text/plain',
                expect.any(String), // lastModified
                Buffer.from(content).toString('base64') // data
            );
            expect(res.status).toHaveBeenCalledWith(200);
            expect(res.set).toHaveBeenCalledWith('ETag', expect.any(String));
        });
    });

    describe('handleGetObject', () => {
        it('should get an object and return its content', async () => {
            const bucket = 'test-bucket';
            const key = 'test.txt';
            const content = 'hello world';
            const req = { bucket, key };
            const res = getMockRes();
            const mockDb = getMockDb(bucket);

            const mockObject = {
                key,
                etag: `"${crypto.createHash('md5').update(content).digest('hex')}"`,
                size: content.length,
                contentType: 'text/plain',
                lastModified: new Date().toISOString(),
                data_base64: Buffer.from(content).toString('base64')
            };
            mockDb.preparedStatements.get.get.mockReturnValue(mockObject);

            await handleGetObject(req, res);

            expect(mockDb.preparedStatements.get.get).toHaveBeenCalledWith(key);
            expect(res.status).toHaveBeenCalledWith(200);
            expect(res.send).toHaveBeenCalledWith(Buffer.from(content));
            expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/plain');
            expect(res.set).toHaveBeenCalledWith('Content-Length', content.length);
        });
    });
});
