/** Minimal SPDX license matching: GNU version suffixes and AND / OR / WITH expressions. */

/** "GPL-3.0-only", "GPL-3.0-or-later" and "GPL-3.0+" all give "GPL-3.0". */
export function baseLicenseId(id: string): string {
  return id.replace(/(?:-only|-or-later|\+)$/, "");
}

/** Whether `license` is covered by a listed ID. A bare "GPL-3.0" also covers its suffixed forms. */
export function licenseIdMatches(license: string, listed: ReadonlySet<string>): boolean {
  return listed.has(license) || listed.has(baseLicenseId(license));
}

/**
 * Whether an SPDX expression can be used under `isAllowed`: any side of OR, every side of AND
 * (AND binds tighter). Exceptions (`WITH x`) are ignored. Text that is not a valid expression
 * ("SEE LICENSE IN ...") is passed to `isAllowed` whole.
 */
export function expressionSatisfies(expression: string, isAllowed: (id: string) => boolean): boolean {
  const tokens = expression.match(/[()]|[^\s()]+/g) ?? [];
  let pos = 0;
  let valid = true;

  const operand = (): boolean => {
    const token = tokens[pos++];
    if (token === "(") {
      const inner = or();
      if (tokens[pos++] !== ")") valid = false;
      return inner;
    }
    if (token === undefined || /^(?:\)|AND|OR|WITH)$/.test(token)) {
      valid = false;
      return false;
    }
    if (tokens[pos] === "WITH") pos += 2;
    return isAllowed(token);
  };
  const and = (): boolean => {
    let result = operand();
    while (tokens[pos] === "AND") {
      pos++;
      result = operand() && result;
    }
    return result;
  };
  const or = (): boolean => {
    let result = and();
    while (tokens[pos] === "OR") {
      pos++;
      result = and() || result;
    }
    return result;
  };

  const result = or();
  return valid && pos === tokens.length ? result : isAllowed(expression);
}
