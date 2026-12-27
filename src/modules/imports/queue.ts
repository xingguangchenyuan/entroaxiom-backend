import { open, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { sql, type Selectable } from "kysely";
import { getContext } from "../../context.js";
import type { ArchiveJobStatus } from "../../contracts/public.generated.js";
import type { Db, Executor } from "../../db/index.js";
import type { ArchiveJobsTable, ContentRes } from "../../db/types.js";
import { AppError, errors } from "../../http/errors.js";
import { randomId } from "../../lib/crypto.js";
import { addMinutes } from "../../lib/time.js";
import type { Actor } from "../audit/write.js";
import type { CommitInput } from "./import.js";
import { stagingDir } from "../assets/staging.js";

export type ArchiveRequest =
  | { kind: "preview"; filename: string; res: ContentRes }
  | { kind: "commit"; importId: string; selectedPath: string | null; targetCreatedAt: string | null; input: CommitInput }
  | { kind: "export"; res: ContentRes; id: string; source: "working" | "published"; revision: number; createdAt: string };

export type Job = Selectable<ArchiveJobsTable>;

/** ID 可以复用。异步读写同时记录创建时间，防止队列中的旧请求作用到重建的文章。 */
export async function archiveTarget(db: Db, res: ContentRes, id: string) {
  const article = await db.selectFrom("articles").select(["revision", "created_at", "status"])
    .where("id", "=", id).where("resource_type", "=", res).executeTakeFirst();
  if (!article) throw errors.notFound("内容不存在");
  return article;
}

export function jobStatus(job: Job): ArchiveJobStatus {
  return {
    jobId: job.id,
    kind: job.kind,
    status: job.status,
    expiresAt: job.expires_at.toISOString(),
    result: job.result,
    error: job.error as ArchiveJobStatus["error"]
  };
}

// 文件名只由数据库中的任务号、执行次数产生。重试不能覆盖上一次的流。
export function jobFile(job: Pick<Job, "id" | "kind" | "attempts">): string {
  const suffix = job.kind === "preview" ? ".input" : "-" + job.attempts + ".zip";
  return path.join(stagingDir(getContext().config), ".archive-" + job.id + suffix);
}

export async function enqueueArchive(
  db: Db, actor: Actor, request: ArchiveRequest, upload?: string
): Promise<ArchiveJobStatus> {
  const { config } = getContext();
  if ((request.kind === "preview") !== Boolean(upload)) throw errors.internal("导入文件与任务不匹配");
  return db.transaction().execute(async trx => {
    // 与清理方互斥，保证上传改名到登记提交之间的窗口不会被判为孤儿文件。
    await sql`select pg_advisory_xact_lock(42797, 4)`.execute(trx);
    const pending = await trx.selectFrom("archive_jobs")
      .select(eb => eb.fn.countAll<number>().as("count"))
      .where("expires_at", ">", new Date())
      .where(eb => eb.or([
        eb("status", "in", ["queued", "running"]),
        eb.and([eb("kind", "=", "export"), eb("status", "=", "succeeded")])
      ])).executeTakeFirstOrThrow();
    if (pending.count >= config.maxConcurrentUploads * 4) {
      throw errors.rateLimited("待处理文件过多，请稍后重试", 10);
    }
    const job = await trx.insertInto("archive_jobs").values({
      id: randomId(16), kind: request.kind, user_id: actor.userId, ip_hash: actor.ipHash,
      payload: JSON.stringify(request), expires_at: addMinutes(new Date(), config.importTtlMinutes)
    }).returningAll().executeTakeFirstOrThrow();
    if (upload) await rename(upload, jobFile(job));
    return jobStatus(job);
  });
}

export async function readJob(db: Db, actor: Actor, id: string): Promise<Job> {
  const job = await db.selectFrom("archive_jobs").selectAll()
    .where("user_id", "=", actor.userId).where("id", "=", id)
    .where("expires_at", ">", new Date()).executeTakeFirst();
  if (!job) throw errors.notFound("任务不存在或已过期");
  return job;
}

export async function downloadExport(db: Db, actor: Actor, id: string) {
  const job = await readJob(db, actor, id);
  if (job.kind !== "export" || job.status !== "succeeded") throw errors.notFound("导出文件尚不可用");
  const file = await open(jobFile(job), "r").catch(error => {
    if (error.code === "ENOENT") throw errors.notFound("导出文件已清理，请重新导出");
    throw error;
  });
  return {
    contentType: "application/zip",
    filename: (job.result as { filename: string }).filename,
    body: file.createReadStream()
  };
}

export async function cancelJob(db: Db, actor: Actor, id: string): Promise<ArchiveJobStatus> {
  const cancelled = await db.updateTable("archive_jobs")
    .set({ status: "cancelled", lease_until: null, payload: "{}", result: null })
    .where("user_id", "=", actor.userId).where("id", "=", id).where("expires_at", ">", new Date())
    .where(eb => eb.or([
      eb("status", "in", ["queued", "running"]),
      eb.and([eb("kind", "=", "export"), eb("status", "=", "succeeded")])
    ]))
    .returningAll().executeTakeFirst();
  if (!cancelled) return jobStatus(await readJob(db, actor, id));
  if (cancelled.kind !== "commit") await removeArtifact(jobFile(cancelled));
  return jobStatus(cancelled);
}

export function pendingArchives(exec: Executor) {
  const now = new Date();
  return exec.selectFrom("archive_jobs").select("id")
    .where("expires_at", ">", now)
    .where(eb => eb.or([
      eb("status", "=", "queued"),
      eb.and([eb("status", "=", "running"), eb("lease_until", "<=", now)])
    ]));
}

export async function claimArchive(db: Db): Promise<Job | undefined> {
  return db.transaction().execute(async trx => {
    const next = await pendingArchives(trx)
      .orderBy("created_at").limit(1).forUpdate().skipLocked().executeTakeFirst();
    if (!next) return;
    return trx.updateTable("archive_jobs")
      .set(eb => ({ status: "running" as const, attempts: eb("attempts", "+", 1), lease_until: addMinutes(new Date(), 1) }))
      .where("id", "=", next.id).returningAll().executeTakeFirstOrThrow();
  });
}

function runningAttempt(exec: Executor, job: Job) {
  return exec.updateTable("archive_jobs").where("id", "=", job.id)
    .where("status", "=", "running").where("attempts", "=", job.attempts)
    .where("expires_at", ">", new Date());
}

export async function renewLease(db: Db, job: Job): Promise<boolean> {
  const result = await runningAttempt(db, job).set({ lease_until: addMinutes(new Date(), 1) }).executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

/** 由业务事务调用。取消或重新认领已先提交时，本次事务应整体回滚。 */
export async function completeArchive(exec: Executor, job: Job, result: unknown): Promise<void> {
  const finished = await runningAttempt(exec, job).set({
    status: "succeeded", lease_until: null, result: JSON.stringify(result), payload: "{}",
    expires_at: addMinutes(new Date(), getContext().config.importTtlMinutes)
  }).executeTakeFirst();
  if (!finished.numUpdatedRows) throw errors.importExpired();
}

export async function failArchive(db: Db, job: Job, error: unknown): Promise<void> {
  const failure = error instanceof AppError ? error : errors.internal("文件任务处理失败，请重试");
  const { code, message, details, statusCode } = failure;
  const failed = await runningAttempt(db, job).set({
    status: "failed", lease_until: null, payload: "{}",
    error: JSON.stringify({ code, message, details, status: statusCode })
  }).executeTakeFirst();
  if (failed.numUpdatedRows && statusCode >= 500) getContext().logger.error({ err: error, jobId: job.id }, "文件任务失败");
  if (failed.numUpdatedRows && job.kind !== "commit") {
    await removeArtifact(jobFile(job));
  } else if (job.kind === "export") {
    // 取消可能先于 ZIP 创建。确认本次成品无人持有后再删除，避免误删已提交的导出。
    const owner = await db.selectFrom("archive_jobs").select("id")
      .where("id", "=", job.id).where("attempts", "=", job.attempts)
      .where("status", "in", ["running", "succeeded"]).executeTakeFirst();
    if (!owner) await removeArtifact(jobFile(job));
  }
}

export async function removeArtifact(target: string): Promise<void> {
  await unlink(target).catch(error => {
    if (error.code !== "ENOENT") getContext().logger.error({ err: error, target }, "任务文件将在维护时重试清理");
  });
}

export async function cleanupArchiveJobs(db: Db): Promise<number> {
  const root = stagingDir(getContext().config);
  return db.transaction().execute(async trx => {
    await sql`select pg_advisory_xact_lock(42797, 4)`.execute(trx);
    const removed = await trx.deleteFrom("archive_jobs").where("expires_at", "<=", new Date()).executeTakeFirst();
    const files = await readdir(root, { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const jobs = await trx.selectFrom("archive_jobs").select(["kind", "id", "attempts"])
      .where(eb => eb.or([
        eb.and([eb("kind", "=", "preview"), eb("status", "in", ["queued", "running"])]),
        eb.and([eb("kind", "=", "export"), eb("status", "in", ["running", "succeeded"])])
      ])).execute();
    const retained = new Set(jobs.map(job => jobFile(job)));
    for (const file of files) {
      if (!file.isFile() || !/^\.archive-[a-f0-9]{32}(?:\.input|-\d+\.zip)$/.test(file.name)) continue;
      const target = path.join(root, file.name);
      if (!retained.has(target)) await removeArtifact(target);
    }
    return Number(removed.numDeletedRows);
  });
}
