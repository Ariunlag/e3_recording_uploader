import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import mime from 'mime';
import { v4 as uuidv4 } from 'uuid';
import { Client as PgClient } from 'pg';

const {
  AWS_REGION = 'us-east-1',
  BUCKET_NAME,
  KEY_PREFIX = '',
  LOCAL_DIR,
  PG_HOST,
  PG_PORT = '5432',
  PG_DB,
  PG_USER,
  PG_PASSWORD,
  TABLE_NAME = 'media_items',
} = process.env;

function assertEnv(name, val) {
  if (!val) throw new Error(`Missing ${name} in .env`);
}
['BUCKET_NAME','LOCAL_DIR','PG_HOST','PG_DB','PG_USER','PG_PASSWORD']
  .forEach(n => assertEnv(n, process.env[n]));

const s3 = new S3Client({ region: AWS_REGION });
const pg = new PgClient({
  host: PG_HOST,
  port: Number(PG_PORT),
  database: PG_DB,
  user: PG_USER,
  password: PG_PASSWORD,
  ssl: { rejectUnauthorized: false },
});

function isAudio(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return ['.mp3','.m4a','.wav','.flac','.aac','.ogg','.opus','.mp4'].includes(ext);
}

async function walk(dir) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const results = await Promise.all(entries.map(async e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : p;
  }));
  return results.flat();
}

function toHttpsUrl(bucket, key) {
  return `https://${bucket}.s3.amazonaws.com/${encodeURI(key)}`;
}

async function uploadOne(filePath) {
  const fileName = path.basename(filePath);
  const contentType = mime.getType(fileName) || 'application/octet-stream';
  const id = uuidv4();
  const key = `${KEY_PREFIX}${id}-${fileName}`.replace(/\\/g, '/');

  const body = await fs.promises.readFile(filePath);
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET_NAME,
    Key: key,
    Body: body,
    ContentType: contentType,
  }));

  const audio_url = toHttpsUrl(BUCKET_NAME, key);

  const sql = `
    INSERT INTO ${TABLE_NAME}
      (id, audio_url, created_at, updated_at, has_transcript)
    VALUES ($1, $2, NOW(), NOW(), false)
    RETURNING id
  `;
  await pg.query(sql, [id, audio_url]);

  return { id, key, fileName };
}

async function main() {
  await pg.connect();

  const allFiles = (await walk(LOCAL_DIR)).filter(isAudio);
  if (allFiles.length === 0) {
    console.log(`No audio files found under: ${LOCAL_DIR}`);
    await pg.end();
    return;
  }

  console.log(`Found ${allFiles.length} audio file(s). Starting upload...`);
  let ok = 0, fail = 0;

  for (const f of allFiles) {
    try {
      const { id, key, fileName } = await uploadOne(f);
      ok++;
      console.log(`✔ ${fileName} -> s3://${BUCKET_NAME}/${key} (id=${id})`);
    } catch (err) {
      fail++;
      console.error(`❌ Failed ${f}: ${err.message}`);
    }
  }

  console.log(`Done. Success: ${ok}, Failed: ${fail}`);
  await pg.end();
}

main().catch(async (err) => {
  console.error('❌ Fatal error:', err.message);
  try { await pg.end(); } catch {}
  process.exit(1);
});
