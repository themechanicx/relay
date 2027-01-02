'use strict';

/**
 * Determine whether the desktop client should use electron-updater ('auto')
 * or read-only GitHub Releases manual download checks ('manual').
 *
 * Unsigned macOS builds cannot update in-place via Squirrel.Mac, so darwin
 * defaults to manual checks unless verified code signing is explicitly enabled.
 *
 * @param {{ platform: string, isPortableBuild: boolean, hasMacCodeSigning?: boolean }} opts
 * @returns {'auto' | 'manual'}
 */
function getDesktopUpdateMode(opts) {
  const platform = String(opts?.platform || '');
  const isPortableBuild = Boolean(opts?.isPortableBuild);
  const hasMacCodeSigning = Boolean(opts?.hasMacCodeSigning);

  if (isPortableBuild) {
    return 'manual';
  }
  if (platform === 'darwin' && !hasMacCodeSigning) {
    return 'manual';
  }
  return 'auto';
}

module.exports = {
  getDesktopUpdateMode,
};
