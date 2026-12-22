import type { SVGProps } from 'react';

const paths = {
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  message: 'M4 4h16v12H9l-5 4V4Zm4 5h8m-8 3h5',
  send: 'M12 19V5m-6 6 6-6 6 6',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  stop: 'M5 5h14v14H5Z',
  alert: 'M12 4 2.5 20h19L12 4Zm0 6v4m0 3h.01',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 4v5l3 2',
  arrow: 'M5 12h14m-6-6 6 6-6 6',
  arrowLeft: 'M19 12H5m6-6-6 6 6 6',
  chevron: 'm9 5 7 7-7 7',
  plus: 'M12 5v14M5 12h14',
  search: 'M21 21l-5-5M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14',
  server: 'M3 3h18v7H3Zm0 11h18v7H3ZM7 6.5h.01M7 17.5h.01',
  pencil: 'M4 20h4L19 9l-4-4L4 16Zm9-13 4 4',
  chart: 'M4 19h16M7 15v-4m5 4V5m5 10V8',
  check: 'm5 12 4 4L19 6',
  compare: 'M3 5h7v14H3Zm11 0h7v14h-7Z',
  swap: 'M7 7h12m0 0-3-3m3 3-3 3M17 17H5m0 0 3-3m-3 3 3 3',
  experiments: 'M9 3h6m-5 0v7l-5 8a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-8V3M8 15h8',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Zm10-3a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
  eyeOff: 'M17.94 17.94A10.94 10.94 0 0 1 12 19c-6 0-10-7-10-7a21.8 21.8 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c6 0 10 7 10 7a21.8 21.8 0 0 1-3.17 4.44M14.12 14.12a3 3 0 1 1-4.24-4.24M3 3l18 18',
  grid: 'M3 3h7v7H3Zm11 0h7v7h-7ZM3 14h7v7H3Zm11 0h7v7h-7Z',
  help: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm-2.5 6a2.5 2.5 0 1 1 4 2l-.75.6A2 2 0 0 0 12 13m0 3h.01',
  lock: 'M7 10V7a5 5 0 0 1 10 0v3M5 10h14v11H5Zm7 5v2',
  logout: 'M9 4H4v16h5m5-12 4 4-4 4m-6-4h10',
  menu: 'M4 6h16M4 12h16M4 18h16',
  memory: 'M7 3v3m5-3v3m5-3v3M7 18v3m5-3v3m5-3v3M3 7h3m-3 5h3m-3 5h3m12-10h3m-3 5h3m-3 5h3M6 6h12v12H6Zm4 4h4v4h-4Z',
  refresh: 'M20 7v5h-5M4 17v-5h5m-4-4a8 8 0 0 1 13-3l2 3M4 16l2 3a8 8 0 0 0 13-3',
  scenarios: 'm8 7-5 5 5 5m8-10 5 5-5 5m-3-14-2 18',
  settings: 'M4 7h16M4 17h16M8 4v6m8 4v6',
  sparkles: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Zm6 12l.9 2.1L21 18l-2.1.9L18 21l-.9-2.1L15 18l2.1-.9L18 15Z',
  checkCircle: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm-3.5 10.5 2.5 2.5 5-5',
  fileText: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Zm0 0v5h5M9 13h6M9 17h4',
  sun: 'M12 3v2m0 14v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M3 12h2m14 0h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
  moon: 'M20.3 14.5A8.5 8.5 0 0 1 9.5 3.7a8.5 8.5 0 1 0 10.8 10.8Z',
  layers: 'M12 3 3 8l9 5 9-5-9-5ZM3 12l9 5 9-5M3 16l9 5 9-5',
  terminal: 'm4 17 6-6-6-6m8 14h8',
  sliders: 'M4 6h16M4 12h16M4 18h16M9 4v4m6 2v4m-4 2v4',
  shield: 'M12 3 4 6v6c0 5 3.4 8.6 8 10 4.6-1.4 8-5 8-10V6l-8-3Zm-3 9 2 2 4-4',
  upload: 'M12 15V3m-5 5 5-5 5 5M4 17v3h16v-3',
  expand: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
  close: 'M18 6 6 18M6 6l12 12',
  panelRight: 'M3 3h18v18H3Zm12 0v18',
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, ...props }: SVGProps<SVGSVGElement> & { name: IconName }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
      <path d={paths[name]} />
    </svg>
  );
}
