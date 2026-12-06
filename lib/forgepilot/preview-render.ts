/**
 * What a publish can prove about the page a preview serves.
 *
 * Verification runs inside the platform Worker, where dynamic code evaluation
 * is unavailable, so the published app cannot be executed to read a real DOM.
 * That rules out anything conclusive about styling: a heading can be styled by
 * a class chosen at runtime, a page can legitimately have no heading at all, and
 * neither is evidence that it renders wrong. So this check only fails on the one
 * thing that is evidence — a stylesheet the URL served with nothing in it. The
 * heading the script builds is still read, but only to say what was styled when
 * it can tell; it never decides the outcome.
 */

const HEADING_CALL =
  /createElement\(\s*['"](h[1-6])['"]\s*,\s*(\{[\s\S]{0,400}?\}|null)\s*[,)]/g;

export interface PreviewInspection {
  ok: boolean;
  detail: string;
}

function headingClasses(props: string): string[] {
  const match = /className\s*:\s*(?:"([^"]*)"|'([^']*)')/.exec(props);
  const value = match?.[1] ?? match?.[2] ?? '';
  return value.split(/\s+/).filter(Boolean);
}

/** `.px-3\\.5` in a selector is the class `px-3.5` on the element. */
function unescapeClass(name: string): string {
  return name.replace(/\\(.)/g, '$1');
}

/** Declarations per class selector, media queries included. */
function classDeclarations(stylesheet: string): Map<string, string> {
  const declarations = new Map<string, string>();
  // A media query still styles the page, just above a width, so its rules are
  // read as plain rules here instead of being dropped.
  const flattened = stylesheet.replace(/@media[^{]*\{/g, '{');
  for (const match of flattened.matchAll(/\.((?:\\.|[A-Za-z0-9_-])+)\s*\{([^}]*)\}/g)) {
    const name = unescapeClass(match[1] ?? '');
    const body = (match[2] ?? '').trim();
    if (!name || !body) continue;
    declarations.set(name, `${declarations.get(name) ?? ''}${body}`);
  }
  return declarations;
}

/**
 * Reads the app script and the stylesheet the URL served. An empty stylesheet
 * fails — a page served with one cannot be styled. Everything else passes, with
 * the heading reported when the sheet can be matched to it, because a class
 * computed at runtime or a page without a heading both render fine.
 */
export function inspectServedPreview(
  script: string,
  stylesheet: string
): PreviewInspection {
  const withoutComments = stylesheet.replace(/\/\*[\s\S]*?\*\//g, '');
  if (withoutComments.trim() === '') {
    return {
      ok: false,
      detail:
        'The published URL served an empty stylesheet, so the page would render unstyled.',
    };
  }

  const headings: Array<{ tag: string; classes: string[] }> = [];
  for (const match of script.matchAll(HEADING_CALL)) {
    headings.push({ tag: match[1] ?? '', classes: headingClasses(match[2] ?? '') });
  }

  if (headings.length === 0) {
    return {
      ok: true,
      detail:
        'The app script builds no heading, so there is none to cross-check; the stylesheet it serves is not empty.',
    };
  }

  const rules = classDeclarations(stylesheet);
  const styled = headings.find((heading) =>
    heading.classes.some((name) => rules.has(name))
  );
  if (!styled) {
    const first = headings[0];
    const classes = first?.classes.join(' ') || 'no classes';
    return {
      ok: true,
      detail: `The published stylesheet does not mention the heading's classes (<${
        first?.tag ?? 'h1'
      }>: ${classes}), which a class chosen at runtime would explain; the stylesheet it serves is not empty.`,
    };
  }

  const matched = styled.classes.filter((name) => rules.has(name));
  return {
    ok: true,
    detail: `The published stylesheet styles the heading the app builds (<${styled.tag}> via ${matched.join(
      ', '
    )}).`,
  };
}
