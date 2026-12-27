import {systemActionInputJsonSchema,type RegisteredSystemActionDefinition} from '@rainver/protocol';
import type {ZodError} from 'zod';

/** Only schema-owned top-level field names and Zod codes, never received values,
 * custom validator messages, union alternatives or unknown object keys. An
 * action with several input shapes owns the field names of each. */
export function safeInputErrors(definition:RegisteredSystemActionDefinition,error:ZodError){
 type Shape={properties?:Record<string,unknown>;anyOf?:Shape[]};
 const schema=systemActionInputJsonSchema(definition) as Shape;
 const properties=Object.assign({},schema.properties,...(schema.anyOf??[]).map(shape=>shape.properties)) as Record<string,unknown>;
 const fields=error.issues.slice(0,20).map(issue=>({
  field:typeof issue.path[0]==='string'&&Object.hasOwn(properties,issue.path[0])?issue.path[0]:'$',
  code:issue.code,
 }));
 return {fields,guidance:`Read rainver describe ${definition.id} and correct these fields. Do not automatically replay a write.`};
}
