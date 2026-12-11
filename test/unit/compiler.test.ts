import {expect,test} from 'bun:test';
import {appleClangMajor,supportedCompiler} from '../../src/runtime/compiler';

// Command Line Tools updates change the clang build number; that must never break building or verification.
test('Apple clang 21 or newer is accepted regardless of build number; older or other compilers are not',()=>{
 for(const ok of ['Apple clang version 21.0.0 (clang-2100.3.34.2)\nTarget: arm64','Apple clang version 21.0.0 (clang-2100.4.1.1)','Apple clang version 21.3.1 (clang-2103.0.0.1)','Apple clang version 22.0.0 (clang-2200.0.12)'])expect(supportedCompiler(ok)).toBe(true);
 for(const bad of ['Apple clang version 20.1.0 (clang-2010.0.1)','clang version 21.0.0 (https://github.com/llvm/llvm-project)','Homebrew clang version 22.1.0',''])expect(supportedCompiler(bad)).toBe(false);
 expect(appleClangMajor('Apple clang version 21.0.0 (clang-2100.4.1.1)')).toBe(21);
});
