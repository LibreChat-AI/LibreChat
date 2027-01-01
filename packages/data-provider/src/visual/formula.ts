/** A formula longer or deeper than this is refused. */
export const MAX_FORMULA_LENGTH = 400;
const MAX_FORMULA_DEPTH = 24;

type Scope = Readonly<Record<string, number>>;
/** Works a formula out for the values of its inputs. */
export type Formula = (scope: Scope) => number;

const TOKEN =
  /\s*(?:(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+)|([A-Za-z_]\w*)|(<=|>=|==|!=|\*\*|[-+*/%^(),<>=]))/y;

const round = (value: number, digits = 0): number => {
  const scale = 10 ** Math.min(Math.max(Math.trunc(digits), 0), 10);
  return Math.round(value * scale) / scale;
};

const FUNCTIONS: ReadonlyMap<string, (...values: number[]) => number> = new Map([
  ['min', Math.min],
  ['max', Math.max],
  ['round', round],
  ['floor', Math.floor],
  ['ceil', Math.ceil],
  ['abs', Math.abs],
  ['sqrt', Math.sqrt],
  ['log', Math.log],
  ['log10', Math.log10],
  ['exp', Math.exp],
  ['pow', Math.pow],
  ['if', (test: number, yes: number, no = 0) => (test ? yes : no)],
]);
const CONSTANTS: ReadonlyMap<string, number> = new Map([['pi', Math.PI]]);

const COMPARE: ReadonlyMap<string, (a: number, b: number) => boolean> = new Map([
  ['<', (a: number, b: number) => a < b],
  ['>', (a: number, b: number) => a > b],
  ['<=', (a: number, b: number) => a <= b],
  ['>=', (a: number, b: number) => a >= b],
  ['==', (a: number, b: number) => a === b],
  ['=', (a: number, b: number) => a === b],
  ['!=', (a: number, b: number) => a !== b],
]);

function tokensOf(text: string): string[] | null {
  const tokens: string[] = [];
  const end = text.trimEnd().length;
  for (TOKEN.lastIndex = 0; TOKEN.lastIndex < end; ) {
    const match = TOKEN.exec(text);
    if (!match) {
      return null;
    }
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

class Unreadable extends Error {}

class Parser {
  private at = 0;
  private depth = 0;

  constructor(
    private readonly tokens: readonly string[],
    private readonly names: ReadonlySet<string>,
  ) {}

  parse(): Formula {
    const formula = this.comparison();
    if (this.at < this.tokens.length) {
      throw new Unreadable();
    }
    return formula;
  }

  private take(...tokens: string[]): string | undefined {
    const next = this.tokens[this.at];
    if (next === undefined || !tokens.includes(next)) {
      return undefined;
    }
    this.at++;
    return next;
  }

  private deeper(read: () => Formula): Formula {
    if (++this.depth > MAX_FORMULA_DEPTH) {
      throw new Unreadable();
    }
    const formula = read();
    this.depth--;
    return formula;
  }

  private comparison(): Formula {
    const left = this.sum();
    const sign = this.take(...COMPARE.keys());
    const compare = sign === undefined ? undefined : COMPARE.get(sign);
    if (!compare) {
      return left;
    }
    /** On its own, `x = 2` gives something a value, which is not what a comparison would show. */
    if (sign === '=' && this.depth === 0) {
      throw new Unreadable();
    }
    const right = this.sum();
    return (scope) => (compare(left(scope), right(scope)) ? 1 : 0);
  }

  private sum(): Formula {
    const terms: [string, Formula][] = [['+', this.product()]];
    for (let sign = this.take('+', '-'); sign; sign = this.take('+', '-')) {
      terms.push([sign, this.product()]);
    }
    return (scope) =>
      terms.reduce((total, [sign, term]) => total + (sign === '-' ? -term(scope) : term(scope)), 0);
  }

  private product(): Formula {
    const first = this.signed();
    const rest: [string, Formula][] = [];
    for (let sign = this.take('*', '/', '%'); sign; sign = this.take('*', '/', '%')) {
      rest.push([sign, this.signed()]);
    }
    return (scope) =>
      rest.reduce((total, [sign, factor]) => {
        const value = factor(scope);
        if (sign === '*') {
          return total * value;
        }
        return sign === '/' ? total / value : total % value;
      }, first(scope));
  }

  private signed(): Formula {
    const sign = this.take('-', '+');
    if (!sign) {
      return this.power();
    }
    const value = this.deeper(() => this.signed());
    return sign === '-' ? (scope) => -value(scope) : value;
  }

  private power(): Formula {
    const base = this.atom();
    if (!this.take('^', '**')) {
      return base;
    }
    const exponent = this.deeper(() => this.signed());
    return (scope) => base(scope) ** exponent(scope);
  }

  private atom(): Formula {
    const token = this.tokens[this.at++];
    if (token === undefined) {
      throw new Unreadable();
    }
    if (token === '(') {
      const inner = this.deeper(() => this.comparison());
      if (!this.take(')')) {
        throw new Unreadable();
      }
      return inner;
    }
    if (/^[\d.]/.test(token)) {
      const value = Number(token);
      return () => value;
    }
    if (this.names.has(token)) {
      return (scope) => scope[token];
    }
    const call = FUNCTIONS.get(token);
    if (call && this.take('(')) {
      const values = this.arguments();
      return (scope) => call(...values.map((value) => value(scope)));
    }
    const constant = CONSTANTS.get(token);
    if (constant === undefined) {
      throw new Unreadable();
    }
    return () => constant;
  }

  private arguments(): Formula[] {
    const values = [this.deeper(() => this.comparison())];
    while (this.take(',')) {
      values.push(this.deeper(() => this.comparison()));
    }
    if (!this.take(')')) {
      throw new Unreadable();
    }
    return values;
  }
}

/**
 * Reads a formula a model wrote: numbers, the ids of its inputs, `+ - * / % ^`, comparisons (`=` as
 * in a spreadsheet, or `==`) and a fixed list of functions. It is worked out here and never run as
 * code. `null` when it holds anything else.
 */
export function readFormula(text: string, names: readonly string[]): Formula | null {
  const tokens = text.length > MAX_FORMULA_LENGTH ? null : tokensOf(text);
  if (!tokens?.length) {
    return null;
  }
  try {
    return new Parser(tokens, new Set(names)).parse();
  } catch (error) {
    if (error instanceof Unreadable) {
      return null;
    }
    throw error;
  }
}
