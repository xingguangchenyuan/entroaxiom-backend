import { constants as fsConstants } from "node:fs";
import { chmod, copyFile, mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomId } from "../../lib/crypto.js";
import { newStagingPath, stagingDir } from "./staging.js";
import { sql } from "kysely";
import type { Executor } from "../../db/index.js";
import type { AppConfig } from "../../config.js";

export type FileVisibility = "public" | "private";
export type StoredFileSource = Buffer | string;

/** Serialize path creation and deferred removal, including when no file row exists yet. */
export async function lockStoragePath(
  exec: Executor,
  visibility: FileVisibility,
  storageKey: string
): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtext(${visibility + ":" + storageKey}))`.execute(exec);
}

export async function tryLockStoragePath(
  exec: Executor,
  visibility: FileVisibility,
  storageKey: string
): Promise<boolean> {
  const key = visibility + ":" + storageKey;
  const lock = await sql<{ acquired: boolean }>`select pg_try_advisory_xact_lock(hashtext(${key})) as acquired`.execute(exec);
  return lock.rows[0]?.acquired === true;
}

export function uploadDir(config: AppConfig, visibility: FileVisibility): string {
  return path.join(config.uploadRoot, visibility);
}

export async function ensureUploadDirs(config: AppConfig): Promise<void> {
  await mkdir(uploadDir(config, "public"), { recursive: true });
  await mkdir(uploadDir(config, "private"), { recursive: true });
  await mkdir(stagingDir(config), { recursive: true, mode: 0o700 });
}

export function storageKeyFor(id: string, ext: string): string {
  return `${id}.${ext}`;
}

/** 物理路径只用服务端生成的 storage_key，绝不拼接客户端文件名。 */
export function storedPath(
  config: AppConfig,
  visibility: FileVisibility,
  storageKey: string
): string {
  const resolved = path.resolve(uploadDir(config, visibility), storageKey);
  const root = path.resolve(uploadDir(config, visibility));
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error(`非法的存储路径：${storageKey}`);
  }
  return resolved;
}

export { newStagingPath };

/** 请求流已写到同一文件系统的暂存区。导入目录的附件须复制，供失败重试使用。 */
export async function stageStoredFile(config: AppConfig, source: StoredFileSource): Promise<string> {
  if (typeof source === "string" && path.dirname(source) === stagingDir(config)) return source;
  const stagingPath = newStagingPath(config);
  try {
    if (Buffer.isBuffer(source)) {
      await writeFile(stagingPath, source, { flag: "wx", mode: 0o600 });
    } else {
      await copyFile(source, stagingPath, fsConstants.COPYFILE_EXCL);
    }
    return stagingPath;
  } catch (error) {
    await rm(stagingPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface StorageIntent {
  markerPath: string;
  visibility: FileVisibility;
  storageKey: string;
}

// 空标记的全部元数据都在文件名里。独占创建时即可识别，无需解析可能只写了一半的内容。
const intentName = /^\.intent-v1-[a-f0-9]{24}-(public|private)-([^\\/:]+\.[^\\/:]+)$/;

export async function listStorageIntents(config: AppConfig): Promise<StorageIntent[]> {
  const directory = stagingDir(config);
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const intents: StorageIntent[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = intentName.exec(entry.name);
    if (!match) continue;
    intents.push({
      markerPath: path.join(directory, entry.name),
      visibility: match[1] as FileVisibility,
      storageKey: match[2]
    });
  }
  return intents;
}

/** 持有目标路径事务锁时先记录写入意图，再原子移动，提交前进程退出也可恢复。 */
export async function commitStagedFile(
  config: AppConfig,
  stagingPath: string,
  visibility: FileVisibility,
  storageKey: string
): Promise<StorageIntent> {
  const target = storedPath(config, visibility, storageKey);
  const name = `.intent-v1-${randomId(12)}-${visibility}-${storageKey}`;
  if (!intentName.test(name)) throw new Error("无法记录文件写入路径");
  const markerPath = path.join(stagingDir(config), name);
  await chmod(stagingPath, visibility === "public" ? 0o644 : 0o600);
  await writeFile(markerPath, "", { flag: "wx", mode: 0o600 });
  try {
    await rename(stagingPath, target);
    return { markerPath, visibility, storageKey };
  } catch (error) {
    await rm(markerPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Read only a short file header so upload validation does not buffer the file. */
export async function readStoredSourceHead(source: StoredFileSource, length = 512): Promise<Buffer> {
  if (Buffer.isBuffer(source)) return source.subarray(0, length);
  const handle = await open(source, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export async function storedSourceSize(source: StoredFileSource): Promise<number> {
  return Buffer.isBuffer(source) ? source.byteLength : (await stat(source)).size;
}

export async function copyStoredFile(
  config: AppConfig,
  from: { visibility: FileVisibility; storageKey: string },
  to: { visibility: FileVisibility; storageKey: string }
): Promise<StorageIntent> {
  const stagingPath = await stageStoredFile(config, storedPath(config, from.visibility, from.storageKey));
  try {
    return await commitStagedFile(config, stagingPath, to.visibility, to.storageKey);
  } catch (error) {
    await rm(stagingPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function removeStoredFile(
  config: AppConfig,
  visibility: FileVisibility,
  storageKey: string
): Promise<void> {
  await rm(storedPath(config, visibility, storageKey), { force: true });
}

/** 在发送响应头前打开文件，并从同一个文件描述符获取真实长度。 */
export async function streamStoredFile(
  config: AppConfig,
  visibility: FileVisibility,
  storageKey: string
) {
  const handle = await open(storedPath(config, visibility, storageKey), "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("文件实体已丢失");
    return { stream: handle.createReadStream(), size: info.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** 上传落盘占用统计（只统计 public/private 两个目录，忽略临时文件）。 */
export async function usedBytes(config: AppConfig): Promise<number> {
  let total = 0;
  for (const visibility of ["public", "private"] as const) {
    let names: string[] = [];
    try {
      names = await readdir(uploadDir(config, visibility));
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const info = await stat(path.join(uploadDir(config, visibility), name));
        if (info.isFile()) total += info.size;
      } catch {
        // 并发删除时忽略
      }
    }
  }
  return total;
}
