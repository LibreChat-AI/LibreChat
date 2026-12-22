import { Component } from 'react';
import type { ReactNode } from 'react';

interface BoundaryProps {
  children: ReactNode;
  /** Drawn in place of children that threw. */
  fallback: ReactNode;
  /** Tries the children again when it changes. */
  resetKey?: string;
  onError?: (error: Error) => void;
}

interface BoundaryState {
  failed: boolean;
  resetKey?: string;
}

/** Keeps a part of the card that throws from taking the rest of the chat with it. */
export class Boundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    { resetKey }: BoundaryProps,
    state: BoundaryState,
  ): BoundaryState | null {
    return resetKey === state.resetKey ? null : { failed: false, resetKey };
  }

  componentDidCatch(error: Error): void {
    this.props.onError?.(error);
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
