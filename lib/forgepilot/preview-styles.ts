/**
 * A small Tailwind-compatible compiler for published previews. Publish runs in
 * the platform Worker, where there is no npm install and no Tailwind build, so
 * the utilities a generated page writes are turned into CSS here instead of
 * being left unstyled. Anything this compiler does not understand is reported
 * as a gap rather than silently dropped.
 */

export interface CompiledPreviewStyles {
  css: string;
  /** Literal class names no rule could be produced for. */
  gaps: string[];
}

const SHADES = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900'];

// The 950 shade sits in its own table so the rows above stay lined up with
// SHADES. Generated dark-theme pages write it (`bg-slate-950`), and without it
// the page kept the white reset background.
const SHADES_950: Record<string, string> = {
  slate: 'oklch(12.9% 0.042 264.695)',
  gray: 'oklch(13% 0.028 261.692)',
  zinc: 'oklch(14.1% 0.005 285.823)',
  neutral: 'oklch(14.5% 0 0)',
  stone: 'oklch(14.7% 0.004 49.25)',
  red: 'oklch(25.8% 0.092 26.042)',
  orange: 'oklch(26.6% 0.079 36.259)',
  amber: 'oklch(27.9% 0.077 45.635)',
  yellow: 'oklch(28.6% 0.066 53.813)',
  lime: 'oklch(27.4% 0.072 132.109)',
  green: 'oklch(26.6% 0.065 152.934)',
  emerald: 'oklch(26.2% 0.051 172.552)',
  teal: 'oklch(27.7% 0.046 192.524)',
  cyan: 'oklch(30.2% 0.056 229.695)',
  sky: 'oklch(29.3% 0.066 243.157)',
  blue: 'oklch(28.2% 0.091 267.935)',
  indigo: 'oklch(25.7% 0.09 281.288)',
  violet: 'oklch(28.3% 0.141 291.089)',
  purple: 'oklch(29.1% 0.149 302.717)',
  fuchsia: 'oklch(29.3% 0.136 325.661)',
  pink: 'oklch(28.4% 0.109 3.907)',
  rose: 'oklch(27.1% 0.105 12.094)',
};

