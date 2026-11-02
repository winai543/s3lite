// s3_server.test.js
// This file tests the S3 server implementation by acting as a client (using AWS SDK).
// Each storage mode runs its own server against an isolated temporary directory.

const { S3Client, CreateBucketCommand, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListBucketsCommand, HeadObjectCommand, DeleteBucketCommand, ListObjectsV2Command, HeadBucketCommand } = require('@aws-sdk/client-s3');
const path = require('path');
const fs = require('fs/promises');

const os = require('os');
const TEST_BUCKET = 'client-test-bucket-for-jest';
const TEST_KEY_FILE = 'documents/test-report.pdf';
const TEST_KEY_IMAGE = 'assets/logo.png';
const TEST_CREDENTIALS = { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' };
let client, invalidClient, server, root, endpoint, closeDBConnections;

// Sample data to upload (as Buffer)
const testData = Buffer.from("This is the test content for the S3-compatible server.", 'utf8');

describe.each(['BASE64_SQLITE', 'PHYSICAL_FILE'])('%s S3 integration', mode => {
    beforeAll(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 's3lite-test-'));
        process.env.DB_ROOT = path.join(root, 'db');
        process.env.FILE_STORAGE_ROOT = path.join(root, 'files');
        process.env.STORAGE_MODE = mode;
        process.env.ACCESS_KEY_ID = TEST_CREDENTIALS.accessKeyId;
        process.env.SECRET_ACCESS_KEY = TEST_CREDENTIALS.secretAccessKey;
        process.env.MAX_FILE_SIZE_MB = '1';
        process.env.MAX_OBJECT_COUNT = '10';
        jest.resetModules();
        const service = require('./s3_server');
        closeDBConnections = service.closeDBConnections;
        server = await service.startServer(0, '127.0.0.1');
        endpoint = `http://127.0.0.1:${server.address().port}`;
        const config = { region: 'us-east-1', endpoint, forcePathStyle: true, credentials: TEST_CREDENTIALS };
        client = new S3Client(config);
        invalidClient = new S3Client({ ...config, credentials: { accessKeyId: 'invalid-key', secretAccessKey: 'invalid-secret' } });
    });
    afterAll(async () => {
        client?.destroy();
        invalidClient?.destroy();
        if (server) await new Promise(resolve => server.close(resolve));
        closeDBConnections?.();
        if (root) await fs.rm(root, { recursive: true, force: true });
    });

    // --- A. Bucket Operations ---

    describe('Bucket Operations', () => {
        // Test 1: Create Bucket
        test('1. Should successfully create a new bucket', async () => {
            const command = new CreateBucketCommand({ Bucket: TEST_BUCKET });
            const response = await client.send(command);
            // S3 returns an empty object on success (HTTP 200 OK)
            expect(response).toBeDefined();
            expect(response.$metadata.httpStatusCode).toBe(200);
        });

        // Test 2: Head Bucket (check existence)
        test('2. Should confirm bucket existence (HEAD)', async () => {
            const response = await client.send(new HeadBucketCommand({ Bucket: TEST_BUCKET }));
            expect(response.$metadata.httpStatusCode).toBe(200);
        });


        // Test 3: List Buckets
        test('3. Should list the newly created bucket', async () => {
            const command = new ListBucketsCommand({});
            const response = await client.send(command);

            expect(response.$metadata.httpStatusCode).toBe(200);
            expect(response.Buckets).toBeInstanceOf(Array);
            const bucketExists = response.Buckets.some(b => b.Name === TEST_BUCKET);
            expect(bucketExists).toBe(true);
        });

        // Test 4: Head Bucket failure (NoSuchBucket)
        test('4. Should return 404 (NoSuchBucket) for a non-existent bucket', async () => {
            const nonExistentBucket = 'non-existent-bucket-999';
            const putCommand = new PutObjectCommand({ 
                Bucket: nonExistentBucket, 
                Key: 'test', 
                Body: testData 
            });

            await expect(client.send(putCommand)).rejects.toHaveProperty('$metadata.httpStatusCode', 404);
        });
    });

    // --- B. Object Operations ---

    describe('Object Operations', () => {
        // Test 5: PUT Object (Upload)
        test('5. Should successfully put a file with complex key (PUT)', async () => {
            const command = new PutObjectCommand({
                Bucket: TEST_BUCKET,
                Key: TEST_KEY_FILE,
                Body: testData,
                ContentType: 'text/plain',
            });
            const response = await client.send(command);
            
            expect(response.$metadata.httpStatusCode).toBe(200);
            expect(response.ETag).toBe(`"${testData.toString('base64').length === 0 ? 'd41d8cd98f00b204e9800998ecf8427e' : require('crypto').createHash('md5').update(testData).digest('hex')}"`);
        });

        // Test 6: GET Object (Download)
        test('6. Should successfully get the uploaded object (GET)', async () => {
            const command = new GetObjectCommand({
                Bucket: TEST_BUCKET,
                Key: TEST_KEY_FILE,
            });
            const response = await client.send(command);

            expect(response.$metadata.httpStatusCode).toBe(200);
            
            // Read stream body and compare content
            const receivedBuffer = await response.Body.transformToByteArray();
            const receivedString = Buffer.from(receivedBuffer).toString('utf8');
            
            expect(receivedString).toBe(testData.toString('utf8'));
            expect(response.ContentLength).toBe(testData.length);
        });

        // Test 7: HEAD Object (Metadata check)
        test('7. Should successfully retrieve object metadata (HEAD)', async () => {
            const command = new HeadObjectCommand({
                Bucket: TEST_BUCKET,
                Key: TEST_KEY_FILE,
            });
            const response = await client.send(command);

            expect(response.$metadata.httpStatusCode).toBe(200);
            expect(response.ContentLength).toBe(testData.length);
            expect(response.ContentType).toBe('text/plain');
            expect(response.ETag).toBe(`"${require('crypto').createHash('md5').update(testData).digest('hex')}"`);
        });

        // Test 8: Access Denied check
        test('8. Should reject PUT operation with invalid credentials (AccessDenied 403)', async () => {
            const command = new PutObjectCommand({
                Bucket: TEST_BUCKET,
                Key: 'security-test.txt',
                Body: testData,
            });

            await expect(invalidClient.send(command)).rejects.toHaveProperty('$metadata.httpStatusCode', 403);
        });
        
        // Test 9: NoSuchKey check
        test('9. Should return 404 (NoSuchKey) for non-existent object', async () => {
            const command = new GetObjectCommand({
                Bucket: TEST_BUCKET,
                Key: 'non-existent-key.txt',
            });

            await expect(client.send(command)).rejects.toHaveProperty('$metadata.httpStatusCode', 404);
        });

        // Test 10: DELETE Object
        test('10. Should successfully delete the uploaded object (DELETE)', async () => {
            const command = new DeleteObjectCommand({
                Bucket: TEST_BUCKET,
                Key: TEST_KEY_FILE,
            });
            const response = await client.send(command);
            
            expect(response.$metadata.httpStatusCode).toBe(204);

            // Verify deletion (HEAD should now fail)
            const headCommand = new HeadObjectCommand({ Bucket: TEST_BUCKET, Key: TEST_KEY_FILE });
            await expect(client.send(headCommand)).rejects.toHaveProperty('$metadata.httpStatusCode', 404);
        });
    });
    
    describe('Regression coverage', () => {
        const auth = { Authorization: 'AWS4-HMAC-SHA256 Credential=test-access-key' };
        const put = (key, body = 'content') => client.send(new PutObjectCommand({ Bucket: TEST_BUCKET, Key: key, Body: body }));
        const remove = key => client.send(new DeleteObjectCommand({ Bucket: TEST_BUCKET, Key: key }));
        const get = async key => (await client.send(new GetObjectCommand({ Bucket: TEST_BUCKET, Key: key }))).Body.transformToString();
        test('missing bucket operations never create a database', async () => {
            await expect(client.send(new ListObjectsV2Command({ Bucket: 'missing-bucket' }))).rejects.toHaveProperty('$metadata.httpStatusCode', 404);
            await expect(client.send(new GetObjectCommand({ Bucket: 'missing-bucket', Key: 'x' }))).rejects.toHaveProperty('$metadata.httpStatusCode', 404);
            expect((await fs.readdir(process.env.DB_ROOT)).includes('missing-bucket_metadata.db')).toBe(false);
        });
        test('literal prefixes, pagination, ETags and folder markers', async () => {
            const keys = ['prefix%_/a', 'prefix%_/b', 'prefixXX/c', 'folder/', 'folder/child', 'folder'];
            for (const key of keys) await put(key);
            const first = await client.send(new ListObjectsV2Command({ Bucket: TEST_BUCKET, Prefix: 'prefix%_', MaxKeys: 1 }));
            expect(first.Contents.map(obj => obj.Key)).toEqual(['prefix%_/a']);
            expect(first.Contents[0].ETag).toBe('"' + require('crypto').createHash('md5').update('content').digest('hex') + '"');
            expect(first.IsTruncated).toBe(true);
            const second = await client.send(new ListObjectsV2Command({ Bucket: TEST_BUCKET, Prefix: 'prefix%_', ContinuationToken: first.NextContinuationToken }));
            expect(second.Contents.map(obj => obj.Key)).toEqual(['prefix%_/b']);
            expect(await get('folder/')).toBe('content');
            expect(await get('folder')).toBe('content');
            for (const key of keys) await remove(key);
        });
        test('range reads, zero byte objects and size errors use S3 responses', async () => {
            await put('range', '0123456789');
            const response = await client.send(new GetObjectCommand({ Bucket: TEST_BUCKET, Key: 'range', Range: 'bytes=2-5' }));
            expect(response.$metadata.httpStatusCode).toBe(206);
            expect(await response.Body.transformToString()).toBe('2345');
            await expect(client.send(new GetObjectCommand({ Bucket: TEST_BUCKET, Key: 'range', Range: 'bytes=99-' }))).rejects.toHaveProperty('$metadata.httpStatusCode', 416);
            await put('empty', '');
            expect(await get('empty')).toBe('');
            const large = await fetch(endpoint + '/' + TEST_BUCKET + '/large', { method: 'PUT', headers: auth, body: Buffer.alloc(1024 * 1024 + 1) });
            expect(large.status).toBe(413);
            expect(await large.text()).toContain('EntityTooLarge');
            await remove('range'); await remove('empty');
        });
        test('admin JSON copy/move works and validates entire batch before changing data', async () => {
            await put('original', 'payload');
            const request = (route, body, headers = auth) => fetch(endpoint + route, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            expect((await request('/_batch', { bucket: TEST_BUCKET, action: 'copy', operations: [{ sourceKey: 'original', destinationKey: 'copy' }] }, {})).status).toBe(400);
            expect((await request('/_batch', { bucket: TEST_BUCKET, action: 'copy', operations: [{ sourceKey: 'original', destinationKey: 'copy' }] })).status).toBe(200);
            expect(await get('copy')).toBe('payload');
            expect((await request('/_rename', { bucket: TEST_BUCKET, sourceKey: 'copy', destinationKey: 'renamed' })).status).toBe(200);
            expect(await get('renamed')).toBe('payload');
            expect((await request('/_batch', { bucket: TEST_BUCKET, action: 'move', operations: [{ sourceKey: 'original', destinationKey: 'partial' }, { sourceKey: 'missing', destinationKey: 'other' }] })).status).toBe(404);
            expect(await get('original')).toBe('payload');
            await expect(get('partial')).rejects.toHaveProperty('$metadata.httpStatusCode', 404);
            for (const key of ['original', 'renamed']) await remove(key);
        });
        test('object limits allow overwrite while rejecting new keys', async () => {
            const bucket = 'limit-test-bucket';
            await client.send(new CreateBucketCommand({ Bucket: bucket }));
            for (let index = 0; index < 10; index++) {
                await client.send(new PutObjectCommand({ Bucket: bucket, Key: String(index), Body: 'first' }));
            }
            await client.send(new PutObjectCommand({ Bucket: bucket, Key: '0', Body: 'updated' }));
            await expect(client.send(new PutObjectCommand({ Bucket: bucket, Key: 'extra', Body: 'x' }))).rejects.toHaveProperty('$metadata.httpStatusCode', 507);
            for (let index = 0; index < 10; index++) await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: String(index) }));
            await client.send(new DeleteBucketCommand({ Bucket: bucket }));
        });
        test('binary data and special keys retain exact contents', async () => {
            const bytes = Buffer.from([0, 1, 127, 128, 255]);
            const key = 'ภาษาไทย//a #?%_\".bin';
            await put(key, bytes);
            const result = await client.send(new GetObjectCommand({ Bucket: TEST_BUCKET, Key: key }));
            expect(Buffer.from(await result.Body.transformToByteArray())).toEqual(bytes);
            await remove(key);
        });
        test('folder move uses literal prefixes and preserves descendants', async () => {
            await put('move%_/'); await put('move%_/child'); await put('moveXX/child');
            const result = await fetch(endpoint + '/_rename', {
                method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
                body: JSON.stringify({ bucket: TEST_BUCKET, sourceKey: 'move%_/', destinationKey: 'moved/' })
            });
            expect(result.status).toBe(200);
            expect(await get('moved/child')).toBe('content');
            expect(await get('moveXX/child')).toBe('content');
            for (const key of ['moved/', 'moved/child', 'moveXX/child']) await remove(key);
        });
        test('invalid bucket paths and malformed encodings return XML', async () => {
            for (const url of ['/%2e%2e%2fescape/key', '/%ZZ/key']) {
                const response = await fetch(endpoint + url, { headers: auth });
                expect(response.status).toBe(400);
                expect(response.headers.get('content-type')).toContain('application/xml');
            }
        });
    });

    // --- C. Cleanup Operations ---

    describe('Cleanup and Edge Cases', () => {
        const tempKey = 'temp/delete-me.txt';
        
        // Ensure a file exists for the empty check
        beforeAll(async () => {
             const putCommand = new PutObjectCommand({
                Bucket: TEST_BUCKET,
                Key: tempKey,
                Body: testData,
            });
            await client.send(putCommand);
        });

        // Test 11: Delete Non-Empty Bucket (Must fail with 409)
        test('11. Should fail to delete a non-empty bucket (BucketNotEmpty 409)', async () => {
            const command = new DeleteBucketCommand({ Bucket: TEST_BUCKET });
            await expect(client.send(command)).rejects.toHaveProperty('$metadata.httpStatusCode', 409);
        });

        // Test 12: Delete remaining object
        test('12. Should delete the remaining object before deleting the bucket', async () => {
            const command = new DeleteObjectCommand({ Bucket: TEST_BUCKET, Key: tempKey });
            await expect(client.send(command)).resolves.toBeDefined();
        });

        // Test 13: Delete Empty Bucket (Must succeed with 204)
        test('13. Should successfully delete the now empty bucket (DELETE)', async () => {
            const command = new DeleteBucketCommand({ Bucket: TEST_BUCKET });
            const response = await client.send(command);
            
            expect(response.$metadata.httpStatusCode).toBe(204);

            // Verify bucket deletion
            const listCommand = new ListBucketsCommand({});
            const listResponse = await client.send(listCommand);
            const bucketExists = listResponse.Buckets.some(b => b.Name === TEST_BUCKET);
            expect(bucketExists).toBe(false);
        });
    });
});
