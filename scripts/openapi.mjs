import assert from "node:assert/strict";
import Fastify from "fastify";
import SwaggerParser from "@apidevtools/swagger-parser";
import ts from "typescript";
import { tsImport } from "tsx/esm/api";
import { describeRequest } from "./contract-inputs.mjs";
import { createSchemas, loadProject, objectSchema, schemaRef, walk } from "./contract-types.mjs";

const { ADMIN_API, PUBLIC_API } = await tsImport("../src/contracts/public.generated.ts", import.meta.url);
const { registerRoutes } = await tsImport("../src/routes/index.ts", import.meta.url);

// Register only the HTTP routes. This does not start a server, connect to PostgreSQL,
// run startup cleanup or require a production configuration.
async function registeredOperations() {
  const app = Fastify({ exposeHeadRoutes: false });
  const operations = new Set();
  app.decorate("limiters", {});
  app.addHook("onRoute", route => operations.add(route.method.toLowerCase() + " " + route.url));
  try {
    await registerRoutes(app);
    await app.ready();
  } finally {
    await app.close();
  }
  return operations;
}

function routeUrls(expression, checker) {
  const type = checker.getTypeAtLocation(expression);
  if (type.isStringLiteral()) return [type.value];
  if (type.isUnion() && type.types.every(item => item.isStringLiteral())) return type.types.map(item => item.value);
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const suffixes = routeUrls(expression.right, checker);
    return routeUrls(expression.left, checker).flatMap(prefix => suffixes.map(suffix => prefix + suffix));
  }
  if (ts.isIdentifier(expression)) {
    const variable = checker.getSymbolAtLocation(expression)?.valueDeclaration;
    if (variable?.initializer) return routeUrls(variable.initializer, checker);
  }
  throw new Error("Cannot resolve route URL: " + expression.getText());
}

function sourceOperations({ files, checker }) {
  const operations = new Map();
  for (const file of files.filter(source => source.fileName.includes("/routes/"))) {
    walk(file, node => {
      if (!ts.isCallExpression(node)) return;
      const call = node.expression.getText();
      const list = call === "registerList";
      if (!list && !/^app\.(get|put|post|patch|delete)$/.test(call)) return;
      const [path, handler] = node.arguments;
      // registerList<T> has a single generic app.get(url) declaration. Its call sites
      // supply both the actual URL and the concrete WireContent/WireFile/WireShelf type.
      if (ts.isIdentifier(path) && path.text === "url") return;
      const method = list ? "get" : call.slice(4);
      for (const url of routeUrls(path, checker)) {
        const key = method + " " + url;
        assert(!operations.has(key), "Duplicate route: " + key);
        operations.set(key, { url, method, handler, list });
      }
    });
  }
  return operations;
}

function jsonResponse(data) {
  const schema = objectSchema({ success: { type: "boolean", const: true }, data, error: { type: "null" } });
  return { description: "请求成功", content: { "application/json": { schema } } };
}

const binaryTypes = {
  "/api/admin/files/:id/content": ["*/*"],
  "/api/admin/articles/:res/:id/export": ["application/zip", "text/markdown"],
  "/api/admin/archive-jobs/:id/download": ["application/zip"]
};

// Keep checking the wire type even when a handler changes to return an anonymous
// object and the service no longer declares the shared type as its return type.
const sharedReads = new Map([
  [PUBLIC_API.home, "HomeData"],
  [PUBLIC_API.contentIndex, "ContentIndex"],
  [PUBLIC_API.contentVersion, "ContentVersion"],
  [PUBLIC_API.notes, "WireContent"],
  [PUBLIC_API.essays, "WireContent"],
  [PUBLIC_API.files, "WireFile"],
  [PUBLIC_API.shelf, "WireShelf"],
  [PUBLIC_API.guestbook, "WireGuest"],
  [PUBLIC_API.memberFavorites, "FavoriteRef"]
]);

function checkSharedRead({ url, list }, type, { checker, declarations }) {
  const contract = sharedReads.get(url.replace(/\/:id$/, ""));
  if (!contract) return;
  const paged = url === PUBLIC_API.guestbook || url === PUBLIC_API.memberFavorites;
  const values = paged ? checker.getTypeOfPropertyOfType(type, "items") : type;
  const item = list || paged ? values?.getNumberIndexType() : values;
  assert(item && checker.isTypeAssignableTo(item, declarations.get(contract)),
    url + " no longer returns a compatible " + contract);
}

