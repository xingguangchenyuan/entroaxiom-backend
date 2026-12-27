import ts from "typescript";
import { objectSchema, schemaRef, walk } from "./contract-types.mjs";

function literal(node) {
  if (!node) return undefined;
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  // Runtime configuration (for example maxBodyBytes) is not a fixed contract limit.
  return undefined;
}

function optionsOf(node) {
  if (!node || !ts.isObjectLiteralExpression(node)) return {};
  return Object.fromEntries(node.properties.map(field => [field.name.getText(), literal(field.initializer)]));
}

function inputField(name, method, args, checker) {
  const opts = optionsOf(args.at(-1));
  const field = { description: opts.label, default: opts.default };
  switch (method) {
    case "int":
    case "float":
      field.type = method === "int" ? "integer" : "number";
      field.minimum = opts.min;
      field.maximum = opts.max;
      break;
    case "str":
    case "httpUrl":
    case "dateOnly":
      field.type = "string";
      field.minLength = opts.min ?? (opts.required ? 1 : undefined);
      field.maxLength = opts.max;
      if (method === "httpUrl") field.format = "uri";
      if (method === "dateOnly") field.format = "date";
      if (name === "password") field.format = "password";
      if (name === "email" && opts.required) field.format = "email";
      break;
    case "bool":
      field.type = "boolean";
      if (name === "confirmed") {
        delete field.default;
        field.const = true;
        opts.required = true;
      }
      break;
    case "strArray":
      field.type = "array";
      field.items = { type: "string", maxLength: opts.maxLength };
      field.maxItems = opts.maxItems;
      if (name === "fields") field.items.enum = ["name", "body"];
      break;
    case "oneOf": {
      const allowed = args[1];
      const values = ts.isArrayLiteralExpression(allowed)
        ? allowed.elements.map(literal)
        : checker.getTypeAtLocation(allowed).getNumberIndexType().types.map(type => type.value);
      if (values.some(value => typeof value !== "string")) throw new Error("Unsupported enum: " + name);
      field.type = "string";
      field.enum = values;
      break;
    }
    case "raw":
      if (name === "avatar") return { schema: { anyOf: [schemaRef("MemberAvatarKey"), { type: "null" }] } };
      if (name !== "assetDecisions") throw new Error("Missing raw input schema: " + name);
      field.type = "array";
      field.items = objectSchema({ fileId: { type: "string" }, decision: schemaRef("Decision") });
      break;
    default:
      throw new Error("Unsupported input method: " + method);
  }
  // Optional fields accept explicit null, including clearing the cover and the rating.
  if (!opts.required) {
    field.type = [field.type, "null"];
    if (field.enum) field.enum.push(null);
  }
  return { schema: field, required: opts.required };
}

/** Follow Input helpers in the same way as the handler, including nested import drafts. */
function jsonBody(handler, checker) {
  const root = { type: "object", properties: {} };
  const inputs = new Map();
  function scan(block, conditional = false) {
    walk(block, node => {
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isNewExpression(node.initializer)
          && node.initializer.expression.getText() === "Input") {
        inputs.set(node.name.getText(), root);
      }
      if (!ts.isCallExpression(node)) return;
      const target = node.expression;
      if (ts.isIdentifier(target) && node.arguments.length && inputs.has(node.arguments[0].getText())) {
        const fn = checker.getResolvedSignature(node)?.declaration;
        if (!fn?.body || !fn.getSourceFile().fileName.includes("/routes/")) return;
        inputs.set(fn.parameters[0].name.getText(), inputs.get(node.arguments[0].getText()));
        scan(fn.body, ts.isConditionalExpression(node.parent));
        return;
      }
      if (!ts.isPropertyAccessExpression(target)) return;
      const body = inputs.get(target.expression.getText());
      const method = target.name.text;
      if (!body || ["has", "finish", "child"].includes(method)) return;
      const name = literal(node.arguments[0]);
      if (!name) throw new Error("Expected literal Input field: " + node.getText());
      // A later raw read distinguishes omission from explicit clearing (e.g. draft.id).
      if (method === "raw" && Object.hasOwn(body.properties, name)) return;
      if (method === "nested") {
        const child = { type: "object", properties: {} };
        body.properties[name] = child;
        inputs.set(node.parent.name.getText(), child);
        if (literal(node.arguments[1]) !== false) (body.required ??= []).push(name);
        return;
      }
      const field = inputField(name, method, node.arguments, checker);
      body.properties[name] = field.schema;
      if (field.required && !conditional) (body.required ??= []).push(name);
    });
  }
  scan(handler);
  if (!inputs.size) return undefined;
  if (!Object.keys(root.properties).length) throw new Error("No fields found in Input handler");
  return root;
}

