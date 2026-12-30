// Decides, for the server and for the native worker alike, whether an extension step closes the browser.
export const restartRequested = request => request.lifecycle === 'restart' || request.updateMode === 'restart';

// Google Chrome on macOS removes an extension through its own page, with the browser left open.
export const uninstallThroughUi = ({ platform, family, request }) => platform === 'darwin' && family === 'chrome' && !restartRequested(request);
