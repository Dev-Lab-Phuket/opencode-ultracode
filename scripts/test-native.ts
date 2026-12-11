// Test-only build coordination. The gate builds before spawning any readers.
import {buildNative as rebuild,nativeIdentity} from '../src/runtime/build-native';
export {BINARY,nativeIdentity} from '../src/runtime/build-native';
let ready:Promise<void>|undefined;
export function buildNative(){
 ready??=process.env.ULTRACODE_TEST_NATIVE_READY==='1'?nativeIdentity().then(()=>{}):rebuild();
 return ready;
}
export const rebuildNative=rebuild;
