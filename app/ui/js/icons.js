'use strict';
// 16px line icons (stroke 1.5, currentColor), drawn for FastCompute. Built with createElementNS (no innerHTML).
(function () {
  const NS = 'http://www.w3.org/2000/svg';
  const c = (cx, cy, r) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;
  const rr = (x, y, w, h, r) => `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${-(w - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${-r}v${-(h - 2 * r)}a${r} ${r} 0 0 1 ${r} ${-r}Z`;

  const ICONS = {
    home: ['M2.25 7.25 8 2.5l5.75 4.75', 'M3.75 6.25v7.25h8.5V6.25', 'M6.5 13.5v-4h3v4'],
    cpu: [rr(3.75, 3.75, 8.5, 8.5, 1.5), rr(6.25, 6.25, 3.5, 3.5, 0.5), 'M6 1.5v2.25M10 1.5v2.25M6 12.25v2.25M10 12.25v2.25M1.5 6h2.25M1.5 10h2.25M12.25 6h2.25M12.25 10h2.25'],
    ram: [rr(1.5, 4.25, 13, 6.5, 1), 'M4.5 6.5v2M7 6.5v2M9.5 6.5v2M12 6.5v2', 'M3.75 10.75v2M6.25 10.75v2M9.75 10.75v2M12.25 10.75v2'],
    gpu: [rr(1.5, 3.75, 13, 8.5, 1.5), c(6, 8, 2), 'M10.25 6.5h2M10.25 9.5h2', 'M3.5 12.25v1.75'],
    storage: ['M2.5 4c0-1.1 2.46-2 5.5-2s5.5.9 5.5 2-2.46 2-5.5 2-5.5-.9-5.5-2Z', 'M2.5 4v8c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2V4', 'M2.5 8c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2'],
    box: ['M8 1.75 14 5v6L8 14.25 2 11V5l6-3.25Z', 'M2 5l6 3.25L14 5', 'M8 8.25v6'],
    gear: [c(8, 8, 2.25), 'M8 1.5v1.75M8 12.75v1.75M1.5 8h1.75M12.75 8h1.75M3.4 3.4l1.25 1.25M11.35 11.35l1.25 1.25M3.4 12.6l1.25-1.25M11.35 4.65l1.25-1.25', c(8, 8, 4.75)],
    coin: [c(8, 8, 6.25), c(8, 8, 3.25)],
    wallet: [rr(1.75, 3.75, 12.5, 9.5, 1.5), 'M1.75 6.5h9.5', rr(9.75, 8, 4.5, 3, 0.75), 'M3.5 3.75 10.5 1.75l1 2'],
    star: ['M8 1.75l1.85 3.95 4.15.5-3.05 2.9.8 4.15L8 11.2l-3.75 2.05.8-4.15L2 6.2l4.15-.5L8 1.75Z'],
    heart: ['M8 13.75 2.5 8.2a3.65 3.65 0 0 1 5.16-5.16L8 3.4l.34-.36A3.65 3.65 0 0 1 13.5 8.2Z'],
    chat: ['M2.5 2.75h11a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-6L4.5 13.75v-2.5h-2a1 1 0 0 1-1-1v-6.5a1 1 0 0 1 1-1Z', 'M5 7h.01M8 7h.01M11 7h.01'],
    shield: ['M8 1.75 13 3.5v4c0 3.2-2.2 5.6-5 6.75C5.2 13.1 3 10.7 3 7.5v-4L8 1.75Z'],
    terminal: [rr(1.5, 2.5, 13, 11, 1.5), 'M4.5 6l2 2-2 2', 'M8.5 10.5h3'],
    play: ['M5 3.25v9.5L12.5 8 5 3.25Z'],
    stop: [rr(4, 4, 8, 8, 1)],
    upload: ['M8 10.5v-8', 'M5 5.5l3-3 3 3', 'M2.5 10.5v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2'],
    download: ['M8 2.5v8', 'M5 7.5l3 3 3-3', 'M2.5 10.5v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2'],
    trash: ['M2.5 4.5h11', 'M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5', 'M4 4.5l.7 8.6a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-8.6'],
    folder: ['M1.75 4.25a1 1 0 0 1 1-1h3.1l1.4 1.5h5.9a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1V4.25Z'],
    copy: [rr(5.5, 5.5, 8, 8, 1.5), 'M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2'],
    check: ['M3 8.5l3 3 7-7'],
    'check-circle': [c(8, 8, 6.25), 'M5.25 8.25l2 2 3.5-4'],
    alert: ['M8 2 14.5 13.5h-13L8 2Z', 'M8 6.5v3', 'M8 11.5v.01'],
    info: [c(8, 8, 6.25), 'M8 7.5v4', 'M8 5v.01'],
    help: [c(8, 8, 6.25), 'M6.1 6.2a2 2 0 0 1 3.85.75c0 1.3-1.95 1.65-1.95 2.8', 'M8 11.75v.01'],
    x: ['M4 4l8 8M12 4l-8 8'],
    'x-circle': [c(8, 8, 6.25), 'M6 6l4 4M10 6l-4 4'],
    user: [c(8, 5.5, 2.75), 'M2.75 14c.6-2.6 2.7-4.25 5.25-4.25s4.65 1.65 5.25 4.25'],
    signout: ['M6 2.5H3.5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1H6', 'M10 5l3 3-3 3', 'M13 8H6'],
    plus: ['M8 3v10M3 8h10'],
    lock: [rr(3, 7, 10, 7, 1.5), 'M5.5 7V5a2.5 2.5 0 0 1 5 0v2'],
    globe: [c(8, 8, 6.25), 'M1.75 8h12.5', 'M8 1.75c1.8 1.9 2.6 4 2.6 6.25S9.8 12.35 8 14.25C6.2 12.35 5.4 10.25 5.4 8S6.2 3.65 8 1.75Z'],
    sparkle: ['M8 2l1.3 3.7L13 7l-3.7 1.3L8 12l-1.3-3.7L3 7l3.7-1.3L8 2Z'],
    send: ['M14 2 7 9', 'M14 2 9.5 14 7 9 2 6.5 14 2Z'],
    code: ['M5.5 4.5 2 8l3.5 3.5', 'M10.5 4.5 14 8l-3.5 3.5'],
    list: ['M5.5 4h8M5.5 8h8M5.5 12h8', 'M2.5 4h.01M2.5 8h.01M2.5 12h.01'],
    inbox: ['M1.75 9.5 3.5 3h9l1.75 6.5v3.25a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1V9.5Z', 'M1.75 9.5H5.5l1 1.5h3l1-1.5h3.75'],
    server: [rr(2, 2.5, 12, 4.5, 1), rr(2, 9, 12, 4.5, 1), 'M4.5 4.75h.01M4.5 11.25h.01'],
    desktop: [rr(1.5, 2.25, 13, 9, 1.25), 'M6 14h4', 'M8 11.25V14'],
    mouse: [rr(4, 1.75, 8, 12.5, 4), 'M8 4.25v2.5'],
    activity: ['M1.5 8h3l2-5 3 10 2-5h3'],
    clock: [c(8, 8, 6.25), 'M8 4.5V8l2.5 1.5'],
    refresh: ['M13.5 8a5.5 5.5 0 1 1-1.6-3.9', 'M13.5 2.5v3h-3'],
    search: [c(7, 7, 4.5), 'M10.5 10.5 14 14'],
    cart: ['M1.5 2.5h2l1.5 7.5h7.25l1.5-5.25H4.25', c(6.25, 13, 1), c(11.5, 13, 1)],
    share: ['M8 1.75v8.5', 'M5 4.75l3-3 3 3', 'M3 8.5v5.25h10V8.5'],
    filter: ['M2 3.5h12M4.5 8h7M7 12.5h2'],
    phone: [rr(4.25, 1.5, 7.5, 13, 1.5), 'M7 12h2'],
    chevron: ['M6 3.5 10.5 8 6 12.5'],
    rented: [rr(8, 2, 6.5, 5, 1), 'M11.25 7v2M9.5 9h3.5', c(4, 8.5, 1.9), 'M1.25 14c.3-1.65 1.35-2.6 2.75-2.6S6.45 12.35 6.75 14', 'M9.5 13h3.5'],
  };

  // Official multi-colour Google "G" (allowed on sign-in buttons).
  const GOOGLE = [
    ['#4285F4', 'M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.91c1.7-1.57 2.69-3.88 2.69-6.62Z'],
    ['#34A853', 'M9 18c2.43 0 4.47-.8 5.96-2.18l-2.91-2.26c-.8.54-1.84.86-3.05.86-2.34 0-4.33-1.58-5.04-3.71H.96v2.33A9 9 0 0 0 9 18Z'],
    ['#FBBC05', 'M3.96 10.71A5.41 5.41 0 0 1 3.68 9c0-.59.1-1.17.28-1.71V4.96H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.04l3-2.33Z'],
    ['#EA4335', 'M9 3.58c1.32 0 2.51.45 3.44 1.35l2.58-2.58A8.65 8.65 0 0 0 9 0 9 9 0 0 0 .96 4.96l3 2.33C4.67 5.16 6.66 3.58 9 3.58Z'],
  ];

  FC.icon = function (name, size) {
    const s = size || 16;
    if (name === 'google') {
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('viewBox', '0 0 18 18');
      svg.setAttribute('width', String(s));
      svg.setAttribute('height', String(s));
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('class', 'icon icon-google');
      for (const [fill, d] of GOOGLE) {
        const p = document.createElementNS(NS, 'path');
        p.setAttribute('d', d);
        p.setAttribute('fill', fill);
        svg.appendChild(p);
      }
      return svg;
    }
    const parts = ICONS[name];
    if (!parts) return null;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(s));
    svg.setAttribute('height', String(s));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', `icon icon-${name}`);
    for (const d of parts) {
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  };
  FC.hasIcon = (name) => name === 'google' || Object.prototype.hasOwnProperty.call(ICONS, name);
})();
