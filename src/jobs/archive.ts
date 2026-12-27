import { fork } from "node:child_process";
import { PassThrough, type Readable } from "node:stream";
import { AppError, errors, type ErrorCode } from "../http/errors.js";
import type { ArchiveLimits } from "../lib/zip.js";

interface ExtractJob {
  kind: "extract";
  archivePath: string;
  contentDir: string;
  limits: ArchiveLimits;
}

interface PackJob {
  kind: "pack";
  filename: string;
  markdown: string;
  files: Array<{ path: string; name: string }>;
  manifest: string;
}

export type ArchiveJob = ExtractJob | PackJob;
export type ArchiveFailure = { statusCode: number; code: ErrorCode; message: string };

// 只向子进程传递解压参数或打包清单。ZIP 字节走 stdout 管道，IPC 负责元数据和错误。
function runArchiveJob(job: ArchiveJob, output?: PassThrough): Promise<void> {
  const source = import.meta.url.endsWith(".ts");
  const worker = new URL(source ? "./archive-worker.ts" : "./archive-worker.js", import.meta.url);
  const child = fork(worker, {
    execArgv: source ? ["--import", "tsx"] : [],
    windowsHide: true,
    stdio: ["ignore", output ? "pipe" : "ignore", "inherit", "ipc"],
    timeout: job.kind === "extract" ? job.limits.timeoutMs : undefined
  });
  return new Promise<void>((resolve, reject) => {
    let failure: Error | undefined;
    const cancel = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    };
    child.on("error", error => {
      failure = error;
      cancel();
    });
    child.once("message", (message: ArchiveFailure) => {
      failure = new AppError(message.statusCode, message.code, message.message);
    });
    if (output && child.stdout) {
      child.stdout.once("error", error => output.destroy(error));
      child.stdout.pipe(output, { end: false });
      output.once("close", cancel);
    }
    child.once("close", (code, signal) => {
      if (failure) reject(failure);
      else if (code === 0) resolve();
      else if (job.kind === "extract" && signal === "SIGTERM") reject(errors.unsupportedType("压缩包处理超时"));
      else reject(errors.internal("压缩包处理进程意外退出"));
    });
    child.send(job);
  });
}

export function unpackArchive(archivePath: string, contentDir: string, limits: ArchiveLimits): Promise<void> {
  return runArchiveJob({ kind: "extract", archivePath, contentDir, limits });
}

/** 等子进程成功退出再发送流结束信号，避免把截断的 ZIP 当成下载成功。 */
export function packArchive(input: Omit<PackJob, "kind">): Readable {
  const output = new PassThrough();
  runArchiveJob({ kind: "pack", ...input }, output).then(
    () => output.end(),
    error => output.destroy(error)
  );
  return output;
}
