// OpenCode 2.x (>=2.1.2) local-directory loader resolves <directory>/server before exports.
// Load the single-file bundle: OpenCode watches every module a plugin imports, and the sources are ~100 files.
export {default} from './dist/server/server.js';
