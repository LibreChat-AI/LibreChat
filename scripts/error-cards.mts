import ts from 'typescript';

interface Finding {
  line: number;
  key: string;
}

function findings(path: string, source: string): Finding[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const aliases = new Map<string, string>();
  const result: Finding[] = [];
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements) {
        aliases.set(item.name.text, item.propertyName?.text ?? item.name.text);
      }
    }
  }

  function attribute(node: ts.JsxOpeningElement, name: string) {
    const attr = node.attributes.properties.find(
      (part): part is ts.JsxAttribute =>
        ts.isJsxAttribute(part) && part.name.getText(file) === name,
    );
    const value = attr?.initializer;
    const expression = value && ts.isJsxExpression(value) ? value.expression : value;
    return expression && ts.isStringLiteralLike(expression) ? expression.text : '';
  }

  function component(open: ts.JsxOpeningElement | ts.JsxSelfClosingElement) {
    const tag = open.tagName.getText(file);
    return aliases.get(tag) ?? tag;
  }

  function hasControl(node: ts.Node): boolean {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      return ['button', 'Button', 'Retry'].includes(component(node));
    }
    return ts.forEachChild(node, (child) => hasControl(child) || undefined) === true;
  }

  function visit(node: ts.Node) {
    if (ts.isJsxElement(node)) {
      const open = node.openingElement;
      const name = component(open);
      const classes = attribute(open, 'className');
      const alert = name === 'Alert' && attribute(open, 'variant') === 'error';
      const box = /\bbg-(?:alert-error-fill|status-error-subtle)\b/.test(classes);
      const row = attribute(open, 'role') === 'alert' && /^[a-z]/.test(name);
      if (box || ((alert || row) && hasControl(node))) {
        const content = node.getText(file);
        const retry =
          /\bcom_ui_(?:retry|try_again|reload|refresh_page)\b|>\s*(?:Retry|Try again|Reload)\s*</.test(
            content,
          );
        if (box || alert || retry) {
          const key = [name, ...(content.match(/\bcom_\w+/g) ?? [])].join(' ');
          result.push({
            key,
            line: file.getLineAndCharacterOfPosition(open.getStart(file)).line + 1,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return result;
}

/** Preserve existing occurrences across line moves but never grandfather a second copy. */
export function newErrorCards(path: string, before: string, after: string): number[] {
  const allowed = new Map<string, number>();
  for (const { key } of findings(path, before)) allowed.set(key, (allowed.get(key) ?? 0) + 1);
  const lines: number[] = [];
  for (const { key, line } of findings(path, after)) {
    const count = allowed.get(key) ?? 0;
    if (count) allowed.set(key, count - 1);
    else lines.push(line);
  }
  return lines;
}