const multipartFile = { type: "string", format: "binary" };
const multipartBodies = {
  file: objectSchema({
    file: multipartFile,
    name: { type: "string", maxLength: 200 },
    description: { type: "string", maxLength: 500 },
    visibility: { type: "string", enum: ["private", "public"], default: "private" }
  }, ["file"]),
  import: objectSchema({ file: multipartFile, type: { type: "string", enum: ["notes", "essays"] } })
};

function pages(add, isPublic) {
  add("query", "page", { type: "integer", minimum: 1, default: 1 });
  if (isPublic) {
    add("query", "limit", { type: "integer", minimum: 1, maximum: 100, default: 24 });
    add("query", "offset", { type: "integer", minimum: 0 });
  } else {
    add("query", "page_size", { type: "integer", minimum: 1, maximum: 100, default: 20 });
  }
}

export function describeRequest({ url, method, handler, list }, checker) {
  const parameters = [];
  function add(location, name, schema, required = false) {
    parameters.push({ in: location, name, required, schema });
  }
  for (const [, name] of url.matchAll(/:(w+)/g)) {
    let schema = { type: "string" };
    if (name === "res") schema.enum = ["notes", "essays"];
    if (name === "type" && url.includes("/favorites/")) schema = schemaRef("FavoriteType");
    add("path", name, schema, true);
  }
  const request = { parameters };
  if (list) {
    pages(add, true);
    return request;
  }
  if (method !== "get" && url.startsWith("/api/public/")) {
    add("header", "X-Requested-With", { type: "string", const: "entroaxiom" }, true);
  }
  if (method !== "get" && url !== "/api/public/guestbook") {
    request.description = "写请求需要受信任的同源 Origin 或 Referer。";
  }
  if (url.endsWith("/favorites/counts")) {
    add("query", "type", schemaRef("FavoriteType"), true);
    add("query", "ids", { type: "string", description: "逗号分隔的目标 ID，最多 60 个。" });
  }
  if (url.includes("/imports/") && (url.endsWith("/preview") || url.endsWith("/commit"))) {
    add("header", "Prefer", { type: "string", enum: ["respond-async"] });
  }
  let body = jsonBody(handler, checker);
  let contentType = "application/json";
  walk(handler, node => {
    if (!ts.isCallExpression(node)) return;
    const [first, second, min, max] = node.arguments;
    const fn = node.expression.getText();
    switch (fn) {
      case "parseIfMatch":
        add("header", "If-Match", { type: "integer", minimum: 1 }, true);
        break;
      case "parsePaging":
        pages(add, false);
        break;
      case "queryString":
      case "queryBool": {
        const name = literal(second);
        const schema = { type: fn === "queryString" ? "string" : "boolean" };
        if (url.endsWith("/export")) schema.enum = name === "format" ? ["md", "zip"] : ["working", "published"];
        add("query", name, schema);
        break;
      }
      case "integerQuery":
        add("query", first.name.text, { type: "integer", minimum: literal(min), maximum: literal(max), default: literal(second) });
        break;
      case "readTail":
        add("query", "tail", { type: "integer", minimum: 20, maximum: 2000 });
        break;
      case "readHours":
        add("query", "hours", { type: "integer", minimum: 1, maximum: 720 });
        break;
      case "withMultipart":
        contentType = "multipart/form-data";
        body = multipartBodies[literal(second)];
        if (!body) throw new Error("Missing multipart schema: " + url);
        break;
    }
  });
  if (body) request.requestBody = { required: true, content: { [contentType]: { schema: body } } };
  if (!parameters.length) delete request.parameters;
  return request;
}
