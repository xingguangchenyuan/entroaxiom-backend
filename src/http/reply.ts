import type { Readable } from "node:stream";
import type { FastifyReply } from "fastify";
import { contentDispositionAttachment } from "../lib/mime.js";

export function ok<T>(reply: FastifyReply, data: T, status = 200): FastifyReply {
  return reply
    .code(status)
    .header("Content-Type", "application/json; charset=utf-8")
    .send({ success: true, data: data ?? null, error: null });
}

export function okBinary(
  reply: FastifyReply,
  file: { filename: string; contentType: string; body: Buffer | Readable }
): FastifyReply {
  if (Buffer.isBuffer(file.body)) reply.header("Content-Length", String(file.body.byteLength));
  return reply
    .code(200)
    .header("Content-Type", file.contentType)
    .header("Content-Disposition", contentDispositionAttachment(file.filename))
    .send(file.body);
}
