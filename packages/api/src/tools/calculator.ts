import { Tool } from '@librechat/agents/langchain/tools';
import { CalculatorToolDefinition } from '@librechat/agents';
import {
  isConstantNode,
  isFunctionNode,
  isOperatorNode,
  isParenthesisNode,
  isSymbolNode,
  parse,
} from 'mathjs';
import type { MathNode } from 'mathjs';

// Bound parser work and evaluation depth on the server's event loop, independent of configuration.
const MAX_EXPRESSION_LENGTH = 512;
const INVALID_EXPRESSION = "I don't know how to do that.";

const unaryFunctions = new Map<string, (value: number) => number>([
  ['abs', Math.abs],
  ['acos', Math.acos],
  ['asin', Math.asin],
  ['atan', Math.atan],
  ['ceil', Math.ceil],
  ['cos', Math.cos],
  ['exp', Math.exp],
  ['floor', Math.floor],
  ['ln', Math.log],
  ['log', Math.log],
  ['log10', Math.log10],
  ['round', Math.round],
  ['sin', Math.sin],
  ['sqrt', Math.sqrt],
  ['tan', Math.tan],
]);

const binaryOperators = new Map<string, (left: number, right: number) => number>([
  ['add', (left, right) => left + right],
  ['subtract', (left, right) => left - right],
  ['multiply', (left, right) => left * right],
  ['divide', (left, right) => left / right],
  ['pow', (left, right) => left ** right],
  [
    'mod',
    (left, right) => {
      const remainder = left % right;
      return remainder !== 0 && remainder < 0 !== right < 0 ? remainder + right : remainder;
    },
  ],
]);

function evaluateNumber(node: MathNode): number {
  if (isConstantNode(node) && typeof node.value === 'number') return node.value;
  if (isParenthesisNode(node)) return evaluateNumber(node.content);
  if (isSymbolNode(node)) {
    if (node.name === 'pi') return Math.PI;
    if (node.name === 'e') return Math.E;
  }
  if (isOperatorNode(node)) {
    if (node.args.length === 1 && (node.fn === 'unaryPlus' || node.fn === 'unaryMinus')) {
      const value = evaluateNumber(node.args[0]);
      return node.fn === 'unaryPlus' ? value : -value;
    }
    const operation = binaryOperators.get(node.fn);
    if (node.args.length === 2 && operation != null) {
      return operation(evaluateNumber(node.args[0]), evaluateNumber(node.args[1]));
    }
  }
  if (isFunctionNode(node) && isSymbolNode(node.fn)) {
    const operation = unaryFunctions.get(node.fn.name);
    if (node.args.length === 1 && operation != null) {
      return operation(evaluateNumber(node.args[0]));
    }
  }
  throw new Error('Unsupported calculator expression');
}

export class BoundedCalculator extends Tool {
  static lc_name(): string {
    return 'Calculator';
  }

  get lc_namespace(): string[] {
    return [...super.lc_namespace, 'calculator'];
  }

  name: string = CalculatorToolDefinition.name;
  description: string = CalculatorToolDefinition.description;

  async _call(input: string): Promise<string> {
    if (
      typeof input !== 'string' ||
      input.length > MAX_EXPRESSION_LENGTH ||
      !/^[\da-zA-Z.+*/%^(), \t-]+$/.test(input)
    ) {
      return INVALID_EXPRESSION;
    }
    try {
      // Use mathjs only for syntax. Interpret an allowlist of scalar AST nodes with native math.
      const result = evaluateNumber(parse(input));
      return Number.isFinite(result) ? String(result) : INVALID_EXPRESSION;
    } catch {
      return INVALID_EXPRESSION;
    }
  }
}