function describeResponses(route, project, types, operationId) {
  const { checker } = project;
  const { list, handler, url, method } = route;
  const responses = {};
  if (list) {
    const signature = checker.getTypeAtLocation(handler).getCallSignatures()[0];
    const array = checker.getAwaitedType(signature.getReturnType());
    checkSharedRead(route, array, project);
    responses[200] = jsonResponse(types.schema(array));
    responses[200].headers = { "X-Total-Count": { description: "分页请求返回总条数", schema: { type: "integer" } } };
  } else if (method === "get" && binaryTypes[url]) {
    const content = {};
    for (const mime of binaryTypes[url]) content[mime] = { schema: { type: "string", format: "binary" } };
    responses[200] = { description: "文件内容", content };
  } else {
    walk(handler, node => {
      if (!ts.isCallExpression(node) || node.expression.getText() !== "ok") return;
      const [, data, status] = node.arguments;
      const code = status ? Number(status.getText()) : 200;
      assert(Number.isInteger(code) && !responses[code], "Cannot determine response status: " + operationId);
      const type = checker.getTypeAtLocation(data);
      if (method === "get") checkSharedRead(route, type, project);
      const result = types.schema(type);
      assert(Object.keys(result).length, "Untyped response: " + operationId);
      const name = operationId[0].toUpperCase() + operationId.slice(1) + code + "Data";
      responses[code] = jsonResponse(types.reusable(name, result));
      if (code === 202) {
        responses[code].description = "任务已受理，使用 jobId 查询进度";
        if (url.includes("/imports/")) {
          responses[code].headers = { "Preference-Applied": { schema: { type: "string", const: "respond-async" } } };
        }
      }
    });
  }
  assert(Object.keys(responses).length, "No response schema for " + operationId);
  responses.default = { $ref: "#/components/responses/ApiError" };
  return responses;
}

function security(url) {
  if (url.startsWith("/api/admin/") && !["/api/admin/login", "/api/admin/logout"].includes(url)) {
    return [{ adminSession: [] }];
  }
  if (url === "/api/public/auth/me" || url === PUBLIC_API.memberFavorites || url.startsWith(PUBLIC_API.memberFavorites + "/:")) {
    return [{ memberSession: [] }];
  }
  return [];
}

function components(schemas) {
  schemas.ArchiveJobStatus.properties.result = { anyOf: [
    schemaRef("ImportPreview"), schemaRef("CommitResult"),
    objectSchema({ filename: { type: "string" }, size: { type: "integer" } }), { type: "null" }
  ] };
  const error = objectSchema({ code: schemaRef("ErrorCode"), message: { type: "string" }, details: {} });
  const failure = objectSchema({ success: { type: "boolean", const: false }, data: {}, error });
  return {
    securitySchemes: {
      adminSession: { type: "apiKey", in: "cookie", name: "sid" },
      memberSession: { type: "apiKey", in: "cookie", name: "mid" }
    },
    responses: {
      ApiError: { description: "请求失败", content: { "application/json": { schema: failure } } }
    },
    schemas
  };
}

export async function generateOpenapi(root) {
  const expected = await registeredOperations();
  const project = loadProject(root);
  const types = createSchemas(project);
  const source = sourceOperations(project);
  assert.deepEqual(new Set(source.keys()), expected, "OpenAPI operations must cover the registered Fastify routes");
  const urls = [...source.values()].map(route => route.url);
  const shared = [...Object.values(PUBLIC_API), ...Object.values(ADMIN_API).map(path => "/api/admin" + path)];
  for (const path of shared) {
    assert(urls.some(url => url === path || url.startsWith(path + "/")), "Shared route missing: " + path);
  }
  const paths = {};
  const names = new Set();
  for (const key of [...expected].sort()) {
    const route = source.get(key);
    const { url, method } = route;
    const path = url.replace(/:(\w+)/g, "{$1}");
    const suffix = url.slice(5).split(/[^a-zA-Z0-9]+/).map(part => part[0].toUpperCase() + part.slice(1)).join("");
    const operationId = method + suffix;
    assert(!names.has(operationId), "Duplicate operationId: " + operationId);
    names.add(operationId);
    paths[path] ??= {};
    paths[path][method] = {
      operationId,
      tags: [url.split("/").slice(2, 4).join("/")],
      security: security(url),
      ...describeRequest(route, project.checker),
      responses: describeResponses(route, project, types, operationId)
    };
  }
  const { version } = ts.readConfigFile(root + "/package.json", ts.sys.readFile).config;
  const document = {
    openapi: "3.1.0",
    info: { title: "ENTROAXIOM HTTP API", version, description: "由 npm run contracts:openapi 从 Fastify 路由与 TypeScript 类型生成。" },
    paths,
    components: components(types.schemas)
  };
  // Validate a copy because SwaggerParser resolves and replaces references in place.
  const json = JSON.stringify(document, null, 2) + "\n";
  await SwaggerParser.validate(JSON.parse(json), { resolve: { external: false } });
  console.log("Validated", expected.size, "Fastify operations across", Object.keys(paths).length, "OpenAPI paths");
  return json;
}
