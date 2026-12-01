/* Visit counting with GoatCounter (goatcounter.com): no cookies, no personal data.
 * Off until GOATCOUNTER_CODE is set.
 * Sends only the page address, the site the visitor came from, the page title and
 * the screen size. Never anything typed into the checker.
 */
'use strict';
(function () {
  const GOATCOUNTER_CODE = 'epistemic-audit'; // the code chosen at goatcounter.com, e.g. 'epistemic-audit'

  function send(params) {
    if (!GOATCOUNTER_CODE) return;
    if (navigator.doNotTrack === '1') return;
    if (/^(localhost|127\.|0\.0\.0\.0)/.test(location.hostname) || location.protocol === 'file:') return;
    const url = new URL('https://' + GOATCOUNTER_CODE + '.goatcounter.com/count');
    for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
    url.searchParams.set('rnd', Math.random().toString(36).slice(2, 7));
    try {
      if (!navigator.sendBeacon || !navigator.sendBeacon(url.toString())) {
        fetch(url.toString(), { method: 'POST', mode: 'no-cors', keepalive: true }).catch(() => {});
      }
    } catch (e) { /* counting must never break the page */ }
  }

  // One pageview
  send({
    p: location.pathname,
    r: document.referrer,
    t: document.title,
    s: [screen.width, screen.height, window.devicePixelRatio || 1].join(','),
  });

  // Named events, e.g. "check-run" or "example-amr"
  window.eaCount = function (name) { send({ p: name, t: name, e: 'true' }); };
})();
