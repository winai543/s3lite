const { 
    S3Client, 
    CreateBucketCommand, 
    PutObjectCommand, 
    GetObjectCommand, 
    DeleteObjectCommand, 
    ListBucketsCommand, 
    ListObjectsV2Command, 
    HeadObjectCommand, 
    DeleteBucketCommand 
} = require("@aws-sdk/client-s3");
// ไม่จำเป็นต้องใช้ stream และ crypto ในไฟล์ client นี้ จึงลบออกไป

// --- Configuration ---
require("dotenv").config({ quiet: true });
const ENDPOINT = process.env.S3_ENDPOINT || `http://localhost:${process.env.PORT || 9000}`;
const BUCKET_NAME = "client-test-bucket-123";
const OBJECT_KEY_1 = "documents/report-2025.txt";
const OBJECT_KEY_2 = "images/logo.png";
const TEST_CONTENT = "This is a test file content for S3 compatibility check.";
const ACCESS_KEY_ID = process.env.ACCESS_KEY_ID || 'test-access-key'; // ต้องตรงกับค่าที่เซิร์ฟเวอร์คาดหวัง
const SECRET_ACCESS_KEY = process.env.SECRET_ACCESS_KEY || 'test-secret-key'; // ต้องตรงกับค่าที่เซิร์ฟเวอร์คาดหวัง

// S3 Client Configuration
const s3Client = new S3Client({
    region: "us-east-1", // จำเป็นสำหรับ SDK แต่เซิร์ฟเวอร์อาจไม่สนใจ
    endpoint: ENDPOINT,
    forcePathStyle: true, // สำคัญสำหรับเซิร์ฟเวอร์ S3-compatible ภายนอก
    credentials: {
        accessKeyId: ACCESS_KEY_ID,
        secretAccessKey: SECRET_ACCESS_KEY,
    },
});

/**
 * ฟังก์ชันช่วยในการแปลงข้อมูลจากสตรีม (Stream) ของ S3 เป็น Buffer
 * @param {ReadableStream} stream - สตรีมที่อ่านได้จากผลลัพธ์ GetObjectCommand
 * @returns {Promise<Buffer>}
 */
