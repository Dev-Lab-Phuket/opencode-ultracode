import { canonical, object } from './json';
export type Schema = boolean | Record<string, unknown>;
// JSON Schema unknown keywords are annotations; only the bounded assertions below execute.
const types = ['null','boolean','object','array','number','integer','string'];
// Bounded Draft 2020-12 assertion vocabulary with extensible annotations.
export function validateSchema(input: unknown): asserts input is Schema {
  canonical(input, 65536, 32);
  let nodes = 0;
  const root = input;
  const locations=new Set<unknown>();const references:string[]=[];
  function walk(s: unknown): void {
    locations.add(s);
    if (++nodes > 1024) throw Error('SCHEMA_NODES');
    if (typeof s === 'boolean') return;
    const r = object(s);
    for(const keyword of ['pattern','patternProperties','format','exclusiveMinimum','exclusiveMaximum','multipleOf','contains','uniqueItems','dependentRequired','dependentSchemas','if','then','else','unevaluatedProperties','unevaluatedItems'])if(Object.hasOwn(r,keyword))throw Error('SCHEMA_UNSUPPORTED:'+keyword);
    if (r.$schema !== undefined && r.$schema !== 'https://json-schema.org/draft/2020-12/schema') throw Error('SCHEMA_DIALECT');
    if (r.$ref !== undefined) {
      if (typeof r.$ref !== 'string' || !(r.$ref==='#'||r.$ref.startsWith('#/')) || /~(?![01])/.test(r.$ref)) throw Error('SCHEMA_REMOTE_REF');
      references.push(r.$ref);
    }
    if (r.type !== undefined && !(typeof r.type === 'string' && types.includes(r.type)) && !(Array.isArray(r.type) && r.type.length > 0 && r.type.every(t => typeof t === 'string' && types.includes(t)))) throw Error('SCHEMA_TYPE');
    for (const key of ['title','description']) if (r[key] !== undefined && typeof r[key] !== 'string') throw Error('SCHEMA_SHAPE');
    for (const key of ['properties','$defs']) if (r[key] !== undefined) for (const child of Object.values(object(r[key]))) walk(child);
    for (const key of ['items','additionalProperties','not']) if (r[key] !== undefined) walk(r[key]);
    for (const key of ['prefixItems','allOf','anyOf','oneOf']) if (r[key] !== undefined) {
      if (!Array.isArray(r[key]) || (key !== 'prefixItems' && r[key].length === 0)) throw Error('SCHEMA_SHAPE');
      for (const child of r[key]) walk(child);
    }
    if (r.required !== undefined && (!Array.isArray(r.required) || !r.required.every(x => typeof x === 'string') || new Set(r.required).size !== r.required.length)) throw Error('SCHEMA_REQUIRED');
    if (r.enum !== undefined && (!Array.isArray(r.enum) || !r.enum.length)) throw Error('SCHEMA_ENUM');
    for (const key of ['minItems','maxItems','minLength','maxLength']) if (r[key] !== undefined && (!Number.isSafeInteger(r[key]) || (r[key] as number) < 0)) throw Error('SCHEMA_BOUND');
    for (const key of ['minimum','maximum']) if (r[key] !== undefined && (typeof r[key] !== 'number' || !Number.isFinite(r[key]))) throw Error('SCHEMA_BOUND');
  }
  walk(input);
  for(const ref of references)if(!locations.has(resolve(root,ref)))throw Error('SCHEMA_REF_LOCATION');
}
function resolve(root: unknown, ref: string): unknown {
  if(ref==='#')return root;
  let node = root;
  for (const key of ref.slice(2).split('/').map(x => x.replaceAll('~1','/').replaceAll('~0','~'))) {
    const r = object(node); if (!Object.hasOwn(r, key)) throw Error('SCHEMA_REF'); node = r[key];
  }
  if (typeof node !== 'boolean' && (!node || typeof node !== 'object' || Array.isArray(node))) throw Error('SCHEMA_REF');
  return node;
}
export function assertSchema(schema: unknown, value: unknown): void {
  validateSchema(schema); canonical(value);
  let steps = 0,work=0;let issue='schema mismatch at $';const reject=(message:string,path:string)=>{issue=message+' at '+path;return false;};
  const lengths=new Map<string,number>();
  function charge(n:number):void {work+=n;if(work>8*1024*1024)throw Error('SCHEMA_VALIDATION_LIMIT');}
  function weight(v:unknown):number {
    if(typeof v==='string'){charge(v.length);return v.length;}
    charge(1);let n=1;
    if(v&&typeof v==='object')for(const [key,child] of Object.entries(v)){charge(key.length);n+=key.length+weight(child);}
    return n;
  }
  function compare(a:unknown,b:unknown):boolean {weight(a);weight(b);const x=canonical(a),y=canonical(b);charge(x.length+y.length);return x===y;}
  function codepoints(v:string):number {
    const cached=lengths.get(v);if(cached!==undefined)return cached;
    charge(v.length);let n=0;for(let i=0;i<v.length;i++,n++){const c=v.charCodeAt(i);if(c>=0xd800&&c<=0xdbff&&i+1<v.length){const low=v.charCodeAt(i+1);if(low>=0xdc00&&low<=0xdfff)i++;}}
    lengths.set(v,n);return n;
  }
  function matches(s: unknown, v: unknown, depth: number,path="$"): boolean {
    if (++steps > 50_000 || depth > 128) throw Error('SCHEMA_VALIDATION_LIMIT');
    charge(1);
    if (typeof s === 'boolean') return s||reject('value is not permitted',path);
    const r = object(s);
    if (r.$ref && !matches(resolve(schema, r.$ref as string), v, depth + 1,path)) return false;
    const is = (t: unknown) => t === 'null' ? v === null : t === 'array' ? Array.isArray(v) : t === 'object' ? !!v && typeof v === 'object' && !Array.isArray(v) : t === 'integer' ? typeof v === 'number' && Number.isInteger(v) : typeof v === t;
    if (r.type !== undefined && !(Array.isArray(r.type) ? r.type.some(is) : is(r.type))) return reject('expected type '+JSON.stringify(r.type),path);
    if (Object.hasOwn(r,'const') && !compare(r.const,v)) return false;
    if (r.enum && !(r.enum as unknown[]).some(x => compare(x,v))) return false;
    for (const key of ['allOf','anyOf','oneOf']) if (r[key]) {
      const results = (r[key] as unknown[]).map(child => matches(child,v,depth+1));
      if (key === 'allOf' ? !results.every(Boolean) : key === 'anyOf' ? !results.some(Boolean) : results.filter(Boolean).length !== 1) return false;
    }
    if (r.not !== undefined && matches(r.not,v,depth+1)) return false;
    if (typeof v === 'number' && ((typeof r.minimum === 'number' && v < r.minimum) || (typeof r.maximum === 'number' && v > r.maximum))) return false;
    if (typeof v === 'string' && (r.minLength!==undefined||r.maxLength!==undefined)) { const n=codepoints(v); if ((typeof r.minLength === 'number' && n < r.minLength) || (typeof r.maxLength === 'number' && n > r.maxLength)) return false; }
    if (Array.isArray(v)) {
      charge(v.length);
      if ((typeof r.minItems === 'number' && v.length < r.minItems) || (typeof r.maxItems === 'number' && v.length > r.maxItems)) return false;
      const prefix = (r.prefixItems ?? []) as unknown[];
      for (let i=0;i<v.length;i++) { const child = i < prefix.length ? prefix[i] : r.items; if (child !== undefined && !matches(child,v[i],depth+1,path+'['+i+']')) return false; }
    } else if (v && typeof v === 'object') {
      const obj = v as Record<string, unknown>, properties = (r.properties ?? {}) as Record<string, unknown>;
      charge(Object.keys(obj).length);
      if(r.required){const missing=(r.required as string[]).find(key=>!Object.hasOwn(obj,key));if(missing)return reject('missing required property '+missing,path);}
      for (const key of Object.keys(obj)) { const known=Object.hasOwn(properties,key),child=known?properties[key]:r.additionalProperties;if(!known&&child===false)return reject('unexpected property '+key,path); if (child !== undefined && !matches(child,obj[key],depth+1,path+'.'+key)) return false; }
    }
    return true;
  }
  if (!matches(schema,value,0)) throw Error('SCHEMA_MISMATCH: '+issue);
}
