import { Result, Schema, SchemaAST } from "effect";

export const NonBlank = Schema.String.check(Schema.isPattern(/\S/u));

const variants = (ast: SchemaAST.AST): readonly SchemaAST.AST[] =>
  SchemaAST.isUnion(ast) ? ast.types.flatMap(variants) : [ast];

const isStringField = (ast: SchemaAST.AST): boolean =>
  variants(ast).every((member) => SchemaAST.isString(member) || (SchemaAST.isLiteral(member) && typeof member.literal === "string"));

// Find arms compatible with supplied nonblank fields and required literal tags.
// Do not use a blank as evidence for a different arm, or strip a field required
// by any arm still in play. The strict decoder still validates the result.
const activeShapes = (shapes: readonly SchemaAST.Objects[], entries: readonly [string, unknown][]) =>
  shapes.filter((shape) => entries.every(([key, value]) => {
    if (typeof value === "string" && value.trim() === "") {return true;}
    const field = shape.propertySignatures.find(({ name }) => name === key);
    if (field === undefined) {return !shapes.some((other) => other.propertySignatures.some(({ name }) => name === key));}
    if (SchemaAST.isOptional(field.type)) {return true;}
    const literals = variants(field.type).filter(SchemaAST.isLiteral);
    return literals.length !== variants(field.type).length || literals.some(({ literal }) => literal === value);
  }));

const omit = (shapes: readonly SchemaAST.AST[], raw: unknown): unknown => {
  if (shapes.length === 0 || raw === null || typeof raw !== "object") {return raw;}
  if (Array.isArray(raw)) {
    if (!shapes.every(SchemaAST.isArrays)) {return raw;}
    return raw.map((item: unknown, index) => omit(shapes.flatMap((shape) => {
      const element = shape.elements[index] ?? shape.rest[0];
      return element === undefined ? [] : variants(element);
    }), item));
  }
  if (!shapes.every(SchemaAST.isObjects)) {return raw;}
  const entries: [string, unknown][] = Object.entries(raw);
  const active = shapes.length === 1 ? shapes : activeShapes(shapes, entries);
  if (active.length === 0) {return raw;}
  return Object.fromEntries(entries.flatMap(([key, value]) => {
    const fields = active.flatMap((shape) => shape.propertySignatures.filter(({ name }) => name === key));
    const declarations = fields.length > 0 ? fields : shapes.flatMap((shape) => shape.propertySignatures.filter(({ name }) => name === key));
    if (fields.every(({ type }) => SchemaAST.isOptional(type)) && declarations.length > 0
      && declarations.every(({ type }) => isStringField(type)) && typeof value === "string" && value.trim() === "") {return [];}
    // Don't descend into arbitrary JSON, document maps or unknown fields.
    return [[key, omit(fields.flatMap(({ type }) => variants(type)), value)]];
  }));
};

// Let a valid input choose its arm as-is. Retry only invalid inputs, and keep
// the original schema error when removing blanks doesn't produce a valid call.
export const decodeToolParams = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, raw: unknown) => {
  const decode = Schema.decodeUnknownResult(schema, { errors: "all", onExcessProperty: "error" });
  const original = decode(raw);
  if (Result.isSuccess(original)) {return original;}
  const retried = decode(omit(variants(schema.ast), raw));
  return Result.isSuccess(retried) ? retried : original;
};
