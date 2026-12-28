import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { Pool } from "pg";
import sharp from "sharp";
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import type { ServerEnv } from "@empulz/shared";
import {
  createS3StorageService,
  S3_DOWNLOAD_EXPIRES_IN_SECONDS,
  S3_UPLOAD_EXPIRES_IN_SECONDS,
} from "./s3-storage.js";
import {
  createLocalStorageService,
  createStorageService,
  StorageEmptyPayloadError,
  StoragePayloadTooLargeError,
} from "./storage-service.js";
import { processMediaAttachment } from "./media-processor.js";

const dummyValkey = {
  set: vi.fn().mockResolvedValue("OK"),
  getdel: vi.fn().mockResolvedValue(null),
  eval: vi.fn().mockResolvedValue(null),
};

const baseEnv = {
  NODE_ENV: "test",
  PORT: 4000,
  LOG_LEVEL: "info",
  WEB_ORIGIN: "http://localhost:5173",
  DATABASE_URL: "postgres://localhost/empulz",
  DATABASE_MIGRATION_URL: "postgres://localhost/empulz",
  VALKEY_URL: "redis://localhost:6379",
  AUTO_VERIFY_EMAIL: true,
  JWT_ACCESS_SECRET: "k8xL9pQ2mZ4vB7cD1eF3aH5jK6nM8oP0qR2sT4uV6wX8",
  JWT_REFRESH_SECRET: "y9zB1cD3eF5gH7jK9mN1oP3qR5sT7uV9wX1yZ3aB5cD7",
  GITHUB_REDIRECT_URI: "http://localhost:4000/api/v1/integrations/github/callback",
  GOOGLE_REDIRECT_URI: "http://localhost:4000/api/v1/integrations/google/callback",
} as ServerEnv;

