/**
 * Minimal, bounded MPEG-DASH (MPD) handling for the proxy and stream gate.
 *
 * Scope is deliberately narrow: static (VOD), single-Period, unencrypted
 * manifests. Live/dynamic, multi-period and DRM manifests are rejected with a
 * typed error so the player can fail over to another source instead of trying
 * to buffer a shape we do not support.
 *
 * The parser is a small hand-rolled tokenizer (no XML dependency added). It
 * records raw offsets for attribute values and text nodes so rewriting can
 * splice replacements into the original bytes, preserving everything else
 * (namespaces, unknown elements, whitespace) verbatim. DOCTYPE/entities are
 * rejected outright: they are never needed in an MPD and are the classic
 * XXE/billion-laughs vector.
 */

export class DashError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DashError';
    this.code = code; // 'not_dash' | 'dash_unsupported' | 'manifest_too_large'
  }
}

export const TEMPLATE_IDENTIFIERS = new Set([
  'Number',
  'Bandwidth',
  'Time',
  'RepresentationID',
  'SegmentNumber',
  'SubNumber',
]);
// Format tags follow dash.js: $Number%04d$, $Number%04X$, ... (% flags/width/conversion).
const TEMPLATE_TOKEN_RE = /\$(Number|Bandwidth|Time|RepresentationID|SegmentNumber|SubNumber)(?:%[-+ #0]*\d*[a-zA-Z])?\$/g;

/** Returns the identifier names found inside a template string, in order. */
export function templateIdentifiersIn(text) {
  return [...String(text || '').matchAll(TEMPLATE_TOKEN_RE)].map((m) => m[1]);
}

/* ------------------------------------------------------------------ */
/* XML entity decoding (attribute values / text)                       */
/* ------------------------------------------------------------------ */

function escapeXmlText(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeXmlAttr(text) {
  return escapeXmlText(text).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function decodeEntities(text) {
  if (!text.includes('&')) return text;
  return text
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&#(\d+);/g, (whole, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/&amp;/gi, '&');
}

/* ------------------------------------------------------------------ */
/* Tokenizer                                                           */
/* ------------------------------------------------------------------ */

/**
 * Tokenizes `text` into start/end/self-closing/text tokens with raw offsets.
 * Throws DashError('not_dash') on malformed markup, DOCTYPE, or unbalanced
 * tags (a cheap well-formedness gate before any rewriting happens).
 */
export function tokenizeDash(text) {
  const src = String(text || '');
  const tokens = [];
  const stack = [];
  let i = 0;
  let rootSeen = false;

  const pushText = (start, end) => {
    if (end <= start) return;
    tokens.push({ type: 'text', start, end, raw: src.slice(start, end), value: decodeEntities(src.slice(start, end)) });
  };

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      pushText(i, src.length);
      break;
    }
    if (lt > i) pushText(i, lt);

    if (src.startsWith('<!--', lt)) {
      const close = src.indexOf('-->', lt + 4);
      if (close === -1) throw new DashError('not_dash', 'Malformed MPD (unterminated comment).');
      tokens.push({ type: 'comment', start: lt, end: close + 3 });
      i = close + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const close = src.indexOf(']]>', lt + 9);
      if (close === -1) throw new DashError('not_dash', 'Malformed MPD (unterminated CDATA).');
      const end = close + 3;
      tokens.push({ type: 'text', start: lt, end, raw: src.slice(lt, end), value: src.slice(lt + 9, close) });
      i = end;
      continue;
    }
    if (src.startsWith('<?', lt)) {
      const close = src.indexOf('?>', lt + 2);
      if (close === -1) throw new DashError('not_dash', 'Malformed MPD (unterminated processing instruction).');
      tokens.push({ type: 'pi', start: lt, end: close + 2 });
      i = close + 2;
      continue;
    }
    if (/^<!doctype/i.test(src.slice(lt, lt + 9))) {
      throw new DashError('not_dash', 'MPD with a DOCTYPE is not supported.');
    }
    if (src.startsWith('<!', lt)) {
      throw new DashError('not_dash', 'MPD declarations are not supported.');
    }

    if (src[lt + 1] === '/') {
      const close = src.indexOf('>', lt + 2);
      if (close === -1) throw new DashError('not_dash', 'Malformed MPD (unterminated closing tag).');
      const rawName = src.slice(lt + 2, close).trim();
      const name = rawName.split(/\s+/)[0];
      const open = stack.pop();
      if (!open || open.name !== name) {
        throw new DashError('not_dash', `Malformed MPD (unexpected closing tag </${name}>).`);
      }
      tokens.push({ type: 'end', name, start: lt, end: close + 1, openIndex: open.tokenIndex });
      i = close + 1;
      continue;
    }

    // Start / self-closing tag: scan to '>' respecting quoted attribute values.
    let j = lt + 1;
    let quote = null;
    while (j < src.length) {
      const ch = src[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      } else if (ch === '<') {
        throw new DashError('not_dash', 'Malformed MPD (unexpected "<" inside a tag).');
      }
      j += 1;
    }
    if (j >= src.length) throw new DashError('not_dash', 'Malformed MPD (unterminated tag).');
    const selfClosing = /\/\s*>$/.test(src.slice(lt, j + 1));
    const inner = src.slice(lt + 1, selfClosing ? j - 1 : j);
    const nameMatch = /^\s*([^\s/>]+)/.exec(inner);
    if (!nameMatch) throw new DashError('not_dash', 'Malformed MPD (tag without a name).');
    const name = nameMatch[1];
    const localName = name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;

    // Attributes with value offsets (relative to the whole document).
    const attrs = [];
    const attrRegionStart = lt + 1 + nameMatch[0].length;
    const attrRegion = src.slice(attrRegionStart, j);
    const attrRe = /([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*')/g;
    let am;
    while ((am = attrRe.exec(attrRegion))) {
      const quoted = am[2];
      const valueStart = attrRegionStart + am.index + am[0].indexOf(quoted) + 1;
      const valueEnd = valueStart + quoted.length - 2;
      attrs.push({
        name: am[1],
        localName: am[1].includes(':') ? am[1].slice(am[1].indexOf(':') + 1) : am[1],
        value: decodeEntities(src.slice(valueStart, valueEnd)),
        valueStart,
        valueEnd,
      });
    }

    const token = {
      type: selfClosing ? 'selfclose' : 'start',
      name,
      localName,
      start: lt,
      end: j + 1,
      attrs,
      parentLocalName: stack.length ? stack[stack.length - 1].localName : null,
      parentTokenIndex: stack.length ? stack[stack.length - 1].tokenIndex : -1,
    };
    if (!rootSeen && stack.length === 0) {
      token.isRoot = true;
      rootSeen = true;
    }
    const tokenIndex = tokens.length;
    tokens.push(token);
    if (!selfClosing) {
      token.tokenIndex = tokenIndex;
      stack.push(token);
    }
    i = j + 1;
  }

  if (stack.length) {
    throw new DashError('not_dash', `Malformed MPD (unclosed <${stack[stack.length - 1].name}>).`);
  }
  return tokens;
}

function attrValue(token, localName) {
  const attr = (token.attrs || []).find((a) => a.localName === localName);
  return attr ? attr.value : null;
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

/**
 * Validates that a document is a static, single-Period, unencrypted MPD with
 * at least one Representation. Returns { tokens, type, periodCount,
 * representations } for reuse by the rewriter. Throws DashError otherwise.
 */
export function inspectDashManifest(text) {
  const src = String(text || '');
  if (!src.trim()) throw new DashError('not_dash', 'Empty MPD.');
  const tokens = tokenizeDash(src);

  const root = tokens.find((t) => t.isRoot);
  if (!root || root.localName !== 'MPD') {
    throw new DashError('not_dash', 'Not a DASH manifest (missing <MPD> root).');
  }
  const type = (attrValue(root, 'type') || 'static').trim().toLowerCase();
  if (type !== 'static') {
    throw new DashError('dash_unsupported', 'Live/dynamic DASH manifests are not supported.');
  }
  if (tokens.some((t) => t.type !== 'text' && t.type !== 'comment' && t.type !== 'pi' && t.localName === 'ContentProtection')) {
    throw new DashError('dash_unsupported', 'Encrypted (DRM) DASH manifests are not supported.');
  }
  const periods = tokens.filter((t) => (t.type === 'start' || t.type === 'selfclose') && t.localName === 'Period');
  if (periods.length !== 1) {
    throw new DashError('dash_unsupported', 'Only single-Period DASH manifests are supported.');
  }
  const representations = tokens.filter(
    (t) => (t.type === 'start' || t.type === 'selfclose') && t.localName === 'Representation',
  );
  if (!representations.length) {
    throw new DashError('dash_unsupported', 'DASH manifest has no Representation.');
  }
  // EventStream / live-ish constructs are out of scope.
  if (tokens.some((t) => t.localName === 'EventStream' || t.localName === 'ServerURL')) {
    throw new DashError('dash_unsupported', 'DASH manifest uses unsupported live constructs.');
  }
  return { tokens, type, periodCount: periods.length, representations: representations.length };
}

/**
 * Validates a template identifier value (as substituted by dash.js into the
 * request path, e.g. the `42` in `seg-42.m4s`) before it is substituted into a
 * signed upstream URL. Only literal URL-path-safe characters are allowed — no
 * slashes, query/fragment delimiters, whitespace, controls or percent escapes
 * (`%2e%2e`/`%2f` would be normalized/decoded as path traversal after URL
 * resolution) — so substitution can never change the target host or escape
 * the template's directory.
 */
export function isSafeTemplateValue(value) {
  const v = String(value ?? '');
  if (!v || v.length > 128) return false;
  return /^[A-Za-z0-9._~+-]+$/.test(v) && v !== '.' && !v.includes('..');
}

/**
 * Replaces each `$Identifier$` token in a template URL with a `__rrpN__`
 * sentinel (N = identifier order). The signed token carries the sentinel form;
 * the URL handed to dash.js keeps `$Identifier$` tokens (which dash.js itself
 * substitutes at request time), and the proxy path route recovers the values
 * by matching the requested suffix against the sentinel template.
 */
export function sentinelizeTemplate(text) {
  const identifiers = [];
  // dash.js turns `$$` into a literal `$` in substituted requests, so the
  // signed template form must carry a single `$` there (protect it while
  // tokenizing, then restore as one literal dollar).
  const DOLLAR_MARK = '\u0001';
  const protectedText = String(text || '').replace(/\$\$/g, DOLLAR_MARK);
  const tokenized = protectedText.replace(TEMPLATE_TOKEN_RE, (_m, id) => {
    const sentinel = `__rrp${identifiers.length}__`;
    identifiers.push(id);
    return sentinel;
  });
  return { templated: tokenized.split(DOLLAR_MARK).join('$'), identifiers };
}

/** Restores `$Identifier$` tokens in a sentinel path for dash.js substitution. */
export function restoreTemplateTokens(pathname, identifiers) {
  return String(pathname || '').replace(/__rrp(\d+)__/g, (whole, n) => {
    const id = identifiers[Number(n)];
    return id ? `$${id}$` : whole;
  });
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a decoded request path (or pathname + query string) against a
 * sentinel template (`/seg/__rrp0__.m4s?token=__rrp1__`). Returns the captured
 * identifier values in order, or null when the request does not match the
 * template shape or a captured value is unsafe. Comparison is against the
 * full path, so a token cannot be replayed against sibling upstream paths or
 * with attacker-chosen query parameters.
 */
export function matchTemplatePath(templatePath, requestPath) {
  const pattern = '^' + escapeRegExp(String(templatePath || '')).replace(/__rrp\d+__/g, '([^/]+)') + '$';
  const m = new RegExp(pattern).exec(String(requestPath || ''));
  if (!m) return null;
  const values = m.slice(1);
  return values.every(isSafeTemplateValue) ? values : null;
}

/** Substitutes sentinel placeholders with captured values; null if any is missing. */
export function substituteSentinelValues(text, values) {
  let ok = true;
  const out = String(text || '').replace(/__rrp(\d+)__/g, (whole, n) => {
    const v = Array.isArray(values) ? values[Number(n)] : undefined;
    if (typeof v !== 'string' || !isSafeTemplateValue(v)) {
      ok = false;
      return whole;
    }
    return v;
  });
  return ok ? out : null;
}

/**
 * Rewrites media references in an already-validated MPD.
 *
 * `signRef(ref, { template, baseUrl, parentUrl })` is supplied by the proxy
 * (it owns the SSRF/host policy and token signing) and returns a same-origin
 * replacement string or null when the target is rejected (`parentUrl` is the
 * manifest URL, used as the host-policy parent). A rejected reference or
 * BaseURL fails the whole manifest with DashError('dash_unsupported') so no
 * upstream URL is left live for dash.js to fetch directly:
 *  - template=false: `ref` is a fully resolved absolute URL (BaseURL stack
 *    already applied). Plain references become `/api/proxy?t=…` tokens.
 *  - template=true: `ref` is a template string (contains `$Number$` etc.);
 *    dash.js substitutes identifier values at request time, so the result is
 *    the path-proxy wrapper `/api/proxy/p/<token>/<sentinel path>` — the token
 *    signs the sentinel form (`__rrpN__` per identifier) and the URL handed to
 *    dash.js keeps `$Identifier$` tokens for its own substitution.
 *
 * Effective BaseURL resolution follows DASH: each ancestor <BaseURL> (MPD →
 * Period → AdaptationSet → Representation) resolves against the previous one,
 * starting at the manifest URL. A <BaseURL> element's text is replaced with
 * the path-wrapper around its resolved value so nested relative references
 * keep working through the proxy after dash.js resolves them.
 */
export function rewriteDashManifest(text, tokens, manifestUrl, signRef) {
  const edits = [];
  // Open-element stack: { localName, tokenIndex, baseUrl, baseIsTemplate }
  const stack = [
    {
      localName: '#root',
      tokenIndex: -1,
      baseUrl: manifestUrl,
      // Resolution base for <BaseURL> children: siblings must NOT chain onto each
      // other (each resolves against the parent's pre-BaseURL base), while child
      // refs use the effective base. `declaredBaseUrl` tracks the pre-sibling base.
      declaredBaseUrl: manifestUrl,
      rawBaseUrl: null,
      baseIsTemplate: false,
    },
  ];
  const currentBase = () => stack[stack.length - 1].baseUrl;

  const resolveAbs = (ref, base) => {
    // A query string on an enclosing <BaseURL> (e.g. `?token=...`) applies to
    // relative child refs; WHATWG URL resolution would otherwise drop it.
    let target = String(ref || '');
    const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//');
    if (!isAbsolute && !/[?#]/.test(target)) {
      try {
        const search = new URL(base).search;
        if (search) target += search;
      } catch {
        /* base validated below */
      }
    }
    try {
      return new URL(target, base).href;
    } catch {
      return null;
    }
  };

  const rejectRef = () => {
    throw new DashError('dash_unsupported', 'DASH manifest contains a reference that cannot be proxied.');
  };

  const rewriteAttr = (token, attr) => {
    const raw = attr.value;
    if (!raw || /^(data|blob|skd):/i.test(raw)) return;
    const hasTemplate = templateIdentifiersIn(raw).length > 0;
    if (hasTemplate) {
      // Absolute/protocol-relative templates are resolved like relative ones so
      // signRef's host policy decides: same-host/proxy-allowed refs are
      // rewritten through the path proxy; rejected refs fail the manifest.
      // A relative template under a templated base cannot be signed faithfully
      // (the base tokens would be lost), so fail closed instead of leaving a
      // live relative template in the proxied MPD.
      const base = currentBase();
      if (!/^[a-z][a-z0-9+.-]*:/i.test(raw) && !raw.startsWith('//') && templateIdentifiersIn(base).length) rejectRef();
      const absTemplate = resolveAbs(raw, base);
      if (!absTemplate) rejectRef();
      const signed = signRef(absTemplate, { template: true, parentUrl: manifestUrl });
      if (!signed) rejectRef();
      edits.push({ start: attr.valueStart, end: attr.valueEnd, replacement: escapeXmlAttr(signed) });
      return;
    }
    const abs = resolveAbs(raw, currentBase());
    if (!abs) rejectRef();
    const signed = signRef(abs, { template: false, parentUrl: manifestUrl });
    if (!signed) rejectRef();
    edits.push({ start: attr.valueStart, end: attr.valueEnd, replacement: escapeXmlAttr(signed) });
  };

  for (let idx = 0; idx < tokens.length; idx++) {
    const token = tokens[idx];
    if (token.type === 'start' || token.type === 'selfclose') {
      const parentEntry = stack[stack.length - 1];
      if (token.localName === 'BaseURL') {
        const next = tokens[idx + 1];
        const textToken = next && next.type === 'text' ? next : null;
        const rawText = textToken ? textToken.value.trim() : '';
        // Sibling <BaseURL>s resolve against the parent's declared (pre-BaseURL)
        // base, never against a previous sibling: two siblings `cdn1/` + `cdn2/`
        // must not combine into `cdn1/cdn2/`.
        const resolutionBase = parentEntry.declaredBaseUrl ?? parentEntry.baseUrl;
        if (rawText && templateIdentifiersIn(rawText).length) rejectRef();
        const abs = rawText ? resolveAbs(rawText, resolutionBase) : parentEntry.baseUrl;
        // DASH semantics: a <BaseURL> sets the base for its PARENT element's
        // subtree (it is a sibling of Period/AdaptationSet, not an ancestor),
        // so it mutates the parent frame rather than pushing its own. Frames
        // pushed afterwards inherit the updated effective base; the last
        // sibling wins for child refs, each signed against its own resolution.
        if (textToken) {
          if (!abs) rejectRef();
          const signed = signRef(abs, { template: false, baseUrl: true, parentUrl: manifestUrl });
          if (!signed) rejectRef();
          // Escaping preserves XML well-formedness for signed query strings
          // (`?a=1&b=2`) in both attribute values and element text.
          edits.push({ start: textToken.start, end: textToken.end, replacement: escapeXmlText(signed) });
        }
        parentEntry.baseUrl = abs || parentEntry.baseUrl;
        parentEntry.rawBaseUrl = rawText || parentEntry.rawBaseUrl || null;
        continue;
      }

      // SegmentTemplate / SegmentList / single-segment references.
      if (token.localName === 'SegmentTemplate') {
        for (const attr of token.attrs || []) {
          if (attr.localName === 'media' || attr.localName === 'initialization' || attr.localName === 'index') {
            rewriteAttr(token, attr);
          }
        }
      } else if (token.localName === 'SegmentURL') {
        for (const attr of token.attrs || []) {
          if (attr.localName === 'media' || attr.localName === 'index') rewriteAttr(token, attr);
        }
      } else if (token.localName === 'Initialization') {
        for (const attr of token.attrs || []) {
          if (attr.localName === 'sourceURL') rewriteAttr(token, attr);
        }
      } else if (token.localName === 'RepresentationIndex') {
        for (const attr of token.attrs || []) {
          if (attr.localName === 'sourceURL') rewriteAttr(token, attr);
        }
      }

      if (token.type === 'start') {
        stack.push({
          localName: token.localName,
          tokenIndex: idx,
          // Children inherit the enclosing base-resolution state: baseUrl is
          // the parent's EFFECTIVE base (after its own <BaseURL> applied), and
          // declaredBaseUrl for this frame's <BaseURL> children is that same
          // effective base — nested relative BaseURLs chain (MPD /cdn2/ +
          // Representation cdn3/ -> /cdn2/cdn3/), while siblings within this
          // frame resolve against declaredBaseUrl without combining.
          baseUrl: parentEntry.baseUrl,
          declaredBaseUrl: parentEntry.baseUrl,
          rawBaseUrl: parentEntry.rawBaseUrl || null,
          baseIsTemplate: false,
        });
      }
    } else if (token.type === 'end') {
      // Pop back to the matching open element (tolerates the void-treated
      // <BaseURL> push above).
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s].tokenIndex === token.openIndex) {
          stack.length = s;
          break;
        }
      }
    }
  }
  return applyEdits(text, edits);
}

/** Applies offset edits (ascending) to `text`. Edits must not overlap. */
export function applyEdits(text, edits) {
  if (!edits.length) return text;
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const edit of sorted) {
    out += text.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  out += text.slice(cursor);
  return out;
}
