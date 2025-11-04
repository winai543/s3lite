S3lite - S3 Compatible Server (Node.js & sqlite)
====================================================

**⚠️ WARNING: NOT FOR PRODUCTION USE ⚠️**
This server is designed for local development and testing purposes only. It is NOT recommended for use in a production environment due to simplified security, error handling, and lack of advanced features.


This project provides a simple, self-contained server implementation that mimics the basic API functionality of AWS S3. It uses Node.js with Express.js and the stable, synchronous `sqlite` library for object metadata storage.

**Data Storage Modes:** The server supports two modes for storing object content, configurable via the `.env` file:

1.  **BASE64\_SQLITE:** Stores object content (Base64 encoded) directly inside the SQLite database file. (Limited by Node.js memory and performance).
    
2.  **PHYSICAL\_FILE:** Stores object content as physical files on the host disk and uses SQLite only for metadata indexing. (Recommended for larger files/better performance).
    

🚀 Getting Started (Using Docker Compose)
-----------------------------------------

The easiest way to run this project is using Docker Compose, which handles all dependencies and environment setup.

### Prerequisites

1.  Docker and Docker Compose installed.
    
2.  Node.js (for running tests outside the container).
    

### Setup and Run

1.  **Configure Environment:** Create or edit the `.env` file in the project root to set your configuration. (See **Configuration** section below).
    
2.  **Build and Run:** Execute the following command in the project root directory:
    
        docker compose up -d
        
    
    This command builds the Docker image, starts the container, and maps port `9000`.
    
3.  **Check Status:** Verify the server is running:
    
        docker compose logs -f
        
    

⚙️ Configuration (`.env`)
-------------------------

You must create a `.env` file to configure server behavior, storage paths, and security credentials.

    # --- Server and Security Configuration ---
    PORT=9000
    
    # Credentials for the S3 client to use
    ACCESS_KEY_ID=test-access-key
    SECRET_ACCESS_KEY=test-secret-key
    
    # --- Storage Configuration ---
    # Options: BASE64_SQLITE (default) | PHYSICAL_FILE
    STORAGE_MODE=PHYSICAL_FILE 
    
    # Folder to store the SQLite DB files (metadata, one file per bucket)
    DB_ROOT=db_data
    
    # Folder to store physical object files (only used if STORAGE_MODE=PHYSICAL_FILE)
    FILE_STORAGE_ROOT=file_storage_data
    
    # --- Limits ---
    # Max size of a single object (enforced by Express body parser)
    MAX_FILE_SIZE_MB=100
    
    # Max number of objects allowed in any single bucket
    MAX_OBJECT_COUNT=10000
    
🎛️ การใช้งานผ่าน CLI (aws-cli)
------------------------------------

คุณสามารถใช้ `aws-cli` เพื่อจัดการ Object ใน S3Lite ได้โดยการตั้งค่าโปรไฟล์ใหม่

### 1. ตั้งค่าโปรไฟล์

สร้างหรือแก้ไขไฟล์ `~/.aws/config`:

```ini
[profile s3lite]
region = us-east-1
s3 =
    addressing_style = path
s3api =
    endpoint_url = http://localhost:9000
```

สร้างหรือแก้ไขไฟล์ `~/.aws/credentials` (ใช้ Key ให้ตรงกับใน `.env`):

```ini
[s3lite]
aws_access_key_id = test-access-key
aws_secret_access_key = test-secret-key
```

### 2. ตัวอย่างคำสั่ง

หลังจากตั้งค่าโปรไฟล์แล้ว คุณสามารถใช้คำสั่ง `aws s3` ได้โดยเพิ่ม `--profile s3lite` ต่อท้าย

*   **แสดง Bucket ทั้งหมด:**
    `aws s3 ls --profile s3lite`
*   **สร้าง Bucket:**
    `aws s3 mb s3://my-new-bucket --profile s3lite`
*   **อัปโหลดไฟล์:**
    `aws s3 cp my-local-file.txt s3://my-new-bucket/my-remote-file.txt --profile s3lite`
*   **แสดง Object ใน Bucket:**
    `aws s3 ls s3://my-new-bucket/ --profile s3lite`
*   **ดาวน์โหลดไฟล์:**
    `aws s3 cp s3://my-new-bucket/my-remote-file.txt ./ --profile s3lite`
*   **ลบ Object:**
    `aws s3 rm s3://my-new-bucket/my-remote-file.txt --profile s3lite`

🧪 Testing
----------

The project includes an integration test suite (`s3_server.test.js`) that uses the real AWS SDK v3 to communicate with the server, ensuring S3 compatibility.

### Running Tests

1.  **Install Node Dependencies:** If testing outside the container, ensure dependencies are installed (including `jest`):
    
        npm install
        
    
2.  **Run Tests:** Make sure the S3 server is running (via `docker compose up -d` or `npm start`):
    
        npm test
        
    

💡 How it Works
---------------

The server simulates S3 architecture by:

*   **Routing:** Uses Express middleware to resolve S3 Path Style URLs (`/:bucket/:key`).
    
*   **Database (sqlite):** A separate `.db` file is created for each S3 bucket, storing all object metadata and content (in Base64 mode).
    
*   **Initialization:** On startup, a `template.db` is created with the necessary `Objects` schema, and new buckets are created by copying this template file.
    
*   **Concurrency:** The use of the synchronous `sqlite` library and WAL mode significantly improves stability and prevents the I/O blocking issues often encountered with other asynchronous SQLite libraries.


📄 Licensing & Credits
-----------------------

Developer: Winai Reungjam

License: MIT License
