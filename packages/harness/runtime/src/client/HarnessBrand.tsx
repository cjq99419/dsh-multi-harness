/**
 * Clean sidebar and hero brand marks and title for DSH Multi Harness
 * (without the local-build version pill or upstream DeepSeek whale silhouette).
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/HarnessBrand
 */

import { FishLogo } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './HarnessSettingsSection.module.css'

/** Sidebar whale mark registered on `sidebar.brand.mark`. */
export function HarnessBrandMark({ size }: PropsRuntime<'sidebar.brand.mark'>) {
  return <FishLogo size={size} />
}

/** Sidebar product title registered on `sidebar.brand.name` without version badge. */
export function HarnessBrandName({ t }: PropsRuntime<'sidebar.brand.name'> & PropsLocale<'harnessRuntime'>) {
  return <span className={css.brandTitle}>{t('brand.name')}</span>
}

/** Centered blank-session hero brand mark registered on `conversation.hero.brand.mark`. */
export function HarnessHeroBrandMark({ size, className }: PropsRuntime<'conversation.hero.brand.mark'>) {
  return <FishLogo size={size} className={className} />
}
