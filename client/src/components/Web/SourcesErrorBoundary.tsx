import React, { Component, ReactNode } from 'react';
import { ErrorCard } from '@librechat/client';
import { reportBoundaryError } from '~/lib/rum/logs';
import { useLocalize } from '~/hooks';

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
  onError?: (error: Error, errorInfo: React.ErrorInfo) => void;
  showDetails?: boolean;
}

interface State {
  hasError: boolean;
}

function DefaultFallback() {
  const localize = useLocalize();
  return (
    <ErrorCard
      message={localize('com_sources_temporarily_unavailable')}
      action={{
        label: localize('com_ui_reload_page'),
        onClick: () => window.location.reload(),
      }}
    />
  );
}

class SourcesErrorBoundary extends Component<Props, State> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error('Sources error:', error);
    reportBoundaryError('sources', error);
    this.props.onError?.(error, errorInfo);
  }

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }

      return <DefaultFallback />;
    }

    return this.props.children;
  }
}

export default SourcesErrorBoundary;
