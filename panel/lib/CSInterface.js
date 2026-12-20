/**
 * Lightweight Adobe CEP CSInterface wrapper for Bol Studio.
 * Uses window.__adobe_cep__ when running inside Premiere Pro and degrades
 * gracefully in a regular browser preview so the UI can also be inspected standalone.
 */
(function (global) {
  function CSInterface() {}

  CSInterface.prototype.isInPremiere = function () {
    return typeof global.__adobe_cep__ !== 'undefined';
  };

  CSInterface.prototype.evalScript = function (script, callback) {
    if (!this.isInPremiere()) {
      if (callback) callback(JSON.stringify({ ok: false, error: 'Running outside Premiere Pro.' }));
      return;
    }
    global.__adobe_cep__.evalScript(script, callback || function () {});
  };

  CSInterface.prototype.getSystemPath = function (pathType) {
    if (!this.isInPremiere()) return '';
    return global.__adobe_cep__.getSystemPath(pathType);
  };

  CSInterface.prototype.openURLInDefaultBrowser = function (url) {
    if (this.isInPremiere() && global.cep && global.cep.util && global.cep.util.openURLInDefaultBrowser) {
      global.cep.util.openURLInDefaultBrowser(url);
    } else if (typeof global.open === 'function') {
      global.open(url, '_blank');
    }
  };

  CSInterface.prototype.getExtensionID = function () {
    if (!this.isInPremiere()) return 'studio.bol.premiere.panel';
    return global.__adobe_cep__.getExtensionId();
  };

  CSInterface.SystemPath = {
    EXTENSION: 'extension',
    USER_DATA: 'userData',
    COMMON_FILES: 'commonFiles',
    HOST_APPLICATION: 'hostApplication'
  };

  global.CSInterface = CSInterface;
})(window);