// Tailwind 4’s default palette, shades 50–950, copied value for value from
// the `--color-*` entries in tailwindcss/theme.css. Tailwind 4 states them in
// oklch, so they are emitted as written: a hex conversion would clip the shades
// outside the sRGB gamut and would fall back to Tailwind 3’s other values.
const PALETTE: Record<string, readonly string[]> = {
  slate: [
    'oklch(98.4% 0.003 247.858)',
    'oklch(96.8% 0.007 247.896)',
    'oklch(92.9% 0.013 255.508)',
    'oklch(86.9% 0.022 252.894)',
    'oklch(70.4% 0.04 256.788)',
    'oklch(55.4% 0.046 257.417)',
    'oklch(44.6% 0.043 257.281)',
    'oklch(37.2% 0.044 257.287)',
    'oklch(27.9% 0.041 260.031)',
    'oklch(20.8% 0.042 265.755)',
  ],
  gray: [
    'oklch(98.5% 0.002 247.839)',
    'oklch(96.7% 0.003 264.542)',
    'oklch(92.8% 0.006 264.531)',
    'oklch(87.2% 0.01 258.338)',
    'oklch(70.7% 0.022 261.325)',
    'oklch(55.1% 0.027 264.364)',
    'oklch(44.6% 0.03 256.802)',
    'oklch(37.3% 0.034 259.733)',
    'oklch(27.8% 0.033 256.848)',
    'oklch(21% 0.034 264.665)',
  ],
  zinc: [
    'oklch(98.5% 0 0)',
    'oklch(96.7% 0.001 286.375)',
    'oklch(92% 0.004 286.32)',
    'oklch(87.1% 0.006 286.286)',
    'oklch(70.5% 0.015 286.067)',
    'oklch(55.2% 0.016 285.938)',
    'oklch(44.2% 0.017 285.786)',
    'oklch(37% 0.013 285.805)',
    'oklch(27.4% 0.006 286.033)',
    'oklch(21% 0.006 285.885)',
  ],
  neutral: [
    'oklch(98.5% 0 0)',
    'oklch(97% 0 0)',
    'oklch(92.2% 0 0)',
    'oklch(87% 0 0)',
    'oklch(70.8% 0 0)',
    'oklch(55.6% 0 0)',
    'oklch(43.9% 0 0)',
    'oklch(37.1% 0 0)',
    'oklch(26.9% 0 0)',
    'oklch(20.5% 0 0)',
  ],
  stone: [
    'oklch(98.5% 0.001 106.423)',
    'oklch(97% 0.001 106.424)',
    'oklch(92.3% 0.003 48.717)',
    'oklch(86.9% 0.005 56.366)',
    'oklch(70.9% 0.01 56.259)',
    'oklch(55.3% 0.013 58.071)',
    'oklch(44.4% 0.011 73.639)',
    'oklch(37.4% 0.01 67.558)',
    'oklch(26.8% 0.007 34.298)',
    'oklch(21.6% 0.006 56.043)',
  ],
  red: [
    'oklch(97.1% 0.013 17.38)',
    'oklch(93.6% 0.032 17.717)',
    'oklch(88.5% 0.062 18.334)',
    'oklch(80.8% 0.114 19.571)',
    'oklch(70.4% 0.191 22.216)',
    'oklch(63.7% 0.237 25.331)',
    'oklch(57.7% 0.245 27.325)',
    'oklch(50.5% 0.213 27.518)',
    'oklch(44.4% 0.177 26.899)',
    'oklch(39.6% 0.141 25.723)',
  ],
  orange: [
    'oklch(98% 0.016 73.684)',
    'oklch(95.4% 0.038 75.164)',
    'oklch(90.1% 0.076 70.697)',
    'oklch(83.7% 0.128 66.29)',
    'oklch(75% 0.183 55.934)',
    'oklch(70.5% 0.213 47.604)',
    'oklch(64.6% 0.222 41.116)',
    'oklch(55.3% 0.195 38.402)',
    'oklch(47% 0.157 37.304)',
    'oklch(40.8% 0.123 38.172)',
  ],
  amber: [
    'oklch(98.7% 0.022 95.277)',
    'oklch(96.2% 0.059 95.617)',
    'oklch(92.4% 0.12 95.746)',
    'oklch(87.9% 0.169 91.605)',
    'oklch(82.8% 0.189 84.429)',
    'oklch(76.9% 0.188 70.08)',
    'oklch(66.6% 0.179 58.318)',
    'oklch(55.5% 0.163 48.998)',
    'oklch(47.3% 0.137 46.201)',
    'oklch(41.4% 0.112 45.904)',
  ],
  yellow: [
    'oklch(98.7% 0.026 102.212)',
    'oklch(97.3% 0.071 103.193)',
    'oklch(94.5% 0.129 101.54)',
    'oklch(90.5% 0.182 98.111)',
    'oklch(85.2% 0.199 91.936)',
    'oklch(79.5% 0.184 86.047)',
    'oklch(68.1% 0.162 75.834)',
    'oklch(55.4% 0.135 66.442)',
    'oklch(47.6% 0.114 61.907)',
    'oklch(42.1% 0.095 57.708)',
  ],
  lime: [
    'oklch(98.6% 0.031 120.757)',
    'oklch(96.7% 0.067 122.328)',
    'oklch(93.8% 0.127 124.321)',
    'oklch(89.7% 0.196 126.665)',
    'oklch(84.1% 0.238 128.85)',
    'oklch(76.8% 0.233 130.85)',
    'oklch(64.8% 0.2 131.684)',
    'oklch(53.2% 0.157 131.589)',
    'oklch(45.3% 0.124 130.933)',
    'oklch(40.5% 0.101 131.063)',
  ],
  green: [
    'oklch(98.2% 0.018 155.826)',
    'oklch(96.2% 0.044 156.743)',
    'oklch(92.5% 0.084 155.995)',
    'oklch(87.1% 0.15 154.449)',
    'oklch(79.2% 0.209 151.711)',
    'oklch(72.3% 0.219 149.579)',
    'oklch(62.7% 0.194 149.214)',
    'oklch(52.7% 0.154 150.069)',
    'oklch(44.8% 0.119 151.328)',
    'oklch(39.3% 0.095 152.535)',
  ],
  emerald: [
    'oklch(97.9% 0.021 166.113)',
    'oklch(95% 0.052 163.051)',
    'oklch(90.5% 0.093 164.15)',
    'oklch(84.5% 0.143 164.978)',
    'oklch(76.5% 0.177 163.223)',
    'oklch(69.6% 0.17 162.48)',
    'oklch(59.6% 0.145 163.225)',
    'oklch(50.8% 0.118 165.612)',
    'oklch(43.2% 0.095 166.913)',
    'oklch(37.8% 0.077 168.94)',
  ],
  teal: [
    'oklch(98.4% 0.014 180.72)',
    'oklch(95.3% 0.051 180.801)',
    'oklch(91% 0.096 180.426)',
    'oklch(85.5% 0.138 181.071)',
    'oklch(77.7% 0.152 181.912)',
    'oklch(70.4% 0.14 182.503)',
    'oklch(60% 0.118 184.704)',
    'oklch(51.1% 0.096 186.391)',
    'oklch(43.7% 0.078 188.216)',
    'oklch(38.6% 0.063 188.416)',
  ],
  cyan: [
    'oklch(98.4% 0.019 200.873)',
    'oklch(95.6% 0.045 203.388)',
    'oklch(91.7% 0.08 205.041)',
    'oklch(86.5% 0.127 207.078)',
    'oklch(78.9% 0.154 211.53)',
    'oklch(71.5% 0.143 215.221)',
    'oklch(60.9% 0.126 221.723)',
    'oklch(52% 0.105 223.128)',
    'oklch(45% 0.085 224.283)',
    'oklch(39.8% 0.07 227.392)',
  ],
  sky: [
    'oklch(97.7% 0.013 236.62)',
    'oklch(95.1% 0.026 236.824)',
    'oklch(90.1% 0.058 230.902)',
    'oklch(82.8% 0.111 230.318)',
    'oklch(74.6% 0.16 232.661)',
    'oklch(68.5% 0.169 237.323)',
    'oklch(58.8% 0.158 241.966)',
    'oklch(50% 0.134 242.749)',
    'oklch(44.3% 0.11 240.79)',
    'oklch(39.1% 0.09 240.876)',
  ],
  blue: [
    'oklch(97% 0.014 254.604)',
    'oklch(93.2% 0.032 255.585)',
    'oklch(88.2% 0.059 254.128)',
    'oklch(80.9% 0.105 251.813)',
    'oklch(70.7% 0.165 254.624)',
    'oklch(62.3% 0.214 259.815)',
    'oklch(54.6% 0.245 262.881)',
    'oklch(48.8% 0.243 264.376)',
    'oklch(42.4% 0.199 265.638)',
    'oklch(37.9% 0.146 265.522)',
  ],
  indigo: [
    'oklch(96.2% 0.018 272.314)',
    'oklch(93% 0.034 272.788)',
    'oklch(87% 0.065 274.039)',
    'oklch(78.5% 0.115 274.713)',
    'oklch(67.3% 0.182 276.935)',
    'oklch(58.5% 0.233 277.117)',
    'oklch(51.1% 0.262 276.966)',
    'oklch(45.7% 0.24 277.023)',
    'oklch(39.8% 0.195 277.366)',
    'oklch(35.9% 0.144 278.697)',
  ],
  violet: [
    'oklch(96.9% 0.016 293.756)',
    'oklch(94.3% 0.029 294.588)',
    'oklch(89.4% 0.057 293.283)',
    'oklch(81.1% 0.111 293.571)',
    'oklch(70.2% 0.183 293.541)',
    'oklch(60.6% 0.25 292.717)',
    'oklch(54.1% 0.281 293.009)',
    'oklch(49.1% 0.27 292.581)',
    'oklch(43.2% 0.232 292.759)',
    'oklch(38% 0.189 293.745)',
  ],
  purple: [
    'oklch(97.7% 0.014 308.299)',
    'oklch(94.6% 0.033 307.174)',
    'oklch(90.2% 0.063 306.703)',
    'oklch(82.7% 0.119 306.383)',
    'oklch(71.4% 0.203 305.504)',
    'oklch(62.7% 0.265 303.9)',
    'oklch(55.8% 0.288 302.321)',
    'oklch(49.6% 0.265 301.924)',
    'oklch(43.8% 0.218 303.724)',
    'oklch(38.1% 0.176 304.987)',
  ],
  fuchsia: [
    'oklch(97.7% 0.017 320.058)',
    'oklch(95.2% 0.037 318.852)',
    'oklch(90.3% 0.076 319.62)',
    'oklch(83.3% 0.145 321.434)',
    'oklch(74% 0.238 322.16)',
    'oklch(66.7% 0.295 322.15)',
    'oklch(59.1% 0.293 322.896)',
    'oklch(51.8% 0.253 323.949)',
    'oklch(45.2% 0.211 324.591)',
    'oklch(40.1% 0.17 325.612)',
  ],
  pink: [
    'oklch(97.1% 0.014 343.198)',
    'oklch(94.8% 0.028 342.258)',
    'oklch(89.9% 0.061 343.231)',
    'oklch(82.3% 0.12 346.018)',
    'oklch(71.8% 0.202 349.761)',
    'oklch(65.6% 0.241 354.308)',
    'oklch(59.2% 0.249 0.584)',
    'oklch(52.5% 0.223 3.958)',
    'oklch(45.9% 0.187 3.815)',
    'oklch(40.8% 0.153 2.432)',
  ],
  rose: [
    'oklch(96.9% 0.015 12.422)',
    'oklch(94.1% 0.03 12.58)',
    'oklch(89.2% 0.058 10.001)',
    'oklch(81% 0.117 11.638)',
    'oklch(71.2% 0.194 13.428)',
    'oklch(64.5% 0.246 16.439)',
    'oklch(58.6% 0.253 17.585)',
    'oklch(51.4% 0.222 16.935)',
    'oklch(45.5% 0.188 13.697)',
    'oklch(41% 0.159 10.272)',
  ],
};

