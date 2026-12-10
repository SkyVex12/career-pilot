import type { ReactNode } from "react";

const paths = {
  plus: <path d="M12 5v14M5 12h14" />,
  star: <path d="m12 3 2.8 5.7 6.3.9-4.6 4.4 1.1 6.3-5.6-3-5.6 3 1.1-6.3L3 9.6l6.2-.9Z" />,
  search: <><circle cx="10.5" cy="10.5" r="6.75" /><path d="m16 16 4.5 4.5" /></>,
  archive: <><rect x="3" y="3.5" width="18" height="5" rx="1.5" /><path d="M5 8.5v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-10M10 12h4" /></>,
  restore: <><path d="m4 10 4-4m-4 4 4 4m-4-4h10a5 5 0 0 1 0 10h-3" /></>,
  download: <path d="M12 3v12m-4.5-4.5L12 15l4.5-4.5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />,
  upload: <path d="M12 15V3m-4.5 4.5L12 3l4.5 4.5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />,
  paperclip: <path d="m8.5 13.5 7-7a2.1 2.1 0 0 1 3 3l-9.2 9.2a4 4 0 0 1-5.7-5.7l9.2-9.2a5.6 5.6 0 0 1 7.9 7.9L12 20.4" />,
  user: <><circle cx="12" cy="8" r="3.6" /><path d="M4.5 20v-1a6 6 0 0 1 6-6h3a6 6 0 0 1 6 6v1" /></>,
  practiceTarget: <>
    <path d="M19.2 10.7a8.4 8.4 0 1 1-6-6" />
    <path d="M15 12a4.4 4.4 0 1 1-3.4-3.5" />
    <path d="m10.9 13.1 6.4-6.4m0 0-.1-3 1.9-1.9.7 2.6 2.5.6-2.2 2.1-2.8-.4Z" />
  </>,
  bot: <>
    <rect x="4" y="7" width="16" height="13" rx="4" />
    <path d="M12 3v4M2 12v3m20-3v3M9 12v1m6-1v1m-5 3h4" />
  </>,
  keyboard: <><rect x="2.5" y="5.5" width="19" height="13" rx="2.5" /><path d="M6.5 9.5h.4m3 0h.4m3 0h.4m3 0h.4M6.5 13h.4m3 0h.4m3 0h.4m3 0h.4M9 15.5h6" /></>,
  sliders: <><path d="M3 7h3m5 0h10M3 17h10m5 0h3" /><circle cx="8.5" cy="7" r="2.5" /><circle cx="15.5" cy="17" r="2.5" /></>,
  activity: <path d="M2.5 12h4l3-7 4 14 3-7h5" />,
  globe: <><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" /></>,
  files: <><rect x="7.5" y="6.5" width="12" height="15" rx="2" /><path d="M15.5 3h-9a2 2 0 0 0-2 2v12M11 11h5m-5 4h4" /></>,
  resume: <><rect x="4" y="2.5" width="16" height="19" rx="2" /><circle cx="12" cy="7.5" r="2" /><path d="M8.5 13a3.6 3.6 0 0 1 7 0M8 17h8" /></>,
  textFormat: <><path d="M9 6h11M9 12h8M9 18h11" /><path d="M4 6h.5M4 12h.5M4 18h.5" strokeWidth="3" /></>,
  textLength: <path d="M4 6h16M4 12h12M4 18h8" />,
  speaker: <><path d="m12 4-6 5H3v6h3l6 5zM15.5 9a4 4 0 0 1 0 6m2.6-9a8 8 0 0 1 0 12" /></>,
  signOut: <><path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m-1-8h12m-4-4 4 4-4 4" /></>,
  plug: <g transform="rotate(38 12 12)" strokeWidth={1.8}><path d="M9 3v5m6-5v5M6.5 8.5h11V11a5.5 5.5 0 0 1-11 0zM12 16.5v2a3 3 0 0 1-3 3H7" /></g>,
  edit: <path d="m14 6 4 4M4 20l4.6-1.1L20 7.5a2.8 2.8 0 0 0-4-4L4.9 15.1Z" />,
  phone: <path d="M8.3 3H5.4A2.4 2.4 0 0 0 3 5.7c.9 8 7.3 14.4 15.3 15.3a2.4 2.4 0 0 0 2.7-2.4v-2.9l-4.9-1.4-1.8 2a14.2 14.2 0 0 1-6.6-6.6l2-1.8Z" />,
  trash: <path d="M3 6h18M9 6V4h6v2M5.5 6l1 14h11l1-14M10 10v6M14 10v6" />,
  save: <path d="M4 3h13l4 4v14H3V4Zm3 0v6h9V3M7 21v-8h10v8" />,
  copy: <><rect x="8" y="8" width="12" height="13" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>,
  externalLink: <path d="M13 4h7v7m0-7L10 14M10 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4" />,
  link: <path d="m10 14 4-4m-5.5.5L6 13a3.5 3.5 0 0 0 5 5l2.5-2.5m-3-7L13 6a3.5 3.5 0 0 1 5 5l-2.5 2.5" />,
  unlink: <path d="m9 14-2 2a2.8 2.8 0 0 0 4 4l2-2m-2-12 2-2a2.8 2.8 0 0 1 4 4l-2 2M3 3l18 18" />,
  refresh: <><path d="M20 11a8 8 0 1 0-2.3 6.7M20 4v6h-6" /></>,
  upgrade: <><path d="M13.7 5.2a5.7 5.7 0 1 0 .6 7.3M15 2.8v4.3h-4.3" /><path d="M10.3 18.8a5.7 5.7 0 1 0 6.8-8.6M9 21.2v-4.3h4.3" /></>,
  repeat: <path d="m16 2 4 4-4 4M20 6H8a5 5 0 0 0-5 5m5 11-4-4 4-4m-4 4h12a5 5 0 0 0 5-5" />,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 6v6l4 2" /></>,
  calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M7 3v4M17 3v4M3 11h18M7 15h3m4 0h3M7 18h3" /></>,
  square: <rect x="4" y="4" width="16" height="16" rx="1" />,
  users: <><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 21v-2a4 4 0 0 0-3-3.87" /><circle cx="9" cy="7" r="4" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></>,
  video: <><rect x="2.5" y="5.5" width="13" height="13" rx="2" /><path d="m15.5 10 6-3.5v11l-6-3.5" /></>,
  folder: <path d="M3 18.5V6a2 2 0 0 1 2-2h4l2.5 3H19a2 2 0 0 1 2 2v1H8a2 2 0 0 0-2 1.5L4 19h14a2 2 0 0 0 2-1.5L22 10" />,
  monitor: <><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4" /></>,
  mouse: <><rect x="5" y="2" width="14" height="20" rx="7" /><path d="M12 2v6" /></>,
  menu: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
  compass: <><circle cx="12" cy="12" r="9" /><path d="m16 8-2.5 5.5L8 16l2.5-5.5L16 8Z" /></>,
  call: <><rect x="3" y="4" width="18" height="13" rx="3" /><path d="m8 21 4-4 4 4M8 10h2l2-3 2 6 2-3" /></>,
  briefcase: <><rect x="3" y="7" width="18" height="14" rx="3" /><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12a22 22 0 0 0 18 0M12 11v4" /></>,
  notebook: <><rect x="5" y="3" width="15" height="18" rx="2" /><path d="M3 7h4m-4 5h4m-4 5h4M11 8h5m-5 4h4" /></>,
  document: <><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9ZM14 3v6h6M8 13h8M8 17h5" /></>,
  work: <><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 7h2m4 0h2M8 11h2m4 0h2M9 21v-5h6v5" /></>,
  history: <><path d="M3 11a9 9 0 1 1 2.6 7M3 5v6h6M12 7v5l3 2" /></>,
  settings: <><path d="m9 3-.6 2-2 1-2-.5-2 3.5 1.5 1.5v3L2.4 15l2 3.5 2-.5 2 1L9 21h6l.6-2 2-1 2 .5 2-3.5-1.5-1.5v-3L21.6 9l-2-3.5-2 .5-2-1L15 3Z" /><circle cx="12" cy="12" r="3" /></>,
  mic: <><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6" /></>,
  support: <><path d="M4 13v-2a8 8 0 0 1 16 0v6a4 4 0 0 1-4 4h-3" /><rect x="3" y="11" width="4" height="7" rx="2" /><rect x="17" y="11" width="4" height="7" rx="2" /></>,
  message: <path d="M21 12a8.5 8.5 0 0 1-8.5 8.5 9 9 0 0 1-4.2-1L3 21l1.4-4.7a8.5 8.5 0 1 1 16.6-4.3Z" />,
  headphones: <><path d="M4 14v-3a8 8 0 0 1 16 0v3" /><rect x="3" y="12" width="4" height="8" rx="2" /><rect x="17" y="12" width="4" height="8" rx="2" /></>,
  circleHelp: <>
    <circle cx="12" cy="12" r="9.5" />
    <path d="M9.4 9.1a2.7 2.7 0 0 1 5.3.7c0 2.2-2.7 2.4-2.7 4.2" />
    <circle cx="12" cy="17" r="1" fill="currentColor" stroke="none" />
  </>,
  supportChat: <><path d="M20.5 11.5a8 8 0 0 1-8 8h-2L5 22l1-4.2a8 8 0 1 1 14.5-6.3Z" /><path d="M8.5 10h7M8.5 13.5h4.5" /></>,
  arrow: <path d="M4 12h16m-6-6 6 6-6 6" />,
  check: <path d="m5 12 4 4L19 6" />,
  layers: <><path d="m12 3 10 6-10 6L2 9ZM3 13l9 5 9-5M3 17l9 5 9-5" /></>,
  shield: <><path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6Z" /><path d="m8 12 3 3 5-6" /></>,
  split: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M10 4v16" /></>,
  play: <path d="m7 4 13 8-13 8z" fill="currentColor" strokeWidth="1" />,
  stop: <rect x="5" y="5" width="14" height="14" rx="1.5" fill="currentColor" stroke="none" />,
  replay: <><path d="M4 5v5h5" /><path d="M4.3 10a8 8 0 1 1 .9 6.4" /></>,
  pause: <><path d="M8 5v14m8-14v14" strokeWidth="4" /></>,
  expand: <path d="M8 3H3v5m13 13h5v-5M3 3l7 7m11 11-7-7" />,
  compact: <path d="M3 3l7 7M5 10h5V5m11 16-7-7m5 0h-5v5" />,
  chevronUp: <path d="m7 14 5-5 5 5" />,
  chevronDown: <path d="m7 10 5 5 5-5" />,
  chevronRight: <path d="m10 6 6 6-6 6" />,
  close: <path d="m6 6 12 12M6 18 18 6" />,
  power: <><path d="M12 3v9" /><path d="M6 5.3a9 9 0 1 0 12 0" /></>,
  minus: <path d="M5 12h14" />,
  thumbUp: <path d="M7 10v11H3V10Zm0 0 5-7c3 0 2 5 2 7h5a2 2 0 0 1 2 2l-2 7a2 2 0 0 1-2 2H7" />,
  thumbDown: <path d="M7 14V3H3v11Zm0 0 5 7c3 0 2-5 2-7h5a2 2 0 0 0 2-2l-2-7a2 2 0 0 0-2-2H7" />,
  code: <path d="m7 7-5 5 5 5m10-10 5 5-5 5m-4-14-4 18" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof paths;

/** A single stroke and grid for product navigation and controls. Labels belong to the control. */
export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return <svg className="ui-symbol" data-icon={name} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{paths[name]}</svg>;
}
