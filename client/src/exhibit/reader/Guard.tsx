import { Component } from 'react';
import type { ReactNode } from 'react';
import { reportFailure } from './failure';

/** React takes the whole page away when drawing it throws, so LibreChat has to say so. */
export default class Guard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(): void {
    reportFailure();
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}