const SPACING: Record<string, string> = {
  '0': '0px',
  '0.5': '0.125rem',
  '1': '0.25rem',
  '1.5': '0.375rem',
  '2': '0.5rem',
  '2.5': '0.625rem',
  '3': '0.75rem',
  '3.5': '0.875rem',
  '4': '1rem',
  '5': '1.25rem',
  '6': '1.5rem',
  '7': '1.75rem',
  '8': '2rem',
  '9': '2.25rem',
  '10': '2.5rem',
  '11': '2.75rem',
  '12': '3rem',
  '14': '3.5rem',
  '16': '4rem',
  '20': '5rem',
  '24': '6rem',
  '28': '7rem',
  '32': '8rem',
  '36': '9rem',
  '40': '10rem',
  '44': '11rem',
  '48': '12rem',
  '52': '13rem',
  '56': '14rem',
  '60': '15rem',
  '64': '16rem',
  '72': '18rem',
  '80': '20rem',
  '96': '24rem',
};

const SIDES: Record<string, readonly string[]> = {
  '': ['top', 'right', 'bottom', 'left'],
  x: ['left', 'right'],
  y: ['top', 'bottom'],
  t: ['top'],
  r: ['right'],
  b: ['bottom'],
  l: ['left'],
};

const DISPLAY: Record<string, string> = {
  block: 'block',
  'inline-block': 'inline-block',
  inline: 'inline',
  flex: 'flex',
  'inline-flex': 'inline-flex',
  grid: 'grid',
  'inline-grid': 'inline-grid',
  hidden: 'none',
  contents: 'contents',
};

