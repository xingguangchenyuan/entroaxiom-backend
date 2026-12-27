import multipart from "@fastify/multipart";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../config.js";
import { errors } from "../http/errors.js";

export async function registerMultipart(app: FastifyInstance, config: AppConfig): Promise<void> {
  // 每个 Fastify 实例独立计算正在传输或处理的文件，导入和 ZIP 导出共用磁盘预算。
  let activeTransfers = 0;
  app.decorate("runFileTransfer", async <T>(work: () => Promise<T>): Promise<T> => {
    if (activeTransfers >= config.maxConcurrentUploads) {
      throw errors.rateLimited("同时处理的文件过多，请稍后重试", 2);
    }
    activeTransfers += 1;
    try {
      return await work();
    } finally {
      activeTransfers -= 1;
    }
  });
  await app.register(multipart, {
    limits: {
      fileSize: Math.max(config.maxFileBytes, config.maxArchiveBytes),
      files: 2,
      fields: 12,
      parts: 16,
      headerPairs: 200
    }
  });
}
