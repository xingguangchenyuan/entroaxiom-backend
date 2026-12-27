import path from "node:path";
import ts from "typescript";

export function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, child => walk(child, visit));
}

export function loadProject(root) {
  const config = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile);
  const { options, fileNames } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const host = ts.createCompilerHost(options, true);
  const program = ts.createProgram(fileNames, options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length) throw new Error(ts.formatDiagnostics(diagnostics, host));
  const checker = program.getTypeChecker();
  const files = fileNames.map(name => program.getSourceFile(name));
  const declarations = new Map();
  for (const file of files) {
    for (const node of file.statements) {
      if (!ts.isTypeAliasDeclaration(node) && !ts.isInterfaceDeclaration(node)) continue;
      if (file.fileName.includes("/contracts/") || ["ErrorCode", "MemberAvatarKey", "Decision", "ImportPreview", "CommitResult"].includes(node.name.text)) {
        declarations.set(node.name.text, checker.getTypeAtLocation(node));
      }
    }
  }
  return { checker, files, declarations };
}

export function objectSchema(properties, required = Object.keys(properties)) {
  return { type: "object", properties, ...(required.length ? { required } : {}) };
}

export function schemaRef(name) {
  return { $ref: "#/components/schemas/" + name };
}

// Convert the JSON-shaped subset used by the API. Reject untyped responses rather than
// silently publishing an empty schema when a service changes its return type.
export function createSchemas({ checker, declarations }) {
  const schemas = {};
  const names = new Map();
  const fingerprints = new Map();
  const flags = ts.TypeFlags;

  function schema(type, defining = false) {
    const name = names.get(type);
    if (name && !defining) return schemaRef(name);
    if (!defining && type.getSymbol()?.name === "ArchiveJobStatus") return schemaRef("ArchiveJobStatus");
    if (type.flags & flags.Boolean) return { type: "boolean" };
    if (type.flags & flags.BooleanLiteral) return { type: "boolean", const: type.intrinsicName === "true" };
    if (type.flags & flags.String) return { type: "string" };
    if (type.flags & flags.Number) return { type: "number" };
    if (type.flags & flags.Null) return { type: "null" };
    if (type.isLiteral()) return { type: typeof type.value, const: type.value };
    if (type.isUnion()) {
      const values = type.types.filter(t => !(t.flags & flags.Undefined));
      if (values.length === 1) return schema(values[0]);
      if (values.every(t => t.isStringLiteral())) return { type: "string", enum: values.map(t => t.value).sort() };
      if (values.some(t => t.flags & flags.Null)) {
        const present = schema(checker.getNonNullableType(type));
        if (typeof present.type === "string" && Object.keys(present).length === 1) return { type: [present.type, "null"] };
        return { anyOf: [present, { type: "null" }] };
      }
      return { anyOf: values.map(value => schema(value)) };
    }
    if (type.getSymbol()?.getName() === "Date") return { type: "string", format: "date-time" };
    if (checker.isArrayType(type)) return { type: "array", items: schema(type.getNumberIndexType()) };
    const index = type.getStringIndexType();
    if (index) return { type: "object", additionalProperties: index.flags & flags.Unknown ? true : schema(index) };
    const properties = {};
    const required = [];
    for (const field of type.getProperties()) {
      const key = field.getName();
      const fieldType = checker.getTypeOfSymbol(field);
      try {
        // The queue discriminates result by job kind. Its union is filled by components().
        if (name === "ArchiveJobStatus" && key === "result") properties[key] = {};
        else if (key === "details" && fieldType.flags & flags.Unknown) properties[key] = {};
        else properties[key] = schema(fieldType);
      } catch (error) {
        throw new Error(key + ": " + error.message);
      }
      if (!(field.flags & ts.SymbolFlags.Optional) && !(fieldType.isUnion() && fieldType.types.some(t => t.flags & flags.Undefined))) {
        required.push(key);
      }
    }
    if (!Object.keys(properties).length) throw new Error("Missing JSON type: " + checker.typeToString(type));
    return objectSchema(properties, required);
  }

  // Allocate all names before resolving references. Generic envelopes are specialized per operation.
  for (const [name, type] of declarations) {
    if (name !== "Envelope") names.set(type, name);
  }
  for (const [type, name] of names) {
    schemas[name] = schema(type, true);
    fingerprints.set(JSON.stringify(schemas[name]), name);
  }
  function reusable(name, data) {
    if (data.$ref || (data.type !== "object" && !data.anyOf)) return data;
    const key = JSON.stringify(data);
    if (fingerprints.has(key)) return schemaRef(fingerprints.get(key));
    if (schemas[name]) throw new Error("Duplicate component: " + name);
    schemas[name] = data;
    fingerprints.set(key, name);
    return schemaRef(name);
  }
  return { schemas, schema, reusable };
}