const POSITION = ['static', 'fixed', 'absolute', 'relative', 'sticky'];

const FONT_WEIGHTS: Record<string, string> = {
  thin: '100',
  extralight: '200',
  light: '300',
  normal: '400',
  medium: '500',
  semibold: '600',
  bold: '700',
  extrabold: '800',
  black: '900',
};

const TEXT_SIZES: Record<string, readonly [string, string]> = {
  xs: ['0.75rem', '1rem'],
  sm: ['0.875rem', '1.25rem'],
  base: ['1rem', '1.5rem'],
  lg: ['1.125rem', '1.75rem'],
  xl: ['1.25rem', '1.75rem'],
  '2xl': ['1.5rem', '2rem'],
  '3xl': ['1.875rem', '2.25rem'],
  '4xl': ['2.25rem', '2.5rem'],
  '5xl': ['3rem', '1'],
};

const MAX_WIDTHS: Record<string, string> = {
  none: 'none',
  xs: '20rem',
  sm: '24rem',
  md: '28rem',
  lg: '32rem',
  xl: '36rem',
  '2xl': '42rem',
  '3xl': '48rem',
  '4xl': '56rem',
  '5xl': '64rem',
  '6xl': '72rem',
  '7xl': '80rem',
};

const RADII: Record<string, string> = {
  '': '0.25rem',
  none: '0',
  sm: '0.125rem',
  md: '0.375rem',
  lg: '0.5rem',
  xl: '0.75rem',
  '2xl': '1rem',
  '3xl': '1.5rem',
  full: '9999px',
};

const SHADOWS: Record<string, string> = {
  '': '0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)',
  sm: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
  md: '0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)',
  lg: '0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)',
  xl: '0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)',
  '2xl': '0 25px 50px -12px rgb(0 0 0 / 0.25)',
  inner: 'inset 0 2px 4px 0 rgb(0 0 0 / 0.05)',
  none: '0 0 #0000',
};

const FONT_STACKS: Record<string, string> = {
  sans: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
  serif: 'ui-serif, Georgia, Cambria, "Times New Roman", serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, monospace',
};

const LINE_HEIGHTS: Record<string, string> = {
  none: '1',
  tight: '1.25',
  snug: '1.375',
  normal: '1.5',
  relaxed: '1.625',
  loose: '2',
};

const TRACKING: Record<string, string> = {
  tighter: '-0.05em',
  tight: '-0.025em',
  normal: '0',
  wide: '0.025em',
  wider: '0.05em',
  widest: '0.1em',
};

const FLEX: Record<string, string> = {
  'flex-1': 'flex: 1 1 0%;',
  'flex-auto': 'flex: 1 1 auto;',
  'flex-initial': 'flex: 0 1 auto;',
  'flex-none': 'flex: none;',
  'flex-row': 'flex-direction: row;',
  'flex-row-reverse': 'flex-direction: row-reverse;',
  'flex-col': 'flex-direction: column;',
  'flex-col-reverse': 'flex-direction: column-reverse;',
  'flex-wrap': 'flex-wrap: wrap;',
  'flex-wrap-reverse': 'flex-wrap: wrap-reverse;',
  'flex-nowrap': 'flex-wrap: nowrap;',
  grow: 'flex-grow: 1;',
  'grow-0': 'flex-grow: 0;',
  shrink: 'flex-shrink: 1;',
  'shrink-0': 'flex-shrink: 0;',
};

