/** Inline SVG icon set - consistent 1.6 stroke, no external icon fonts. */

import React from 'react';

interface IconProps {
  size?: number;
}

function base(props: IconProps, children: React.ReactNode): React.ReactElement {
  const size = props.size ?? 16;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export const IconGauge = (p: IconProps) => base(p, (
  <>
    <path d="M12 21a9 9 0 1 0-9-9 9.4 9.4 0 0 0 1.3 4.7" />
    <path d="M12 12l4-4" />
    <circle cx="12" cy="12" r="1.4" />
  </>
));

export const IconFolder = (p: IconProps) => base(p, (
  <>
    <path d="M3 7.5V19a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2h-8.6L9 5.5H5a2 2 0 0 0-2 2z" />
  </>
));

export const IconFolderPlus = (p: IconProps) => base(p, (
  <>
    <path d="M3 7.5V19a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2h-8.6L9 5.5H5a2 2 0 0 0-2 2z" />
    <path d="M12 11v6M9 14h6" />
  </>
));

export const IconArrowUp = (p: IconProps) => base(p, (
  <>
    <path d="M12 19V5" />
    <path d="M6 11l6-6 6 6" />
  </>
));

export const IconArrowDown = (p: IconProps) => base(p, (
  <>
    <path d="M12 5v14" />
    <path d="M6 13l6 6 6-6" />
  </>
));

export const IconFile = (p: IconProps) => base(p, (
  <>
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
    <path d="M14 3v5h5" />
  </>
));

export const IconUpload = (p: IconProps) => base(p, (
  <>
    <path d="M12 15V4" />
    <path d="M8 8l4-4 4 4" />
    <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
  </>
));

export const IconTrash = (p: IconProps) => base(p, (
  <>
    <path d="M4 7h16" />
    <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
    <path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12" />
    <path d="M10 11v6M14 11v6" />
  </>
));

export const IconConflict = (p: IconProps) => base(p, (
  <>
    <path d="M12 3 2.5 20h19z" />
    <path d="M12 10v5" />
    <circle cx="12" cy="17.6" r="0.4" fill="currentColor" />
  </>
));

export const IconSettings = (p: IconProps) => base(p, (
  <>
    <circle cx="12" cy="12" r="3" />
    <path d="M19 12a7 7 0 0 0-.2-1.6l2-1.6-2-3.4-2.4 1a7.3 7.3 0 0 0-2.8-1.6L13.2 2h-2.4l-.6 2.8a7.3 7.3 0 0 0-2.8 1.6l-2.4-1-2 3.4 2 1.6a7 7 0 0 0 0 3.2l-2 1.6 2 3.4 2.4-1a7.3 7.3 0 0 0 2.8 1.6l.6 2.8h2.4l.6-2.8a7.3 7.3 0 0 0 2.8-1.6l2.4 1 2-3.4-2-1.6c.1-.5.2-1 .2-1.6z" />
  </>
));

export const IconUsers = (p: IconProps) => base(p, (
  <>
    <circle cx="9" cy="8" r="3.4" />
    <path d="M3 20a6 6 0 0 1 12 0" />
    <path d="M16 4.6a3.4 3.4 0 0 1 0 6.8" />
    <path d="M17.5 14.4A6 6 0 0 1 21 20" />
  </>
));

export const IconPlus = (p: IconProps) => base(p, (
  <path d="M12 5v14M5 12h14" />
));

export const IconSearch = (p: IconProps) => base(p, (
  <>
    <circle cx="11" cy="11" r="6.5" />
    <path d="M20 20l-3.8-3.8" />
  </>
));

export const IconRefresh = (p: IconProps) => base(p, (
  <>
    <path d="M20 12a8 8 0 1 1-2.3-5.6" />
    <path d="M20 4v5h-5" />
  </>
));

export const IconAlert = (p: IconProps) => base(p, (
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8v5" />
    <circle cx="12" cy="16.4" r="0.4" fill="currentColor" />
  </>
));

export const IconMore = (p: IconProps) => base(p, (
  <>
    <circle cx="5.5" cy="12" r="1.2" fill="currentColor" />
    <circle cx="12" cy="12" r="1.2" fill="currentColor" />
    <circle cx="18.5" cy="12" r="1.2" fill="currentColor" />
  </>
));

export const IconCheck = (p: IconProps) => base(p, <path d="M4.5 12.5l5 5 10-11" />);

export const IconClose = (p: IconProps) => base(p, <path d="M6 6l12 12M18 6L6 18" />);

export const IconLink = (p: IconProps) => base(p, (
  <>
    <path d="M10 14a4.5 4.5 0 0 0 6.4 0l3.2-3.2a4.5 4.5 0 0 0-6.4-6.4L11.6 6" />
    <path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3.2 3.2a4.5 4.5 0 0 0 6.4 6.4l1.6-1.6" />
  </>
));

export const IconDrive = (p: IconProps) => base(p, (
  <>
    <rect x="3" y="9" width="18" height="11" rx="2" />
    <path d="M3 13h18" />
    <path d="M7.5 5L6 9M11 5L9.5 9M15 5l-1.5 4M18 6.5V9" />
  </>
));

export const IconOpen = (p: IconProps) => base(p, (
  <>
    <path d="M14 4h6v6" />
    <path d="M20 4 12 12" />
    <path d="M19 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h4" />
  </>
));

export const IconPause = (p: IconProps) => base(p, <path d="M9 5v14M15 5v14" />);

export const IconPlay = (p: IconProps) => base(p, <path d="M8 5.5v13l10-6.5z" />);

export const IconX = (p: IconProps) => base(p, <path d="M6 6l12 12M18 6 6 18" />);

export const IconBack = (p: IconProps) => base(p, (
  <>
    <path d="M15 5l-7 7 7 7" />
  </>
));

export const IconMove = (p: IconProps) => base(p, (
  <>
    <path d="M12 3v12" />
    <path d="M7 10l5 5 5-5" />
    <path d="M5 21h14" />
  </>
));

export const IconPencil = (p: IconProps) => base(p, (
  <>
    <path d="M4 20l1-4L16 5l3 3L8 19z" />
    <path d="M13.5 7.5l3 3" />
  </>
));

export const IconRestore = (p: IconProps) => base(p, (
  <>
    <path d="M4 12a8 8 0 1 1 2.3 5.6" />
    <path d="M4 20v-5h5" />
  </>
));

export const IconHistory = (p: IconProps) => base(p, (
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3.2 2" />
  </>
));

export const IconGroup = (p: IconProps) => base(p, (
  <>
    <circle cx="8" cy="9" r="3" />
    <circle cx="16.5" cy="9" r="2.4" />
    <path d="M3 19.5a5 5 0 0 1 10 0" />
    <path d="M14.5 15.6A4.6 4.6 0 0 1 21 19.5" />
  </>
));

export const IconSpark = (p: IconProps) => base(p, (
  <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" />
));
