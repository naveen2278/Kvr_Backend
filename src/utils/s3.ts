import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';
import { Readable } from 'stream';

let s3Client: S3Client | null = null;
let cachedConfigKey = '';

function readS3Config() {
  const region = (process.env.AWS_REGION || 'ap-south-1').trim();
  const bucket = (process.env.AWS_BUCKET_NAME || process.env.AWS_S3_BUCKET || '').trim();
  const accessKeyId = (process.env.AWS_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.AWS_SECRET_ACCESS_KEY || '').trim();
  return { region, bucket, accessKeyId, secretAccessKey };
}

function getS3Client(): S3Client {
  const { region, bucket, accessKeyId, secretAccessKey } = readS3Config();
  if (!bucket || !accessKeyId || !secretAccessKey) {
    throw new Error(
      'AWS S3 is not configured. Set AWS_REGION, AWS_BUCKET_NAME, AWS_ACCESS_KEY_ID, and AWS_SECRET_ACCESS_KEY in environment variables.'
    );
  }
  const configKey = `${region}:${bucket}:${accessKeyId}`;
  if (!s3Client || cachedConfigKey !== configKey) {
    s3Client = new S3Client({
      region,
      credentials: {
        accessKeyId,
        secretAccessKey,
      },
    });
    cachedConfigKey = configKey;
  }
  return s3Client;
}

export function getS3BucketName(): string {
  const { bucket } = readS3Config();
  if (!bucket) {
    throw new Error('AWS_BUCKET_NAME environment variable is missing.');
  }
  return bucket;
}

/** Uploads a file buffer to the configured AWS S3 bucket. */
export async function uploadBufferToS3(
  key: string,
  buffer: Buffer,
  contentType: string
): Promise<void> {
  const client = getS3Client();
  await client.send(
    new PutObjectCommand({
      Bucket: getS3BucketName(),
      Key: key,
      Body: buffer,
      ContentType: contentType || 'application/octet-stream',
    })
  );
}

/** Downloads an object from AWS S3 as a Node Buffer. */
export async function getBufferFromS3(key: string): Promise<Buffer> {
  const client = getS3Client();
  const res = await client.send(
    new GetObjectCommand({
      Bucket: getS3BucketName(),
      Key: key,
    })
  );

  if (!res.Body) {
    throw new Error(`Empty response body from S3 for key "${key}"`);
  }

  // Handle AWS SDK v3 stream/byte array across Node runtimes
  if (typeof (res.Body as any).transformToByteArray === 'function') {
    const bytes = await (res.Body as any).transformToByteArray();
    return Buffer.from(bytes);
  }

  const stream = res.Body as Readable;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** Deletes an object from AWS S3. */
export async function deleteFromS3(key: string): Promise<void> {
  const client = getS3Client();
  await client.send(
    new DeleteObjectCommand({
      Bucket: getS3BucketName(),
      Key: key,
    })
  );
}

/** Verifies S3 bucket connectivity and credentials. */
export async function verifyS3Connection(): Promise<void> {
  const client = getS3Client();
  await client.send(
    new HeadBucketCommand({
      Bucket: getS3BucketName(),
    })
  );
}
