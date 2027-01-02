'use strict';

const assert = require('node:assert/strict');
const { getDesktopUpdateMode } = require('../src/updater-policy.cjs');

assert.equal(getDesktopUpdateMode({ platform: 'win32', isPortableBuild: false }), 'auto');
assert.equal(getDesktopUpdateMode({ platform: 'win32', isPortableBuild: true }), 'manual');
assert.equal(getDesktopUpdateMode({ platform: 'linux', isPortableBuild: false }), 'auto');
assert.equal(getDesktopUpdateMode({ platform: 'linux', isPortableBuild: true }), 'manual');
assert.equal(getDesktopUpdateMode({ platform: 'darwin', isPortableBuild: false }), 'manual');
assert.equal(
  getDesktopUpdateMode({ platform: 'darwin', isPortableBuild: false, hasMacCodeSigning: false }),
  'manual',
);
assert.equal(
  getDesktopUpdateMode({ platform: 'darwin', isPortableBuild: false, hasMacCodeSigning: true }),
  'auto',
);
assert.equal(
  getDesktopUpdateMode({ platform: 'darwin', isPortableBuild: true, hasMacCodeSigning: true }),
  'manual',
);

console.log('updater-policy tests passed (8/8 assertions)');