async function streamToBuffer(stream) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        stream.on('data', (chunk) => chunks.push(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
}

// --- S3 Operations ---

async function createBucket(bucketName) {
    console.log(`\n--- 1. Creating Bucket: ${bucketName} ---`);
    try {
        const command = new CreateBucketCommand({ Bucket: bucketName });
        await s3Client.send(command);
        console.log(`✅ Bucket '${bucketName}' created successfully.`);
    } catch (error) {
        console.error(`❌ Error creating bucket '${bucketName}': ${error.message}`);
    }
}

async function putObject(bucketName, key, content) {
    console.log(`\n--- 2. Putting Object: ${key} ---`);
    try {
        const command = new PutObjectCommand({
            Bucket: bucketName,
            Key: key,
            Body: content,
            ContentLength: Buffer.from(content).length,
            ContentType: 'text/plain',
        });
        const response = await s3Client.send(command);
        console.log(`✅ Object '${key}' uploaded successfully. ETag: ${response.ETag}`);
    } catch (error) {
        console.error(`❌ Error in PUT ${key}: ${error.message}`);
    }
}

async function listObjects(bucketName) {
    console.log(`\n--- 3. Listing Objects in Bucket: ${bucketName} ---`);
    try {
        const command = new ListObjectsV2Command({ Bucket: bucketName });
        const response = await s3Client.send(command);
        console.log(`✅ Found ${response.Contents ? response.Contents.length : 0} objects.`);
        if (response.Contents) {
            response.Contents.forEach(obj => {
                console.log(`   - Key: ${obj.Key} (Size: ${obj.Size})`);
            });
        }
    } catch (error) {
        console.error(`❌ Error listing objects: ${error.message}`);
    }
}

async function getObject(bucketName, key) {
    console.log(`\n--- 4. Getting Object: ${key} ---`);
    try {
        const command = new GetObjectCommand({ Bucket: bucketName, Key: key });
        const response = await s3Client.send(command);

        if (response.Body) {
            const buffer = await streamToBuffer(response.Body);
            const content = buffer.toString('utf8');
            console.log(`✅ Object retrieved successfully. Size: ${buffer.length} bytes.`);
            console.log(`   Content start: "${content.substring(0, 50)}..."`);
            return content;
        } else {
            console.warn(`⚠️ Object '${key}' retrieved but has no body.`);
            return null;
        }
    } catch (error) {
        console.error(`❌ Error in GET ${key}: ${error.message}`);
        return null;
    }
}

async function headObject(bucketName, key) {
    console.log(`\n--- 5. Heading Object (Metadata Check): ${key} ---`);
    try {
        const command = new HeadObjectCommand({ Bucket: bucketName, Key: key });
        const response = await s3Client.send(command);
        console.log(`✅ Head successful.`);
        console.log(`   - ContentType: ${response.ContentType}`);
        console.log(`   - ContentLength: ${response.ContentLength} bytes`);
        console.log(`   - LastModified: ${response.LastModified}`);
    } catch (error) {
        console.error(`❌ Error in HEAD ${key}: ${error.message}`);
    }
}

async function deleteObject(bucketName, key) {
    console.log(`\n--- 6. Deleting Object: ${key} ---`);
    try {
        const command = new DeleteObjectCommand({ Bucket: bucketName, Key: key });
        await s3Client.send(command);
        console.log(`✅ Object '${key}' deleted successfully.`);
    } catch (error) {
        console.error(`❌ Error deleting object ${key}: ${error.message}`);
    }
}

async function listBuckets() {
    console.log(`\n--- 7. Listing All Buckets ---`);
    try {
        const command = new ListBucketsCommand({});
        const response = await s3Client.send(command);
        console.log(`✅ Found ${response.Buckets ? response.Buckets.length : 0} total buckets.`);
        if (response.Buckets) {
            response.Buckets.forEach(bucket => {
                console.log(`   - Name: ${bucket.Name} (Created: ${bucket.CreationDate})`);
            });
        }
    } catch (error) {
        console.error(`❌ Error listing buckets: ${error.message}`);
    }
}

async function deleteBucket(bucketName) {
    console.log(`\n--- 8. Deleting Bucket: ${bucketName} ---`);
    try {
        const command = new DeleteBucketCommand({ Bucket: bucketName });
        await s3Client.send(command);
        console.log(`✅ Bucket '${bucketName}' deleted successfully.`);
    } catch (error) {
        console.error(`❌ Error deleting bucket '${bucketName}': ${error.message}`);
    }
}

// --- Main Execution ---

async function runTest() {
    console.log("--- Starting S3 Compatible Client Test ---");
    console.log(`Connecting to endpoint: ${ENDPOINT}`);
    console.log(`Using test bucket: ${BUCKET_NAME}`);

    try {
        // Step 1: Bucket Creation
        await createBucket(BUCKET_NAME);

        // Step 2: Object Upload (PUT)
        await putObject(BUCKET_NAME, OBJECT_KEY_1, TEST_CONTENT);
        await putObject(BUCKET_NAME, OBJECT_KEY_2, "Mock image content");

        // Step 3: List Objects
        await listObjects(BUCKET_NAME);

        // Step 4: Object Retrieval (GET)
        const retrievedContent = await getObject(BUCKET_NAME, OBJECT_KEY_1);
        if (retrievedContent === TEST_CONTENT) {
            console.log("   (Content integrity check: PASS)");
        } else {
            console.log("   (Content integrity check: FAIL)");
        }

        // Step 5: Head Object (Metadata Check)
        await headObject(BUCKET_NAME, OBJECT_KEY_2);

        // Step 6: Delete Objects
        await deleteObject(BUCKET_NAME, OBJECT_KEY_1);
        await deleteObject(BUCKET_NAME, OBJECT_KEY_2);

        // Verify deletion by listing again (should be empty)
        await listObjects(BUCKET_NAME);

        // Step 7: List All Buckets (Should show our test bucket)
        await listBuckets();

        // Step 8: Delete Bucket
        await deleteBucket(BUCKET_NAME);

        // Verify final state
        await listBuckets();

        console.log("\n--- S3 Compatible Client Test Finished ---");

    } catch (error) {
        console.error(`\n!!! FATAL ERROR DURING TEST EXECUTION !!!\n`, error);
    }
}

runTest();
