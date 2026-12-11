/**
 * Localized UI copy for the independent multi-harness browser plugin.
 *
 * @module @deepseek-ai/dsh-harness-runtime/client/locales
 */

export const HARNESS_LOCALE_NS = 'harnessRuntime'

export const en = {
  'chip.label': 'Harness',
  'chip.menuLabel': 'Select harness',
  'chip.switching': 'Switching harness…',
  'preset.menuLabel': 'Select agent mode',
  'model.empty': 'No models available',
  'model.standardEmpty': 'Configure API key or sign in under Settings',
  'model.loading': 'Loading models…',
  'model.retry': 'Retry',
  'model.selectLabel': 'Select model',
  'model.effortLabel': 'Reasoning effort',
  'model.effortDefault': 'Default',
  'header.hint': 'Agent harness powering this session',
} as const

export type HarnessLocaleKey = keyof typeof en

export const zh: Record<HarnessLocaleKey, string> = {
  'chip.label': '引擎',
  'chip.menuLabel': '选择 Agent 引擎',
  'chip.switching': '正在切换引擎…',
  'preset.menuLabel': '选择模式',
  'model.empty': '暂无可用模型',
  'model.standardEmpty': '请在设置中配置 API Key 或登录账号',
  'model.loading': '正在加载模型…',
  'model.retry': '重试',
  'model.selectLabel': '选择模型',
  'model.effortLabel': '推理深度',
  'model.effortDefault': '默认',
  'header.hint': '当前会话所使用的 Agent 引擎',
}

export const ja: Record<HarnessLocaleKey, string> = { ...en }
export const es: Record<HarnessLocaleKey, string> = { ...en }
export const fr: Record<HarnessLocaleKey, string> = { ...en }
export const de: Record<HarnessLocaleKey, string> = { ...en }
export const ru: Record<HarnessLocaleKey, string> = { ...en }
export const pt: Record<HarnessLocaleKey, string> = { ...en }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    harnessRuntime: HarnessLocaleKey
  }
}
