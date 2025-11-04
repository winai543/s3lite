// s3_server.test.js
// This file tests the S3 server implementation by acting as a client (using AWS SDK).
// The S3 server (s3_server.js) must be running on http://localhost:9000 before running these tests.

const { S3Client, CreateBucketCommand, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListBucketsCommand, HeadObjectCommand, DeleteBucketCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');
const path = require('path');
const fs = require('fs/promises');

// --- Configuration matching .env and s3_server.js ---
// Ensure the server is running on this port
const TEST_PORT = 9000; 
const TEST_ENDPOINT = `http://localhost:${TEST_PORT}`;
const TEST_BUCKET = 'client-test-bucket-for-jest';
const TEST_KEY_FILE = 'documents/test-report.pdf';
const TEST_KEY_IMAGE = 'assets/logo.png';
const DB_ROOT = 'db_data'; // Must match DB_ROOT in .env
const FILE_STORAGE_ROOT = 'file_storage_data'; // Must match FILE_STORAGE_ROOT in .env

// Credentials used by the server for access check
const TEST_CREDENTIALS = {
    accessKeyId: 'test-access-key', // Matching VALID_ACCESS_KEY_ID
    secretAccessKey: 'test-secret-key', // Matching VALID_SECRET_ACCESS_KEY
};
const INVALID_CREDENTIALS = {
    accessKeyId: 'invalid-key',
    secretAccessKey: 'invalid-secret',
};

// Create an S3 Client instance pointing to our local server
const client = new S3Client({
    region: 'us-east-1', // Required by S3 SDK, value doesn't matter here
    endpoint: TEST_ENDPOINT,
    forcePathStyle: true, // Necessary for S3-compatible endpoints
    credentials: TEST_CREDENTIALS,
});

// Create a client for testing Access Denied errors
const invalidClient = new S3Client({
    region: 'us-east-1',
    endpoint: TEST_ENDPOINT,
    forcePathStyle: true,
    credentials: INVALID_CREDENTIALS,
});

// Sample data to upload (as Buffer)
const testData = Buffer.from("This is the test content for the S3-compatible server.", 'utf8');

/**
 * Utility function to clean up the test artifacts (DB files and file storage).
 */
async function cleanupTestArtifacts() {
    try {
        await fs.rm(path.resolve(DB_ROOT), { recursive: true, force: true });
        console.log(`\n[Cleanup] Successfully removed DB_ROOT: ${DB_ROOT}`);
    } catch (e) {
        if (e.code !== 'ENOENT') console.warn(`[Cleanup Warning] Could not delete DB_ROOT: ${e.message}`);
    }
    try {
        await fs.rm(path.resolve(FILE_STORAGE_ROOT), { recursive: true, force: true });
        console.log(`[Cleanup] Successfully removed FILE_STORAGE_ROOT: ${FILE_STORAGE_ROOT}`);
    } catch (e) {
        if (e.code !== 'ENOENT') console.warn(`[Cleanup Warning] Could not delete FILE_STORAGE_ROOT: ${e.message}`);
    }
}

// --- Test Suite ---

describe('S3 Compatible Server Integration Tests', () => {
    // Run cleanup before starting tests to ensure a clean slate
    beforeAll(async () => {
        await cleanupTestArtifacts();
    });

    // Run cleanup again after all tests complete
    afterAll(async () => {
        await cleanupTestArtifacts();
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
            // HeadBucketCommand is a bit tricky; we use an arbitrary ObjectCommand to trigger HEAD logic
            // Note: We expect PutObjectCommand to implicitly check Bucket existence before PUTting an object, but S3 SDK v3 doesn't expose a dedicated HeadBucketCommand for this simple check easily.
            // A more direct check is confirming the next step (PUT) works.
            
            // To be explicit, we will try to PUT a tiny object to verify the bucket is ready.
            const tinyKey = 'healthcheck';
            const putCommand = new PutObjectCommand({
                Bucket: TEST_BUCKET,
                Key: tinyKey,
                Body: Buffer.from("H"),
            });
            await expect(client.send(putCommand)).resolves.toBeDefined();
            
            // Clean up the tiny object
            await client.send(new DeleteObjectCommand({ Bucket: TEST_BUCKET, Key: tinyKey }));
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