const ALIGN: Record<string, string> = {
  start: 'flex-start',
  end: 'flex-end',
  center: 'center',
  baseline: 'baseline',
  stretch: 'stretch',
};

const JUSTIFY: Record<string, string> = {
  start: 'flex-start',
  end: 'flex-end',
  center: 'center',
  between: 'space-between',
  around: 'space-around',
  evenly: 'space-evenly',
};

const CURSORS: Record<string, string> = {
  pointer: 'pointer',
  default: 'default',
  'not-allowed': 'not-allowed',
  text: 'text',
  move: 'move',
  wait: 'wait',
};

const TRANSITION_PROPERTIES: Record<string, string> = {
  colors: 'color, background-color, border-color, text-decoration-color, fill, stroke, outline-color',
  opacity: 'opacity',
  shadow: 'box-shadow',
  transform: 'transform, translate, scale, rotate',
  all: 'color, background-color, border-color, text-decoration-color, fill, stroke, outline-color, opacity, box-shadow, transform, translate, scale, rotate, filter, backdrop-filter',
  none: 'none',
};

const TRANSITION_TIMING = 'cubic-bezier(0.4, 0, 0.2, 1)';

const EASE: Record<string, string> = {
  linear: 'linear',
  in: 'cubic-bezier(0.4, 0, 1, 1)',
  out: 'cubic-bezier(0, 0, 0.2, 1)',
  'in-out': TRANSITION_TIMING,
};

/** The shadow a ring class paints; the width is its only argument. */
function ringShadow(width: string): string {
  return `--tw-ring-width: ${width}; box-shadow: var(--tw-shadow, 0 0 #0000), var(--tw-ring-inset,) 0 0 0 var(--tw-ring-width) var(--tw-ring-color, currentColor);`;
}

const MEDIA: Record<string, string> = {
  sm: '640px',
  md: '768px',
  lg: '1024px',
  xl: '1280px',
  '2xl': '1536px',
};

const STATES: Record<string, string> = {
  placeholder: '::placeholder',
  hover: ':hover',
  focus: ':focus',
  'focus-visible': ':focus-visible',
  active: ':active',
  disabled: ':disabled',
  visited: ':visited',
};

