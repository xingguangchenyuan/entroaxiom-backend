import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import yazl from "yazl";
import { AppError, errors } from "../http/errors.js";
import { extensionOf } from "../lib/mime.js";
import { extractArchive, listArchive } from "../lib/zip.js";
import type { ArchiveFailure, ArchiveJob } from "./archive.js";

async function execute(job: ArchiveJob): Promise<void> {
  if (job.kind === "extract") {
    const entries = await listArchive(job.archivePath, job.limits);
    if (!entries.some(entry => ["md", "markdown"].includes(extensionOf(entry.path)))) {
      throw errors.entryUnreadable("压缩包里没有 .md 文件");
    }
    await extractArchive(job.archivePath, job.contentDir, job.limits);
    return;
  }

  const zip = new yazl.ZipFile();
  const stream = zip.outputStream as Readable;
  zip.on("error", error => stream.destroy(error));
  zip.addBuffer(Buffer.from(job.markdown), job.filename);
  for (const file of job.files) zip.addFile(file.path, file.name);
  zip.addBuffer(Buffer.from(job.manifest), "README.txt");
  zip.end();
  await pipeline(stream, process.stdout);
}

// 每个进程执行一次任务。父进程退出或下载中止时终止文件读取。
const disconnected = () => process.exit(1);
process.once("disconnect", disconnected);
process.once("message", async (job: ArchiveJob) => {
  try {
    await execute(job);
  } catch (error) {
    const { statusCode, code, message } = error instanceof AppError ? error : errors.internal("压缩包处理失败");
    process.send?.({ statusCode, code, message } satisfies ArchiveFailure);
    process.exitCode = 1;
  } finally {
    process.off("disconnect", disconnected);
  }
});
