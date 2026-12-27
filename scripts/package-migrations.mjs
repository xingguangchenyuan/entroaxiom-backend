import assert from "node:assert/strict";
import { copyFile, mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { loadMigrations, requiredMigrations } from "../dist/db/migrator.js";

const source = await loadMigrations("src/db/migrations");
assert.deepEqual(source.map(file => file.version), requiredMigrations, "请同步更新就绪检查的迁移清单");
const destination = "dist/db/migrations";
await mkdir(destination, { recursive: true });
for (const file of await loadMigrations(destination)) {
  if (!requiredMigrations.includes(file.version)) await unlink(file.filePath);
}
for (const file of source) {
  await copyFile(file.filePath, path.join(destination, path.basename(file.filePath)));
}
