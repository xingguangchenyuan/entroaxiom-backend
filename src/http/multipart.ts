import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import type { FastifyRequest } from "fastify";
import { newStagingPath } from "../modules/assets/storage.js";
import { errors, type AppError } from "./errors.js";

export interface MultipartPayload {
  fields: Map<string, string>;
  file: { filename: string; data: string } | null;
}

/**
 * 文件流直接写入暂存区，等整个表单读完再校验 type 和 visibility 等后置字段。
 * 暂存文件只在回调期间有效，解析、业务校验和事务失败都由同一个 finally 收尾。
 */
export function withMultipart<T>(
  request: FastifyRequest,
  kind: "file" | "import",
  handle: (payload: MultipartPayload) => Promise<T>
): Promise<T> {
  return request.server.runFileTransfer(() => readMultipart(request, kind, handle));
}

async function readMultipart<T>(
  request: FastifyRequest,
  kind: "file" | "import",
  handle: (payload: MultipartPayload) => Promise<T>
): Promise<T> {
  const { config } = request.server.ctx;
  const maxBytes = kind === "import" ? config.maxArchiveBytes : config.maxFileBytes;
  const fields = new Map<string, string>();
  let file: MultipartPayload["file"] = null;
  let invalid: AppError | undefined;
  try {
    for await (const part of request.parts({ limits: { fileSize: maxBytes + 1 } })) {
      if (part.type === "field") {
        if (part.value != null) fields.set(part.fieldname, String(part.value));
        continue;
      }
      if (file || part.fieldname !== "file" || invalid) {
        part.file.resume();
        const msg = file ? "一次只能上传一个文件" : "文件字段名必须是 file";
        invalid ??= errors.validation([{ loc: ["body", "file"], msg }]);
        continue;
      }
      file = { filename: part.filename ?? "", data: newStagingPath(config) };
      const target = createWriteStream(file.data, { flags: "wx", mode: 0o600 });
      await pipeline(part.file, target);
      if (part.file.truncated || target.bytesWritten > maxBytes) {
        throw kind === "import"
          ? errors.archiveTooLarge(`压缩包不能超过 ${Math.floor(maxBytes / 1024 / 1024)} MB`)
          : errors.fileTooLarge(maxBytes);
      }
    }
    if (invalid) throw invalid;
    return await handle({ fields, file });
  } finally {
    if (file) {
      await rm(file.data, { force: true }).catch(error => {
        request.log.error({ err: error, path: file?.data }, "清理上传暂存文件失败");
      });
    }
  }
}

/** 取一个已 trim 的普通字段；空串按"没传"处理，避免前端把空输入框发上来。 */
export function fieldValue(payload: MultipartPayload, name: string): string | null {
  const raw = payload.fields.get(name);
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * `visibility` 字段：缺省/空串 = private；只接受 public / private；
 * 其它值必须报验证错误——静默改成 private 会让用户以为上传成了公开图片。
 */
export function visibilityField(payload: MultipartPayload, name = "visibility"): "public" | "private" {
  const raw = payload.fields.get(name);
  if (raw === undefined) return "private";
  const value = raw.trim().toLowerCase();
  if (value.length === 0) return "private";
  if (value === "public" || value === "private") return value;
  throw errors.validation([{ loc: ["body", name], msg: `${name} 只能是 public 或 private` }]);
}
