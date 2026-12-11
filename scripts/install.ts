import {nativeIdentity} from '../src/runtime/build-native';
import {verifyPublication} from '../src/storage/build-publication';
if(process.platform!=='darwin'||process.arch!=='arm64')throw Error('PLATFORM_UNSUPPORTED: preview requires Darwin arm64');
await nativeIdentity();verifyPublication();
console.info('Ultracode native provenance verified. No OpenCode configuration was modified.');