/** Escapes what a class name may carry: `.` `:` `/` and friends. */
export function escapeClass(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character}`);
}

/** One opacity step, as Tailwind writes it: `50`, or `[0.35]` for any value. */
function mixOver(paint: string, alpha: string | undefined): string | null {
  if (alpha === undefined) return paint;
  const percent = /^\[(.+)\]$/.test(alpha)
    ? Number.parseFloat(alpha.slice(1, -1)) * 100
    : Number(alpha);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  return `color-mix(in oklab, ${paint} ${percent}%, transparent)`;
}

function solidColor(value: string): string | null {
  if (value === 'white') return '#ffffff';
  if (value === 'black') return '#000000';
  if (value === 'transparent') return 'transparent';
  if (value === 'current' || value === 'currentColor') return 'currentColor';
  const match = /^([a-z]+)-(50|950|[1-9]00)$/.exec(value);
  if (!match) return null;
  const family = PALETTE[match[1] ?? ''];
  if (match[2] === '950') return SHADES_950[match[1] ?? ''] ?? null;
  return family?.[SHADES.indexOf(match[2] ?? '')] ?? null;
}

/** A colour name with an optional alpha suffix: `red-900/50`. */
function color(value: string): string | null {
  const [name, alpha] = value.split('/');
  const paint = solidColor(name ?? '');
  return paint ? mixOver(paint, alpha) : null;
}

function lengthValue(name: string, value: string): string | null {
  if (value === 'auto') return 'auto';
  if (value === 'full') return '100%';
  if (value === 'screen') return /^h|^min-h|^max-h/.test(name) ? '100vh' : '100vw';
  if (value === 'min') return 'min-content';
  if (value === 'max') return 'max-content';
  if (value === 'fit') return 'fit-content';
  const arbitrary = /^\[(.+)\]$/.exec(value);
  if (arbitrary) return arbitrary[1] ?? null;
  const fraction = /^(\d+)\/(\d+)$/.exec(value);
  if (fraction) {
    return `${(Number(fraction[1]) / Number(fraction[2])) * 100}%`;
  }
  return SPACING[value] ?? null;
}

/** The declarations for one utility, or null when this compiler cannot express it. */
function declarationsFor(base: string): string | null {
  const display = DISPLAY[base];
  if (display) return `display: ${display};`;
  if (POSITION.includes(base)) return `position: ${base};`;
  if (base === 'truncate') {
    return 'overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
  }
  if (base === 'sr-only') {
    return 'position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border-width: 0;';
  }

  const box = /^([pm])([xytrbl]?)-(.+)$/.exec(base);
  if (box) {
    const kind = box[1] === 'p' ? 'padding' : 'margin';
    const sides = SIDES[box[2] ?? ''];
    const value = box[3] === 'auto' ? 'auto' : SPACING[box[3] ?? ''];
    if (sides && value) {
      return sides.map((side) => `${kind}-${side}: ${value};`).join(' ');
    }
  }

  const negative = /^-([mt][xytrbl]?)-(.+)$/.exec(base);
  if (negative) {
    const kind = negative[1]?.startsWith('m') ? 'margin' : 'padding';
    const sides = SIDES[negative[1]?.slice(1) ?? ''];
    const size = SPACING[negative[2] ?? ''];
    if (sides && size) {
      return sides.map((side) => `${kind}-${side}: -${size};`).join(' ');
    }
  }

  const gap = /^gap(-[xy])?-(.+)$/.exec(base);
  if (gap) {
    const size = SPACING[gap[2] ?? ''];
    if (size) {
      if (gap[1] === '-x') return `column-gap: ${size};`;
      if (gap[1] === '-y') return `row-gap: ${size};`;
      return `gap: ${size};`;
    }
  }

  const size = /^(w|h|min-w|min-h|max-w|max-h)-(.+)$/.exec(base);
  if (size) {
    const name = size[1] ?? 'w';
    if (name === 'max-w') {
      const named = MAX_WIDTHS[size[2] ?? ''];
      if (named) return `max-width: ${named};`;
    }
    const property = {
      w: 'width',
      h: 'height',
      'min-w': 'min-width',
      'min-h': 'min-height',
      'max-w': 'max-width',
      'max-h': 'max-height',
    }[name];
    const value = lengthValue(name, size[2] ?? '');
    if (property && value) return `${property}: ${value};`;
  }

  if (base.startsWith('text-')) {
    const value = base.slice(5);
    const fontSize = TEXT_SIZES[value];
    if (fontSize) return `font-size: ${fontSize[0]}; line-height: ${fontSize[1]};`;
    if (['left', 'center', 'right', 'justify', 'start', 'end'].includes(value)) {
      return `text-align: ${value};`;
    }
    const paint = color(value);
    if (paint) return `color: ${paint};`;
  }

  if (base.startsWith('font-')) {
    const value = base.slice(5);
    const weight = FONT_WEIGHTS[value];
    if (weight) return `font-weight: ${weight};`;
    const stack = FONT_STACKS[value];
    if (stack) return `font-family: ${stack};`;
  }

  if (base.startsWith('bg-')) {
    const paint = color(base.slice(3));
    if (paint) return `background-color: ${paint};`;
  }

  // Ring shares Tailwind's own custom properties, so a colour class and a width
  // class on the same element compose whichever order the page writes them in.
  if (base === 'ring-inset') return '--tw-ring-inset: inset;';
  const ringWidth = /^ring-(0|1|2|4|8)$/.exec(base);
  if (ringWidth) return ringShadow(`${ringWidth[1]}px`);
  if (base === 'ring') return ringShadow('1px');
  if (base.startsWith('ring-')) {
    const paint = color(base.slice(5));
    if (paint) return `--tw-ring-color: ${paint};`;
  }

  if (base === 'transition' || /^transition-(colors|opacity|shadow|transform|all|none)$/.test(base)) {
    const named = base === 'transition' ? 'all' : base.slice(11);
    return `transition-property: ${TRANSITION_PROPERTIES[named]}; transition-duration: 150ms; transition-timing-function: ${TRANSITION_TIMING};`;
  }
  const duration = /^duration-(75|100|150|200|300|500|700|1000)$/.exec(base);
  if (duration) return `transition-duration: ${duration[1]}ms;`;
  const easing = /^ease-(linear|in|out|in-out)$/.exec(base);
  if (easing) return `transition-timing-function: ${EASE[easing[1] ?? ''] ?? TRANSITION_TIMING};`;

  const underlineOffset = /^underline-offset-(0|1|2|4|8)$/.exec(base);
  if (underlineOffset) return `text-underline-offset: ${underlineOffset[1]}px;`;

  if (base === 'outline-none') return 'outline-style: none;';
  if (base === 'outline') return 'outline-style: solid; outline-width: 1px;';
  const outlineWidth = /^outline-(0|1|2|4|8)$/.exec(base);
  if (outlineWidth) return `outline-width: ${outlineWidth[1]}px;`;
  if (base.startsWith('outline-')) {
    const paint = color(base.slice(8));
    if (paint) return `outline-color: ${paint};`;
  }

  if (base === 'border') {
    // The colour comes from the preview's reset, the way Tailwind's preflight
    // supplied it, so a page that also names a border colour wins on specificity.
    return 'border-width: 1px; border-style: solid;';
  }
  const borderWidth = /^border-(0|2|4|8)$/.exec(base);
  if (borderWidth) return `border-width: ${borderWidth[1]}px;`;
  const borderSide = /^border-([trblxy])(?:-(0|2|4|8))?$/.exec(base);
  if (borderSide) {
    const width = borderSide[2] ? `${borderSide[2]}px` : '1px';
    const sides = SIDES[borderSide[1] ?? ''] ?? [];
    return sides
      .map((side) => `border-${side}-width: ${width}; border-${side}-style: solid;`)
      .join(' ');
  }
  if (['border-solid', 'border-dashed', 'border-dotted', 'border-none'].includes(base)) {
    return `border-style: ${base.slice(7)};`;
  }
  if (base.startsWith('border-')) {
    const paint = color(base.slice(7));
    if (paint) return `border-color: ${paint};`;
  }

  if (base === 'rounded' || base.startsWith('rounded-')) {
    const key = base === 'rounded' ? '' : base.slice(8);
    const radius = RADII[key];
    if (radius) return `border-radius: ${radius};`;
  }

  if (base === 'shadow' || base.startsWith('shadow-')) {
    const key = base === 'shadow' ? '' : base.slice(7);
    const shadow = SHADOWS[key];
    if (shadow) {
      // The ring rule reads the same variables, so a page with both a shadow
      // and a ring keeps the two effects whichever class comes last.
      return `--tw-shadow: ${shadow}; box-shadow: var(--tw-shadow), var(--tw-ring-inset,) 0 0 0 var(--tw-ring-width, 0px) var(--tw-ring-color, transparent);`;
    }
  }

  const flex = FLEX[base];
  if (flex) return flex;

  const align = /^items-(start|end|center|baseline|stretch)$/.exec(base);
  if (align) return `align-items: ${ALIGN[align[1] ?? '']};`;

  const justify = /^justify-(start|end|center|between|around|evenly)$/.exec(base);
  if (justify) {
    const value = JUSTIFY[justify[1] ?? ''];
    if (value) return `justify-content: ${value};`;
  }

  const self = /^self-(auto|start|end|center|stretch)$/.exec(base);
  if (self) {
    const value = ALIGN[self[1] ?? ''] ?? self[1];
    if (value) return `align-self: ${value};`;
  }

  const gridCols = /^grid-cols-(\d{1,2})$/.exec(base);
  if (gridCols) {
    const count = Number(gridCols[1]);
    if (count >= 1 && count <= 12) {
      return `grid-template-columns: repeat(${count}, minmax(0, 1fr));`;
    }
  }
  const colSpan = /^col-span-(full|\d{1,2})$/.exec(base);
  if (colSpan) {
    return colSpan[1] === 'full'
      ? 'grid-column: 1 / -1;'
      : `grid-column: span ${Number(colSpan[1])} / span ${Number(colSpan[1])};`;
  }

  const inset = /^(inset|inset-x|inset-y|top|right|bottom|left)-(.+)$/.exec(base);
  if (inset) {
    const value = lengthValue(inset[1] ?? '', inset[2] ?? '');
    if (value) {
      const property = { inset: 'inset', 'inset-x': 'left,right', 'inset-y': 'top,bottom' }[
        inset[1] ?? ''
      ];
      if (property) {
        return property
          .split(',')
          .map((side) => `${side}: ${value};`)
          .join(' ');
      }
      return `${inset[1]}: ${value};`;
    }
  }

  const zIndex = /^z-(0|10|20|30|40|50|auto)$/.exec(base);
  if (zIndex) return `z-index: ${zIndex[1]};`;

  const opacity = /^opacity-(\d{1,3})$/.exec(base);
  if (opacity) {
    const percent = Number(opacity[1]);
    if (percent % 5 === 0 && percent <= 100) return `opacity: ${percent / 100};`;
  }

  const overflow = /^overflow(?:-([xy]))?-(auto|hidden|visible|scroll)$/.exec(base);
  if (overflow) {
    return `overflow${overflow[1] ? `-${overflow[1]}` : ''}: ${overflow[2]};`;
  }

  const leading = /^leading-(none|tight|snug|normal|relaxed|loose)$/.exec(base);
  if (leading) return `line-height: ${LINE_HEIGHTS[leading[1] ?? '']};`;

  const tracking = /^tracking-(tighter|tight|normal|wide|wider|widest)$/.exec(base);
  if (tracking) return `letter-spacing: ${TRACKING[tracking[1] ?? '']};`;

  if (['uppercase', 'lowercase', 'capitalize', 'normal-case'].includes(base)) {
    return `text-transform: ${base === 'normal-case' ? 'none' : base};`;
  }
  if (['underline', 'line-through', 'no-underline'].includes(base)) {
    return `text-decoration-line: ${base === 'no-underline' ? 'none' : base};`;
  }
  if (base === 'italic' || base === 'not-italic') {
    return `font-style: ${base === 'italic' ? 'italic' : 'normal'};`;
  }
  if (base === 'tabular-nums') return 'font-variant-numeric: tabular-nums;';
  if (base === 'break-words') return 'overflow-wrap: break-word;';
  if (base === 'select-none') return 'user-select: none;';

  const whitespace = /^whitespace-(normal|nowrap|pre|pre-line|pre-wrap)$/.exec(base);
  if (whitespace) return `white-space: ${whitespace[1]};`;

  const cursor = /^cursor-(pointer|default|not-allowed|text|move|wait)$/.exec(base);
  if (cursor) return `cursor: ${CURSORS[cursor[1] ?? '']};`;

  return null;
}

function ruleFor(token: string): string | null {
  const parts = token.split(':');
  if (parts.length > 2) return null;
  const variant = parts.length === 2 ? parts[0] : null;
  const base = parts.length === 2 ? parts[1] : token;
  if (!base) return null;

  // Tailwind also writes a placeholder colour without a variant prefix.
  const placeholderColor = !variant && base.startsWith('placeholder-')
    ? color(base.slice(12))
    : null;
  if (placeholderColor) {
    return `.${escapeClass(token)}::placeholder { color: ${placeholderColor}; }`;
  }

  const space = /^space-([xy])-(.+)$/.exec(base);
  const divideWidth = /^divide-([xy])$/.exec(base);
  const divideColor = divideWidth ? null : /^divide-(.+)$/.exec(base);
  const declarations = space
    ? (() => {
        const size = SPACING[space[2] ?? ''];
        if (!size) return null;
        return space[1] === 'y' ? `margin-top: ${size};` : `margin-left: ${size};`;
      })()
    : divideWidth
      ? (() => {
          const side = divideWidth[1] === 'y' ? 'top' : 'left';
          return `border-${side}-width: 1px; border-${side}-style: solid;`;
        })()
      : divideColor
        ? (() => {
            const paint = color(divideColor[1] ?? '');
            return paint ? `border-color: ${paint};` : null;
          })()
        : declarationsFor(base);
  if (!declarations) return null;

  const selector = `.${escapeClass(token)}`;
  if (space || divideWidth || divideColor) {
    return `${selector} > * + * { ${declarations} }`;
  }
  if (!variant) return `${selector} { ${declarations} }`;

  const state = STATES[variant];
  if (state) return `${selector}${state} { ${declarations} }`;
  const width = MEDIA[variant];
  if (width) {
    return `@media (min-width: ${width}) { ${selector} { ${declarations} } }`;
  }
  return null;
}

/** Removes Tailwind-only directives a browser cannot run from project CSS. */
function sanitizeProjectCss(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@import\s+[^;]*tailwindcss[^;]*;/gi, '')
    .replace(/@tailwind\s+[^;]+;/gi, '')
    .replace(/@theme(?:\s+[^{]+)?\s*\{/gi, ':root {')
    .trim();
}

/** Class names a project stylesheet defines in its selectors. */
function cssClassNames(css: string): Set<string> {
  const names = new Set<string>();
  let prelude = '';
  let quote = '';

  for (let index = 0; index < css.length; index += 1) {
    const char = css[index] ?? '';
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '\\') {
      prelude += char;
      if (index + 1 < css.length) {
        prelude += css[index + 1];
        index += 1;
      }
      continue;
    }
    if (char === '{') {
      const selector = prelude.trim();
      if (selector && !selector.startsWith('@')) {
        const withoutStrings = selector.replace(/(["'])(?:\\.|(?!\1)[\s\S])*\1/g, '');
        for (const match of withoutStrings.matchAll(
          /\.((?:\\.|[A-Za-z0-9_-]|[^\x00-\x7F])+)/g
        )) {
          const name = match[1]?.replace(/\\(.)/g, '$1');
          if (name) names.add(name);
        }
      }
      prelude = '';
      continue;
    }
    if (char === ';' || char === '}') {
      prelude = '';
      continue;
    }
    prelude += char;
  }

  return names;
}

/**
 * Compiles the literal class names a page writes into CSS. Rules are emitted
 * once per class, in first-seen order. Project CSS is appended after the
 * compiled utilities, and a class it defines is not reported as a gap.
 */
export function compilePreviewStyles(
  classNames: Iterable<string>,
  projectCss: Iterable<string> = []
): CompiledPreviewStyles {
  const rules: string[] = [];
  const gaps = new Set<string>();
  const seen = new Set<string>();
  const customSources = [...projectCss].map(sanitizeProjectCss).filter(Boolean);
  const customClasses = new Set<string>();
  for (const source of customSources) {
    for (const name of cssClassNames(source)) customClasses.add(name);
  }

  for (const className of classNames) {
    const token = className.trim();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    const rule = ruleFor(token);
    if (rule) rules.push(rule);
    else if (!customClasses.has(token)) gaps.add(token);
  }

  const custom = customSources.join('\n');
  if (custom) rules.push(custom);
  return { css: rules.join('\n'), gaps: [...gaps].sort() };
}
