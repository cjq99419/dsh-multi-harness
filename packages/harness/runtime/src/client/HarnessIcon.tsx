/**
 * Compact 16px geometric brand marks distinguishing each agent engine across
 * sidebar session rows, hover cards, and conversation headers.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessIcon
 */

import { FishLogo, IconLayersOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './HarnessUi.module.css'

/** Props for {@link HarnessIcon}. */
export interface HarnessIconProps {
  /** Harness factory identifier (`standard`, `claude-code`, `codex`, `antigravity`). */
  readonly harness: string
  /** Square icon box dimension in CSS pixels (defaults to `14`). */
  readonly size?: number
  /** Optional extra CSS class applied to the rendered icon element. */
  readonly className?: string
}

const CODEX_ICON_PATH = [
  'M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029',
  'c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198',
  '.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155',
  '5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22',
  'a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992',
  '-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032',
  'c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781',
  'c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064',
  '.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202',
  '5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493',
  '.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087',
  'A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457z',
  'm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864',
  'l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393z',
  'm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z',
].join('')

/**
 * Render the compact engine icon for a harness factory id.
 * @param props - Engine identifier, box size, and optional CSS class.
 * @returns Decorative SVG or primitive icon element.
 */
export function HarnessIcon({ harness, size = 14, className }: HarnessIconProps) {
  const combined = className === undefined ? css.harnessIcon : `${css.harnessIcon} ${className}`
  switch (harness) {
    case 'standard':
      return <FishLogo size={size} className={combined} />
    case 'claude-code':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={combined}
        >
          <path
            d="M8 1.5V5.2M8 10.8V14.5M1.5 8H5.2M10.8 8H14.5M3.4 3.4L6 6M10 10L12.6 12.6M12.6 3.4L10 6M6 10L3.4 12.6"
            stroke="#D97757"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <circle cx="8" cy="8" r="1.5" fill="#D97757" />
        </svg>
      )
    case 'codex':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="var(--dsw-alias-label-primary, currentColor)"
          fillRule="evenodd"
          aria-hidden="true"
          className={combined}
        >
          <path clipRule="evenodd" d={CODEX_ICON_PATH} />
        </svg>
      )
    case 'antigravity':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
          className={combined}
        >
          <path
            d="M8 1.5L9.7 6.3L14.5 8L9.7 9.7L8 14.5L6.3 9.7L1.5 8L6.3 6.3Z"
            fill="#7C6CF6"
          />
        </svg>
      )
    default:
      return <IconLayersOutlineRegular size={size} className={combined} />
  }
}