describe("Storage Multi-Driver Adapter", () => {
  it("selects local driver when STORAGE_DRIVER is unset or local", () => {
    const localDefault = createStorageService({
      config: baseEnv,
      valkey: dummyValkey,
    });
    expect(localDefault.driver).toBe("local");

    const localExplicit = createStorageService({
      config: { ...baseEnv, STORAGE_DRIVER: "local" },
      valkey: dummyValkey,
    });
    expect(localExplicit.driver).toBe("local");
  });

  it("selects s3 driver when STORAGE_DRIVER=s3 with valid credentials", () => {
    const s3 = createStorageService({
      config: {
        ...baseEnv,
        STORAGE_DRIVER: "s3",
        S3_ENDPOINT: "https://example.r2.cloudflarestorage.com",
        S3_REGION: "auto",
        S3_BUCKET: "empulz-uploads",
        S3_ACCESS_KEY_ID: "test-key",
        S3_SECRET_ACCESS_KEY: "test-secret",
      },
      valkey: dummyValkey,
    });
    expect(s3.driver).toBe("s3");
  });

  it("throws when STORAGE_DRIVER=s3 is missing credentials", () => {
    expect(() =>
      createStorageService({
        config: { ...baseEnv, STORAGE_DRIVER: "s3" },
        valkey: dummyValkey,
      }),
    ).toThrow(/S3_BUCKET/);
  });

  it("generates PutObject presigned URL (15m) and GetObject presigned URL (1h)", async () => {
    const presignFn = vi.fn().mockResolvedValue("https://r2.example.com/signed-url");
    const s3Client = { send: vi.fn() } as unknown as S3Client;

    const service = createS3StorageService(
      {
        endpoint: "https://r2.example.com",
        region: "auto",
        bucket: "empulz-bucket",
        accessKeyId: "ak",
        secretAccessKey: "sk",
      },
      { s3Client, presignFn },
    );

    const uploadRes = await service.createUploadPresignedUrl({
      attachmentId: "att-1",
      workspaceId: "ws-1",
      uploaderId: "user-1",
      storageKey: "ws-1--u1--report.pdf",
      fileName: "report.pdf",
      fileSize: 2048,
      mimeType: "application/pdf",
    });

    expect(uploadRes.uploadUrl).toBe("https://r2.example.com/signed-url");
    expect(presignFn).toHaveBeenCalledTimes(1);
    const [calledClient, putCmd, putOpts] = presignFn.mock.calls[0]!;
    expect(calledClient).toBe(s3Client);
    expect(putCmd).toBeInstanceOf(PutObjectCommand);
    expect((putCmd as PutObjectCommand).input).toMatchObject({
      Bucket: "empulz-bucket",
      Key: "ws-1--u1--report.pdf",
      ContentType: "application/pdf",
      ContentLength: 2048,
    });
    expect(putOpts).toEqual({ expiresIn: S3_UPLOAD_EXPIRES_IN_SECONDS });

    const downloadUrl = await service.createDownloadPresignedUrl("ws-1--u1--report.pdf");
    expect(downloadUrl).toBe("https://r2.example.com/signed-url");
    const [, getCmd, getOpts] = presignFn.mock.calls[1]!;
    expect(getCmd).toBeInstanceOf(GetObjectCommand);
    expect((getCmd as GetObjectCommand).input).toMatchObject({
      Bucket: "empulz-bucket",
      Key: "ws-1--u1--report.pdf",
    });
    expect(getOpts).toEqual({ expiresIn: S3_DOWNLOAD_EXPIRES_IN_SECONDS });
  });

  it("validates file size bounds before generating S3 upload presigned URL", async () => {
    const presignFn = vi.fn();
    const service = createS3StorageService(
      { bucket: "b", accessKeyId: "ak", secretAccessKey: "sk" },
      { s3Client: { send: vi.fn() } as unknown as S3Client, presignFn },
    );

    await expect(
      service.createUploadPresignedUrl({
        attachmentId: "a",
        workspaceId: "w",
        uploaderId: "u",
        storageKey: "w--u--empty.txt",
        fileName: "empty.txt",
        fileSize: 0,
        mimeType: "text/plain",
      }),
    ).rejects.toBeInstanceOf(StorageEmptyPayloadError);

    await expect(
      service.createUploadPresignedUrl({
        attachmentId: "a",
        workspaceId: "w",
        uploaderId: "u",
        storageKey: "w--u--huge.bin",
        fileName: "huge.bin",
        fileSize: 1024 * 1024 * 1024,
        mimeType: "application/octet-stream",
      }),
    ).rejects.toBeInstanceOf(StoragePayloadTooLargeError);

    expect(presignFn).not.toHaveBeenCalled();
  });

  it("checks file existence via HeadObjectCommand and handles 404/NoSuchKey", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce({ name: "NotFound", $metadata: { httpStatusCode: 404 } });
    const service = createS3StorageService(
      { bucket: "empulz-bucket", accessKeyId: "ak", secretAccessKey: "sk" },
      { s3Client: { send } as unknown as S3Client, presignFn: vi.fn() },
    );

    expect(await service.fileExists("ws-1--u1--exists.png")).toBe(true);
    expect(send.mock.calls[0]![0]).toBeInstanceOf(HeadObjectCommand);
    expect(await service.fileExists("ws-1--u1--missing.png")).toBe(false);
    expect(await service.fileExists("../traversal")).toBe(false);
  });

  it("local storage service exposes createUploadPresignedUrl and createDownloadPresignedUrl", async () => {
    const local = createLocalStorageService({ valkey: dummyValkey });
    expect(local.driver).toBe("local");

    const presign = await local.createUploadPresignedUrl({
      attachmentId: "a1",
      workspaceId: "w1",
      uploaderId: "u1",
      storageKey: "w1--u1--note.txt",
      fileName: "note.txt",
      fileSize: 100,
      mimeType: "text/plain",
    });
    expect(presign.uploadUrl).toMatch(/^\/api\/v1\/storage\/upload\//);

    const downloadUrl = await local.createDownloadPresignedUrl("w1--u1--note.txt");
    expect(downloadUrl).toBe("/api/v1/storage/files/w1--u1--note.txt");
    expect(await local.createDownloadPresignedUrl("../bad")).toBeNull();
  });

  it("writes local uploads atomically, records metadata, and removes oversized partial files", async () => {
    const storageDir = path.join(process.cwd(), `.storage-test-${Date.now()}`);
    const local = createLocalStorageService({ storageDir, valkey: dummyValkey });
    const payload = {
      attachmentId: "attachment-1",
      workspaceId: "workspace-1",
      uploaderId: "user-1",
      storageKey: "workspace-1--user-1--report.txt",
      fileName: "report.txt",
      fileSize: 32,
      mimeType: "text/plain",
    };
    const content = Buffer.from("a useful uploaded report");

    try {
      await expect(local.writeUploadStream(payload, Readable.from([content]))).resolves.toEqual({
        bytesWritten: content.byteLength,
      });
      expect(await fs.promises.readFile(path.join(storageDir, payload.storageKey))).toEqual(content);
      expect(
        JSON.parse(
          await fs.promises.readFile(`${path.join(storageDir, payload.storageKey)}.meta.json`, "utf8"),
        ),
      ).toEqual({ mimeType: payload.mimeType, fileName: payload.fileName, size: content.byteLength });

      await expect(
        local.writeUploadStream(
          { ...payload, storageKey: "workspace-1--user-1--too-large.txt", fileSize: 3 },
          Readable.from([content]),
        ),
      ).rejects.toBeInstanceOf(StoragePayloadTooLargeError);
      expect(fs.existsSync(path.join(storageDir, "workspace-1--user-1--too-large.txt"))).toBe(false);
      expect(fs.readdirSync(storageDir).some((file) => file.endsWith(".part"))).toBe(false);

      await expect(
        local.writeObject?.({
          storageKey: "workspace-1--user-1--object.txt",
          body: content,
          mimeType: payload.mimeType,
          fileName: payload.fileName,
        }),
      ).resolves.toEqual({ bytesWritten: content.byteLength });
      expect(await fs.promises.readFile(path.join(storageDir, "workspace-1--user-1--object.txt"))).toEqual(
        content,
      );
    } finally {
      fs.rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it("strips metadata from local image storage and writes a safe thumbnail", async () => {
    const storageDir = path.join(process.cwd(), `.media-test-${Date.now()}`);
    const storageKey = "workspace-1--user-1--image.png";
    const client = {
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }),
      release: vi.fn(),
    };
    const db = { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool;

    try {
      await fs.promises.mkdir(storageDir, { recursive: true });
      await sharp({
        create: { width: 8, height: 6, channels: 3, background: "#336699" },
      })
        .png()
        .toFile(path.join(storageDir, storageKey));

      const result = await processMediaAttachment(
        {
          attachmentId: "22222222-2222-4222-8222-222222222222",
          workspaceId: "11111111-1111-4111-8111-111111111111",
          storageKey,
          mimeType: "image/png",
        },
        { db, storageDir },
      );

      expect(result).toMatchObject({
        quarantineStatus: "clean",
        thumbnailStorageKey: `${storageKey}_thumb.webp`,
        width: 8,
        height: 6,
      });
      expect(fs.existsSync(path.join(storageDir, result.thumbnailStorageKey!))).toBe(true);
      expect(client.query).toHaveBeenCalledWith(
        expect.stringContaining("quarantine_status = 'clean'"),
        [result.thumbnailStorageKey, 8, 6, "22222222-2222-4222-8222-222222222222", "11111111-1111-4111-8111-111111111111"],
      );
    } finally {
      fs.rmSync(storageDir, { recursive: true, force: true });
    }
  });
});
