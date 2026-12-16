/**
 * 语义化主题 token。
 *
 * 组件只引用语义色（title / accent / ok / warn / err / muted / faint / border /
 * model / userBg / userFg / selectedBg / code / heading / link），不直接写 ANSI 颜色码；
 * 换主题只改这里。`NO_COLOR=1` 时所有 helper 退化为纯文本。
 */
import { useColor } from './text.js'

/** 内置主题：深色（默认）、浅色、高对比度。 */
const THEMES = {
  dark: {
    title: '1;38;5;255',
    accent: '38;5;75',
    accentBold: '1;38;5;75',
    ok: '38;5;78',
    warn: '38;5;179',
    err: '38;5;203',
    muted: '38;5;246',
    faint: '38;5;240',
    border: '38;5;239',
    model: '38;5;141',
    userBg: '48;5;236',
    userFg: '38;5;255',
    selectedBg: '48;5;238;38;5;255;1',
    code: '38;5;250;48;5;236',
    heading: '1;38;5;75',
    link: '4;38;5;75',
  },
  light: {
    title: '1;38;5;234',
    accent: '38;5;25',
    accentBold: '1;38;5;25',
    ok: '38;5;28',
    warn: '38;5;130',
    err: '38;5;160',
    muted: '38;5;242',
    faint: '38;5;245',
    border: '38;5;250',
    model: '38;5;91',
    userBg: '48;5;254',
    userFg: '38;5;234',
    selectedBg: '48;5;253;38;5;234;1',
    code: '38;5;235;48;5;254',
    heading: '1;38;5;25',
    link: '4;38;5;25',
  },
  'high-contrast': {
    title: '1;97',
    accent: '1;96',
    accentBold: '1;96',
    ok: '1;92',
    warn: '1;93',
    err: '1;91',
    muted: '37',
    faint: '2;37',
    border: '1;37',
    model: '1;95',
    userBg: '48;5;236',
    userFg: '1;97',
    selectedBg: '7',
    code: '97',
    heading: '1;96',
    link: '4;96',
  },
}

export const THEME_NAMES = Object.keys(THEMES)

let currentName = 'dark'

/** 切换主题；未知名字返回 false。 */
export function setTheme(name) {
  if (!Object.prototype.hasOwnProperty.call(THEMES, name)) return false
  currentName = name
  return true
}

export function themeName() {
  return currentName
}

function code(name) {
  return THEMES[currentName][name]
}

/** 原始 SGR 起始序列（给需要自己拼一行的组件用；NO_COLOR 时为空串）。 */
export function sgr(name) {
  return useColor ? `\x1b[${code(name)}m` : ''
}

export function resetSgr() {
  return useColor ? '\x1b[0m' : ''
}

function paintName(name, text) {
  if (!useColor) return String(text)
  const c = code(name)
  return c === undefined ? String(text) : `\x1b[${c}m${text}\x1b[0m`
}

export const title = (text) => paintName('title', text)
export const accent = (text) => paintName('accent', text)
export const accentBold = (text) => paintName('accentBold', text)
export const ok = (text) => paintName('ok', text)
export const warn = (text) => paintName('warn', text)
export const err = (text) => paintName('err', text)
export const muted = (text) => paintName('muted', text)
export const faint = (text) => paintName('faint', text)
export const border = (text) => paintName('border', text)
export const model = (text) => paintName('model', text)
export const codeText = (text) => paintName('code', text)
export const heading = (text) => paintName('heading', text)
export const link = (text) => paintName('link', text)
export const selected = (text) => paintName('selectedBg', text)

/** 小标签：[标准模式] / [完全权限] */
export function chip(text, tone = 'accent') {
  const fn = TONES[tone] ?? accent
  return `${faint('[')}${fn(text)}${faint(']')}`
}

const TONES = { accent, accentBold, ok, warn, err, muted, faint, model, title }
